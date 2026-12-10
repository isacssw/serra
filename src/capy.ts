// Capy's REST API (https://docs.capy.ai/api-reference/overview), the calls Serra's Capy backend needs: projects,
// models, threads, their messages, follow-ups, interrupt and archive. Capy runs each thread in its own cloud machine
// (or on a Capy Dock the owner runs); Serra only talks HTTPS to `api.capy.ai` with the owner's API key.
//
// Rules this module keeps:
// - The key goes only into the `Authorization` header of a request to Capy's API, never into a URL, an error or a log.
// - Capy's answers are untrusted JSON: every field is narrowed before use, and a body that doesn't hold together is a
//   `CapyError('unreadable')`, never a crash.
// - Errors are fixed sentences keyed by what went wrong (`capySentence`), never Capy's own error text.
import { isRecord, parseJson } from './json-guards.ts';

/** Capy's API base. The older `https://capy.ai/api/v1` is retired. */
const CAPY_API_BASE = 'https://api.capy.ai/api/v1';

/** A read (a thread, a page of messages, the project list): quick, so a hung connection fails the poll, not the job. */
const CAPY_READ_TIMEOUT_MS = 15_000;
/** Creating a thread or sending a message: Capy answers once it's queued, before the agent works on it. */
const CAPY_WRITE_TIMEOUT_MS = 30_000;

/** What went wrong talking to Capy, as Serra tells the owner. */
export type CapyProblem = 'unauthorized' | 'forbidden' | 'payment' | 'not_found' | 'rate_limited' | 'offline' | 'invalid' | 'server' | 'unreadable' | 'no_key';

export class CapyError extends Error {
  readonly code: CapyProblem;
  /** Capy's `_tag` (`capy/ThreadNotFound`), when its answer had one. A name, never a value. */
  readonly tag: string | null;
  /** Seconds Capy asked to wait (`retry-after`), for a 429. */
  readonly retryAfter: number | null;
  constructor(code: CapyProblem, tag: string | null = null, retryAfter: number | null = null) {
    super(capySentence(code));
    this.name = 'CapyError';
    this.code = code;
    this.tag = tag;
    this.retryAfter = retryAfter;
  }
}

/** The fixed sentence for a problem: what a job's failure, the Check line and doctor say. Never Capy's own text. */
export const capySentence = (problem: CapyProblem): string => {
  switch (problem) {
    case 'unauthorized': return 'Capy refused the API key. Add a new key in Settings › Worker (Capy › Settings › API makes one).';
    case 'forbidden': return 'Capy’s API key can’t do that. Give its user read-write access to the project in Capy.';
    case 'payment': return 'Capy needs a paid plan or credits for that. Check billing in Capy.';
    case 'not_found': return 'Capy has no such thread or project, or the key can’t see it.';
    case 'rate_limited': return 'Capy is limiting requests. Serra tries again shortly.';
    case 'offline': return 'Can’t reach Capy (api.capy.ai).';
    case 'invalid': return 'Capy refused the request.';
    case 'server': return 'Capy had an error. Serra tries again shortly.';
    case 'unreadable': return 'Capy’s answer couldn’t be read.';
    case 'no_key': return 'Capy has no API key yet. Add one in Settings › Worker.';
  }
};

/** A Capy API key as Capy mints it: `capy_` and random letters, digits, `_` or `-`. */
export const CAPY_KEY = /^capy_[A-Za-z0-9_-]{20,200}$/;

/** A Capy id as Serra puts it in a URL path or a body: letters, digits, `_`, `-`, `.`, `:`; never empty. */
const CAPY_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/;
export const isCapyId = (value: unknown): value is string => typeof value === 'string' && CAPY_ID.test(value);

/** Thread states, as Capy documents them. `waiting` resumes on its own (CI, a timer, a subagent): it isn't the owner's. */
type CapyStatus = 'working' | 'waiting' | 'idle' | 'failed' | 'archived';
const STATUSES: readonly CapyStatus[] = ['working', 'waiting', 'idle', 'failed', 'archived'];
const statusOf = (value: unknown): CapyStatus | null => STATUSES.find((status) => status === value) ?? null;

export interface CapyThread {
  id: string;
  projectId: string | null;
  title: string | null;
  status: CapyStatus;
  archived: boolean;
  /** Capy waits on the owner: an approval, a credential, credits. `ask.kind` says which. */
  needsYou: boolean;
  ask: { kind: string; text: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

export interface CapyMessage {
  id: string;
  source: 'user' | 'assistant' | 'tool';
  text: string;
  createdAt: string;
}

export interface CapyProject {
  id: string;
  name: string;
  repos: { repoFullName: string; baseBranch: string | null }[];
}

export interface CapyModel {
  id: string;
  name: string;
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const parseCapyThread = (value: unknown): CapyThread | null => {
  const status = isRecord(value) ? statusOf(value.status) : null;
  if (!isRecord(value) || !isCapyId(value.id) || status === null) return null;
  const ask = isRecord(value.ask) && typeof value.ask.kind === 'string' ? { kind: value.ask.kind, text: str(value.ask.text) } : null;
  return {
    id: value.id,
    projectId: str(value.projectId),
    title: str(value.title),
    status,
    archived: value.archived === true || status === 'archived',
    needsYou: value.needsYou === true || ask !== null,
    ask,
    createdAt: str(value.createdAt) ?? '',
    updatedAt: str(value.updatedAt) ?? str(value.createdAt) ?? '',
  };
};

const parseMessage = (value: unknown): CapyMessage | null => {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id) return null;
  if (value.source !== 'user' && value.source !== 'assistant' && value.source !== 'tool') return null;
  return { id: value.id, source: value.source, text: str(value.text) ?? '', createdAt: str(value.createdAt) ?? '' };
};

const parseProject = (value: unknown): CapyProject | null => {
  if (!isRecord(value) || !isCapyId(value.id)) return null;
  const repos = Array.isArray(value.repos) ? value.repos.flatMap((repo) => (isRecord(repo) && typeof repo.repoFullName === 'string'
    ? [{ repoFullName: repo.repoFullName, baseBranch: str(repo.baseBranch) }] : [])) : [];
  return { id: value.id, name: str(value.name) ?? value.id, repos };
};

const parseModel = (value: unknown): CapyModel | null =>
  isRecord(value) && typeof value.id === 'string' && value.id ? { id: value.id, name: str(value.name) ?? value.id } : null;

/** What Serra asks Capy to start: a thread in a project, its first message, and optionally a model and a Dock. */
interface CapyCreate {
  /** Makes a retried create return the same thread (Capy's idempotency key). */
  requestId: string;
  projectId: string;
  title: string;
  message: string;
  model?: string;
  dock?: string;
}

export interface CapyClient {
  projects: () => Promise<CapyProject[]>;
  models: () => Promise<{ models: CapyModel[]; defaultModel: string | null }>;
  create: (input: CapyCreate) => Promise<CapyThread>;
  thread: (threadId: string) => Promise<CapyThread>;
  /** A project's threads, newest first as Capy lists them, following its cursor for at most `pages` pages. */
  threads: (projectId: string, pages?: number) => Promise<CapyThread[]>;
  /** One page of a thread's transcript after `after` (from the oldest without it), and the cursor to carry on from. */
  messages: (threadId: string, after: string | null) => Promise<{ items: CapyMessage[]; cursor: string | null }>;
  send: (threadId: string, text: string, delivery: 'queue' | 'steer', clientKey: string) => Promise<void>;
  interrupt: (threadId: string) => Promise<void>;
  archive: (threadId: string) => Promise<void>;
}

export interface CapyClientOptions {
  /** The owner's API key, read right before each request (a rotated key applies at once). */
  apiKey: () => Promise<string>;
  /** Tests pass a fake; Node's `fetch` otherwise. */
  fetch?: typeof fetch;
  baseUrl?: string;
}

const problemOf = (status: number): CapyProblem => {
  if (status === 401) return 'unauthorized';
  if (status === 402) return 'payment';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'invalid';
};

const pathId = (id: string): string => {
  if (!isCapyId(id)) throw new CapyError('invalid');
  return encodeURIComponent(id);
};

export const createCapyClient = ({ apiKey, fetch: fetchApi = fetch, baseUrl = CAPY_API_BASE }: CapyClientOptions): CapyClient => {
  const call = async (method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<unknown> => {
    let key: string;
    try { key = (await apiKey()).trim(); } catch { throw new CapyError('no_key'); }
    if (!key) throw new CapyError('no_key');
    let response: Response;
    try {
      response = await fetchApi(`${baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new CapyError('offline');
    }
    let text = '';
    try { text = await response.text(); } catch { /* an empty answer */ }
    const parsed = text ? parseJson(text) : undefined;
    if (!response.ok) {
      const tag = isRecord(parsed) && typeof parsed._tag === 'string' ? parsed._tag.slice(0, 80) : null;
      const header = Number(response.headers.get('retry-after'));
      const retryAfter = Number.isFinite(header) && header > 0 ? header : (isRecord(parsed) && typeof parsed.retryAfterSeconds === 'number' ? parsed.retryAfterSeconds : null);
      throw new CapyError(problemOf(response.status), tag, retryAfter);
    }
    if (text && parsed === undefined) throw new CapyError('unreadable');
    return parsed;
  };

  const threadOf = (value: unknown): CapyThread => {
    const thread = parseCapyThread(value);
    if (!thread) throw new CapyError('unreadable');
    return thread;
  };

  return {
    projects: async () => {
      const body = await call('GET', '/projects', undefined, CAPY_READ_TIMEOUT_MS);
      if (!isRecord(body) || !Array.isArray(body.items)) throw new CapyError('unreadable');
      return body.items.flatMap((item) => parseProject(item) ?? []);
    },
    models: async () => {
      const body = await call('GET', '/models', undefined, CAPY_READ_TIMEOUT_MS);
      if (!isRecord(body) || !Array.isArray(body.items)) throw new CapyError('unreadable');
      const defaultModel = isRecord(body.default) && typeof body.default.modelId === 'string' ? body.default.modelId : null;
      return { models: body.items.flatMap((item) => parseModel(item) ?? []), defaultModel };
    },
    create: async (input) => threadOf(await call('POST', '/threads', {
      requestId: input.requestId,
      projectId: input.projectId,
      title: input.title,
      message: input.message,
      ...(input.model ? { model: { modelId: input.model } } : {}),
      ...(input.dock ? { dock: input.dock } : {}),
    }, CAPY_WRITE_TIMEOUT_MS)),
    thread: async (threadId) => threadOf(await call('GET', `/threads/${pathId(threadId)}`, undefined, CAPY_READ_TIMEOUT_MS)),
    threads: async (projectId, pages = 3) => {
      const found: CapyThread[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < pages; page += 1) {
        const query = new URLSearchParams({ projectId, limit: '50', ...(cursor ? { cursor } : {}) });
        const body = await call('GET', `/threads?${query.toString()}`, undefined, CAPY_READ_TIMEOUT_MS);
        if (!isRecord(body) || !Array.isArray(body.items)) throw new CapyError('unreadable');
        found.push(...body.items.flatMap((item) => parseCapyThread(item) ?? []));
        cursor = str(body.cursor);
        if (!cursor) break;
      }
      return found;
    },
    messages: async (threadId, after) => {
      const query = new URLSearchParams({ limit: '200', ...(after ? { after } : {}) });
      const body = await call('GET', `/threads/${pathId(threadId)}/messages?${query.toString()}`, undefined, CAPY_READ_TIMEOUT_MS);
      if (!isRecord(body) || !Array.isArray(body.items)) throw new CapyError('unreadable');
      return { items: body.items.flatMap((item) => parseMessage(item) ?? []), cursor: str(body.cursor) };
    },
    send: async (threadId, text, delivery, clientKey) => {
      await call('POST', `/threads/${pathId(threadId)}/message`, { text, delivery, clientKey }, CAPY_WRITE_TIMEOUT_MS);
    },
    interrupt: async (threadId) => {
      await call('POST', `/threads/${pathId(threadId)}/interrupt`, undefined, CAPY_WRITE_TIMEOUT_MS);
    },
    archive: async (threadId) => {
      await call('POST', `/threads/${pathId(threadId)}/archive`, undefined, CAPY_WRITE_TIMEOUT_MS);
    },
  };
};

/** The GitHub `owner/repo` a remote URL names, or null. */
export const githubRepoOf = (url: string): string | null => /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null;

/**
 * The Capy project a job's repository runs in: the configured one when set, else the one project that holds the repo
 * (matched case-insensitively). Null when none, or more than one, does: the owner picks one in Settings › Worker.
 */
export const capyProjectFor = (projects: CapyProject[], repo: string | null, configured: string | null): CapyProject | null => {
  if (configured) return projects.find((project) => project.id === configured) ?? null;
  if (!repo) return null;
  const wanted = repo.toLowerCase();
  const holding = projects.filter((project) => project.repos.some((each) => each.repoFullName.toLowerCase() === wanted));
  return holding.length === 1 ? holding[0]! : null;
};
