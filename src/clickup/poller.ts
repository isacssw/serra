import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../lib/atomic.ts';
import { isRecord } from '../lib/guards.ts';
import { isChannelType, type ChannelType, type ClickUpApi, type ClickUpChannel, type ClickUpMessage } from './api.ts';

export const POLL_MS = 10_000;
export const POLL_BUDGET = 10;

const LIST_PAGES = 3;
const MESSAGE_PAGES = 3;
const FIRST_PAGE = 20;
const MORE_PAGE = 50;
const REPLY_PAGE = 30;
const RECENT_MS = 10 * 60_000;
const ACTIVE_MS = 2 * 60 * 60_000;
const ACTIVE_EVERY_MS = 30_000;
const IDLE_EVERY_MS = 5 * 60_000;
const MAX_THREADS = 6;
const THREAD_RESERVE = 3;
const PAIRING_LOOKBACK_MS = 10 * 60_000;
const START_SKEW_MS = 2_000;
const NEW_CHANNEL_SKEW_MS = 60_000;
const COPY_MS = 48 * 60 * 60_000;
const IDS_KEPT = 30;
const STALE_MS = 24 * 60 * 60_000;
const THREADS_KEPT = 300;

interface Mark { at: number; ids: string[] }
interface ChannelMark extends Mark {
  type: ChannelType;
  fetchedAt: number;
  codesOnly?: true;
  /**
   * ClickUp's newest-activity time when it was last read through: the channel is read again only once that moves. Kept
   * apart from `at` because the activity may be a reply, which the top-level messages don't show.
   */
  latest?: number;
}

interface Backlog { next: string; found: ClickUpMessage[] }

interface CopyCard { nonce: string; labels: string[] }

interface ThreadMark extends Mark {
  channel: string;
  active: number;
  polledAt: number;
  replies?: number;
  copy?: CopyCard;
}

interface PollFile {
  version: 1;
  workspace: string;
  member: string;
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

const pollPath = (profileDir: string): string => join(profileDir, 'clickup', 'poll.json');

/** Forgets every watermark: the next start reads nothing old, as a first start. On disconnect, and another member or workspace. */
export const forgetPolling = (profileDir: string): void => { rmSync(pollPath(profileDir), { force: true }); };

const fresh = (workspace: string, member: string): PollFile => ({ version: 1, workspace, member, listedAt: null, channels: {}, threads: {} });

const isMark = (value: unknown): value is Mark =>
  isRecord(value) && typeof value.at === 'number' && Array.isArray(value.ids) && value.ids.every((id) => typeof id === 'string');

const optional = (value: unknown, test: (value: unknown) => boolean): boolean => value === undefined || test(value);
const isNumber = (value: unknown): value is number => typeof value === 'number';

const isChannelMark = (value: unknown): value is ChannelMark =>
  isMark(value) && isRecord(value) && isChannelType(value.type) && isNumber(value.fetchedAt)
  && optional(value.codesOnly, (flag) => flag === true) && optional(value.latest, isNumber);

const isCopyCard = (value: unknown): value is CopyCard =>
  isRecord(value) && typeof value.nonce === 'string' && Array.isArray(value.labels) && value.labels.every((label) => typeof label === 'string');

const isThreadMark = (value: unknown): value is ThreadMark =>
  isMark(value) && isRecord(value) && typeof value.channel === 'string' && isNumber(value.active) && isNumber(value.polledAt)
  && optional(value.replies, isNumber) && optional(value.copy, isCopyCard);

const kept = <T>(entries: Record<string, unknown>, test: (value: unknown) => value is T): Record<string, T> =>
  Object.fromEntries(Object.entries(entries).flatMap(([key, value]) => (test(value) ? [[key, value] as const] : [])));

const readFile = (path: string, workspace: string, member: string, warn: (message: string) => void): PollFile => {
  if (!existsSync(path)) return fresh(workspace, member);
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(value) || value.version !== 1 || !isRecord(value.channels) || !isRecord(value.threads)) {
      warn('clickup/poll.json is not Serra\'s format; starting from now.');
      return fresh(workspace, member);
    }
    if (value.workspace !== workspace || (value.member ?? member) !== member) return fresh(workspace, member);
    return {
      version: 1, workspace, member, listedAt: isNumber(value.listedAt) ? value.listedAt : null,
      channels: kept(value.channels, isChannelMark), threads: kept(value.threads, isThreadMark),
    };
  } catch {
    warn('clickup/poll.json can\'t be read; starting from now.');
    return fresh(workspace, member);
  }
};

export const createPoller = (profileDir: string, workspace: string, warn: (message: string) => void = () => {}, member = ''): Poller => {
  const dir = join(profileDir, 'clickup');
  const path = pollPath(profileDir);
  let file = readFile(path, workspace, member, warn);
  const channelBacklogs = new Map<string, Backlog>();
  const threadBacklogs = new Map<string, Backlog>();
  const save = (): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path, JSON.stringify(file), { mode: 0o600 });
  };
  const after = (mark: Mark, messages: readonly ClickUpMessage[]): Mark => ({
    at: Math.max(mark.at, ...messages.map((message) => message.date)),
    ids: [...mark.ids, ...messages.map((message) => message.id)].slice(-IDS_KEPT),
  });
  const isNew = (mark: Mark, message: ClickUpMessage): boolean => message.date >= mark.at && !mark.ids.includes(message.id);
  const readDown = async (
    mark: Mark, read: (cursor: string | undefined) => Promise<{ items: ClickUpMessage[]; next: string | null }>, backlog: Backlog | undefined, more: () => boolean,
    seen: (message: ClickUpMessage) => void,
  ): Promise<{ done: true; found: ClickUpMessage[] } | { done: false; backlog: Backlog }> => {
    const found = [...(backlog?.found ?? [])];
    let next = backlog?.next;
    for (let page = 0; ; page++) {
      if (page > 0 && !more()) return { done: false, backlog: { next: next ?? '', found } };
      const got = await read(next);
      let reached = false;
      for (const message of got.items) {
        seen(message);
        if (!isNew(mark, message)) reached = true;
        else if (!found.some((each) => each.id === message.id)) found.push(message);
      }
      if (reached || !got.next) return { done: true, found: found.sort((a, b) => a.date - b.date) };
      next = got.next;
    }
  };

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
      if (file.listedAt !== null && now - file.listedAt > STALE_MS) {
        warn('ClickUp: the last read was more than a day ago, so Serra starts from now and doesn\'t answer old messages.');
        file = fresh(workspace, member);
        channelBacklogs.clear();
        threadBacklogs.clear();
      }
      let requests = 0;
      const left = (): number => budget - requests;
      const hand = (polled: Polled): void => { if (polled.message.userId !== self) context.hand(polled); };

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
      const channels: Record<string, ChannelMark> = complete ? {} : { ...file.channels };
      const due: ClickUpChannel[] = [];
      for (const channel of listed) {
        const known = file.channels[channel.id];
        if (known) {
          channels[channel.id] = { ...known, type: channel.type };
          if (known.codesOnly || channelBacklogs.has(channel.id) || channel.latestAt === null || channel.latestAt > (known.latest ?? known.at)) due.push(channel);
        } else if (first) {
          const lookBack = context.pairingCode !== null && channel.type === 'DM' && (channel.latestAt === null || channel.latestAt >= now - PAIRING_LOOKBACK_MS);
          channels[channel.id] = lookBack
            ? { at: now - PAIRING_LOOKBACK_MS, ids: [], type: channel.type, fetchedAt: 0, codesOnly: true }
            : { at: now - START_SKEW_MS, ids: [], type: channel.type, fetchedAt: 0 };
          if (lookBack) due.push(channel);
        } else {
          channels[channel.id] = { at: (file.listedAt ?? now) - NEW_CHANNEL_SKEW_MS, ids: [], type: channel.type, fetchedAt: 0 };
          due.push(channel);
        }
      }
      file.channels = channels;
      file.listedAt = now;
      due.sort((a, b) => (channels[a.id]?.fetchedAt ?? 0) - (channels[b.id]?.fetchedAt ?? 0));

      const threads = Object.entries(file.threads).filter(([id, thread]) => {
        const age = now - thread.active;
        if (thread.copy ? age >= COPY_MS : !context.owns(thread.channel, id)) return false;
        const every = age < RECENT_MS || threadBacklogs.has(id) ? 0 : age < ACTIVE_MS ? ACTIVE_EVERY_MS : IDLE_EVERY_MS;
        return now - thread.polledAt >= every;
      }).sort(([, a], [, b]) => b.active - a.active).slice(0, MAX_THREADS);
      const reserve = Math.min(threads.length, THREAD_RESERVE);
      const counts = new Map<string, number>();

      for (const channel of due) {
        if (left() <= reserve) break;
        const mark = channels[channel.id];
        if (!mark) continue;
        let pages = 0;
        const read = await readDown(mark, async (cursor) => {
          requests += 1;
          pages += 1;
          return api.messages(workspace, channel.id, cursor === undefined ? FIRST_PAGE : MORE_PAGE, cursor);
        }, channelBacklogs.get(channel.id), () => pages < MESSAGE_PAGES && left() > reserve, (message) => {
          if (message.replies !== null) counts.set(message.id, message.replies);
        });
        if (!read.done) {
          channelBacklogs.set(channel.id, read.backlog);
          channels[channel.id] = { ...mark, fetchedAt: now };
          continue;
        }
        channelBacklogs.delete(channel.id);
        for (const message of read.found) {
          if (mark.codesOnly && !context.pairingCode?.(message.content)) continue;
          hand({ kind: 'top', channel: channel.id, type: channel.type, message });
        }
        channels[channel.id] = {
          ...after(mark, read.found), type: channel.type, fetchedAt: now,
          ...(channel.latestAt === null ? {} : { latest: Math.max(channel.latestAt, mark.latest ?? 0) }),
        };
      }

      for (const [id, thread] of threads) {
        if (left() <= 0) break;
        const count = counts.get(id);
        if (!thread.copy && !threadBacklogs.has(id) && count !== undefined && count === thread.replies) {
          const latest = file.threads[id];
          if (latest) file.threads[id] = { ...latest, polledAt: now };
          continue;
        }
        let pages = 0;
        const read = await readDown(thread, async (cursor) => {
          requests += 1;
          pages += 1;
          return api.replies(workspace, id, REPLY_PAGE, cursor);
        }, threadBacklogs.get(id), () => pages < MESSAGE_PAGES && left() > 0, () => {});
        const latest = file.threads[id];
        if (!read.done) {
          threadBacklogs.set(id, read.backlog);
          if (latest) file.threads[id] = { ...latest, polledAt: now };
          continue;
        }
        threadBacklogs.delete(id);
        const type = channels[thread.channel]?.type ?? 'CHANNEL';
        for (const message of read.found) hand({ kind: 'reply', channel: thread.channel, type, thread: id, message, ...(thread.copy ? { copy: thread.copy } : {}) });
        if (!latest) continue;
        file.threads[id] = {
          ...latest, ...after(latest, read.found), polledAt: now,
          ...(read.found.some((message) => message.userId !== self) ? { active: now } : {}),
          ...(count === undefined ? {} : { replies: count }),
        };
      }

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
