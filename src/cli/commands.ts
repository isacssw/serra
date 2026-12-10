// The `serra` command's v1 commands (docs/cli.md). Each one parses its input and calls the engine's handlers, the same
// ones the Mac app calls; none writes a file itself. What the command must never do (answer approvals, edit the brief
// or policy, delete a profile or a channel) has no command here, and `REFUSED` says where to do it instead.
import { basename, resolve } from 'node:path';
import type { AgentBackendView } from '../agent/acp-agents.ts';
import type { ChannelTest, ProfileEntry } from '../api.ts';
import type { BotStatus, ChannelsView, JobSummary, SecretName } from '../contracts.ts';
import { defaultTokenSource } from '../secrets.ts';
import { SUGGESTION_TYPES } from '../knowledge-suggest.ts';
import type { EngineHandlers } from '../handlers/index.ts';

/** Stable exit codes: a caller may branch on them. */
export const EXIT = { ok: 0, failed: 1, usage: 2, needsUser: 3, noProfile: 4, notRunning: 5, refused: 6 } as const;
export type ErrorCode = 'failed' | 'usage' | 'needs_user' | 'no_profile' | 'not_running' | 'refused';
export const EXIT_FOR: Record<ErrorCode, number> = {
  failed: EXIT.failed, usage: EXIT.usage, needs_user: EXIT.needsUser, no_profile: EXIT.noProfile, not_running: EXIT.notRunning, refused: EXIT.refused,
};

/** A failure the caller can act on: what went wrong, and how to fix it. `data` is extra JSON, never a token. */
export class CliError extends Error {
  readonly code: ErrorCode;
  readonly fix: string;
  readonly data: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, fix: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.fix = fix;
    this.data = data;
  }
}

/** What a command answers: JSON fields, the lines a person reads, and the steps that come next. */
export interface Outcome { data: Record<string, unknown>; text: string[]; next?: string[] }

interface CommandContext {
  handlers: EngineHandlers;
  /** The profile folder the command acts on (checked before `run` for a command that needs one). */
  profileDir: string | null;
  positionals: string[];
  /** A flag's value; `true` for a flag without one. */
  flag(name: string): string | true | undefined;
  env: NodeJS.ProcessEnv;
  platform: string;
  /**
   * Beside the Serra app: a Mac, or a Linux desktop whose `serra` the app installed (it sets `SERRA_DESKTOP=1`). The
   * bot is managed as the app does. False on a server with no app.
   */
  desktop: boolean;
  /** Reads the whole of stdin. Refuses when stdin is a terminal: nothing here waits for typing. */
  readStdin(what: string): Promise<string>;
  /** Restarts the bot's service where the app can't (Linux: systemd). */
  restartService(profileDir: string): Promise<void>;
  /** Records a token read this run, so no output can carry it. */
  secret(value: string): void;
}

interface FlagSpec { value: boolean; help: string }

export interface CommandSpec {
  path: readonly string[];
  /** The positionals, as usage shows them. */
  args?: string;
  min?: number;
  max?: number;
  summary: string;
  details?: string[];
  flags?: Record<string, FlagSpec>;
  examples?: string[];
  /** Needs a profile (exit 4 without one). */
  profile: boolean;
  run(context: CommandContext): Promise<Outcome>;
}

const CHATS = ['slack', 'telegram', 'discord', 'clickup'] as const;
type Chat = typeof CHATS[number];
const CHAT_NAMES: Record<Chat, string> = { slack: 'Slack', telegram: 'Telegram', discord: 'Discord', clickup: 'ClickUp' };
const isChat = (value: string | undefined): value is Chat => CHATS.some((chat) => chat === value);

const chatArgument = (context: CommandContext): Chat => {
  const chat = context.positionals[0]?.toLowerCase();
  if (!isChat(chat)) throw new CliError('usage', `Name the channel: ${CHATS.join(', ')}.`, `Run \`serra ${chat === undefined ? 'channel list' : 'channel add telegram --help'}\` to see how.`);
  return chat;
};

// ---------------------------------------------------------------------------------------------------------------
// Shared views
// ---------------------------------------------------------------------------------------------------------------

/** One channel as `status` and `channel list` show it. Never a token: only where it is and whether it works. */
interface ChannelRow {
  chat: Chat;
  /** `off`: not set up. `needs-tokens`: Slack without its tokens. `pairing`: waiting for the owner. `ready`: set up. */
  state: 'off' | 'needs-tokens' | 'pairing' | 'ready';
  username: string | null;
  /** The running bot is connected to it now; null when the bot isn't running or doesn't say. */
  connected: boolean | null;
  /** How the owner pairs, while `pairing`: a link to open (Telegram) or a code to send. */
  pairing?: { link?: string; code?: string; invite?: string };
  /** The bot runs an older release that doesn't serve this chat yet. */
  paused?: boolean;
}

const connectedTo = (bot: BotStatus, chat: Chat): boolean | null =>
  bot.state === 'up' ? bot.chats?.find((each) => each.kind === chat)?.connected ?? (chat === 'slack' ? bot.slackConnected : null) : null;

const channelRows = async (handlers: EngineHandlers, bot: BotStatus): Promise<ChannelRow[]> => {
  const [view, secrets, profile] = await Promise.all([handlers.channels.status(), handlers.secrets.list(), handlers.settings.read()]);
  const slackTokens = secrets.filter((each) => each.name === 'SLACK_BOT_TOKEN' || each.name === 'SLACK_APP_TOKEN');
  const slack: ChannelRow = {
    chat: 'slack',
    state: profile.owner.slackUserId ? (slackTokens.length === 2 && slackTokens.every((each) => each.set) ? 'ready' : 'needs-tokens') : 'off',
    username: null,
    connected: profile.owner.slackUserId ? connectedTo(bot, 'slack') : null,
  };
  const row = (chat: Exclude<Chat, 'slack'>, entry: ChannelsView[Exclude<Chat, 'slack'>]): ChannelRow => {
    if (entry.state === 'off') return { chat, state: 'off', username: null, connected: null };
    const pairing = entry.state === 'pairing'
      ? { pairing: { ...('link' in entry ? { link: entry.link } : {}), ...('code' in entry ? { code: entry.code } : {}), ...('invite' in entry ? { invite: entry.invite } : {}) } }
      : {};
    return {
      chat, state: entry.state === 'paired' ? 'ready' : 'pairing', username: entry.username, connected: connectedTo(bot, chat),
      ...pairing, ...(entry.paused ? { paused: true } : {}),
    };
  };
  return [slack, row('telegram', view.telegram), row('discord', view.discord), row('clickup', view.clickup)];
};

/** What the owner does to pair, in one line. */
const pairingStep = (row: ChannelRow): string | null => {
  if (row.state !== 'pairing' || !row.pairing) return null;
  const name = CHAT_NAMES[row.chat];
  if (row.pairing.link) return `The owner opens ${row.pairing.link} in ${name} and presses Start. That pairs them with the bot.`;
  if (row.pairing.code) {
    const add = row.pairing.invite ? `adds the bot to a server with ${row.pairing.invite}, then ` : '';
    return `The owner ${add}sends the bot (@${row.username}) a direct message in ${name} with the code ${row.pairing.code}. That pairs them with the bot.`;
  }
  return null;
};

const rowLine = (row: ChannelRow): string => {
  const who = row.username ? ` @${row.username}` : '';
  const live = row.connected === null ? '' : row.connected ? ', connected' : ', not connected';
  const state = { off: 'not set up', 'needs-tokens': 'needs its tokens', pairing: 'waiting for the owner to pair', ready: 'ready' }[row.state];
  return `${CHAT_NAMES[row.chat].padEnd(9)} ${state}${who}${live}${row.paused ? ' (update the bot to serve it)' : ''}`;
};

const agentSummary = (view: AgentBackendView): { backend: 't3' | 'acp' | 'orca' | 'capy'; agent: string | null; name: string; model: string | null } => {
  if (view.backend === 't3') return { backend: 't3', agent: null, name: 'T3 Code', model: null };
  if (view.backend === 'capy') return { backend: 'capy', agent: null, name: 'Capy', model: view.capy.model };
  if (view.backend === 'orca') {
    const agent = view.orca.agent;
    return { backend: 'orca', agent, name: agent ? `Orca (${agent})` : 'Orca', model: view.orca.model };
  }
  const choice = view.agents.find((each) => each.id === view.agent);
  return { backend: 'acp', agent: view.agent, name: choice?.name ?? view.agent ?? 'ACP agent', model: (view.agent && view.models[view.agent]) || null };
};

const botSummary = (bot: BotStatus): Record<string, unknown> => bot.state === 'up'
  ? { running: true, pid: bot.pid, startedAt: bot.startedAt, needsYou: bot.counts.needsYou, jobsRunning: bot.counts.running }
  : { running: false };

const profileSummary = (entry: ProfileEntry): Record<string, unknown> => ({
  name: entry.name, folder: basename(entry.dir), ref: entry.ref, dir: entry.dir, active: entry.active, setupDone: entry.setupDone, agent: entry.agent,
});

/**
 * After a channel changes, the running bot restarts so it serves the change. Returns what happened, as a next step
 * when the caller has something to do.
 */
const applyToBot = async (context: CommandContext, dir: string): Promise<{ restarted: boolean; next: string[] }> => {
  const bot = await context.handlers.bot.status();
  if (bot.state !== 'up') return { restarted: false, next: ['Start the bot so it serves the channel: open the Serra app, or run `serra start`. `serra status` says when it is running.'] };
  try {
    if (context.desktop) await context.handlers.bot.restart();
    else await context.restartService(dir);
    return { restarted: true, next: [] };
  } catch {
    return { restarted: false, next: ['Restart the bot so it serves the channel: `serra restart` (or Restart in the Serra app).'] };
  }
};

/** A token from stdin (`--token-stdin`) or the environment variable `name`. Null when neither gives one. */
const tokenFrom = async (context: CommandContext, name: string): Promise<string | null> => {
  const value = context.flag('token-stdin') ? (await context.readStdin('the token')).trim() : context.env[name]?.trim() ?? '';
  if (!value) {
    if (context.flag('token-stdin')) throw new CliError('usage', 'Nothing came on stdin.', `Pipe the token in, like: pbpaste | serra channel add ... --token-stdin. Or set ${name}.`);
    return null;
  }
  context.secret(value);
  return value;
};

const TOKEN_FLAGS: Record<string, FlagSpec> = {
  'token-stdin': { value: false, help: 'Read the token from stdin (a 1Password op:// reference works too).' },
};

// ---------------------------------------------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------------------------------------------

const status: CommandSpec = {
  path: ['status'],
  summary: 'Whether the bot is running, the profile in use, its channels and its agent.',
  max: 0,
  profile: false,
  examples: ['serra status', 'serra status --json'],
  async run({ handlers, profileDir }) {
    if (!profileDir) {
      return {
        data: { running: false, profile: null, channels: [], agent: null },
        text: ['Serra has no profile in use.'],
        next: ['Set up a bot in the Serra app (or `pnpm run setup` on a server), or pick one: `serra profile list`, then `serra profile use <name>`.'],
      };
    }
    const bot = await handlers.bot.status();
    const [profiles, rows, agent] = await Promise.all([handlers.profiles.list(), channelRows(handlers, bot), handlers.meetings.agentBackend()]);
    const entry = profiles.profiles.find((each) => resolve(each.dir) === resolve(profileDir));
    const summary = agentSummary(agent);
    const next = rows.map(pairingStep).filter((step): step is string => step !== null);
    if (bot.state !== 'up') next.unshift('Start the bot: open the Serra app, or run `serra start`.');
    return {
      data: { ...botSummary(bot), profile: entry ? profileSummary(entry) : { dir: profileDir }, channels: rows, agent: summary },
      text: [
        `Bot:      ${bot.state === 'up' ? `running (pid ${bot.pid}, ${bot.counts.running} job${bot.counts.running === 1 ? '' : 's'} running, ${bot.counts.needsYou} waiting for you)` : 'not running'}`,
        `Profile:  ${entry ? `${entry.name} (${basename(entry.dir)})` : profileDir}`,
        `Agent:    ${summary.name}${summary.model ? `, ${summary.model}` : ''}`,
        'Channels:',
        ...rows.map((row) => `  ${rowLine(row)}`),
      ],
      next,
    };
  },
};

const profileList: CommandSpec = {
  path: ['profile', 'list'],
  summary: 'The bot profiles on this computer, and which one is in use.',
  max: 0,
  profile: false,
  examples: ['serra profile list --json'],
  async run({ handlers }) {
    const view = await handlers.profiles.list();
    const rows = view.profiles.map(profileSummary);
    return {
      data: { profiles: rows },
      text: view.profiles.length === 0
        ? ['No profiles yet.']
        : view.profiles.map((entry) => `${entry.active ? '*' : ' '} ${basename(entry.dir).padEnd(20)} ${entry.name}${entry.setupDone ? '' : ' (setup not finished)'}`),
      ...(view.profiles.length === 0 ? { next: ['Set up a bot in the Serra app (or `pnpm run setup` on a server).'] } : {}),
    };
  },
};

const profileUse: CommandSpec = {
  path: ['profile', 'use'],
  args: '<name>',
  min: 1,
  max: 1,
  summary: 'Use this profile from now on, here and in the Serra app. <name> is its folder or bot name, as `profile list` shows.',
  profile: false,
  examples: ['serra profile use friday'],
  async run({ handlers, positionals }) {
    const wanted = positionals[0]!;
    const view = await handlers.profiles.list();
    const lower = wanted.toLowerCase();
    const matches = view.profiles.filter((entry) => entry.ref === wanted || basename(entry.dir).toLowerCase() === lower
      || entry.name.toLowerCase() === lower || resolve(entry.dir) === resolve(wanted));
    if (matches.length !== 1) {
      const names = view.profiles.map((entry) => basename(entry.dir));
      throw new CliError('usage', matches.length === 0 ? 'No profile has that name.' : 'More than one profile has that name.',
        names.length ? `Use one of: ${names.join(', ')}.` : 'Set up a bot in the Serra app first.', { profiles: names });
    }
    const target = matches[0]!;
    const after = await handlers.profiles.switch(target.ref);
    const now = after.profiles.find((entry) => entry.ref === target.ref) ?? target;
    return { data: { profile: profileSummary({ ...now, active: true }) }, text: [`Using ${now.name} (${basename(now.dir)}).`] };
  },
};

const channelList: CommandSpec = {
  path: ['channel', 'list'],
  summary: 'Each chat the bot can serve (Slack, Telegram, Discord, ClickUp): set up, waiting to pair, or ready.',
  max: 0,
  profile: true,
  examples: ['serra channel list --json'],
  async run({ handlers }) {
    const bot = await handlers.bot.status();
    const rows = await channelRows(handlers, bot);
    return { data: { running: bot.state === 'up', channels: rows }, text: rows.map(rowLine), next: rows.map(pairingStep).filter((step): step is string => step !== null) };
  },
};

const MANUAL: Record<Exclude<Chat, 'slack'>, { env: string; steps: string[] }> = {
  telegram: {
    env: 'TELEGRAM_BOT_TOKEN',
    steps: [
      'In Telegram, open @BotFather, send /newbot and follow its steps. It answers with the bot’s token.',
      'Give Serra the token without typing it into a command: `pbpaste | serra channel add telegram --token-stdin`, or set TELEGRAM_BOT_TOKEN.',
    ],
  },
  discord: {
    env: 'DISCORD_BOT_TOKEN',
    steps: [
      'In the Discord Developer Portal (https://discord.com/developers/applications), create an application and open Bot.',
      'Turn on Message Content Intent, then Reset Token and copy it.',
      'Give Serra the token without typing it into a command: `pbpaste | serra channel add discord --token-stdin`, or set DISCORD_BOT_TOKEN.',
    ],
  },
  clickup: {
    env: 'CLICKUP_API_TOKEN',
    steps: [
      'In ClickUp, invite a member for Serra to your workspace and sign in as it.',
      'In that member’s Settings › Apps, generate an API token and copy it.',
      'Give Serra the token without typing it into a command: `pbpaste | serra channel add clickup --token-stdin`, or set CLICKUP_API_TOKEN.',
    ],
  },
};

const SLACK_TOKENS: SecretName[] = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'];

/** Slack's two tokens: from stdin as `NAME=value` lines (`--token-stdin`), or from the environment. */
const slackTokens = async (context: CommandContext): Promise<Partial<Record<SecretName, string>>> => {
  const found: Partial<Record<SecretName, string>> = {};
  if (context.flag('token-stdin')) {
    for (const line of (await context.readStdin('the tokens')).split('\n')) {
      const match = /^\s*(SLACK_BOT_TOKEN|SLACK_APP_TOKEN)\s*=\s*(\S+)\s*$/.exec(line);
      if (match) found[match[1] === 'SLACK_BOT_TOKEN' ? 'SLACK_BOT_TOKEN' : 'SLACK_APP_TOKEN'] = match[2]!;
    }
    if (Object.keys(found).length === 0) {
      throw new CliError('usage', 'No Slack token came on stdin.', 'Send one line per token: SLACK_BOT_TOKEN=xoxb-… and SLACK_APP_TOKEN=xapp-….');
    }
  } else {
    for (const name of SLACK_TOKENS) { const value = context.env[name]?.trim(); if (value) found[name] = value; }
  }
  for (const value of Object.values(found)) context.secret(value);
  return found;
};

const addSlack = async (context: CommandContext, dir: string): Promise<Outcome> => {
  const { handlers } = context;
  const profile = await handlers.settings.read();
  if (!profile.owner.slackUserId) {
    throw new CliError('needs_user', 'This bot was set up without Slack.', 'Set up Slack for it in the Serra app (Settings › Channels), or make a new profile for Slack.');
  }
  const tokens = await slackTokens(context);
  if (Object.keys(tokens).length === 0) {
    const manifest = await handlers.setup.manifest();
    throw new CliError('needs_user', 'Slack needs an app that only the owner can create.', 'Do the steps in `next`, then run this again with the tokens.', {
      next: [
        `Open ${manifest.createUrl} while signed in to Slack, pick the workspace and create the app.`,
        'Install it to the workspace, then copy the Bot User OAuth Token (xoxb-…) from OAuth & Permissions.',
        'Under Basic Information › App-Level Tokens, generate one with the connections:write scope (xapp-…).',
        'Give Serra both without typing them into a command: put SLACK_BOT_TOKEN=… and SLACK_APP_TOKEN=… on two lines in a file only you can read, then `serra channel add slack --token-stdin < that-file`. Or set both environment variables.',
      ],
    });
  }
  const checked: { name: SecretName; ok: boolean; error: string | null }[] = [];
  for (const name of SLACK_TOKENS) {
    const value = tokens[name];
    if (!value) continue;
    try {
      await handlers.secrets.setSource(name, defaultTokenSource(profile, name, context.platform), value);
      const result = await handlers.secrets.check(name);
      checked.push({ name, ok: !result.error, error: result.error });
    } catch (error) {
      checked.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const failed = checked.filter((each) => !each.ok);
  if (failed.length) {
    throw new CliError('failed', `Slack didn’t accept ${failed.map((each) => each.name).join(' and ')}: ${failed.map((each) => each.error).join('; ')}`,
      'Copy the token again from the Slack app’s pages and run this again.', { tokens: checked });
  }
  const missing = SLACK_TOKENS.filter((name) => !tokens[name]);
  const applied = missing.length ? { restarted: false, next: [] } : await applyToBot(context, dir);
  return {
    data: { chat: 'slack', tokens: checked, restarted: applied.restarted },
    text: [`Slack: ${checked.map((each) => each.name).join(' and ')} kept and checked.${applied.restarted ? ' The bot restarted to use them.' : ''}`],
    next: [...missing.map((name) => `Slack still needs ${name}: run this again with it.`), ...applied.next,
      'Invite the bot to a channel in Slack (/invite @bot), then run `serra channel test slack` once the owner has sent the bot a direct message.'],
  };
};

const channelAdd: CommandSpec = {
  path: ['channel', 'add'],
  args: '<slack|telegram|discord|clickup>',
  min: 1,
  max: 1,
  summary: 'Connect a chat to the bot: checks the token, keeps it (Keychain on a Mac, the profile .env on Linux) and restarts the bot. Says what only a person can do.',
  details: [
    'Without a token it changes nothing, exits 3 and lists the steps a person must do by hand (create the bot or app, copy the token).',
    'Tokens come from stdin (--token-stdin) or an environment variable: TELEGRAM_BOT_TOKEN, DISCORD_BOT_TOKEN, CLICKUP_API_TOKEN, or SLACK_BOT_TOKEN and SLACK_APP_TOKEN (on stdin as NAME=value lines).',
    'After it, the owner pairs with the bot in the chat (the `next` steps), then `serra channel test <chat>` sends a test message.',
  ],
  flags: { ...TOKEN_FLAGS, workspace: { value: true, help: 'ClickUp only: the workspace ID, when the member is in several.' } },
  profile: true,
  examples: [
    'pbpaste | serra channel add telegram --token-stdin',
    'TELEGRAM_BOT_TOKEN=… is set: serra channel add telegram --json',
    'serra channel add slack --token-stdin < slack-tokens.env',
  ],
  async run(context) {
    const chat = chatArgument(context);
    const dir = context.profileDir!;
    if (chat === 'slack') return addSlack(context, dir);
    const manual = MANUAL[chat];
    const token = await tokenFrom(context, manual.env);
    if (!token) {
      throw new CliError('needs_user', `${CHAT_NAMES[chat]} needs a bot token that only a person can create.`, 'Do the steps in `next`, then run this again with the token.', { next: manual.steps });
    }
    const { handlers } = context;
    let view: ChannelsView;
    try {
      if (chat === 'telegram') view = await handlers.channels.connectTelegram(token);
      else if (chat === 'discord') view = await handlers.channels.connectDiscord(token);
      else {
        const workspace = context.flag('workspace');
        view = await handlers.channels.connectClickUp(token, typeof workspace === 'string' ? workspace : undefined);
      }
    } catch (error) {
      throw new CliError('failed', error instanceof Error ? error.message : String(error), `Fix that, then run \`serra channel add ${chat}\` again.`);
    }
    if (chat === 'clickup' && view.clickup.state === 'off' && view.clickup.workspaces?.length) {
      throw new CliError('needs_user', 'That ClickUp member is in several workspaces. Nothing was saved.', 'Run this again with --workspace <id>, one of `workspaces`.', { workspaces: view.clickup.workspaces });
    }
    const applied = await applyToBot(context, dir);
    const bot = await handlers.bot.status();
    const row = (await channelRows(handlers, bot)).find((each) => each.chat === chat)!;
    const pair = pairingStep(row);
    return {
      data: { chat, channel: row, restarted: applied.restarted },
      text: [`${CHAT_NAMES[chat]}: connected @${row.username ?? '?'}.${applied.restarted ? ' The bot restarted to serve it.' : ''}`],
      next: [...applied.next, ...(pair ? [pair] : []), `Then send a test message: \`serra channel test ${chat}\`.`],
    };
  },
};

const channelTest: CommandSpec = {
  path: ['channel', 'test'],
  args: '<slack|telegram|discord|clickup>',
  min: 1,
  max: 1,
  summary: 'Has the running bot send the owner a test message in that chat, in their own conversation with the bot.',
  details: ['Exits 5 when the bot isn’t running, and 3 while the owner hasn’t paired yet (with the pairing step in `next`).'],
  profile: true,
  examples: ['serra channel test telegram --json'],
  async run(context) {
    const chat = chatArgument(context);
    const { handlers } = context;
    const bot = await handlers.bot.status();
    if (bot.state !== 'up') throw new CliError('not_running', 'The bot isn’t running, so it can’t send a test message.', 'Start it (open the Serra app, or `serra start`), then test again.');
    const row = (await channelRows(handlers, bot)).find((each) => each.chat === chat)!;
    if (row.state === 'off' || row.state === 'needs-tokens') throw new CliError('needs_user', `${CHAT_NAMES[chat]} isn’t set up for this bot.`, `Run \`serra channel add ${chat}\` first.`);
    if (row.state === 'pairing') {
      const step = pairingStep(row);
      throw new CliError('needs_user', `The owner hasn’t paired with the bot on ${CHAT_NAMES[chat]} yet.`, 'Do the step in `next`, then test again.', { next: step ? [step] : [] });
    }
    let sent: ChannelTest;
    try { sent = await handlers.channels.test(chat); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/isn’t running/.test(message)) throw new CliError('not_running', message, 'Start the bot, then test again.');
      if (/paired|direct message|isn’t serving/.test(message)) throw new CliError('needs_user', message, 'Do that, then test again.');
      throw new CliError('failed', message, 'Check `serra status`, then test again.');
    }
    return { data: { ...sent }, text: [`Sent a test message to the owner on ${CHAT_NAMES[chat]}${row.username ? ` from @${row.username}` : ''}.`] };
  },
};

const agentList: CommandSpec = {
  path: ['agent', 'list'],
  summary: 'The coding agent new work uses, and the ones this computer can use instead.',
  max: 0,
  profile: true,
  examples: ['serra agent list --json'],
  async run({ handlers }) {
    const view = await handlers.meetings.agentBackend();
    const current = agentSummary(view);
    const choices = [
      { id: 't3', name: 'T3 Code', installed: true, current: view.backend === 't3' },
      ...(view.orca.supported ? [{ id: 'orca', name: 'Orca', installed: view.orca.installed, current: view.backend === 'orca' }] : []),
      // Capy runs in its cloud: "installed" means Serra has its API key.
      { id: 'capy', name: 'Capy', installed: view.capy.key !== null, current: view.backend === 'capy' },
      ...view.agents.filter((each) => !each.host).map((each) => ({ id: each.id, name: each.name, installed: each.installed, current: view.backend === 'acp' && view.agent === each.id })),
    ];
    return {
      data: { current, agents: choices },
      text: choices.map((each) => `${each.current ? '*' : ' '} ${each.id.padEnd(14)} ${each.name}${each.installed ? '' : each.id === 'capy' ? ' (no API key)' : ' (not installed)'}`),
    };
  },
};

const agentSet: CommandSpec = {
  path: ['agent', 'set'],
  args: '<backend>',
  min: 1,
  max: 1,
  summary: 'Pick the coding agent new work uses: `t3`, `orca`, `capy`, or an installed agent’s ID from `agent list`. Work already running keeps its agent.',
  details: [
    'Capy runs each job as a thread in its cloud, on the Capy project that holds the job’s GitHub repo. Its API key comes from stdin (--key-stdin) or CAPY_API_KEY, and is kept in the Keychain (the profile’s .env off macOS); an op:// reference works too.',
  ],
  flags: {
    model: { value: true, help: 'The model the agent uses, when it offers a choice.' },
    agent: { value: true, help: 'Orca only: the inner coding agent ID (like claude, codex or cursor).' },
    effort: { value: true, help: 'Orca only: the reasoning effort passed with --model.' },
    project: { value: true, help: 'Capy only: the project id jobs run in. Empty matches the job’s repository.' },
    dock: { value: true, help: 'Capy only: a Dock id, to run threads on your own machine.' },
    'key-stdin': { value: false, help: 'Capy only: read the API key (or an op:// reference) from stdin.' },
  },
  profile: true,
  examples: [
    'serra agent set t3', 'serra agent set claude --model sonnet', 'serra agent set orca --agent claude --model claude-sonnet-4-5',
    'pbpaste | serra agent set capy --key-stdin',
  ],
  async run(context) {
    const { handlers, positionals, flag } = context;
    const wanted = positionals[0]!.toLowerCase();
    const model = flag('model');
    const innerAgent = flag('agent');
    const effort = flag('effort');
    const project = flag('project');
    const dock = flag('dock');
    if ((innerAgent !== undefined || effort !== undefined) && wanted !== 'orca') {
      throw new CliError('usage', '--agent and --effort apply only to Orca.', 'Use `serra agent set orca --agent <id> [--model <model>] [--effort <level>]`.');
    }
    if ((project !== undefined || dock !== undefined || flag('key-stdin') !== undefined) && wanted !== 'capy') {
      throw new CliError('usage', '--project, --dock and --key-stdin apply only to Capy.', 'Use `serra agent set capy [--project <id>] [--model <id>] [--dock <id>] [--key-stdin]`.');
    }
    const view = await handlers.meetings.agentBackend();
    if (wanted === 'orca' && typeof effort === 'string') {
      // Orca's CLI refuses --effort without --model; refuse it here rather than saving an effort that can never apply.
      const hasModel = typeof model === 'string' ? model.trim().length > 0 : Boolean(view.orca.model);
      if (!hasModel) throw new CliError('usage', '--effort needs a model.', 'Pass --model <id> with --effort.');
    }
    let next: AgentBackendView;
    try {
      if (wanted === 't3') next = await handlers.meetings.setAgentBackend({ backend: 't3' });
      else if (wanted === 'capy') {
        // A key on stdin always replaces the saved one; CAPY_API_KEY only fills in a missing one.
        const key = flag('key-stdin')
          ? (await context.readStdin('the Capy API key')).trim()
          : view.capy.key === null ? context.env.CAPY_API_KEY?.trim() ?? '' : '';
        if (flag('key-stdin') && !key) throw new CliError('usage', 'Nothing came on stdin.', 'Pipe the key in, like: pbpaste | serra agent set capy --key-stdin. Or set CAPY_API_KEY.');
        if (key) {
          context.secret(key);
          await handlers.meetings.saveCapyKey(key);
        } else if (view.capy.key === null) {
          throw new CliError('needs_user', 'Capy needs an API key first.', 'Make one in Capy › Settings › API, then: pbpaste | serra agent set capy --key-stdin');
        }
        const capy = {
          ...(typeof project === 'string' ? { project } : {}),
          ...(typeof model === 'string' ? { model } : {}),
          ...(typeof dock === 'string' ? { dock } : {}),
        };
        next = await handlers.meetings.setAgentBackend({ backend: 'capy', ...(Object.keys(capy).length ? { capy } : {}) });
      } else if (wanted === 'orca') {
        if (!view.orca.supported) throw new CliError('needs_user', 'Orca is only supported on macOS today.', 'Pick t3 or another installed agent from `serra agent list`.');
        if (!view.orca.installed) throw new CliError('needs_user', 'Orca isn’t installed on this Mac.', 'Install Orca, then run this again.');
        const hasOrcaFlags = typeof innerAgent === 'string' || typeof model === 'string' || typeof effort === 'string';
        const orca = hasOrcaFlags ? {
          ...(typeof innerAgent === 'string' ? { agent: innerAgent } : {}),
          ...(typeof model === 'string' ? { model } : {}),
          ...(typeof effort === 'string' ? { effort } : {}),
          // Clearing the model also clears the effort that was saved for it.
          ...(typeof model === 'string' && !model.trim() && typeof effort !== 'string' ? { effort: '' } : {}),
        } : undefined;
        next = await handlers.meetings.setAgentBackend({ backend: 'orca', ...(orca ? { orca } : {}) });
      } else {
        const choice = view.agents.find((each) => each.id === wanted && !each.host);
        if (!choice) throw new CliError('usage', 'No agent has that ID.', `Use t3 or one of: ${[...(view.orca.supported ? ['orca'] : []), 'capy', ...view.agents.filter((each) => !each.host).map((each) => each.id)].join(', ')}.`);
        if (!choice.installed) throw new CliError('needs_user', `${choice.name} isn’t installed on this computer.`, `Install it (${choice.command}), then run this again.`);
        next = await handlers.meetings.setAgentBackend({ backend: 'acp', agent: choice.id, ...(typeof model === 'string' ? { model } : {}) });
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError('failed', error instanceof Error ? error.message : String(error), 'Check `serra agent list`, then try again.');
    }
    const current = agentSummary(next);
    return { data: { current }, text: [`New work uses ${current.name}${current.model ? `, ${current.model}` : ''}.`] };
  },
};

const knowledgeList: CommandSpec = {
  path: ['knowledge', 'list'],
  summary: 'The bot’s knowledge pages. --waiting lists the suggestions waiting for the owner’s approval in the app instead.',
  flags: { waiting: { value: false, help: 'List proposals waiting in the app’s approval queue.' } },
  max: 0,
  profile: true,
  examples: ['serra knowledge list --json', 'serra knowledge list --waiting'],
  async run({ handlers, flag }) {
    if (flag('waiting')) {
      const proposals = await handlers.proposals.list();
      return {
        data: { waiting: proposals.map((each) => ({ id: each.path, description: each.description ?? null, target: each.target, date: each.date })) },
        text: proposals.length ? proposals.map((each) => `${each.path}${each.description ? `  ${each.description}` : ''}`) : ['Nothing waiting for approval.'],
      };
    }
    const pages = await handlers.pages.list();
    return {
      data: { pages: pages.map((page) => ({ path: page.path, title: page.title ?? null, type: page.type ?? null, description: page.description ?? null, verified: page.verified })) },
      text: pages.length ? pages.map((page) => `${page.path}${page.description ? `  ${page.description}` : ''}`) : ['No knowledge pages yet.'],
    };
  },
};

const knowledgeSearch: CommandSpec = {
  path: ['knowledge', 'search'],
  args: '<query>',
  min: 1,
  summary: 'Pages that hold every word of the query, best first, with the lines that match.',
  profile: true,
  examples: ['serra knowledge search deploy friday', 'serra knowledge search "code review" --json'],
  async run({ handlers, positionals }) {
    const hits = await handlers.pages.search(positionals.join(' '));
    return {
      data: { hits },
      text: hits.length ? hits.flatMap((hit) => [`${hit.path}${hit.description ? `  ${hit.description}` : ''}`, ...hit.lines.map((line) => `    ${line}`)]) : ['No page matches.'],
    };
  },
};

const knowledgeSuggest: CommandSpec = {
  path: ['knowledge', 'suggest'],
  summary: 'Suggest a knowledge page. It waits in the Serra app’s approval queue (Knowledge › Proposals) and becomes knowledge only when the owner approves it there.',
  flags: {
    title: { value: true, help: 'The page’s title (required).' },
    description: { value: true, help: 'One sentence: when the page matters (required).' },
    text: { value: true, help: 'The page’s text. Or --text-stdin.' },
    'text-stdin': { value: false, help: 'Read the page’s text from stdin.' },
    type: { value: true, help: `The kind of page: ${SUGGESTION_TYPES.join(', ')} (default preference).` },
    target: { value: true, help: 'The page it replaces, or where a new page goes (its folder and file name), like owner/role.md.' },
  },
  max: 0,
  profile: true,
  examples: [
    'serra knowledge suggest --title "Deploys" --description "When to deploy" --text "Deploy on weekdays before 4pm."',
    'serra knowledge suggest --title "Code review" --description "How reviews work" --type rule --text-stdin < review.md',
  ],
  async run({ handlers, flag, readStdin }) {
    const text = flag('text-stdin') ? await readStdin('the page’s text') : flag('text');
    const value = (name: string): string | undefined => { const got = flag(name); return typeof got === 'string' ? got : undefined; };
    if (!value('title') || !value('description') || typeof text !== 'string') {
      throw new CliError('usage', 'A suggestion needs --title, --description and its text (--text or --text-stdin).', 'Run `serra knowledge suggest --help` for an example.');
    }
    const type = SUGGESTION_TYPES.find((each) => each === (value('type') ?? 'preference'));
    if (!type) throw new CliError('usage', `The type must be one of: ${SUGGESTION_TYPES.join(', ')}.`, 'Pick one of those with --type.');
    let path: string;
    try {
      ({ path } = await handlers.proposals.suggest({
        title: value('title')!, description: value('description')!, body: text,
        type, ...(value('target') ? { target: value('target')! } : {}),
      }));
    } catch (error) { throw new CliError('usage', error instanceof Error ? error.message : String(error), 'Fix that, then suggest again.'); }
    return {
      data: { id: path, waiting: true },
      text: [`Suggested ${path}. It waits for the owner in the Serra app (Knowledge › Proposals).`],
      next: ['The owner approves or discards it in the Serra app. The serra command can’t approve it.'],
    };
  },
};

const jobRow = (job: JobSummary): Record<string, unknown> => ({
  id: job.key, group: job.group, title: job.title, requester: job.requesterName ?? job.requester, channel: job.channelName ?? job.channel,
  createdAt: job.createdAt, lastActivityAt: job.lastActivityAt, ...(job.ownerQuestion ? { ownerQuestion: job.ownerQuestion } : {}), links: job.links,
});

const GROUPS = ['needs-you', 'running', 'done'] as const;

const jobsList: CommandSpec = {
  path: ['jobs', 'list'],
  summary: 'Jobs that need the owner, are running, or finished today.',
  flags: { group: { value: true, help: `Only one group: ${GROUPS.join(', ')}.` } },
  max: 0,
  profile: true,
  examples: ['serra jobs list --json', 'serra jobs list --group needs-you'],
  async run({ handlers, flag }) {
    const group = flag('group');
    if (group !== undefined && !GROUPS.some((each) => each === group)) throw new CliError('usage', 'No group has that name.', `Use one of: ${GROUPS.join(', ')}.`);
    const jobs = (await handlers.jobs.list()).filter((job) => group === undefined || job.group === group);
    return {
      data: { jobs: jobs.map(jobRow) },
      text: jobs.length ? jobs.map((job) => `${job.group.padEnd(9)} ${job.key}  ${job.title}`) : ['No jobs.'],
    };
  },
};

const jobsShow: CommandSpec = {
  path: ['jobs', 'show'],
  args: '<id>',
  min: 1,
  max: 1,
  summary: 'One job: its title, who asked, where, when, what it waits on and its links. <id> is from `jobs list`.',
  profile: true,
  examples: ['serra jobs show C0123456789:1764700000.000100 --json'],
  async run({ handlers, positionals }) {
    const id = positionals[0]!;
    const job = (await handlers.jobs.list()).find((each) => each.key === id);
    if (!job) throw new CliError('usage', 'No job has that ID.', 'Run `serra jobs list` for the IDs. Jobs from before today that finished aren’t listed.');
    const row = jobRow(job);
    return {
      data: { job: row },
      text: [
        job.title, `ID:        ${job.key}`, `Group:     ${job.group}`, `Asked by:  ${String(row.requester)} in ${String(row.channel)}`,
        `Started:   ${job.createdAt}`, `Last seen: ${job.lastActivityAt}`,
        ...(job.ownerQuestion ? [`Waits on:  ${job.ownerQuestion}`] : []),
        ...Object.entries(job.links).map(([name, link]) => `${(name.toUpperCase() + ':').padEnd(10)} ${link}`),
      ],
    };
  },
};

export const COMMANDS: readonly CommandSpec[] = [
  status, profileList, profileUse, channelList, channelAdd, channelTest, agentList, agentSet, knowledgeList, knowledgeSearch, knowledgeSuggest, jobsList, jobsShow,
];

/** The `pnpm bot` commands `serra` also runs, for servers: the service, releases and the server itself. */
export const PASSTHROUGH = ['start', 'stop', 'restart', 'prepare', 'activate', 'rollback', 'releases', 'secrets', 'tools', 'server'] as const;

const IN_APP_APPROVALS = 'Approvals stay with the owner: approve or discard proposals in the Serra app (Knowledge › Proposals), and answer a job’s questions in the app or the chat.';
const IN_APP_BRIEF = 'The brief and policy are the owner’s to change, in the Serra app (Settings › Brief and policy).';
const IN_APP_DELETE = 'Removing a profile or a channel is done in the Serra app (Settings › Profiles, Settings › Channels), where it asks the owner first.';
const NOT_V1 = 'Starting or answering jobs isn’t something the serra command does. Ask the bot in the chat, or use New task in the Serra app.';

/** Commands the CLI refuses on purpose, by their first words, and where to do it instead. Matched before anything else. */
export const REFUSED: readonly { path: readonly string[]; why: string }[] = [
  ...['approve', 'reject', 'promote', 'merge', 'discard', 'undo', 'answer', 'proposals'].map((word) => ({ path: [word], why: IN_APP_APPROVALS })),
  ...['approve', 'reject', 'promote', 'merge', 'discard', 'undo', 'answer'].flatMap((word) => [
    { path: ['knowledge', word], why: IN_APP_APPROVALS }, { path: ['jobs', word], why: IN_APP_APPROVALS },
  ]),
  ...['brief', 'policy'].map((word) => ({ path: [word], why: IN_APP_BRIEF })),
  ...['delete', 'remove', 'rm', 'disconnect'].flatMap((word) => [
    { path: [word], why: IN_APP_DELETE }, { path: ['profile', word], why: IN_APP_DELETE }, { path: ['channel', word], why: IN_APP_DELETE },
    { path: ['knowledge', word], why: IN_APP_DELETE }, { path: ['agent', word], why: IN_APP_DELETE },
  ]),
  ...['settings', 'people', 'cleanup'].map((word) => ({ path: [word], why: 'That changes the bot’s settings outside v1 of the serra command. Use the Serra app (Settings).' })),
  ...['task', 'interview'].map((word) => ({ path: [word], why: NOT_V1 })),
  ...['start', 'reply', 'run'].map((word) => ({ path: ['jobs', word], why: NOT_V1 })),
];
