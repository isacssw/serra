// Channels (SB-5): Telegram beside Slack. Connecting checks the bot token with Telegram (`getMe`), keeps it the way
// every token is kept (`secrets.ts`: the Keychain, or a 1Password reference), and writes `channels.telegram` to the
// profile. The owner then pairs by opening the bot with a one-time code (`src/telegram/pairing.ts`). The token never
// comes back to the window, and no error carries it.
//
// Discord the same way: the token is checked with Discord (`/users/@me`, and `/applications/@me` for the Message
// Content intent, which must be on), kept like Telegram's, and `channels.discord` names the bot. The owner adds the bot
// to a server with the invite link and DMs it the one-time code (`src/chat/pairing.ts`).
//
// ClickUp has no bots: the token is the personal API token of a ClickUp member the owner made for Serra. It is checked
// with ClickUp (`/v2/user`, `/v2/team`), kept like the others, and `channels.clickup` names the member and the
// workspace whose chat it reads. A token that reaches several workspaces needs one chosen first: nothing is saved
// until then. The owner then DMs the member the one-time code in ClickUp.
import { readProfileFile } from '../config.ts';
import type { ChannelsView, ClickUpView, DiscordView, SecretName, SecretSource } from '../contracts.ts';
import { clickUpWhoAmI, type ClickUpMember } from '../clickup/api.ts';
import { forgetPolling } from '../clickup/poller.ts';
import type { Handlers } from '../api.ts';
import {
  checkSecret, checkShape, defaultKeychainSource, discordWhoAmI, resolveConfiguredSecretSync, scrub, setSecret, telegramGetMe,
  type DiscordBot, type SecretOptions, type TelegramBot,
} from '../secrets.ts';
import { chatPairingCode, clearChatPairing, updateChannel } from '../chat/pairing.ts';
import { clearPairing, pairingCode, updateTelegramChannel } from '../telegram/pairing.ts';
import { isRecord } from '../lib/guards.ts';
import { installedRelease, needsNewerBot, releaseLacks } from '../older-release.ts';
import type { CoreContext } from './context.ts';

const TOKEN = 'TELEGRAM_BOT_TOKEN';
const DISCORD_TOKEN = 'DISCORD_BOT_TOKEN';
const CLICKUP_TOKEN = 'CLICKUP_API_TOKEN';
/**
 * What the bot may do in a server, and nothing more (no Administrator): view channels, send messages and send them in
 * threads, start public threads, attach files, read message history, add reactions. Scope `bot` only: no slash commands.
 */
export const DISCORD_PERMISSIONS = '309237746752';

/** The link that adds the bot to a server the owner picks. */
export const discordInvite = (applicationId: string): string =>
  `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot&permissions=${DISCORD_PERMISSIONS}`;

export interface ChannelsHandlerOptions extends SecretOptions {
  /** Telegram's `getMe` for a token. Tests answer it themselves. */
  getMe?: (token: string) => Promise<TelegramBot>;
  /** Discord's answer about a token. Tests answer it themselves. */
  whoAmI?: (token: string) => Promise<DiscordBot>;
  /** ClickUp's answer about a token. Tests answer it themselves. */
  clickUpWhoAmI?: (token: string) => Promise<ClickUpMember>;
}

export const channelsView = (profileDir: string, now = Date.now()): ChannelsView => {
  const { telegram, discord, clickup } = readProfileFile(profileDir).channels ?? {};
  const release = installedRelease(profileDir);
  const paused = (chat: 'telegram' | 'discord' | 'clickup'): { paused?: true } => (release !== null && releaseLacks(release, chat) ? { paused: true } : {});
  const discordView = ((): DiscordView => {
    if (!discord) return { state: 'off' };
    const { username, applicationId } = discord.bot;
    const invite = discordInvite(applicationId);
    if (discord.ownerId) return { state: 'paired', username, invite, ...paused('discord') };
    return { state: 'pairing', username, invite, code: chatPairingCode(profileDir, 'discord', now), ...paused('discord') };
  })();
  const clickupView = ((): ClickUpView => {
    if (!clickup) return { state: 'off' };
    const { username } = clickup.bot;
    if (clickup.ownerId) return { state: 'paired', username, ...paused('clickup') };
    return { state: 'pairing', username, code: chatPairingCode(profileDir, 'clickup', now), ...paused('clickup') };
  })();
  const others = { discord: discordView, clickup: clickupView };
  if (!telegram) return { telegram: { state: 'off' }, ...others };
  const { username } = telegram.bot;
  if (telegram.ownerId) return { telegram: { state: 'paired', username, ...paused('telegram') }, ...others };
  return { telegram: { state: 'pairing', username, link: `https://t.me/${username}?start=${pairingCode(profileDir, now)}`, ...paused('telegram') }, ...others };
};

/** Discord's answer as the owner reads it: a refused token says so, anything else is a failed check. */
const askedDiscord = async (whoAmI: (token: string) => Promise<DiscordBot>, token: string): Promise<DiscordBot> => {
  let bot: DiscordBot;
  try { bot = await whoAmI(token); }
  catch (error) {
    const refused = isRecord(error) && isRecord(error.data) ? error.data.error : undefined;
    throw new Error(typeof refused === 'string' ? 'Discord didn’t accept that token. Reset it on your bot’s page in the Developer Portal and paste the new one.' : 'Couldn’t reach Discord. Check the connection and try again.');
  }
  if (!bot.messageContent) throw new Error('Turn on Message Content Intent under Bot in the Developer Portal, then connect again.');
  return bot;
};

/**
 * Keeps a pasted token in the Keychain, or points at a 1Password reference, once `ask` accepts it. A reference is
 * pointed at first and read once to ask; a refusal points the token back at nothing.
 */
const keepToken = async <T>(dir: string, name: SecretName, value: string, ask: (token: string) => Promise<T>, options: SecretOptions): Promise<T> => {
  if (value.startsWith('op://')) {
    const source: SecretSource = { kind: '1password', reference: value };
    await setSecret(dir, name, source, undefined, options);
    try { return await ask(resolveConfiguredSecretSync(dir, name, { security: 'security', op: 'op', timeoutMs: 30_000, ...options.tools }) ?? ''); }
    catch (error) { await setSecret(dir, name, { kind: 'env' }, undefined, options).catch(() => {}); throw error; }
  }
  checkShape(name, value, 'what you pasted');
  const answer = await ask(value);
  await setSecret(dir, name, defaultKeychainSource(readProfileFile(dir), name), value, options);
  return answer;
};

/** ClickUp's answer as the owner reads it: a refused token says so, anything else is a failed check. */
const askedClickUp = async (whoAmI: (token: string) => Promise<ClickUpMember>, token: string): Promise<ClickUpMember> => {
  try { return await whoAmI(token); }
  catch (error) {
    const refused = isRecord(error) && isRecord(error.data) ? error.data.error : undefined;
    throw new Error(typeof refused === 'string' ? 'ClickUp didn’t accept that token. Copy it again from the Serra member’s ClickUp › Settings › Apps.' : 'Couldn’t reach ClickUp. Check the connection and try again.');
  }
};

/** The token reaches several workspaces and none was chosen: nothing is kept, and Connect asks which. */
class ChooseWorkspace extends Error {
  readonly workspaces: { id: string; name: string }[];
  constructor(workspaces: { id: string; name: string }[]) {
    super('Choose the ClickUp workspace.');
    this.workspaces = workspaces;
  }
}

/** A member's name as the profile keeps it: only what can't read as markup. */
const memberName = (username: string): string => username.replace(/[^\p{L}\p{N}_. '’-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 64) || 'Serra';

/** Telegram's answer as the owner reads it: a refused token says so, anything else is a failed check. */
const asked = async (getMe: (token: string) => Promise<TelegramBot>, token: string): Promise<TelegramBot> => {
  try { return await getMe(token); }
  catch (error) {
    const refused = isRecord(error) && isRecord(error.data) ? error.data.error : undefined;
    throw new Error(typeof refused === 'string' ? 'Telegram didn’t accept that token. Copy it again from @BotFather.' : 'Couldn’t reach Telegram. Check the connection and try again.');
  }
};

export const channelsHandlers = (context: CoreContext, options: ChannelsHandlerOptions = {}): Handlers<'channels'> => {
  const getMe = options.getMe ?? ((token: string) => telegramGetMe(token));
  const whoAmI = options.whoAmI ?? ((token: string) => discordWhoAmI(token));
  const askClickUp = options.clickUpWhoAmI ?? ((token: string) => clickUpWhoAmI(token));
  return {
    status: () => channelsView(context.profileDir()),

    async connectTelegram(input) {
      if (typeof input !== 'string' || !input.trim()) throw new Error('Paste the token @BotFather gave you.');
      const dir = context.profileDir();
      needsNewerBot(dir, 'telegram');
      const value = input.trim();
      try {
        let bot: TelegramBot;
        if (value.startsWith('op://')) {
          // A 1Password reference: point at it, then read it once to ask Telegram whose it is.
          const source: SecretSource = { kind: '1password', reference: value };
          await setSecret(dir, TOKEN, source, undefined, options);
          try { bot = await asked(getMe, resolveConfiguredSecretSync(dir, TOKEN, { security: 'security', op: 'op', timeoutMs: 30_000, ...options.tools }) ?? ''); }
          catch (error) { await setSecret(dir, TOKEN, { kind: 'env' }, undefined, options).catch(() => {}); throw error; }
        } else {
          checkShape(TOKEN, value, 'what you pasted');
          bot = await asked(getMe, value);
          await setSecret(dir, TOKEN, defaultKeychainSource(readProfileFile(dir), TOKEN), value, options);
        }
        // Recorded as checked: Telegram just accepted it.
        await checkSecret(dir, TOKEN, { ...options, verify: async () => ({}) }).catch(() => {});
        // Reconnecting the same bot keeps its owner; another bot pairs again.
        updateTelegramChannel(dir, (current) => ({
          bot: { id: bot.id, username: bot.username },
          ...(current?.bot.id === bot.id && current.ownerId ? { ownerId: current.ownerId } : {}),
        }));
        clearPairing(dir);
        return channelsView(dir);
      } catch (error) {
        throw new Error(scrub(error instanceof Error ? error.message : String(error), [value]));
      }
    },

    async disconnectTelegram() {
      const dir = context.profileDir();
      updateTelegramChannel(dir, () => null);
      clearPairing(dir);
      // The token's source is forgotten; a Keychain item stays, unread, until the owner connects again.
      await setSecret(dir, TOKEN, { kind: 'env' }, undefined, options).catch(() => {});
      return channelsView(dir);
    },

    async connectDiscord(input) {
      if (typeof input !== 'string' || !input.trim()) throw new Error('Paste your bot’s token from the Developer Portal.');
      const dir = context.profileDir();
      needsNewerBot(dir, 'discord');
      const value = input.trim();
      try {
        const bot = await keepToken(dir, DISCORD_TOKEN, value, (token) => askedDiscord(whoAmI, token), options);
        // Recorded as checked: Discord just accepted it.
        await checkSecret(dir, DISCORD_TOKEN, { ...options, verify: async () => ({}) }).catch(() => {});
        // Reconnecting the same bot keeps its owner; another bot pairs again.
        updateChannel(dir, 'discord', (current) => ({
          bot: { id: bot.id, username: bot.username, applicationId: bot.applicationId },
          ...(current?.bot.id === bot.id && current.ownerId ? { ownerId: current.ownerId } : {}),
        }));
        clearChatPairing(dir, 'discord');
        return channelsView(dir);
      } catch (error) {
        throw new Error(scrub(error instanceof Error ? error.message : String(error), [value]));
      }
    },

    async disconnectDiscord() {
      const dir = context.profileDir();
      updateChannel(dir, 'discord', () => null);
      clearChatPairing(dir, 'discord');
      await setSecret(dir, DISCORD_TOKEN, { kind: 'env' }, undefined, options).catch(() => {});
      return channelsView(dir);
    },

    async connectClickUp(input, workspaceId) {
      if (typeof input !== 'string' || !input.trim()) throw new Error('Paste the API token of the ClickUp member you made for Serra.');
      if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId))) throw new Error('Choose one of the workspaces listed.');
      const dir = context.profileDir();
      needsNewerBot(dir, 'clickup');
      const value = input.trim();
      try {
        const { member, workspace } = await keepToken(dir, CLICKUP_TOKEN, value, async (token) => {
          const who = await askedClickUp(askClickUp, token);
          if (who.workspaces.length === 0) throw new Error('That ClickUp member isn’t in any workspace yet. Invite it to yours, then connect again.');
          const chosen = workspaceId === undefined
            ? (who.workspaces.length === 1 ? who.workspaces[0] : undefined)
            : who.workspaces.find((each) => each.id === workspaceId);
          if (workspaceId !== undefined && !chosen) throw new Error('That ClickUp member isn’t in the workspace you chose. Choose one of the workspaces listed.');
          if (!chosen) throw new ChooseWorkspace(who.workspaces);
          return { member: who, workspace: chosen };
        }, options);
        // Recorded as checked: ClickUp just accepted it.
        await checkSecret(dir, CLICKUP_TOKEN, { ...options, verify: async () => ({}) }).catch(() => {});
        // Reconnecting the same member in the same workspace keeps its owner and where Serra read up to; anything else
        // pairs again and starts reading from now, so nothing said meanwhile is taken as new.
        const before = readProfileFile(dir).channels?.clickup;
        if (before?.bot.id !== member.id || before.workspaceId !== workspace.id) forgetPolling(dir);
        updateChannel(dir, 'clickup', (current) => ({
          bot: { id: member.id, username: memberName(member.username) }, workspaceId: workspace.id,
          ...(current?.bot.id === member.id && current.workspaceId === workspace.id && current.ownerId
            ? { ownerId: current.ownerId, ...(current.ownerDm ? { ownerDm: current.ownerDm } : {}) } : {}),
        }));
        clearChatPairing(dir, 'clickup');
        return channelsView(dir);
      } catch (error) {
        if (error instanceof ChooseWorkspace) return { ...channelsView(dir), clickup: { state: 'off', workspaces: error.workspaces } };
        throw new Error(scrub(error instanceof Error ? error.message : String(error), [value]));
      }
    },

    async disconnectClickUp() {
      const dir = context.profileDir();
      updateChannel(dir, 'clickup', () => null);
      clearChatPairing(dir, 'clickup');
      // Connected again later, Serra reads from then on: what was said while it was off isn't taken as new.
      forgetPolling(dir);
      await setSecret(dir, CLICKUP_TOKEN, { kind: 'env' }, undefined, options).catch(() => {});
      return channelsView(dir);
    },
  };
};
