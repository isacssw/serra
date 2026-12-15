// The voice bubble's own words and choices: what an utterance asks for, where it goes, and Serra's fixed lines. Pure.
// Serra's lines are a closed list, like the chat's notices: the only free text the bubble speaks is a worker reply's
// lead (speech.logic.ts), never anything made up here.
import type { VoiceTarget } from '../../../src/api.ts';

export const NEW_JOB: VoiceTarget = { id: 'new', kind: 'new', title: 'New job' };

/** How long the last job you talked to stays the target. */
export const STICKY_MS = 10 * 60_000;
/** The review ring before a send. */
export const RING_MS = 2000;

export type Utterance =
  | { kind: 'empty' }
  | { kind: 'status'; asks: 'needs-you' | 'running' }
  | { kind: 'say'; text: string; newJob: boolean };

const STATUS_NEEDS = /^(?:hey serra[,.]?\s*)?(?:what|who)(?:'s| is| does)?\s+(?:needs?|waiting on)\s+(?:me|my attention|you)\??$/i;
const STATUS_RUNNING = /^(?:hey serra[,.]?\s*)?(?:what's|what is|whats)\s+(?:running|going on|happening)(?:\s+now)?\??$/i;
const NEW_JOB_PREFIX = /^(?:hey serra[,.]?\s*)?(?:start\s+)?(?:a\s+)?new\s+(?:job|task)\b[\s,.:;-]*/i;

/** What a final transcript asks for. A "New job…" prefix is taken off the words sent. */
export const parseUtterance = (raw: string): Utterance => {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!/[a-z0-9]/i.test(text)) return { kind: 'empty' };
  const bare = text.replace(/[.!]+$/, '');
  if (STATUS_NEEDS.test(bare)) return { kind: 'status', asks: 'needs-you' };
  if (STATUS_RUNNING.test(bare)) return { kind: 'status', asks: 'running' };
  const prefixed = NEW_JOB_PREFIX.exec(text);
  if (prefixed) {
    const rest = text.slice(prefixed[0].length).trim();
    if (!rest) return { kind: 'empty' };
    return { kind: 'say', text: rest.charAt(0).toUpperCase() + rest.slice(1), newJob: true };
  }
  return { kind: 'say', text, newJob: false };
};

/** The chat view's backend for a task the bot just started (`t3`, `acp:<agent>`, `orca`, or absent for T3). */
export const chatBackend = (backend: string | undefined): 'acp' | 't3' | 'orca' =>
  backend?.startsWith('acp') ? 'acp' : backend === 'orca' ? 'orca' : 't3';

/** A job's title as it is spoken: short, without a trailing period. */
const spokenTitle = (title: string): string => {
  const words = title.trim().replace(/[.:;]+$/, '').split(/\s+/);
  return words.length > 7 ? `${words.slice(0, 7).join(' ')}…` : words.join(' ');
};

export interface JobRow { key: string; group: 'needs you' | 'running' | 'done'; title: string; lastActivityAt: string; chat?: { threadId: string; backend: 'acp' | 't3' | 'orca' } }

/** The picker: New job, then jobs that need you, are running, or ran recently, at most `max` of them. */
export const targetsFrom = (jobs: JobRow[], max = 5): VoiceTarget[] => {
  const order = { 'needs you': 0, running: 1, done: 2 } as const;
  const rows = jobs.filter((job) => job.chat)
    .sort((a, b) => order[a.group] - order[b.group] || b.lastActivityAt.localeCompare(a.lastActivityAt))
    .slice(0, max);
  return [NEW_JOB, ...rows.flatMap((job): VoiceTarget[] => (job.chat ? [{
    id: job.chat.threadId,
    kind: 'job',
    title: job.title,
    threadId: job.chat.threadId,
    backend: job.chat.backend,
    status: job.group === 'needs you' ? 'waiting' : job.group === 'running' ? 'running' : 'idle',
  }] : []))];
};

/** Serra's fixed lines. Each takes only titles and counts, never worker text. */
export const lines = {
  starting: (): string => 'On it. Starting a new job.',
  sent: (job: string): string => `Sent to ${spokenTitle(job)}.`,
  queued: (job: string): string => `Sent. ${spokenTitle(job)} is busy, so it'll read that next.`,
  needsYou: (job: string): string => `${spokenTitle(job)} needs you.`,
  permission: (job: string): string => `${spokenTitle(job)} wants your OK to go on. Take a look.`,
  waitingIn: (job: string, where: 'T3' | 'Orca'): string => `${spokenTitle(job)} is waiting for you in ${where}.`,
  replied: (job: string): string => `${spokenTitle(job)} replied. The details are on screen.`,
  failed: (job: string): string => `${spokenTitle(job)} hit a problem. The details are on screen.`,
  noReply: (job: string): string => `Still nothing from ${spokenTitle(job)}.`,
  didntCatch: (): string => "Sorry, I didn't catch that.",
  startBot: (): string => 'Serra is stopped. Start it to send that.',
  needsYouCount: (titles: string[]): string => (titles.length === 0
    ? 'Nothing needs you right now.'
    : titles.length === 1 ? `One job needs you: ${spokenTitle(titles[0] ?? '')}.` : `${titles.length} jobs need you. First up: ${spokenTitle(titles[0] ?? '')}.`),
  runningCount: (titles: string[]): string => (titles.length === 0
    ? 'Nothing is running right now.'
    : titles.length === 1 ? `One job is running: ${spokenTitle(titles[0] ?? '')}.` : `${titles.length} jobs are running, including ${spokenTitle(titles[0] ?? '')}.`),
} as const;

/** Prefix an outcome with the job's name when it isn't the one the bubble is showing. */
export const withJob = (job: string, lead: string, current: string | null): string =>
  (current && current === job ? lead : `${spokenTitle(job)}: ${lead}`);
