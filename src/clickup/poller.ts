/**
 * Reading ClickUp chat by polling: its chat API has no webhooks and no socket. Each tick lists the channels Serra's
 * member follows, reads new top-level messages in the ones that changed, and new replies in the threads Serra works in.
 * What it finds is handed over oldest first; the connection decides what each message means (`incoming.ts`).
 *
 * - **Watermarks.** Per channel and per thread, the newest message date seen and the last IDs seen at it. A channel is
 *   read only when ClickUp says its newest message is newer than that (`latest_comment_at`), or when it says nothing
 *   Serra can read as a time. Messages are paged newest first down to the watermark.
 * - **No replay.** The very first tick for a workspace starts every watermark at now, so history is never read as new
 *   requests; the one exception is a DM's pairing code sent in the last few minutes (the owner may DM it before the bot
 *   restarted with ClickUp). Watermarks are kept in the profile (`clickup/poll.json`, owner-only, written atomically),
 *   so a restart neither replays nor misses what came meanwhile. The core's `heard` list makes any repeat harmless.
 * - **Budget.** A tick makes at most `budget` requests (10 by default, every 10 s: 60 a minute at most), so polling
 *   leaves room for replies under ClickUp's 100 requests per minute. Channels that didn't fit wait for the next tick,
 *   the ones read longest ago first.
 * - **Threads.** A thread Serra owns is read every tick while it was active in the last 10 minutes, every 30 s for two
 *   hours, then every 5 minutes for as long as the core owns it (a question can wait overnight). A copy of an approval
 *   in the owner's DM is read the same way while it waits for an answer.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../lib/atomic.ts';
import { isRecord } from '../lib/guards.ts';
import type { ChannelType, ClickUpApi, ClickUpChannel, ClickUpMessage } from './api.ts';

/** How often a tick runs. */
export const POLL_MS = 10_000;
/** The most requests one tick makes. */
export const POLL_BUDGET = 10;

const LIST_PAGES = 3;
const MESSAGE_PAGES = 3;
const FIRST_PAGE = 20;
const MORE_PAGE = 50;
const REPLY_PAGE = 30;
/** Threads read every tick: active this recently. */
const RECENT_MS = 10 * 60_000;
/** Then every 30 s for two hours, then every 5 minutes while the core owns them. */
const ACTIVE_MS = 2 * 60 * 60_000;
const ACTIVE_EVERY_MS = 30_000;
const IDLE_EVERY_MS = 5 * 60_000;
/** The most threads read in one tick, and the requests kept for them when channels changed too. */
const MAX_THREADS = 6;
const THREAD_RESERVE = 3;
/** How far back the first tick looks for a pairing code in a DM. */
const PAIRING_LOOKBACK_MS = 10 * 60_000;
/** Room for the server's clock and this one disagreeing by a little, at the first tick. */
const START_SLACK_MS = 2_000;
/** A channel that appears later counts its messages from shortly before the last tick. */
const NEW_CHANNEL_SLACK_MS = 60_000;
/** A copy of an approval is read for an answer this long. */
const COPY_MS = 48 * 60 * 60_000;
const IDS_KEPT = 30;
const THREADS_KEPT = 300;

/** The newest date seen (ms) and the last IDs seen, to tell a new message from one handed over already. */
interface Mark { at: number; ids: string[] }
interface ChannelMark extends Mark {
  type: ChannelType;
  /** When it was last read: the ones read longest ago go first. */
  fetchedAt: number;
  /** Read at the first tick for a pairing code only: nothing else in it is new. */
  codesOnly?: true;
}

/** A copy of an approval card posted in the owner's DM: answered by a reply with an option's number or label. */
interface CopyCard { nonce: string; labels: string[] }

interface ThreadMark extends Mark {
  channel: string;
  /** When something last happened in it: a message handed over, or one Serra posted. */
  active: number;
  polledAt: number;
  /** Its reply count when last read, to skip reading it again when ClickUp says it is the same. */
  replies?: number;
  copy?: CopyCard;
}

interface PollFile {
  version: 1;
  workspace: string;
  /** When the channels were last listed; null before the first tick. */
  listedAt: number | null;
  channels: Record<string, ChannelMark>;
  threads: Record<string, ThreadMark>;
}

export type Polled =
  | { kind: 'top'; channel: string; type: ChannelType; message: ClickUpMessage }
  | { kind: 'reply'; channel: string; type: ChannelType; thread: string; message: ClickUpMessage; copy?: CopyCard };

interface TickContext {
  api: Pick<ClickUpApi, 'channels' | 'messages' | 'replies'>;
  /** Serra's member: its messages move the watermarks but are never handed over. */
  self: string;
  now: number;
  budget: number;
  /** Whether the core owns a thread now (by ClickUp's own channel and message IDs). */
  owns(channel: string, thread: string): boolean;
  /** At the first tick, before pairing: whether a recent DM may be the pairing code. Null once paired. */
  pairingCode: ((text: string) => boolean) | null;
  hand(polled: Polled): void;
}

export interface Poller {
  /** One tick. Throws what the API throws; the watermarks stay as they were for what wasn't read. */
  tick(context: TickContext): Promise<{ requests: number }>;
  /** A thread Serra works in (its first message's ID): its replies are read from `since` on. `copy`: a copy of an approval. */
  track(thread: string, channel: string, at: { since: number; now: number }, copy?: CopyCard): void;
  /** A copy was answered or closed: its replies aren't read for an answer any more. */
  closeCopy(message: string): void;
  /** The kind of channel a channel ID is, once listed. */
  typeOf(channel: string): ChannelType | undefined;
}

const fresh = (workspace: string): PollFile => ({ version: 1, workspace, listedAt: null, channels: {}, threads: {} });

const isMark = (value: unknown): value is Mark =>
  isRecord(value) && typeof value.at === 'number' && Array.isArray(value.ids) && value.ids.every((id) => typeof id === 'string');

const readFile = (path: string, workspace: string, warn: (message: string) => void): PollFile => {
  if (!existsSync(path)) return fresh(workspace);
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(value) || value.version !== 1 || !isRecord(value.channels) || !isRecord(value.threads)) {
      warn('clickup/poll.json is not Serra\'s format; starting from now.');
      return fresh(workspace);
    }
    // Another workspace's watermarks mean nothing here.
    if (value.workspace !== workspace) return fresh(workspace);
    const channels = Object.fromEntries(Object.entries(value.channels).filter(([, mark]) => isMark(mark) && isRecord(mark) && typeof mark.type === 'string'));
    const threads = Object.fromEntries(Object.entries(value.threads).filter(([, mark]) => isMark(mark) && isRecord(mark) && typeof mark.channel === 'string' && typeof mark.active === 'number'));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Serra's own file, each entry checked above
    return { version: 1, workspace, listedAt: typeof value.listedAt === 'number' ? value.listedAt : null, channels, threads } as PollFile;
  } catch {
    warn('clickup/poll.json can\'t be read; starting from now.');
    return fresh(workspace);
  }
};

/** `folder`: ClickUp's folder in the profile. */
export const createPoller = (profileDir: string, workspace: string, warn: (message: string) => void = () => {}): Poller => {
  const dir = join(profileDir, 'clickup');
  const path = join(dir, 'poll.json');
  const file = readFile(path, workspace, warn);
  const save = (): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path, JSON.stringify(file), { mode: 0o600 });
  };
  const after = (mark: Mark, messages: readonly ClickUpMessage[]): Mark => ({
    at: Math.max(mark.at, ...messages.map((message) => message.date)),
    ids: [...mark.ids, ...messages.map((message) => message.id)].slice(-IDS_KEPT),
  });
  const isNew = (mark: Mark, message: ClickUpMessage): boolean => message.date >= mark.at && !mark.ids.includes(message.id);

  return {
    typeOf: (channel) => file.channels[channel]?.type,

    track(thread, channel, { since, now }, copy) {
      const known = file.threads[thread];
      file.threads[thread] = {
        at: known?.at ?? since, ids: known?.ids ?? [], channel, active: now, polledAt: known?.polledAt ?? 0,
        ...(known?.replies === undefined ? {} : { replies: known.replies }), ...(copy ?? known?.copy ? { copy: copy ?? known?.copy } : {}),
      };
      save();
    },

    closeCopy(message) {
      const known = file.threads[message];
      if (!known?.copy) return;
      delete file.threads[message];
      save();
    },

    async tick(context) {
      const { api, now, budget, self } = context;
      let requests = 0;
      const left = (): number => budget - requests;
      const hand = (polled: Polled): void => { if (polled.message.userId !== self) context.hand(polled); };

      // The channels Serra's member follows.
      const listed: ClickUpChannel[] = [];
      let complete = false;
      let cursor: string | undefined;
      for (let page = 0; page < LIST_PAGES && left() > 0; page++) {
        requests += 1;
        const got = await api.channels(workspace, cursor);
        listed.push(...got.items);
        if (!got.next) { complete = true; break; }
        cursor = got.next;
      }
      const first = file.listedAt === null;
      // A listing cut short keeps the marks of the channels it didn't reach.
      const channels: Record<string, ChannelMark> = complete ? {} : { ...file.channels };
      const due: ClickUpChannel[] = [];
      for (const channel of listed) {
        const known = file.channels[channel.id];
        if (known) {
          channels[channel.id] = { ...known, type: channel.type };
          if (known.codesOnly || channel.latestAt === null || channel.latestAt > known.at) due.push(channel);
        } else if (first) {
          const lookBack = context.pairingCode !== null && channel.type === 'DM' && (channel.latestAt === null || channel.latestAt >= now - PAIRING_LOOKBACK_MS);
          channels[channel.id] = lookBack
            ? { at: now - PAIRING_LOOKBACK_MS, ids: [], type: channel.type, fetchedAt: 0, codesOnly: true }
            : { at: now - START_SLACK_MS, ids: [], type: channel.type, fetchedAt: 0 };
          if (lookBack) due.push(channel);
        } else {
          channels[channel.id] = { at: (file.listedAt ?? now) - NEW_CHANNEL_SLACK_MS, ids: [], type: channel.type, fetchedAt: 0 };
          due.push(channel);
        }
      }
      file.channels = channels;
      file.listedAt = now;
      // Read longest ago first, so a busy workspace is read in turn.
      due.sort((a, b) => (channels[a.id]?.fetchedAt ?? 0) - (channels[b.id]?.fetchedAt ?? 0));

      const threads = Object.entries(file.threads).filter(([id, thread]) => {
        const age = now - thread.active;
        if (thread.copy ? age >= COPY_MS : !context.owns(thread.channel, id)) return false;
        const every = age < RECENT_MS ? 0 : age < ACTIVE_MS ? ACTIVE_EVERY_MS : IDLE_EVERY_MS;
        return now - thread.polledAt >= every;
      }).sort(([, a], [, b]) => b.active - a.active).slice(0, MAX_THREADS);
      const reserve = Math.min(threads.length, THREAD_RESERVE);
      /** Reply counts ClickUp gave with the messages read this tick. */
      const counts = new Map<string, number>();

      for (const channel of due) {
        if (left() <= reserve) break;
        const mark = channels[channel.id];
        if (!mark) continue;
        const found: ClickUpMessage[] = [];
        let reached = false;
        let next: string | undefined;
        for (let page = 0; page < MESSAGE_PAGES && left() > reserve; page++) {
          requests += 1;
          const got = await api.messages(workspace, channel.id, page === 0 ? FIRST_PAGE : MORE_PAGE, next);
          for (const message of got.items) {
            if (message.replies !== null) counts.set(message.id, message.replies);
            if (isNew(mark, message)) found.push(message);
            else reached = true;
          }
          if (reached || !got.next) break;
          next = got.next;
        }
        found.sort((a, b) => a.date - b.date);
        for (const message of found) {
          if (mark.codesOnly && !context.pairingCode?.(message.content)) continue;
          hand({ kind: 'top', channel: channel.id, type: channel.type, message });
        }
        channels[channel.id] = { ...after(mark, found), type: channel.type, fetchedAt: now };
      }

      for (const [id, thread] of threads) {
        if (left() <= 0) break;
        const count = counts.get(id);
        if (!thread.copy && count !== undefined && count === thread.replies) {
          file.threads[id] = { ...thread, polledAt: now };
          continue;
        }
        requests += 1;
        const got = await api.replies(workspace, id, REPLY_PAGE);
        const found = got.items.filter((message) => isNew(thread, message)).sort((a, b) => a.date - b.date);
        const type = channels[thread.channel]?.type ?? 'CHANNEL';
        for (const message of found) hand({ kind: 'reply', channel: thread.channel, type, thread: id, message, ...(thread.copy ? { copy: thread.copy } : {}) });
        // Tracked or closed while the replies were read: what changed meanwhile stays.
        const latest = file.threads[id];
        if (!latest) continue;
        file.threads[id] = {
          ...latest, ...after(latest, found), polledAt: now,
          ...(found.some((message) => message.userId !== self) ? { active: now } : {}),
          ...(count === undefined ? {} : { replies: count }),
        };
      }

      // Threads nobody owns any more, and copies past their time, are forgotten.
      for (const [id, thread] of Object.entries(file.threads)) {
        const age = now - thread.active;
        if (thread.copy ? age >= COPY_MS : age >= ACTIVE_MS && !context.owns(thread.channel, id)) delete file.threads[id];
      }
      const kept = Object.entries(file.threads).sort(([, a], [, b]) => b.active - a.active).slice(0, THREADS_KEPT);
      file.threads = Object.fromEntries(kept);
      save();
      return { requests };
    },
  };
};
