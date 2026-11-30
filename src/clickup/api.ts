/**
 * ClickUp's REST API, as far as Serra uses it: plain `fetch` to `https://api.clickup.com`, JSON in and out. Chat is
 * ClickUp's v3 Chat API (marked experimental by ClickUp); who the token is and its workspaces come from v2. Every call
 * Serra makes is listed in `ClickUpApi`; tests run this same code over a fake `fetch` (`tests/fakes/clickup.ts`).
 *
 * The token is a ClickUp member's personal API token (`pk_…`). It travels only in the Authorization header (as is, no
 * `Bearer`), never in a URL, and no error from here carries it: ClickUp's HTTP status, or a fixed sentence.
 *
 * Rate limits are per token per minute (100 on most plans). A 429 says when the window resets (`X-RateLimit-Reset`,
 * unix seconds): every call waits until then before it goes out, and the call that met the 429 is tried once more.
 */
import type { Clock } from '../clock.ts';
import { isRecord } from '../lib/guards.ts';

const CLICKUP_API = 'https://api.clickup.com';

/** ClickUp refused a call: its HTTP status. */
class ClickUpError extends Error {
  readonly status: number;
  constructor(status: number, what: string) {
    super(`ClickUp: ${what} (HTTP ${status})`);
    this.name = 'ClickUpError';
    this.status = status;
  }
}

/** ClickUp couldn't be reached, or answered with something that isn't its API. Asking again may work. */
class ClickUpUnreachable extends Error {
  constructor(what: string) {
    super(`Couldn't reach ClickUp (${what})`);
    this.name = 'ClickUpUnreachable';
  }
}

/** The token is wrong or was revoked: the owner connects again in the app, retrying won't help. */
export const isBadToken = (error: unknown): boolean => error instanceof ClickUpError && error.status === 401;
/** The message is gone (deleted). */
export const isGone = (error: unknown): boolean => error instanceof ClickUpError && error.status === 404;

interface ClickUpUser { id: string; username: string }
interface ClickUpWorkspace { id: string; name: string; members: ClickUpUser[] }

/** A chat channel the token's member follows. `DM` is a one-to-one DM, `GROUP_DM` a DM with several people. */
export type ChannelType = 'CHANNEL' | 'DM' | 'GROUP_DM';
export interface ClickUpChannel {
  id: string;
  type: ChannelType;
  /** When its newest message was written, in ms, when ClickUp says so in a form Serra can read; else null. */
  latestAt: number | null;
}

/** A chat message: top level in a channel, or a reply (`parent` is the message it replies to). */
export interface ClickUpMessage {
  id: string;
  userId: string;
  /** Markdown, as asked for (`content_format=text/md`). */
  content: string;
  /** When it was written, epoch ms. */
  date: number;
  parent: string | null;
  /** How many replies it has, when ClickUp says. */
  replies: number | null;
}

interface Page<T> { items: T[]; next: string | null }

export interface ClickUpApi {
  /** The member the token belongs to. */
  me(): Promise<ClickUpUser>;
  /** The workspaces the token can reach, with their members. */
  workspaces(): Promise<ClickUpWorkspace[]>;
  /** The chat channels the member follows, a page at a time. */
  channels(workspace: string, cursor?: string): Promise<Page<ClickUpChannel>>;
  /** A channel's top-level messages, newest first. */
  messages(workspace: string, channel: string, limit: number, cursor?: string): Promise<Page<ClickUpMessage>>;
  /** A message's replies, newest first. */
  replies(workspace: string, message: string, limit: number, cursor?: string): Promise<Page<ClickUpMessage>>;
  /** Posts a top-level message in a channel. */
  post(workspace: string, channel: string, markdown: string): Promise<{ id: string }>;
  /** Posts a reply to a message, in its thread. */
  reply(workspace: string, message: string, markdown: string): Promise<{ id: string }>;
  edit(workspace: string, message: string, markdown: string): Promise<void>;
  remove(workspace: string, message: string): Promise<void>;
  /** The member's own reaction on a message, added or taken away: a lower-case emoji name such as `eyes`. */
  react(workspace: string, message: string, reaction: string, on: boolean): Promise<void>;
}

export interface ClickUpApiOptions {
  fetch?: typeof fetch;
  /** For waiting out a rate limit. Tests pass a fake one. */
  clock?: Pick<Clock, 'now' | 'setTimeout' | 'clearTimeout'>;
  /** Aborts calls in flight and waits (the connection stopping). */
  signal?: AbortSignal;
}

/** The longest a rate limit is waited out, whatever the reset says (a clock far off must not stall the bot). */
const MAX_RATE_WAIT_MS = 65_000;

const string = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : null);

/** A time ClickUp gives as epoch seconds or ms, as a number or numeric text, or as an ISO date. Null when it can't be read. */
export const readTime = (value: unknown): number | null => {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && /^\d{9,16}$/.test(value.trim()) ? Number(value) : null;
  if (numeric !== null) return Number.isFinite(numeric) && numeric > 0 ? (numeric < 1e11 ? numeric * 1000 : numeric) : null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

const CHANNEL_TYPES = new Set<string>(['CHANNEL', 'DM', 'GROUP_DM']);

const channelOf = (value: unknown): ClickUpChannel | null => {
  if (!isRecord(value)) return null;
  const id = string(value.id);
  const type = typeof value.type === 'string' ? value.type.toUpperCase() : '';
  if (!id || !CHANNEL_TYPES.has(type) || value.archived === true) return null;
  const counts = isRecord(value.counts) ? value.counts : {};
  const latest = [readTime(value.latest_comment_at), readTime(counts.latest_comment_at)].filter((time): time is number => time !== null);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked against CHANNEL_TYPES just above
  return { id, type: type as ChannelType, latestAt: latest.length ? Math.max(...latest) : null };
};

const messageOf = (value: unknown): ClickUpMessage | null => {
  if (!isRecord(value)) return null;
  const id = string(value.id);
  const userId = string(value.user_id);
  const date = readTime(value.date);
  if (!id || !userId || date === null) return null;
  const replies = typeof value.replies_count === 'number' ? value.replies_count : null;
  return { id, userId, content: typeof value.content === 'string' ? value.content : '', date, parent: string(value.parent_message), replies };
};

const userOf = (value: unknown): ClickUpUser | null => {
  if (!isRecord(value)) return null;
  const id = string(value.id);
  const username = typeof value.username === 'string' && value.username.trim() ? value.username.trim() : null;
  return id && username ? { id, username } : null;
};

const pageOf = <T>(body: unknown, item: (value: unknown) => T | null): Page<T> => {
  const record = isRecord(body) ? body : {};
  const data = Array.isArray(record.data) ? record.data : [];
  return { items: data.flatMap((value) => { const parsed = item(value); return parsed === null ? [] : [parsed]; }), next: string(record.next_cursor) };
};

/** ClickUp's own message for a write it answered with the message: `{ id }` or `{ data: { id } }`. */
const idOf = (body: unknown): { id: string } => {
  const record = isRecord(body) ? (isRecord(body.data) ? body.data : body) : {};
  const id = string(record.id);
  if (!id) throw new ClickUpUnreachable('no message');
  return { id };
};

export const createClickUpApi = (token: () => string, { fetch: fetchApi = fetch, clock, signal }: ClickUpApiOptions = {}): ClickUpApi => {
  let blockedUntil = 0;
  const now = (): number => clock?.now() ?? Date.now();
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const done = (): void => { signal?.removeEventListener('abort', abort); resolve(); };
    const timer = clock ? clock.setTimeout(done, ms) : setTimeout(done, ms);
    const abort = (): void => { if (clock) clock.clearTimeout(timer); else clearTimeout(Number(timer)); resolve(); };
    signal?.addEventListener('abort', abort, { once: true });
  });

  const send = async (method: string, path: string, body?: unknown): Promise<Response> => {
    if (blockedUntil > now()) await sleep(blockedUntil - now());
    if (signal?.aborted) throw new ClickUpUnreachable('stopped');
    const timeout = AbortSignal.timeout(30_000);
    try {
      return await fetchApi(`${CLICKUP_API}${path}`, {
        method,
        headers: { authorization: token(), accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      // `fetch`'s own message never reaches a log: the request is ClickUp's, and its headers hold the token.
      throw new ClickUpUnreachable(timeout.aborted ? 'timed out' : 'network');
    }
  };

  const call = async (what: string, method: string, path: string, body?: unknown): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      const response = await send(method, path, body);
      if (response.status === 429) {
        await response.body?.cancel();
        const reset = readTime(response.headers.get('x-ratelimit-reset'));
        blockedUntil = Math.min(now() + MAX_RATE_WAIT_MS, Math.max(now() + 1_000, reset ?? now() + 60_000));
        if (attempt === 0) continue;
        throw new ClickUpError(429, what);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ClickUpError(response.status, what);
      }
      if (response.status === 204) return null;
      try { return await response.json(); } catch { throw new ClickUpUnreachable(`${what}: not JSON`); }
    }
  };

  const ws = (workspace: string): string => `/api/v3/workspaces/${encodeURIComponent(workspace)}/chat`;
  const query = (params: Record<string, string | number | undefined>): string =>
    new URLSearchParams(Object.entries(params).flatMap(([key, value]): [string, string][] => (value === undefined ? [] : [[key, String(value)]]))).toString();
  const text = (markdown: string): Record<string, string> => ({ type: 'message', content: markdown, content_format: 'text/md' });

  return {
    async me() {
      const body = await call('who am I', 'GET', '/api/v2/user');
      const user = userOf(isRecord(body) ? body.user : null);
      if (!user) throw new ClickUpUnreachable('no user');
      return user;
    },
    async workspaces() {
      const body = await call('workspaces', 'GET', '/api/v2/team');
      const teams = isRecord(body) && Array.isArray(body.teams) ? body.teams : [];
      return teams.flatMap((team) => {
        if (!isRecord(team)) return [];
        const id = string(team.id);
        if (!id) return [];
        const members = (Array.isArray(team.members) ? team.members : []).flatMap((member) => {
          const user = userOf(isRecord(member) ? member.user : null);
          return user ? [user] : [];
        });
        return [{ id, name: typeof team.name === 'string' && team.name.trim() ? team.name.trim() : id, members }];
      });
    },
    async channels(workspace, cursor) {
      return pageOf(await call('channels', 'GET', `${ws(workspace)}/channels?${query({ is_follower: 'true', limit: 100, cursor })}`), channelOf);
    },
    async messages(workspace, channel, limit, cursor) {
      const path = `${ws(workspace)}/channels/${encodeURIComponent(channel)}/messages?${query({ limit, cursor, content_format: 'text/md' })}`;
      return pageOf(await call('messages', 'GET', path), messageOf);
    },
    async replies(workspace, message, limit, cursor) {
      const path = `${ws(workspace)}/messages/${encodeURIComponent(message)}/replies?${query({ limit, cursor, content_format: 'text/md' })}`;
      return pageOf(await call('replies', 'GET', path), messageOf);
    },
    post: async (workspace, channel, markdown) => idOf(await call('post', 'POST', `${ws(workspace)}/channels/${encodeURIComponent(channel)}/messages`, text(markdown))),
    reply: async (workspace, message, markdown) => idOf(await call('reply', 'POST', `${ws(workspace)}/messages/${encodeURIComponent(message)}/replies`, text(markdown))),
    async edit(workspace, message, markdown) {
      await call('edit', 'PATCH', `${ws(workspace)}/messages/${encodeURIComponent(message)}`, { content: markdown, content_format: 'text/md' });
    },
    async remove(workspace, message) {
      await call('remove', 'DELETE', `${ws(workspace)}/messages/${encodeURIComponent(message)}`);
    },
    async react(workspace, message, reaction, on) {
      const path = `${ws(workspace)}/messages/${encodeURIComponent(message)}/reactions`;
      if (on) await call('react', 'POST', path, { reaction });
      else await call('react', 'DELETE', `${path}/${encodeURIComponent(reaction)}`);
    },
  };
};

/** A ClickUp member as its token describes it, and the workspaces it can reach. */
export interface ClickUpMember extends ClickUpUser { workspaces: { id: string; name: string }[] }

/**
 * Asks ClickUp whose a token is (`/v2/user`) and which workspaces it reaches (`/v2/team`). Throws `{ data: { error } }`
 * with ClickUp's status when it refuses the token, and a plain error when ClickUp can't be reached. The token goes only
 * in the Authorization header, and no error carries it.
 */
export const clickUpWhoAmI = async (token: string, fetchApi: typeof fetch = fetch): Promise<ClickUpMember> => {
  const api = createClickUpApi(() => token, { fetch: fetchApi });
  try {
    const user = await api.me();
    const workspaces = await api.workspaces();
    return { ...user, workspaces: workspaces.map(({ id, name }) => ({ id, name })) };
  } catch (error) {
    if (error instanceof ClickUpError && (error.status === 401 || error.status === 403)) {
      const refused = `${error.status}: ${error.status === 401 ? 'Unauthorized' : 'Forbidden'}`;
      throw Object.assign(new Error(refused), { data: { error: refused } });
    }
    throw new Error(error instanceof ClickUpError ? `api.clickup.com answered HTTP ${error.status}` : 'no answer from api.clickup.com');
  }
};
