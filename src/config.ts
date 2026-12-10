import { readFileSync } from 'node:fs';
import { writeFileAtomic, type AtomicWriteIo } from './lib/atomic.ts';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfiguredSecretSync } from './secrets.ts';
import { readEnv } from './lib/env.ts';

export const codeRoot = fileURLToPath(new URL('..', import.meta.url));
export const defaultProfileRoot = join(homedir(), '.local/share/serra');

export interface Repository {
  name: string;
  path: string;
  baseRef: string;
  githubRepo?: string;
}

/** An owner-authorized source of automatic, read-only investigations. */
export interface MessageTrigger {
  channel: string;
  botId?: string;
  userId?: string;
  instructions: string;
}

export interface Profile {
  version: 1;
  bot: { id: string; name: string };
  owner: { name: string; slackUserId: string; githubLogin: string };
  project: { path: string; remote: string; baseRef: string; githubRepo: string };
  allowedUsers: string[];
  messageTriggers?: MessageTrigger[];
  review?: { channel: string; repositories: string[] };
  repositories?: Repository[];
  /** Which T3 provider instance and model run the bot's jobs. Without it, T3 uses the project's default. */
  worker?: { provider?: string; model: string };
  serviceLabel?: string;
  t3Bin?: string;
  /**
   * How a job's task branch is named. Placeholders: {id} the bot id, {slug} from the request, {stamp} a short
   * unique suffix, {DDMM} and {MMDD} today's date. Must contain {slug} and {stamp}, so two jobs never share a branch.
   */
  branchPattern?: string;
  /**
   * Where Updates and Prepare get new code. `source` is a git checkout of the Serra repository (a packaged app has
   * none of its own) and `ref` the branch to follow in it, `origin/main` by default. Without it, the code the app or
   * CLI runs from is used.
   */
  updates?: { source: string; ref?: string };
  /**
   * Chats the bot serves beside Slack. Telegram: the bot @BotFather made (its token is the `TELEGRAM_BOT_TOKEN` secret)
   * and, once the owner said hi to it with the pairing code, the owner's Telegram user ID. Discord: the bot from the
   * Developer Portal (its token is the `DISCORD_BOT_TOKEN` secret) and, once the owner sent it the pairing code, the
   * owner's Discord user ID. ClickUp: the member the owner made for Serra (its personal API token is the
   * `CLICKUP_API_TOKEN` secret), the workspace whose chat it reads, and, once the owner DMed it the pairing code, the
   * owner's ClickUp user ID and that DM.
   */
  channels?: { telegram?: TelegramChannel; discord?: DiscordChannel; clickup?: ClickUpChannel };
  /**
   * Large knowledge bases (docs/knowledge-search.md). With `pull: true`, when the index a brief would carry is longer
   * than `pullAboveChars` characters, the brief carries a small kernel instead and the worker searches the notes. Defaults: `KNOWLEDGE_PULL` in src/brief.ts.
   */
  knowledge?: { pull?: boolean; pullAboveChars?: number };
}

/** A Telegram bot the owner connected. IDs are Telegram's own numbers, as text. */
interface TelegramChannel {
  bot: { id: string; username: string };
  /** The owner's Telegram user ID, set when they open the bot with the pairing code. Absent: not paired yet. */
  ownerId?: string;
}

/** A Discord bot the owner connected. IDs are Discord's snowflakes, as text. */
interface DiscordChannel {
  /** The bot user, and its application (for the invite link; usually the same ID). */
  bot: { id: string; username: string; applicationId: string };
  /** The owner's Discord user ID, set when they DM the bot the pairing code. Absent: not paired yet. */
  ownerId?: string;
}

/** A ClickUp member the owner made for Serra (ClickUp has no bots), in one workspace. IDs are ClickUp's own, as text. */
interface ClickUpChannel {
  bot: { id: string; username: string };
  workspaceId: string;
  /** The owner's ClickUp user ID, set when they DM Serra's member the pairing code. Absent: not paired yet. */
  ownerId?: string;
  /** The DM the owner paired in: theirs alone, where approvals follow them. */
  ownerDm?: string;
}

const TELEGRAM_ID = /^\d{1,20}$/;
/** ClickUp's user IDs are numbers; workspace and chat channel IDs are kept to letters, digits, `-` and `_`. */
const CLICKUP_USER = /^\d{1,20}$/;
const CLICKUP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLICKUP_USERNAME = /^[\p{L}\p{N}_. '’-]{1,64}$/u;
const SNOWFLAKE = /^\d{15,21}$/;
/** A Discord username as Discord allows it, plus legacy bot names with spaces; nothing that reads as markup. */
const DISCORD_USERNAME = /^[\p{L}\p{N}_. -]{2,32}$/u;
const TELEGRAM_USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

const DEFAULT_BRANCH_PATTERN = '{id}/{slug}-{stamp}';
const BRANCH_PLACEHOLDER = /\{(id|slug|stamp|DDMM|MMDD)\}/g;

/** Why a branch pattern can't name a valid, unique Git branch, or null when it can. */
export const branchPatternProblem = (pattern: string): string | null => {
  if (!pattern.includes('{slug}') || !pattern.includes('{stamp}')) return 'branchPattern must contain {slug} and {stamp}';
  const literal = pattern.replace(BRANCH_PLACEHOLDER, 'x');
  if (/[{}]/.test(literal)) return 'branchPattern has an unknown placeholder. Use {id}, {slug}, {stamp}, {DDMM} or {MMDD}';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(literal) || /\.\.|\/\/|\/$|\.lock$|\/\.|\.$/.test(literal)) return 'branchPattern must make a valid Git branch name';
  return null;
};


export const profileArgument = (args = process.argv.slice(2)): string | undefined => {
  const index = args.indexOf('--profile');
  if (index === -1) return process.env.BOT_PROFILE;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error('--profile needs an absolute folder path');
  return value;
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Validate profiles before using their fields as paths, service labels, or worker instructions. */
export const validateProfile = (value: unknown): Profile => {
  if (!record(value) || value.version !== 1) throw new Error('profile.json needs version: 1');
  const object = (key: string): Record<string, unknown> => {
    const item = value[key];
    if (!record(item)) throw new Error(`profile.json needs ${key}`);
    return item;
  };
  const string = (obj: Record<string, unknown>, key: string): string => {
    const item = obj[key];
    if (typeof item !== 'string' || !item.trim() || /[\r\n\0]/.test(item)) throw new Error(`Invalid profile field: ${key}`);
    return item;
  };
  const strings = (item: unknown, label: string): string[] => {
    if (!Array.isArray(item) || item.some((v) => typeof v !== 'string' || !v.trim())) throw new Error(`Invalid ${label}`);
    return item as string[];
  };
  const bot = object('bot');
  const id = string(bot, 'id');
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(id)) throw new Error('Bot id must start with a letter and contain 1-48 lowercase letters, digits, or hyphens');
  string(bot, 'name');
  const owner = object('owner');
  string(owner, 'name');
  // Empty when the owner talks to the bot only on Telegram or Discord: the bot then runs without Slack.
  const slackUserId = owner.slackUserId;
  if (slackUserId !== '' && !/^[UW][A-Z0-9]+$/.test(string(owner, 'slackUserId'))) throw new Error('Invalid owner Slack member ID');
  if (!/^[\w-]+$/.test(string(owner, 'githubLogin'))) throw new Error('Invalid GitHub login');
  const project = object('project');
  if (!isAbsolute(string(project, 'path'))) throw new Error('Project path must be absolute');
  for (const key of ['remote', 'baseRef']) {
    if (string(project, key).startsWith('-')) throw new Error(`Invalid project ${key}`);
  }
  const repoName = (name: string): void => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`Invalid GitHub repository: ${name}`);
  };
  repoName(string(project, 'githubRepo'));
  if (strings(value.allowedUsers, 'allowedUsers').some((id) => !/^[UW][A-Z0-9]+$/.test(id))) throw new Error('Invalid allowed Slack member ID');
  if (value.messageTriggers !== undefined) {
    if (!Array.isArray(value.messageTriggers)) throw new Error('Invalid messageTriggers');
    const sources = new Set<string>();
    for (const trigger of value.messageTriggers) {
      if (!record(trigger)) throw new Error('Invalid message trigger');
      const channel = string(trigger, 'channel');
      if (!/^[CG][A-Z0-9]+$/.test(channel)) throw new Error('Invalid message trigger channel ID');
      for (const key of ['botId', 'userId']) {
        if (trigger[key] !== undefined && typeof trigger[key] !== 'string') throw new Error(`Invalid message trigger ${key}`);
      }
      const botId = (trigger.botId as string | undefined)?.trim() ?? '';
      const userId = (trigger.userId as string | undefined)?.trim() ?? '';
      if (botId && !/^B[A-Z0-9]+$/.test(botId)) throw new Error('Invalid message trigger bot ID');
      if (userId && !/^[UW][A-Z0-9]+$/.test(userId)) throw new Error('Invalid message trigger user ID');
      if (botId && userId) throw new Error('Message triggers can select either botId or userId, not both');
      if (typeof trigger.instructions !== 'string' || !trigger.instructions.trim() || trigger.instructions.length > 10_000 || trigger.instructions.includes('\0')) {
        throw new Error('Message trigger instructions must contain 1-10000 characters');
      }
      const source = `${channel}:${botId || userId || '*'}`;
      if (sources.has(source)) throw new Error(`Duplicate message trigger: ${source}`);
      sources.add(source);
    }
  }
  if (value.review !== undefined) {
    const review = object('review');
    if (!/^[CG][A-Z0-9]+$/.test(string(review, 'channel'))) throw new Error('Invalid review channel ID');
    const repos = strings(review.repositories, 'review.repositories');
    if (!repos.length) throw new Error('Review posting needs at least one allowed repository');
    repos.forEach(repoName);
  }
  if (value.repositories !== undefined) {
    if (!Array.isArray(value.repositories)) throw new Error('Invalid repositories');
    for (const repo of value.repositories) {
      if (!record(repo) || !isAbsolute(string(repo, 'path'))) throw new Error('Additional repository paths must be absolute');
      string(repo, 'name');
      if (string(repo, 'baseRef').startsWith('-')) throw new Error('Invalid additional repository baseRef');
      if (repo.githubRepo !== undefined) repoName(string(repo, 'githubRepo'));
    }
  }
  if (value.worker !== undefined) {
    const worker = object('worker');
    // Both become CLI arguments, so neither may read as a flag.
    if (string(worker, 'model').startsWith('-')) throw new Error('Invalid worker model');
    if (worker.provider !== undefined && string(worker, 'provider').startsWith('-')) throw new Error('Invalid worker provider');
  }
  if (value.serviceLabel !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/.test(string(value, 'serviceLabel'))) throw new Error('Invalid service label');
  if (value.t3Bin !== undefined && !isAbsolute(string(value, 't3Bin'))) throw new Error('t3Bin must be absolute');
  if (value.updates !== undefined) {
    const updates = object('updates');
    if (!isAbsolute(string(updates, 'source'))) throw new Error('updates.source must be an absolute path');
    // `ref` becomes a git argument, so it may not read as a flag.
    if (updates.ref !== undefined && string(updates, 'ref').startsWith('-')) throw new Error('Invalid updates.ref');
  }
  if (value.channels !== undefined) {
    const channels = object('channels');
    // A chat this release doesn't know (a newer one connected it) is kept and left alone, so a rollback still starts.
    if (channels.telegram !== undefined) {
      const telegram = channels.telegram;
      if (!record(telegram) || !record(telegram.bot)) throw new Error('channels.telegram needs its bot');
      if (!TELEGRAM_ID.test(string(telegram.bot, 'id'))) throw new Error('Invalid Telegram bot ID');
      if (!TELEGRAM_USERNAME.test(string(telegram.bot, 'username'))) throw new Error('Invalid Telegram bot username');
      if (telegram.ownerId !== undefined && !TELEGRAM_ID.test(string(telegram, 'ownerId'))) throw new Error('Invalid Telegram owner ID');
    }
    if (channels.discord !== undefined) {
      const discord = channels.discord;
      if (!record(discord) || !record(discord.bot)) throw new Error('channels.discord needs its bot');
      if (!SNOWFLAKE.test(string(discord.bot, 'id')) || !SNOWFLAKE.test(string(discord.bot, 'applicationId'))) throw new Error('Invalid Discord bot ID');
      if (!DISCORD_USERNAME.test(string(discord.bot, 'username'))) throw new Error('Invalid Discord bot username');
      if (discord.ownerId !== undefined && !SNOWFLAKE.test(string(discord, 'ownerId'))) throw new Error('Invalid Discord owner ID');
    }
    if (channels.clickup !== undefined) {
      const clickup = channels.clickup;
      if (!record(clickup) || !record(clickup.bot)) throw new Error('channels.clickup needs its member');
      if (!CLICKUP_USER.test(string(clickup.bot, 'id'))) throw new Error('Invalid ClickUp member ID');
      if (!CLICKUP_USERNAME.test(string(clickup.bot, 'username'))) throw new Error('Invalid ClickUp member name');
      if (!CLICKUP_ID.test(string(clickup, 'workspaceId'))) throw new Error('Invalid ClickUp workspace ID');
      if (clickup.ownerId !== undefined && !CLICKUP_USER.test(string(clickup, 'ownerId'))) throw new Error('Invalid ClickUp owner ID');
      if (clickup.ownerDm !== undefined && !CLICKUP_ID.test(string(clickup, 'ownerDm'))) throw new Error('Invalid ClickUp DM ID');
    }
  }
  if (value.knowledge !== undefined) {
    const knowledge = object('knowledge');
    if (knowledge.pull !== undefined && typeof knowledge.pull !== 'boolean') throw new Error('knowledge.pull must be true or false');
    if (knowledge.pullAboveChars !== undefined && !(Number.isSafeInteger(knowledge.pullAboveChars) && Number(knowledge.pullAboveChars) >= 0)) {
      throw new Error('knowledge.pullAboveChars must be a whole number of characters, 0 or more');
    }
  }
  if (value.branchPattern !== undefined) {
    const problem = branchPatternProblem(string(value, 'branchPattern'));
    if (problem) throw new Error(problem);
  }
  return value as unknown as Profile;
};

export { writeFileAtomic, type AtomicWriteIo } from './lib/atomic.ts';

export const PROFILE_FILE = 'profile.json';

/**
 * The only way to write a profile's `profile.json`. Validates first, so an invalid profile never reaches disk,
 * then writes atomically with owner-only permissions. Returns the validated profile.
 */
export const writeProfileFile = (profileDir: string, profile: unknown, options: { io?: AtomicWriteIo } = {}): Profile => {
  const valid = validateProfile(profile);
  writeFileAtomic(join(resolve(profileDir), PROFILE_FILE), JSON.stringify(valid, null, 2) + '\n', { mode: 0o600, ...options });
  return valid;
};

/** Read and validate a profile's `profile.json`. */
export const readProfileFile = (profileDir: string): Profile =>
  validateProfile(JSON.parse(readFileSync(join(resolve(profileDir), PROFILE_FILE), 'utf8')));

export interface Config {
  profileDir: string;
  profile: Profile;
  name: string;
  id: string;
  ownerName: string;
  owner: string;
  githubLogin: string;
  botToken: string;
  appToken: string;
  project: string;
  remote: string;
  baseRef: string;
  reviewChannel?: string;
  reviewRepos: string[];
  repositories: Repository[];
  workerProvider?: string;
  workerModel?: string;
  allowed: Set<string>;
  messageTriggers: MessageTrigger[];
  briefPath: string;
  knowledgeDir: string;
  statePath: string;
  t3Bin: string;
  serviceLabel: string;
  branchPattern: string;
  /** The Telegram bot, when the owner connected one. Its token is read on first use, like Slack's. */
  telegram?: TelegramChannel & { token: string };
  /** The Discord bot, when the owner connected one. Its token is read on first use. */
  discord?: DiscordChannel & { token: string };
  /** The ClickUp member, when the owner connected one. Its token is read on first use. */
  clickup?: ClickUpChannel & { token: string };
  /** Whether the bot is on Slack: the owner has a Slack member ID. A Telegram- or Discord-only bot has none. */
  slack: boolean;
}

/** Every bot runs from a profile. The code checkout holds no owner settings, brief, knowledge, or state. */
export const loadConfig = ({ profileDir = profileArgument(), env = process.env }: {
  profileDir?: string; env?: NodeJS.ProcessEnv;
} = {}): Config => {
  if (!profileDir) throw new Error('Select a bot profile with --profile /absolute/profile/folder or BOT_PROFILE. Run pnpm run setup to create one.');
  const directory = resolve(profileDir);
  // Tokens come from the profile (secrets.json and chat-secrets.json sources, or its .env), never from a checkout's .env.
  const values = { ...readEnv(join(directory, '.env')), ...env };
  const required = (key: string): string => {
    const value = values[key]?.trim();
    if (!value) throw new Error(`Missing ${key} in ${directory}/.env`);
    return value;
  };
  const profile = readProfileFile(directory);
  // A token comes from the process environment, then its source in secrets.json (Keychain or 1Password), then .env.
  // It is read on first use, so commands that never touch Slack (stop, status) never run `security` or `op`.
  const token = (key: 'SLACK_BOT_TOKEN' | 'SLACK_APP_TOKEN' | 'TELEGRAM_BOT_TOKEN' | 'DISCORD_BOT_TOKEN' | 'CLICKUP_API_TOKEN'): () => string => {
    let value: string | undefined;
    return () => (value ??= env[key]?.trim() || resolveConfiguredSecretSync(directory, key) || required(key));
  };
  const botToken = token('SLACK_BOT_TOKEN');
  const appToken = token('SLACK_APP_TOKEN');
  const owner = profile.owner.slackUserId;
  const repositories = profile.repositories ?? [];
  const telegram = profile.channels?.telegram;
  const telegramToken = token('TELEGRAM_BOT_TOKEN');
  const discord = profile.channels?.discord;
  const discordToken = token('DISCORD_BOT_TOKEN');
  const clickup = profile.channels?.clickup;
  const clickupToken = token('CLICKUP_API_TOKEN');
  return {
    profileDir: directory, profile,
    id: profile.bot.id, name: profile.bot.name,
    ownerName: profile.owner.name, owner, githubLogin: profile.owner.githubLogin,
    get botToken() { return botToken(); }, get appToken() { return appToken(); },
    project: profile.project.path, remote: profile.project.remote, baseRef: profile.project.baseRef,
    reviewChannel: profile.review?.channel, reviewRepos: profile.review?.repositories ?? [],
    repositories,
    workerProvider: profile.worker?.provider, workerModel: profile.worker?.model,
    allowed: new Set([...(owner ? [owner] : []), ...profile.allowedUsers]),
    messageTriggers: profile.messageTriggers ?? [],
    briefPath: join(directory, 'brief.md'), knowledgeDir: join(directory, 'knowledge'),
    statePath: join(directory, 'state.json'),
    t3Bin: profile.t3Bin ?? values.T3_BIN?.trim() ?? join(homedir(), '.t3/bin/t3'),
    serviceLabel: profile.serviceLabel ?? `dev.serra.${profile.bot.id}`,
    branchPattern: profile.branchPattern ?? DEFAULT_BRANCH_PATTERN,
    slack: owner !== '',
    ...(telegram ? { telegram: { ...telegram, get token() { return telegramToken(); } } } : {}),
    ...(discord ? { discord: { ...discord, get token() { return discordToken(); } } } : {}),
    ...(clickup ? { clickup: { ...clickup, get token() { return clickupToken(); } } } : {}),
  };
};
