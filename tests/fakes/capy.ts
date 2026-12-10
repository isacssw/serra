// Capy's REST API in memory, as a `fetch`: the routes Serra calls, shaped like Capy's OpenAPI spec
// (https://docs.capy.ai/openapi.json). It records every request (with whether the key was right), so tests can see
// exactly what Serra sent, and lets a test fail one route or the whole network.

/** A key shaped like Capy's (`capy_` and 43 characters), made here so no key-looking text sits in the repo. */
export const CAPY_TEST_KEY = `capy_${'t3st'.repeat(10)}abc`;

export interface FakeCapyThread {
  id: string;
  projectId: string | null;
  title: string | null;
  status: 'working' | 'waiting' | 'idle' | 'failed' | 'archived';
  archived: boolean;
  needsYou?: boolean;
  ask?: { key: string; kind: string; text: string | null; causeKey: string | null };
  createdAt: string;
  updatedAt: string;
}

export interface FakeCapyMessage { id: string; source: 'user' | 'assistant' | 'tool'; text: string; createdAt: string }

interface FakeCapyCall { method: string; path: string; query: Record<string, string>; body: unknown; authorized: boolean }

export const createFakeCapy = ({ key = CAPY_TEST_KEY, now = () => new Date('2026-12-10T10:00:00Z') }: { key?: string; now?: () => Date } = {}) => {
  const projects = [
    { id: 'project_acme', name: 'Acme', description: null, code: 'ACME', visibility: 'org', repos: [{ repoFullName: 'acme/project', baseBranch: 'main', mode: 'write' }], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
    { id: 'project_docs', name: 'Docs', description: null, code: 'DOCS', visibility: 'org', repos: [{ repoFullName: 'acme/docs', baseBranch: 'main', mode: 'write' }], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
  ];
  const models = { items: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }, { id: 'gpt-6', name: 'GPT-6' }], default: { modelId: 'claude-sonnet-5-5', source: 'org', skipped: [] } };
  const threads = new Map<string, FakeCapyThread>();
  const transcripts = new Map<string, FakeCapyMessage[]>();
  const requests = new Map<string, string>();
  const calls: FakeCapyCall[] = [];
  let seq = 0;
  let messageSeq = 0;
  /** Messages per page, so tests can make Serra follow the cursor. */
  let pageSize = 200;
  /** Capy ends a direction with a null cursor (`null`), or keeps handing back the last id (`last`). */
  let endCursor: 'null' | 'last' = 'null';
  /** Makes a route answer with an error: `(method, path) => status`, or nothing to answer normally. */
  let fail: ((method: string, path: string) => number | 'network' | undefined) | null = null;

  const stamp = (): string => now().toISOString();
  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const addMessage = (threadId: string, source: FakeCapyMessage['source'], text: string): FakeCapyMessage => {
    messageSeq += 1;
    const message = { id: `01KMSG${String(messageSeq).padStart(8, '0')}`, source, text, createdAt: stamp() };
    transcripts.set(threadId, [...(transcripts.get(threadId) ?? []), message]);
    const thread = threads.get(threadId);
    if (thread) thread.updatedAt = message.createdAt;
    return message;
  };
  const threadBody = (thread: FakeCapyThread) => ({
    ...thread, authorId: 'user_1', previousAuthorId: null, titleCustom: false, lastModelId: null, queuedAt: null, linearIssue: null,
    pullRequestAuthor: null, usage: { llmCredits: 0, imageCredits: 0, vmCredits: 0, totalCredits: 0 }, lastActivityAt: thread.updatedAt,
    hasUnreads: false, mentionCount: 0, owed: false, member: true,
    ...(thread.needsYou ? { needsYou: true } : {}),
  });
  const notFound = (tag: string): Response => json(404, { _tag: tag });

  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const authorized = headers.get('authorization') === `Bearer ${key}`;
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace(/^\/api\/v1/, '');
    calls.push({ method, path, query: Object.fromEntries(url.searchParams), body, authorized });
    if (url.origin !== 'https://api.capy.ai' || !url.pathname.startsWith('/api/v1/')) return json(404, { _tag: 'capy/NotFound' });
    const failure = fail?.(method, path);
    if (failure === 'network') throw new TypeError('fetch failed');
    if (failure === 429) return json(429, { _tag: 'capy/RateLimited', retryAfterSeconds: 5 }, { 'retry-after': '5' });
    if (failure) return json(failure, { _tag: 'capy/Error', message: 'Capy’s own words, which Serra must not show' });
    if (!authorized) return json(401, { _tag: 'capy/Unauthorized' });

    if (method === 'GET' && path === '/projects') return json(200, { items: projects });
    if (method === 'GET' && path === '/models') return json(200, models);
    if (method === 'POST' && path === '/threads') {
      const input = body as { requestId: string; projectId: string; title?: string; message: string };
      if (!projects.some((project) => project.id === input.projectId)) return notFound('capy/ProjectNotFound');
      const known = requests.get(input.requestId);
      if (known) return json(200, threadBody(threads.get(known)!));
      seq += 1;
      const id = `jam_01THREAD${String(seq).padStart(4, '0')}`;
      const thread: FakeCapyThread = { id, projectId: input.projectId, title: input.title ?? null, status: 'working', archived: false, createdAt: stamp(), updatedAt: stamp() };
      threads.set(id, thread);
      requests.set(input.requestId, id);
      addMessage(id, 'user', input.message);
      return json(200, threadBody(thread));
    }
    if (method === 'GET' && path === '/threads') {
      const items = [...threads.values()].filter((thread) => !url.searchParams.get('projectId') || thread.projectId === url.searchParams.get('projectId'))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(200, { items: items.map(threadBody), cursor: null });
    }
    const match = /^\/threads\/([^/]+)(?:\/(message|messages|interrupt|archive))?$/.exec(path);
    const thread = match ? threads.get(decodeURIComponent(match[1]!)) : undefined;
    if (match && !thread) return notFound('capy/ThreadNotFound');
    if (match && thread) {
      const action = match[2];
      if (method === 'GET' && !action) return json(200, threadBody(thread));
      if (method === 'GET' && action === 'messages') {
        const all = transcripts.get(thread.id) ?? [];
        const after = url.searchParams.get('after');
        const from = after ? all.findIndex((message) => message.id === after) + 1 : 0;
        const items = all.slice(from, from + Math.min(pageSize, Number(url.searchParams.get('limit') ?? 200)));
        const cursor = items.length ? items.at(-1)!.id : endCursor === 'last' ? after : null;
        return json(200, { items, cursor, beforeCursor: null });
      }
      if (method === 'POST' && action === 'message') {
        const input = body as { text: string };
        const message = addMessage(thread.id, 'user', input.text);
        return json(200, { id: message.id, deduped: false });
      }
      if (method === 'POST' && action === 'interrupt') {
        thread.status = 'idle';
        return json(200, { id: `01KINT${thread.id}`, deduped: false });
      }
      if (method === 'POST' && action === 'archive') {
        thread.archived = true;
        thread.status = 'archived';
        return json(200, { ...threadBody(thread), automation: null });
      }
    }
    return json(404, { _tag: 'capy/NotFound' });
  };

  return {
    fetch: fetch as typeof globalThis.fetch,
    calls,
    threads,
    transcripts,
    /** The agent answers in a thread and goes idle (or `status`). */
    reply: (threadId: string, text: string, status: FakeCapyThread['status'] = 'idle'): void => {
      addMessage(threadId, 'assistant', text);
      threads.get(threadId)!.status = status;
    },
    tool: (threadId: string, text: string): void => { addMessage(threadId, 'tool', text); },
    setStatus: (threadId: string, status: FakeCapyThread['status'], extra: Partial<FakeCapyThread> = {}): void => {
      Object.assign(threads.get(threadId)!, { status, ...extra });
    },
    setPageSize: (size: number): void => { pageSize = size; },
    setEndCursor: (mode: 'null' | 'last'): void => { endCursor = mode; },
    setFail: (next: typeof fail): void => { fail = next; },
  };
};
