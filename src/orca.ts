// Orca CLI client: binary discovery, JSON envelope handling, and typed runtime-guarded wrappers for the Orca v1.4.278
// CLI contract. Modelled after src/t3.ts, reusing its subprocess runner by default and accepting an injectable runner
// for deterministic offline tests.
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { toolEnv } from './exec.ts';
import { isRecord, parseJson } from './json-guards.ts';
import { CommandError } from './lib/errors.ts';
import { mergePaths } from './shell-path.ts';
import { run } from './t3.ts';

/** Default macOS path for the Orca CLI shipped inside Orca.app. */
export const DEFAULT_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca';

/** A launch checkout, setup hooks and the agent's first turn: longer than a read, which only asks what happened. */
export const ORCA_START_TIMEOUT_MS = 180_000;

/** A read (`agent show`, `agent read`, the model catalog): quick, so a hung CLI fails the poll instead of stalling it. */
export const ORCA_READ_TIMEOUT_MS = 15_000;

/** A follow-up send: orchestration mail delivery can take longer than a read, but still must not hold a job forever. */
export const ORCA_SEND_TIMEOUT_MS = 30_000;

/** The root directory where Orca creates managed worktrees, resolved now so a changed `HOME` is honoured. */
export const orcaWorktreesDir = (): string => join(homedir(), 'orca', 'workspaces');

/**
 * PATH to find the CLI with: the daemon's, then the folders a GUI-launched app never inherits from a login shell.
 * `findOrca` still falls back to the app bundle on macOS, so a default install is found either way.
 */
export const orcaSearchPath = (path = process.env.PATH ?? ''): string =>
  mergePaths(path, '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin'));

const ORCA_SESSION_PREFIX = 'orca_session_id:';
/** A session id the CLI may be given as an argument: no leading `-` (which would parse as a flag), no whitespace. */
const ORCA_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const NOT_RUNNING_RE = /runtime_unavailable|daemon_unavailable|ECONNREFUSED|not running|unable to connect|could ?n[o']t connect|connection refused/i;
const ORCA_MAIL_HEADER = /^─{2,}\s*From:\s.+$/i;
const ORCA_MAIL_SUBJECT = /^Subject:\s.*$/i;
const ORCA_MAIL_REPLY_HINT = /^\[Reply:\s*orca orchestration reply\b.*\]$/i;
const ORCA_MAIL_FOOTER = /^─{3,}\s*$/;
const ORCA_MAIL_REPLY_FOOTER = /^─{2,}\s*Reply with:\s*orca orchestration reply\b.*─{2,}\s*$/i;
const isMailFooter = (line: string): boolean => ORCA_MAIL_FOOTER.test(line) || ORCA_MAIL_REPLY_FOOTER.test(line);

/** Runs an Orca CLI command and resolves with its stdout. Rejects on non-zero exit or spawn failure. */
export type OrcaRunner = (cmd: string, args: string[], options?: { input?: string; timeoutMs?: number }) => Promise<string>;

export interface OrcaCallOptions {
  /** Remote Orca environment selector passed via `--environment <selector>`. */
  environment?: string;
  /** Command runner; defaults to `run` from `src/t3.ts`. */
  exec?: OrcaRunner;
  /** Command timeout in milliseconds. */
  timeoutMs?: number;
}

/** A structured failure from the Orca CLI, carrying its error `code` and a plain-sentence `message`. */
export class OrcaError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OrcaError';
    this.code = code;
  }
}

interface OrcaStatus {
  running: boolean;
  reachable: boolean;
  state: string;
  appVersion: string | null;
}

interface OrcaInstalledAgent {
  id: string;
  name: string;
  default: boolean;
}

export interface OrcaRepo {
  id: string;
  path: string;
  displayName: string;
  kind: 'git' | 'folder';
}

interface StartOrcaWorktreeInput {
  project: string;
  baseRef: string;
  branch: string;
  agent: string;
  brief: string;
  title?: string;
  name?: string;
  model?: string;
  effort?: string;
}

interface OrcaWorktreeStartResult {
  sessionId: string;
  worktreeId: string | null;
}

interface StartOrcaFolderInput {
  path: string;
  agent: string;
  brief: string;
  title?: string;
  model?: string;
  effort?: string;
}

interface OrcaAgentPlace {
  agent: string;
  state: string;
  worktreeId: string | null;
  workspace: string | null;
  repo: string | null;
  title: string | null;
  lastAssistantMessage: string | null;
  updatedAt: string | null;
}

export interface OrcaAgentShow {
  orcaSessionId: string;
  kind: string;
  place: OrcaAgentPlace | null;
}

export type OrcaReadEntry =
  | { kind: 'message'; role: 'user' | 'assistant'; text: string }
  | { kind: 'error'; text: string };

export interface OrcaAgentRead {
  orcaSessionId: string;
  kind: string;
  agent: string;
  entries: OrcaReadEntry[];
  limited: boolean;
  state?: 'working' | 'done';
}

interface ListOrcaAgentsOptions extends OrcaCallOptions {
  worktree?: string;
}

export interface OrcaAgentSummary {
  orcaSessionId: string;
  kind: string;
  agent: string;
  state: string;
  worktreeId: string | null;
  workspace: string | null;
  repo: string | null;
  title: string | null;
  updatedAt: string | null;
}

const isExecutableFile = (file: string): boolean => {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const findOnPath = (command: string, path: string): string | null => {
  if (!command || command.includes('/')) return null;
  for (const folder of path.split(delimiter)) {
    // A relative entry would resolve against Serra's folder here and against the project's when spawned.
    if (!folder || !isAbsolute(folder)) continue;
    const candidate = join(folder, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
};

/**
 * Resolves the `orca` binary: checks `ORCA_BIN` in `env`, then `orca` on `path`, then the default macOS app bundle
 * path (`DEFAULT_ORCA_BIN`). Returns null when no executable is found.
 */
export const findOrca = (path: string, env: NodeJS.ProcessEnv = process.env, defaultBin = DEFAULT_ORCA_BIN): string | null => {
  const configured = env.ORCA_BIN?.trim();
  if (configured) {
    if (isAbsolute(configured)) {
      if (isExecutableFile(configured)) return configured;
    } else {
      const resolved = findOnPath(configured, path);
      if (resolved) return resolved;
    }
  }
  const onPath = findOnPath('orca', path);
  if (onPath) return onPath;
  return defaultBin && isExecutableFile(defaultBin) ? defaultBin : null;
};

const rawSessionId = (id: string): string => (id.startsWith(ORCA_SESSION_PREFIX) ? id.slice(ORCA_SESSION_PREFIX.length) : id);

const qualifiedSessionId = (id: string): string => (id.startsWith(ORCA_SESSION_PREFIX) ? id : `${ORCA_SESSION_PREFIX}${id}`);

/** A session id as an argv value: refuses one that would parse as a flag or smuggle a second argument. */
const sessionArgument = (id: string): string => {
  const raw = rawSessionId(id.trim());
  if (!ORCA_SESSION_ID.test(raw)) throw new OrcaError('invalid_session_id', 'That Orca session ID looks wrong.');
  return raw;
};

/** A non-text value (agent, model, ref, path) as an argv value: refuses one a CLI would read as another flag. */
const flagValue = (what: string, value: string): string => {
  if (!value || value.startsWith('-') || /[\0\r\n]/.test(value)) throw new OrcaError('invalid_argument', `Invalid ${what}.`);
  return value;
};

const safeRealpath = (filePath: string): string => {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
};

/** The worktree name Orca is given for a title (`worktree create --name=…`), and that it reports back in `workspace`. */
export const orcaSlug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '') || 'task';

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

const parseTimestamp = (value: unknown): string | null => {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return null;
};

const extractJsonObject = (raw: string): Record<string, unknown> | null => {
  const start = raw.indexOf('{');
  if (start === -1) return null;
  const parsed = parseJson(raw.slice(start));
  return isRecord(parsed) ? parsed : null;
};

const orcaErrorFromEnvelope = (err: unknown): OrcaError => {
  const code = isRecord(err) && typeof err.code === 'string' && err.code.trim() ? err.code.trim() : 'unknown';
  const rawMessage = isRecord(err) && typeof err.message === 'string' ? err.message.trim() : '';
  if (code === 'runtime_unavailable' || NOT_RUNNING_RE.test(rawMessage)) {
    return new OrcaError('runtime_unavailable', "Orca isn't running. Open Orca and try again.");
  }
  return new OrcaError(code, rawMessage || `Orca returned an error (${code}).`);
};

/** The default runner: the Orca CLI gets the allowlisted environment, never the daemon's tokens. */
const defaultExec: OrcaRunner = (cmd, args, options) =>
  run(cmd, args, { ...options, env: toolEnv(process.env.PATH ?? '') });

const runOrca = async (
  bin: string,
  args: string[],
  options: OrcaCallOptions = {},
  stdinInput?: string,
): Promise<unknown> => {
  const fullArgs = [
    ...args,
    ...(options.environment ? [`--environment=${flagValue('Orca environment', options.environment)}`] : []),
    '--json',
  ];
  const exec = options.exec ?? defaultExec;
  const label = `orca ${args.slice(0, 2).join(' ')}`.trim();
  let raw: string;
  try {
    raw = await exec(bin, fullArgs, {
      ...(stdinInput !== undefined ? { input: stdinInput } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch (error) {
    if (error instanceof CommandError) {
      if (error.reason === 'missing') {
        throw new OrcaError('missing_binary', "Serra can't find Orca's `orca` command. Install Orca and try again.");
      }
      if (error.reason === 'timeout') {
        throw new OrcaError('timeout', `\`${error.command}\` didn't answer in time. Try again.`);
      }
      // The envelope is on stdout; stderr may hold a warning the command also printed.
      const envelope = extractJsonObject(error.stdout) ?? extractJsonObject(error.detail);
      if (envelope && envelope.ok === false) {
        throw orcaErrorFromEnvelope(envelope.error);
      }
      if (NOT_RUNNING_RE.test(`${error.detail}\n${error.stdout}`)) {
        throw new OrcaError('runtime_unavailable', "Orca isn't running. Open Orca and try again.");
      }
      const line = error.detail.split('\n', 1)[0]?.trim();
      throw new OrcaError('cli_error', line || `\`${label}\` failed.`);
    }
    if (error instanceof OrcaError) throw error;
    if (error instanceof Error) {
      const envelope = extractJsonObject(error.message);
      if (envelope && envelope.ok === false) {
        throw orcaErrorFromEnvelope(envelope.error);
      }
      if (NOT_RUNNING_RE.test(error.message)) {
        throw new OrcaError('runtime_unavailable', "Orca isn't running. Open Orca and try again.");
      }
      throw new OrcaError('cli_error', error.message.split('\n', 1)[0]?.trim() || `\`${label}\` failed.`);
    }
    throw new OrcaError('cli_error', `\`${label}\` failed.`);
  }

  const envelope = extractJsonObject(raw);
  if (!envelope || typeof envelope.ok !== 'boolean') {
    throw new OrcaError('invalid_json', `Unexpected JSON from \`${label}\`.`);
  }
  if (!envelope.ok) {
    throw orcaErrorFromEnvelope(envelope.error);
  }
  return envelope.result;
};

/** Checks whether the Orca app and runtime are running and reachable. */
export const orcaStatus = async (bin = DEFAULT_ORCA_BIN, options?: OrcaCallOptions): Promise<OrcaStatus> => {
  const result = await runOrca(bin, ['status'], options);
  if (!isRecord(result)) throw new OrcaError('invalid_response', 'Unexpected Orca status output.');
  const app = isRecord(result.app) ? result.app : result;
  const runtime = isRecord(result.runtime) ? result.runtime : result;
  const running = typeof app.running === 'boolean' ? app.running : null;
  if (running === null) throw new OrcaError('invalid_response', 'Unexpected Orca status output.');
  const hasRuntime = isRecord(result.runtime);
  const reachable = typeof runtime.reachable === 'boolean' ? runtime.reachable : (!hasRuntime && !running ? false : null);
  const state = typeof runtime.state === 'string' ? runtime.state : (!hasRuntime && !running ? 'stopped' : null);
  if (reachable === null || state === null) throw new OrcaError('invalid_response', 'Unexpected Orca status output.');
  const appVersion = typeof runtime.appVersion === 'string' && runtime.appVersion.length > 0 ? runtime.appVersion : null;
  return { running, reachable, state, appVersion };
};

/** One model Orca's catalog offers for an inner agent. */
export interface OrcaModel {
  id: string;
}

/** Lists the models Orca offers for an inner agent (`orca agent models --agent <id>`). */
export const listOrcaModels = async (
  agent: string,
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<OrcaModel[]> => {
  const result = await runOrca(bin, ['agent', 'models', '--agent', flagValue('Orca agent', agent)], options);
  if (!isRecord(result) || !Array.isArray(result.models)) {
    throw new OrcaError('invalid_response', 'Unexpected Orca agent models output.');
  }
  const models: OrcaModel[] = [];
  for (const item of result.models) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) {
      throw new OrcaError('invalid_response', 'Unexpected entry in Orca agent models output.');
    }
    models.push({ id: item.id });
  }
  return models;
};

/** Lists agent CLIs installed and launchable in Orca. */
export const installedOrcaAgents = async (bin = DEFAULT_ORCA_BIN, options?: OrcaCallOptions): Promise<OrcaInstalledAgent[]> => {
  const result = await runOrca(bin, ['agent', 'installed'], options);
  const list = Array.isArray(result) ? result : isRecord(result) && Array.isArray(result.agents) ? result.agents : null;
  if (!list) throw new OrcaError('invalid_response', 'Unexpected Orca installed agents output.');
  const agents: OrcaInstalledAgent[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.default !== 'boolean') {
      throw new OrcaError('invalid_response', 'Unexpected entry in Orca installed agents output.');
    }
    agents.push({ id: item.id, name: item.name, default: item.default });
  }
  return agents;
};

/** Lists repositories and folder workspaces registered in Orca. */
export const listOrcaRepos = async (bin = DEFAULT_ORCA_BIN, options?: OrcaCallOptions): Promise<OrcaRepo[]> => {
  const result = await runOrca(bin, ['repo', 'list'], options);
  const list = Array.isArray(result) ? result : isRecord(result) && Array.isArray(result.repos) ? result.repos : null;
  if (!list) throw new OrcaError('invalid_response', 'Unexpected Orca repo list output.');
  const repos: OrcaRepo[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.path !== 'string') {
      throw new OrcaError('invalid_response', 'Unexpected entry in Orca repo list output.');
    }
    repos.push({
      id: item.id,
      path: item.path,
      displayName: typeof item.displayName === 'string' && item.displayName.length > 0 ? item.displayName : basename(item.path),
      kind: item.kind === 'folder' ? 'folder' : 'git',
    });
  }
  return repos;
};

/** Ensures `repoPath` is registered in Orca (matching by realpath/path), adding it if missing, and returns its repo ID. */
export const ensureOrcaRepo = async (
  repoPath: string,
  kind: 'git' | 'folder' = 'git',
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<string> => {
  const repos = await listOrcaRepos(bin, options);
  const canonical = safeRealpath(repoPath);
  const existing = repos.find((repo) => repo.path === repoPath || safeRealpath(repo.path) === canonical);
  if (existing) return existing.id;
  const addArgs = ['repo', 'add', '--path', flagValue('repository path', repoPath), ...(kind === 'folder' ? ['--kind', 'folder'] : [])];
  const result = await runOrca(bin, addArgs, options);
  const id = isRecord(result)
    ? (typeof result.id === 'string' && result.id
      ? result.id
      : isRecord(result.repo) && typeof result.repo.id === 'string' && result.repo.id
        ? result.repo.id
        : null)
    : null;
  if (!id) throw new OrcaError('invalid_response', 'Orca repo add returned no repo ID.');
  return id;
};

const extractLaunchSession = (result: unknown): { sessionId: string | null; detail: string | null } => {
  if (!isRecord(result)) return { sessionId: null, detail: null };
  const container = isRecord(result.launch) ? result.launch : result;
  const outcome = isRecord(container.outcome) ? container.outcome : null;
  const receipt = isRecord(container.receipt) ? container.receipt : null;
  const detail = receipt && typeof receipt.detail === 'string' && receipt.detail.trim() ? receipt.detail.trim() : null;
  const id = (outcome && typeof outcome.sessionId === 'string' && outcome.sessionId)
    || (typeof container.sessionId === 'string' && container.sessionId)
    || null;
  return { sessionId: id ? rawSessionId(id) : null, detail };
};

const renameOrcaChatBestEffort = async (
  sessionId: string,
  title: string | undefined,
  bin: string,
  options?: OrcaCallOptions,
): Promise<void> => {
  const name = title?.trim();
  if (!name) return;
  try {
    await runOrca(bin, ['chat', 'rename', '--session', sessionArgument(sessionId), `--name=${name}`], options);
  } catch {
    // Best effort: never fail session startup if renaming the tab fails.
  }
};

/** Ensures the repo is registered, creates a worktree with a chat agent, best-effort renames it, and returns its IDs. */
export const startOrcaWorktree = async (
  input: StartOrcaWorktreeInput,
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<OrcaWorktreeStartResult> => {
  const repoId = await ensureOrcaRepo(input.project, 'git', bin, options);
  const slug = input.name?.trim() || orcaSlug(input.title || input.branch);
  const args = [
    'worktree', 'create',
    `--name=${slug}`,
    '--repo', `id:${flagValue('Orca repo id', repoId)}`,
    '--base-branch', flagValue('base ref', input.baseRef),
    '--branch', flagValue('branch', input.branch),
    '--agent', flagValue('Orca agent', input.agent),
    '--surface', 'chat',
    // `=` keeps a brief that starts with `-` (Markdown frontmatter, a diff) from being read as another flag.
    `--prompt=${input.brief}`,
    ...(input.model ? ['--model', flagValue('model', input.model)] : []),
    ...(input.effort ? ['--effort', flagValue('reasoning effort', input.effort)] : []),
    '--no-parent',
  ];
  const since = Date.now();
  try {
    const result = await runOrca(bin, args, options);
    const { sessionId, detail } = extractLaunchSession(result);
    if (!sessionId) {
      throw new OrcaError('invalid_response', detail ? `Orca didn't start a chat session: ${detail}` : 'Orca worktree create returned no chat session ID.');
    }
    const worktree = isRecord(result) && isRecord(result.worktree) ? result.worktree : null;
    const worktreeId = worktree && typeof worktree.id === 'string' && worktree.id ? worktree.id : null;
    await renameOrcaChatBestEffort(sessionId, input.title, bin, options);
    return { sessionId, worktreeId };
  } catch (error) {
    const recovered = await recoverTimedOutStart(error, { slug, ...(input.title ? { title: input.title } : {}), since }, bin, options);
    if (!recovered) throw error;
    await renameOrcaChatBestEffort(recovered.sessionId, input.title, bin, options);
    return recovered;
  }
};

/** Ensures the folder is registered (`--kind folder`), launches a chat agent in it, best-effort renames it, and returns the session ID. */
export const startOrcaFolder = async (
  input: StartOrcaFolderInput,
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<string> => {
  await ensureOrcaRepo(input.path, 'folder', bin, options);
  const args = [
    'agent', 'launch',
    '--agent', flagValue('Orca agent', input.agent),
    '--worktree', `path:${flagValue('workspace path', input.path)}`,
    '--surface', 'chat',
    `--prompt=${input.brief}`,
    ...(input.model ? ['--model', flagValue('model', input.model)] : []),
    ...(input.effort ? ['--effort', flagValue('reasoning effort', input.effort)] : []),
  ];
  const since = Date.now();
  try {
    const result = await runOrca(bin, args, options);
    const { sessionId, detail } = extractLaunchSession(result);
    if (!sessionId) {
      throw new OrcaError('invalid_response', detail ? `Orca didn't start a chat session: ${detail}` : 'Orca agent launch returned no chat session ID.');
    }
    await renameOrcaChatBestEffort(sessionId, input.title, bin, options);
    return sessionId;
  } catch (error) {
    const recovered = await recoverTimedOutStart(error, { slug: basename(input.path), ...(input.title ? { title: input.title } : {}), since }, bin, options);
    if (!recovered) throw error;
    await renameOrcaChatBestEffort(recovered.sessionId, input.title, bin, options);
    return recovered.sessionId;
  }
};

const parsePlace = (value: unknown, fallbackAgent: string): OrcaAgentPlace | null => {
  if (!isRecord(value)) return null;
  return {
    agent: typeof value.agent === 'string' && value.agent ? value.agent : fallbackAgent,
    state: typeof value.state === 'string' && value.state ? value.state : 'unknown',
    worktreeId: stringOrNull(value.worktreeId),
    workspace: stringOrNull(value.workspace),
    repo: stringOrNull(value.repo),
    title: stringOrNull(value.title),
    lastAssistantMessage: stringOrNull(value.lastAssistantMessage),
    updatedAt: parseTimestamp(value.updatedAt),
  };
};

/** Inspects an Orca agent session's current place and state. */
export const showOrcaAgent = async (
  sessionId: string,
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<OrcaAgentShow> => {
  const result = await runOrca(bin, ['agent', 'show', sessionArgument(sessionId)], options);
  if (!isRecord(result) || typeof result.orcaSessionId !== 'string' || typeof result.kind !== 'string') {
    throw new OrcaError('invalid_response', `Unexpected Orca agent show output for ${sessionId}.`);
  }
  const fallbackAgent = typeof result.agent === 'string' ? result.agent : '';
  let place: OrcaAgentPlace | null = null;
  if (isRecord(result.place)) {
    place = parsePlace(result.place, fallbackAgent);
  } else if (Array.isArray(result.places)) {
    const places = result.places.map((item) => parsePlace(item, fallbackAgent)).filter((item): item is OrcaAgentPlace => item !== null);
    place = places.find((item) => item.state === 'waiting' || item.state === 'blocked')
      ?? places.find((item) => item.state === 'working')
      ?? places[0]
      ?? null;
  }
  return { orcaSessionId: result.orcaSessionId, kind: result.kind, place };
};

/** Reads an Orca agent session's transcript entries (oldest first, up to `limit` newest entries). */
export const readOrcaAgent = async (
  sessionId: string,
  limit = 20,
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<OrcaAgentRead> => {
  const clamped = Math.min(100, Math.max(1, Math.trunc(limit)));
  const result = await runOrca(bin, ['agent', 'read', sessionArgument(sessionId), '--limit', String(clamped)], options);
  if (!isRecord(result) || typeof result.orcaSessionId !== 'string' || !Array.isArray(result.entries)) {
    throw new OrcaError('invalid_response', `Unexpected Orca agent read output for ${sessionId}.`);
  }
  const entries: OrcaReadEntry[] = [];
  for (const entry of result.entries) {
    if (!isRecord(entry)) continue;
    if (entry.kind === 'message' && (entry.role === 'user' || entry.role === 'assistant') && typeof entry.text === 'string') {
      entries.push({ kind: 'message', role: entry.role, text: entry.text });
    } else if (entry.kind === 'error' && typeof entry.text === 'string') {
      entries.push({ kind: 'error', text: entry.text });
    }
  }
  const state = result.state === 'working' || result.state === 'done' ? result.state : undefined;
  return {
    orcaSessionId: result.orcaSessionId,
    kind: typeof result.kind === 'string' ? result.kind : 'chat',
    agent: typeof result.agent === 'string' ? result.agent : '',
    entries,
    limited: result.limited === true,
    ...(state !== undefined ? { state } : {}),
  };
};

/** Lists Orca agent sessions (optionally filtered to a worktree selector). */
export const listOrcaAgents = async (
  bin = DEFAULT_ORCA_BIN,
  options?: ListOrcaAgentsOptions,
): Promise<OrcaAgentSummary[]> => {
  const args = ['agent', 'list', ...(options?.worktree ? ['--worktree', options.worktree] : [])];
  const result = await runOrca(bin, args, options);
  const list = Array.isArray(result) ? result : isRecord(result) && Array.isArray(result.agents) ? result.agents : null;
  if (!list) throw new OrcaError('invalid_response', 'Unexpected Orca agent list output.');
  const agents: OrcaAgentSummary[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.orcaSessionId !== 'string' || !item.orcaSessionId) continue;
    agents.push({
      orcaSessionId: item.orcaSessionId,
      kind: typeof item.kind === 'string' ? item.kind : 'chat',
      agent: typeof item.agent === 'string' ? item.agent : '',
      state: typeof item.state === 'string' ? item.state : 'unknown',
      worktreeId: stringOrNull(item.worktreeId),
      workspace: stringOrNull(item.workspace),
      repo: stringOrNull(item.repo),
      title: stringOrNull(item.title),
      updatedAt: parseTimestamp(item.updatedAt),
    });
  }
  return agents;
};

/**
 * After a create/launch timeout, Orca may still have started the worktree and agent. Find the session it made so the
 * job can adopt it instead of failing and leaving it orphaned. Returns null for any other error; when the timeout
 * still has no matching session, throws `start_timeout` so the job fails with a sentence that says what to check.
 */
const recoverTimedOutStart = async (
  error: unknown,
  wanted: { slug: string; title?: string; since: number },
  bin: string,
  options?: OrcaCallOptions,
): Promise<OrcaWorktreeStartResult | null> => {
  if (!(error instanceof OrcaError) || error.code !== 'timeout') return null;
  let agents: OrcaAgentSummary[];
  try {
    agents = await listOrcaAgents(bin, options);
  } catch {
    return null;
  }
  const at = (entry: OrcaAgentSummary): number => (entry.updatedAt === null ? 0 : Date.parse(entry.updatedAt));
  const from = wanted.since - 60_000;
  const newest = agents
    .filter((entry) =>
      (entry.workspace === wanted.slug
        || (wanted.title !== undefined && entry.title === wanted.title)
        || (entry.worktreeId !== null && entry.worktreeId.endsWith(`/${wanted.slug}`)))
      && (entry.updatedAt === null || at(entry) >= from))
    .sort((a, b) => at(b) - at(a))[0];
  if (!newest) {
    throw new OrcaError('start_timeout', "Orca didn't confirm the worktree launch in time. Check Orca for a worktree that may have started; the job wasn't saved.");
  }
  return { sessionId: rawSessionId(newest.orcaSessionId), worktreeId: newest.worktreeId };
};

/** Sends a follow-up message to an Orca chat session over orchestration mail, passing the body via stdin. */
export const sendOrcaMessage = async (
  sessionId: string,
  message: string,
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<void> => {
  await runOrca(
    bin,
    [
      'orchestration', 'send',
      '--from', 'serra',
      '--to', qualifiedSessionId(sessionArgument(sessionId)),
      '--subject', 'Follow-up',
      '--body-file', '-',
    ],
    options,
    message,
  );
};

/**
 * Unwraps Orca's `──── From: SERRA (serra) ... ────` mail header and closing rule footer from user transcript entries.
 * Normal user text without an Orca mail header is returned untouched.
 */
export const stripOrcaMailEnvelope = (text: string): string => {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const firstIdx = lines.findIndex((line) => line.trim() !== '');
  if (firstIdx === -1) return text;
  const firstLine = lines[firstIdx];
  if (firstLine === undefined || !ORCA_MAIL_HEADER.test(firstLine.trim())) return text;

  let endIdx = lines.length - 1;
  while (endIdx > firstIdx && (lines[endIdx]?.trim() ?? '') === '') endIdx -= 1;
  const lastLine = lines[endIdx];
  if (endIdx > firstIdx && lastLine !== undefined && isMailFooter(lastLine.trim())) {
    endIdx -= 1;
  }

  const body = lines.slice(firstIdx + 1, endIdx + 1);
  // Orca's own `Subject:` sits directly under the header. Only that line is mail, never a blank followed by a user's
  // own `Subject: …` line (a reply about email, say), which must come through untouched.
  if (body.length > 0 && ORCA_MAIL_SUBJECT.test((body[0] ?? '').trim())) body.shift();
  while (body.length > 0 && (body[0]?.trim() ?? '') === '') body.shift();
  while (body.length > 0 && (body[body.length - 1]?.trim() ?? '') === '') body.pop();
  if (body.length > 0 && ORCA_MAIL_REPLY_HINT.test((body[body.length - 1] ?? '').trim())) body.pop();
  while (body.length > 0 && (body[body.length - 1]?.trim() ?? '') === '') body.pop();
  return body.join('\n');
};

/** Marks an Orca worktree completed on its workspace board. */
export const settleOrcaWorktree = async (
  worktreeId: string,
  bin = DEFAULT_ORCA_BIN,
  options?: OrcaCallOptions,
): Promise<void> => {
  const selector = /^(?:id|folder|identity|path|name|branch):/.test(worktreeId) ? worktreeId : `id:${worktreeId}`;
  await runOrca(bin, ['worktree', 'set', '--worktree', selector, '--workspace-status', 'completed'], options);
};
