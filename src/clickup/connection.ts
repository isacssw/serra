/**
 * ClickUp Chat as a `ChatConnection` (`src/chat/connection.ts`). ClickUp has no bot users: Serra signs in with the
 * personal API token of a ClickUp member the owner made for it, and everything it posts shows as that member. Its
 * chat API has no webhooks or socket either, so Serra polls (`poller.ts`) every few seconds, over outbound HTTPS only:
 * nothing listens on this machine and no server is needed.
 *
 * It signs in with `/v2/user`, hands the daemon each new message (`incoming.ts`), pairs the owner with the app's
 * one-time code (sent to Serra's member in a DM), and puts ⏳ on a request held for an update.
 *
 * Messages for one channel are handled in order; different channels don't wait for each other. A tick that fails is
 * tried again with a growing pause, and the app sees ClickUp as down after two failures in a row. A token ClickUp
 * refuses stops it for good, with the fix in the log, until the owner connects again and the bot restarts. Either way
 * the rest of the bot, other chats included, keeps working.
 */
import type { ChatConnection, ConnectionState, Inbound } from '../chat/connection.ts';
import type { ChatAdapter } from '../chat/deliver.ts';
import { takeChatPairingCode, updateChannel } from '../chat/pairing.ts';
import { createThreadStore, type ThreadStore } from '../chat/threads.ts';
import type { Clock, Timer } from '../clock.ts';
import { errorMessage } from '../lib/errors.ts';
import { createClickUpApi, isBadToken, type ClickUpApi } from './api.ts';
import { createClickUpChat } from './chat.ts';
import { CLICKUP, clickupId, REACTIONS } from './ids.ts';
import { copyAnswer, pairingCode, translateMessage } from './incoming.ts';
import { createPoller, POLL_BUDGET, POLL_MS, type Polled } from './poller.ts';

type Logger = { info(message: string): void; warn(message: string): void; error(message: string): void; debug(message: string): void };

export interface ClickUpConnectionOptions {
  /** Serra's member's personal API token, read on first use. */
  token: () => string;
  profileDir: string;
  /** The workspace whose chat Serra reads. */
  workspaceId: string;
  /** The owner's ClickUp user ID and their DM with Serra's member, when already paired. */
  ownerId?: string;
  ownerDm?: string;
  /**
   * Serra's member as the profile names it. With it, a token that can't be checked at start leaves ClickUp down and
   * retrying, and the rest of the bot starts anyway.
   */
  bot?: { id: string; username: string };
  logger: Logger;
  clock: Clock;
  /** ClickUp's API over this `fetch`. Tests pass a fake one. */
  fetch?: typeof fetch;
  api?: ClickUpApi;
  /** How often a tick runs, and the most requests it makes. */
  pollMs?: number;
  budget?: number;
  /** The pause after a failed tick, doubling up to a minute. */
  retryMs?: number;
  store?: ThreadStore;
}

const PAIRED = 'You\'re connected. Send me anything here, or mention me in a channel, and I\'ll take it from there.';
const NOT_PAIRED = 'I\'m not connected to anyone yet. Send me the code from the Serra app (Settings › Channels) to connect.';
const HERE = 'I\'m here. What do you need?';
const REFUSED = 'Sorry, I only take requests from my owner.';
const PICK_ONE = 'Please reply with the number or the label of one of the answers.';
const BAD_TOKEN = 'ClickUp refused the API token. Connect ClickUp again in Settings › Channels.';

export const createClickUpConnection = (options: ClickUpConnectionOptions): ChatAdapter => {
  const { profileDir, logger, clock, workspaceId: workspace, pollMs = POLL_MS, budget = POLL_BUDGET, retryMs = 5_000 } = options;
  const abort = new AbortController();
  const api = options.api ?? createClickUpApi(options.token, { ...(options.fetch ? { fetch: options.fetch } : {}), clock, signal: abort.signal });
  const warn = (message: string): void => logger.warn(message);
  const store = options.store ?? createThreadStore(profileDir, CLICKUP, warn);
  const poller = createPoller(profileDir, workspace, warn, options.bot?.id ?? '');
  let botId = options.bot?.id ?? '';
  let username = options.bot?.username ?? '';
  let owner: { id: string; dm: string } | null = options.ownerId && options.ownerDm ? { id: options.ownerId, dm: options.ownerDm } : null;
  const names = new Map<string, string>();
  const { chat, writer } = createClickUpChat({
    api, workspace, store, botId: () => botId, username: () => username, owner: () => owner, names, poller, logger, clock,
  });

  const listeners: ((state: ConnectionState) => void)[] = [];
  let state: ConnectionState | null = null;
  const report = (next: ConnectionState): void => {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener(next);
  };

  let stopped = false;
  let loop: Promise<void> = Promise.resolve();
  /** Each channel's messages, in order. */
  const queues = new Map<string, Promise<void>>();
  const inOrder = (key: string, work: () => Promise<void>): void => {
    const next = (queues.get(key) ?? Promise.resolve()).then(work).catch((error: unknown) => logger.error(`ClickUp message failed: ${errorMessage(error)}`));
    queues.set(key, next);
    void next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
  };

  /** A fixed line from Serra (pairing, a copy's hint), never the worker's words: in the DM, or in a thread. */
  const say = async (where: { channel: string } | { thread: string }, text: string): Promise<void> => {
    const sent = 'thread' in where ? api.reply(workspace, where.thread, text) : api.post(workspace, where.channel, text);
    await sent.then(() => {}, (error: unknown) => logger.warn(`Couldn't answer on ClickUp: ${errorMessage(error)}`));
  };

  const pair = async (channel: string, from: string, code: string | null): Promise<void> => {
    if (owner !== null) return say({ channel }, from === owner.id ? HERE : REFUSED);
    if (code && takeChatPairingCode(profileDir, CLICKUP, code, clock.now())) {
      try {
        updateChannel(profileDir, CLICKUP, (current) => {
          if (!current) throw new Error('ClickUp is not connected');
          return { ...current, ownerId: from, ownerDm: channel };
        });
      } catch (error) {
        logger.error(`Couldn't save the ClickUp owner: ${errorMessage(error)}`);
        return say({ channel }, 'Something went wrong on my side. Send me the code from the Serra app again.');
      }
      owner = { id: from, dm: channel };
      logger.info('ClickUp: paired with the owner.');
      return say({ channel }, PAIRED);
    }
    return say({ channel }, NOT_PAIRED);
  };

  const handle = (polled: Polled, inbound: Inbound): void => {
    const { channel, message } = polled;
    if (polled.kind === 'reply' && polled.copy) {
      // A reply on a copy of an approval: the answer it names, as a press would give it. Whose it is, the core checks.
      const { copy, thread } = polled;
      const index = copyAnswer(message.content, copy.labels);
      if (index === null) { inOrder(channel, () => say({ thread }, PICK_ONE)); return; }
      inOrder(channel, () => inbound.answer({ channel: clickupId(channel), messageTs: thread, user: clickupId(message.userId), nonce: copy.nonce, indices: [index] }));
      return;
    }
    const translated = translateMessage(message, { channel, type: polled.type, thread: polled.kind === 'reply' ? polled.thread : null }, { botId, username, owner: owner?.id ?? null });
    if (!translated) return;
    if (translated.kind === 'unpaired') {
      inOrder(channel, () => pair(translated.channel, translated.from, translated.code));
      return;
    }
    const { msg } = translated;
    // Its thread is read for replies from now on, from the message's own time; the core decides whether it owns it.
    poller.track(msg.threadTs, channel, { since: message.date, now: clock.now() });
    inOrder(channel, () => inbound.message(msg));
  };

  let timer: Timer | undefined;
  let wake: (() => void) | null = null;
  const pause = (ms: number): Promise<void> => new Promise((resolve) => {
    if (stopped) { resolve(); return; }
    wake = () => { clock.clearTimeout(timer); wake = null; resolve(); };
    const woke = wake;
    timer = clock.setTimeout(() => woke(), ms);
  });

  const run = async (inbound: Inbound): Promise<void> => {
    let failures = 0;
    while (!stopped) {
      try {
        await poller.tick({
          api, self: botId, now: clock.now(), budget,
          owns: (channel, thread) => inbound.owns(clickupId(channel), thread),
          pairingCode: owner === null ? (text) => pairingCode(text) !== null : null,
          hand: (polled) => { try { handle(polled, inbound); } catch (error) { logger.error(`ClickUp message: ${errorMessage(error)}`); } },
        });
        failures = 0;
        report('connected');
        await pause(pollMs);
      } catch (error) {
        if (stopped) return;
        if (isBadToken(error)) {
          report('disconnected');
          logger.warn(BAD_TOKEN);
          return;
        }
        failures += 1;
        // One failed tick can be a blip; two in a row, the app shows ClickUp as down.
        if (failures >= 2) report('disconnected');
        logger.warn(`ClickUp: ${errorMessage(error)}. Trying again.`);
        await pause(Math.min(retryMs * 2 ** (failures - 1), 60_000));
      }
    }
  };

  const connection: ChatConnection = {
    kind: CLICKUP,
    chat,

    async identify() {
      try {
        const me = await api.me();
        botId = me.id;
        username = me.username;
      } catch (error) {
        if (!options.bot) throw error;
        logger.warn(`ClickUp isn't reachable yet (${errorMessage(error)}); Serra keeps trying. Your other chats work meanwhile.`);
        report('disconnected');
      }
      // The workspace's members, so the worker reads names: best effort.
      try {
        const found = (await api.workspaces()).find((each) => each.id === workspace);
        for (const member of found?.members ?? []) names.set(clickupId(member.id), member.username);
      } catch (error) { logger.debug(`ClickUp members not read: ${errorMessage(error)}`); }
      names.set(clickupId(botId), username);
      if (owner === null) logger.info(`ClickUp: ${username} is waiting for its owner to DM it the code from the Serra app.`);
      return { self: clickupId(botId), lock: `clickup-${botId}`, describe: `${username} on ClickUp` };
    },

    async listen(inbound) {
      loop = run(inbound).catch((error: unknown) => logger.error(`ClickUp polling stopped: ${errorMessage(error)}`));
    },

    async stop() {
      stopped = true;
      abort.abort();
      wake?.();
      await loop;
      await Promise.allSettled([...queues.values()]);
      report('disconnected');
    },

    // A state known already (a failed sign-in in identify) is told at once, so the daemon doesn't miss it.
    watch(listener) { listeners.push(listener); if (state !== null) listener(state); },

    async hold(ref, on) {
      await api.react(workspace, ref.id, REACTIONS.held, on).catch(() => {});
    },

    saw() {},

    /** The owner's DM with Serra's member, where they paired: theirs alone. */
    ownerSpace: async () => (owner === null ? null : clickupId(owner.dm)),
  };
  return { connection, writer };
};
