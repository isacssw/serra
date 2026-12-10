// Which agent backend the owner picked, and the ACP agents Serra can offer. Stored in `agent-backend.json` in the
// profile, read on every run, so a change applies to the next one. Without the file, T3 runs everything.
//
// The common ACP agents come built in. Claude Code's and Codex's ACP adapters ship with Serra (pinned dependencies,
// resolved from Serra's own node_modules and run with Serra's own Node or Electron), like T3 ships the Claude Agent
// SDK: the owner only needs the `claude` or `codex` CLI, signed in, and the adapter runs that CLI (not a copy of its
// own: the SDK's and Codex's bundled binaries are left out, see `pnpm.ignoredOptionalDependencies`). OpenCode and
// Gemini CLI are the agents themselves, offered when their command is on the owner's PATH. Serra never installs one. The owner can add their own in the file (name, command, args, env, cwd); env values come from the owner's
// own file, never from Serra's code, and are never shown or logged.
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../config.ts';
import { isRecord, parseJson } from '../json-guards.ts';
import { findOrca, isOrcaBinary, type OrcaRunner } from '../orca.ts';
import { isCapyId } from '../capy.ts';
import type { SecretSource } from '../contracts.ts';
import { validateSecretSource } from '../secrets.ts';
import { EVE_AGENT_ID, eveCloudAgent, eveSentence, parseEveCloud, type EveCheck, type EveCloud, type EveSecret } from './eve-cloud.ts';

/** An adapter Serra ships: the npm package, the CLI it drives, and the variable that tells it where that CLI is. */
interface BundledAdapter {
  package: string;
  /** `import.meta.resolve` of its package.json, written out per adapter so the dependency checker sees each one. */
  manifest: () => string;
  cli: string;
  cliEnv: string;
}

/** One ACP agent the owner can pick: a command that speaks ACP on stdio, or an adapter Serra ships. */
export interface AcpAgent {
  id: string;
  name: string;
  /** The command to run, or for a bundled adapter, the CLI it drives (what the owner must have installed). */
  command: string;
  args: string[];
  /** Extra environment for the agent. Never a secret in Serra's code: the owner's own file or shell holds those. */
  env?: Record<string, string>;
  /**
   * The folder an agent bound to one app works in (eve's app root): Serra starts the agent there and opens every
   * session there, never a worktree, and lets no request through on its own, since there's no throwaway worktree.
   */
  cwd?: string;
  bundled?: BundledAdapter;
  /**
   * An agent at a URL (eve on Vercel, src/agent/eve-cloud.ts): no worktree, a neutral session folder, and it starts only
   * once the owner accepted what leaves the Mac for `host`. Its secret is where `bypass` says, never in `env` or `args`.
   */
  remote?: { host: string; consented: boolean; bypass: EveSecret | null; secretSavedAt: string | null };
}

export const AGENT_BACKEND_FILE = 'agent-backend.json';

/** Where a profile's agent backend choice and custom ACP agents live. */
export const agentBackendPath = (profileDir: string): string => join(profileDir, AGENT_BACKEND_FILE);

/** The ACP agents Serra knows, in the order it offers them. Each one's own login stays with it. */
export const KNOWN_ACP_AGENTS: readonly AcpAgent[] = [
  // Claude Code through the ACP project's adapter (on the Claude Agent SDK), running the owner's own `claude` and its login.
  { id: 'claude', name: 'Claude Code', command: 'claude', args: [], bundled: { package: '@agentclientprotocol/claude-agent-acp', manifest: () => import.meta.resolve('@agentclientprotocol/claude-agent-acp/package.json'), cli: 'claude', cliEnv: 'CLAUDE_CODE_EXECUTABLE' } },
  // Codex through the ACP project's adapter, running the owner's own `codex app-server` and its login.
  { id: 'codex', name: 'Codex', command: 'codex', args: [], bundled: { package: '@agentclientprotocol/codex-acp', manifest: () => import.meta.resolve('@agentclientprotocol/codex-acp/package.json'), cli: 'codex', cliEnv: 'CODEX_PATH' } },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'] },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'] },
];

export interface OrcaConfig {
  /** Inner Orca agent ID (e.g. 'cursor', 'claude', 'codex'); null/absent uses Orca's default agent. */
  agent?: string | null;
  /** Optional provider model ID passed as `--model`. */
  model?: string | null;
  /** Optional reasoning effort passed as `--effort` (only meaningful with `model`). */
  effort?: string | null;
  /** Optional custom path to the `orca` executable; auto-discovered when absent. */
  bin?: string | null;
  /** Optional saved Orca remote environment selector (`--environment`). */
  environment?: string | null;
}

/** Where the Capy API key is: the Keychain, a 1Password reference, or `CAPY_API_KEY` in the profile's `.env`. */
export type CapyKeySource = SecretSource;

/** Capy (`capy` in `agent-backend.json`, src/agent/capy.ts). Never the key itself, only where it is. */
export interface CapyConfig {
  /** The Capy project jobs run in; absent, the one project that holds the job's GitHub repository. */
  project?: string;
  /** Capy's model id; absent, Capy's default. */
  model?: string;
  /** A Capy Dock (a machine the owner runs `capy dock` on) to run threads on; absent, Capy's cloud. */
  dock?: string;
  /** Where the API key is kept. */
  key?: CapyKeySource;
  /** When the key was last saved: a new key applies to the next request. */
  keySavedAt?: string;
}

/** The backends `agent-backend.json` can name. An older build reads any other as `t3`. */
export type AgentBackendId = 't3' | 'acp' | 'orca' | 'capy';

export interface AgentBackendSettings {
  backend: AgentBackendId;
  /** The ACP agent's id, when `backend` is `acp`. */
  agent: string | null;
  /** Agents the owner added in the file, or built-in ones they changed (same id). */
  custom: AcpAgent[];
  /** The model the owner picked per agent id; the agent's own default when absent. */
  models: Record<string, string>;
  /** The profile's agent on Vercel, when it has one (src/agent/eve-cloud.ts). Absent otherwise. */
  eve?: EveCloud;
  /** Optional Orca configuration (`orca` in `agent-backend.json`). Absent when empty or unconfigured. */
  orca?: OrcaConfig;
  /** Capy's settings (`capy` in `agent-backend.json`). Absent when empty. */
  capy?: CapyConfig;
}

const DEFAULTS: AgentBackendSettings = { backend: 't3', agent: null, custom: [], models: {} };

const AGENT_ID = /^[\w-]{1,40}$/;
const ORCA_EFFORT = /^[\w-]{1,20}$/;

/** A model name as an agent takes it: letters, digits and `-._:/[]`, never a flag. */
const isModel = (value: unknown): value is string => typeof value === 'string' && /^[\w.:/[\]-]{1,80}$/.test(value) && !value.startsWith('-');
const isOrcaAgent = (value: string): boolean => AGENT_ID.test(value) && !value.startsWith('-');
const isOrcaEffort = (value: string): boolean => ORCA_EFFORT.test(value) && !value.startsWith('-');
const isOrcaEnvironment = (value: string): boolean => value.length > 0 && value.length <= 80 && !/[\r\n\0]/.test(value) && !value.startsWith('-');
/** A Capy project, model or Dock id. */
const isCapyField = (value: string): boolean => isCapyId(value);

const slugifyId = (name: string): string =>
  name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

const commandProblem = (command: string): string | null => {
  if (!command) return 'Enter a command.';
  if (/[\r\n\0]/.test(command)) return 'The command must be one line.';
  if (command.startsWith('-')) return 'The command can’t start with a hyphen.';
  if (!isAbsolute(command) && command.includes('/')) return 'Use a command name on your PATH or an absolute path.';
  return null;
};

const agentFrom = (value: unknown): AcpAgent | null => {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.command !== 'string') return null;
  const command = value.command.trim();
  if (!AGENT_ID.test(value.id) || commandProblem(command) !== null) return null;
  const args = Array.isArray(value.args) ? value.args.filter((arg): arg is string => typeof arg === 'string' && !/[\r\n\0]/.test(arg)) : [];
  const env = isRecord(value.env) ? Object.fromEntries(Object.entries(value.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : undefined;
  const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : undefined;
  if (value.cwd !== undefined && (!cwd || !isAbsolute(cwd) || /[\r\n\0]/.test(cwd))) return null;
  return { id: value.id, name: typeof value.name === 'string' && value.name.trim() ? value.name.trim().slice(0, 40) : value.id, command, args, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) };
};

const parseOrcaConfig = (value: unknown): OrcaConfig | undefined => {
  if (!isRecord(value)) return undefined;
  const agent = typeof value.agent === 'string' && isOrcaAgent(value.agent.trim()) ? value.agent.trim() : null;
  const model = typeof value.model === 'string' && isModel(value.model.trim()) ? value.model.trim() : null;
  const effort = typeof value.effort === 'string' && isOrcaEffort(value.effort.trim()) ? value.effort.trim() : null;
  const bin = typeof value.bin === 'string' && value.bin.trim() && commandProblem(value.bin.trim()) === null ? value.bin.trim() : null;
  const environment = typeof value.environment === 'string' && isOrcaEnvironment(value.environment.trim()) ? value.environment.trim() : null;
  const orca: OrcaConfig = {
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(bin ? { bin } : {}),
    ...(environment ? { environment } : {}),
  };
  return Object.keys(orca).length > 0 ? orca : undefined;
};

const parseCapyKey = (value: unknown): CapyKeySource | null => {
  try { return validateSecretSource(value); } catch { return null; }
};

const parseCapyConfig = (value: unknown): CapyConfig | undefined => {
  if (!isRecord(value)) return undefined;
  const field = (raw: unknown): string | null => (typeof raw === 'string' && isCapyField(raw.trim()) ? raw.trim() : null);
  const project = field(value.project);
  const model = typeof value.model === 'string' && isModel(value.model.trim()) ? value.model.trim() : null;
  const dock = field(value.dock);
  const key = value.key === undefined ? null : parseCapyKey(value.key);
  const keySavedAt = typeof value.keySavedAt === 'string' ? value.keySavedAt : null;
  const capy: CapyConfig = {
    ...(project ? { project } : {}),
    ...(model ? { model } : {}),
    ...(dock ? { dock } : {}),
    ...(key ? { key } : {}),
    ...(keySavedAt ? { keySavedAt } : {}),
  };
  return Object.keys(capy).length > 0 ? capy : undefined;
};

export const readAgentBackend = (profileDir: string): AgentBackendSettings => {
  let text: string;
  try { text = readFileSync(agentBackendPath(profileDir), 'utf8'); } catch { return DEFAULTS; }
  const value = parseJson(text);
  if (!isRecord(value)) return DEFAULTS;
  // The cloud agent's id is Serra's: an entry in `agents` can't take it.
  const custom = Array.isArray(value.agents) ? value.agents.map(agentFrom).filter((agent): agent is AcpAgent => agent !== null && agent.id !== EVE_AGENT_ID) : [];
  const agent = typeof value.agent === 'string' ? value.agent : null;
  const models = isRecord(value.models) ? Object.fromEntries(Object.entries(value.models).filter((entry): entry is [string, string] => isModel(entry[1]))) : {};
  const eve = parseEveCloud(value.eve);
  const orca = parseOrcaConfig(value.orca);
  const capy = parseCapyConfig(value.capy);
  const backend = value.backend === 'orca' ? 'orca' : value.backend === 'capy' ? 'capy' : value.backend === 'acp' && agent ? 'acp' : 't3';
  return { backend, agent, custom, models, ...(eve ? { eve } : {}), ...(orca ? { orca } : {}), ...(capy ? { capy } : {}) };
};

const isNotFound = (error: unknown): boolean => isRecord(error) && error.code === 'ENOENT';

const orcaConfigProblem = (value: Record<string, unknown>): string | null => {
  if (value.agent !== undefined && value.agent !== null && (typeof value.agent !== 'string' || (value.agent.trim() !== '' && !isOrcaAgent(value.agent.trim())))) {
    return `The "orca.agent" field in ${AGENT_BACKEND_FILE} must be a valid agent ID.`;
  }
  if (value.model !== undefined && value.model !== null && (typeof value.model !== 'string' || (value.model.trim() !== '' && !isModel(value.model.trim())))) {
    return `The "orca.model" field in ${AGENT_BACKEND_FILE} is not a valid model name.`;
  }
  if (value.effort !== undefined && value.effort !== null && (typeof value.effort !== 'string' || (value.effort.trim() !== '' && !isOrcaEffort(value.effort.trim())))) {
    return `The "orca.effort" field in ${AGENT_BACKEND_FILE} is not a valid reasoning effort.`;
  }
  if (value.bin !== undefined && value.bin !== null && (typeof value.bin !== 'string' || (value.bin.trim() !== '' && commandProblem(value.bin.trim()) !== null))) {
    return `The "orca.bin" field in ${AGENT_BACKEND_FILE} is not a valid command.`;
  }
  if (value.environment !== undefined && value.environment !== null && (typeof value.environment !== 'string' || (value.environment.trim() !== '' && !isOrcaEnvironment(value.environment.trim())))) {
    return `The "orca.environment" field in ${AGENT_BACKEND_FILE} must be a single-line selector up to 80 characters.`;
  }
  return null;
};

const capyConfigProblem = (value: Record<string, unknown>): string | null => {
  for (const name of ['project', 'dock'] as const) {
    const raw = value[name];
    if (raw !== undefined && raw !== null && (typeof raw !== 'string' || (raw.trim() !== '' && !isCapyField(raw.trim())))) {
      return `The "capy.${name}" field in ${AGENT_BACKEND_FILE} is not a valid Capy id.`;
    }
  }
  if (value.model !== undefined && value.model !== null && (typeof value.model !== 'string' || (value.model.trim() !== '' && !isModel(value.model.trim())))) {
    return `The "capy.model" field in ${AGENT_BACKEND_FILE} is not a valid model name.`;
  }
  if (value.key !== undefined && value.key !== null && parseCapyKey(value.key) === null) {
    return `The "capy.key" field in ${AGENT_BACKEND_FILE} must say where the key is: keychain, 1password or env.`;
  }
  return null;
};

/** Reports a syntax or shape problem in an existing `agent-backend.json`, or null when missing or valid. */
export const agentBackendConfigError = (profileDir: string): string | null => {
  let text: string;
  try { text = readFileSync(agentBackendPath(profileDir), 'utf8'); } catch (error) {
    if (isNotFound(error)) return null;
    return `Could not read ${AGENT_BACKEND_FILE}.`;
  }
  const value = parseJson(text);
  if (!isRecord(value)) return `${AGENT_BACKEND_FILE} is not valid JSON. Fix the file to load custom agents.`;
  if (value.agents !== undefined) {
    if (!Array.isArray(value.agents)) return `The "agents" field in ${AGENT_BACKEND_FILE} must be a list.`;
    if (value.agents.some((entry) => agentFrom(entry) === null)) return `One or more entries in ${AGENT_BACKEND_FILE} are missing a valid id or command, or have a \`cwd\` that isn't an absolute path.`;
  }
  if (value.orca !== undefined) {
    if (!isRecord(value.orca)) return `The "orca" field in ${AGENT_BACKEND_FILE} must be an object.`;
    const problem = orcaConfigProblem(value.orca);
    if (problem) return problem;
  }
  if (value.capy !== undefined) {
    if (!isRecord(value.capy)) return `The "capy" field in ${AGENT_BACKEND_FILE} must be an object.`;
    const problem = capyConfigProblem(value.capy);
    if (problem) return problem;
  }
  return null;
};

/** Reads the raw config object before writing, refusing to overwrite a file that has invalid JSON. */
const readRawConfig = (profileDir: string): Record<string, unknown> => {
  let text: string;
  try { text = readFileSync(agentBackendPath(profileDir), 'utf8'); } catch (error) {
    if (isNotFound(error)) return {};
    throw new Error(`Could not read ${AGENT_BACKEND_FILE}.`);
  }
  const parsed = parseJson(text);
  if (!isRecord(parsed)) throw new Error(`${AGENT_BACKEND_FILE} is not valid JSON. Fix the file before saving.`);
  return parsed;
};

const normalizeOrcaField = (
  raw: unknown,
  fallback: string | null | undefined,
  check: (trimmed: string) => boolean,
  error: string,
): string | undefined => {
  if (raw === undefined) return fallback ?? undefined;
  if (raw === null) return undefined;
  if (typeof raw !== 'string') throw new Error(error);
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!check(trimmed)) throw new Error(error);
  return trimmed;
};

export const normalizeOrcaChoice = (current: OrcaConfig | undefined, input: unknown): OrcaConfig | undefined => {
  if (!isRecord(input)) throw new Error('Invalid Orca configuration.');
  const agent = normalizeOrcaField(input.agent, current?.agent, isOrcaAgent, 'Pick a valid Orca agent ID.');
  const model = normalizeOrcaField(input.model, current?.model, isModel, 'That isn’t a model name.');
  const effort = normalizeOrcaField(input.effort, current?.effort, isOrcaEffort, 'Pick a valid reasoning effort.');
  const bin = normalizeOrcaField(input.bin, current?.bin, (trimmed) => commandProblem(trimmed) === null, 'Invalid Orca command.');
  const environment = normalizeOrcaField(input.environment, current?.environment, isOrcaEnvironment, 'Invalid Orca environment.');
  const orca: OrcaConfig = {
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(bin ? { bin } : {}),
    ...(environment ? { environment } : {}),
  };
  return Object.keys(orca).length > 0 ? orca : undefined;
};

/** What the owner can set on Capy from the app or the CLI: never the key, which `saveCapyKey` keeps. */
export interface CapyChoice { project?: string | null; model?: string | null; dock?: string | null }

/** Capy's settings with the owner's changes: `undefined` keeps a field, `null` or blank clears it. */
export const normalizeCapyChoice = (current: CapyConfig | undefined, input: unknown): CapyConfig | undefined => {
  if (!isRecord(input)) throw new Error('Invalid Capy settings.');
  const project = normalizeOrcaField(input.project, current?.project, isCapyField, 'That isn’t a Capy project id.');
  const model = normalizeOrcaField(input.model, current?.model, isModel, 'That isn’t a model name.');
  const dock = normalizeOrcaField(input.dock, current?.dock, isCapyField, 'That isn’t a Capy Dock id.');
  const capy: CapyConfig = {
    ...(project ? { project } : {}),
    ...(model ? { model } : {}),
    ...(dock ? { dock } : {}),
    ...(current?.key ? { key: current.key } : {}),
    ...(current?.keySavedAt ? { keySavedAt: current.keySavedAt } : {}),
  };
  return Object.keys(capy).length > 0 ? capy : undefined;
};

/** Saves where the Capy key is (or, with null, forgets it), keeping Capy's other settings. */
export const writeCapyKey = (profileDir: string, key: CapyKeySource | null, savedAt: string | null): void => {
  const raw = readRawConfig(profileDir);
  const current = readAgentBackend(profileDir).capy;
  const { key: _key, keySavedAt: _at, ...rest } = current ?? {};
  const capy: CapyConfig = { ...rest, ...(key ? { key } : {}), ...(key && savedAt ? { keySavedAt: savedAt } : {}) };
  const next: Record<string, unknown> = { ...raw };
  if (Object.keys(capy).length > 0) next.capy = capy; else delete next.capy;
  writeFileAtomic(agentBackendPath(profileDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
};

/** Saves the owner's choice, keeping the agents they added. */
export const writeAgentBackend = (
  profileDir: string,
  choice: { backend: AgentBackendId; agent?: string | null; model?: string | null; orca?: OrcaConfig; capy?: CapyChoice },
): AgentBackendSettings => {
  const current = readAgentBackend(profileDir);
  if (choice.backend === 'acp' && !choice.agent) throw new Error('Pick an ACP agent.');
  const model = choice.model?.trim();
  if (model && !isModel(model)) throw new Error('That isn’t a model name.');
  const raw = readRawConfig(profileDir);
  // A model is the chosen agent's; an empty one goes back to the agent's default.
  const models = { ...current.models };
  if (choice.backend === 'acp' && choice.agent && choice.model !== undefined) {
    if (model) models[choice.agent] = model; else delete models[choice.agent];
  }
  const next: Record<string, unknown> = { ...raw, backend: choice.backend, agent: choice.backend === 'acp' ? choice.agent : current.agent, models };
  if (choice.backend === 'orca' && choice.orca !== undefined) {
    const orca = normalizeOrcaChoice(current.orca, choice.orca);
    if (orca) next.orca = orca; else delete next.orca;
  }
  if (choice.backend === 'capy' && choice.capy !== undefined) {
    const capy = normalizeCapyChoice(current.capy, choice.capy);
    if (capy) next.capy = capy; else delete next.capy;
  }
  writeFileAtomic(agentBackendPath(profileDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return readAgentBackend(profileDir);
};

export interface CustomAcpAgentInput {
  id?: string;
  name: string;
  command: string;
  args?: string[];
}

/** Adds one custom ACP agent to `agent-backend.json`, keeping the existing choice, models and other agents (with their env). */
export const addCustomAcpAgent = (profileDir: string, input: CustomAcpAgentInput): AgentBackendSettings => {
  const name = input.name.trim();
  if (!name) throw new Error('Enter a name for the agent.');
  if (/[\r\n\0]/.test(name)) throw new Error('The agent name must be one line.');
  if (name.length > 40) throw new Error('Use at most 40 characters for the agent name.');
  const id = input.id?.trim() || slugifyId(name);
  if (!AGENT_ID.test(id)) throw new Error('Enter a name with letters or numbers.');
  if (KNOWN_ACP_AGENTS.some((known) => known.id === id) || id === EVE_AGENT_ID) throw new Error(`"${id}" is already a built-in ACP agent.`);
  const command = input.command.trim();
  const problem = commandProblem(command);
  if (problem) throw new Error(problem);
  const args = (input.args ?? []).filter((arg) => arg.length > 0);
  if (args.some((arg) => /[\r\n\0]/.test(arg))) throw new Error('Arguments must be single-line.');
  const raw = readRawConfig(profileDir);
  const existing = Array.isArray(raw.agents) ? raw.agents : [];
  if (existing.some((entry) => isRecord(entry) && entry.id === id)) throw new Error(`An ACP agent named "${id}" is already added.`);
  const next = {
    backend: 't3', agent: null, models: {},
    ...raw,
    agents: [...existing, { id, name, command, args }],
  };
  writeFileAtomic(agentBackendPath(profileDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return readAgentBackend(profileDir);
};

/**
 * Whether agent `id` has a run going or waiting on a question, by the run records in `agent-runs/` (src/agent/acp.ts
 * writes them; the daemon reads them to carry a run on after a restart).
 */
const hasLiveRun = (profileDir: string, id: string): boolean => {
  const dir = join(profileDir, 'agent-runs');
  let names: string[];
  try { names = readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return false; }
  return names.some((name) => {
    let value: unknown;
    try { value = parseJson(readFileSync(join(dir, name), 'utf8')); } catch { return false; }
    return isRecord(value) && value.agent === id
      && (typeof value.active === 'string' || (Array.isArray(value.waiting) && value.waiting.length > 0));
  });
};

/**
 * Removes a custom ACP agent from `agent-backend.json`. Falls back to T3 if it was the selected backend. Refused
 * while the agent has a run going: its turn and its restart resume need the agent's command.
 */
export const removeCustomAcpAgent = (profileDir: string, id: string): AgentBackendSettings => {
  if (!AGENT_ID.test(id)) throw new Error('Agent ID is missing.');
  if (id === EVE_AGENT_ID) throw new Error('Remove eve in Settings › Worker instead.');
  if (hasLiveRun(profileDir, id)) {
    const name = readAgentBackend(profileDir).custom.find((agent) => agent.id === id)?.name ?? id;
    throw new Error(`${name} has a run going. Remove it once the run ends.`);
  }
  const raw = readRawConfig(profileDir);
  const existing = Array.isArray(raw.agents) ? raw.agents : [];
  const agents = existing.filter((entry) => !(isRecord(entry) && entry.id === id));
  const isBuiltIn = KNOWN_ACP_AGENTS.some((known) => known.id === id);
  const models = isRecord(raw.models) ? { ...raw.models } : {};
  if (!isBuiltIn) delete models[id];
  const wasActive = raw.backend === 'acp' && raw.agent === id && !isBuiltIn;
  const next = {
    ...raw,
    ...(wasActive ? { backend: 't3', agent: null } : {}),
    models,
    agents,
  };
  writeFileAtomic(agentBackendPath(profileDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return readAgentBackend(profileDir);
};

/** Ensures `agent-backend.json` exists in the profile with a valid starter structure, and returns its path. */
export const ensureAgentBackendFile = (profileDir: string): string => {
  const file = agentBackendPath(profileDir);
  if (!existsSync(file)) {
    writeFileAtomic(file, `${JSON.stringify({ backend: 't3', agent: null, models: {}, agents: [] }, null, 2)}\n`, { mode: 0o600 });
  }
  return file;
};

/** Every agent Serra can offer: the built-in ones, with the owner's own changes and additions. */
export const acpAgents = (settings: AgentBackendSettings): AcpAgent[] => {
  const custom = new Map(settings.custom.map((agent) => [agent.id, agent]));
  return [
    ...KNOWN_ACP_AGENTS.map((agent) => custom.get(agent.id) ?? agent),
    ...settings.custom.filter((agent) => !KNOWN_ACP_AGENTS.some((known) => known.id === agent.id)),
    ...(settings.eve ? [eveCloudAgent(settings.eve)] : []),
  ];
};

/**
 * Saves the profile's cloud agent, or removes it (null). Saving makes it the agent new work runs on; removing one
 * that was in use goes back to T3. Refused while it has a run going. Keeps every other agent and choice.
 */
export const writeEveCloud = (profileDir: string, eve: EveCloud | null): AgentBackendSettings => {
  if (eve === null && hasLiveRun(profileDir, EVE_AGENT_ID)) throw new Error('eve has a run going. Disconnect it once the run ends.');
  const rest = { ...readRawConfig(profileDir) };
  const inUse = rest.backend === 'acp' && rest.agent === EVE_AGENT_ID;
  delete rest.eve;
  const next = eve
    ? { models: {}, agents: [], ...rest, eve, backend: 'acp', agent: EVE_AGENT_ID }
    : { ...rest, ...(inUse ? { backend: 't3', agent: null } : {}) };
  writeFileAtomic(agentBackendPath(profileDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return readAgentBackend(profileDir);
};

/** Records the last Check of the cloud agent, when it is still the one at `host`. */
export const recordEveCheck = (profileDir: string, host: string, check: EveCheck): void => {
  const raw = readRawConfig(profileDir);
  const eve = parseEveCloud(raw.eve);
  if (!eve || eve.host !== host) return;
  writeFileAtomic(agentBackendPath(profileDir), `${JSON.stringify({ ...raw, eve: { ...eve, check } }, null, 2)}\n`, { mode: 0o600 });
};

/** The command's full path on `path`, or null. An absolute command is checked as is. */
const findCommand = (command: string, path: string): string | null => {
  const executable = (file: string): boolean => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };
  if (isAbsolute(command)) return executable(command) ? command : null;
  if (command.includes('/')) return null;
  for (const folder of path.split(delimiter)) if (folder && executable(join(folder, command))) return join(folder, command);
  return null;
};

const isFolder = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** A bundled adapter's entry script in Serra's own node_modules, or null when it isn't there. */
const adapterEntry = (adapter: BundledAdapter): string | null => {
  try {
    const manifest = fileURLToPath(adapter.manifest());
    const value = parseJson(readFileSync(manifest, 'utf8'));
    const bin = isRecord(value) && isRecord(value.bin) ? Object.values(value.bin).find((entry) => typeof entry === 'string') : undefined;
    return typeof bin === 'string' ? join(dirname(manifest), bin) : null;
  } catch { return null; }
};

/** How to start an agent: its command, or a bundled adapter run by this Node (or Electron as Node) on the owner's CLI. */
export interface AcpLaunch { command: string; args: string[]; env: Record<string, string> }

/** The agent's launch on `path`, or a plain sentence saying what's missing. */
export const launchFor = (agent: AcpAgent, path: string): AcpLaunch | { missing: string } => {
  if (agent.remote && !agent.remote.consented) return { missing: eveSentence('consent', agent.remote.host) };
  if (agent.cwd && !isFolder(agent.cwd)) return { missing: `Serra can't find ${agent.name}'s folder ${agent.cwd}.` };
  const cli = findCommand(agent.command, path);
  if (!agent.bundled) return cli ? { command: cli, args: agent.args, env: {} } : { missing: `Serra can't find \`${agent.command}\`. Install ${agent.name}, or pick another agent.` };
  if (!cli) return { missing: `Serra can't find the \`${agent.bundled.cli}\` command. Install ${agent.name} and sign in, then try again.` };
  const entry = adapterEntry(agent.bundled);
  if (!entry) return { missing: `Serra's ${agent.name} adapter is missing. Reinstall Serra.` };
  // ELECTRON_RUN_AS_NODE: in the app, `process.execPath` is Electron, which then runs the script as plain Node.
  return { command: process.execPath, args: [entry, ...agent.args], env: { ELECTRON_RUN_AS_NODE: '1', [agent.bundled.cliEnv]: cli } };
};

/** The known ACP agents installed on this Mac, for setup's agent choice before a profile exists (no custom or cloud ones). */
export const installedKnownAgents = (path: string): { id: string; name: string }[] =>
  KNOWN_ACP_AGENTS.filter((agent) => !('missing' in launchFor(agent, path))).map(({ id, name }) => ({ id, name }));

/** Where `t3` is: T3 Code's own place in the home folder, else the search path. Null when it isn't on this Mac. */
export const findT3 = (path: string, home: string): string | null => {
  const own = join(home, '.t3/bin/t3');
  try { accessSync(own, constants.X_OK); return own; } catch { return findCommand('t3', path); }
};

/** One agent as the Settings picker shows it: whether it can start here, and whether the owner added it. Never its env. */
export interface AcpAgentChoice {
  id: string; name: string; command: string; installed: boolean; custom: boolean;
  /** The host of an agent at a URL (eve on Vercel); absent for an agent on this Mac. */
  host?: string;
}

export const agentChoices = (settings: AgentBackendSettings, path: string): AcpAgentChoice[] => {
  const customIds = new Set(settings.custom.map((agent) => agent.id));
  return acpAgents(settings).map((agent) => ({
    id: agent.id, name: agent.name, command: [agent.command, ...agent.args].join(' '),
    installed: !('missing' in launchFor(agent, path)), custom: customIds.has(agent.id),
    ...(agent.remote ? { host: agent.remote.host } : {}),
  }));
};

/** Settings › Worker's agent backend card: the choice, every agent with whether it's installed, and the config file path. */
export interface AgentBackendView {
  backend: AgentBackendId;
  agent: string | null;
  agents: AcpAgentChoice[];
  models: Record<string, string>;
  configPath: string;
  configError: string | null;
  /** The profile's agent on Vercel, as Settings › Worker shows it: never a secret, only where it is kept. */
  eve: EveView | null;
  orca: OrcaView;
  capy: CapyView;
}

/** Capy for Settings and the CLI: what's picked, and where the key is kept (never the key). */
export interface CapyView {
  project: string | null;
  model: string | null;
  dock: string | null;
  key: CapyKeySource['kind'] | null;
}

export const capyView = (capy: CapyConfig | undefined): CapyView => ({
  project: capy?.project ?? null,
  model: capy?.model ?? null,
  dock: capy?.dock ?? null,
  key: capy?.key?.kind ?? null,
});

export interface OrcaView {
  /** Whether Orca is supported on this host's operating system (macOS today). */
  supported: boolean;
  installed: boolean;
  bin: string | null;
  agent: string | null;
  model: string | null;
  effort: string | null;
  environment: string | null;
}

export interface OrcaViewOptions {
  env?: NodeJS.ProcessEnv;
  defaultBin?: string;
  platform?: NodeJS.Platform;
  exec?: OrcaRunner;
}

export interface EveView {
  url: string;
  host: string;
  team: string | null;
  /** Where the bypass secret is kept, or null for none. */
  secret: 'keychain' | '1password' | null;
  /** The last Check, and its fixed sentence. */
  check: (EveCheck & { sentence: string }) | null;
}

/** The cloud agent for Settings: where things are, and the last Check as its sentence. */
export const eveView = (eve: EveCloud | undefined): EveView | null => eve ? ({
  url: eve.url, host: eve.host, team: eve.team, secret: eve.bypass?.kind ?? null,
  check: eve.check ? { ...eve.check, sentence: eveSentence(eve.check.result, eve.host, eve.check.version) } : null,
}) : null;

const isExecutableFile = (file: string): boolean => {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Resolves a saved `orca.bin` path or bare command name against absolute entries in `path` without spawning it. */
export const resolveOrcaBinPath = (command: string, path: string): string | null => {
  if (isAbsolute(command)) return isExecutableFile(command) ? command : null;
  if (command.includes('/')) return null;
  for (const folder of path.split(delimiter)) {
    // A relative entry would resolve against Serra's folder here and against the project's when spawned.
    if (folder && isAbsolute(folder) && isExecutableFile(join(folder, command))) return join(folder, command);
  }
  return null;
};

/** Orca's state and saved choices for Settings and the CLI: whether macOS + verified `orca` is found, and what is configured. */
export const orcaView = async (
  settings: AgentBackendSettings,
  path: string,
  options?: OrcaViewOptions,
): Promise<OrcaView> => {
  const platform = options?.platform ?? process.platform;
  const supported = platform === 'darwin';
  const configured = settings.orca?.bin?.trim();
  let bin: string | null = null;
  if (supported) {
    if (configured) {
      const candidate = resolveOrcaBinPath(configured, path);
      if (candidate && await isOrcaBinary(candidate, options?.exec ? { exec: options.exec } : undefined)) {
        bin = candidate;
      }
    } else {
      bin = await findOrca(path, {
        ...(options?.env !== undefined ? { env: options.env } : {}),
        ...(options?.defaultBin !== undefined ? { defaultBin: options.defaultBin } : {}),
        platform,
        ...(options?.exec ? { exec: options.exec } : {}),
      });
    }
  }
  return {
    supported,
    installed: bin !== null,
    bin,
    agent: settings.orca?.agent ?? null,
    model: settings.orca?.model ?? null,
    effort: settings.orca?.effort ?? null,
    environment: settings.orca?.environment ?? null,
  };
};
