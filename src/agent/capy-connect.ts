// Connecting a profile to Capy: its API key (kept like Serra's other secrets, never in `agent-backend.json`), the
// client and backend jobs use, and what Settings › Worker and the CLI show (projects, models, whether the key works).
//
// Where the key is kept: the Keychain on macOS (the profile's service, account `capy-api-key`), `CAPY_API_KEY` in the
// profile's `.env` (mode 600) elsewhere, or a 1Password reference the owner gives. `agent-backend.json` holds only
// which, as `capy.key`. The key is read right before each request, so a rotated key applies at once.
import { join, resolve } from 'node:path';
import { readProfileFile } from '../config.ts';
import { CAPY_KEY, CapyError, capySentence, createCapyClient, githubRepoOf, type CapyClient, type CapyModel, type CapyProject } from '../capy.ts';
import { writeFileAtomic } from '../lib/atomic.ts';
import { readEnv } from '../lib/env.ts';
import { keychainStore, readStoredSecret, validateSecretSource, type SecretStore } from '../secrets.ts';
import { run } from '../t3.ts';
import { readAgentBackend, writeCapyKey, type CapyKeySource } from './acp-agents.ts';
import { createCapyBackend, withRunMark, type CapyBackend, type CapyRunMarks } from './capy.ts';
import { readFileSync } from 'node:fs';

/** The Keychain account of a profile's Capy key; the service is the profile's (`dev.serra.<bot-id>`). */
const CAPY_KEY_ACCOUNT = 'capy-api-key';
/** The `.env` variable a profile's Capy key is in, where there's no Keychain. */
const CAPY_KEY_ENV = 'CAPY_API_KEY';

export interface CapyDeps {
  fetch?: typeof fetch;
  /** Reads a Keychain or 1Password key (tests: a fake). */
  readSecret?: (source: Exclude<CapyKeySource, { kind: 'env' }>) => Promise<string>;
  /** Where a typed key is kept on macOS (tests: a fake). */
  store?: SecretStore;
  platform?: NodeJS.Platform;
  now?: () => Date;
  /** The GitHub repo of a local repository (tests: a fake); its `origin` remote otherwise. */
  repoOf?: (projectPath: string) => Promise<string | null>;
}

/** The key, from where `source` says it is. Throws `CapyError('no_key')` when it isn't there. */
const readCapyKey = async (profileDir: string, source: CapyKeySource | undefined, deps: CapyDeps = {}): Promise<string> => {
  if (!source) throw new CapyError('no_key');
  if (source.kind === 'env') {
    const value = readEnv(join(resolve(profileDir), '.env'))[CAPY_KEY_ENV]?.trim() ?? '';
    if (!value) throw new CapyError('no_key');
    return value;
  }
  let value: string;
  try { value = await (deps.readSecret ?? ((each) => readStoredSecret(each)))(source); } catch { throw new CapyError('no_key'); }
  if (!value.trim()) throw new CapyError('no_key');
  return value.trim();
};

/** A client on the profile's saved key, read again before every request. */
export const capyClientFor = (profileDir: string, deps: CapyDeps = {}): CapyClient => createCapyClient({
  apiKey: () => readCapyKey(profileDir, readAgentBackend(profileDir).capy?.key, deps),
  ...(deps.fetch ? { fetch: deps.fetch } : {}),
});

/** The GitHub `owner/repo` of a local repository's `origin`, or null. */
const originRepo = async (projectPath: string): Promise<string | null> => {
  try { return githubRepoOf(await run('git', ['-C', projectPath, 'remote', 'get-url', 'origin'], { timeoutMs: 15_000 })); } catch { return null; }
};

/** The backend jobs run on, with the profile's Capy settings as they are now. */
export const capyBackendFor = (profileDir: string, deps: CapyDeps = {}): CapyBackend => {
  const capy = readAgentBackend(profileDir).capy;
  return createCapyBackend({
    client: capyClientFor(profileDir, deps),
    repoOf: deps.repoOf ?? originRepo,
    ...(capy?.project ? { project: capy.project } : {}),
    ...(capy?.model ? { model: capy.model } : {}),
    ...(capy?.dock ? { dock: capy.dock } : {}),
    marks: fileRunMarks(profileDir),
  });
};

/** Threads with settle marks kept; the oldest go first. */
const MARKED_THREADS = 500;

/**
 * Settle marks in the profile's `capy-runs.json` (`{ "<threadId>": ["<messageId>", …] }`), read on each poll so the
 * daemon and the app agree. A file older builds never read. Unreadable, it counts as empty.
 */
export const fileRunMarks = (profileDir: string): CapyRunMarks => {
  const path = join(profileDir, 'capy-runs.json');
  const load = (): Record<string, string[]> => {
    try {
      const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).flatMap(([id, list]) =>
        Array.isArray(list) ? [[id, list.filter((item): item is string => typeof item === 'string')]] : []));
    } catch { return {}; }
  };
  return {
    read: (threadId) => new Set(load()[threadId] ?? []),
    add: (threadId, messageId) => {
      const all = load();
      const held = all[threadId] ?? [];
      if (held.includes(messageId)) return;
      delete all[threadId];
      const next = Object.entries({ ...all, [threadId]: withRunMark(held, messageId) }).slice(-MARKED_THREADS);
      writeFileAtomic(path, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`);
    },
  };
};

/** A key as typed: a 1Password reference kept as one, else the key itself. Throws a sentence when it can't be one. */
const parseCapyKeyInput = (input: unknown): { reference: string } | { value: string } => {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) throw new Error('Paste a Capy API key (Capy › Settings › API).');
  if (text.startsWith('op://')) {
    const source = validateSecretSource({ kind: '1password', reference: text });
    if (source.kind !== '1password') throw new Error('A 1Password reference looks like op://vault/item/field');
    return { reference: source.reference };
  }
  if (!CAPY_KEY.test(text)) throw new Error('A Capy API key starts with capy_ (Capy › Settings › API).');
  return { value: text };
};

/** Where a profile keeps a key it's given: the profile's Keychain item. */
const keychainItem = (profileDir: string): { service: string; account: string } => {
  const profile = readProfileFile(profileDir);
  return { service: profile.serviceLabel ?? `dev.serra.${profile.bot.id}`, account: CAPY_KEY_ACCOUNT };
};

/** Puts (or with null, takes out) `CAPY_API_KEY=` in the profile's `.env`, mode 600, keeping every other line. */
const writeEnvKey = (profileDir: string, value: string | null): void => {
  const path = join(resolve(profileDir), '.env');
  let lines: string[] = [];
  try { lines = readFileSync(path, 'utf8').split('\n'); } catch { if (value === null) return; }
  const kept = lines.filter((line) => line.trim() && !new RegExp(`^\\s*(?:export\\s+)?${CAPY_KEY_ENV}\\s*=`).test(line));
  writeFileAtomic(path, `${[...kept, ...(value === null ? [] : [`${CAPY_KEY_ENV}=${value}`])].join('\n')}\n`, { mode: 0o600 });
};

/** What Settings › Worker shows of Capy: whether the key works, and the projects and models it can use. */
export interface CapyStatus {
  key: CapyKeySource['kind'] | null;
  /** Null when the key worked; else the fixed sentence for what went wrong. */
  problem: string | null;
  projects: { id: string; name: string; repos: string[] }[];
  models: CapyModel[];
  defaultModel: string | null;
}

const projectRow = (project: CapyProject): CapyStatus['projects'][number] =>
  ({ id: project.id, name: project.name, repos: project.repos.map((repo) => repo.repoFullName) });

/** Asks Capy, with the saved key, for its projects and models. Never throws: a problem is a sentence. */
export const capyStatus = async (profileDir: string, deps: CapyDeps = {}): Promise<CapyStatus> => {
  const key = readAgentBackend(profileDir).capy?.key?.kind ?? null;
  const empty = { key, projects: [], models: [], defaultModel: null };
  if (!key) return { ...empty, problem: capySentence('no_key') };
  const client = capyClientFor(profileDir, deps);
  try {
    const projects = await client.projects();
    // Models are a nicety for the picker: a key that can't list them still runs jobs on Capy's default.
    const models = await client.models().catch(() => ({ models: [], defaultModel: null }));
    return { key, problem: null, projects: projects.map(projectRow), ...models };
  } catch (error) {
    return { ...empty, problem: error instanceof CapyError ? error.message : capySentence('offline') };
  }
};

/**
 * Checks a typed key with Capy (it must list the projects), then keeps it: in the Keychain on macOS, the profile's
 * `.env` elsewhere, or as the 1Password reference it is. A key Capy refuses changes nothing.
 */
export const saveCapyKey = async (profileDir: string, input: unknown, deps: CapyDeps = {}): Promise<CapyStatus> => {
  const typed = parseCapyKeyInput(input);
  const value = 'value' in typed ? typed.value : await (deps.readSecret ?? ((each) => readStoredSecret(each)))({ kind: '1password', reference: typed.reference })
    .catch(() => { throw new Error('Serra can’t read that 1Password reference. Check it with op read, then try again.'); });
  const client = createCapyClient({ apiKey: async () => value, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  try { await client.projects(); } catch (error) {
    throw new Error(error instanceof CapyError ? error.message : capySentence('offline'));
  }
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const previous = readAgentBackend(profileDir).capy?.key;
  let source: CapyKeySource;
  if ('reference' in typed) source = { kind: '1password', reference: typed.reference };
  else if ((deps.platform ?? process.platform) === 'darwin') {
    const item = keychainItem(profileDir);
    try { await (deps.store ?? keychainStore()).set(item.service, item.account, typed.value); }
    catch { throw new Error('Serra couldn’t save the Capy key in the Keychain. Nothing was changed.'); }
    source = { kind: 'keychain', ...item };
  } else {
    writeEnvKey(profileDir, typed.value);
    source = { kind: 'env' };
  }
  writeCapyKey(profileDir, source, now);
  // A key that moved (Keychain → 1Password, say) leaves nothing behind where it was.
  if (previous && previous.kind !== source.kind) await removeKey(profileDir, previous, deps.store);
  return capyStatus(profileDir, deps);
};

const removeKey = async (profileDir: string, source: CapyKeySource, store: SecretStore = keychainStore()): Promise<void> => {
  try {
    if (source.kind === 'keychain') await store.remove(source.service, source.account);
    else if (source.kind === 'env') writeEnvKey(profileDir, null);
  } catch { /* already gone, or no Keychain here */ }
};

/** Forgets the Capy key: its Keychain item or `.env` line goes; a 1Password reference is the owner's and stays. */
export const forgetCapyKey = async (profileDir: string, deps: Pick<CapyDeps, 'store'> = {}): Promise<void> => {
  const source = readAgentBackend(profileDir).capy?.key;
  writeCapyKey(profileDir, null, null);
  if (source) await removeKey(profileDir, source, deps.store);
};
