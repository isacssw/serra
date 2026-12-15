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
  /** About Serra itself, answered on the spot from the profile, never sent to a job. */
  | { kind: 'about'; asks: 'who' | 'abilities' }
  | { kind: 'say'; text: string; newJob: boolean };

const STATUS_NEEDS = /^(?:hey serra[,.]?\s*)?(?:what|who)(?:'s| is| does)?\s+(?:needs?|waiting on)\s+(?:me|my attention|you)\??$/i;
const STATUS_RUNNING = /^(?:hey serra[,.]?\s*)?(?:what's|what is|whats)\s+(?:running|going on|happening)(?:\s+now)?\??$/i;
/** How an ask about Serra may open: a greeting, its name, "can you (please) tell me". */
const ABOUT_LEAD = String.raw`^(?:(?:hey|hi|hello|ok(?:ay)?|so)\b[\s,.!]*)?(?:serra\b[\s,.!]*)?(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:tell me\s+|say\s+)?`;
const ABOUT_WHO = new RegExp(`${ABOUT_LEAD}(?:who (?:are|r) (?:you|u)|who you are|who(?:'s| is) this|who am i (?:talking|speaking) (?:to|with)|what(?:'s| is) your name|what are you|introduce yourself|(?:a bit |something )?about yourself)\\??$`, 'i');
const ABOUT_ABILITIES = new RegExp(`${ABOUT_LEAD}(?:what can (?:you|i) (?:do|say|ask)(?: here)?|what you can do|how do (?:you|i) (?:work|use (?:you|this))|how you work|help(?: me)?)\\??$`, 'i');
const NEW_JOB_PREFIX = /^(?:hey serra[,.]?\s*)?(?:start\s+)?(?:a\s+)?new\s+(?:job|task)\b[\s,.:;-]*/i;

/** What a final transcript asks for. A "New job…" prefix is taken off the words sent. */
export const parseUtterance = (raw: string): Utterance => {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!/[a-z0-9]/i.test(text)) return { kind: 'empty' };
  const bare = text.replace(/[.!]+$/, '');
  if (STATUS_NEEDS.test(bare)) return { kind: 'status', asks: 'needs-you' };
  if (STATUS_RUNNING.test(bare)) return { kind: 'status', asks: 'running' };
  if (ABOUT_WHO.test(bare)) return { kind: 'about', asks: 'who' };
  if (ABOUT_ABILITIES.test(bare)) return { kind: 'about', asks: 'abilities' };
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

/** How a spoken request opens before it says anything: greetings, Serra's name, and "I just want you to"-style asks. */
const OPENER = /^(?:(?:hey|hi|hello|ok(?:ay)?|so|right|um+|uh+|serra)\b[\s,.!]*|(?:i\s+|i'd\s+)?(?:just\s+|really\s+)?(?:want|need|would like|like)\s+(?:you\s+)?to\s+|(?:can|could|would|will)\s+you\s+(?:please\s+)?|please\s+|let's\s+|go ahead and\s+)+/i;
const SMALL_WORD = /^(?:a|an|the|to|of|for|and|or|in|on|with|that|this|it|my|me)$/i;

/**
 * A job's name as Serra says it: a new job's title is the request as spoken, so its greeting and "I want you to" are
 * taken off and it is cut to a few words, never mid-phrase on a small word. `Hey, I just want you to fix the login bug
 * on staging` → `Fix the login bug on staging`.
 */
export const jobName = (title: string): string => {
  const bare = title.trim().replace(OPENER, '').replace(/[.:;!?…]+$/, '');
  const words = bare.split(/\s+/).filter(Boolean).slice(0, 6);
  while (words.length > 2 && SMALL_WORD.test(words.at(-1) ?? '')) words.pop();
  const name = words.join(' ');
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : 'that job';
};

/** A job named mid-sentence, quoted so the words read as a name. */
const quoted = (title: string): string => `“${jobName(title)}”`;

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
    title: jobName(job.title),
    threadId: job.chat.threadId,
    backend: job.chat.backend,
    status: job.group === 'needs you' ? 'waiting' : job.group === 'running' ? 'running' : 'idle',
  }] : []))];
};

/** Serra's fixed lines. Each takes only titles and counts, never worker text. */
/** Who Serra is, from the profile: the bot's name and the owner's. Null fields fall back to plain words. */
export interface Identity { bot: string | null; owner: string | null }

/** The `n`th wording of a line, so the same words don't come back every turn. */
const nth = (options: readonly string[], n: number): string => options[((n % options.length) + options.length) % options.length] ?? '';

const firstName = (name: string | null): string | null => name?.trim().split(/\s+/)[0] || null;

/**
 * Serra's own lines, in the first person, like a coworker answering. A `job` of null is the job you are talking to,
 * which needs no name ("It needs your OK"); any other job is named.
 */
export const lines = {
  starting: (n = 0): string => nth(["On it. I'll start a new job for that.", 'Sure, starting that now.', "Okay, I'll get a job going.", 'Got it. Starting on that.'], n),
  sent: (job: string | null, n = 0): string => (job
    ? nth([`Got it. I've passed that on to ${quoted(job)}.`, `Sent to ${quoted(job)}.`, `Okay, ${quoted(job)} has it now.`], n)
    : nth(["Got it. I've passed that on.", "Okay, sent. I'll tell you when it answers.", 'Passed along.'], n)),
  queued: (job: string | null): string => `Got it. ${job ? `${quoted(job)} is` : "It's"} still busy, so it'll pick that up next.`,
  needsYou: (job: string | null): string => (job ? `${quoted(job)} needs you. Take a look.` : 'It needs you. Take a look.'),
  permission: (job: string | null): string => `${job ? quoted(job) : 'It'} needs your OK to go on. Take a look.`,
  waitingIn: (job: string | null, where: 'T3' | 'Orca'): string => `${job ? `${quoted(job)} is` : "It's"} waiting for you in ${where}.`,
  replied: (job: string | null): string => (job ? `${quoted(job)} is done. The details are on screen.` : "That's done. The details are on screen."),
  /** Shown, never said: the worker finished without anything to tell you. */
  quietDone: (job: string | null): string => (job ? `${quoted(job)} finished, with nothing to report.` : 'Finished, with nothing to report.'),
  failed: (job: string | null): string => (job ? `${quoted(job)} ran into a problem. The details are on screen.` : 'That ran into a problem. The details are on screen.'),
  noReply: (job: string | null): string => (job ? `Still nothing back from ${quoted(job)}.` : 'Still nothing back on that.'),
  /** Settings › Voice's preview. */
  sample: (): string => "Hi, I'm your Serra voice. Here's how I'll sound when your jobs answer.",
  didntCatch: (n = 0): string => nth(["Sorry, I didn't catch that.", 'Sorry, say that again?'], n),
  who: (me: Identity): string => {
    const owner = firstName(me.owner);
    return `I'm ${me.bot?.trim() || 'Serra'}${owner ? `, ${owner}'s assistant` : ', your assistant'}. I start jobs on this Mac and keep an eye on them, and I'll tell you what they say as they answer.`;
  },
  abilities: (): string => "Tell me what you need and I'll start a job for it. Talk again and it goes to the same job. You can also ask what's running, or what needs you. Anything that needs your OK shows up here, for you to click.",
  startBot: (): string => "I'm stopped right now. Start me, then send that again.",
  needsYouCount: (titles: string[]): string => (titles.length === 0
    ? 'Nothing needs you right now.'
    : titles.length === 1 ? `One job needs you: ${quoted(titles[0] ?? '')}.` : `${titles.length} jobs need you. First up, ${quoted(titles[0] ?? '')}.`),
  runningCount: (titles: string[]): string => (titles.length === 0
    ? "Nothing's running right now."
    : titles.length === 1 ? `One job is running: ${quoted(titles[0] ?? '')}.` : `${titles.length} jobs are running, including ${quoted(titles[0] ?? '')}.`),
} as const;

/** Prefix an outcome with the job's name when it isn't the one the bubble is showing. */
export const withJob = (job: string, lead: string, current: string | null): string =>
  (current && current === job ? lead : `${quoted(job)}: ${lead}`);
