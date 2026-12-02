/**
 * Live daemon status over a Unix socket in the profile (`status.sock`, mode 600, no TCP port).
 *
 * The daemon runs the server: every client gets a `BotStatus` snapshot when it connects, then each `BotEvent` as it
 * happens and a new snapshot whenever the status changes. The app runs the client, `subscribeStatus()`, which reports
 * `stopped` while the socket is missing or after it closes, and reconnects when the daemon comes back.
 *
 * Wire format: one JSON `StatusMessage` per line. A client may send two kinds of request. A `NamesRequest` line: the
 * daemon answers that client only with a `NamesReply`, the Slack names it knows for those IDs (APP-29, SERRA-55), so
 * the app shows names without reading the bot token. Only names cross the socket, never the token. A `RunRequest`
 * line: the app's work on an ACP agent (a task, the interview, a reply or an answer in a transcript), which the daemon
 * runs because an ACP agent lives in the process that started it; it answers with a `RunReply`. Anything else a client
 * sends is ignored, and a daemon started without a resolver or a run handler ignores those requests too.
 *
 * This file must stay free of Slack/Bolt imports: the Electron main process bundles `subscribeStatus()` and
 * `requestNames()`. The daemon passes its resolver in (`StatusServerOptions.names`). `slack-names.ts` only lends
 * its ID checks; it loads Bolt lazily, inside `slackApiLookup`, which this file never calls.
 */
import { chmodSync, lstatSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import type { BotEvent, BotStatus, Job } from './contracts.ts';
import { isBoolean, isNonEmptyString, isNumber, isOneOf, isOptional, isRecord, isRecordOf, isString, parseJson } from './lib/guards.ts';
import { isSlackBotId, isSlackChannelId, isSlackUserId } from './slack-names.ts';

const STATUS_SOCKET = 'status.sock';

export const statusSocketPath = (profileDir: string): string => join(profileDir, STATUS_SOCKET);

/** One line on the socket. */
export type StatusMessage =
  | { type: 'status'; status: BotStatus }
  | { type: 'event'; event: BotEvent };

/** What a client sends to have Slack IDs named: member and bot IDs in `users`, channel IDs in `channels`. */
export interface NamesRequest { type: 'names'; users: string[]; channels: string[] }

/** The daemon's answer to one `NamesRequest`: `id → name` for the IDs it could name. Others are left out. */
export interface NamesReply { type: 'names'; users: Record<string, string>; channels: Record<string, string> }

/** Names what it can; never throws on purpose (a throw is caught and answered with no names). */
export type NamesResolver = (ids: { users: string[]; channels: string[] }) => Promise<{ users: Record<string, string>; channels: Record<string, string> }>;

/** The status the daemon reports about itself while it runs. */
export type UpStatus = Extract<BotStatus, { state: 'up' }>;

/** A client that reads slower than the daemon writes is dropped past this much unsent data, so it can't grow memory. */
const MAX_BUFFERED = 1024 * 1024;
/** A client line longer than this (a request without its newline, or garbage) drops the client. */
export const MAX_REQUEST_BYTES = 16 * 1024;
/** At most this many IDs per `NamesRequest`; the rest are left out and can be asked again. */
export const MAX_NAME_IDS = 200;
/** A name longer than this isn't a Slack name: it's left out of the reply. */
const MAX_NAME_LENGTH = 200;
/** macOS limits a socket path to 104 bytes including the terminator. */
const MAX_PATH_BYTES = 103;

/** A field as text: strings as they are, numbers and booleans spelled out, anything else (an object, null) empty, never `[object Object]`. */
const str = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';

/**
 * The daemon's event as the app sees it, or null for events the app doesn't show (progress lines, question
 * bookkeeping). Takes the same `(name, fields)` the daemon gives `eventLog`, so the socket and `events.jsonl` agree.
 */
export const toBotEvent = (name: string, fields: Record<string, unknown>, at: string): BotEvent | null => {
  const key = str(fields.key);
  switch (name) {
    case 'job_started':
      return { at, event: 'job_started', key, t3ThreadId: str(fields.t3ThreadId), requester: str(fields.requester) };
    case 'reply': {
      const kind = fields.kind;
      if (kind !== 'reply' && kind !== 'quiet' && kind !== 'status_posted' && kind !== 'status_edited') return null;
      return {
        at, event: 'reply', key, kind,
        ...(typeof fields.needsOwner === 'boolean' ? { needsOwner: fields.needsOwner } : {}),
        ...(fields.notice === true ? { notice: true } : {}),
      };
    }
    case 'needs_owner':
      return { at, event: 'needs_owner', key };
    case 'failure':
      return { at, event: 'failure', key, error: str(fields.error) };
    default:
      return null;
  }
};

/**
 * Counts for the status line, from `state.json`'s jobs. A job needs the owner while the owner was pinged for a blocker
 * and hasn't answered, or while its run waits on something only T3 can show (a token, an approval). A question shown
 * in Slack waits on the requester, so it counts as neither. A job is running while someone's request still waits for its
 * reply.
 */
export const jobCounts = (jobs: Iterable<Job>): UpStatus['counts'] => {
  let needsYou = 0;
  let running = 0;
  for (const job of jobs) {
    const waiting = job.phase.state === 'waiting';
    /** Told to answer in T3: a wait with no card in the chat. */
    const told = job.phase.state === 'waiting' && !job.phase.card;
    if (job.ownerAskOpen === true || told) needsYou += 1;
    else if (job.loadingRequested === true && !waiting) running += 1;
  }
  return { needsYou, running };
};

const line = (message: StatusMessage): string => `${JSON.stringify(message)}\n`;

const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

/** Resolves true when something accepts connections at `path`. */
const answers = (path: string): Promise<boolean> => new Promise((resolve) => {
  const probe = createConnection(path);
  probe.once('connect', () => { probe.destroy(); resolve(true); });
  probe.once('error', () => resolve(false));
});

/**
 * Clears a socket file left by a daemon that crashed. A socket another process still answers on, or a path that
 * isn't a socket, is left alone and stops startup.
 */
const clearStale = async (path: string): Promise<void> => {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (errnoCode(error) === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) throw new Error(`${path} exists and is not a socket; move it away so the status socket can start.`);
  if (await answers(path)) throw new Error(`Another process is serving ${path}. Is a second daemon running on this profile?`);
  rmSync(path, { force: true });
};

export interface StatusServerOptions {
  profileDir: string;
  /** The daemon's current status. Called for each new client and after each event. */
  status: () => UpStatus;
  now?: () => Date;
  /** Answers `NamesRequest`s. Without it, clients only read, as before. */
  names?: NamesResolver;
  /** Does `RunRequest`s. Without it, they get no answer. */
  runs?: RunHandler;
}

/** The app's work on an ACP agent, which the daemon runs (see the header). `id` matches the reply to the request. */
export type RunOp =
  | { op: 'task'; request: string }
  | { op: 'interview' }
  | { op: 'send'; backend: string; threadId: string; message: string }
  | { op: 'answer'; backend: string; threadId: string; requestId: string; answers: Record<string, unknown> }
  /** A fixed test message to the owner in one chat the bot serves (`serra channel test`, docs/cli.md). */
  | { op: 'test'; chat: string };
export type RunRequest = { type: 'run'; id: string } & RunOp;
type RunReply = { type: 'run'; id: string } & ({ ok: true; value: unknown } | { ok: false; error: string });
type RunHandler = (request: RunRequest) => Promise<unknown>;

const short = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;

/** A valid `RunRequest` from one client line, or null. */
const parseRunRequest = (text: string): RunRequest | null => {
  const value = parseJson(text);
  if (!isRecord(value) || value.type !== 'run' || !short(value.id, 64)) return null;
  const base = { type: 'run' as const, id: value.id };
  if (value.op === 'task' && short(value.request, 8_000)) return { ...base, op: 'task', request: value.request };
  if (value.op === 'interview') return { ...base, op: 'interview' };
  if (value.op === 'test' && short(value.chat, 32)) return { ...base, op: 'test', chat: value.chat };
  if (!short(value.backend, 80) || !short(value.threadId, 200)) return null;
  if (value.op === 'send' && short(value.message, 8_000)) return { ...base, op: 'send', backend: value.backend, threadId: value.threadId, message: value.message };
  if (value.op === 'answer' && short(value.requestId, 200) && isRecord(value.answers)) {
    return { ...base, op: 'answer', backend: value.backend, threadId: value.threadId, requestId: value.requestId, answers: value.answers };
  }
  return null;
};

const unique = (value: unknown, valid: (id: string) => boolean): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length <= 32 && valid(id)))] : [];

/**
 * A valid `NamesRequest` from one client line, or null. IDs that aren't Slack member, bot or channel IDs are dropped,
 * and at most `MAX_NAME_IDS` are kept.
 */
export const parseNamesRequest = (text: string): Omit<NamesRequest, 'type'> | null => {
  const value = parseJson(text);
  if (!isRecord(value) || value.type !== 'names') return null;
  const users = unique(value.users, (id) => isSlackUserId(id) || isSlackBotId(id)).slice(0, MAX_NAME_IDS);
  const channels = unique(value.channels, isSlackChannelId).slice(0, MAX_NAME_IDS - users.length);
  if (users.length + channels.length === 0) return null;
  return { users, channels };
};

/** Only the names asked for, and only strings that look like names: whatever the resolver returned, nothing else goes out. */
const pick = (asked: string[], names: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!isRecord(names)) return out;
  for (const id of asked) {
    const name = names[id];
    if (typeof name === 'string' && name.trim() && name.length <= MAX_NAME_LENGTH) out[id] = name;
  }
  return out;
};

export interface StatusServer {
  path: string;
  /** Sends the daemon's event to every client, when the app shows that kind of event. Then refreshes the status. */
  publish: (name: string, fields: Record<string, unknown>) => void;
  /** Sends a new status snapshot to every client if it changed since the last one. */
  refresh: () => void;
  /** Stops listening, disconnects clients and removes the socket file. */
  close: () => Promise<void>;
  /** The same as `close`, synchronous, for `process.on('exit')`: only removes the socket file. */
  removeSocketFile: () => void;
}

/**
 * Starts the daemon's status socket. Only the owner can connect: the file is created with mode 600.
 * Status and events are best effort and never throw into the bot's work.
 */
export const startStatusServer = async (deps: StatusServerOptions): Promise<StatusServer> => {
  const { profileDir, status, now = () => new Date(), names } = deps;
  const path = statusSocketPath(profileDir);
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new Error(`The status socket path is too long for a Unix socket: ${path}`);
  await clearStale(path);

  const clients = new Set<Socket>();
  let last = '';

  const send = (socket: Socket, text: string): void => {
    if (socket.destroyed) return;
    if (socket.writableLength > MAX_BUFFERED) { socket.destroy(); return; }
    socket.write(text);
  };
  const broadcast = (text: string): void => { for (const socket of clients) send(socket, text); };
  const snapshot = (): string => line({ type: 'status', status: status() });

  /**
   * Reads one client's lines and answers its name requests, one at a time: a request sent while the last one is
   * still being looked up is dropped. A failing lookup answers with no names; nothing here throws into the bot.
   */
  const listenForRequests = (socket: Socket, resolve: NamesResolver | undefined, runs: RunHandler | undefined): void => {
    let buffer = '';
    let busy = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let end = buffer.indexOf('\n');
      while (end !== -1) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
        if (text.length > MAX_REQUEST_BYTES) continue;
        const run = runs ? parseRunRequest(text) : null;
        if (run && runs) {
          void runs(run).then(
            (value): RunReply => ({ type: 'run', id: run.id, ok: true, value: value ?? null }),
            (error: unknown): RunReply => ({ type: 'run', id: run.id, ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) }),
          ).then((reply) => send(socket, `${JSON.stringify(reply)}\n`));
          continue;
        }
        if (busy || !resolve) continue;
        const request = parseNamesRequest(text);
        if (!request) continue;
        busy = true;
        void (async () => {
          let found: Awaited<ReturnType<NamesResolver>> | null = null;
          try { found = await resolve(request); } catch { /* Answered with no names. */ }
          const reply: NamesReply = { type: 'names', users: pick(request.users, found?.users), channels: pick(request.channels, found?.channels) };
          send(socket, `${JSON.stringify(reply)}\n`);
        })().catch(() => {}).finally(() => { busy = false; });
      }
      // An unfinished line past the cap is not a request: the client goes, so it can't grow the daemon's memory.
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) { buffer = ''; socket.destroy(); }
    });
  };

  const server: Server = createServer((socket) => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => socket.destroy());
    if (names || deps.runs) listenForRequests(socket, names, deps.runs);
    else socket.on('data', () => {}); // Clients only read.
    try {
      // A change since the last snapshot goes to everyone, so earlier clients don't fall behind the new one.
      const next = snapshot();
      if (next === last) send(socket, next);
      else { last = next; broadcast(next); }
    } catch {
      socket.destroy();
    }
  });
  server.on('error', () => {}); // After listening, a failing server must not crash the daemon.

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // bind() runs inside listen(), so the umask covers the moment the file is created: it is never readable by others.
    const previous = process.umask(0o177);
    try {
      server.listen(path, () => { server.off('error', reject); resolve(); });
    } finally {
      process.umask(previous);
    }
  });
  chmodSync(path, 0o600);

  const refresh = (): void => {
    if (clients.size === 0) return;
    try {
      const next = snapshot();
      if (next === last) return;
      last = next;
      broadcast(next);
    } catch {
      // A status that can't be read now is sent with the next change.
    }
  };

  let closed: Promise<void> | null = null;
  const removeSocketFile = (): void => { rmSync(path, { force: true }); };

  return {
    path,
    publish: (name, fields) => {
      const event = toBotEvent(name, fields, now().toISOString());
      if (event && clients.size > 0) broadcast(line({ type: 'event', event }));
      refresh();
    },
    refresh,
    removeSocketFile,
    close: () => {
      closed ??= new Promise<void>((resolve) => {
        server.close(() => { removeSocketFile(); resolve(); });
        for (const socket of clients) socket.destroy();
      });
      return closed;
    },
  };
};

/** A `BotStatus` as the daemon sends it: every field the app reads, with its type. */
export const isBotStatus = (value: unknown): value is BotStatus => {
  if (!isRecord(value)) return false;
  if (value.state === 'stopped') return true;
  return value.state === 'up' && Number.isSafeInteger(value.pid) && isString(value.startedAt) && isBoolean(value.slackConnected)
    && isRecord(value.counts) && isNumber(value.counts.needsYou) && isNumber(value.counts.running);
};

const isReplyKind = isOneOf('reply', 'quiet', 'status_posted', 'status_edited');

/** A `BotEvent` the app knows, with the fields of its kind. An event name the app doesn't know yet is rejected. */
export const isBotEvent = (value: unknown): value is BotEvent => {
  if (!isRecord(value) || !isString(value.at) || !isString(value.key)) return false;
  switch (value.event) {
    case 'job_started': return isString(value.t3ThreadId) && isString(value.requester);
    case 'reply': return isReplyKind(value.kind) && isOptional(isBoolean)(value.needsOwner) && isOptional(isBoolean)(value.notice);
    case 'needs_owner': return true;
    case 'failure': return isString(value.error);
    default: return false;
  }
};

/** One line from the daemon the subscriber may deliver: a well-formed status or a known, well-formed event. */
const isStatusMessage = (value: unknown): value is StatusMessage => {
  if (!isRecord(value)) return false;
  if (value.type === 'status') return isBotStatus(value.status);
  if (value.type === 'event') return isBotEvent(value.event);
  return false;
};

export interface SubscribeOptions {
  /** How long to wait before trying the socket again after it is missing or closed. 0 doesn't retry. Default 2 s. */
  retryMs?: number;
}

export interface StatusSubscription {
  close: () => void;
}

/**
 * Follows the daemon's status socket in `profileDir`. The listener gets `{ type: 'status', status: { state: 'stopped' } }`
 * once whenever the daemon is unreachable (socket missing, refused, or closed), then the daemon's snapshot and events
 * when it is up. Never throws: a broken socket is just "stopped".
 */
export const subscribeStatus = (
  profileDir: string,
  listener: (message: StatusMessage) => void,
  { retryMs = 2_000 }: SubscribeOptions = {},
): StatusSubscription => {
  const path = statusSocketPath(profileDir);
  let closed = false;
  let socket: Socket | null = null;
  let timer: NodeJS.Timeout | null = null;
  let reported: 'up' | 'stopped' | null = null;

  const deliver = (message: StatusMessage): void => {
    if (closed) return;
    if (message.type === 'status') reported = message.status.state;
    try { listener(message); } catch { /* A listener's failure is its own. */ }
  };

  const stopped = (): void => {
    if (reported !== 'stopped') deliver({ type: 'status', status: { state: 'stopped' } });
  };

  const connect = (): void => {
    timer = null;
    if (closed) return;
    let buffer = '';
    const current = createConnection(path);
    socket = current;
    current.setEncoding('utf8');
    current.on('data', (chunk: string) => {
      buffer += chunk;
      let end = buffer.indexOf('\n');
      while (end !== -1) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
        const parsed = parseJson(text);
        if (isStatusMessage(parsed)) deliver(parsed);
      }
    });
    current.on('error', () => {}); // 'close' follows and reports it.
    current.on('close', () => {
      if (socket === current) socket = null;
      if (closed) return;
      stopped();
      if (retryMs > 0) timer = setTimeout(connect, retryMs);
    });
  };

  connect();
  return {
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      socket?.destroy();
    },
  };
};

export interface RequestNamesOptions {
  /** How long to wait for the daemon's answer. A daemon that never answers (stopped, or older than SERRA-55) gives null. */
  timeoutMs?: number;
}

const isNameMap = isRecordOf(isNonEmptyString);

/** The daemon's answer to a names request: `id → name` maps whose every name is a string. */
export const isNamesReply = (value: unknown): value is NamesReply =>
  isRecord(value) && value.type === 'names' && isNameMap(value.users) && isNameMap(value.channels);

/**
 * Asks the daemon in `profileDir` to name these Slack IDs, on a connection of its own that closes after the answer.
 * Resolves the daemon's `NamesReply`, or null when there is no daemon, it doesn't answer name requests (an older
 * bot), or it doesn't answer in time. Never rejects. The status lines the daemon sends first are skipped.
 */
export const requestNames = (
  profileDir: string,
  ids: { users?: string[]; channels?: string[] },
  { timeoutMs = 15_000 }: RequestNamesOptions = {},
): Promise<NamesReply | null> => new Promise((resolve) => {
  let done = false;
  let buffer = '';
  const socket = createConnection(statusSocketPath(profileDir));
  const finish = (reply: NamesReply | null): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket.destroy();
    resolve(reply);
  };
  const timer = setTimeout(() => finish(null), timeoutMs);
  socket.setEncoding('utf8');
  socket.on('connect', () => {
    const request: NamesRequest = { type: 'names', users: ids.users ?? [], channels: ids.channels ?? [] };
    socket.write(`${JSON.stringify(request)}\n`);
  });
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let end = buffer.indexOf('\n');
    while (end !== -1 && !done) {
      const text = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf('\n');
      const parsed = parseJson(text);
      if (isNamesReply(parsed)) finish(parsed);
    }
    // Status lines are small; a daemon that sends something this large without a newline isn't one we talk to.
    if (buffer.length > MAX_BUFFERED) finish(null);
  });
  socket.on('error', () => finish(null));
  socket.on('close', () => finish(null));
});

/**
 * Asks the daemon in `profileDir` to do a `RunRequest` and resolves its value. Rejects with the daemon's own sentence,
 * or with one saying the bot must run, when there is no daemon or it doesn't answer in time.
 */
export const requestRun = (profileDir: string, request: RunOp, {
  timeoutMs = 120_000, notRunningText = 'Start the bot first: an ACP agent runs in the bot.', timeoutText = 'The bot didn’t answer in time. Check it’s running, then try again.',
}: { timeoutMs?: number; notRunningText?: string; timeoutText?: string } = {}): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    let done = false;
    let buffer = '';
    const socket = createConnection(statusSocketPath(profileDir));
    const finish = (error: Error | null, value?: unknown): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const notRunning = (): Error => new Error(notRunningText);
    const timer = setTimeout(() => finish(new Error(timeoutText)), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => { socket.write(`${JSON.stringify({ ...request, type: 'run', id })}\n`); });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let end = buffer.indexOf('\n');
      while (end !== -1 && !done) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
        const parsed = parseJson(text);
        if (isRecord(parsed) && parsed.type === 'run' && parsed.id === id) {
          if (parsed.ok === true) finish(null, parsed.value);
          else finish(new Error(typeof parsed.error === 'string' ? parsed.error : 'The bot couldn’t do that.'));
        }
      }
      if (buffer.length > MAX_BUFFERED) finish(notRunning());
    });
    socket.on('error', () => finish(notRunning()));
    socket.on('close', () => finish(notRunning()));
  });
