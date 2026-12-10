// Pure rules for Settings › Worker › Agent backend: parsing an ACP command line, deriving a stable agent ID, and
// validating the "Add ACP agent" dialog before saving. Free of React, Electron and Node so `node --test` tests it directly.
import type { AcpAgentChoice } from '../../../../src/agent/acp-agents.ts';
import type { CapyStatus, OrcaModel, OrcaRuntimeStatus } from '../../../../src/api.ts';

export interface ParsedCommand {
  command: string;
  args: string[];
}

/**
 * Splits a single-line command into its executable and arguments, supporting single and double quotes (e.g. for an
 * absolute path with spaces). Returns an error sentence when empty, multiline or malformed.
 */
export const parseCommandLine = (raw: string): ParsedCommand | { error: string } => {
  if (/[\r\n\0]/.test(raw)) return { error: 'The command must be one line.' };
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === '"' || next === '\\') { current += next; i += 1; continue; }
      }
      current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(current); current = ''; inToken = false; }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
    if (ch === '\\' && i + 1 < raw.length) { current += raw[i + 1]!; inToken = true; i += 1; continue; }
    current += ch;
    inToken = true;
  }
  if (quote) return { error: 'Close the quote in the command.' };
  if (inToken) tokens.push(current);
  const [command, ...args] = tokens;
  if (!command) return { error: 'Enter a command.' };
  if (command.startsWith('-')) return { error: 'The command can’t start with a hyphen.' };
  if (!command.startsWith('/') && command.includes('/')) return { error: 'Use a command name on your PATH or an absolute path.' };
  return { command, args };
};

/** Derives a stable lowercase ID from a display name, matching `agent-backend.json`'s ID rule. */
export const slugifyAgentId = (name: string): string =>
  name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

export interface CustomAgentDraft {
  name: string;
  commandLine: string;
}

export interface CustomAgentFormResult {
  value: { id: string; name: string; command: string; args: string[] } | null;
  errors: { name?: string; command?: string };
}

/** Validates the Add ACP agent form against the currently configured agents. */
export const validateCustomAgentForm = (
  draft: CustomAgentDraft,
  existing: readonly Pick<AcpAgentChoice, 'id' | 'name' | 'custom'>[],
): CustomAgentFormResult => {
  const errors: { name?: string; command?: string } = {};
  const name = draft.name.trim();
  const id = slugifyAgentId(name);
  if (!name) errors.name = 'Enter a name.';
  else if (/[\r\n\0]/.test(name)) errors.name = 'The name must be one line.';
  else if (name.length > 40) errors.name = 'Use at most 40 characters.';
  else if (!id) errors.name = 'Use letters or numbers in the name.';
  else {
    const clash = existing.find((entry) => entry.id === id);
    if (clash) {
      errors.name = clash.custom
        ? `An agent named "${clash.name}" is already added.`
        : `"${clash.name}" is already a built-in ACP agent.`;
    }
  }
  const parsed = parseCommandLine(draft.commandLine);
  if ('error' in parsed) errors.command = parsed.error;
  if (errors.name || errors.command || 'error' in parsed) return { value: null, errors };
  return { value: { id, name, command: parsed.command, args: parsed.args }, errors };
};

/** Only the agents the owner added themselves (from the UI or `agent-backend.json`). */
export const customAgents = (agents: readonly AcpAgentChoice[]): AcpAgentChoice[] =>
  agents.filter((agent) => agent.custom);

// ---------------------------------------------------------------------------------------------------------------
// The Agent picker on Settings › Worker
// ---------------------------------------------------------------------------------------------------------------

/** Which mark an agent or a T3 provider shows: a brand where Serra has one, else a generic glyph. */
export type AgentMark = 't3' | 'orca' | 'capy' | 'claude' | 'codex' | 'opencode' | 'gemini' | 'cursor' | 'antigravity' | 'eve' | 'custom';

const MARKS: Record<string, AgentMark> = {
  orca: 'orca', capy: 'capy', claude: 'claude', claudeagent: 'claude', codex: 'codex', opencode: 'opencode', gemini: 'gemini', cursor: 'cursor',
  antigravity: 'antigravity',
};

/** The mark for an ACP agent id, Orca inner agent, or a T3 driver kind (`claudeAgent`, `codex`, …). Unknown ones are `custom`. */
export const agentMark = (id: string): AgentMark => MARKS[id.toLowerCase()] ?? 'custom';

/** One choice in the Agent picker: T3, Orca, Capy, or an ACP agent. `value` is `t3`, `orca`, `capy`, or `acp:<id>`. */
export interface AgentOption {
  value: string;
  name: string;
  /** The muted line under the name: what it is, or why it can't be picked. */
  detail: string;
  mark: AgentMark;
  disabled: boolean;
  /** A custom agent the owner added, which can be removed. */
  custom: boolean;
}

/**
 * T3 first (the default), then Orca on macOS, then Capy, then the built-in ACP agents and eve on Vercel (named by its
 * host), then the owner's own. Capy can always be picked: its key goes in the section it opens.
 */
export const agentOptions = (
  agents: readonly AcpAgentChoice[],
  orca?: { installed: boolean; supported?: boolean },
  capy?: { key: string | null },
): AgentOption[] => [
  { value: 't3', name: 'T3 Code', detail: 'Default · any provider', mark: 't3', disabled: false, custom: false },
  ...(orca?.supported === false ? [] : [{
    value: 'orca',
    name: 'Orca',
    detail: orca?.installed ? 'Workspaces · any provider' : 'Not installed',
    mark: 'orca' as const,
    disabled: !(orca?.installed ?? false),
    custom: false,
  }]),
  ...(capy ? [{
    value: 'capy',
    name: 'Capy',
    detail: capy.key ? 'Cloud threads · API' : 'Needs an API key',
    mark: 'capy' as const,
    disabled: false,
    custom: false,
  }] : []),
  ...[...agents.filter((agent) => !agent.custom), ...agents.filter((agent) => agent.custom)].map((agent): AgentOption => ({
    value: `acp:${agent.id}`,
    name: agent.name,
    detail: agent.host ?? (!agent.installed ? (agent.custom ? 'Not on PATH' : 'Not installed') : agent.custom ? 'Custom · ACP' : 'ACP'),
    mark: agent.host ? 'eve' : agent.custom ? 'custom' : agentMark(agent.id),
    disabled: !agent.installed,
    custom: agent.custom,
  })),
];

/** Reasoning effort levels supported by Orca's `--effort` flag (meaningful only when `--model` is set). */
export const ORCA_EFFORT_OPTIONS: readonly { value: string; label: string }[] = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
];

/** Effort options for the Select control, preserving any custom effort saved in `agent-backend.json`. */
export const orcaEffortOptions = (current: string): { value: string; label: string }[] =>
  current && !ORCA_EFFORT_OPTIONS.some((option) => option.value === current)
    ? [...ORCA_EFFORT_OPTIONS, { value: current, label: current }]
    : [...ORCA_EFFORT_OPTIONS];

/**
 * Model options for the Select control: Orca's default, each model Orca lists for the chosen agent, and a saved or
 * typed model it no longer lists, so a catalog refresh never silently clears the owner's choice.
 */
export const orcaModelOptions = (
  models: readonly OrcaModel[],
  current: string,
): { value: string; label: string; detail?: string }[] => {
  const options: { value: string; label: string; detail?: string }[] = [
    { value: '', label: 'Default' },
    ...models.map((model) => ({ value: model.id, label: model.id })),
  ];
  if (current && !models.some((model) => model.id === current)) {
    options.push({ value: current, label: current, detail: 'Saved' });
  }
  return options;
};

/** One-line description for the Model section when Orca is picked. */
export const orcaModelDescription = (status: OrcaRuntimeStatus | null, loading = false): string => {
  if (status?.reachable) {
    const label = status.version ? `Orca v${status.version}` : 'Orca';
    return `${label} · Connected. Empty uses Orca’s defaults.`;
  }
  if (loading) return 'Checking Orca… Empty uses Orca’s defaults.';
  if (status?.error) return `Orca didn’t answer: ${status.error}`;
  return 'Open Orca to pick from installed agents. Empty uses Orca’s defaults.';
};

/** The picker's draft: the chosen option, an ACP agent's model, Orca's inner agent, model and effort, and Capy's project, model and Dock. */
export interface AgentDraft {
  choice: string;
  model: string;
  orcaAgent: string;
  orcaModel: string;
  orcaEffort: string;
  capyProject: string;
  capyModel: string;
  capyDock: string;
}

/** An empty T3 draft before the saved backend view loads. */
export const emptyAgentDraft = (): AgentDraft => ({
  choice: 't3',
  model: '',
  orcaAgent: '',
  orcaModel: '',
  orcaEffort: '',
  capyProject: '',
  capyModel: '',
  capyDock: '',
});

/** What is saved now, as a draft. */
export const savedAgentDraft = (view: {
  backend: 't3' | 'acp' | 'orca' | 'capy';
  agent: string | null;
  models: Record<string, string>;
  orca?: { agent?: string | null; model?: string | null; effort?: string | null };
  capy?: { project?: string | null; model?: string | null; dock?: string | null };
}): AgentDraft => {
  const rest = {
    orcaAgent: view.orca?.agent ?? '',
    orcaModel: view.orca?.model ?? '',
    orcaEffort: view.orca?.effort ?? '',
    capyProject: view.capy?.project ?? '',
    capyModel: view.capy?.model ?? '',
    capyDock: view.capy?.dock ?? '',
  };
  if (view.backend === 'orca') return { choice: 'orca', model: '', ...rest };
  if (view.backend === 'capy') return { choice: 'capy', model: '', ...rest };
  if (view.backend === 'acp' && view.agent) {
    return { choice: `acp:${view.agent}`, model: view.models[view.agent] ?? '', ...rest };
  }
  return { choice: 't3', model: '', ...rest };
};

/** Whether Save has something to send. */
export const agentDraftChanged = (saved: AgentDraft, draft: AgentDraft): boolean => {
  if (saved.choice !== draft.choice) return true;
  if (draft.choice === 't3') return false;
  if (draft.choice === 'capy') {
    return saved.capyProject.trim() !== draft.capyProject.trim()
      || saved.capyModel.trim() !== draft.capyModel.trim()
      || saved.capyDock.trim() !== draft.capyDock.trim();
  }
  if (draft.choice === 'orca') {
    const savedModel = saved.orcaModel.trim();
    const draftModel = draft.orcaModel.trim();
    const savedEffort = savedModel ? saved.orcaEffort.trim() : '';
    const draftEffort = draftModel ? draft.orcaEffort.trim() : '';
    return saved.orcaAgent.trim() !== draft.orcaAgent.trim()
      || savedModel !== draftModel
      || savedEffort !== draftEffort;
  }
  return saved.model.trim() !== draft.model.trim();
};

export type AgentBackendChoice =
  | { backend: 't3' }
  | { backend: 'orca'; orca: { agent: string | null; model: string | null; effort: string | null } }
  | { backend: 'capy'; capy: { project: string | null; model: string | null; dock: string | null } }
  | { backend: 'acp'; agent: string; model: string };

/** The `setAgentBackend` call for a draft. */
export const agentChoice = (draft: AgentDraft): AgentBackendChoice => {
  if (draft.choice === 't3') return { backend: 't3' };
  if (draft.choice === 'capy') {
    return { backend: 'capy', capy: { project: draft.capyProject.trim() || null, model: draft.capyModel.trim() || null, dock: draft.capyDock.trim() || null } };
  }
  if (draft.choice === 'orca') {
    const agent = draft.orcaAgent.trim() || null;
    const model = draft.orcaModel.trim() || null;
    const effort = model && draft.orcaEffort.trim() ? draft.orcaEffort.trim() : null;
    return { backend: 'orca', orca: { agent, model, effort } };
  }
  return { backend: 'acp', agent: draft.choice.slice(4), model: draft.model.trim() };
};

// ---------------------------------------------------------------------------------------------------------------
// Capy
// ---------------------------------------------------------------------------------------------------------------

/** Where the Capy key is, as the key row says it. */
export const capyKeyLine = (key: string | null, status: CapyStatus | null, loading: boolean): string => {
  if (!key) return 'No API key yet. Make one in Capy › Settings › API.';
  const where = key === 'keychain' ? 'Keychain' : key === '1password' ? '1Password' : 'the profile’s .env';
  if (loading) return `Key in ${where} · Checking with Capy…`;
  if (status?.problem) return `Key in ${where} · ${status.problem}`;
  if (status) return `Key in ${where} · Connected, ${status.projects.length} ${status.projects.length === 1 ? 'project' : 'projects'}.`;
  return `Key in ${where}.`;
};

/** The project picker: match by the job's repository (the default), then each project with its repos. A saved id Capy no longer lists stays. */
export const capyProjectOptions = (
  projects: CapyStatus['projects'],
  current: string,
): { value: string; label: string; detail?: string }[] => {
  const options: { value: string; label: string; detail?: string }[] = [
    { value: '', label: 'Match the job’s repository' },
    ...projects.map((project) => ({ value: project.id, label: project.name, ...(project.repos.length ? { detail: project.repos.join(', ') } : {}) })),
  ];
  if (current && !projects.some((project) => project.id === current)) options.push({ value: current, label: current, detail: 'Saved' });
  return options;
};

/** The model picker: Capy's default (named when Capy says which), each model the key can use, and a saved one it no longer lists. */
export const capyModelOptions = (
  models: CapyStatus['models'],
  defaultModel: string | null,
  current: string,
): { value: string; label: string; detail?: string }[] => {
  const options: { value: string; label: string; detail?: string }[] = [
    { value: '', label: defaultModel ? `Capy default (${defaultModel})` : 'Capy default' },
    ...models.map((model) => ({ value: model.id, label: model.name, ...(model.name !== model.id ? { detail: model.id } : {}) })),
  ];
  if (current && !models.some((model) => model.id === current)) options.push({ value: current, label: current, detail: 'Saved' });
  return options;
};
