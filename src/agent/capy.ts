// Capy behind Serra's agent interface (src/agent/backend.ts), over Capy's REST API (src/capy.ts):
// - a job's worktree run is a Capy thread in the Capy project that holds the job's GitHub repository (or the project
//   the owner picked), started with the brief; Capy checks the repo out in its own cloud machine, or on the owner's
//   Capy Dock when one is set, and names its own branch;
// - follow-ups are `POST /threads/{id}/message` (queued, or steered into the running turn), stops are `/interrupt`;
//   finished threads are left as they are (an archived thread no longer wakes for its PR): only `settle` archives;
// - state comes from `GET /threads/{id}`, the transcript from `GET /threads/{id}/messages`, read forward from the last
//   cursor and kept per thread, so a poll only fetches what's new. Turn ids are Capy's own message ids.
//
// Capy runs nothing on this computer: no folder runs (meetings and the weekly review stay on T3), no read-only runs,
// no raw tool results, and an image's local path means nothing to it.
import { createHash, randomUUID } from 'node:crypto';
import {
  capyProjectFor, CapyError, isCapyId,
  type CapyClient, type CapyMessage, type CapyProject, type CapyThread,
} from '../capy.ts';
import { pollUntilSettled, type AgentBackend, type BackendCapabilities, type RunDetail, type StartRun } from './backend.ts';

const CAPY_CAPABILITIES: BackendCapabilities = {
  steer: true,
  worktrees: true,
  persistentRuns: true,
  transcriptLink: false,
  readOnly: false,
  toolResults: false,
};

/** How long a turn with only the owner's message may look settled before Serra says Capy never replied. */
export const CAPY_PICKUP_GRACE_MS = 2 * 60_000;
/** At most this many transcript pages (200 messages each) per read, so one huge thread can't stall a poll. */
const MAX_PAGES_PER_READ = 25;
/** How many settle marks a thread keeps: older ones name turns long posted. */
const MARKS_PER_THREAD = 50;

/**
 * Where Serra saw each thread settle: the last message then. Capy writing after one woke by itself (CI, a review), so
 * that is a new run. Kept in the profile (`capy-runs.json`), so the daemon, the Jobs screen and a restarted Serra
 * name the same runs; Capy's own `waiting` (CI it waits on mid-turn) is never a settle.
 */
export interface CapyRunMarks {
  read: (threadId: string) => ReadonlySet<string>;
  add: (threadId: string, messageId: string) => void;
}

const memoryRunMarks = (): CapyRunMarks => {
  const marks = new Map<string, string[]>();
  return {
    read: (threadId) => new Set(marks.get(threadId) ?? []),
    add: (threadId, messageId) => { marks.set(threadId, [...(marks.get(threadId) ?? []), messageId].slice(-MARKS_PER_THREAD)); },
  };
};

/** Adds a mark to a thread's list as kept in a file: the newest `MARKS_PER_THREAD`, without repeats. */
export const withRunMark = (held: readonly string[], messageId: string): string[] =>
  held.includes(messageId) ? [...held] : [...held, messageId].slice(-MARKS_PER_THREAD);

export interface CapyBackendOptions {
  client: CapyClient;
  /** The Capy project jobs run in; absent, the one project that holds the job's repository. */
  project?: string;
  /** Capy's model id; absent, the project's or organization's default. */
  model?: string;
  /** A Capy Dock (the owner's own machine) to run threads on; absent, Capy's cloud. */
  dock?: string;
  /** The GitHub `owner/repo` of a local repository (its `origin`), or null. */
  repoOf: (projectPath: string) => Promise<string | null>;
  /** Where threads were seen to settle; in memory unless the profile's file is passed. */
  marks?: CapyRunMarks;
  now?: () => number;
}

interface Turn {
  id: string;
  messages: { role: 'user' | 'assistant'; runId: string; text: string }[];
}

/**
 * Capy's transcript as turns, each named by the message that opens it. An owner message opens one. So does Capy
 * writing after a settle mark (`settledAt`): it woke by itself for CI or a review, and that reply must not land in a
 * turn already posted. Tool lines aren't messages.
 */
const capyTurns = (messages: readonly CapyMessage[], settledAt: ReadonlySet<string> = new Set()): Turn[] => {
  const turns: Turn[] = [];
  let fresh = false;
  for (const message of messages) {
    if (message.source !== 'tool') {
      if (message.source === 'user' || fresh || turns.length === 0) turns.push({ id: `turn-${message.id}`, messages: [] });
      fresh = false;
      const turn = turns.at(-1)!;
      turn.messages.push({ role: message.source, runId: turn.id, text: message.text });
    }
    if (settledAt.has(message.id)) fresh = true;
  }
  return turns;
};

/** Capy waits on something only the owner can give in Capy itself (not an answer in the conversation). */
const ownerAsked = (thread: CapyThread): boolean => thread.needsYou && !thread.archived && thread.ask?.kind !== 'conversation';

interface CapyProgress {
  turns: Turn[];
  status: 'running' | 'waiting' | 'idle' | 'failed';
  activeRunId: string | null;
  latestRunId: string | null;
  error: string | null;
  /** The last turn has the owner's message and no reply yet. */
  userOnly: boolean;
}

/**
 * What a thread and its transcript mean for Serra. Capy can read `idle` for a moment right after a create or a
 * follow-up, before its agent picks the message up, so a last turn with no reply counts as running (the backend gives
 * up on it after `CAPY_PICKUP_GRACE_MS`). Capy's own `waiting` (CI, a timer, a subagent) resumes by itself: running.
 * `needsYou` (an approval, a credential, credits) is the owner's: waiting. A question in the conversation is a reply:
 * it's posted, and the owner's answer in the chat is the follow-up.
 */
const capyProgress = (thread: CapyThread, messages: readonly CapyMessage[], settledAt?: ReadonlySet<string>): CapyProgress => {
  const turns = capyTurns(messages, settledAt);
  const last = turns.at(-1);
  const previous = turns.length >= 2 ? turns.at(-2)! : null;
  const userOnly = last !== undefined && last.messages.every((message) => message.role === 'user');
  // A question in the conversation waits on the chat's answer, whatever status Capy reads meanwhile.
  const asksChat = thread.needsYou && thread.ask?.kind === 'conversation';
  const going = !asksChat && (thread.status === 'working' || thread.status === 'waiting');
  const status: CapyProgress['status'] = ownerAsked(thread) ? 'waiting'
    : going || userOnly ? 'running'
    : thread.status === 'failed' ? 'failed' : 'idle';
  const open = status === 'running' || status === 'waiting';
  const current = last?.id ?? (open ? 'turn-start' : null);
  return {
    turns,
    status,
    activeRunId: open ? current : null,
    latestRunId: open ? (previous?.id ?? null) : current,
    error: status === 'failed' ? 'Capy stopped with an error. Open the thread in Capy to see why.' : null,
    userOnly,
  };
};

/** The note a brief carries, since Capy's API takes no branch: where to start from and what to call the branch. */
export const capyBrief = (brief: string, baseRef: string, branch: string): string => {
  const base = baseRef.replace(/^(?:refs\/remotes\/)?[^/]+\//, '');
  return `${brief}\n\n(From Serra: start from \`${base}\`. If you push a branch, name it \`${branch}\`.)`;
};

export interface CapyBackend extends AgentBackend {
  /** One read for a Jobs row: the run's detail plus the thread's title and when it last changed. */
  snapshot: (threadId: string) => Promise<{ detail: RunDetail; title: string | null; updatedAt: string | null }>;
}

const missing = (error: unknown): boolean => error instanceof CapyError && error.code === 'not_found';

export const createCapyBackend = ({ client, project, model, dock, repoOf, marks = memoryRunMarks(), now = Date.now }: CapyBackendOptions): CapyBackend => {
  /** Each thread's transcript so far, by message id in Capy's order, and the cursor to read on from. */
  const transcripts = new Map<string, { order: string[]; byId: Map<string, CapyMessage>; cursor: string | null }>();
  /** When a turn with no reply was first seen settled-looking, so a dead pickup is reported, not followed forever. */
  const pickup = new Map<string, { runId: string; at: number }>();

  const transcript = async (threadId: string): Promise<CapyMessage[]> => {
    const held = transcripts.get(threadId) ?? { order: [], byId: new Map<string, CapyMessage>(), cursor: null };
    let cursor = held.cursor;
    let caughtUp = false;
    for (let page = 0; page < MAX_PAGES_PER_READ; page += 1) {
      const { items, cursor: next } = await client.messages(threadId, cursor);
      for (const item of items) {
        if (!held.byId.has(item.id)) held.order.push(item.id);
        held.byId.set(item.id, item);
      }
      // Capy ends a direction with a null cursor, and holds it while a message is still settling: either way, stop,
      // and read on from the last cursor it gave next time (a page read twice is merged by id).
      if (next === null || next === cursor) { caughtUp = true; break; }
      cursor = next;
    }
    held.cursor = cursor;
    transcripts.set(threadId, held);
    // Half a transcript would make an old turn look like the newest and post its answer again: read on next time.
    if (!caughtUp) throw new Error('Serra is still reading this Capy thread’s transcript; it goes on at the next check.');
    return held.order.map((id) => held.byId.get(id)!);
  };

  const snapshot: CapyBackend['snapshot'] = async (threadId) => {
    const [thread, messages] = await Promise.all([client.thread(threadId), transcript(threadId)]);
    const progress = capyProgress(thread, messages, marks.read(threadId));
    const all = progress.turns.flatMap((turn) => turn.messages);
    let detail: RunDetail;
    const quiet = thread.status !== 'working' && thread.status !== 'waiting' && !ownerAsked(thread);
    // Settled with a reply: anything Capy writes after this message is a run it started itself.
    const last = messages.at(-1);
    if (progress.status === 'idle' || progress.status === 'failed') {
      if (last && !progress.userOnly) marks.add(threadId, last.id);
    }
    if (progress.userOnly && quiet && progress.activeRunId) {
      const held = pickup.get(threadId);
      if (held?.runId !== progress.activeRunId) pickup.set(threadId, { runId: progress.activeRunId, at: now() });
      else if (now() - held.at > CAPY_PICKUP_GRACE_MS) {
        // The failure is a run of its own (`…-unanswered`), so a reply that still comes ends `turn-…` and is posted.
        const failedRun = `${progress.activeRunId}-unanswered`;
        detail = {
          thread: { threadId, link: '', status: 'failed', latestRunId: failedRun, activeRunId: null, error: 'Capy stopped before replying.' },
          messages: all.map((message) => (message.runId === progress.activeRunId ? { ...message, runId: failedRun } : message)),
        };
        return { detail, title: thread.title, updatedAt: thread.updatedAt || null };
      }
    } else {
      pickup.delete(threadId);
    }
    detail = {
      thread: {
        threadId,
        link: '',
        status: progress.status,
        latestRunId: progress.latestRunId,
        activeRunId: progress.activeRunId,
        ...(progress.status === 'waiting' ? { pendingRequestCount: 1 } : {}),
        ...(progress.error ? { error: progress.error } : {}),
      },
      messages: all,
    };
    return { detail, title: thread.title, updatedAt: thread.updatedAt || null };
  };

  const read: AgentBackend['read'] = async (threadId, messages) => {
    const { detail } = await snapshot(threadId);
    return messages === undefined ? detail : { ...detail, messages: detail.messages.slice(-Math.max(1, messages)) };
  };

  /** The Capy project a local repository's jobs run in. Throws a sentence the owner can act on when there's none. */
  const projectFor = async (projectPath: string): Promise<CapyProject> => {
    const repo = await repoOf(projectPath).catch(() => null);
    const found = capyProjectFor(await client.projects(), repo, project ?? null);
    if (found) return found;
    if (project) throw new Error(`Capy has no project ${project} the API key can see. Pick another in Settings › Worker.`);
    if (!repo) throw new Error('Capy needs the job’s repository on GitHub, or a Capy project picked in Settings › Worker.');
    throw new Error(`No single Capy project holds ${repo}. Add the repo to a project in Capy, or pick one in Settings › Worker.`);
  };

  const start = async (input: StartRun): Promise<string> => {
    if (input.readOnly === true) throw new Error('Capy doesn’t support read-only runs.');
    if (input.workspace.kind !== 'worktree') throw new Error('Capy runs in its own machine: it can’t open a folder on this computer.');
    const { project: projectPath, baseRef, branch } = input.workspace;
    const found = await projectFor(projectPath);
    // The branch is unique per job: a start retried after a crash returns the thread Capy already made.
    const requestId = `serra-${createHash('sha256').update(`${found.id}\0${branch}\0${input.title}`).digest('hex').slice(0, 40)}`;
    const thread = await client.create({
      requestId,
      projectId: found.id,
      title: input.title.slice(0, 200),
      message: capyBrief(input.brief, baseRef, branch),
      ...(model ? { model } : {}),
      ...(dock ? { dock } : {}),
    });
    return thread.id;
  };

  const send: AgentBackend['send'] = async (threadId, message, options) => {
    await client.send(threadId, message, options?.mode === 'steer' ? 'steer' : 'queue', randomUUID());
  };

  const list: AgentBackend['list'] = async ({ project: projectPath, title, since }) => {
    const from = Date.parse(since);
    if (Number.isNaN(from)) return [];
    let found: CapyProject;
    try { found = await projectFor(projectPath); } catch { return []; }
    return (await client.threads(found.id))
      .filter((thread) => thread.title === title.slice(0, 200) && Date.parse(thread.createdAt) >= from)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((thread) => thread.id);
  };

  const settle: AgentBackend['settle'] = async (threadId) => {
    if (!isCapyId(threadId)) return;
    try { await client.archive(threadId); } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    transcripts.delete(threadId);
    pickup.delete(threadId);
  };

  return {
    id: 'capy',
    key: 'capy',
    label: 'Capy',
    capabilities: CAPY_CAPABILITIES,
    start,
    send,
    interrupt: async (threadId) => { await client.interrupt(threadId); },
    read,
    wait: (threadId, options) => pollUntilSettled(read, threadId, options),
    list,
    settle,
    check: async () => { await client.projects(); return { version: null }; },
    // A cloud machine can't open a path on this computer.
    images: async () => false,
    snapshot,
    close: async () => { transcripts.clear(); pickup.clear(); },
  };
};
