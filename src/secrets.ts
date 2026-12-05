/**
 * Where the Slack, Telegram, Discord and ClickUp tokens come from (APP-8). Each token has a source: a Keychain item (read through the `security`
 * CLI), a 1Password reference (read through `op`), or the profile's `.env`, the CLI fallback.
 *
 * Both tools run as child processes with a timeout, so a hang or crash can't take the daemon or the app down.
 * A token's value is never written to `secrets.json`, never returned to a caller other than the daemon's
 * `loadConfig`, and never part of an error message: every message from a tool is scrubbed before it is thrown.
 *
 * `secrets.json` in the profile holds only non-secret data: each token's source, when Slack last accepted it, the
 * last error, and the Slack workspace the bot token belongs to (its URL builds thread links). A chat added after
 * Slack keeps the same about its token in `chat-secrets.json`: a release from before that chat refuses a token it
 * doesn't know in `secrets.json`, and wouldn't start after a rollback. It never reads the other file.
 */
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Profile, SecretName, SecretSource, SecretStatus } from './contracts.ts';
import { clickUpWhoAmI } from './clickup/api.ts';
import { findExecutable } from './exec.ts';
import { writeFileAtomic } from './lib/atomic.ts';
import { isRecord } from './lib/guards.ts';
import { readEnv } from './lib/env.ts';

export const SECRETS_FILE = 'secrets.json';
export const CHAT_SECRETS_FILE = 'chat-secrets.json';
export const SECRET_NAMES: readonly SecretName[] = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'CLICKUP_API_TOKEN'];
/** Slack's tokens, which every bot needs. A channel's token is listed once the channel is connected or has a source. */
const SLACK_SECRET_NAMES: readonly SecretName[] = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'];

/** The external tools and how long each may take. Tests point these at fake binaries. */
export interface SecretTools {
  /** The macOS `security` CLI. Where it can't be found (Linux) there is no Keychain. */
  security: string;
  /** The 1Password CLI. */
  op: string;
  timeoutMs: number;
}
// 30 s leaves time for a 1Password unlock prompt.
const DEFAULT_SECRET_TOOLS: SecretTools = { security: 'security', op: 'op', timeoutMs: 30_000 };

/** The `security` CLI, or a clear error where there is none, so no Keychain (Linux). */
const keychain = (tools: SecretTools): string => {
  const found = isAbsolute(tools.security) ? existsSync(tools.security) : findExecutable(tools.security, process.env.PATH ?? '') !== null;
  if (!found) throw new Error('The Keychain is only on macOS. Use 1Password or the profile .env here.');
  return tools.security;
};

interface CheckRecord { verifiedAt: string | null; error: string | null }

/** The Slack workspace the bot token belongs to, from the last passing `auth.test`. */
export interface SlackWorkspace { url: string; team?: string; checkedAt: string }

interface SecretsFile {
  version: 1;
  /** Tokens without an entry use `.env`. */
  sources: Partial<Record<SecretName, Exclude<SecretSource, { kind: 'env' }>>>;
  checks: Partial<Record<SecretName, CheckRecord>>;
  slack?: SlackWorkspace;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isSecretName = (value: unknown): value is SecretName => SECRET_NAMES.includes(value as SecretName);

// Keychain names and 1Password references end up in argv or on `security -i`'s command line, so they stay plain.
const KEYCHAIN_NAME = /^[\w.@:+-]{1,128}$/;
// 1Password names may contain spaces; the reference goes to `op` as one argv entry, never through a shell.
const OP_PART = String.raw`[^/\s"'\\](?:[^/\r\n\0"'\\]*[^/\s"'\\])?`;
const OP_REFERENCE = new RegExp(`^op://${OP_PART}/${OP_PART}(/${OP_PART}){1,2}$`);

/** Throws when `source` isn't a well-formed source. Returns it typed. */
export const validateSecretSource = (source: unknown): SecretSource => {
  if (!record(source)) throw new Error('A secret source needs a kind: keychain, 1password or env');
  if (source.kind === 'env') return { kind: 'env' };
  if (source.kind === 'keychain') {
    const { service, account } = source;
    if (typeof service !== 'string' || !KEYCHAIN_NAME.test(service) || service.startsWith('-')) throw new Error('Keychain service must be 1-128 letters, digits or ._@:+-');
    if (typeof account !== 'string' || !KEYCHAIN_NAME.test(account) || account.startsWith('-')) throw new Error('Keychain account must be 1-128 letters, digits or ._@:+-');
    return { kind: 'keychain', service, account };
  }
  if (source.kind === '1password') {
    if (typeof source.reference !== 'string' || !OP_REFERENCE.test(source.reference)) throw new Error('A 1Password reference looks like op://vault/item/field');
    return { kind: '1password', reference: source.reference };
  }
  throw new Error('A secret source needs a kind: keychain, 1password or env');
};

const emptyFile = (): SecretsFile => ({ version: 1, sources: {}, checks: {} });

/** A token kept in `chat-secrets.json`: any chat's but Slack's. */
const isChatSecret = (name: SecretName): boolean => !SLACK_SECRET_NAMES.includes(name);

/** One of the two files as written, or null when there is none. */
const readRaw = (profileDir: string, name: string): Record<string, unknown> | null => {
  const path = join(resolve(profileDir), name);
  if (!existsSync(path)) return null;
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error(`${name} isn't valid JSON`); }
  if (!record(value) || value.version !== 1) throw new Error(`${name} needs version: 1`);
  return value;
};

const entries = (value: unknown): [string, unknown][] => (record(value) ? Object.entries(value) : []);

/** Adds what one file says to `file`. A token this release doesn't know (a newer one wrote it) is left alone. */
const readInto = (file: SecretsFile, value: Record<string, unknown>): void => {
  for (const [name, source] of entries(value.sources)) {
    if (!isSecretName(name)) continue;
    const valid = validateSecretSource(source);
    if (valid.kind !== 'env') file.sources[name] = valid;
  }
  for (const [name, check] of entries(value.checks)) {
    if (!isSecretName(name) || !record(check)) continue;
    file.checks[name] = {
      verifiedAt: typeof check.verifiedAt === 'string' ? check.verifiedAt : null,
      error: typeof check.error === 'string' ? check.error : null,
    };
  }
};

/** Read `secrets.json` and `chat-secrets.json`, which wins. A profile without them uses `.env` for every token. */
export const readSecretsFile = (profileDir: string): SecretsFile => {
  const file = emptyFile();
  const main = readRaw(profileDir, SECRETS_FILE);
  if (main) {
    readInto(file, main);
    const slack = main.slack;
    if (record(slack) && typeof slack.url === 'string' && /^https:\/\/[\w.-]+\/?$/.test(slack.url) && typeof slack.checkedAt === 'string') {
      file.slack = { url: slack.url, checkedAt: slack.checkedAt, ...(typeof slack.team === 'string' ? { team: slack.team } : {}) };
    }
  }
  const chats = readRaw(profileDir, CHAT_SECRETS_FILE);
  if (chats) readInto(file, chats);
  return file;
};

/** A file's new text: the entries for its own tokens, keeping whatever a newer release put there. */
const merged = (old: Record<string, unknown> | null, file: SecretsFile, mine: (name: SecretName) => boolean) => {
  const kept = (value: unknown): Record<string, unknown> => Object.fromEntries(entries(value).filter(([name]) => !isSecretName(name)));
  const own = <T>(map: Partial<Record<SecretName, T>>): [string, T][] => Object.entries(map).filter(([name]) => mine(name as SecretName)) as [string, T][];
  return {
    ...old,
    version: 1,
    sources: { ...kept(old?.sources), ...Object.fromEntries(own(file.sources)) },
    checks: { ...kept(old?.checks), ...Object.fromEntries(own(file.checks)) },
  };
};

const writeJsonPrivate = (profileDir: string, name: string, value: unknown): void =>
  writeFileAtomic(join(resolve(profileDir), name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });

const writeSecretsFile = (profileDir: string, file: SecretsFile): void => {
  // The chats' file first: a quit between the two writes leaves an entry in both, never in neither.
  const chats = merged(readRaw(profileDir, CHAT_SECRETS_FILE), file, isChatSecret);
  if (Object.keys(chats.sources).length || Object.keys(chats.checks).length) writeJsonPrivate(profileDir, CHAT_SECRETS_FILE, chats);
  else rmSync(join(resolve(profileDir), CHAT_SECRETS_FILE), { force: true });
  const main = merged(readRaw(profileDir, SECRETS_FILE), file, (name) => !isChatSecret(name));
  writeJsonPrivate(profileDir, SECRETS_FILE, { ...main, ...(file.slack ? { slack: file.slack } : {}) });
};

/**
 * Moves a chat's entries out of `secrets.json`, where builds before `chat-secrets.json` wrote them. Run before a
 * release starts, so an older one can read the profile. A file that can't be read is left for the daemon to report.
 */
export const separateChatSecrets = (profileDir: string): void => {
  try {
    const main = readRaw(profileDir, SECRETS_FILE);
    const theirs = [...entries(main?.sources), ...entries(main?.checks)].some(([name]) => isSecretName(name) && isChatSecret(name));
    if (theirs) writeSecretsFile(profileDir, readSecretsFile(profileDir));
  } catch { /* unreadable: nothing moved */ }
};

/** Each token's source. Tokens without a configured source read `.env`. */
export const secretSource = (profileDir: string, name: SecretName): SecretSource =>
  readSecretsFile(profileDir).sources[name] ?? { kind: 'env' };

/** How a source reads in a status line: `Keychain`, `1Password` or `.env`. */
export const sourceLabel = (source: SecretSource): string =>
  source.kind === 'keychain' ? 'Keychain' : source.kind === '1password' ? '1Password' : '.env';

/** The Keychain item a token goes in unless the owner picks another: the bot's service label and the token's name. */
export const defaultKeychainSource = (profile: Pick<Profile, 'serviceLabel' | 'bot'>, name: SecretName): SecretSource & { kind: 'keychain' } => {
  return { kind: 'keychain', service: profile.serviceLabel ?? `dev.serra.${profile.bot.id}`, account: name };
};

/** The Slack workspace URL, like `https://acme.slack.com`, saved by the last passing bot-token check. For `listJobs`' `slackUrl`. */
export const slackWorkspace = (profileDir: string): SlackWorkspace | null => {
  try { return readSecretsFile(profileDir).slack ?? null; } catch { return null; }
};

// ---------------------------------------------------------------------------------------------------------------
// Running `security` and `op` without leaking values
// ---------------------------------------------------------------------------------------------------------------

/** A Discord bot token: the bot's ID in base64, a timestamp, and a secret part, joined by dots. */
const DISCORD_TOKEN = /^[A-Za-z0-9_-]{23,30}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,40}$/;
/** A ClickUp personal API token: `pk_`, the member's user ID, and a secret part. */
const CLICKUP_TOKEN = /^pk_\d{1,20}_[A-Za-z0-9]{16,64}$/;
const TOKEN_SHAPE = /\bx(?:ox[a-z]|app)-[A-Za-z0-9-]+|(?<!\d)\d{5,20}:[A-Za-z0-9_-]{30,}|(?<![\w-])[A-Za-z0-9_-]{23,30}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,40}(?![\w-])|(?<![A-Za-z0-9])pk_\d{1,20}_[A-Za-z0-9]{16,64}(?![A-Za-z0-9])/g;

/** Removes every known value and anything shaped like a Slack, Telegram, Discord or ClickUp token. */
export const scrub = (text: string, values: (string | undefined)[] = []): string => {
  let out = text;
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed && trimmed.length >= 4) out = out.split(trimmed).join('[hidden]');
  }
  return out.replace(TOKEN_SHAPE, '[hidden]');
};

interface ToolOutcome { missing: boolean; timedOut: boolean; status: number | null; stdout: string; stderr: string }
interface ToolCall { label: string; bin: string; args: string[]; input?: string; timeoutMs: number; hide?: string[] }

/** Turns a finished child process into its stdout, or an error whose message carries no output that could be a value. */
const outcome = (call: ToolCall, result: ToolOutcome): string => {
  if (result.missing) throw new Error(`${call.label} isn't installed or isn't on PATH (${call.bin})`);
  if (result.timedOut) throw new Error(`${call.label} didn't answer within ${call.timeoutMs < 1000 ? `${call.timeoutMs} ms` : `${Math.round(call.timeoutMs / 1000)} s`}`);
  if (result.status !== 0) {
    const detail = scrub(result.stderr, [result.stdout, ...(call.hide ?? [])]).trim().split('\n').find(Boolean)?.slice(0, 300);
    throw new Error(`${call.label} failed${detail ? `: ${detail}` : ` with exit code ${result.status}`}`);
  }
  return result.stdout;
};

const runTool = (call: ToolCall): Promise<string> => new Promise((done, fail) => {
  const child = execFile(call.bin, call.args, { timeout: call.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    try {
      done(outcome(call, {
        missing: code === 'ENOENT',
        timedOut: Boolean(error && (error as { killed?: boolean }).killed),
        status: error ? (typeof code === 'number' ? code : 1) : 0,
        stdout: String(stdout ?? ''), stderr: String(stderr ?? ''),
      }));
    } catch (caught) { fail(caught); }
  });
  child.stdin?.on('error', () => { /* the child may exit before reading */ });
  child.stdin?.end(call.input ?? '');
});

const runToolSync = (call: ToolCall): string => {
  const result = spawnSync(call.bin, call.args, { input: call.input ?? '', timeout: call.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8' });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return outcome(call, {
    missing: code === 'ENOENT', timedOut: code === 'ETIMEDOUT',
    status: result.error ? 1 : result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
  });
};

const readCall = (source: Exclude<SecretSource, { kind: 'env' }>, tools: SecretTools): ToolCall =>
  source.kind === 'keychain'
    ? { label: 'Keychain (security)', bin: keychain(tools), args: ['find-generic-password', '-s', source.service, '-a', source.account, '-w'], timeoutMs: tools.timeoutMs }
    : { label: '1Password (op)', bin: tools.op, args: ['read', '--no-newline', source.reference], timeoutMs: tools.timeoutMs };

/** What each token looks like, and how a message names that shape. */
const SHAPE: Record<SecretName, { test: (value: string) => boolean; label: string }> = {
  SLACK_BOT_TOKEN: { test: (value) => value.startsWith('xoxb-'), label: 'xoxb- token' },
  SLACK_APP_TOKEN: { test: (value) => value.startsWith('xapp-'), label: 'xapp- token' },
  // @BotFather's tokens: the bot's numeric ID, a colon, and a secret part.
  TELEGRAM_BOT_TOKEN: { test: (value) => /^\d{5,20}:[A-Za-z0-9_-]{30,}$/.test(value), label: 'Telegram bot token' },
  DISCORD_BOT_TOKEN: { test: (value) => DISCORD_TOKEN.test(value), label: 'Discord bot token' },
  CLICKUP_API_TOKEN: { test: (value) => CLICKUP_TOKEN.test(value), label: 'ClickUp API token' },
};

/** Throws, without the value, when `value` can't be the named token. */
export const checkShape = (name: SecretName, value: string, where: string): string => {
  if (!value) throw new Error(`${name} from ${where} is empty`);
  if (!SHAPE[name].test(value) || /replace-me|\.\.\./.test(value)) throw new Error(`${name} from ${where} isn't a real ${SHAPE[name].label}`);
  if (/\s/.test(value)) throw new Error(`${name} from ${where} contains whitespace`);
  return value;
};

const fromOutput = (name: SecretName, source: SecretSource, stdout: string): string =>
  checkShape(name, stdout.replace(/\r?\n$/, '').trim(), sourceLabel(source));

/**
 * For `loadConfig`: the token from its configured source, or undefined when it has none (so `.env` applies).
 * Throws, without the value, when the source is configured but can't be read. Blocks while the tool runs.
 */
export const resolveConfiguredSecretSync = (profileDir: string, name: SecretName, tools: SecretTools = DEFAULT_SECRET_TOOLS): string | undefined => {
  const source = readSecretsFile(profileDir).sources[name];
  if (!source) return undefined;
  try { return fromOutput(name, source, runToolSync(readCall(source, tools))); }
  catch (error) { throw new Error(`Can't read ${name} from ${sourceLabel(source)}: ${(error as Error).message}`); }
};

/** The token from its source, `.env` included. For checks; never send the result to the window. */
const resolveSecret = async (profileDir: string, name: SecretName, source: SecretSource, tools: SecretTools): Promise<string> => {
  if (source.kind === 'env') return checkShape(name, readEnv(join(resolve(profileDir), '.env'))[name]?.trim() ?? '', `${resolve(profileDir)}/.env`);
  return fromOutput(name, source, await runTool(readCall(source, tools)));
};

const keychainHas = async (source: SecretSource & { kind: 'keychain' }, tools: SecretTools): Promise<boolean> => {
  // Without -w, `security` prints the item's attributes only, so this never reads the value.
  try { await runTool({ label: 'Keychain (security)', bin: keychain(tools), args: ['find-generic-password', '-s', source.service, '-a', source.account], timeoutMs: tools.timeoutMs }); return true; }
  catch (error) {
    if (/could not be found|exit code 44/.test((error as Error).message)) return false;
    throw error;
  }
};

/** Whether a Keychain item is there, without reading its value. */
export const hasKeychainItem = (service: string, account: string, options: { tools?: Partial<SecretTools> } = {}): Promise<boolean> =>
  keychainHas({ kind: 'keychain', service, account }, { ...DEFAULT_SECRET_TOOLS, ...options.tools });

/**
 * Adds or replaces a Keychain item. The value goes on `security -i`'s stdin, never in argv, where any process
 * could read it.
 */
const keychainWrite = async (name: SecretName, source: SecretSource & { kind: 'keychain' }, value: string, tools: SecretTools): Promise<void> => {
  if (/["'\\\s]/.test(value)) throw new Error(`${name} contains quotes, backslashes or whitespace`);
  const line = `add-generic-password -U -s "${source.service}" -a "${source.account}" -l "Serra ${name}" -w "${value}"\n`;
  await runTool({ label: 'Keychain (security)', bin: keychain(tools), args: ['-i'], input: line, timeoutMs: tools.timeoutMs, hide: [value] });
  // `security -i` exits 0 even when a command in it fails, so read the item back.
  let stored: string;
  try { stored = fromOutput(name, source, await runTool(readCall(source, tools))); }
  catch (error) { throw new Error(`The Keychain item wasn't saved: ${scrub((error as Error).message, [value])}`); }
  if (stored !== value) throw new Error("The Keychain item wasn't saved: it reads back a different value");
};

/**
 * A Keychain item that isn't a Slack token: a paired server's device token (`dev.serra.server.<id>`). The same rules
 * hold: the value goes on `security -i`'s stdin, never in argv, and never into an error message.
 */
export interface SecretStore {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, value: string): Promise<void>;
  remove(service: string, account: string): Promise<void>;
}

export const keychainStore = (options: { tools?: Partial<SecretTools> } = {}): SecretStore => {
  const tools: SecretTools = { ...DEFAULT_SECRET_TOOLS, ...options.tools };
  const checkNames = (service: string, account: string): void => {
    if (!KEYCHAIN_NAME.test(service) || service.startsWith('-') || !KEYCHAIN_NAME.test(account) || account.startsWith('-')) throw new Error('Keychain names must be 1-128 letters, digits or ._@:+-');
  };
  const read = async (service: string, account: string): Promise<string | null> => {
    checkNames(service, account);
    try { return (await runTool({ label: 'Keychain (security)', bin: keychain(tools), args: ['find-generic-password', '-s', service, '-a', account, '-w'], timeoutMs: tools.timeoutMs })).replace(/\r?\n$/, ''); }
    catch (error) {
      if (/could not be found|exit code 44/.test((error as Error).message)) return null;
      throw error;
    }
  };
  return {
    get: read,
    async set(service, account, value) {
      checkNames(service, account);
      if (!value || /["'\\\s]/.test(value)) throw new Error('A Keychain value may not be empty or hold quotes, backslashes or whitespace');
      const line = `add-generic-password -U -s "${service}" -a "${account}" -l "Serra ${service}" -w "${value}"\n`;
      await runTool({ label: 'Keychain (security)', bin: keychain(tools), args: ['-i'], input: line, timeoutMs: tools.timeoutMs, hide: [value] });
      let stored: string | null;
      try { stored = await read(service, account); } catch (error) { throw new Error(`The Keychain item wasn't saved: ${scrub((error as Error).message, [value])}`); }
      if (stored !== value) throw new Error("The Keychain item wasn't saved");
    },
    async remove(service, account) {
      checkNames(service, account);
      try { await runTool({ label: 'Keychain (security)', bin: keychain(tools), args: ['delete-generic-password', '-s', service, '-a', account], timeoutMs: tools.timeoutMs }); }
      catch (error) { if (!/could not be found|exit code 44/.test((error as Error).message)) throw error; }
    },
  };
};

/** The file a computer without a Keychain keeps device tokens in (`fileSecretStore`), beside `servers.json`. */
export const DEVICE_SECRETS_FILE = 'device-secrets.json';

type StoredItems = Record<string, Record<string, string>>;

/**
 * A `SecretStore` in one JSON file, private to the user (mode 600, its folder 700): where there is no Keychain (Linux),
 * a paired server's device token is kept here. It takes the same names and values `keychainStore` does.
 */
export const fileSecretStore = (path: string): SecretStore => {
  const checkNames = (service: string, account: string): void => {
    if (!KEYCHAIN_NAME.test(service) || service.startsWith('-') || !KEYCHAIN_NAME.test(account) || account.startsWith('-')) throw new Error('Secret names must be 1-128 letters, digits or ._@:+-');
  };
  const read = (): StoredItems => {
    let text: string;
    try { text = readFileSync(path, 'utf8'); } catch { return {}; }
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error(`${path} isn't valid JSON. Fix it or remove it, then pair again.`); }
    if (!isRecord(value)) throw new Error(`${path} isn't a JSON object. Fix it or remove it, then pair again.`);
    const items: StoredItems = {};
    for (const [service, accounts] of Object.entries(value)) {
      if (!isRecord(accounts)) continue;
      for (const [account, secret] of Object.entries(accounts)) if (typeof secret === 'string') (items[service] ??= {})[account] = secret;
    }
    return items;
  };
  const write = (items: StoredItems): void => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileAtomic(path, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 });
  };
  return {
    get: async (service, account) => { checkNames(service, account); return read()[service]?.[account] ?? null; },
    async set(service, account, value) {
      checkNames(service, account);
      if (!value || /["'\\\s]/.test(value)) throw new Error('A secret value may not be empty or hold quotes, backslashes or whitespace');
      const items = read();
      (items[service] ??= {})[account] = value;
      write(items);
    },
    async remove(service, account) {
      checkNames(service, account);
      const items = read();
      const accounts = items[service];
      if (accounts?.[account] === undefined) return;
      delete accounts[account];
      if (Object.keys(accounts).length === 0) delete items[service];
      write(items);
    },
  };
};

/**
 * A secret that isn't one of the chat tokens (an eve agent's Vercel bypass secret), read from its Keychain item or
 * 1Password reference right before it is used. Its value is returned to the caller only, never into an error.
 */
export const readStoredSecret = async (source: Exclude<SecretSource, { kind: 'env' }>, options: { tools?: Partial<SecretTools> } = {}): Promise<string> =>
  (await runTool(readCall(source, { ...DEFAULT_SECRET_TOOLS, ...options.tools }))).replace(/\r?\n$/, '').trim();

// ---------------------------------------------------------------------------------------------------------------
// Owner actions: setSecret, checkSecret, secretStatus
// ---------------------------------------------------------------------------------------------------------------

export interface SecretOptions {
  tools?: Partial<SecretTools>;
}

const toolsFrom = (options: SecretOptions): SecretTools => ({ ...DEFAULT_SECRET_TOOLS, ...options.tools });

const statusOf = async (profileDir: string, name: SecretName, file: SecretsFile, tools: SecretTools): Promise<SecretStatus> => {
  const source = file.sources[name] ?? { kind: 'env' as const };
  const check = file.checks[name] ?? { verifiedAt: null, error: null };
  let set: boolean;
  let error = check.error;
  let lookupFailed = false;
  if (source.kind === 'env') {
    const value = readEnv(join(resolve(profileDir), '.env'))[name]?.trim() ?? '';
    set = Boolean(value) && !/replace-me|\.\.\./.test(value);
  } else if (source.kind === 'keychain') {
    try { set = await keychainHas(source, tools); }
    catch (caught) { set = false; error = (caught as Error).message; lookupFailed = true; }
  } else {
    // Reading a 1Password reference can open an unlock prompt, so the list doesn't. Check resolves it.
    set = true;
  }
  return { name, source, set, verifiedAt: check.verifiedAt, error, ...(lookupFailed ? { lookupFailed: true as const } : {}) };
};

/** Slack's tokens, and a channel's once that channel is connected or its token has a source. */
const listedNames = (profileDir: string, file: SecretsFile): SecretName[] => {
  let channels: Partial<Profile>['channels'];
  try { channels = (JSON.parse(readFileSync(join(resolve(profileDir), 'profile.json'), 'utf8')) as Partial<Profile>).channels; }
  catch { /* no profile yet: Slack's only, unless a channel's token has a source */ }
  const telegram = Boolean(file.sources.TELEGRAM_BOT_TOKEN || channels?.telegram);
  const discord = Boolean(file.sources.DISCORD_BOT_TOKEN || channels?.discord);
  const clickup = Boolean(file.sources.CLICKUP_API_TOKEN || channels?.clickup);
  return [
    ...SLACK_SECRET_NAMES, ...(telegram ? ['TELEGRAM_BOT_TOKEN' as const] : []), ...(discord ? ['DISCORD_BOT_TOKEN' as const] : []),
    ...(clickup ? ['CLICKUP_API_TOKEN' as const] : []),
  ];
};

/** What the Secrets screen and `pnpm bot secrets` show for each token. Never the value. */
export const secretStatus = async (profileDir: string, options: SecretOptions = {}): Promise<SecretStatus[]> => {
  const file = readSecretsFile(profileDir);
  return Promise.all(listedNames(profileDir, file).map((name) => statusOf(profileDir, name, file, toolsFrom(options))));
};

/**
 * Chooses where a token comes from. Applies after restart.
 * - Keychain with `value`: stores the value in that item, then points the token at it.
 * - Keychain without `value`: points at an item that already exists.
 * - 1Password: points at the reference. `value` isn't accepted; the item stays in 1Password.
 * - `.env`: drops the configured source, so the token comes from the profile's `.env` again.
 * The last check is cleared, since it was for the old source.
 */
export const setSecret = async (profileDir: string, name: SecretName, source: SecretSource, value?: string, options: SecretOptions = {}): Promise<SecretStatus> => {
  if (!isSecretName(name)) throw new Error(`Unknown token: ${String(name)}. Use ${SECRET_NAMES.join(' or ')}`);
  const valid = validateSecretSource(source);
  const tools = toolsFrom(options);
  if (value !== undefined && valid.kind === '1password') throw new Error('Only a Keychain source stores a value (or .env, where there is no Keychain). Put it in 1Password instead');
  if (valid.kind === 'env' && value !== undefined) writeEnvToken(profileDir, name, checkShape(name, value.trim(), 'the given value'));
  if (valid.kind === 'keychain') {
    if (value !== undefined) await keychainWrite(name, valid, checkShape(name, value.trim(), 'the given value'), tools);
    else if (!(await keychainHas(valid, tools))) throw new Error(`No Keychain item for service ${valid.service}, account ${valid.account}`);
  }
  const file = readSecretsFile(profileDir);
  if (valid.kind === 'env') delete file.sources[name];
  else file.sources[name] = valid;
  delete file.checks[name];
  writeSecretsFile(profileDir, file);
  return statusOf(profileDir, name, file, tools);
};

/** Puts `NAME=value` in the profile's `.env` (mode 600), replacing the token's earlier line. Linux keeps tokens there. */
const writeEnvToken = (profileDir: string, name: SecretName, value: string): void => {
  const path = join(resolve(profileDir), '.env');
  let lines: string[] = [];
  try { lines = readFileSync(path, 'utf8').split('\n'); } catch { /* a new .env */ }
  const kept = lines.filter((line) => line.trim() && !new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(line));
  writeFileAtomic(path, `${[...kept, `${name}=${value}`].join('\n')}\n`, { mode: 0o600 });
};

/**
 * Where this computer keeps a token it is given: the Keychain on macOS (the bot's default item), the profile's `.env`
 * elsewhere, since Linux has no Keychain.
 */
export const defaultTokenSource = (profile: Pick<Profile, 'serviceLabel' | 'bot'>, name: SecretName, platform: string = process.platform): SecretSource =>
  platform === 'darwin' ? defaultKeychainSource(profile, name) : { kind: 'env' };

/** What the chat says about a token. Throws with the chat's error code (`data.error`) when it rejects the token. */
export type SlackVerify = (name: SecretName, token: string) => Promise<{ url?: string; team?: string }>;

/** A Telegram bot as `getMe` describes it. */
export interface TelegramBot { id: string; username: string; name: string }

/**
 * Asks Telegram who a bot token belongs to. Throws `{ data: { error } }` with Telegram's own words when it refuses the
 * token, and a plain error (never the URL, which holds the token) when Telegram can't be reached.
 */
export const telegramGetMe = async (token: string, fetchApi: typeof fetch = fetch): Promise<TelegramBot> => {
  let body: unknown;
  try {
    const response = await fetchApi(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(15_000) });
    body = await response.json();
  } catch { throw new Error('no answer from api.telegram.org'); }
  if (!record(body) || body.ok !== true || !record(body.result)) {
    const description = record(body) && typeof body.description === 'string' ? body.description.slice(0, 200) : 'unknown error';
    throw Object.assign(new Error(scrub(description, [token])), { data: { error: scrub(description, [token]) } });
  }
  const { id, username, first_name: name } = body.result;
  if (typeof id !== 'number' || typeof username !== 'string') throw new Error('Telegram described the bot without its username');
  return { id: String(id), username, name: typeof name === 'string' ? name : username };
};

/** A Discord bot as Discord describes it, and the two settings Serra needs from its application. */
export interface DiscordBot {
  id: string;
  username: string;
  applicationId: string;
  /** The Message Content intent is on (Bot › Privileged Gateway Intents): without it, follow-ups in a thread arrive empty. */
  messageContent: boolean;
  /** Anyone can add the bot to their server (Bot › Public Bot). */
  publicBot: boolean;
}

/** The application flags for the Message Content intent: verified, and the toggle a bot below review has. */
const MESSAGE_CONTENT_FLAGS = (1 << 18) | (1 << 19);

/**
 * Asks Discord whose a bot token is (`/users/@me`) and how its application is set (`/applications/@me`). Throws
 * `{ data: { error } }` with Discord's status when it refuses the token, and a plain error when Discord can't be
 * reached. The token goes only in the Authorization header, and no error carries it.
 */
export const discordWhoAmI = async (token: string, fetchApi: typeof fetch = fetch): Promise<DiscordBot> => {
  const get = async (path: string): Promise<Record<string, unknown>> => {
    let response: Response;
    let body: unknown;
    try {
      response = await fetchApi(`https://discord.com/api/v10${path}`, { headers: { authorization: `Bot ${token}` }, signal: AbortSignal.timeout(15_000) });
      body = await response.json().catch(() => null);
    } catch { throw new Error('no answer from discord.com'); }
    if (response.status === 401 || response.status === 403) {
      const error = `${response.status}: ${response.status === 401 ? 'Unauthorized' : 'Forbidden'}`;
      throw Object.assign(new Error(error), { data: { error } });
    }
    if (!response.ok || !record(body)) throw new Error(`discord.com answered HTTP ${response.status}`);
    return body;
  };
  const user = await get('/users/@me');
  const application = await get('/applications/@me');
  const { id, username } = user;
  if (typeof id !== 'string' || typeof username !== 'string' || user.bot !== true) throw new Error('That token isn\'t a bot\'s');
  const flags = typeof application.flags === 'number' ? application.flags : 0;
  return {
    id, username, applicationId: typeof application.id === 'string' ? application.id : id,
    messageContent: (flags & MESSAGE_CONTENT_FLAGS) !== 0, publicBot: application.bot_public === true,
  };
};

/**
 * The bot token is checked with `auth.test`, which also names the workspace. An app-level token can't call
 * `auth.test`, so it is checked with `apps.connections.open`, which only hands out a Socket Mode URL that is never
 * opened.
 */
export const slackVerify: SlackVerify = async (name, token) => {
  if (name === 'TELEGRAM_BOT_TOKEN') { await telegramGetMe(token); return {}; }
  if (name === 'DISCORD_BOT_TOKEN') { await discordWhoAmI(token); return {}; }
  if (name === 'CLICKUP_API_TOKEN') { await clickUpWhoAmI(token); return {}; }
  // Loaded here so `loadConfig`, which imports this file, doesn't pull in Bolt.
  const { webApi } = await import('@slack/bolt');
  const client = new webApi.WebClient(token, { retryConfig: { retries: 0 }, timeout: 15_000 });
  if (name === 'SLACK_BOT_TOKEN') {
    const auth = await client.auth.test();
    return { ...(auth.url ? { url: auth.url } : {}), ...(auth.team ? { team: auth.team } : {}) };
  }
  await client.apps.connections.open();
  return {};
};

/**
 * Resolves the token from its source and asks Slack whether it works. Saves when it passed (and, for the bot token,
 * the workspace URL) or why it didn't. The value is never returned or saved.
 */
export const checkSecret = async (profileDir: string, name: SecretName, options: SecretOptions & { verify?: SlackVerify; now?: Date } = {}): Promise<SecretStatus> => {
  if (!isSecretName(name)) throw new Error(`Unknown token: ${String(name)}. Use ${SECRET_NAMES.join(' or ')}`);
  const tools = toolsFrom(options);
  const verify = options.verify ?? slackVerify;
  const now = (options.now ?? new Date()).toISOString();
  const source = secretSource(profileDir, name);
  let value: string | undefined;
  let result: { url?: string; team?: string } | null = null;
  let error: string | null = null;
  try {
    value = await resolveSecret(profileDir, name, source, tools);
    try { result = await verify(name, value); }
    catch (caught) {
      const code = (caught as { data?: { error?: unknown } }).data?.error;
      // Slack's own answer means it refused the token; anything else means the check never reached a verdict.
      const chat = name === 'TELEGRAM_BOT_TOKEN' ? 'Telegram' : name === 'DISCORD_BOT_TOKEN' ? 'Discord' : name === 'CLICKUP_API_TOKEN' ? 'ClickUp' : 'Slack';
      throw new Error(typeof code === 'string' ? `${chat} rejected ${name}: ${code}` : `Couldn't reach ${chat}: ${(caught as Error).message}`);
    }
  } catch (caught) {
    error = scrub(caught instanceof Error ? caught.message : String(caught), [value]);
  }
  // Read again: the file may have changed while Slack answered.
  const file = readSecretsFile(profileDir);
  const previous = file.checks[name];
  file.checks[name] = error ? { verifiedAt: previous?.verifiedAt ?? null, error } : { verifiedAt: now, error: null };
  if (!error && name === 'SLACK_BOT_TOKEN' && result?.url && /^https:\/\/[\w.-]+\/?$/.test(result.url)) {
    file.slack = { url: result.url.replace(/\/+$/, ''), ...(result.team ? { team: result.team } : {}), checkedAt: now };
  }
  writeSecretsFile(profileDir, file);
  const status = await statusOf(profileDir, name, file, tools);
  // A value that resolved is set, whatever the cheaper existence check says.
  return value !== undefined && !error ? { ...status, set: true } : status;
};
