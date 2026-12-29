import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fillBriefWithStanding, needsOwner, NO_THREAD } from './brief.ts';
import { chatName, kindOf } from './chat/connection.ts';
import type { Deliver, Delivery, Refused } from './chat/deliver.ts';
import { freshStale, mayFollowOwner, refuseCopyPress, STALE_COPY_RETRY_MS, type StaleCopy } from './chat/mirrors.ts';
import { MAX_ATTACHMENTS, MessageGone, type Audience as Visibility, type ChatPort, type InboundText, type InPlaceOf, type MessageRef, type Notice, type OwnerNotify, type PersonId, type SetupProblem, type Target, type WorkerOut, t3LinkOf } from './chat/port.ts';
import { addThreadSpeakers, stampProposalsFolder, threadProposalsFolder } from './proposals.ts';
import type { BriefKnowledge } from './knowledge.ts';
import { mergeRead, revokedAt, type Heard } from './hearing.ts';
import type { Config, MessageTrigger } from './config.ts';
import { audienceOf, createBatcher, followUpMessage, isPing, ownerNotice, speakerName, type Audience, type ThreadLine } from './conversation.ts';
import { shareImages, type Upload } from './images.ts';
import { meetingRequest } from './meeting-sources.ts';
import { matchMessageTrigger } from './message-triggers.ts';
import { localLinksToText } from './links.ts';
import { createProfileReloader } from './profile-reload.ts';
import { handleReviewRequest, type PostReview } from './review.ts';
import { recordKnowledgeUse, takeKnowledgeUsed } from './knowledge-usage.ts';
import { pruneStanding, writeStanding } from './standing.ts';
import { jobKey, type createStore } from './state.ts';
import { worktreeRun, type AgentBackend, type QuestionRequest, type RunKnowledge } from './agent/backend.ts';
import { readAgentBackend } from './agent/acp-agents.ts';
import {
  DEFAULT_USAGE_LIMIT, formatFallbackLabel, formatRetryClock, formatRetryWait, isUsageLimitCardId, nextRetryAt,
  USAGE_LIMIT_CARD_PREFIX, type JobLimitRecovery, type UsageLimitConfig, type UsageLimitFallback,
} from './agent/limit.ts';
import { singleBackend, type AgentBackends } from './agent/pool.ts';
import { attachedImages } from './agent/images.ts';
import { createT3Backend } from './agent/t3.ts';
import { OrcaError, orcaWorktreesDir } from './orca.ts';
import { findThreads, isThreadGone, jobThreadInput, run, sendToThread, showThread, startThread } from './t3.ts';
import { readT3Providers } from './t3-providers.ts';
import { answerQuestion, listQuestions, type T3QuestionRequest } from './t3-questions.ts';
import { FOLLOW_UP_MS, follow, followed, forgetRun, looksRunning, replied, RECENT_MESSAGES, seeRun, seenRun, settle, step, stopWaiting, waitFor, waitStep, withProgress, type PollStep } from './lifecycle.ts';
import { canShowQuestion, choiceAnswer, typedAnswer, type QuestionAnswer, type QuestionCard, type QuestionInteraction } from './questions.ts';
import type { IncomingFile, IncomingMessage, Job, T3Message, T3Thread } from './types.ts';
import { createTracker, systemClock, type Clock } from './clock.ts';
import { errorMessage, shortError } from './lib/errors.ts';

/** A job nobody is waiting on is still checked this often, so runs the worker starts itself (a PR watch) get posted. */
const IDLE_POLL_MS = 2 * 60_000;
/** A kernel brief's standing context goes again with every third follow-up to an agent without a compaction hook. */
const RESEND_EVERY = 3;
/** A worker's reply that starts with this line has nothing for the chat: a background check-in, or a message that wasn't for the bot. */
const QUIET = /^\s*\(quiet\)\s*(\n|$)/i;
/** How long a thread must be silent before what was said goes to the worker, so quick messages become one turn. */
const FOLLOW_UP_QUIET_MS = 4_000;
/** How often to look again while the worker is still busy with its current turn. */
const FOLLOW_UP_RETRY_MS = 5_000;
const THREAD_CONTEXT_LIMIT = 20_000;
/** A run someone is waiting on shows what it is doing once it has gone on this long. */
const PROGRESS_AFTER_MS = 3 * 60_000;
const PROGRESS_TEXT_LIMIT = 300;
/** A chat's native status may expire (Slack's after two minutes); refresh it before then. */
const LOADING_REFRESH_MS = 60_000;
/** After answering a ping, how long the next message from the same person counts as the request, mention or not. */
const PING_THREAD_MS = 30 * 60_000;
/** Replies to "I'm here" that aren't a request. */
const ACKNOWLEDGEMENT = /^(?:thanks?|thx|ty|cheers|nvm|never ?mind|sorted|all good|cool|great|nice|perfect|np|ok(?:ay)?|k|👍)[\s!.,]*$/iu;

/** What the bot records for each thing it does in the chat, one JSON line each, to measure how it behaves. */
export type BotEvents = (name: string, fields: Record<string, unknown>) => void;

/** Keeps chat text inside its thread tags: `<chat-thread>`, written `<slack-thread>` in a profile's own brief. */
const quoteThread = (text: string): string => text.replace(/<\/(slack|chat)-thread>/g, '&lt;/$1-thread&gt;');

/** The name of the chat a conversation is in, as the worker is told it. */
const chatOf = (conversation: string): string => chatName(kindOf(conversation));

/** Keeps the newest lines that fit in the limit, oldest first. */
const newestThatFit = (lines: string[]): string[] => {
  const kept: string[] = [];
  let total = 0;
  for (const line of lines.toReversed()) {
    if (total + line.length > THREAD_CONTEXT_LIMIT) break;
    kept.unshift(line);
    total += line.length + 1;
  }
  return kept;
};

/** How much of a reply's text its saved intent keeps. A reply's fallback text is at most 3,000 characters. */
const INTENT_TEXT = 3_000;

/** The question card open in the job's thread, if any. */
const cardOf = (job: Job): QuestionCard | undefined => (job.phase.state === 'waiting' ? job.phase.card : undefined);

/** The worker's latest note in a run that is still going, such as "Reproducing the bug locally first." */
const latestNote = (runId: string, messages: T3Message[]): string | undefined =>
  messages.findLast((message) => message.role === 'assistant' && message.runId === runId && message.text?.trim())?.text?.trim();

const oneParagraph = (text: string): string => {
  const flat = text.split(/\n\s*\n/)[0]!.replace(/\s+/g, ' ').trim();
  return flat.length > PROGRESS_TEXT_LIMIT ? `${flat.slice(0, PROGRESS_TEXT_LIMIT).trimEnd()}…` : flat;
};

/** Every 👀 a job still shows, including the single one saved by older versions. */
const pendingReactions = (job: Job): string[] => [...new Set([...(job.pendingReactions ?? []), ...(job.pendingReactionTs ? [job.pendingReactionTs] : [])])];

/** The job's 👀 list without the ones just removed. Messages that arrived meanwhile keep theirs. */
const withoutReactions = (job: Job, cleared: string[]): Partial<Job> => ({
  pendingReactionTs: null,
  pendingReactions: pendingReactions(job).filter((ts) => !cleared.includes(ts)),
});

/** The job's record of chat messages it has taken in, with one more. Bounded: retries come within minutes. */
const heardNow = (job: Job, ts: string): Partial<Job> => ({ heard: [...(job.heard ?? []).filter((seen) => seen !== ts), ts].slice(-50) });

/** The most text kept for another agent to take over with. Past it, the oldest goes. */
const UNANSWERED_LIMIT = 40_000;
/** What the worker was sent and hasn't answered, with one more turn: a turn that hit a limit leaves its messages unanswered. */
const alsoUnanswered = (job: Job, text: string): Partial<Job> =>
  ({ unanswered: { ...job.unanswered, text: [job.unanswered?.text, text].filter(Boolean).join('\n\n').slice(-UNANSWERED_LIMIT) } });

/** A thread message waiting for the worker, with the chat message it came from. */
type HeardLine = ThreadLine & { ts: string };

/** Where a job's replies go. Stored as Slack's `channel` and `threadTs` until the stored shape changes. */
const targetOf = (job: Pick<Job, 'channel' | 'threadTs'>): Target => ({ conversation: job.channel, thread: job.threadTs });
const messageIn = (job: Pick<Job, 'channel'>, id: string): MessageRef => ({ conversation: job.channel, id });

/** What a job's worker was told, as saved with it: the pages it could read, and who could see the thread then. */
const heardIn = (job: Job): Heard => ({ ...(job.visibility ? { visibility: job.visibility } : {}), ...(job.knowledgeRead ? { knowledgeRead: job.knowledgeRead } : {}) });

/** What a post means for the owner's follow state, saved with its intent (REPLY-009). */
type OwnerFlags = { ownerFollows?: boolean; ownerAskOpen?: boolean };

/** The notice that stands in for worker words `deliver` refused. */
const refusalNotice = (refused: Refused): Notice => refused.why === 'withheld' ? { kind: 'withheld' }
  : refused.error.kind === 'setup' ? { kind: 'setup-problem', problem: refused.error.problem } : { kind: 'unconfirmed' };

export interface BotDeps {
  config: Config;
  /** The chat, for everything but the worker's words. */
  chat: ChatPort;
  /** The only way to write the worker's words: it checks who can see the target right before each write. */
  deliver: Deliver;
  store: ReturnType<typeof createStore>;
  loadIndex: () => string;
  /** The knowledge for a reply the given audience will see. Without it, every brief gets `loadIndex()` and no About me. */
  loadKnowledge?: (visibility: Visibility) => BriefKnowledge;
  logger: { info(message: string): void; warn(message: string): void; error(message: string): void; debug(message: string): void };
  t3?: { startThread: typeof startThread; sendToThread: typeof sendToThread; showThread: typeof showThread; findThreads?: typeof findThreads };
  /**
   * The agent backends jobs run on: `current()` starts new jobs (the owner's choice), `get(key)` follows a job on the
   * backend it started on. T3 alone (over `t3` and `questions`) when absent.
   */
  agents?: AgentBackends;
  questions?: { listQuestions: typeof listQuestions; answerQuestion: typeof answerQuestion };
  /** Brings the base branch up to date before a worktree is made from it. */
  fetchBase?: () => Promise<unknown>;
  share?: typeof shareImages;
  reviewRequest?: typeof handleReviewRequest;
  timing?: { quietMs: number; retryMs: number };
  events?: BotEvents;
  /** Time and timers. Tests pass a fake one and move it forward instead of sleeping. */
  clock?: Clock;
  /**
   * The owner's own conversations in every connected chat but `except` (a chat kind), for copies of an approval card
   * (`src/chat/mirrors.ts`). None when absent: cards stay in the job's thread.
   */
  ownerSpaces?: (except: string) => Promise<string[]>;
  /** Reads the profile's usage-limit policy (tests override to avoid disk state). */
  readUsageLimit?: () => UsageLimitConfig;
  /** Reads T3's global fallback model selection, used as a quick option when asking in chat on T3. */
  readT3Fallback?: () => UsageLimitFallback | null;
}

/**
 * The bot's side of a chat thread: starts a worker for a request, hands it what people say next,
 * and posts what it answers. Everything the chat sees goes through here.
 */
export const createBot = ({
  config, chat, deliver, store, loadIndex, loadKnowledge, logger,
  t3 = { startThread, sendToThread, showThread, findThreads },
  questions = { listQuestions, answerQuestion },
  agents = singleBackend(createT3Backend({ bin: config.t3Bin, cli: t3, questions })),
  fetchBase = () => run('git', ['-C', config.project, 'fetch', config.remote, '--quiet']),
  share = shareImages,
  reviewRequest = handleReviewRequest,
  timing = { quietMs: FOLLOW_UP_QUIET_MS, retryMs: FOLLOW_UP_RETRY_MS },
  events = () => {},
  clock = systemClock,
  ownerSpaces = async () => [],
  readUsageLimit = () => readAgentBackend(config.profileDir).usageLimit ?? DEFAULT_USAGE_LIMIT,
  readT3Fallback = () => {
    const t3 = readT3Providers();
    if (!t3?.fallbackInstance || !t3.fallbackModel) return null;
    return { backend: 't3', provider: t3.fallbackInstance, model: t3.fallbackModel };
  },
}: BotDeps) => {
  const { allJobs, getJob, putJob } = store;
  const now = (): number => clock.now();
  /** Everything the bot is doing for a job or a batch right now, so tests and shutdown can wait for it. */
  const inFlight = createTracker();

  /**
   * Changes a job from its latest saved state, in one step. A job read before an `await` may be stale by the time
   * it is written back, which would undo what a poll or another message saved in between.
   */
  const updateJob = (key: string, change: (job: Job) => Partial<Job>): void => {
    const job = getJob(key);
    if (job) putJob(key, { ...job, ...change(job) });
  };

  /** The backend a job runs on: the one it started on. */
  const agentOf = (job: Pick<Job, 'backend'>): AgentBackend => agents.get(job.backend ?? 't3');

  /**
   * A kernel brief's knowledge for its run: the snapshot it searches, and its standing context written to a file in
   * the profile (never the worktree), for the compaction hook and the repeats. Undefined when the brief has no kernel.
   */
  const kernelRun = (key: string, knowledge: BriefKnowledge | null, standing: string | null): RunKnowledge | undefined => {
    if (!knowledge || standing === null) return undefined;
    const standingFile = writeStanding(config.profileDir, key, standing);
    // A new brief is also when old snapshots are cleaned up, which can leave other threads' files unused.
    tidyStanding();
    return { notesDir: knowledge.readDir, standingFile };
  };

  /** Removes the standing files no thread can use any more. Never with `knowledge.pull` off. */
  const tidyStanding = (): void => {
    if (!config.profile?.knowledge?.pull) return;
    try {
      const removed = pruneStanding(config.profileDir, allJobs());
      if (removed.length) logger.info(`Removed ${removed.length} standing-context file(s) no thread can use any more.`);
    } catch (error: unknown) {
      logger.warn(`Could not tidy the standing-context files: ${errorMessage(error)}`);
    }
  };

  /** The standing context to send before this follow-up: every `RESEND_EVERY`th one, to an agent without the hook. */
  const repeatStanding = (job: Job, sent: number): string | null => {
    if (!job.standing || agentOf(job).compactionHook || sent % RESEND_EVERY !== 0) return null;
    try { return readFileSync(job.standing, 'utf8').trim(); } catch { return null; }
  };
  /** A job's questions: none on a backend that has no way to show them. */
  const questionsOf = (job: Pick<Job, 'backend'>) => agentOf(job).questions ?? { list: async (): Promise<QuestionRequest[]> => [], answer: async (): Promise<void> => {} };

  /** Tells the thread when an image in `text` went to an agent that can't see images: it only has the path. Never throws. */
  const warnImages = async (agent: AgentBackend, channel: string, threadTs: string, text: string): Promise<void> => {
    if (!agent.images || !attachedImages(text, join(config.profileDir, 'attachments')).length) return;
    const sees = await agent.images().catch(() => false);
    if (!sees) await notify(channel, threadTs, { kind: 'images-unsupported', agent: agent.label }).catch((error: unknown) => logger.warn(`Couldn't say ${agent.label} can't see images: ${errorMessage(error)}`));
  };

  /** Paths a reply may name. Inside these, a local path is shown from the repository root. */
  const basePathRoots = { repos: [config.project, ...config.repositories.map((repo) => repo.path)], worktrees: [join(homedir(), '.t3/worktrees'), join(homedir(), '.serra/worktrees')] };
  const isOrcaJob = (job: Pick<Job, 'backend'>): boolean => job.backend === 'orca' || (job.backend?.startsWith('orca:') ?? false);
  const pathRootsFor = (job: Pick<Job, 'backend'>) =>
    isOrcaJob(job) ? { repos: basePathRoots.repos, worktrees: [...basePathRoots.worktrees, orcaWorktreesDir()] } : basePathRoots;

  /** A person's name as the chat shows it, safe to use as a speaker label. */
  const displayName = async (user: PersonId): Promise<string> => speakerName(await chat.displayName(user));

  /**
   * Whether `person` is the owner, by the owner's ID in the chat that person is in: each chat knows the owner by its own
   * ID, so the same number in another chat is someone else. A chat that isn't connected has no owner.
   */
  const isOwner = (person: PersonId): boolean => {
    try { return person === chat.owner(person); } catch { return false; }
  };
  /** Who may ask the bot for work: the owner, and the people they added. */
  const isAllowed = (person: PersonId): boolean => isOwner(person) || config.allowed.has(person);

  /** The label a message carries to the worker. Only the owner's ID gets the owner marker. */
  const speaker = async (user: string): Promise<string> =>
    isOwner(user) ? `${config.ownerName} (your owner)` : displayName(user);

  /** The message with the bot's own mention removed and other mentions as names, so the worker sees who was addressed. */
  const read = (conversation: string, text: string): Promise<InboundText> =>
    chat.read(conversation, text, async (user) => (isOwner(user) ? config.ownerName : displayName(user)));
  const toReadable = async (conversation: string, text: string): Promise<string> => (await read(conversation, text)).text;

  const messageContent = async (conversation: string, text: string, files: IncomingFile[] = [], limit = MAX_ATTACHMENTS): Promise<string> =>
    [await toReadable(conversation, text), await chat.receiveFiles(conversation, files, limit)].filter(Boolean).join('\n\n');

  /**
   * The messages before the mention when the bot is called into an existing thread, so a brainstorm or a review
   * request arrives with its discussion. When too long, the oldest are dropped and the cut is stated.
   */
  /** `withoutBot`: leave out this bot's own messages (a fresh session after knowledge was taken back). */
  /** `others` collects everyone besides the owner and the bot whose earlier message the worker may read. */
  const threadContext = async (msg: IncomingMessage, { withoutBot = false, others }: { withoutBot?: boolean; others?: Set<string> } = {}): Promise<string> => {
    if (msg.threadTs === msg.messageTs) return NO_THREAD;
    const history = await chat.history({ conversation: msg.channel, thread: msg.threadTs }, msg.messageTs);
    if (!history) return `(${config.name} could not read the earlier messages in this thread. Say so if you need them.)`;

    const nameOf = async (from: (typeof history.lines)[number]['from']): Promise<string> => {
      switch (from.kind) {
        case 'self': return config.name;
        case 'person': return speaker(from.id);
        case 'bot': return from.name ? `${speakerName(from.name)} (bot)` : 'unknown';
        case 'unknown': return 'unknown';
      }
    };

    const context: { preview: string; text: string; files: IncomingFile[] }[] = [];
    for (const m of history.lines) {
      // The earlier worker's replies, cards and files may carry what was taken back: a fresh session doesn't get them.
      if (withoutBot && (m.from.kind === 'self' || m.from.kind === 'bot')) continue;
      // A meeting sent in a thread (SERRA-62) was turned away, not read: its text and files never reach a worker.
      if (meetingRequest(m.text).trigger) continue;
      const text = await toReadable(msg.channel, m.text);
      const files = m.files;
      if (!text && !files.length) continue;
      const speaker = await nameOf(m.from);
      if (m.from.kind !== 'self' && !(m.from.kind === 'person' && isOwner(m.from.id))) others?.add(speaker);
      // Reserve room for rendered paths, failure explanations and inspection instructions before selecting context.
      const attachmentBudget = files.length ? ' '.repeat(700 + files.length * (1_000 + config.profileDir.length)) : '';
      context.push({ preview: `${speaker}: ${text}${attachmentBudget}`, text: `${speaker}: ${text}`, files });
    }
    if (context.length === 0) return NO_THREAD;
    // Select context before downloading, and spend a single five-file budget on its newest attachments.
    const count = newestThatFit(context.map((line) => line.preview)).length;
    const selected = count ? context.slice(-count) : [];
    const lines: string[] = [];
    let remaining = MAX_ATTACHMENTS;
    for (const item of selected.toReversed()) {
      const attachments = await chat.receiveFiles(msg.channel, item.files, remaining);
      remaining = Math.max(0, remaining - item.files.length);
      lines.unshift([item.text, attachments].filter(Boolean).join('\n'));
    }
    const dropped = context.length - selected.length;
    const cut =
      dropped > 0 || history.more ? `(${dropped} older messages left out, and more may exist. Ask if you need them.)\n` : '';
    return quoteThread(cut + lines.join('\n'));
  };

  /**
   * Mark a job's proposals folder with others who wrote in its thread, before their words reach the worker. A failure
   * throws, so the words aren't passed on: an unmarked note would be approved as the owner's own.
   */
  const markSpeakers = async (job: Job, names: Iterable<string>): Promise<void> => {
    addThreadSpeakers(config.knowledgeDir, threadProposalsFolder(job.channel, job.threadTs), names, { who: await speaker(job.requester), owner: isOwner(job.requester), via: 'slack' });
  };

  /** The acknowledgement on a message (Slack: 👀): the bot has it, and it goes away with the reply. */
  const setEyes = (channel: string, ts: string, on: boolean): Promise<void> => chat.acknowledge({ conversation: channel, id: ts }, on);

  /** The chat's native "working on it" status is best effort: the acknowledgement still shows work if it's unavailable. */
  const loading = new Map<string, { on: boolean; at: number }>();
  const setLoading = async (channel: string, threadTs: string, on: boolean, force = false): Promise<void> => {
    const key = jobKey(channel, threadTs);
    const previous = loading.get(key);
    if (!on && previous?.on === false) return;
    if (!force && (on ? previous?.on && now() - previous.at < LOADING_REFRESH_MS : !previous?.on)) return;
    loading.set(key, { on, at: now() });
    await chat.setWorking({ conversation: channel, thread: threadTs }, on);
  };

  const finishLoading = async (key: string, job: Job): Promise<void> => {
    await setLoading(job.channel, job.threadTs, false, job.loadingRequested === true);
    updateJob(key, () => ({ loadingRequested: false }));
  };

  /** Removes the 👀 from the messages a reply answers, and returns which ones, to take them off the job. */
  const clearEyes = async (job: Job): Promise<string[]> => {
    const cleared = pendingReactions(job);
    for (const ts of cleared) await setEyes(job.channel, ts, false);
    return cleared;
  };

  const notify = (channel: string, threadTs: string, notice: Notice): Promise<unknown> =>
    chat.notice({ conversation: channel, thread: threadTs }, notice);

  /** Jobs whose thread was told Orca is down during this outage, so a 15 s poll doesn't repeat it. */
  const orcaDownNotified = new Set<string>();
  /** Tells a followed job's thread once that Orca can't be reached; idle follow-up checks stay quiet. */
  const noticeOrcaDown = async (key: string, job: Pick<Job, 'channel' | 'threadTs' | 'phase'>, error: unknown): Promise<void> => {
    if (!followed(job.phase)
      || !(error instanceof OrcaError) || (error.code !== 'runtime_unavailable' && error.code !== 'missing_binary')
      || orcaDownNotified.has(key)) return;
    orcaDownNotified.add(key);
    await notify(job.channel, job.threadTs, { kind: 'orca-unavailable' })
      .catch((failure: unknown) => logger.warn(`Couldn't say Orca isn't running in ${key}: ${errorMessage(failure)}`));
  };

  const refuse = (msg: IncomingMessage): Promise<void> => notify(msg.channel, msg.threadTs, { kind: 'refused' }).then(() => undefined);

  /**
   * The error itself goes to the log and the app (the `failure` event). It can be raw `t3` or `git` output, so the
   * thread gets a short reason (`shortError`: no command output, no local paths) only through `deliver`, when the chat
   * confirms that the owner alone can see it: their own DM. Anywhere else the owner gets a fixed sentence pointing at the app, and teammates a plain one.
   */
  const reportFailure = async (channel: string, threadTs: string, key: string, error: unknown, user?: string): Promise<void> => {
    await setLoading(channel, threadTs, false, getJob(key)?.loadingRequested === true);
    updateJob(key, () => ({ loadingRequested: false }));
    const message = errorMessage(error);
    logger.error(`Failed handling ${key}: ${message}`);
    events('failure', { key, error: message.slice(0, 500) });
    const post = async (): Promise<void> => {
      if (user !== undefined && isOwner(user)) {
        const detail = await deliver({ target: { conversation: channel, thread: threadTs }, requester: user, hearing: { kind: 'owner-only' } },
          { op: 'send', out: { kind: 'failure-detail', line: shortError(error) } });
        if (detail.ok) return;
      }
      await notify(channel, threadTs, { kind: 'failed', owner: user !== undefined && isOwner(user) });
    };
    await post().catch((failure: unknown) => logger.error(`Could not report the failure in ${key}: ${errorMessage(failure)}`));
  };

  /**
   * Who will see the bot's reply in this thread, for its brief. A thread the chat won't describe counts as outside:
   * the brief then carries only what may be said there.
   */
  const replyVisibility = async (msg: Pick<IncomingMessage, 'channel' | 'threadTs' | 'user'>): Promise<Visibility> => {
    const looked = await chat.audience({ conversation: msg.channel, thread: msg.threadTs }, msg.user);
    if (looked.ok) return looked.value;
    logger.warn(`Could not tell who can see ${msg.channel}, so its brief carries only what outsiders may hear.`);
    return 'external';
  };

  /**
   * The T3 thread an interrupted start already made for this request, or null. Only a thread no job follows, with this
   * title, made since the attempt: and, when the request's permalink is known, one whose brief names it. Without a
   * permalink a single candidate is taken; two are too ambiguous, so a new thread starts.
   */
  const earlierThread = async (title: string, attemptedAt: string, permalink: string | undefined): Promise<string | null> => {
    const agent = agents.current();
    const followed = new Set(allJobs().map(([, job]) => job.threadId));
    const since = new Date(Date.parse(attemptedAt) - 60_000).toISOString();
    const candidates = (await agent.list({ project: config.project, title, since })).filter((id) => !followed.has(id));
    if (!permalink) return candidates.length === 1 ? candidates[0]! : null;
    for (const id of candidates) {
      const { messages } = await agent.read(id, RECENT_MESSAGES);
      if (messages.some((message) => message.role === 'user' && message.text?.includes(permalink))) return id;
    }
    return null;
  };

  const startJob = async (msg: IncomingMessage, request: string, summary: string, trigger?: MessageTrigger): Promise<void> => {
    const others = new Set<string>();
    const [requester, permalink, thread, visibility] = await Promise.all([
      trigger ? Promise.resolve(msg.botId ? `Automated alert from bot ${msg.botId}` : `Automatically triggered message from user ${msg.user}`) : speaker(msg.user),
      chat.permalink({ conversation: msg.channel, id: msg.messageTs }),
      threadContext(msg, { others }),
      replyVisibility(msg),
    ]);

    await fetchBase();
    const knowledge = loadKnowledge ? loadKnowledge(visibility) : null;
    // Proposals this thread's worker writes land in a folder Serra stamps with who started the thread, so the owner sees
    // where a proposal came from without taking the worker's word for it.
    const proposalsFolder = loadKnowledge ? threadProposalsFolder(msg.channel, msg.threadTs) : undefined;
    if (proposalsFolder) {
      try {
        // The starter is named by `who`; the list is for everyone else.
        others.delete(requester);
        stampProposalsFolder(config.knowledgeDir, proposalsFolder, { who: requester, owner: !trigger && isOwner(msg.user), via: 'slack', ...(permalink ? { link: permalink } : {}), ...(others.size ? { others: [...others] } : {}) });
      } catch (error) {
        // Unmarked, a note from others' words would be approved as the owner's own, so their words aren't passed on.
        if (others.size) throw error;
        logger.warn(`Could not record where ${msg.channel}:${msg.threadTs}'s proposals come from: ${errorMessage(error)}`);
      }
    }
    const { brief, standing } = fillBriefWithStanding(config, knowledge ?? loadIndex(), { request, requester, permalink: permalink ?? 'link unavailable', thread, chat: chatOf(msg.channel),
      ...(proposalsFolder ? { proposalsFolder } : {}),
      ...(trigger ? { triggerInstructions: trigger.instructions } : {}) });
    const input = jobThreadInput(config, {
      // The branch and title come from what the person wrote, not the request with its attachment notes.
      summary, brief, now: new Date(now()),
    });
    const kernel = kernelRun(jobKey(msg.channel, msg.threadTs), knowledge, standing);
    // A replay of a held request whose start was cut off: its thread may exist already (INTAKE-010).
    const earlier = msg.attemptedAt
      ? await earlierThread(input.title, msg.attemptedAt, permalink ?? undefined).catch((error: unknown) => {
        logger.warn(`Couldn't look for a thread started before the restart for ${msg.channel}:${msg.threadTs}: ${errorMessage(error)}`);
        return null;
      })
      : null;
    if (earlier) logger.info(`Carrying on in T3 thread ${earlier}, started for ${msg.channel}:${msg.threadTs} before a restart.`);
    const agent = agents.current();
    const threadId = earlier ?? await agent.start({ ...worktreeRun(input), ...(kernel ? { knowledge: kernel } : {}) });
    await warnImages(agent, msg.channel, msg.threadTs, request);

    putJob(jobKey(msg.channel, msg.threadTs), {
      threadId,
      ...(agent.key === 't3' ? {} : { backend: agent.key }),
      channel: msg.channel,
      threadTs: msg.threadTs,
      requester: msg.user,
      pendingReactionTs: null,
      pendingReactions: [msg.messageTs],
      loadingRequested: true,
      nextTurnWaits: true,
      heard: [msg.messageTs],
      lastPostedRunId: null,
      phase: { state: 'following' },
      ownerFollows: isOwner(msg.user),
      ...(knowledge ? { visibility, knowledgeRead: knowledge.read, knowledgeDir: knowledge.readDir, request: summary.replace(/\s+/g, ' ').trim().slice(0, 300) } : {}),
      ...(kernel ? { standing: kernel.standingFile, followUps: 0 } : {}),
      branch: input.branch,
      unanswered: { text: request.slice(-UNANSWERED_LIMIT), ...(trigger ? { alert: trigger.instructions } : {}) },
      createdAt: new Date(now()).toISOString(),
      lastActivityAt: new Date(now()).toISOString(),
    });
    logger.info(`Started ${agent.label} thread ${threadId} for ${msg.channel}:${msg.threadTs}`);
    events('job_started', { key: jobKey(msg.channel, msg.threadTs), t3ThreadId: threadId, requester: msg.user });
  };

  /** One job's chat-facing work runs one step at a time, so a poll and a follow-up can't both post the same run. */
  const jobQueues = new Map<string, Promise<unknown>>();
  const exclusive = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = inFlight.track((jobQueues.get(key) ?? Promise.resolve()).then(work, work));
    jobQueues.set(key, next.catch(() => undefined));
    return next;
  };

  /** Takes the "still working" line away once its run has a reply. */
  const clearProgress = async (key: string, job: Job): Promise<void> => {
    if (job.phase.state === 'idle' && job.phase.leftover) {
      await chat.remove(messageIn(job, job.phase.leftover.ts));
      updateJob(key, (latest) => (latest.phase.state === 'idle' ? { phase: settle() } : {}));
      return;
    }
    const run = seenRun(job.phase);
    if (!run?.progress) return;
    await chat.remove(messageIn(job, run.progress.ts));
    updateJob(key, (latest) => ({ phase: withProgress(latest.phase, run.id, undefined) }));
  };

  /**
   * Where the worker's words for this job go. `deliver` checks right before each write that every page the worker
   * read is for whoever can see the thread then.
   */
  const deliveryFor = (job: Job): Delivery => ({ target: targetOf(job), requester: job.requester, hearing: { kind: 'thread', heard: heardIn(job) } });

  /**
   * Posts a run's reply, at least once and rarely twice. The intent is saved first, the post carries the run ID (Slack:
   * message metadata), and the run is recorded as posted as soon as the chat accepts it. A restart that finds the
   * intent still saved looks for that run in the thread (`chat.findReply`) before posting again, so only a crash while
   * the chat is answering the post, followed by a failed thread read, can post it twice. Nothing is ever lost.
   *
   * `out` is the worker's reply, written through `deliver`; when it refuses (or `out` is null), the notice goes in its
   * place: `notice`, or the one for the refusal. Returns the posted message's ID and whether a notice took its place.
   */
  const postReply = async (key: string, job: Job, runId: string, thread: Pick<T3Thread, 'activeRunId'>, out: WorkerOut | null, notice: Notice | null,
    inPlaceOf: InPlaceOf, { byWorker, owner = {}, ownerIfNotice = owner }: { byWorker: boolean; owner?: OwnerFlags; ownerIfNotice?: OwnerFlags }): Promise<{ id: string | undefined; notice: boolean }> => {
    const text = out && 'markdown' in out ? out.markdown.slice(0, INTENT_TEXT) : undefined;
    updateJob(key, () => ({ delivering: { runId, at: new Date(now()).toISOString(), ...(text === undefined ? {} : { text }), ...owner } }));
    let instead = notice;
    let id: string | undefined;
    if (out) {
      const sent = await deliver(deliveryFor(job), { op: 'send', out });
      if (sent.ok) id = sent.value;
      else {
        instead = refusalNotice(sent);
        if (sent.why === 'unconfirmed' && sent.error.kind === 'setup') {
          logger.error(`The chat won't say who can see ${key} (${sent.error.code}): update the chat app's permissions (docs/configuration.md) and reinstall it.`);
          events('failure', { key, error: `The chat won't say who can see this thread (${sent.error.code}). Update the chat app's permissions and reinstall it; until then replies there are held.` });
        }
      }
    }
    const flags = instead ? ownerIfNotice : owner;
    if (instead) {
      // A restart that finds this notice posted restores what a notice means for the owner, not what the reply would have.
      if (out) updateJob(key, (latest) => (latest.delivering ? { delivering: { ...latest.delivering, ...flags } } : {}));
      id = await chat.notice(targetOf(job), instead, inPlaceOf);
    }
    updateJob(key, (latest) => ({ lastPostedRunId: runId, delivering: undefined, phase: replied(latest.phase, thread.activeRunId), ...turnOver(latest, runId, byWorker), ...flags }));
    return { id, notice: instead !== null };
  };

  /**
   * A run that was never seen going (it started and ended between polls) answered the turn Serra sent last: that
   * turn's `nextTurnWaits` is spent, and must not carry over to a later run started in T3. Any run that answers a turn
   * Serra sent leaves nothing for another agent to take over.
   */
  const turnOver = (job: Job, runId: string, byWorker: boolean): Partial<Job> => byWorker ? {}
    : { unanswered: undefined, ...(seenRun(job.phase)?.id !== runId && job.nextTurnWaits !== undefined ? { nextTurnWaits: undefined } : {}) };

  /**
   * A run posted as an answer ends the usage-limit recovery that resumed the job, so a later limit gets its own. A run
   * that failed with a recovery open never gets here: `pollJob` ends it in Needs you.
   */
  const recoveryOver = (job: Job): Partial<Job> =>
    job.limitRecovery && !job.limitRecovery.done ? { limitRecovery: { ...job.limitRecovery, retryAt: undefined, done: true } } : {};

  /**
   * Posts the worker's review request in the code-review channel through `deliver`: only when everyone there may hear
   * what this thread's worker was told, and whoever sees this thread now may too, checked right before it's sent.
   * Otherwise it's the owner's to check and post.
   */
  const postReview = (job: Job, channel: string, link: string): PostReview => async (markdown) => {
    const target: Target = { conversation: channel, thread: null };
    const sent = await deliver({ target, requester: chat.owner(target.conversation), hearing: { kind: 'elsewhere', heard: heardIn(job), source: { target: targetOf(job), requester: job.requester } } },
      { op: 'send', out: { kind: 'review', markdown, from: config.name, link } });
    if (!sent.ok) return sent.why === 'withheld' ? { ok: false, refused: true } : { ok: false, error: 'I couldn\'t confirm who can see the review channel or this thread just now' };
    return { ok: true, link: await chat.permalink({ conversation: channel, id: sent.value }) };
  };

  /** Uploads one file the reply attaches into the job's thread, through `deliver`. */
  const uploadFor = (job: Job): Upload => async (file) => {
    const sent = await deliver(deliveryFor(job), { op: 'upload', file });
    return sent.ok ? sent.value : 'refused';
  };

  /**
   * Posts a finished run's reply. A run the worker started on its own (following CI or a bot's review) edits one
   * status message instead, unless it needs someone: a `Needs` line, a review request, an upload or a first cc.
   */
  const postRunResult = async (key: string, job: Job, thread: T3Thread, workerReply: string, byWorker: boolean, runId: string): Promise<void> => {
    // The worker names the pages it used on a last line; that line is Serra's, never posted. Kept once per run.
    const { reply, cited, missing } = takeKnowledgeUsed(workerReply);
    /** Recorded once the reply is in the thread: a withheld or replaced reply used nothing anyone saw. */
    const recordUse = (): void => {
      const readable = job.knowledgeRead;
      if (!readable) return;
      try {
        recordKnowledgeUse(config.profileDir, { at: new Date(now()).toISOString(), runId, visibility: job.visibility ?? 'owner',
          cited: cited.filter((path) => path in readable), offered: Object.keys(readable).length,
          // What was asked and the start of the answer, so Overview can show what each page did. Kept in the profile only.
          ...(job.request ? { request: job.request } : {}), reply: reply.replace(/\s+/g, ' ').trim().slice(0, 400),
          ...(missing.length ? { missing } : {}) });
      } catch (error) { logger.warn(`Could not record which knowledge ${key} used: ${errorMessage(error)}`); }
    };
    // A reply the worker wrote with knowledge the owner has since taken back isn't posted: it may repeat that text.
    // When the chat can't say who sees the thread, nothing is posted yet: the next poll tries again.
    const check = !QUIET.test(reply) && loadKnowledge ? await revocation(job) : null;
    const setup = check?.unknown ? check.setup : undefined;
    const problem = setup?.problem;
    if (check?.unknown && !setup) {
      logger.warn(`Could not confirm who can see ${key}; the reply waits for the next check.`);
      return;
    }
    if (setup) {
      // Asking again won't help: the owner is told what to fix, and the thread gets a notice instead of the reply.
      logger.error(`The chat won't say who can see ${key} (${setup.code}): update the chat app's permissions (docs/configuration.md) and reinstall it.`);
      events('failure', { key, error: `The chat won't say who can see this thread (${setup.code}). Update the chat app's permissions and reinstall it; until then replies there are held.` });
    }
    /** A notice in place of the reply (a setup problem, or a withheld answer): it isn't the run's result. */
    let replaced: Notice | null = problem ? { kind: 'setup-problem', problem } : check && check.revoked.length > 0 ? { kind: 'withheld' } : null;
    const seen = seenRun(job.phase);
    const runMs = seen?.id === runId ? now() - Date.parse(seen.at) : undefined;
    const measured = { key, runId, byWorker, runMs, jobAgeMs: now() - Date.parse(job.createdAt), ...(replaced ? { notice: true } : {}) };
    await clearProgress(key, job);
    // The bot stopped while posting this run's reply (REPLY-009): if the thread has it, it isn't posted again.
    const recovered = job.delivering?.runId === runId
      ? await chat.findReply(targetOf(job), { runId, at: job.delivering.at, ...(job.delivering.text === undefined ? {} : { text: job.delivering.text }) })
      : null;
    if (recovered) {
      const cleared = await clearEyes(job);
      const { ownerFollows, ownerAskOpen } = job.delivering ?? {};
      updateJob(key, (latest) => ({ lastPostedRunId: runId, delivering: undefined, phase: replied(latest.phase, thread.activeRunId), ...withoutReactions(latest, cleared),
        ...turnOver(latest, runId, byWorker), ...recoveryOver(latest), ...(ownerFollows === undefined ? {} : { ownerFollows }), ...(ownerAskOpen === undefined ? {} : { ownerAskOpen }),
        ...(byWorker ? { statusTs: recovered } : { statusTs: undefined }), lastActivityAt: new Date(now()).toISOString() }));
      await finishLoading(key, job);
      logger.info(`The reply to ${runId} in ${key} was posted before a restart; not posting it again.`);
      recordUse();
      events('reply', { ...measured, kind: byWorker ? 'status_posted' : 'reply', recovered: true });
      return;
    }
    if (!replaced && QUIET.test(reply)) {
      // Nothing to say: the 👀 goes away, which tells the thread the message was seen.
      const cleared = await clearEyes(job);
      updateJob(key, (latest) => ({ lastPostedRunId: runId, delivering: undefined, phase: replied(latest.phase, thread.activeRunId), ...turnOver(latest, runId, byWorker), ...withoutReactions(latest, cleared), ...recoveryOver(latest) }));
      await finishLoading(key, job);
      events('reply', { ...measured, kind: 'quiet' });
      return;
    }
    /** The worker's reply as it will be posted, or null when a notice takes its place. */
    let markdown: string | null = null;
    let reviewPosted = false;
    let uploaded = false;
    if (!replaced) {
      const chatThread = await chat.permalink(messageIn(job, job.threadTs));
      const review = await reviewRequest(reply, {
        ...(config.reviewChannel ? { post: postReview(job, config.reviewChannel, chatThread ?? thread.link) } : {}),
        repositories: config.reviewRepos,
        ...(config.githubLogin ? { githubLogin: config.githubLogin } : {}),
        alreadyPosted: job.reviewRequestedPrs ?? [],
      });
      // A review request is its own post in another channel: recorded as soon as it is out, so no retry or restart posts it twice.
      const postedFor = review.postedFor;
      if (postedFor) updateJob(key, (latest) => ({ reviewRequestedPrs: [...new Set([...(latest.reviewRequestedPrs ?? []), postedFor])] }));
      reviewPosted = postedFor !== null;
      // Images go up first, so they sit in the thread just above the reply that refers to them. Checked again right
      // before uploading (each upload, through `deliver`) and before posting: who can see the thread, and what its
      // worker was told, can change meanwhile. The chat can't say who sees the thread before anything is uploaded: the
      // reply waits for the next check. A review request already posted is recorded first, so the retry doesn't post it twice.
      const before = loadKnowledge ? await revocation(job) : null;
      if (before?.unknown) {
        logger.warn(`Could not confirm who can see ${key} before uploading; the reply waits for the next check.`);
        return;
      }
      if (before && before.revoked.length > 0) replaced = { kind: 'withheld' };
      else {
        const shared = await share(review.reply, uploadFor(job), isOrcaJob(job) ? [orcaWorktreesDir()] : []);
        uploaded = shared !== review.reply;
        markdown = localLinksToText(shared, pathRootsFor(job)).trim() || (agentOf(job).key === 't3' ? '(No reply text. Check the T3 thread.)' : '(No reply text. Check the transcript in Serra › Jobs.)');
      }
    }
    // The owner is pinged for a new blocker, and cc'd once so they follow a thread someone else started. Not on every reply.
    const blocked = markdown !== null && needsOwner(markdown, config.ownerName);
    const ownerFollows = job.ownerFollows ?? isOwner(job.requester);
    const notice = ownerNotice({ blocked, askOpen: job.ownerAskOpen ?? false, ownerFollows });
    /** How a notice standing in for the reply tells the owner: a notice is never a blocker. */
    const noticeNotify = ownerNotice({ blocked: false, askOpen: job.ownerAskOpen ?? false, ownerFollows });

    // Someone still has a 👀 on their message: this reply may be all they get, so it is a real post.
    const someonePending = pendingReactions(job).length > 0;
    if (byWorker && !someonePending && !blocked && !reviewPosted && !uploaded && notice === 'none') {
      const out: WorkerOut | null = markdown === null ? null : { kind: 'status', markdown, link: thread.link, runId, updatedAt: now() };
      let edited = false;
      let withheld = false;
      if (job.statusTs) {
        const ref = messageIn(job, job.statusTs);
        // A status message someone deleted can't be edited: a new one takes its place.
        const revised = out ? await deliver(deliveryFor(job), { op: 'revise', ref, out }).catch((error: unknown) => {
          logger.debug(`Editing the status message in ${key} failed: ${errorMessage(error)}`);
          return null;
        }) : null;
        if (revised?.ok) edited = true;
        else if (revised || replaced) {
          const instead = revised && !revised.ok ? refusalNotice(revised) : replaced;
          if (instead) {
            edited = await chat.replaceWithNotice(ref, instead, 'status');
            withheld = edited;
          }
        }
      }
      // A new post in place of a failed edit is checked again first, by `deliver`: time has passed.
      const posted = edited ? null : await postReply(key, job, runId, thread, out, replaced, { runId, frame: 'status' }, { byWorker });
      const statusTs = edited ? job.statusTs : posted?.id;
      updateJob(key, (latest) => ({
        lastPostedRunId: runId,
        delivering: undefined,
        ...turnOver(latest, runId, byWorker),
        ...recoveryOver(latest),
        phase: replied(latest.phase, thread.activeRunId),
        ...(statusTs ? { statusTs } : {}),
        lastActivityAt: new Date(now()).toISOString(),
      }));
      await finishLoading(key, job);
      if (!(replaced || withheld || posted?.notice)) recordUse();
      events('reply', { ...measured, ...(replaced || withheld || posted?.notice ? { notice: true } : {}), kind: edited ? 'status_edited' : 'status_posted' });
      return;
    }

    const ownerAfter = (told: OwnerNotify, needs: boolean, latest: Job) => ({
      ownerFollows: ownerFollows || told !== 'none' || latest.ownerFollows === true,
      // The owner may have answered while this reply was being posted.
      ownerAskOpen: needs && (told === 'callout' || latest.ownerAskOpen === true),
    });
    const out: WorkerOut | null = markdown === null ? null : { kind: 'reply', markdown, link: thread.link, notify: notice, runId };
    const posted = await postReply(key, job, runId, thread, out, replaced, { runId, frame: 'reply', link: t3LinkOf(thread.link), notify: noticeNotify },
      { byWorker, owner: out ? ownerAfter(notice, blocked, job) : ownerAfter(noticeNotify, false, job), ownerIfNotice: ownerAfter(noticeNotify, false, job) });
    // A notice that took the reply's place is no blocker, and tells the owner as a notice does.
    const [told, needs] = posted.notice ? [noticeNotify, false] : [notice, blocked];
    const cleared = await clearEyes(job);
    updateJob(key, (latest) => ({
      lastPostedRunId: runId,
      phase: replied(latest.phase, thread.activeRunId),
      ...withoutReactions(latest, cleared),
      ...ownerAfter(told, needs, latest),
      // The next status update goes below this reply, not into a message further up.
      statusTs: undefined,
      ...recoveryOver(latest),
      lastActivityAt: new Date(now()).toISOString(),
    }));
    await finishLoading(key, job);
    if (!posted.notice) recordUse();
    events('reply', { ...measured, ...(posted.notice ? { notice: true } : {}), kind: 'reply', needsOwner: needs, reviewRequested: reviewPosted });
    if (told === 'callout') events('needs_owner', { key });
  };

  /**
   * A run someone is waiting on that has gone on for a few minutes shows the worker's latest note in one line,
   * edited as the note changes, so the thread isn't just 👀 for half an hour. The line goes when the reply comes.
   */
  const showProgress = async (key: string, job: Job, next: Extract<PollStep, { do: 'follow' }>, messages: T3Message[]): Promise<void> => {
    const { runId } = next;
    if (next.firstSight) {
      // A line left from an earlier run goes first: it belongs to the run being replaced.
      await clearProgress(key, job);
      // The first sight of a run binds the turn Serra sent to it. A run the worker started on its own leaves that
      // turn for the run that answers it.
      // `pollJob` left any wait before following a run: the run seen replaces what the job followed.
      updateJob(key, () => ({ phase: seeRun({ id: runId, at: new Date(now()).toISOString(), waits: next.waits }),
        ...(next.byWorker ? {} : { nextTurnWaits: undefined }) }));
      return;
    }
    const run = seenRun(job.phase);
    if (!run || now() - Date.parse(run.at) < PROGRESS_AFTER_MS || !next.waits) return;
    const note = latestNote(runId, messages);
    if (!note) return;
    const text = `⏳ Still on it: ${oneParagraph(localLinksToText(note, pathRootsFor(job)))}`;
    if (run.progress?.text === text) return;
    // A progress note is the worker's own words: none from a thread whose knowledge was taken back, checked by
    // `deliver` right before it goes out.
    const out: WorkerOut = { kind: 'progress', text };
    if (run.progress) {
      const ts = run.progress.ts;
      const revised = await deliver(deliveryFor(job), { op: 'revise', ref: messageIn(job, ts), out })
        .catch((error: unknown) => { logger.debug(`Editing the progress line in ${key} failed: ${errorMessage(error)}`); return null; });
      if (revised && !revised.ok) return;
      updateJob(key, (latest) => ({ phase: withProgress(latest.phase, runId, { ts, text }) }));
      return;
    }
    const sent = await deliver(deliveryFor(job), { op: 'send', out });
    if (!sent.ok) return;
    updateJob(key, (latest) => ({ phase: withProgress(latest.phase, runId, { ts: sent.value, text }) }));
    // Posting any message clears Slack's native status, even when it is only a progress update.
    await setLoading(job.channel, job.threadTs, true, true);
    events('progress_shown', { key, runId, afterMs: now() - Date.parse(run.at) });
  };

  /**
   * A tool approval (question id `permission`) or usage-limit recovery choice (`usage_limit`) is owner-only.
   */
  const isApproval = (card: Pick<QuestionCard, 'questions'> | undefined): boolean =>
    card?.questions.some((item) => item.id === 'permission' || item.id === 'usage_limit') === true;
  const mayAnswer = (job: Job, user: string, card?: QuestionCard): boolean =>
    isAllowed(user) && (isOwner(user) || (user === job.requester && !isApproval(card)));

  /**
   * Takes a question card down: it shows the answers chosen, through `deliver`, since the questions are the worker's
   * words. A card closed because its thread's knowledge was taken back, or that `deliver` refuses, gets fixed copy.
   */
  const clearQuestion = async (key: string, job: Job, answeredBy?: string, state = cardOf(job), closed = false): Promise<void> => {
    if (!state) return;
    updateJob(key, (latest) => ({ phase: stopWaiting(latest.phase) }));
    await closeCard(key, job, state, answeredBy, closed);
    await closeCopies(key, state, answeredBy, closed);
  };

  /**
   * Who answered, as `conversation`'s chat shows it: the person who pressed, in their own chat; elsewhere the owner, by
   * their ID there (only the owner answers a copy), and the chat it was answered in, so no ID crosses chats.
   */
  const answeredAs = (conversation: string, answeredBy: string | undefined): { by?: PersonId; via?: string } => {
    if (answeredBy === undefined) return {};
    if (kindOf(answeredBy) === kindOf(conversation)) return { by: answeredBy };
    const owner = ownerIn(conversation);
    return { ...(owner ? { by: owner } : {}), via: kindOf(answeredBy) };
  };
  /** The owner's ID in `conversation`'s chat, or null when that chat isn't connected. */
  const ownerIn = (conversation: string): PersonId | null => {
    try { return chat.owner(conversation); } catch { return null; }
  };

  /** The card in the job's thread, once closed: the answers, through `deliver`, or fixed copy. */
  const closeCard = async (key: string, job: Job, state: QuestionCard, answeredBy: string | undefined, closed: boolean): Promise<void> => {
    const ref = messageIn(job, state.ts);
    if (!closed) {
      const revised = await deliver(deliveryFor(job), { op: 'revise', ref, out: { kind: 'answered', card: state, ...answeredAs(job.channel, answeredBy) } })
        .catch((error: unknown) => { logger.debug(`Updating the question in ${key} failed: ${errorMessage(error)}`); return null; });
      if (revised === null || revised.ok) return;
      // Not knowing who can see the thread isn't knowledge taken back: the card says only that it's over.
      if (revised.why === 'unconfirmed') {
        await chat.replaceWithNotice(ref, { kind: 'question-over', answered: answeredBy !== undefined });
        return;
      }
    }
    await chat.replaceWithNotice(ref, { kind: 'question-closed' });
  };

  /** A copy in the owner's own conversation is written to under the owner-only rule, like the copy itself. */
  const copyDelivery = (conversation: string, owner: PersonId): Delivery => ({ target: { conversation, thread: null }, requester: owner, hearing: { kind: 'owner-only' } });

  /** Fixed copy for a closed copy: what a stale one says when its chat is back. */
  const staleNotice = (shows: StaleCopy['shows']) => (shows === 'closed' ? { kind: 'question-closed' } as const : { kind: 'question-over', answered: shows === 'answered' } as const);

  /**
   * Every copy of a closed card shows it's done: the answer chosen (through `deliver`, owner-only), else fixed copy. A
   * copy whose chat is down now is kept on the job and tried again on later polls (`retryStaleCopies`).
   */
  const closeCopies = async (key: string, state: QuestionCard, answeredBy: string | undefined, closed: boolean): Promise<void> => {
    const shows: StaleCopy['shows'] = closed ? 'closed' : answeredBy === undefined ? 'over' : 'answered';
    const stale: StaleCopy[] = [];
    for (const ref of state.mirrors ?? []) {
      const owner = ownerIn(ref.conversation);
      let done = false;
      if (!closed && owner) {
        done = await deliver(copyDelivery(ref.conversation, owner), { op: 'revise', ref, out: { kind: 'answered', card: state, ...answeredAs(ref.conversation, answeredBy) } })
          .then((revised) => revised.ok, (error: unknown) => {
            logger.debug(`Updating the copy of the question in ${key} failed: ${errorMessage(error)}`);
            // Someone deleted the copy: nothing is left to show as done.
            return error instanceof MessageGone;
          });
      }
      if (!done) done = await chat.replaceWithNotice(ref, staleNotice(shows)).catch(() => false);
      if (!done) stale.push({ ...ref, shows, since: now() });
    }
    if (stale.length) {
      logger.info(`${stale.length} copy(ies) of the question in ${key} couldn't show it's done yet; trying again later.`);
      updateJob(key, (latest) => ({ staleCopies: [...(latest.staleCopies ?? []), ...stale] }));
    }
  };

  /** When each job's stale copies were last tried. */
  const staleTried = new Map<string, number>();
  /** Stale copies whose chat is back show they're done, with fixed copy. Tried at most once a minute per job. */
  const retryStaleCopies = async (key: string): Promise<void> => {
    const job = getJob(key);
    if (!job?.staleCopies?.length || now() - (staleTried.get(key) ?? 0) < STALE_COPY_RETRY_MS) return;
    staleTried.set(key, now());
    const left: StaleCopy[] = [];
    for (const copy of freshStale(job.staleCopies, now())) {
      const done = await chat.replaceWithNotice({ conversation: copy.conversation, id: copy.id }, staleNotice(copy.shows)).catch(() => false);
      if (!done) left.push(copy);
    }
    const id = (copy: StaleCopy): string => `${copy.conversation} ${copy.id}`;
    const tried = new Set(job.staleCopies.map(id));
    updateJob(key, (latest) => {
      // Copies added while these were tried stay.
      const kept = [...left, ...(latest.staleCopies ?? []).filter((copy) => !tried.has(id(copy)))];
      return { staleCopies: kept.length ? kept : undefined };
    });
  };

  /**
   * Approvals follow the owner (`src/chat/mirrors.ts`): a copy of an approval card for the owner's own request goes to
   * the owner's own conversation in each other connected chat, written under the owner-only rule. Each copy is saved
   * on the card; a copy that can't go out now is skipped, never posted later.
   */
  const copyToOwner = async (key: string, job: Job, card: QuestionCard): Promise<void> => {
    if (!mayFollowOwner(card) || !isOwner(job.requester)) return;
    const home = kindOf(job.channel);
    const spaces = (await ownerSpaces(home).catch(() => [])).filter((conversation) => kindOf(conversation) !== home);
    if (!spaces.length) return;
    const link = await chat.permalink(messageIn(job, card.ts)).catch(() => null);
    const copies: MessageRef[] = [];
    for (const conversation of spaces) {
      const owner = ownerIn(conversation);
      if (!owner) continue;
      const sent = await deliver(copyDelivery(conversation, owner), { op: 'send', out: { kind: 'question', card, to: owner, copyOf: { chat: home, link } } })
        .catch((error: unknown) => { logger.warn(`Couldn't copy the approval in ${key} to ${kindOf(conversation)}: ${errorMessage(error)}`); return null; });
      if (sent?.ok) {
        copies.push({ conversation, id: sent.value });
        // Saved as each one goes out: a tap on this copy while the next is still being sent is found.
        updateJob(key, (latest) => {
          const open = cardOf(latest);
          return open?.requestId === card.requestId && open.nonce === card.nonce ? { phase: waitFor(latest.phase, { ...open, mirrors: [...copies] }) } : {};
        });
        events('approval_copied', { key, requestId: card.requestId, chat: kindOf(conversation) });
      } else if (sent) logger.info(`Didn't copy the approval in ${key} to ${kindOf(conversation)}: ${sent.why}.`);
    }
  };

  const showQuestion = async (key: string, job: Job, thread: T3Thread, request: T3QuestionRequest): Promise<void> => {
    if (cardOf(job)?.requestId === request.requestId) return;
    if (cardOf(job)) await clearQuestion(key, job);
    // A question card is the worker's own words too: a thread whose knowledge was taken back gets a stop instead,
    // checked before the card would be posted. When the chat can't say who sees the thread, the card waits.
    const check = loadKnowledge ? await revocation(job) : null;
    if (check?.unknown) return;
    if (check && check.revoked.length > 0) {
      await questionsOf(job).answer(job.threadId, request.requestId, Object.fromEntries(request.questions.map((item) => [item.id, 'Stop here: some knowledge you used has been made private. Do nothing more.'])))
        .catch((error: unknown) => logger.warn(`Could not stop the question in ${job.threadId}: ${errorMessage(error)}`));
      await notify(job.channel, job.threadTs, { kind: 'withheld' });
      updateJob(key, () => ({ lastActivityAt: new Date(now()).toISOString() }));
      return;
    }
    const state: QuestionCard = { ...request, ts: '', index: 0, answers: {}, nonce: randomBytes(16).toString('hex'), runId: thread.activeRunId ?? thread.latestRunId };
    const recipient = isAllowed(job.requester) && !isApproval(request) ? job.requester : chat.owner(job.channel);
    // Checked again by `deliver` right before the card goes out. Refused, the next poll decides again.
    const posted = await deliver(deliveryFor(job), { op: 'send', out: { kind: 'question', card: state, to: recipient } });
    if (!posted.ok) return;
    updateJob(key, (latest) => ({ phase: waitFor(latest.phase, { ...state, ts: posted.value }), ownerFollows: latest.ownerFollows || isOwner(recipient) }));
    events('question_shown', { key, requestId: request.requestId, count: request.questions.length });
    await copyToOwner(key, getJob(key) ?? job, { ...state, ts: posted.value });
  };

  const questionFeedback = (job: Job, hint: Extract<Notice, { kind: 'question-hint' }>['hint']): Promise<unknown> =>
    notify(job.channel, job.threadTs, { kind: 'question-hint', hint });

  const RESUME_AFTER_LIMIT = 'The previous turn hit its usage limit before finishing. Inspect git status and git diff in this worktree first so you keep any partial work already made, then finish the request.';

  const resolveFallback = (job: Job, policy: UsageLimitConfig): UsageLimitFallback | null => {
    if (policy.fallback) return policy.fallback;
    if ((job.backend ?? 't3') === 't3') return readT3Fallback();
    return null;
  };

  /** Ends a rate-limited turn in Needs you (Failed) and notifies the chat thread once. */
  const failRateLimit = async (
    key: string,
    job: Job,
    runId: string,
    error: string,
    retried = false,
    retryTarget?: string,
  ): Promise<void> => {
    await clearProgress(key, job);
    const cleared = await clearEyes(job);
    await finishLoading(key, job);
    updateJob(key, (latest) => ({
      lastPostedRunId: runId,
      phase: settle(),
      ...withoutReactions(latest, cleared),
      ownerFollows: true,
      limitRecovery: undefined,
      lastActivityAt: new Date(now()).toISOString(),
    }));
    logger.error(`Usage limit stopped ${key}: ${error}`);
    events('failure', { key, error: error.slice(0, 500) });
    await notify(job.channel, job.threadTs, {
      kind: 'usage-limit',
      agent: agentOf(job).label,
      outcome: 'failed',
      ...(retried ? { retried: true } : {}),
      ...(retryTarget ? { retryTarget } : {}),
    }).catch((failure: unknown) => logger.warn(`Couldn't notify usage limit failure in ${key}: ${errorMessage(failure)}`));
  };

  /** Schedules one automatic retry at the limit reset time (or default 15 min backoff). */
  const scheduleWaitRecovery = async (
    key: string,
    job: Job,
    runId: string,
    error: string,
    resetAt: string | undefined,
  ): Promise<void> => {
    const at = now();
    const retryAt = nextRetryAt(resetAt, at);
    await clearProgress(key, job);
    await finishLoading(key, job);
    updateJob(key, () => ({
      lastPostedRunId: runId,
      phase: { state: 'following' },
      limitRecovery: { runId, mode: 'wait', retryAt, reason: error },
      lastActivityAt: new Date(at).toISOString(),
    }));
    await notify(job.channel, job.threadTs, {
      kind: 'usage-limit',
      agent: agentOf(job).label,
      outcome: 'wait',
      ...(resetAt ? { retryClock: formatRetryClock(retryAt) } : {}),
      waitLabel: formatRetryWait(retryAt, at),
    }).catch((failure: unknown) => logger.warn(`Couldn't notify scheduled retry in ${key}: ${errorMessage(failure)}`));
    logger.info(`${key} hit usage limit; scheduled retry at ${retryAt}`);
    events('usage_limit_recovery', { key, mode: 'wait', retryAt });
  };

  /** Retries once on the configured fallback provider/model or backend, preserving existing worktree/branch work. */
  const startFallbackRecovery = async (
    key: string,
    job: Job,
    runId: string,
    error: string,
    fallback: UsageLimitFallback,
  ): Promise<void> => {
    const label = formatFallbackLabel(fallback);
    const currentAgent = agentOf(job);
    await clearProgress(key, job);
    try {
      if (currentAgent.id === 't3' && fallback.backend === 't3' && currentAgent.reconfigure) {
        // Saved first, so a restart knows the retry is spent: owed again only if it never reached the agent (`reconcileJob`).
        updateJob(key, () => ({
          lastPostedRunId: runId,
          phase: { state: 'following' },
          loadingRequested: true,
          nextTurnWaits: true,
          limitRecovery: { runId, mode: 'fallback', target: label, reason: error },
          lastActivityAt: new Date(now()).toISOString(),
        }));
        await currentAgent.reconfigure(job.threadId, {
          ...(fallback.provider ? { provider: fallback.provider } : {}),
          ...(fallback.model ? { model: fallback.model } : {}),
        });
        await currentAgent.send(job.threadId, RESUME_AFTER_LIMIT);
      } else {
        const targetAgent = agents.forFallback
          ? agents.forFallback(fallback)
          : agents.get(fallback.backend === 't3' ? 't3' : fallback.backend === 'orca' ? (fallback.agent ? `orca:${fallback.agent}` : 'orca') : `acp:${fallback.agent ?? ''}`);
        // Briefed for who can see the thread now. The earlier agent's replies go along only while everyone there may
        // hear every page behind them; then those pages stay tracked for this agent too.
        const heard = loadKnowledge ? await revocation(job) : null;
        const knowledge = heard?.knowledge ?? null;
        const keepsReplies = !heard || (heard.revoked.length === 0 && job.knowledgeRead !== undefined);
        const others = new Set<string>();
        const thread = await threadContext({ channel: job.channel, threadTs: job.threadTs, messageTs: job.heard?.at(-1) ?? job.threadTs, user: job.requester, text: '', direct: false }, { withoutBot: !keepsReplies, others });
        if (loadKnowledge && others.size) await markSpeakers(job, others);
        const { unanswered } = job;
        const earlier = job.branch
          ? `\n\nEarlier work is on branch \`${job.branch}\`, which this worktree starts from. Inspect git status, git diff and git log first so you keep partial work.`
          : '\n\nInspect git status and git log first to continue any partial work from the previous turn.';
        const { brief, standing } = fillBriefWithStanding(config, knowledge ?? loadIndex(), {
          request: `${RESUME_AFTER_LIMIT}${earlier}${unanswered ? `\n\nThe request to finish:\n\n${unanswered.text}` : ''}`,
          requester: unanswered?.alert === undefined ? 'People in the thread' : 'An automated alert',
          permalink: 'link unavailable',
          thread,
          chat: chatOf(job.channel),
          ...(loadKnowledge ? { proposalsFolder: threadProposalsFolder(job.channel, job.threadTs) } : {}),
          ...(unanswered?.alert === undefined ? {} : { triggerInstructions: unanswered.alert }),
        });
        const input = jobThreadInput(config, { summary: job.request || 'continued on fallback', brief, now: new Date(now()) });
        const kernel = kernelRun(key, knowledge, standing);
        const newThreadId = await targetAgent.start({
          ...worktreeRun({
            ...input,
            ...(job.branch ? { baseRef: job.branch } : {}),
            ...(fallback.backend === 't3' && fallback.provider ? { provider: fallback.provider } : {}),
            ...(fallback.model ? { model: fallback.model } : {}),
          }),
          ...(kernel ? { knowledge: kernel } : {}),
        });
        updateJob(key, () => ({
          threadId: newThreadId,
          backend: targetAgent.key === 't3' ? undefined : targetAgent.key,
          branch: input.branch,
          ...(heard ? { visibility: heard.visibility, knowledgeDir: heard.knowledge.readDir,
            knowledgeRead: keepsReplies ? mergeRead(heard.knowledge.read, job.knowledgeRead ?? {}) : heard.knowledge.read } : {}),
          standing: kernel?.standingFile,
          followUps: kernel ? 0 : undefined,
          lastPostedRunId: null,
          phase: { state: 'following' },
          loadingRequested: true,
          nextTurnWaits: true,
          limitRecovery: { runId, mode: 'fallback', target: label, reason: error },
          lastActivityAt: new Date(now()).toISOString(),
        }));
      }
    } catch (failure: unknown) {
      await failRateLimit(key, job, runId, `${error} Fallback ${label} failed to start: ${shortError(failure)}`, true, label);
      return;
    }
    await setLoading(job.channel, job.threadTs, true, true);
    await notify(job.channel, job.threadTs, {
      kind: 'usage-limit',
      agent: currentAgent.label,
      outcome: 'fallback',
      target: label,
    }).catch((failure: unknown) => logger.warn(`Couldn't notify fallback recovery in ${key}: ${errorMessage(failure)}`));
    logger.info(`${key} hit usage limit; retrying once on ${label}`);
    events('usage_limit_recovery', { key, mode: 'fallback', target: label });
  };

  /** Shows an owner-only button card in chat asking how to handle a usage-limit failure. */
  const showUsageLimitCard = async (
    key: string,
    job: Job,
    runId: string,
    error: string,
    resetAt: string | undefined,
  ): Promise<void> => {
    const requestId = `${USAGE_LIMIT_CARD_PREFIX}${runId}`;
    if (cardOf(job)?.requestId === requestId) return;
    if (cardOf(job)) await clearQuestion(key, job);
    await clearProgress(key, job);
    await finishLoading(key, job);
    const at = now();
    const policy = readUsageLimit();
    const fallback = resolveFallback(job, policy);
    const retryAt = nextRetryAt(resetAt, at);
    const waitLabel = resetAt ? `Wait and retry at ${formatRetryClock(retryAt)}` : `Wait and retry in ${formatRetryWait(retryAt, at)}`;
    const options = [
      ...(fallback ? [{ label: `Retry on ${formatFallbackLabel(fallback)}`, description: 'Switch this job to the fallback model and continue.', value: 'fallback' }] : []),
      { label: waitLabel, description: 'Retry automatically once the limit resets.', value: resetAt ? `wait:${resetAt}` : 'wait' },
      { label: 'Leave in Needs you', description: 'Stop for now and handle it manually.', value: 'nothing' },
    ];
    const request: T3QuestionRequest = {
      requestId,
      questions: [{
        id: 'usage_limit',
        header: 'Usage limit',
        question: `${agentOf(job).label} hit its usage limit. How should I handle this job?`,
        options,
        allowCustomAnswer: false,
      }],
    };
    const state: QuestionCard = { ...request, ts: '', index: 0, answers: {}, nonce: randomBytes(16).toString('hex'), runId };
    const recipient = chat.owner(job.channel);
    const posted = await deliver(deliveryFor(job), { op: 'send', out: { kind: 'question', card: state, to: recipient } });
    if (!posted.ok) {
      await failRateLimit(key, job, runId, error);
      return;
    }
    updateJob(key, (latest) => ({
      phase: waitFor(latest.phase, { ...state, ts: posted.value }),
      ownerFollows: true,
      lastActivityAt: new Date(at).toISOString(),
    }));
    events('question_shown', { key, requestId, count: 1 });
  };

  /** Handles a rate-limited turn according to Settings › Worker › Usage limit, enforcing a 1-retry cap. */
  const handleRateLimit = async (
    key: string,
    job: Job,
    runId: string,
    error: string,
    resetAt: string | undefined,
  ): Promise<void> => {
    if (job.limitRecovery && !job.limitRecovery.done) {
      const target = job.limitRecovery.target;
      const detail = job.limitRecovery.mode === 'fallback' && target
        ? `Fallback ${target} also hit its usage limit.`
        : 'Retry also hit its usage limit.';
      await failRateLimit(key, job, runId, detail, true, target);
      return;
    }
    const policy = readUsageLimit();
    if (policy.action === 'nothing') {
      await failRateLimit(key, job, runId, error);
      return;
    }
    if (policy.action === 'wait') {
      await scheduleWaitRecovery(key, job, runId, error, resetAt);
      return;
    }
    if (policy.action === 'fallback') {
      const fallback = resolveFallback(job, policy);
      if (fallback) {
        await startFallbackRecovery(key, job, runId, error, fallback);
        return;
      }
      await failRateLimit(key, job, runId, `${error} No fallback model is configured.`);
      return;
    }
    await showUsageLimitCard(key, job, runId, error, resetAt);
  };

  /** Recheck T3 before accepting a selection: another client may already have answered the form. */
  const submitAnswer = async (key: string, job: Job, answer: QuestionAnswer, user: string, messageTs?: string): Promise<void> => {
    const state = cardOf(job);
    if (!state) return;
    if (isUsageLimitCardId(state.requestId)) {
      const choice = typeof answer === 'string' ? answer : answer[0] ?? 'nothing';
      const question = state.questions[state.index]!;
      const answers = { ...state.answers, [question.id]: answer };
      const rememberReply = (latest: Job): Partial<Job> => messageTs
        ? { answeredQuestionMessages: [...(latest.answeredQuestionMessages ?? []), messageTs].slice(-20) } : {};
      updateJob(key, rememberReply);
      await clearQuestion(key, job, user, { ...state, answers });
      const latest = getJob(key) ?? job;
      const runId = state.runId ?? latest.lastPostedRunId ?? 'usage-limit';
      const baseError = `${agentOf(latest).label} hit its usage or rate limit.`;
      if (choice === 'fallback') {
        const fallback = resolveFallback(latest, readUsageLimit());
        if (fallback) {
          await startFallbackRecovery(key, latest, runId, baseError, fallback);
          return;
        }
        await failRateLimit(key, latest, runId, `${baseError} No fallback model is configured.`);
        return;
      }
      if (choice === 'wait' || choice.startsWith('wait:')) {
        const resetAt = choice.startsWith('wait:') ? choice.slice(5) : undefined;
        await scheduleWaitRecovery(key, latest, runId, baseError, resetAt);
        return;
      }
      await failRateLimit(key, latest, runId, baseError);
      return;
    }
    const pending = (await questionsOf(job).list(job.threadId)).find((request) => request.requestId === state.requestId);
    if (!pending || JSON.stringify(pending.questions) !== JSON.stringify(state.questions)) {
      await clearQuestion(key, job);
      await questionFeedback(job, 'changed');
      return;
    }
    const question = state.questions[state.index]!;
    const answers = { ...state.answers, [question.id]: answer };
    const rememberReply = (latest: Job): Partial<Job> => messageTs
      ? { answeredQuestionMessages: [...(latest.answeredQuestionMessages ?? []), messageTs].slice(-20) } : {};
    // When the chat can't say who sees the thread, the form doesn't move on: the next question is the worker's words.
    const check = loadKnowledge ? await revocation(job) : null;
    if (check?.unknown) {
      await (check.setup ? notify(job.channel, job.threadTs, { kind: 'setup-problem', problem: check.setup.problem }) : questionFeedback(job, 'unconfirmed'));
      return;
    }
    // The next question is the worker's own words too: a thread whose knowledge was taken back shows none, and the
    // answers so far go to a fresh thread.
    const answered = typeof answer === 'string' ? answer : answer.join(', ');
    // The fresh thread isn't told the question or the choice: both are the earlier worker's words, written with knowledge
    // that's no longer available.
    const typed = typeof answer === 'string' && !question.options.some((option) => (option.value ?? option.label) === answer);
    const note = `Answered a question from the earlier session${typed ? `: "${answered}"` : ''}. The question isn't repeated here because it used knowledge that's no longer available: ask again if you still need it.`;
    // On a restart, the old card is closed and the old session told to stop before anything else (see restartIfRevoked).
    if (await restartIfRevoked(key, { ...job, phase: waitFor(job.phase, state) }, [{ speaker: await speaker(user), text: note, audience: 'bot', ts: messageTs ?? job.threadTs }])) {
      updateJob(key, rememberReply);
      return;
    }
    if (state.index + 1 < state.questions.length) {
      const next = { ...state, answers, index: state.index + 1, nonce: randomBytes(16).toString('hex') };
      const recipient = isAllowed(job.requester) && !isApproval(next) ? job.requester : chat.owner(job.channel);
      const out: WorkerOut = { kind: 'question', card: next, to: recipient };
      // Save only after the edit succeeds, so a failed edit leaves usable choices and can be retried. The next question
      // is the worker's words: `deliver` checks it first, and a card it refuses is closed with fixed copy.
      /** A refused card: withheld closes the form with fixed copy; unconfirmed keeps it as it is, to answer again. */
      const refusedCard = async (refused: Refused): Promise<void> => {
        if (refused.why === 'withheld') await clearQuestion(key, job, user, { ...state, answers }, true);
        else if (refused.error.kind === 'setup') await notify(job.channel, job.threadTs, { kind: 'setup-problem', problem: refused.error.problem });
        else await questionFeedback(job, 'unconfirmed');
      };
      try {
        const revised = await deliver(deliveryFor(job), { op: 'revise', ref: messageIn(job, state.ts), out });
        if (!revised.ok) return await refusedCard(revised);
      } catch (error) {
        if (!(error instanceof MessageGone)) throw error;
        // A new card in place of one someone deleted.
        const posted = await deliver(deliveryFor(job), { op: 'send', out });
        if (!posted.ok) return await refusedCard(posted);
        next.ts = posted.value;
      }
      updateJob(key, (latest) => ({ phase: waitFor(latest.phase, next), ...rememberReply(latest) }));
      return;
    }
    await questionsOf(job).answer(job.threadId, state.requestId, answers);
    updateJob(key, rememberReply);
    await clearQuestion(key, job, user, { ...state, answers });
    updateJob(key, (latest) => ({ phase: follow(latest.phase), loadingRequested: true, lastActivityAt: new Date(now()).toISOString() }));
    await setLoading(job.channel, job.threadTs, true);
    events('question_answered', { key, requestId: state.requestId, user });
  };

  /** Whether `person` is the owner as `conversation`'s own chat knows them: an ID from another chat never is. */
  const isOwnerIn = (person: PersonId, conversation: string): boolean => kindOf(person) === kindOf(conversation) && isOwner(person);

  const handleQuestionAction = async (action: QuestionInteraction): Promise<void> => {
    const onCard = (job: Job): boolean => job.channel === action.channel && cardOf(job)?.ts === action.messageTs;
    const onCopy = (job: Job): boolean => cardOf(job)?.mirrors?.some((ref) => ref.conversation === action.channel && ref.id === action.messageTs) === true;
    const found = allJobs().find(([, job]) => onCard(job) || onCopy(job));
    if (!found) return;
    const [key] = found;
    await exclusive(key, async () => {
      const job = getJob(key);
      const card = job ? cardOf(job) : undefined;
      if (!job || !card) return;
      if (!onCard(job)) {
        // A copy in the owner's own conversation: only the owner there answers it, and only while it is this card's.
        const refused = refuseCopyPress(card, action, isOwnerIn);
        if (refused) {
          logger.warn(`A press on a copy of the question in ${key} was refused (${refused}).`);
          events('approval_copy_refused', { key, requestId: card.requestId, chat: kindOf(action.channel), reason: refused, user: action.user });
          return;
        }
        const answer = choiceAnswer(card.questions[0]!, action.indices);
        if (answer === null) return;
        events('approval_copy_answered', { key, requestId: card.requestId, chat: kindOf(action.channel) });
        await submitAnswer(key, job, answer, action.user).catch(async (error: unknown) => {
          logger.error(`Answering question in ${key} from ${kindOf(action.channel)} failed: ${errorMessage(error)}`);
          // Said where the owner pressed: fixed copy, none of the worker's words.
          await chat.notice({ conversation: action.channel, thread: null }, { kind: 'question-hint', hint: 'not-sent' }).catch(() => {});
        });
        return;
      }
      if (card.nonce !== action.nonce) return;
      if (!mayAnswer(job, action.user, card)) {
        if (isApproval(card) && isAllowed(action.user) && action.user === job.requester) await questionFeedback(job, 'owner-only');
        return;
      }
      const answer = choiceAnswer(card.questions[card.index]!, action.indices);
      if (answer === null) {
        await questionFeedback(job, 'choose');
        return;
      }
      await submitAnswer(key, job, answer, action.user).catch(async (error: unknown) => {
        logger.error(`Answering question in ${key} failed: ${errorMessage(error)}`);
        await questionFeedback(job, 'not-sent');
      });
    });
  };

  /** Secrets, approvals and forms the chat cannot display stay in T3, Orca, or the app. Queued follow-ups wait for their resolution. */
  const postWaitingNotice = async (key: string, job: Job, thread: T3Thread): Promise<void> => {
    await setLoading(job.channel, job.threadTs, false, job.loadingRequested === true);
    const agent = agentOf(job);
    await notify(
      job.channel,
      job.threadTs,
      agent.capabilities.transcriptLink
        ? { kind: 'waiting-in-t3', link: t3LinkOf(thread.link) }
        : { kind: 'waiting-in-t3', link: null, where: agent.id === 'orca' ? 'orca' : 'app' },
    );
    updateJob(key, (latest) => ({ phase: waitFor(latest.phase), ownerFollows: true, lastActivityAt: new Date(now()).toISOString() }));
    logger.info(`T3 thread ${job.threadId} is waiting on a request; told the owner in ${key}`);
    events('waiting_in_t3', { key, t3ThreadId: job.threadId });
    events('needs_owner', { key });
  };

  /**
   * One poll of one job: `step` (lifecycle.ts) decides from the saved job and what T3 shows; this performs it through
   * the chat and T3, and saves the phase it leads to.
   */
  const pollJob = async (key: string): Promise<void> => {
    const job = getJob(key);
    if (!job) return;
    if (job.limitRecovery?.retryAt) {
      if (now() < Date.parse(job.limitRecovery.retryAt)) return;
      const recovery = job.limitRecovery;
      updateJob(key, () => ({
        limitRecovery: { runId: recovery.runId, mode: recovery.mode, ...(recovery.target ? { target: recovery.target } : {}), ...(recovery.reason ? { reason: recovery.reason } : {}) },
        loadingRequested: true,
        nextTurnWaits: true,
        phase: { state: 'following' },
        lastActivityAt: new Date(now()).toISOString(),
      }));
      try {
        await agentOf(job).send(job.threadId, RESUME_AFTER_LIMIT);
        await setLoading(job.channel, job.threadTs, true, true);
        logger.info(`Retrying ${key} after usage limit wait.`);
        events('usage_limit_retried', { key });
      } catch (error: unknown) {
        await failRateLimit(key, getJob(key) ?? job, recovery.runId, shortError(error), true);
      }
      return;
    }
    const observed = await agentOf(job).read(job.threadId, RECENT_MESSAGES);
    const { thread, messages } = observed;
    const openCard = cardOf(job);
    if (openCard && isUsageLimitCardId(openCard.requestId) && thread.activeRunId === null && thread.latestRunId === openCard.runId) {
      return;
    }
    let next = step(job, observed);
    if (next.do === 'post' && next.missed) {
      // A reply to someone that the worker's next run (following CI, say) started before the bot saw it finish.
      await postRunResult(key, job, thread, next.text, false, next.runId);
      // Held (the chat couldn't say who sees the thread): a later run marked posted would skip it for good.
      if (getJob(key)?.lastPostedRunId !== next.runId) return;
      next = step(getJob(key) ?? job, observed, { missed: false });
    }
    const latest = getJob(key) ?? job;

    if (next.do === 'wait') {
      await setLoading(latest.channel, latest.threadTs, false);
      const requests = await questionsOf(job).list(job.threadId).catch((error: unknown) => {
        logger.debug(`Reading questions in ${key} failed: ${errorMessage(error)}`);
        return null;
      });
      const shown = waitStep(latest.phase, requests, canShowQuestion);
      if (shown.do === 'card') await showQuestion(key, latest, thread, shown.request);
      else if (shown.do === 'in-t3') {
        if (shown.closeCard) await clearQuestion(key, latest);
        for (const unsupported of shown.unsupported) {
          const options = unsupported.questions.flatMap((question) => question.options);
          const limits = {
            questionCount: unsupported.questions.length,
            maxQuestionChars: Math.max(0, ...unsupported.questions.map((question) => question.question.length)),
            maxOptionCount: Math.max(0, ...unsupported.questions.map((question) => question.options.length)),
            maxLabelChars: Math.max(0, ...options.map((option) => option.label.length)),
            maxDescriptionChars: Math.max(0, ...options.map((option) => option.description.length)),
          };
          logger.warn(`Question ${unsupported.requestId} in ${key} exceeds the chat's display limits; using the T3 link.`);
          events('question_fallback', { key, requestId: unsupported.requestId, reason: 'display_limits', ...limits });
        }
        await postWaitingNotice(key, getJob(key) ?? latest, thread);
      }
      return;
    }
    // T3 no longer waits on anyone: a card still up is closed, and the job is followed as before.
    if (cardOf(latest)) await clearQuestion(key, latest);
    else if (latest.phase.state === 'waiting') updateJob(key, (current) => ({ phase: stopWaiting(current.phase) }));
    const saved = getJob(key) ?? latest;

    switch (next.do) {
      case 'follow':
        await setLoading(saved.channel, saved.threadTs, saved.loadingRequested === true || next.waits);
        await showProgress(key, saved, next, messages);
        return;
      case 'post':
        if (thread.status === 'failed' && saved.limitRecovery && !saved.limitRecovery.done) {
          await failRateLimit(key, saved, next.runId, thread.error ?? next.text, true, saved.limitRecovery.target);
          return;
        }
        await postRunResult(key, saved, thread, next.text, next.byWorker, next.runId);
        return;
      case 'rate-limit':
        await handleRateLimit(key, saved, next.runId, next.error, next.resetAt);
        return;
      case 'settle':
        // Nothing runs and every run is posted: a progress line or a seen run left from earlier is over too.
        await clearProgress(key, saved);
        await finishLoading(key, saved);
        updateJob(key, () => ({ phase: settle() }));
        return;
    }
  };

  /**
   * `revokedAt` (`hearing.ts`) for who can see the thread now, asked of the chat: a channel shared with another company
   * since is outside. `unknown` when the chat can't say (`setup` when it won't until the owner fixes the app). Checked
   * before a turn and before work that ends in a post; `deliver` checks again right before each write.
   */
  const revocation = async (job: Job): Promise<{ visibility: Visibility; knowledge: BriefKnowledge; revoked: string[]; unknown: boolean; setup?: { problem: SetupProblem; code: string } }> => {
    const current = await chat.audience(targetOf(job), job.requester, { fresh: true });
    if (current.ok) return { ...revokedAt(loadKnowledge!, job, current.value), unknown: false };
    const visibility = job.visibility ?? 'external';
    const knowledge = loadKnowledge!(visibility);
    // The owner may hear anything they ever had: a thread only they could see stays theirs.
    if (visibility === 'owner') return { visibility, knowledge, revoked: [], unknown: false };
    return { visibility, knowledge, revoked: ['(who can see this thread is unknown)'], unknown: true,
      ...(current.error.kind === 'setup' ? { setup: { problem: current.error.problem, code: current.error.code } } : {}) };
  };

  /**
   * When a page this thread's brief allowed has since been restricted, retired or removed, the old T3 thread still has
   * its text in context. The next turn then starts a fresh thread, briefed from the knowledge as it is now, with the
   * chat thread so far as context. Returns true when it did.
   */
  const restartIfRevoked = async (key: string, job: Job, lines: HeardLine[]): Promise<boolean> => {
    if (!loadKnowledge) return false;
    const { visibility, knowledge, revoked, unknown } = await revocation(job);
    // A snapshot folder cleaned up after a long pause leaves the worker nothing to open: that thread starts fresh too.
    const folderGone = job.knowledgeDir !== undefined && !existsSync(job.knowledgeDir);
    // Not knowing who sees the thread is no reason to restart: what's said to the worker isn't posted anywhere. Unless
    // its standing context was tidied away with the snapshot: the old session would carry on without its rules.
    if (unknown && !(folderGone && job.standing !== undefined && !existsSync(job.standing))) return false;
    if (revoked.length === 0 && !folderGone) {
      // A thread from before Serra recorded what its worker read keeps no record: today's pages aren't what it read.
      if (!job.visibility) updateJob(key, () => ({ visibility }));
      return false;
    }
    // An open question card is the old worker's words: it's closed with fixed copy, and the old session told to stop,
    // before the thread's history is read for the fresh brief, so the question never reaches it.
    const open = cardOf(job);
    if (open) {
      await questionsOf(job).answer(job.threadId, open.requestId, Object.fromEntries(open.questions.map((item) => [item.id, 'Stop here: this thread moved to a fresh session. Do nothing more.'])))
        .catch((error: unknown) => logger.warn(`Could not close the question in the earlier T3 thread ${job.threadId}: ${errorMessage(error)}`));
      await clearQuestion(key, job, undefined, open, true);
    }
    // The old run's progress line is the old worker's words too: it goes now, with the card.
    await clearProgress(key, getJob(key) ?? job);
    const first = lines[0]!;
    // The fresh worker reads the history again, with whatever was never forwarded: refused asks, or replies sent while
    // the daemon was down.
    const others = new Set<string>();
    const thread = await threadContext({ channel: job.channel, threadTs: job.threadTs, messageTs: first.ts, user: job.requester, text: '', direct: false }, { withoutBot: true, others });
    if (others.size) await markSpeakers(job, others);
    await fetchBase();
    // The fresh thread starts from the old thread's branch, so committed work carries on, and is told where it was.
    const earlier = job.branch
      ? `\n\nEarlier work in this thread is on the branch \`${job.branch}\`, which this worktree starts from. Carry on from it, and keep using its PR if it has one.`
      : `\n\nThis thread started before Serra recorded branches, so earlier work may be on a branch this worktree doesn't start from: look for it with \`git branch --list '${config.id}/*'\` and its PR with \`gh pr list --author @me\`, and carry on from there.`;
    const { brief, standing } = fillBriefWithStanding(config, knowledge, { proposalsFolder: threadProposalsFolder(job.channel, job.threadTs), request: `${followUpMessage(lines, chatOf(job.channel))}${earlier}\n\nThe thread's earlier messages from ${config.name} are left out here, because some knowledge they used is no longer available.`, requester: 'People in the thread', permalink: 'link unavailable', thread, chat: chatOf(job.channel) });
    const input = jobThreadInput(config, { summary: 'continued with updated knowledge', brief, now: new Date(now()) });
    const kernel = kernelRun(key, knowledge, standing);
    const agent = agentOf(job);
    const threadId = await agent.start({ ...worktreeRun({ ...input, ...(job.branch ? { baseRef: job.branch } : {}) }), ...(kernel ? { knowledge: kernel } : {}) });
    updateJob(key, () => ({ threadId, visibility, knowledgeRead: knowledge.read, knowledgeDir: knowledge.readDir, branch: input.branch, standing: kernel?.standingFile, followUps: kernel ? 0 : undefined, lastPostedRunId: null, nextTurnWaits: lines.some((line) => line.audience === 'bot'), delivering: undefined, phase: { state: 'following' } }));
    await notify(job.channel, job.threadTs, { kind: 'fresh-session' });
    logger.info(`${folderGone ? 'The knowledge folder this thread read was cleaned up' : `Knowledge this thread used was taken back (${revoked.length} page(s))`}; continued ${key} in a fresh ${agent.label} thread ${threadId}`);
    events('knowledge_revoked', { key, t3ThreadId: threadId });
    return true;
  };

  const followUps = createBatcher<HeardLine>({
    clock,
    quietMs: timing.quietMs,
    retryMs: timing.retryMs,
    busy: async (key) => {
      const job = getJob(key);
      if (!job) return false;
      if (job.limitRecovery?.retryAt) return false;
      const { thread } = await agentOf(job).read(job.threadId);
      return thread.activeRunId !== null || (thread.pendingRequestCount ?? 0) > 0;
    },
    flush: (key, lines) => exclusive(key, async () => {
      // Post the finished turn's reply before starting the next one, or the next run would hide it.
      await pollJob(key);
      const job = getJob(key);
      if (!job) return;
      const loadingRequested = lines.some((line) => line.audience === 'bot');
      if (loadingRequested) await setLoading(job.channel, job.threadTs, true);
      if (!(await restartIfRevoked(key, job, lines))) {
        const sent = (job.followUps ?? 0) + 1;
        const standing = repeatStanding(job, sent);
        const message = followUpMessage(lines, chatOf(job.channel));
        await agentOf(job).send(job.threadId, standing ? `${standing}\n\n${message}` : message);
        if (job.standing) updateJob(key, () => ({ followUps: sent }));
        await warnImages(agentOf(job), job.channel, job.threadTs, message);
      }
      // The reply just posted took every 👀 with it. These messages are only now with the worker, so they get theirs back.
      const waiting = lines.filter((line) => line.audience !== 'others').map((line) => line.ts);
      for (const ts of waiting) await setEyes(job.channel, ts, true);
      updateJob(key, (latest) => ({ ...alsoUnanswered(latest, followUpMessage(lines, chatOf(job.channel))), phase: follow(latest.phase), loadingRequested, nextTurnWaits: loadingRequested, lastActivityAt: new Date(now()).toISOString(), pendingReactionTs: null, pendingReactions: [...new Set([...pendingReactions(latest), ...waiting])] }));
      logger.info(`Forwarded ${lines.length} thread message(s) to T3 thread ${getJob(key)?.threadId ?? job.threadId}`);
    }),
    onError: async (key, error) => {
      const job = getJob(key);
      if (!job) return;
      const cleared = await clearEyes(job);
      updateJob(key, (latest) => withoutReactions(latest, cleared));
      await reportFailure(job.channel, job.threadTs, key, error, job.requester);
    },
  });

  /** A message in a thread the bot already owns: a turn for the worker, or context it gets with its next turn. */
  const continueJob = async (key: string, msg: IncomingMessage, allowed: boolean): Promise<void> => {
    const said: Audience = msg.direct ? 'bot' : audienceOf(chat.parse(msg.channel, msg.text), { userId: chat.self(msg.channel), name: config.name });
    if (!allowed && said === 'bot') return refuse(msg);
    if (!(await toReadable(msg.channel, msg.text)) && !(allowed && msg.files?.length)) return;
    const job = getJob(key);
    if (job?.answeredQuestionMessages?.includes(msg.messageTs)) return;
    // Before any way it can reach the worker, a typed answer to its question included.
    if (loadKnowledge && job && !isOwner(msg.user)) await markSpeakers(job, [await speaker(msg.user)]);
    const card = job ? cardOf(job) : undefined;
    // A requester's reply to the owner's approval card isn't an answer, nor a next message the agent would get after it.
    if (job && card && isApproval(card) && said !== 'others' && msg.user === job.requester && !isOwner(msg.user) && allowed) {
      await questionFeedback(job, 'owner-only');
      return;
    }
    if (job && card && mayAnswer(job, msg.user, card) && said !== 'others' && !msg.files?.length) {
      const answer = typedAnswer(card.questions[card.index]!, await toReadable(msg.channel, msg.text));
      if (answer === null) await questionFeedback(job, 'invalid-answer');
      else await submitAnswer(key, job, answer, msg.user, msg.messageTs).catch(async (error: unknown) => {
        logger.error(`Answering question in ${key} failed: ${errorMessage(error)}`);
        await questionFeedback(job, 'not-sent');
      });
      return;
    }
    // Someone outside the allowlist can't give the worker a turn. What they say is context, like the rest of the thread.
    const audience: Audience = allowed ? (said === 'open' && msg.files?.length ? 'bot' : said) : 'others';
    if (audience !== 'others') await setEyes(msg.channel, msg.messageTs, true);
    if (audience === 'bot') {
      updateJob(key, () => ({ loadingRequested: true }));
      if (getJob(key)?.phase.state !== 'waiting') await setLoading(msg.channel, msg.threadTs, true);
    }
    const text = await messageContent(msg.channel, msg.text, allowed ? msg.files : []);
    const line: HeardLine = { speaker: await speaker(msg.user), text, audience, ts: msg.messageTs };

    // The owner writing in the thread answers any open ask, and means they see its replies.
    const ownerWrote: Partial<Job> = isOwner(msg.user) ? { ownerAskOpen: false, ownerFollows: true } : {};
    if (audience === 'others') {
      // People talking to each other. The worker hears it with its next turn and isn't asked to answer.
      updateJob(key, (job) => ({ ...ownerWrote, ...heardNow(job, msg.messageTs) }));
      followUps.add(key, line, { wake: false });
      return;
    }
    updateJob(key, (job) => ({ ...ownerWrote, ...heardNow(job, msg.messageTs), limitRecovery: undefined, pendingReactionTs: null, pendingReactions: [...pendingReactions(job), msg.messageTs], lastActivityAt: new Date(now()).toISOString() }));
    followUps.add(key, line);
  };

  /** Threads where the bot answered a ping: who pinged, and until when. In memory: losing it on a restart only costs an @mention. */
  const pingThreads = new Map<string, { user: string; until: number }>();
  const pingedBy = (key: string): string | undefined => {
    const ping = pingThreads.get(key);
    if (ping && ping.until < now()) pingThreads.delete(key);
    return pingThreads.get(key)?.user;
  };

  /**
   * A mention, DM, configured alert, or request after a ping starts a job.
   * Automatic root-message retries never become follow-ups.
   */
  const handle = async (msg: IncomingMessage): Promise<void> => {
    const key = jobKey(msg.channel, msg.threadTs);
    await exclusive(key, async () => {
      if (msg.user === chat.self(msg.channel)) return;
      const automatic = Boolean(msg.botId || msg.automaticTrigger);
      const trigger = automatic ? matchMessageTrigger(config.messageTriggers, msg.channel,
        msg.botId ? { botId: msg.botId } : { userId: msg.user }) : undefined;
      // Revalidate automatic sources; matching a rule never grants human allowlist membership.
      if (automatic && (!trigger || msg.threadTs !== msg.messageTs || (msg.botId && msg.user !== msg.botId))) return;
      const allowed = isAllowed(msg.user);
      const existing = getJob(key);
      if (existing) {
        // Slack delivered it again, or a held request is replayed after a crash: the job has it already.
        if (trigger || existing.heard?.includes(msg.messageTs)) return;
        await continueJob(key, msg, allowed).catch((error: unknown) => reportFailure(msg.channel, msg.threadTs, key, error, msg.user));
        return;
      }
      const followsPing = !msg.direct && !trigger;
      if (followsPing) {
        // After "are you there?" / "I'm here", the pinger's next message is the request, with or without an @mention.
        if (pingedBy(key) !== msg.user || audienceOf(chat.parse(msg.channel, msg.text), { userId: chat.self(msg.channel), name: config.name }) === 'others') return;
      } else if (!trigger && !allowed) return refuse(msg);
      const said = await toReadable(msg.channel, msg.text);
      if (!said && !(trigger ? false : msg.files?.length)) return;

      // Only human pings receive the immediate acknowledgment instead of an investigation.
      if (!trigger) {
        if (followsPing && !msg.files?.length && (isPing(said, config.name) || ACKNOWLEDGEMENT.test(said))) return;
        if (!followsPing && !msg.files?.length && isPing(said, config.name)) {
          await notify(msg.channel, msg.threadTs, { kind: 'here' });
          pingThreads.set(key, { user: msg.user, until: now() + PING_THREAD_MS });
          events('ping_answered', { key, user: msg.user });
          return;
        }
        pingThreads.delete(key);
      }

      await setEyes(msg.channel, msg.messageTs, true);
      await setLoading(msg.channel, msg.threadTs, true);
      const content = trigger ? Promise.resolve(said) : messageContent(msg.channel, msg.text, msg.files);
      await content.then((request) => startJob(msg, request, said || 'files', trigger)).catch(async (error: unknown) => {
        await setEyes(msg.channel, msg.messageTs, false);
        await reportFailure(msg.channel, msg.threadTs, key, error, msg.user);
      });
    });
  };

  let polling = false;
  const lastIdleCheck = new Map<string, number>();
  /** T3 threads T3 no longer has. Not polled again until a restart. */
  const goneThreads = new Set<string>();

  /** Watched jobs every poll; idle ones every IDLE_POLL_MS until FOLLOW_UP_MS after their last activity. */
  const isDue = (key: string, job: Job, now: number): boolean => {
    if (goneThreads.has(job.threadId)) return false;
    if (job.limitRecovery?.retryAt) return true;
    if (followed(job.phase)) return true;
    if (now - Date.parse(job.lastActivityAt ?? job.createdAt) > FOLLOW_UP_MS) return false;
    if (now - (lastIdleCheck.get(key) ?? 0) < IDLE_POLL_MS) return false;
    lastIdleCheck.set(key, now);
    return true;
  };

  /**
   * Posts each finished run's last reply. A job stays watched for one more poll after posting,
   * so a follow-up queued while the run was busy is still picked up. Idle jobs are still checked now and then,
   * because a worker following CI on its PR starts runs of its own.
   */
  const poll = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      const at = now();
      for (const [key, job] of allJobs()) {
        if (job.staleCopies?.length) await exclusive(key, () => retryStaleCopies(key)).catch((error: unknown) => logger.debug(`Retrying copies in ${key} failed: ${errorMessage(error)}`));
        if (!isDue(key, job, at)) continue;
        try {
          await exclusive(key, () => pollJob(key));
          orcaDownNotified.delete(key);
        } catch (error: unknown) {
          logger.error(`Polling ${key} (${job.backend ?? 't3'} thread ${job.threadId}) failed: ${errorMessage(error)}`);
          await noticeOrcaDown(key, job, error);
          if ((job.backend ?? 't3') === 't3' && isThreadGone(error)) {
            await exclusive(key, () => dropGoneThread(key, job.threadId)).catch((failure: unknown) => logger.warn(`Couldn't clear ${key}: ${errorMessage(failure)}`));
          }
        }
      }
    } finally {
      polling = false;
    }
  };

  /** A usage-limit retry that never reached the agent: the next poll sends a wait's, a fallback's is started again now. */
  const retryOwed = async (key: string, job: Job, recovery: JobLimitRecovery): Promise<void> => {
    logger.info(`The usage-limit retry for ${key} never reached the agent before a restart; retrying.`);
    if (recovery.mode === 'wait') {
      updateJob(key, (latest) => ({ limitRecovery: { ...recovery, retryAt: new Date(now()).toISOString() }, phase: follow(latest.phase) }));
      return;
    }
    const reason = recovery.reason ?? 'The agent hit its usage or rate limit.';
    const fallback = resolveFallback(job, readUsageLimit());
    if (fallback) await startFallbackRecovery(key, job, recovery.runId, reason, fallback);
    else await failRateLimit(key, job, recovery.runId, `${reason} No fallback model is configured.`);
  };

  /** Clears what a run nobody will finish left behind: the progress line, a card, the 👀 and loading. */
  const clearJob = async (key: string, job: Job): Promise<void> => {
    await clearProgress(key, job);
    if (cardOf(job)) await clearQuestion(key, getJob(key) ?? job);
    const cleared = await clearEyes(job);
    await finishLoading(key, job);
    updateJob(key, (latest) => ({ ...withoutReactions(latest, cleared), phase: settle() }));
  };

  /** A deleted T3 thread never answers again, so its job stops being followed. */
  const dropGoneThread = async (key: string, threadId: string): Promise<void> => {
    const job = getJob(key);
    // A fallback picked during the failed read has already moved the job to another thread.
    if (!job || job.threadId !== threadId) return;
    await clearJob(key, job);
    updateJob(key, () => ({ limitRecovery: undefined }));
    goneThreads.add(job.threadId);
    logger.warn(`T3 no longer has thread ${job.threadId}: stopped following ${key}.`);
    events('job_reconciled', { key, t3ThreadId: job.threadId, gone: true });
  };

  const reconcileJob = async (key: string): Promise<void> => {
    const job = getJob(key);
    // A message waiting to reach the worker keeps its 👀 and loading: it is about to start a run.
    if (!job || followUps.holds(key)) return;
    // A seen run that was posted tells nothing more.
    const seen = seenRun(job.phase);
    if (seen && seen.id === job.lastPostedRunId && !seen.progress) updateJob(key, (latest) => ({ phase: forgetRun(latest.phase) }));
    // A line an older build left for a run nobody follows needs no answer from T3: it goes first. The job is still
    // checked against T3, as one that looked running.
    const leftover = job.phase.state === 'idle' && job.phase.leftover !== undefined;
    if (leftover) await clearProgress(key, job);
    const saved = getJob(key) ?? job;
    // A scheduled usage-limit retry or an open usage-limit prompt card survives restarts intact.
    if (saved.limitRecovery?.retryAt || (cardOf(saved) && isUsageLimitCardId(cardOf(saved)!.requestId))) return;
    if (!leftover && !looksRunning({ ...saved, pendingReactions: pendingReactions(saved) })) return;
    const { thread } = await agentOf(saved).read(saved.threadId);
    // Going or waiting in T3: the poll follows it from here.
    if (thread.activeRunId || (thread.pendingRequestCount ?? 0) > 0) {
      updateJob(key, (latest) => ({ phase: follow(latest.phase) }));
      return;
    }
    // The bot stopped while sending a usage-limit retry, before the agent got it: the run that hit the limit is still the
    // latest. It is sent again; a retry that got there shows a newer run, which is followed as any other.
    const recovery = saved.limitRecovery;
    if (recovery && !recovery.done && !recovery.retryAt && thread.latestRunId === recovery.runId && saved.lastPostedRunId === recovery.runId) {
      await retryOwed(key, saved, recovery);
      return;
    }
    // A finished run that was never posted is posted by the next poll, which clears the rest: always for a job the bot
    // was following, and for one it wasn't unless the thread went quiet so long ago that a reply would come from nowhere.
    const unposted = thread.latestRunId !== null && thread.latestRunId !== saved.lastPostedRunId;
    if (unposted && (followed(saved.phase) || now() - Date.parse(saved.lastActivityAt ?? saved.createdAt) <= FOLLOW_UP_MS)) {
      updateJob(key, (latest) => ({ phase: follow(latest.phase) }));
      return;
    }
    // Nothing runs in T3 for this thread: what's left is from a run nobody followed to its end.
    await clearJob(key, saved);
    logger.info(`${key} was saved as running, but its ${saved.backend ?? 't3'} thread ${saved.threadId} isn't: cleared it.`);
    events('job_reconciled', { key, t3ThreadId: saved.threadId, unposted });
  };

  /**
   * Checks every job saved as running against T3, however old, and clears what nothing runs any more: the 👀, Slack's
   * loading status, the progress line and the seen run. Run at start, it cleans up after runs that ended while the bot
   * was stopped and state carried over from an older install. A thread T3 can't read is left as it is.
   */
  const reconcile = async (): Promise<void> => {
    for (const [key] of allJobs()) {
      try {
        await exclusive(key, () => reconcileJob(key));
        orcaDownNotified.delete(key);
      } catch (error: unknown) {
        logger.warn(`Checking whether ${key} still runs failed: ${errorMessage(error)}`);
        const job = getJob(key);
        if (job) await noticeOrcaDown(key, job, error);
      }
    }
    tidyStanding();
  };

  /** Whether a plain channel message belongs to a thread the bot owns. */
  const ownsThread = (channel: string, threadTs: string): boolean =>
    getJob(jobKey(channel, threadTs)) !== undefined || pingedBy(jobKey(channel, threadTs)) !== undefined;

  const reloader = createProfileReloader(config);
  /**
   * Look at `profile.json` again and apply the sections that take effect now (people and message triggers).
   * The daemon calls it when the file changes. An invalid file is logged once and the running config stays.
   */
  const reloadProfile = (): void => {
    let result;
    try { result = reloader(); } catch (error) {
      result = { status: 'invalid' as const, error: error instanceof Error ? error.message : String(error) };
    }
    if (result.status === 'invalid') {
      logger.warn(`profile.json not reloaded, keeping the running settings: ${result.error}`);
      events('profile_invalid', { error: result.error.slice(0, 500) });
    } else if (result.status === 'applied') {
      const { applied, restartNeeded } = result;
      if (applied.length) logger.info(`profile.json reloaded: ${applied.join(', ')} applied now.`);
      if (restartNeeded.length) logger.info(`profile.json changes that apply after a restart: ${restartNeeded.join(', ')}.`);
      events('profile_reloaded', { applied, restartNeeded });
    }
  };

  /** A job in this thread is running now (its worker is being followed). Its messages still reach it while new work is paused. */
  const runningIn = (channel: string, threadTs: string): boolean => { const job = getJob(jobKey(channel, threadTs)); return job !== undefined && followed(job.phase); };

  /** Resolves once nothing the bot started is still running: no job step, no batch being checked or handed over. */
  const idle = async (): Promise<void> => {
    do { await inFlight.idle(); await followUps.idle(); } while (inFlight.size > 0);
  };

  /** Tells a request's thread that handling it failed, as a failed start would. For errors thrown past `handle`. */
  const reportUnhandled = (msg: IncomingMessage, error: unknown): Promise<void> =>
    reportFailure(msg.channel, msg.threadTs, jobKey(msg.channel, msg.threadTs), error, msg.user);

  return { handle, poll, reconcile, handleQuestionAction, ownsThread, runningIn, reloadProfile, drain: () => followUps.drain(), idle, reportUnhandled };
};
