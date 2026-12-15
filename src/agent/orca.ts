// Orca behind Serra's agent interface (src/agent/backend.ts). Wraps Serra's Orca CLI client (src/orca.ts):
// - worktree runs use `orca worktree create --surface chat`; folder runs register the folder and call `orca agent launch`;
// - follow-ups go through `orca agent send` (plain chat turn, falling back to `orca orchestration send` on older Orca builds);
// - state and history come from `orca agent show` and `orca agent read`, with deterministic per-turn run IDs so
//   `pollUntilSettled` and `src/lifecycle.ts` follow multi-turn chats reliably even when history is window-limited.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_ORCA_BIN,
  extractOrcaMailId,
  installedOrcaAgents,
  listOrcaAgents,
  listOrcaRepos,
  ORCA_READ_TIMEOUT_MS,
  ORCA_SEND_TIMEOUT_MS,
  ORCA_START_TIMEOUT_MS,
  OrcaError,
  orcaSlug,
  orcaStatus,
  readOrcaAgent,
  sendOrcaMessage,
  settleOrcaWorktree,
  showOrcaAgent,
  startOrcaFolder,
  startOrcaWorktree,
  stripOrcaMailEnvelope,
  type OrcaAgentRead,
  type OrcaAgentShow,
  type OrcaAgentSummary,
  type OrcaCallOptions,
  type OrcaReadEntry,
  type OrcaRepo,
  type OrcaRunner,
} from '../orca.ts';
import { pollUntilSettled, type AgentBackend, type BackendCapabilities, type RunDetail, type StartRun } from './backend.ts';
import { classifyFailure } from './limit.ts';

const ORCA_CAPABILITIES: BackendCapabilities = {
  steer: false,
  worktrees: true,
  persistentRuns: true,
  transcriptLink: false,
  readOnly: false,
  toolResults: false,
};

const KNOWN_AGENT_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  gemini: 'Gemini',
  pi: 'Pi',
  kiro: 'Kiro',
  antigravity: 'Antigravity',
  rovo: 'Rovo Dev',
};

const ORCA_SESSION_PREFIX = 'orca_session_id:';
const MISSING_ENTITY_CODES = new Set(['agent_unknown', 'not_found', 'session_not_found', 'worktree_not_found']);

interface OrcaBackendOptions {
  /** Path to the `orca` binary; defaults to `DEFAULT_ORCA_BIN`. */
  bin?: string;
  /** Orca agent id (e.g. `claude`, `codex`, `cursor`). When omitted, falls back to `StartRun.provider` or Orca's default agent. */
  agent?: string;
  /** Default model id passed to Orca launches when `StartRun.model` is absent. */
  model?: string;
  /** Reasoning effort passed to Orca launches (`--effort`). */
  effort?: string;
  /** Remote Orca environment selector (`--environment`). */
  environment?: string;
  /** Injectable CLI runner for deterministic offline tests. */
  exec?: OrcaRunner;
  /** Clock for the user-only grace; tests advance it instead of sleeping. */
  now?: () => number;
}

/** How long a turn with only the user's message may look in progress before it is treated as dead. */
export const USER_ONLY_GRACE_MS = 2 * 60_000;

interface Turn {
  id: string;
  messages: { role: 'user' | 'assistant'; runId: string; text: string }[];
  endedWithError: string | null;
}

const agentLabel = (id: string): string => KNOWN_AGENT_LABELS[id] ?? id;

const rawSessionId = (id: string): string => (id.startsWith(ORCA_SESSION_PREFIX) ? id.slice(ORCA_SESSION_PREFIX.length) : id);

const safeRealpath = (filePath: string): string => {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
};

const hashTurnId = (seed: string): string => `turn-${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;

/**
 * Groups Orca's flat transcript into turns, one per user message (an assistant-only opening is a turn of its own).
 * Ids are content hashes anchored to Orca's mail message ID when present (every Serra follow-up carries one in its
 * reply hint/footer), or otherwise to the preceding assistant reply plus the user's text. Repeated seeds count up
 * forward (`0, 1, 2, …`), so a repeated exchange (`Done.` → `continue` → `Done.` → `continue`) always gets a fresh
 * `runId` instead of colliding with `lastPostedRunId`, while unrelated early turns scrolling off the 100-entry window
 * never rename later turns.
 */
const groupOrcaTurns = (entries: OrcaReadEntry[]): Turn[] => {
  const turns: Turn[] = [];
  const seeds: string[] = [];
  let lastAssistantText: string | null = null;

  const open = (seed: string): Turn => {
    seeds.push(seed);
    const turn: Turn = { id: '', messages: [], endedWithError: null };
    turns.push(turn);
    return turn;
  };

  for (const entry of entries) {
    if (entry.kind === 'message' && entry.role === 'user') {
      const mailId = extractOrcaMailId(entry.text);
      const text = stripOrcaMailEnvelope(entry.text);
      const turn = open(mailId ? `mail:${mailId}` : `${lastAssistantText ?? ''}\0${text}`);
      turn.messages.push({ role: 'user', runId: '', text });
      continue;
    }
    if (entry.kind === 'message' && entry.role === 'assistant') {
      const turn = turns.at(-1) ?? open(`assistant:${entry.text}`);
      turn.messages.push({ role: 'assistant', runId: '', text: entry.text });
      turn.endedWithError = null;
      lastAssistantText = entry.text;
      continue;
    }
    const turn = turns.at(-1) ?? open(`error:${entry.text}`);
    turn.endedWithError = entry.text.trim() || 'Orca stopped with an error.';
  }

  // Count forward so earlier turns keep their IDs and each repeated exchange gets a new one.
  const seen = new Map<string, number>();
  for (let index = 0; index < turns.length; index += 1) {
    const seed = seeds[index] ?? '';
    const count = seen.get(seed) ?? 0;
    seen.set(seed, count + 1);
    const id = hashTurnId(count === 0 ? seed : `${seed}\0${count}`);
    const turn = turns[index]!;
    turn.id = id;
    for (const message of turn.messages) message.runId = id;
  }
  return turns;
};

/** Session states that mean a turn is still going. Orca's `done` is not one: it can lag or lead a transcript write. */
const ACTIVE_STATES = new Set(['working', 'running', 'starting', 'queued', 'pending']);

export interface OrcaProgress {
  turns: Turn[];
  waiting: boolean;
  running: boolean;
  activeRunId: string | null;
  latestRunId: string | null;
  error: string | null;
  /** The last turn holds only the user's message. */
  userOnly: boolean;
  /** Orca itself says a turn is going (`working`, `running`, `starting`, `queued`, `pending`). */
  stateActive: boolean;
}

/**
 * What one `agent show` + `agent read` pair means, shared by `read()` and the Jobs view. A turn whose only entry is
 * the user's message is still in progress: Orca can append it before it flips the session from `done` to `working`,
 * and settling there would post "no reply" and then swallow the real answer.
 */
export const orcaProgress = (shown: OrcaAgentShow, transcript: OrcaAgentRead): OrcaProgress => {
  const turns = groupOrcaTurns(transcript.entries);
  const placeState = shown.place?.state;
  const waiting = placeState === 'waiting' || placeState === 'blocked';
  const lastTurn = turns.at(-1);
  const prevTurn = turns.length >= 2 ? turns.at(-2) : undefined;
  const userOnly = lastTurn !== undefined && lastTurn.messages.length > 0
    && lastTurn.messages.every((message) => message.role === 'user') && lastTurn.endedWithError === null;
  const stateActive = (placeState !== undefined && ACTIVE_STATES.has(placeState)) || transcript.state === 'working';
  const running = !waiting && (stateActive || (shown.place !== null && userOnly));
  const currentTurnId = lastTurn?.id ?? (waiting || running ? 'turn-1' : null);
  return {
    turns,
    waiting,
    running,
    activeRunId: waiting || running ? currentTurnId : null,
    latestRunId: waiting || running ? (prevTurn?.id ?? null) : currentTurnId,
    error: waiting || running ? null : (lastTurn?.endedWithError ?? null),
    userOnly,
    stateActive,
  };
};

const belongsToRepo = (agent: OrcaAgentSummary, repo: OrcaRepo, canonicalProject: string): boolean => {
  if (agent.repo !== null) {
    if (agent.repo === repo.id || agent.repo === repo.path || agent.repo === repo.displayName) return true;
    if (safeRealpath(agent.repo) === canonicalProject) return true;
  }
  if (agent.worktreeId !== null && agent.worktreeId.startsWith(`${repo.id}::`)) return true;
  if (agent.workspace !== null && (agent.workspace === repo.path || safeRealpath(agent.workspace) === canonicalProject)) return true;
  return false;
};

const isMissingOrcaEntity = (error: unknown): boolean => {
  if (error instanceof OrcaError && MISSING_ENTITY_CODES.has(error.code)) return true;
  if (error instanceof Error && /\b(?:no agent|not found|unknown)\b/i.test(error.message)) return true;
  return false;
};

const resolveDefaultAgent = async (bin: string, callOptions: OrcaCallOptions): Promise<string> => {
  const agents = await installedOrcaAgents(bin, callOptions);
  const chosen = agents.find((entry) => entry.default)?.id ?? agents[0]?.id;
  if (!chosen) throw new Error('No agent is installed in Orca. Install one in Orca and try again.');
  return chosen;
};

export const createOrcaBackend = ({
  bin = DEFAULT_ORCA_BIN,
  agent,
  model,
  effort,
  environment,
  exec,
  now = Date.now,
}: OrcaBackendOptions = {}): AgentBackend => {
  const callOptions: OrcaCallOptions = {
    ...(environment ? { environment } : {}),
    ...(exec ? { exec } : {}),
  };
  // A read asks what happened and a send delivers one message: neither should hold a poll or a job for a minute.
  const readOptions: OrcaCallOptions = { ...callOptions, timeoutMs: ORCA_READ_TIMEOUT_MS };
  const sendOptions: OrcaCallOptions = { ...callOptions, timeoutMs: ORCA_SEND_TIMEOUT_MS };
  // A turn whose only entry is the user's message is in progress, but not forever: when Orca never flips its state
  // and never writes a reply, this is when it starts counting. Keyed by thread, reset when a real reply arrives.
  const userOnlySince = new Map<string, { runId: string; at: number }>();

  const start = async (input: StartRun): Promise<string> => {
    if (input.readOnly === true) {
      throw new Error("Orca doesn't support read-only runs yet.");
    }
    const chosenAgent = agent?.trim() || await resolveDefaultAgent(bin, callOptions);
    // Ignore input.provider / input.model (those come from profile.json's T3 worker config via worktreeRun).
    // Orca CLI also requires --model whenever --effort is passed.
    const chosenModel = model?.trim() || undefined;
    const chosenEffort = chosenModel && effort?.trim() ? effort.trim() : undefined;
    const launchOpts = {
      ...(chosenModel ? { model: chosenModel } : {}),
      ...(chosenEffort ? { effort: chosenEffort } : {}),
    };
    // A launch includes the checkout, setup hooks and the agent's first turn; a read's timeout would be too short.
    const startOptions: OrcaCallOptions = { ...callOptions, timeoutMs: ORCA_START_TIMEOUT_MS };

    if (input.workspace.kind === 'worktree') {
      const started = await startOrcaWorktree(
        {
          project: input.workspace.project,
          baseRef: input.workspace.baseRef,
          branch: input.workspace.branch,
          agent: chosenAgent,
          brief: input.brief,
          title: input.title,
          ...launchOpts,
        },
        bin,
        startOptions,
      );
      return started.sessionId;
    }

    return startOrcaFolder(
      {
        path: input.workspace.path,
        agent: chosenAgent,
        brief: input.brief,
        title: input.title,
        ...launchOpts,
      },
      bin,
      startOptions,
    );
  };

  const read: AgentBackend['read'] = async (threadId, messages): Promise<RunDetail> => {
    // Always the same window: turn ids are content-based, and a caller asking for 3 messages must still see the
    // same turns as one asking for 40.
    const [shown, transcript] = await Promise.all([
      showOrcaAgent(threadId, bin, readOptions),
      readOrcaAgent(threadId, 100, bin, readOptions),
    ]);
    const progress = orcaProgress(shown, transcript);
    const allMessages = progress.turns.flatMap((turn) => turn.messages);
    const recentMessages = messages !== undefined ? allMessages.slice(-Math.max(1, messages)) : allMessages;

    if (progress.userOnly && !progress.stateActive && progress.activeRunId) {
      const held = userOnlySince.get(threadId);
      if (held?.runId === progress.activeRunId) {
        if (now() - held.at > USER_ONLY_GRACE_MS) {
          // Orca says the session is done, has no reply for this turn, and stayed that way: the agent died without
          // writing one. Report it instead of following a run nobody will finish.
          return {
            thread: {
              threadId,
              link: '',
              status: 'failed',
              latestRunId: progress.activeRunId,
              activeRunId: null,
              error: 'Orca stopped before replying.',
            },
            messages: recentMessages,
          };
        }
      } else {
        userOnlySince.set(threadId, { runId: progress.activeRunId, at: now() });
      }
    } else {
      userOnlySince.delete(threadId);
    }

    if (progress.waiting) {
      return {
        thread: {
          threadId,
          link: '',
          status: 'waiting',
          latestRunId: progress.latestRunId,
          activeRunId: progress.activeRunId,
          pendingRequestCount: 1,
        },
        messages: recentMessages,
      };
    }

    if (progress.running) {
      return {
        thread: {
          threadId,
          link: '',
          status: 'running',
          latestRunId: progress.latestRunId,
          activeRunId: progress.activeRunId,
        },
        messages: recentMessages,
      };
    }

    const classified = progress.error ? classifyFailure({ error: progress.error, nowMs: now() }) : { isRateLimit: false };
    return {
      thread: {
        threadId,
        link: '',
        status: progress.error ? 'failed' : 'idle',
        latestRunId: progress.latestRunId,
        activeRunId: null,
        ...(progress.error ? { error: progress.error } : {}),
        ...(classified.isRateLimit ? { errorKind: 'rate_limit' as const } : {}),
        ...(classified.resetAt ? { resetAt: classified.resetAt } : {}),
      },
      messages: recentMessages,
    };
  };

  const send: AgentBackend['send'] = async (threadId, message) => {
    await sendOrcaMessage(threadId, message, bin, sendOptions);
  };

  const interrupt: AgentBackend['interrupt'] = async () => {
    throw new Error("Orca chat sessions can't be interrupted from Serra yet — stop it in Orca.");
  };

  const list: AgentBackend['list'] = async ({ project, title, since }) => {
    const from = Date.parse(since);
    if (Number.isNaN(from)) return [];
    const repos = await listOrcaRepos(bin, readOptions);
    const canonicalProject = safeRealpath(project);
    const matchedRepo = repos.find((repo) => repo.path === project || safeRealpath(repo.path) === canonicalProject);
    if (!matchedRepo) return [];

    const configuredAgent = agent?.trim() || null;
    const agents = await listOrcaAgents(bin, readOptions);
    // Before the rename lands, the session carries Orca's worktree name rather than Serra's title. Match either, and
    // the worktree id too, so a restart between Orca's create and Serra's save still finds the chat. Skip the slug
    // fallback when the title has no ASCII slug characters (avoiding collisions on the generic `task` fallback).
    const slug = /[a-z0-9]/i.test(title) ? orcaSlug(title) : null;
    const matched = agents
      .filter((entry): entry is OrcaAgentSummary & { updatedAt: string } =>
        belongsToRepo(entry, matchedRepo, canonicalProject)
        && (!configuredAgent || !entry.agent || entry.agent === configuredAgent)
        && (entry.title === title
          || (slug !== null && (entry.workspace === slug
            || (entry.worktreeId !== null && entry.worktreeId.endsWith(`/${slug}`)))))
        && entry.updatedAt !== null
        && Date.parse(entry.updatedAt) >= from)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of matched) {
      const id = rawSessionId(entry.orcaSessionId);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    return ids;
  };

  const settle: AgentBackend['settle'] = async (threadId) => {
    let worktreeId: string | null = null;
    try {
      const shown = await showOrcaAgent(threadId, bin, readOptions);
      worktreeId = shown.place?.worktreeId ?? null;
    } catch (error) {
      if (isMissingOrcaEntity(error)) return;
      throw error;
    }
    if (!worktreeId) return;
    try {
      await settleOrcaWorktree(worktreeId, bin, callOptions);
    } catch (error) {
      if (isMissingOrcaEntity(error)) return;
      throw error;
    }
  };

  const check: NonNullable<AgentBackend['check']> = async () => {
    const status = await orcaStatus(bin, readOptions);
    if (!status.reachable) {
      throw new Error("Orca isn't running. Open Orca and try again.");
    }
    return { version: status.appVersion };
  };

  return {
    id: 'orca',
    key: agent ? `orca:${agent}` : 'orca',
    label: agent ? `Orca (${agentLabel(agent)})` : 'Orca',
    capabilities: ORCA_CAPABILITIES,
    start,
    send,
    interrupt,
    read,
    wait: (threadId, options) => pollUntilSettled(read, threadId, options),
    list,
    settle,
    check,
    close: async () => {},
  };
};
