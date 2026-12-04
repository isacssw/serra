// Orca behind Serra's agent interface (src/agent/backend.ts). Wraps Serra's Orca CLI client (src/orca.ts):
// - worktree runs use `orca worktree create --surface chat`; folder runs register the folder and call `orca agent launch`;
// - follow-ups go through `orca orchestration send --body-file -` on stdin;
// - state and history come from `orca agent show` and `orca agent read`, with deterministic per-turn run IDs so
//   `pollUntilSettled` and `src/lifecycle.ts` follow multi-turn chats reliably even when history is window-limited.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_ORCA_BIN,
  installedOrcaAgents,
  listOrcaAgents,
  listOrcaRepos,
  OrcaError,
  orcaStatus,
  readOrcaAgent,
  sendOrcaMessage,
  settleOrcaWorktree,
  showOrcaAgent,
  startOrcaFolder,
  startOrcaWorktree,
  stripOrcaMailEnvelope,
  type OrcaAgentSummary,
  type OrcaCallOptions,
  type OrcaReadEntry,
  type OrcaRepo,
  type OrcaRunner,
} from '../orca.ts';
import { pollUntilSettled, type AgentBackend, type BackendCapabilities, type RunDetail, type StartRun } from './backend.ts';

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
}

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

export const groupOrcaTurns = (entries: OrcaReadEntry[], limited: boolean): Turn[] => {
  const turns: Turn[] = [];
  let turnIndex = 0;
  const seenUserTexts = new Map<string, number>();

  for (const entry of entries) {
    if (entry.kind === 'message' && entry.role === 'user') {
      const text = stripOrcaMailEnvelope(entry.text);
      let id: string;
      if (!limited) {
        turnIndex += 1;
        id = `turn-${turnIndex}`;
      } else {
        const count = seenUserTexts.get(text) ?? 0;
        seenUserTexts.set(text, count + 1);
        id = hashTurnId(count === 0 ? text : `${text}\0${count}`);
      }
      turns.push({ id, messages: [{ role: 'user', runId: id, text }], endedWithError: null });
      continue;
    }

    if (entry.kind === 'message' && entry.role === 'assistant') {
      let current = turns.at(-1);
      if (!current) {
        const id = limited ? hashTurnId(`assistant:${entry.text}`) : 'turn-0';
        current = { id, messages: [], endedWithError: null };
        turns.push(current);
      }
      current.messages.push({ role: 'assistant', runId: current.id, text: entry.text });
      current.endedWithError = null;
      continue;
    }

    // Error entry
    let current = turns.at(-1);
    if (!current) {
      const id = limited ? hashTurnId(`error:${entry.text}`) : 'turn-0';
      current = { id, messages: [], endedWithError: null };
      turns.push(current);
    }
    current.endedWithError = entry.text.trim() || 'Orca stopped with an error.';
  }

  return turns;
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
}: OrcaBackendOptions = {}): AgentBackend => {
  const callOptions: OrcaCallOptions = {
    ...(environment ? { environment } : {}),
    ...(exec ? { exec } : {}),
  };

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
        callOptions,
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
      callOptions,
    );
  };

  const read: AgentBackend['read'] = async (threadId, messages): Promise<RunDetail> => {
    const limit = Math.min(100, Math.max(20, (messages ?? 10) * 2));
    const [shown, transcript] = await Promise.all([
      showOrcaAgent(threadId, bin, callOptions),
      readOrcaAgent(threadId, limit, bin, callOptions),
    ]);

    const turns = groupOrcaTurns(transcript.entries, transcript.limited);
    const placeState = shown.place?.state;
    const isWaiting = placeState === 'waiting' || placeState === 'blocked';
    const isWorking = !isWaiting && (placeState === 'working' || transcript.state === 'working');

    const lastTurn = turns.at(-1);
    const prevTurn = turns.length >= 2 ? turns.at(-2) : undefined;
    const currentTurnId = lastTurn?.id ?? (isWaiting || isWorking ? 'turn-1' : null);
    const prevCompletedTurnId = prevTurn?.id ?? null;

    const allMessages = turns.flatMap((turn) => turn.messages);
    const recentMessages = messages !== undefined ? allMessages.slice(-Math.max(1, messages)) : allMessages;

    if (isWaiting) {
      return {
        thread: {
          threadId,
          link: '',
          status: 'waiting',
          latestRunId: prevCompletedTurnId,
          activeRunId: currentTurnId,
          pendingRequestCount: 1,
        },
        messages: recentMessages,
      };
    }

    if (isWorking) {
      return {
        thread: {
          threadId,
          link: '',
          status: 'running',
          latestRunId: prevCompletedTurnId,
          activeRunId: currentTurnId,
        },
        messages: recentMessages,
      };
    }

    const error = lastTurn?.endedWithError ?? undefined;
    return {
      thread: {
        threadId,
        link: '',
        status: error ? 'failed' : 'idle',
        latestRunId: currentTurnId,
        activeRunId: null,
        ...(error ? { error } : {}),
      },
      messages: recentMessages,
    };
  };

  const send: AgentBackend['send'] = async (threadId, message) => {
    await sendOrcaMessage(threadId, message, bin, callOptions);
  };

  const interrupt: AgentBackend['interrupt'] = async () => {
    throw new Error("Orca chat sessions can't be interrupted from Serra yet — stop it in Orca.");
  };

  const list: AgentBackend['list'] = async ({ project, title, since }) => {
    const repos = await listOrcaRepos(bin, callOptions);
    const canonicalProject = safeRealpath(project);
    const matchedRepo = repos.find((repo) => repo.path === project || safeRealpath(repo.path) === canonicalProject);
    if (!matchedRepo) return [];

    const from = Date.parse(since);
    const agents = await listOrcaAgents(bin, callOptions);
    const matched = agents
      .filter((entry): entry is OrcaAgentSummary & { updatedAt: string } =>
        belongsToRepo(entry, matchedRepo, canonicalProject)
        && entry.title === title
        && entry.updatedAt !== null
        && (Number.isNaN(from) || Date.parse(entry.updatedAt) >= from))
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
      const shown = await showOrcaAgent(threadId, bin, callOptions);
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
    const status = await orcaStatus(bin, callOptions);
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
