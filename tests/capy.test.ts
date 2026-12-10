// Capy as an agent backend: Serra's client against Capy's REST API contract (a fake built from Capy's OpenAPI spec,
// tests/fakes/capy.ts), the backend's lifecycle as Slack jobs and the app follow it, where the key is kept, the
// Settings and CLI calls, the Jobs view, and what an older build does with a profile that picked Capy. No network.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { agentBackendConfigError, readAgentBackend, writeAgentBackend } from '../src/agent/acp-agents.ts';
import type { WaitOptions } from '../src/agent/backend.ts';
import { CAPY_PICKUP_GRACE_MS, capyBrief, createCapyBackend, type CapyRunMarks } from '../src/agent/capy.ts';
import { capyStatus, fileRunMarks, forgetCapyKey, saveCapyKey, type CapyDeps } from '../src/agent/capy-connect.ts';
import { createBackendPool, singleBackend } from '../src/agent/pool.ts';
import { capyChat, capyRunState } from '../src/agent/runs-view.ts';
import { createBot } from '../src/bot.ts';
import { CapyError, capyProjectFor, createCapyClient } from '../src/capy.ts';
import { capyUnavailableText } from '../src/chat/port.ts';
import { writeProfileFile, type Profile } from '../src/config.ts';
import { meetingsHandlers } from '../src/handlers/meetings.ts';
import { listJobs } from '../src/jobs.ts';
import { step } from '../src/lifecycle.ts';
import { createKnowledge } from '../src/knowledge.ts';
import { rollbackPauses } from '../src/older-release.ts';
import type { SecretStore } from '../src/secrets.ts';
import { createStore } from '../src/state.ts';
import { memoryPrefs } from '../app/main/prefs.ts';
import { stoppedStatusSource } from '../src/status-source.ts';
import { agentChoice, agentDraftChanged, agentOptions, capyKeyLine, capyModelOptions, capyProjectOptions, savedAgentDraft } from '../app/renderer/screens/settings/agent-backend.logic.ts';
import { engineContext, type AppContext } from './fakes/app-context.ts';
import { CAPY_TEST_KEY, createFakeCapy } from './fakes/capy.ts';
import { slackChat } from './fakes/chat.ts';
import { fakeClock } from './fakes/clock.ts';
import { OWNER, testProfile } from './fakes/profile.ts';
import { createFakeSlack } from './fakes/slack.ts';

const fastWait = (after: string | null): WaitOptions => ({ after, timeoutMs: 5_000, pollMs: 1, sleep: async () => {}, now: Date.now });

const worktree = { kind: 'worktree' as const, project: '/Users/you/code/project', baseRef: 'origin/main', branch: 'friday/fix-billing-webhook' };

const backendOn = (fake: ReturnType<typeof createFakeCapy>, options: { project?: string; model?: string; dock?: string; now?: () => number; repo?: string | null; marks?: CapyRunMarks } = {}) =>
  createCapyBackend({
    client: createCapyClient({ apiKey: async () => CAPY_TEST_KEY, fetch: fake.fetch }),
    repoOf: async () => (options.repo === undefined ? 'acme/project' : options.repo),
    ...(options.project ? { project: options.project } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.dock ? { dock: options.dock } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.marks ? { marks: options.marks } : {}),
  });

const memoryStore = (): SecretStore & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return {
    items,
    get: async (service, account) => items.get(`${service}/${account}`) ?? null,
    set: async (service, account, value) => { items.set(`${service}/${account}`, value); },
    remove: async (service, account) => { items.delete(`${service}/${account}`); },
  };
};

const profileFolder = (t: TestContext): string => {
  const root = mkdtempSync(join(tmpdir(), 'serra-capy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile: Profile = {
    version: 1, bot: { id: 'friday', name: 'Friday' }, owner: { name: 'Alex', slackUserId: 'U0123456789', githubLogin: 'alex' },
    project: { path: join(root, 'project'), remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [],
    t3Bin: join(root, 'missing-t3'),
  };
  writeProfileFile(root, profile);
  return root;
};

// ---------------------------------------------------------------------------------------------------------------
// The client: what goes over the wire
// ---------------------------------------------------------------------------------------------------------------

test('the client sends the key only as a Bearer header to api.capy.ai, and Capy’s errors become fixed sentences', async () => {
  const fake = createFakeCapy();
  const client = createCapyClient({ apiKey: async () => CAPY_TEST_KEY, fetch: fake.fetch });
  const projects = await client.projects();
  assert.deepEqual(projects.map((project) => [project.id, project.repos[0]?.repoFullName]), [['project_acme', 'acme/project'], ['project_docs', 'acme/docs']]);
  assert.equal(fake.calls[0]?.authorized, true);
  assert.ok(fake.calls.every((call) => !JSON.stringify(call.query).includes(CAPY_TEST_KEY) && !call.path.includes(CAPY_TEST_KEY)));

  const wrong = createCapyClient({ apiKey: async () => `capy_${'w'.repeat(43)}`, fetch: fake.fetch });
  await assert.rejects(wrong.projects(), (error: unknown) => error instanceof CapyError && error.code === 'unauthorized' && /Capy refused the API key/.test(error.message));

  fake.setFail((_method, path) => (path === '/projects' ? 429 : undefined));
  await assert.rejects(client.projects(), (error: unknown) => error instanceof CapyError && error.code === 'rate_limited' && error.retryAfter === 5 && error.tag === 'capy/RateLimited');
  fake.setFail(() => 500);
  await assert.rejects(client.projects(), (error: unknown) => error instanceof CapyError && error.code === 'server' && !/own words/.test(error.message));
  fake.setFail(() => 'network');
  await assert.rejects(client.projects(), (error: unknown) => error instanceof CapyError && error.code === 'offline');
  fake.setFail(null);

  const empty = createCapyClient({ apiKey: async () => '  ', fetch: fake.fetch });
  const callsBefore = fake.calls.length;
  await assert.rejects(empty.projects(), (error: unknown) => error instanceof CapyError && error.code === 'no_key');
  assert.equal(fake.calls.length, callsBefore, 'no request without a key');

  const garbage = createCapyClient({ apiKey: async () => CAPY_TEST_KEY, fetch: (async () => new Response('<html>', { status: 200 })) as typeof fetch });
  await assert.rejects(garbage.projects(), (error: unknown) => error instanceof CapyError && error.code === 'unreadable');
  // An id that could leave its path segment is never sent.
  await assert.rejects(client.thread('../projects'), (error: unknown) => error instanceof CapyError && error.code === 'invalid');
});

test('a job’s repository picks its Capy project: the one that holds it, or the one configured', () => {
  const projects = [
    { id: 'project_a', name: 'A', repos: [{ repoFullName: 'Acme/Project', baseBranch: 'main' }] },
    { id: 'project_b', name: 'B', repos: [{ repoFullName: 'acme/docs', baseBranch: 'main' }, { repoFullName: 'acme/shared', baseBranch: 'main' }] },
    { id: 'project_c', name: 'C', repos: [{ repoFullName: 'acme/shared', baseBranch: 'dev' }] },
  ];
  assert.equal(capyProjectFor(projects, 'acme/project', null)?.id, 'project_a');
  assert.equal(capyProjectFor(projects, 'acme/shared', null), null, 'two projects hold it: the owner must pick');
  assert.equal(capyProjectFor(projects, 'acme/shared', 'project_c')?.id, 'project_c');
  assert.equal(capyProjectFor(projects, 'acme/other', null), null);
  assert.equal(capyProjectFor(projects, null, 'project_missing'), null);
});

// ---------------------------------------------------------------------------------------------------------------
// The backend: start, follow, follow-up, interrupt, settle, recover
// ---------------------------------------------------------------------------------------------------------------

test('a job starts a Capy thread in the repo’s project with the brief, its branch note, model and Dock, and a retried start returns the same thread', async () => {
  const fake = createFakeCapy();
  const capy = backendOn(fake, { model: 'gpt-6', dock: 'dock_mac' });
  assert.equal(capy.id, 'capy');
  assert.equal(capy.key, 'capy');
  assert.deepEqual(capy.capabilities, { steer: true, worktrees: true, persistentRuns: true, transcriptLink: false, readOnly: false, toolResults: false });

  const id = await capy.start({ workspace: worktree, title: 'Friday: fix billing webhook', brief: 'Fix the webhook.' });
  const create = fake.calls.find((call) => call.method === 'POST' && call.path === '/threads')!;
  assert.deepEqual({ ...(create.body as Record<string, unknown>), requestId: undefined }, {
    requestId: undefined, projectId: 'project_acme', title: 'Friday: fix billing webhook',
    message: 'Fix the webhook.\n\n(From Serra: start from `main`. If you push a branch, name it `friday/fix-billing-webhook`.)',
    model: { modelId: 'gpt-6' }, dock: 'dock_mac',
  });
  assert.match(String((create.body as { requestId: string }).requestId), /^serra-[0-9a-f]{40}$/);
  assert.equal(await capy.start({ workspace: worktree, title: 'Friday: fix billing webhook', brief: 'Fix the webhook.' }), id, 'same job, same thread');
  assert.equal(fake.threads.size, 1);

  assert.equal(capyBrief('Do it.', 'refs/remotes/upstream/release/2.0', 'b'), 'Do it.\n\n(From Serra: start from `release/2.0`. If you push a branch, name it `b`.)');
  await assert.rejects(capy.start({ workspace: worktree, title: 't', brief: 'b', readOnly: true }), /read-only/);
  await assert.rejects(capy.start({ workspace: { kind: 'folder', path: '/Users/you/notes', name: 'notes' }, title: 't', brief: 'b' }), /can’t open a folder/);
  await assert.rejects(backendOn(fake, { repo: 'acme/elsewhere' }).start({ workspace: worktree, title: 't', brief: 'b' }), /No single Capy project holds acme\/elsewhere/);
  await assert.rejects(backendOn(fake, { repo: null }).start({ workspace: worktree, title: 't', brief: 'b' }), /needs the job’s repository on GitHub/);
  await assert.rejects(backendOn(fake, { project: 'project_gone' }).start({ workspace: worktree, title: 't', brief: 'b' }), /no project project_gone/);
  // A configured project wins over the repo match.
  const docs = await backendOn(fake, { project: 'project_docs' }).start({ workspace: worktree, title: 'docs', brief: 'b' });
  assert.equal(fake.threads.get(docs)?.projectId, 'project_docs');
});

test('wait follows a Capy thread to its answer, a follow-up starts a new run, and the transcript is read on from its cursor', async () => {
  const fake = createFakeCapy();
  fake.setPageSize(2);
  const capy = backendOn(fake);
  const id = await capy.start({ workspace: worktree, title: 'job', brief: 'Fix it.' });

  let detail = await capy.read(id);
  assert.equal(detail.thread.status, 'running');
  assert.equal(detail.thread.latestRunId, null);
  const firstRun = detail.thread.activeRunId!;

  fake.tool(id, 'Read src/webhook.ts');
  fake.reply(id, 'Fixed in https://github.com/acme/project/pull/7');
  const settled = await capy.wait(id, fastWait(null));
  assert.equal(settled.kind, 'settled');
  assert.equal(settled.kind === 'settled' && settled.runId, firstRun);
  assert.equal(settled.kind === 'settled' && settled.answer, 'Fixed in https://github.com/acme/project/pull/7');
  assert.deepEqual(settled.detail.messages.map((message) => message.role), ['user', 'assistant'], 'tool lines are not messages');

  await capy.send(id, 'Also add a test.');
  const sent = fake.calls.findLast((call) => call.path.endsWith('/message'))!;
  assert.equal((sent.body as { delivery: string }).delivery, 'queue', 'a follow-up waits for the turn, never cuts it');
  assert.match((sent.body as { clientKey: string }).clientKey, /^[0-9a-f-]{36}$/);
  await capy.send(id, 'Steer this.', { mode: 'steer' });
  assert.equal((fake.calls.findLast((call) => call.path.endsWith('/message'))!.body as { delivery: string }).delivery, 'steer');

  // Capy can read idle for a moment before it picks a message up: still running, not settled with no answer.
  detail = await capy.read(id);
  assert.equal(detail.thread.status, 'running');
  assert.equal(detail.thread.latestRunId, firstRun === detail.thread.activeRunId ? null : detail.thread.latestRunId);
  fake.setStatus(id, 'working');
  fake.reply(id, 'Test added.');
  const second = await capy.wait(id, fastWait(firstRun));
  assert.equal(second.kind === 'settled' && second.answer, 'Test added.');
  assert.notEqual(second.kind === 'settled' && second.runId, firstRun);

  // Pages after the first come from the last cursor, never from the start again.
  const reads = fake.calls.filter((call) => call.path.endsWith('/messages'));
  assert.ok(reads.some((call) => call.query.after), 'later reads carry a cursor');
  assert.ok(reads.filter((call) => !call.query.after).length <= 2, 'the oldest page is read only until a cursor exists');
  assert.equal((await capy.read(id, 2)).messages.length, 2);

  // A Capy that keeps handing back the last cursor at the end doesn't duplicate anything.
  fake.setEndCursor('last');
  const again = await capy.read(id);
  assert.equal(again.messages.length, new Set(again.messages.map((message) => `${message.runId}\0${message.text}`)).size);
});

test('Capy’s own waiting is running, needsYou waits on the owner, failed fails, and a turn Capy never picks up fails after the grace', async () => {
  const fake = createFakeCapy();
  let clock = 0;
  const capy = backendOn(fake, { now: () => clock });
  const id = await capy.start({ workspace: worktree, title: 'job', brief: 'Go.' });

  fake.setStatus(id, 'waiting');
  assert.equal((await capy.read(id)).thread.status, 'running', 'CI or a subagent: Capy resumes by itself');

  fake.setStatus(id, 'idle', { needsYou: true, ask: { key: 'a1', kind: 'environment', text: 'Add STRIPE_KEY', causeKey: null } });
  const pending = await capy.wait(id, fastWait(null));
  assert.equal(pending.kind, 'pending');
  assert.equal(pending.detail.thread.pendingRequestCount, 1);

  fake.setStatus(id, 'failed', { needsYou: false });
  delete fake.threads.get(id)!.ask;
  fake.reply(id, 'Half done', 'failed');
  const failed = await capy.wait(id, fastWait(null));
  assert.equal(failed.kind, 'settled');
  assert.equal(failed.kind === 'settled' && failed.answer, null, 'a failed run has no answer');
  assert.match(String(failed.detail.thread.error), /Capy stopped with an error/);

  // A follow-up Capy never picks up: running for the grace, then failed with a plain reason.
  await capy.send(id, 'Try again');
  fake.setStatus(id, 'idle');
  assert.equal((await capy.read(id)).thread.status, 'running');
  clock += CAPY_PICKUP_GRACE_MS + 1;
  const dead = await capy.read(id);
  assert.equal(dead.thread.status, 'failed');
  assert.equal(dead.thread.error, 'Capy stopped before replying.');
});

test('a reply after a turn was given up on, or after Capy woke by itself, is a run of its own that every reader names alike', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-capy-marks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = Date.parse('2026-12-10T10:00:00Z');
  const fake = createFakeCapy({ now: () => new Date(at) });
  // The daemon and the Jobs screen each have their own backend over the profile's capy-runs.json.
  const capy = backendOn(fake, { now: () => at, marks: fileRunMarks(dir) });
  const jobsScreen = backendOn(fake, { now: () => at, marks: fileRunMarks(dir) });
  const id = await capy.start({ workspace: worktree, title: 'job', brief: 'Go.' });

  // Capy waits on CI inside the turn (its own `waiting`), however long: still the owner's turn, answered at the end.
  fake.reply(id, 'Opened PR #3. Waiting on its checks.', 'waiting');
  assert.equal((await capy.read(id)).thread.status, 'running');
  at += 20 * 60_000;
  fake.tool(id, 'Read CI log');
  fake.reply(id, 'Checks green; PR #3 is ready.');
  const done = await capy.read(id);
  const answered = step({ phase: { state: 'idle' }, lastPostedRunId: null }, done);
  assert.deepEqual(answered.do === 'post' && { text: answered.text, byWorker: answered.byWorker, missed: answered.missed }, { text: 'Checks green; PR #3 is ready.', byWorker: false, missed: false });
  const posted = done.thread.latestRunId!;

  // Capy woke for a review on its own and wrote again, a minute later: a new run, not an edit of the posted one.
  at += 60_000;
  fake.setStatus(id, 'working');
  fake.reply(id, 'Addressed the review comment.');
  const woke = await capy.read(id);
  assert.notEqual(woke.thread.latestRunId, posted);
  const next = step({ phase: { state: 'idle' }, lastPostedRunId: posted }, woke);
  assert.deepEqual(next.do === 'post' && { text: next.text, byWorker: next.byWorker }, { text: 'Addressed the review comment.', byWorker: true });

  // The Jobs screen and a restarted Serra name the same runs: nothing is posted twice.
  for (const reader of [jobsScreen, backendOn(fake, { now: () => at, marks: fileRunMarks(dir) })]) {
    const again = await reader.read(id);
    assert.deepEqual(again.messages, woke.messages);
    assert.equal(step({ phase: { state: 'idle' }, lastPostedRunId: woke.thread.latestRunId }, again).do, 'settle');
  }

  // A follow-up Capy didn't pick up within the grace is reported failed; its late reply still reaches the chat,
  // also when Serra restarted in between, and the failure isn't reported twice.
  at += 60_000;
  await capy.send(id, 'Rename the flag too.');
  await capy.read(id);
  at += CAPY_PICKUP_GRACE_MS + 1;
  const dead = await capy.read(id);
  assert.equal(dead.thread.error, 'Capy stopped before replying.');
  assert.equal(step({ phase: { state: 'idle' }, lastPostedRunId: woke.thread.latestRunId }, dead).do, 'post');
  const failed = dead.thread.latestRunId;
  const fresh = backendOn(fake, { now: () => at, marks: fileRunMarks(dir) });
  await fresh.read(id);
  at += CAPY_PICKUP_GRACE_MS + 1;
  assert.equal(step({ phase: { state: 'idle' }, lastPostedRunId: failed }, await fresh.read(id)).do, 'settle', 'said once');
  at += 60_000;
  fake.reply(id, 'Renamed.');
  for (const reader of [capy, fresh]) {
    const late = await reader.read(id);
    const lateStep = step({ phase: { state: 'idle' }, lastPostedRunId: failed }, late);
    assert.deepEqual(lateStep.do === 'post' && { text: lateStep.text, byWorker: lateStep.byWorker }, { text: 'Renamed.', byWorker: false });
  }

  // The marks file holds message ids only, and an unreadable one counts as empty.
  const kept = JSON.parse(readFileSync(join(dir, 'capy-runs.json'), 'utf8')) as Record<string, string[]>;
  assert.deepEqual(Object.keys(kept), [id]);
  assert.ok(kept[id]!.every((mark) => /^01KMSG\d{8}$/.test(mark)));
  writeFileSync(join(dir, 'capy-runs.json'), '{oops');
  assert.equal(fileRunMarks(dir).read(id).size, 0);
});

test('a question Capy asks in the conversation is its reply, and a cold read of a long thread never answers from its start', async () => {
  const fake = createFakeCapy();
  const capy = backendOn(fake);
  const id = await capy.start({ workspace: worktree, title: 'x'.repeat(250), brief: 'Go.' });
  fake.reply(id, 'Should the refund be partial or full?');
  fake.setStatus(id, 'waiting', { needsYou: true, ask: { key: 'q1', kind: 'conversation', text: 'Partial or full?', causeKey: null } });
  const asked = await capy.wait(id, fastWait(null));
  assert.equal(asked.kind === 'settled' && asked.answer, 'Should the refund be partial or full?', 'the chat sees the question and answers it');

  // Crash recovery finds the thread though Capy keeps only the first 200 characters of its title.
  const since = new Date(Date.parse('2026-12-10T10:00:00Z') - 60_000).toISOString();
  assert.deepEqual(await capy.list({ project: worktree.project, title: 'x'.repeat(250), since }), [id]);

  // A long thread read cold (after a restart): it reads on over several checks, and answers only from its end.
  delete fake.threads.get(id)!.ask;
  fake.setStatus(id, 'idle', { needsYou: false });
  for (let n = 0; n < 30; n += 1) { await capy.send(id, `ask ${n}`); fake.reply(id, `answer ${n}`); }
  fake.setPageSize(1);
  const cold = backendOn(fake);
  await assert.rejects(cold.read(id), /still reading this Capy thread/);
  await assert.rejects(cold.read(id), /still reading this Capy thread/);
  const done = await cold.read(id);
  assert.equal(done.messages.at(-1)!.text, 'answer 29');
  assert.equal(done.thread.latestRunId, done.messages.at(-1)!.runId);
});

test('interrupt, settle (archive) and crash recovery (list) meet the backend contract', async () => {
  const fake = createFakeCapy();
  const capy = backendOn(fake);
  const since = new Date('2026-12-10T09:59:00Z').toISOString();
  const id = await capy.start({ workspace: worktree, title: 'Friday: one', brief: 'b' });
  await capy.start({ workspace: { ...worktree, branch: 'other' }, title: 'Friday: two', brief: 'b' });

  await capy.interrupt(id, 'stop');
  assert.ok(fake.calls.some((call) => call.method === 'POST' && call.path === `/threads/${id}/interrupt`));
  await assert.rejects(capy.interrupt('jam_missing', 'stop'), (error: unknown) => error instanceof CapyError && error.code === 'not_found');

  assert.deepEqual(await capy.list({ project: worktree.project, title: 'Friday: one', since }), [id]);
  assert.deepEqual(await capy.list({ project: worktree.project, title: 'Friday: one', since: '2026-12-11T00:00:00Z' }), []);
  assert.deepEqual(await capy.list({ project: worktree.project, title: 'Friday: one', since: 'not a date' }), []);
  assert.deepEqual(await backendOn(fake, { repo: 'acme/unknown' }).list({ project: worktree.project, title: 'Friday: one', since }), []);

  await capy.settle(id);
  assert.equal(fake.threads.get(id)?.archived, true);
  await capy.settle('jam_missing');
  await capy.settle('../bad id');

  assert.deepEqual(await capy.check!(), { version: null });
  assert.equal(await capy.images!(), false, 'a cloud machine can’t open a path on this computer');
});

// ---------------------------------------------------------------------------------------------------------------
// agent-backend.json, the key, Settings and the CLI's handlers
// ---------------------------------------------------------------------------------------------------------------

test('agent-backend.json keeps Capy’s project, model, Dock and where the key is, never the key, beside Orca’s settings', (t) => {
  const dir = profileFolder(t);
  writeFileSync(join(dir, 'agent-backend.json'), JSON.stringify({
    backend: 'capy', orca: { agent: 'claude' },
    capy: { project: 'project_acme', model: 'gpt-6', dock: 'dock_mac', key: { kind: 'keychain', service: 'dev.serra.friday', account: 'capy-api-key' }, keySavedAt: '2026-12-10T10:00:00Z' },
  }));
  const settings = readAgentBackend(dir);
  assert.equal(settings.backend, 'capy');
  assert.deepEqual(settings.capy, { project: 'project_acme', model: 'gpt-6', dock: 'dock_mac', key: { kind: 'keychain', service: 'dev.serra.friday', account: 'capy-api-key' }, keySavedAt: '2026-12-10T10:00:00Z' });
  assert.equal(agentBackendConfigError(dir), null);

  // Saving Orca keeps Capy's block, and saving Capy keeps Orca's and the key.
  writeAgentBackend(dir, { backend: 'orca', orca: { agent: 'codex' } });
  assert.equal(readAgentBackend(dir).capy?.project, 'project_acme');
  writeAgentBackend(dir, { backend: 'capy', capy: { project: null, model: 'claude-sonnet-5-5' } });
  const after = readAgentBackend(dir);
  assert.deepEqual([after.backend, after.capy?.project, after.capy?.model, after.capy?.dock, after.capy?.key?.kind, after.orca?.agent], ['capy', undefined, 'claude-sonnet-5-5', 'dock_mac', 'keychain', 'codex']);
  assert.throws(() => writeAgentBackend(dir, { backend: 'capy', capy: { project: '--evil' } }), /Capy project id/);

  writeFileSync(join(dir, 'agent-backend.json'), JSON.stringify({ backend: 'capy', capy: { key: { kind: 'paste', value: 'x' } } }));
  assert.match(String(agentBackendConfigError(dir)), /"capy\.key"/);
  assert.equal(readAgentBackend(dir).capy, undefined, 'a key source that doesn’t hold together is dropped, not trusted');
});

test('an older build reads a Capy profile as T3, and rolling back says what pauses', (t) => {
  const dir = profileFolder(t);
  writeFileSync(join(dir, 'agent-backend.json'), JSON.stringify({ backend: 'capy', capy: { project: 'project_acme' } }));
  // This build's rule for an id it doesn't know is the one alpha.13 and older ship: anything but acp/orca is T3.
  writeFileSync(join(dir, 'agent-backend.json'), JSON.stringify({ backend: 'some-future-backend', capy: { project: 'project_acme' } }));
  assert.equal(readAgentBackend(dir).backend, 't3');

  writeFileSync(join(dir, 'agent-backend.json'), JSON.stringify({ backend: 'capy' }));
  const release = join(dir, 'release-alpha13');
  mkdirSync(join(release, 'src', 'agent'), { recursive: true });
  writeFileSync(join(release, 'src', 'agent', 'orca.ts'), '');
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, jobs: {} }));
  assert.deepEqual(rollbackPauses(dir, release), ['New work runs on T3 until the bot is updated again.']);
  writeFileSync(join(release, 'src', 'agent', 'capy.ts'), '');
  assert.deepEqual(rollbackPauses(dir, release), []);
});

test('a Capy key is checked with Capy, then kept in the Keychain (macOS) or the profile’s .env, and forgetting removes it', async (t) => {
  const fake = createFakeCapy();
  const store = memoryStore();
  const dir = profileFolder(t);
  const deps: CapyDeps = { fetch: fake.fetch, store, platform: 'darwin', readSecret: async (source) => (source.kind === 'keychain' ? store.items.get(`${source.service}/${source.account}`) ?? '' : 'op-value') };

  await assert.rejects(saveCapyKey(dir, 'sk-not-capy', deps), /starts with capy_/);
  await assert.rejects(saveCapyKey(dir, `capy_${'w'.repeat(43)}`, deps), /Capy refused the API key/);
  assert.equal(readAgentBackend(dir).capy, undefined, 'a refused key changes nothing');
  assert.equal(store.items.size, 0);

  const status = await saveCapyKey(dir, `  ${CAPY_TEST_KEY}\n`, deps);
  assert.deepEqual(readAgentBackend(dir).capy?.key, { kind: 'keychain', service: 'dev.serra.friday', account: 'capy-api-key' });
  assert.equal(store.items.get('dev.serra.friday/capy-api-key'), CAPY_TEST_KEY);
  assert.ok(!readFileSync(join(dir, 'agent-backend.json'), 'utf8').includes(CAPY_TEST_KEY), 'the file holds where, never the key');
  assert.deepEqual([status.problem, status.projects.map((project) => project.id), status.defaultModel], [null, ['project_acme', 'project_docs'], 'claude-sonnet-5-5']);

  await forgetCapyKey(dir, { store });
  assert.equal(readAgentBackend(dir).capy, undefined);
  assert.equal(store.items.size, 0);
  assert.match(String((await capyStatus(dir, deps)).problem), /no API key/);

  // Off macOS, the profile's .env, mode 600, beside what was there.
  writeFileSync(join(dir, '.env'), 'TELEGRAM_BOT_TOKEN=kept\n');
  await saveCapyKey(dir, CAPY_TEST_KEY, { ...deps, platform: 'linux' });
  assert.deepEqual(readAgentBackend(dir).capy?.key, { kind: 'env' });
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), `TELEGRAM_BOT_TOKEN=kept\nCAPY_API_KEY=${CAPY_TEST_KEY}\n`);
  assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);
  assert.equal((await capyStatus(dir, deps)).problem, null, 'the .env key is read back for requests');
  await forgetCapyKey(dir, { store });
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'TELEGRAM_BOT_TOKEN=kept\n');

  // A 1Password reference is kept as one; its value is read at use.
  const op = await saveCapyKey(dir, 'op://Private/Capy/credential', { ...deps, readSecret: async () => CAPY_TEST_KEY });
  assert.deepEqual(readAgentBackend(dir).capy?.key, { kind: '1password', reference: 'op://Private/Capy/credential' });
  assert.equal(op.problem, null);
});

test('Settings picks Capy only once it has a key, keeps Capy’s choices, and forgetting the key puts new work back on T3', async (t) => {
  const fake = createFakeCapy();
  const store = memoryStore();
  const dir = profileFolder(t);
  const context: AppContext = {
    profileDir: () => dir, profileDirOrNull: () => dir, prefs: memoryPrefs(), status: stoppedStatusSource(),
    confirm: async () => true, runtime: { version: '0.0.0', electron: '45.4.1', node: '24.0.0', platform: 'darwin' },
    openExternal: async () => {}, openPath: async () => {},
  };
  const pushed: string[] = [];
  const capy: CapyDeps = { fetch: fake.fetch, store, platform: 'darwin', readSecret: async (source) => (source.kind === 'keychain' ? store.items.get(`${source.service}/${source.account}`) ?? '' : '') };
  const handlers = meetingsHandlers(engineContext({ ...context }), { searchPath: async () => '', capy, platform: 'darwin' });
  void pushed;

  const before = await handlers.agentBackend();
  assert.deepEqual(before.capy, { project: null, model: null, dock: null, key: null });
  await assert.rejects(async () => handlers.setAgentBackend({ backend: 'capy' }), /Add a Capy API key first/);

  const status = await handlers.saveCapyKey(CAPY_TEST_KEY);
  assert.equal(status.problem, null);
  const view = await handlers.setAgentBackend({ backend: 'capy', capy: { project: 'project_docs', model: 'gpt-6', dock: null } });
  assert.deepEqual([view.backend, view.capy], ['capy', { project: 'project_docs', model: 'gpt-6', dock: null, key: 'keychain' }]);
  await assert.rejects(async () => handlers.setAgentBackend({ backend: 'capy', capy: { project: 'not an id!' } }), /Capy project id/);

  const forgotten = await handlers.forgetCapyKey();
  assert.equal(forgotten.backend, 't3');
  assert.equal(forgotten.capy.key, null);
});

test('the Settings picker offers Capy, drafts its project, model and Dock, and words its key line', () => {
  const options = agentOptions([], { installed: false, supported: false }, { key: null });
  assert.deepEqual(options.map((option) => [option.value, option.detail, option.disabled]), [['t3', 'Default · any provider', false], ['capy', 'Needs an API key', false]]);
  assert.equal(agentOptions([], undefined, { key: 'keychain' }).find((option) => option.value === 'capy')?.detail, 'Cloud threads · API');

  const saved = savedAgentDraft({ backend: 'capy', agent: null, models: {}, capy: { project: 'project_acme', model: null, dock: null } });
  assert.equal(saved.choice, 'capy');
  assert.equal(agentDraftChanged(saved, { ...saved }), false);
  assert.equal(agentDraftChanged(saved, { ...saved, capyDock: 'dock_mac' }), true);
  assert.deepEqual(agentChoice({ ...saved, capyModel: ' gpt-6 ' }), { backend: 'capy', capy: { project: 'project_acme', model: 'gpt-6', dock: null } });

  assert.equal(capyKeyLine(null, null, false), 'No API key yet. Make one in Capy › Settings › API.');
  assert.equal(capyKeyLine('keychain', { key: 'keychain', problem: null, projects: [{ id: 'p', name: 'P', repos: [] }], models: [], defaultModel: null }, false), 'Key in Keychain · Connected, 1 project.');
  assert.match(capyKeyLine('env', { key: 'env', problem: 'Can’t reach Capy (api.capy.ai).', projects: [], models: [], defaultModel: null }, false), /the profile’s \.env · Can’t reach Capy/);
  assert.deepEqual(capyProjectOptions([{ id: 'project_acme', name: 'Acme', repos: ['acme/project'] }], 'project_gone').map((option) => option.value), ['', 'project_acme', 'project_gone']);
  assert.equal(capyModelOptions([], 'claude-sonnet-5-5', '')[0]?.label, 'Capy default (claude-sonnet-5-5)');
});

test('the pool runs new work on Capy when picked, and keeps following a Capy job after the setup changes', async (t) => {
  const dir = profileFolder(t);
  const made: string[] = [];
  const fake = createFakeCapy();
  const t3 = singleBackend(backendOn(fake)).current();
  const pool = createBackendPool({
    profileDir: dir, t3: { ...t3, id: 't3', key: 't3' },
    makeCapy: (profileDir) => { made.push(profileDir); return backendOn(fake); },
  });
  assert.equal(pool.current().key, 't3');
  writeFileSync(join(dir, 'agent-backend.json'), JSON.stringify({ backend: 'capy', capy: { key: { kind: 'env' } } }));
  assert.equal(pool.current().key, 'capy');
  assert.equal(pool.get('capy'), pool.current(), 'one instance while the setup holds');
  writeFileSync(join(dir, 'agent-backend.json'), JSON.stringify({ backend: 't3', capy: { key: { kind: 'env' }, model: 'gpt-6' } }));
  assert.equal(pool.current().key, 't3', 'switching away never moves a running job');
  assert.equal(pool.get('capy').key, 'capy', 'a saved Capy job is still followed');
  assert.equal(made.length, 2, 'a new model makes a new instance for new threads');
  await pool.close();
});

// ---------------------------------------------------------------------------------------------------------------
// What the owner sees: Jobs, the chat view, Slack
// ---------------------------------------------------------------------------------------------------------------

test('Jobs shows a Capy job’s state, title and PR, and a question Capy waits on as Waiting in Capy', async (t) => {
  const fake = createFakeCapy();
  const capy = backendOn(fake);
  const id = await capy.start({ workspace: worktree, title: 'Friday: fix billing webhook', brief: 'b' });
  fake.reply(id, 'Opened https://github.com/acme/project/pull/42');

  const state = await capyRunState(capy, id);
  assert.deepEqual(state, { running: false, waiting: false, title: 'Friday: fix billing webhook', pr: 'https://github.com/acme/project/pull/42', updatedAt: '2026-12-10T10:00:00.000Z', latestRunId: state?.latestRunId });
  assert.equal(await capyRunState(capy, 'jam_missing'), null, 'a thread Capy can’t read never fails the list');

  const chat = await capyChat(capy, id, 'Fix billing');
  assert.deepEqual([chat.backend, chat.agent, chat.status, chat.lines.map((line) => line.role)], ['capy', 'Capy', 'idle', ['user', 'assistant']]);
  fake.setStatus(id, 'idle', { needsYou: true });
  const waiting = await capyChat(capy, id);
  assert.deepEqual([waiting.status, waiting.replyBlocked], ['waiting', 'Answer in Capy']);

  const dir = profileFolder(t);
  writeFileSync(join(dir, 'tasks.json'), JSON.stringify([{ threadId: id, title: 'Fix billing', branch: 'b', requester: 'Alex', createdAt: '2026-12-10T09:00:00Z', backend: 'capy' }]));
  const listing = await listJobs(dir, { now: new Date('2026-12-10T12:00:00Z'), capyRuns: (threadId) => capyRunState(capy, threadId) });
  const row = listing.jobs.find((job) => job.chat?.threadId === id);
  assert.deepEqual([row?.group, row?.needsYouReason, row?.chat?.backend], ['needs you', 'waiting in Capy', 'capy']);
});

test('a Slack job on Capy is answered from Capy’s reply, waits in Capy, and says once when Capy can’t be reached or refuses the key', async (t) => {
  const { config } = testProfile(t);
  const fake = createFakeCapy();
  const capy = backendOn(fake);
  const slack = createFakeSlack({ names: { [OWNER]: 'Alex' } });
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const bot = createBot({
    config,
    ...slackChat(slack.client, config, { botUserId: 'UBOT' }),
    agents: singleBackend(capy),
    store: createStore(config.statePath),
    loadIndex: createKnowledge(config.knowledgeDir).loadIndex,
    loadKnowledge: (visibility) => createKnowledge(config.knowledgeDir).briefKnowledge(visibility),
    logger: quiet,
    fetchBase: async () => {},
    clock: fakeClock(),
  });
  await bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.001', user: OWNER, text: '<@UBOT> fix the billing webhook', direct: true });
  const [id] = [...fake.threads.keys()];
  assert.ok(id, 'the job started a Capy thread');
  const posts = (): string[] => slack.callsTo('chat.postMessage').map((call) => String(call.text));

  fake.setFail(() => 'network');
  await bot.poll();
  await bot.poll();
  assert.equal(posts().filter((text) => text.includes(capyUnavailableText('offline'))).length, 1, 'an outage is said once');
  fake.setFail(() => 401);
  await bot.poll();
  assert.equal(posts().filter((text) => text.includes(capyUnavailableText('key'))).length, 1);
  fake.setFail(null);

  fake.setStatus(id!, 'idle', { needsYou: true });
  await bot.poll();
  assert.match(posts().at(-1) ?? '', /waiting for you in Capy: open the thread in Capy/);

  fake.setStatus(id!, 'working', { needsYou: false });
  fake.reply(id!, 'Fixed the webhook: https://github.com/acme/project/pull/9');
  await bot.poll();
  await bot.poll();
  assert.ok(posts().some((text) => text.includes('Fixed the webhook')), 'Capy’s answer is posted in the thread');
  assert.ok(!existsSync(join(config.profileDir, 'agent-runs')), 'nothing of Capy’s is recorded as an ACP run');
});
