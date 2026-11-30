/**
 * ClickUp's REST API in memory, behind a `fetch`: the real `createClickUpApi` talks to it, so a test runs Serra's own
 * HTTP calls and its polling. People write with `say` (top level, or as a reply); every message, edit, reaction and
 * request the bot makes is recorded, with the time it was made, so a test can count requests per tick and minute.
 *
 * Nothing here reaches the network or a real workspace. The token is a fixture value built from its parts, so no
 * secret scanner reads it as a real one; the IDs are made up.
 */

/** A token-shaped fixture, built from its parts. */
const fixtureToken = (user: string, fill: string): string => ['pk', user, `FIXTUREVALUECLICKUP${fill.repeat(13)}`].join('_');
export const CLICKUP_TOKEN = fixtureToken('1111111', '0');
/** Another member's token: shaped right, but not the one the fake accepts. */
export const OTHER_CLICKUP_TOKEN = fixtureToken('2222222', '1');
export const CLICKUP_BOT = { id: '1111111', username: 'Serra' };
export const WORKSPACE = '9000001';

type Json = Record<string, unknown>;
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const fail = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  json(status, { status, message, trace_id: 'trace', timestamp: 0 }, headers);

interface Message { id: string; user_id: string; content: string; date: number; channel: string; parent_message?: string }
export interface Channel { id: string; type: 'CHANNEL' | 'DM' | 'GROUP_DM' }
export interface Request { method: string; path: string; at: number; auth: string | null }

/**
 * `repliesCount`: a reply moves its channel's newest-activity time too (ClickUp doesn't say whether it does).
 */
export const createFakeClickUp = ({ token = CLICKUP_TOKEN, now, latest = 'both', members = [] as { id: string; username: string }[], repliesCount = false }:
  { token?: string; now: () => number; latest?: 'both' | 'none'; members?: { id: string; username: string }[]; repliesCount?: boolean }) => {
  let next = 100;
  const channels = new Map<string, Channel>();
  const messages = new Map<string, Message>();
  const latestAt = new Map<string, number>();
  const requests: Request[] = [];
  const posts: { channel: string; thread: string | null; id: string; content: string }[] = [];
  const edits: { id: string; content: string }[] = [];
  const deleted: string[] = [];
  const reactions: { message: string; reaction: string; on: boolean }[] = [];
  /** The next requests answered 429, until the window resets at this time (epoch ms). */
  let limited = 0;
  let resetAt = 0;
  let refused = false;
  let failing = 0;
  let pending = 0;

  const add = (message: Omit<Message, 'id'>): Message => {
    const made = { ...message, id: `msg-${next++}` };
    messages.set(made.id, made);
    if (!made.parent_message || repliesCount) latestAt.set(made.channel, made.date);
    return made;
  };
  const wire = (message: Message): Json => ({
    id: message.id, user_id: Number(message.user_id), content: message.content, date: message.date, type: 'message',
    parent_channel: message.channel, ...(message.parent_message ? { parent_message: message.parent_message } : {}),
    replies_count: [...messages.values()].filter((each) => each.parent_message === message.id).length, resolved: false,
    links: { reactions: '', replies: '', tagged_users: '' },
  });
  /** Newest first, `limit` at a time from `cursor` (an offset). */
  const page = (items: Message[], query: URLSearchParams): Json => {
    const sorted = items.toSorted((a, b) => b.date - a.date || Number(b.id.slice(4)) - Number(a.id.slice(4)));
    const from = Number(query.get('cursor') ?? 0);
    const limit = Number(query.get('limit') ?? 50);
    const slice = sorted.slice(from, from + limit);
    return { data: slice.map(wire), next_cursor: from + limit < sorted.length ? String(from + limit) : null };
  };

  const route = (method: string, path: string, query: URLSearchParams, body: Json): Response => {
    let match: RegExpExecArray | null;
    if (method === 'GET' && path === '/api/v2/user') return json(200, { user: { id: Number(CLICKUP_BOT.id), username: CLICKUP_BOT.username, email: 'serra@example.com' } });
    if (method === 'GET' && path === '/api/v2/team') {
      return json(200, { teams: [{ id: WORKSPACE, name: 'Acme', members: [{ user: { id: Number(CLICKUP_BOT.id), username: CLICKUP_BOT.username } }, ...members.map((member) => ({ user: { id: Number(member.id), username: member.username } }))] }] });
    }
    const base = `/api/v3/workspaces/${WORKSPACE}/chat`;
    if (!path.startsWith(base)) return fail(404, 'Not found');
    const rest = path.slice(base.length);
    if (method === 'GET' && rest === '/channels') {
      const data = [...channels.values()].map((channel) => {
        const at = latestAt.get(channel.id);
        return {
          id: channel.id, name: channel.id, type: channel.type, visibility: 'PRIVATE', workspace_id: WORKSPACE, archived: false,
          ...(latest === 'both' && at !== undefined ? { latest_comment_at: new Date(at).toISOString(), counts: { latest_comment_at: at } } : { latest_comment_at: 'recently' }),
        };
      });
      const from = Number(query.get('cursor') ?? 0);
      const limit = Number(query.get('limit') ?? 100);
      return json(200, { data: data.slice(from, from + limit), next_cursor: from + limit < data.length ? String(from + limit) : null });
    }
    if ((match = /^\/channels\/([^/]+)\/messages$/.exec(rest))) {
      const channel = decodeURIComponent(match[1] ?? '');
      if (!channels.has(channel)) return fail(404, 'Channel not found');
      if (method === 'GET') return json(200, page([...messages.values()].filter((each) => each.channel === channel && !each.parent_message), query));
      const made = add({ user_id: CLICKUP_BOT.id, content: String(body.content), date: now(), channel });
      posts.push({ channel, thread: null, id: made.id, content: made.content });
      return json(201, wire(made));
    }
    if ((match = /^\/messages\/([^/]+)\/replies$/.exec(rest))) {
      const parent = messages.get(decodeURIComponent(match[1] ?? ''));
      if (!parent) return fail(404, 'Message not found');
      if (method === 'GET') return json(200, page([...messages.values()].filter((each) => each.parent_message === parent.id), query));
      const made = add({ user_id: CLICKUP_BOT.id, content: String(body.content), date: now(), channel: parent.channel, parent_message: parent.id });
      posts.push({ channel: parent.channel, thread: parent.id, id: made.id, content: made.content });
      return json(201, wire(made));
    }
    if ((match = /^\/messages\/([^/]+)\/reactions(?:\/([^/]+))?$/.exec(rest))) {
      const id = decodeURIComponent(match[1] ?? '');
      if (!messages.has(id)) return fail(404, 'Message not found');
      reactions.push({ message: id, reaction: method === 'POST' ? String(body.reaction) : decodeURIComponent(match[2] ?? ''), on: method === 'POST' });
      return method === 'POST' ? json(201, {}) : json(204, null);
    }
    if ((match = /^\/messages\/([^/]+)$/.exec(rest))) {
      const id = decodeURIComponent(match[1] ?? '');
      const message = messages.get(id);
      if (!message) return fail(404, 'Message not found');
      if (method === 'DELETE') { messages.delete(id); deleted.push(id); return json(204, null); }
      message.content = String(body.content);
      edits.push({ id, content: message.content });
      return json(200, wire(message));
    }
    return fail(404, 'Not found');
  };

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== 'https://api.clickup.com') throw new TypeError('fetch failed');
    const auth = new Headers(init?.headers).get('authorization');
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, at: now(), auth });
    pending += 1;
    try {
      // Answered on a later turn, as the network would.
      await new Promise((resolve) => setImmediate(resolve));
      if (refused || auth !== token) return fail(401, 'Token invalid');
      if (limited > 0) {
        limited -= 1;
        return fail(429, 'Rate limit reached', { 'x-ratelimit-reset': String(Math.ceil(resetAt / 1000)), 'x-ratelimit-remaining': '0' });
      }
      if (failing > 0) { failing -= 1; return fail(500, 'Internal'); }
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Json : {};
      return route(method, url.pathname, url.searchParams, body);
    } finally { pending -= 1; }
  };

  return {
    fetch: fetch as typeof globalThis.fetch,
    requests, posts, edits, deleted, reactions,
    addChannel: (channel: Channel) => { channels.set(channel.id, channel); },
    /** Someone writes: at the top of `channel`, or as a reply to `replyTo`. Returns the message's ID. */
    say: ({ from, channel, text, replyTo, at = now() }: { from: string; channel: string; text: string; replyTo?: string; at?: number }): string =>
      add({ user_id: from, content: text, date: at, channel, ...(replyTo ? { parent_message: replyTo } : {}) }).id,
    /** The next `count` requests get a 429 whose window resets at `at`. */
    rateLimit: (count: number, at: number) => { limited = count; resetAt = at; },
    /** Every request from now is refused as a bad token. */
    refuseToken: () => { refused = true; },
    /** The next `count` requests fail with a 500. */
    failNext: (count: number) => { failing = count; },
    /** The bot's own messages in a thread (or at the top of a channel), oldest first. */
    postsIn: (where: { channel?: string; thread?: string | null }) => posts.filter((post) => (where.channel === undefined || post.channel === where.channel) && (where.thread === undefined || post.thread === where.thread)),
    /** Lets every request in flight be answered. */
    idle: async (): Promise<void> => {
      // Done once nothing has been in flight for a few turns in a row: a tick's next request follows the last one's answer.
      for (let round = 0, quiet = 0; round < 500 && quiet < 8; round++) {
        await new Promise((resolve) => setImmediate(resolve));
        quiet = pending > 0 ? 0 : quiet + 1;
      }
    },
  };
};
