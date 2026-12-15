import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RESTOptions } from '@discordjs/rest';
import type { WaitOptions } from '../src/agent/backend.ts';
import { createOrcaBackend, USER_ONLY_GRACE_MS } from '../src/agent/orca.ts';
import { singleBackend } from '../src/agent/pool.ts';
import { createBot } from '../src/bot.ts';
import { createThreadStore } from '../src/chat/threads.ts';
import { createClickUpApi } from '../src/clickup/api.ts';
import { createClickUpChat } from '../src/clickup/chat.ts';
import { createDiscordApi, createDiscordRest } from '../src/discord/api.ts';
import { createDiscordChat } from '../src/discord/chat.ts';
import { createKnowledge } from '../src/knowledge.ts';
import { IDLE, step } from '../src/lifecycle.ts';
import { OrcaError, ORCA_READ_TIMEOUT_MS, ORCA_SEND_TIMEOUT_MS, ORCA_START_TIMEOUT_MS, orcaWorktreesDir, type OrcaReadEntry, type OrcaRunner } from '../src/orca.ts';
import { createSlackChat } from '../src/slack/chat.ts';
import { createStore } from '../src/state.ts';
import { createTelegramApi } from '../src/telegram/api.ts';
import { createTelegramChat } from '../src/telegram/chat.ts';
import { slackChat } from './fakes/chat.ts';
import { CLICKUP_BOT, CLICKUP_TOKEN, createFakeClickUp, WORKSPACE } from './fakes/clickup.ts';
import { fakeClock } from './fakes/clock.ts';
import { createFakeDiscord, DISCORD_BOT, DISCORD_TOKEN } from './fakes/discord.ts';
import { OWNER, testProfile } from './fakes/profile.ts';
import { createFakeSlack } from './fakes/slack.ts';
import { createFakeTelegram, TELEGRAM_BOT, TELEGRAM_TOKEN } from './fakes/telegram.ts';

const okJson = (result: unknown): string => JSON.stringify({ id: 'req-1', ok: true, result });
const errJson = (code: string, message: string): string => JSON.stringify({ id: 'req-1', ok: false, error: { code, message } });

const fastWait: Omit<WaitOptions, 'after'> = {
  timeoutMs: 5_000,
  pollMs: 1,
  sleep: async () => {},
  now: Date.now,
};

interface FakeSessionState {
  sessionId: string;
  agent: string;
  title: string;
  repoId: string;
  worktreeId: string | null;
  workspace: string;
  state: 'working' | 'waiting' | 'blocked' | 'done';
  readState?: 'working' | 'done';
  closed?: boolean;
  limited?: boolean;
  entries: OrcaReadEntry[];
  updatedAt: string;
}

const createFakeOrcaCli = () => {
  const repos: { id: string; path: string; displayName: string; kind: 'git' | 'folder' }[] = [];
  const sessions = new Map<string, FakeSessionState>();
  const calls: { args: string[]; input?: string; timeoutMs?: number }[] = [];
  let seq = 0;
  let status = { running: true, reachable: true, state: 'ready', appVersion: '1.4.278' as string | null };
  let installed = [
    { id: 'claude', name: 'Claude', default: false },
    { id: 'codex', name: 'Codex', default: true },
  ];

  const argAfter = (args: string[], flag: string): string | undefined => {
    // Text values (a prompt, a title) come as `--flag=value`, so a leading `-` can't read as another flag.
    const inline = args.find((arg) => arg.startsWith(`${flag}=`));
    if (inline !== undefined) return inline.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const exec: OrcaRunner = async (_cmd, args, options) => {
    calls.push({
      args,
      ...(options?.input !== undefined ? { input: options.input } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const [sub, action] = args;

    if (sub === 'status') {
      return okJson({ app: { running: status.running }, runtime: status.running ? { reachable: status.reachable, state: status.state, appVersion: status.appVersion } : null });
    }
    if (sub === 'agent' && action === 'installed') {
      return okJson({ agents: installed });
    }
    if (sub === 'repo' && action === 'list') {
      return okJson({ repos });
    }
    if (sub === 'repo' && action === 'add') {
      const path = argAfter(args, '--path') ?? '';
      const kind = argAfter(args, '--kind') === 'folder' ? 'folder' : 'git';
      const id = `repo-${repos.length + 1}`;
      repos.push({ id, path, displayName: path.split('/').at(-1) ?? 'repo', kind });
      return okJson({ id });
    }
    if (sub === 'worktree' && action === 'create') {
      seq += 1;
      const sessionId = `sess-${seq}`;
      const repoId = (argAfter(args, '--repo') ?? '').replace(/^id:/, '');
      const name = argAfter(args, '--name') ?? `wt-${seq}`;
      const agent = argAfter(args, '--agent') ?? 'claude';
      const prompt = argAfter(args, '--prompt') ?? '';
      const workspace = `/Users/you/orca/workspaces/${name}`;
      const worktreeId = `${repoId}::${workspace}`;
      sessions.set(sessionId, {
        sessionId,
        agent,
        title: name,
        repoId,
        worktreeId,
        workspace,
        state: 'working',
        readState: 'working',
        entries: prompt ? [{ kind: 'message', role: 'user', text: prompt }] : [],
        updatedAt: '2026-12-04T18:00:00.000Z',
      });
      return okJson({ worktree: { id: worktreeId }, launch: { outcome: { kind: 'chat', sessionId } } });
    }
    if (sub === 'agent' && action === 'launch') {
      seq += 1;
      const sessionId = `sess-${seq}`;
      const agent = argAfter(args, '--agent') ?? 'claude';
      const workspace = (argAfter(args, '--worktree') ?? '').replace(/^path:/, '');
      const prompt = argAfter(args, '--prompt') ?? '';
      const repo = repos.find((r) => r.path === workspace);
      sessions.set(sessionId, {
        sessionId,
        agent,
        title: 'Untitled',
        repoId: repo?.id ?? 'folder-0',
        worktreeId: null,
        workspace,
        state: 'working',
        readState: 'working',
        entries: prompt ? [{ kind: 'message', role: 'user', text: prompt }] : [],
        updatedAt: '2026-12-04T18:00:00.000Z',
      });
      return okJson({ outcome: { kind: 'chat', sessionId } });
    }
    if (sub === 'chat' && action === 'rename') {
      const id = argAfter(args, '--session') ?? '';
      const name = argAfter(args, '--name') ?? '';
      const session = sessions.get(id);
      if (session) session.title = name;
      return okJson({});
    }
    if (sub === 'agent' && action === 'show') {
      const id = (args[2] ?? '').replace(/^orca_session_id:/, '');
      const session = sessions.get(id);
      if (!session) return errJson('agent_unknown', `No agent ${id} on this Orca.`);
      return okJson({
        orcaSessionId: `orca_session_id:${session.sessionId}`,
        kind: 'chat',
        place: session.closed
          ? null
          : {
              agent: session.agent,
              state: session.state,
              worktreeId: session.worktreeId,
              workspace: session.workspace,
              repo: session.repoId,
              title: session.title,
              lastAssistantMessage: session.entries.findLast((e) => e.kind === 'message' && e.role === 'assistant')?.text ?? null,
              updatedAt: session.updatedAt,
            },
      });
    }
    if (sub === 'agent' && action === 'read') {
      const id = (args[2] ?? '').replace(/^orca_session_id:/, '');
      const session = sessions.get(id);
      if (!session) return errJson('agent_unknown', `No agent ${id} on this Orca.`);
      const limit = Number(argAfter(args, '--limit') ?? '20');
      const slice = session.entries.slice(-limit);
      const limited = session.limited ?? session.entries.length > limit;
      return okJson({
        orcaSessionId: `orca_session_id:${session.sessionId}`,
        kind: 'chat',
        agent: session.agent,
        entries: slice,
        limited,
        ...(session.readState ? { state: session.readState } : {}),
      });
    }
    if (sub === 'agent' && action === 'list') {
      return okJson({
        agents: [...sessions.values()].map((s) => ({
          orcaSessionId: `orca_session_id:${s.sessionId}`,
          kind: 'chat',
          agent: s.agent,
          state: s.state,
          worktreeId: s.worktreeId,
          workspace: s.workspace,
          repo: s.repoId,
          title: s.title,
          updatedAt: s.updatedAt,
        })),
      });
    }
    if (sub === 'agent' && action === 'send') {
      const id = (argAfter(args, '--id') ?? '').replace(/^orca_session_id:/, '');
      const session = sessions.get(id);
      if (!session) return errJson('agent_unknown', `No agent ${id} on this Orca.`);
      session.entries.push({ kind: 'message', role: 'user', text: argAfter(args, '--text') ?? '' });
      session.state = 'working';
      session.readState = 'working';
      return okJson({ requestId: 'req-send-1', accepted: true });
    }
    if (sub === 'orchestration' && action === 'send') {
      const to = (argAfter(args, '--to') ?? '').replace(/^orca_session_id:/, '');
      const session = sessions.get(to);
      if (!session) return errJson('agent_unknown', `No agent ${to} on this Orca.`);
      const wrapped = `──── From: SERRA (serra) · Follow-up ────\n\n${options?.input ?? ''}\n\n─────────────────────────────────────────`;
      session.entries.push({ kind: 'message', role: 'user', text: wrapped });
      session.state = 'working';
      session.readState = 'working';
      return okJson({ delivered: true });
    }
    if (sub === 'worktree' && action === 'set') {
      return okJson({ updated: true });
    }
    throw new Error(`Unhandled fake Orca call: ${args.join(' ')}`);
  };

  return {
    exec,
    calls,
    repos,
    sessions,
    setStatus: (next: typeof status) => { status = next; },
    setInstalled: (next: typeof installed) => { installed = next; },
  };
};

test('createOrcaBackend exposes identity, labels, and exact capabilities', async () => {
  const withAgent = createOrcaBackend({ agent: 'claude' });
  assert.equal(withAgent.id, 'orca');
  assert.equal(withAgent.key, 'orca:claude');
  assert.equal(withAgent.label, 'Orca (Claude)');
  assert.deepEqual(withAgent.capabilities, {
    steer: false,
    worktrees: true,
    persistentRuns: true,
    transcriptLink: false,
    readOnly: false,
    toolResults: false,
  });

  const generic = createOrcaBackend();
  assert.equal(generic.id, 'orca');
  assert.equal(generic.key, 'orca');
  assert.equal(generic.label, 'Orca');
  await generic.close();
  await withAgent.close();
});

test('start handles worktree and folder workspaces, resolves default agent, and refuses readOnly', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', model: 'gpt-5', effort: 'high', environment: 'remote-1', exec: fake.exec });

  await assert.rejects(
    backend.start({ workspace: { kind: 'folder', path: '/Users/you/meetings', name: 'Meetings' }, title: 'T', brief: 'hi', readOnly: true }),
    /Orca doesn't support read-only runs yet\./,
  );

  // Without options.agent, picks Orca's default installed agent ('codex') and ignores T3 input.provider/input.model
  const wtSession = await backend.start({
    workspace: { kind: 'worktree', project: '/Users/you/acme/project', baseRef: 'origin/main', branch: 'serra/task-1' },
    title: 'Serra: task 1',
    brief: 'Implement feature',
    provider: 'claudeAgent',
    model: 't3-only-model',
  });
  assert.equal(wtSession, 'sess-1');
  assert.equal(fake.sessions.get('sess-1')?.agent, 'codex');
  const wtCreate = fake.calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'create');
  assert.ok(wtCreate?.args.includes('--environment=remote-1'));
  const modelFlagIdx = wtCreate?.args.indexOf('--model') ?? -1;
  assert.ok(modelFlagIdx >= 0);
  assert.equal(wtCreate?.args[modelFlagIdx + 1], 'gpt-5');
  assert.ok(wtCreate?.args.includes('--effort'));

  // Folder workspace launches in folder; --effort is omitted when Orca has no model set
  const noModelBackend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', effort: 'high', exec: fake.exec });
  const folderSession = await noModelBackend.start({
    workspace: { kind: 'folder', path: '/Users/you/notes', name: 'Notes' },
    title: 'Notes run',
    brief: 'Read notes',
    provider: 'claudeAgent',
    model: 't3-only-model',
  });
  assert.equal(folderSession, 'sess-2');
  assert.equal(fake.sessions.get('sess-2')?.agent, 'claude');
  const launch = fake.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'launch');
  assert.ok(launch?.args.includes('path:/Users/you/notes'));
  assert.ok(!launch?.args.includes('--model'));
  assert.ok(!launch?.args.includes('--effort'));
});

test('multi-turn read() and wait() follow runs to settlement, unwrap mail envelopes, and integrate with lifecycle.step', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });

  const threadId = await backend.start({
    workspace: { kind: 'worktree', project: '/Users/you/acme/project', baseRef: 'origin/main', branch: 'serra/hello' },
    title: 'Serra: hello',
    brief: 'Say hello.',
  });

  // Immediately after start (even if transcript has not flushed entries yet)
  const session = fake.sessions.get(threadId)!;
  session.entries = [];
  const emptyGoing = await backend.read(threadId);
  assert.equal(emptyGoing.thread.status, 'running');
  assert.equal(emptyGoing.thread.activeRunId, 'turn-1');
  assert.equal(emptyGoing.thread.latestRunId, null);

  // First user entry appears while still running
  session.entries.push({ kind: 'message', role: 'user', text: 'Say hello.' });
  const going = await backend.read(threadId);
  assert.equal(going.thread.status, 'running');
  const turn1Id = going.thread.activeRunId ?? '';
  assert.match(turn1Id, /^turn-/);
  assert.equal(step({ phase: IDLE, lastPostedRunId: null }, going).do, 'follow');

  // Turn 1 finishes on the second poll
  let polls = 0;
  const first = await backend.wait(threadId, {
    ...fastWait,
    after: null,
    sleep: async () => {
      polls += 1;
      if (polls === 2) {
        session.entries.push({ kind: 'message', role: 'assistant', text: 'Hello from Orca!' });
        session.state = 'done';
        session.readState = 'done';
      }
    },
  });
  assert.equal(first.kind, 'settled');
  assert.equal(first.kind === 'settled' ? first.runId : '', turn1Id);
  assert.equal(first.kind === 'settled' ? first.answer : '', 'Hello from Orca!');
  assert.equal(step({ phase: IDLE, lastPostedRunId: null }, first.detail).do, 'post');

  // Send follow-up (Orca wraps it in mail envelope)
  await backend.send(threadId, 'Say it again.', { mode: 'steer' });
  const turn2Going = await backend.read(threadId);
  assert.equal(turn2Going.thread.status, 'running');
  const turn2Id = turn2Going.thread.activeRunId ?? '';
  assert.match(turn2Id, /^turn-/);
  assert.notEqual(turn2Id, turn1Id);
  assert.equal(turn2Going.thread.latestRunId, turn1Id);
  assert.equal(turn2Going.messages.at(-1)?.text, 'Say it again.', 'mail envelope stripped on user message');

  // Turn 2 finishes
  session.entries.push({ kind: 'message', role: 'assistant', text: 'Hello again!' });
  session.state = 'done';
  session.readState = 'done';
  const second = await backend.wait(threadId, { ...fastWait, after: turn1Id });
  assert.equal(second.kind, 'settled');
  assert.equal(second.kind === 'settled' ? second.runId : '', turn2Id);
  assert.equal(second.kind === 'settled' ? second.answer : '', 'Hello again!');

  // Settled lifecycle once lastPostedRunId matches
  const idleDetail = await backend.read(threadId, 10);
  assert.equal(idleDetail.thread.activeRunId, null);
  assert.equal(idleDetail.thread.latestRunId, turn2Id);
  assert.equal(step({ phase: IDLE, lastPostedRunId: turn2Id }, idleDetail).do, 'settle');
});

test('limited: true produces stable hash-based runIds across polls and fresh IDs for new or duplicate turns', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });
  const threadId = await backend.start({
    workspace: { kind: 'folder', path: '/Users/you/notes', name: 'Notes' },
    title: 'Long chat',
    brief: 'Initial',
  });
  const session = fake.sessions.get(threadId)!;
  session.limited = true;
  session.state = 'done';
  session.readState = 'done';
  session.entries = [
    { kind: 'message', role: 'assistant', text: 'Orphan reply from truncated earlier turn' },
    { kind: 'message', role: 'user', text: 'Check tests' },
    { kind: 'message', role: 'assistant', text: 'Tests failed' },
  ];

  const pollA = await backend.read(threadId, 10);
  const pollB = await backend.read(threadId, 10);
  assert.ok(pollA.thread.latestRunId?.startsWith('turn-'));
  assert.equal(pollA.thread.latestRunId, pollB.thread.latestRunId, 'stable across repeated idle polls');
  const turnA = pollA.thread.latestRunId!;

  // Duplicate user text in the same limited window still gets a fresh runId
  session.entries.push(
    { kind: 'message', role: 'user', text: 'Check tests' },
    { kind: 'message', role: 'assistant', text: 'Tests pass now' },
  );
  const pollC = await backend.read(threadId, 10);
  assert.notEqual(pollC.thread.latestRunId, turnA, 'new turn gets fresh ID even with identical text');
  const pollD = await backend.read(threadId, 10);
  assert.equal(pollC.thread.latestRunId, pollD.thread.latestRunId, 'stable again once idle');

  const outcome = await backend.wait(threadId, { ...fastWait, after: turnA });
  assert.equal(outcome.kind, 'settled');
  assert.equal(outcome.kind === 'settled' ? outcome.answer : '', 'Tests pass now');
});

test('turn ids stay stable across callers reading different counts and a sliding window', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });
  const threadId = await backend.start({
    workspace: { kind: 'folder', path: '/Users/you/notes', name: 'Notes' },
    title: 'Many turns',
    brief: 'Initial',
  });
  const session = fake.sessions.get(threadId)!;
  session.state = 'done';
  session.readState = 'done';
  session.entries = [];
  for (let index = 1; index <= 12; index += 1) {
    session.entries.push(
      { kind: 'message', role: 'user', text: `turn ${index}` },
      { kind: 'message', role: 'assistant', text: `reply ${index}` },
    );
  }
  // The Jobs poll asks for 40 messages and `wait`/reconcile for 3: both must see the same latest turn.
  const short = await backend.read(threadId, 3);
  const long = await backend.read(threadId, 40);
  assert.equal(short.thread.latestRunId, long.thread.latestRunId);
  const latest = long.thread.latestRunId ?? '';
  assert.match(latest, /^turn-/);

  // A window that slides (over 100 entries) keeps the last turn's id: it is content, not its position.
  session.entries.push(...Array.from({ length: 90 }, (_, index): OrcaReadEntry => ({ kind: 'message', role: 'assistant', text: `note ${index}` })));
  const slid = await backend.read(threadId, 3);
  assert.equal(slid.thread.latestRunId, latest);
});

test('repeated identical exchanges get distinct turn IDs so replies are never dropped', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });
  const threadId = await backend.start({
    workspace: { kind: 'folder', path: '/Users/you/notes', name: 'Notes' },
    title: 'Repeated exchange',
    brief: 'Start',
  });
  const session = fake.sessions.get(threadId)!;
  session.state = 'done';
  session.readState = 'done';
  session.entries = [
    { kind: 'message', role: 'user', text: 'Start' },
    { kind: 'message', role: 'assistant', text: 'Done.' },
  ];
  const r1 = await backend.read(threadId);
  const id1 = r1.thread.latestRunId!;

  // First "continue" -> "Done."
  session.entries.push(
    { kind: 'message', role: 'user', text: 'continue' },
    { kind: 'message', role: 'assistant', text: 'Done.' },
  );
  const r2 = await backend.read(threadId);
  const id2 = r2.thread.latestRunId!;
  assert.notEqual(id2, id1);
  assert.equal(step({ phase: IDLE, lastPostedRunId: id1 }, r2).do, 'post');

  // Second identical "continue" -> "Done." must still get a brand-new runId and post!
  session.entries.push(
    { kind: 'message', role: 'user', text: 'continue' },
    { kind: 'message', role: 'assistant', text: 'Done.' },
  );
  const r3 = await backend.read(threadId);
  const id3 = r3.thread.latestRunId!;
  assert.notEqual(id3, id2, 'second identical exchange must not collide with lastPostedRunId');
  assert.notEqual(id3, id1);
  assert.equal(step({ phase: IDLE, lastPostedRunId: id2 }, r3).do, 'post');

  // Third identical "continue" -> "Done." also gets a fresh runId.
  session.entries.push(
    { kind: 'message', role: 'user', text: 'continue' },
    { kind: 'message', role: 'assistant', text: 'Done.' },
  );
  const r4 = await backend.read(threadId);
  const id4 = r4.thread.latestRunId!;
  assert.notEqual(id4, id3);
  assert.equal(step({ phase: IDLE, lastPostedRunId: id3 }, r4).do, 'post');

  // Follow-ups carrying Orca mail message IDs stay distinct even when an earlier identical exchange scrolls out.
  const mail = (msgId: string, body: string) =>
    `──── From: SERRA (serra) ────\nSubject: Follow-up\n\n${body}\n[Reply: orca orchestration reply --id ${msgId}]\n────────────────────`;
  session.entries = [
    { kind: 'message', role: 'user', text: mail('msg-1', 'continue') },
    { kind: 'message', role: 'assistant', text: 'Done.' },
    { kind: 'message', role: 'user', text: mail('msg-2', 'continue') },
    { kind: 'message', role: 'assistant', text: 'Done.' },
  ];
  const m2 = await backend.read(threadId);
  // Evict msg-1 and append msg-3 with identical text: msg-3 must still differ from msg-2!
  session.entries = [
    { kind: 'message', role: 'user', text: mail('msg-2', 'continue') },
    { kind: 'message', role: 'assistant', text: 'Done.' },
    { kind: 'message', role: 'user', text: mail('msg-3', 'continue') },
    { kind: 'message', role: 'assistant', text: 'Done.' },
  ];
  const m3 = await backend.read(threadId);
  assert.notEqual(m3.thread.latestRunId, m2.thread.latestRunId);
  assert.equal(step({ phase: IDLE, lastPostedRunId: m2.thread.latestRunId }, m3).do, 'post');
});

test('a user entry seen before Orca flips its state is running, not a settled empty turn; a dead one fails', async () => {
  const fake = createFakeOrcaCli();
  let clock = Date.now();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec, now: () => clock });
  const threadId = await backend.start({
    workspace: { kind: 'folder', path: '/Users/you/notes', name: 'Notes' },
    title: 'Race',
    brief: 'First',
  });
  const session = fake.sessions.get(threadId)!;
  session.state = 'done';
  session.readState = 'done';
  session.entries.push({ kind: 'message', role: 'assistant', text: 'First answer' });
  const settled = await backend.read(threadId);
  assert.equal(settled.thread.status, 'idle');

  // Orca appends the follow-up before its session state leaves `done`.
  session.entries.push({ kind: 'message', role: 'user', text: 'Second' });
  const raced = await backend.read(threadId);
  assert.equal(raced.thread.status, 'running', 'a user-only turn is still in progress');
  assert.match(raced.thread.activeRunId ?? '', /^turn-/);
  assert.equal(raced.thread.latestRunId, settled.thread.latestRunId);

  // Orca never flips state and never writes a reply: after the grace, the turn fails instead of running forever.
  clock += USER_ONLY_GRACE_MS + 1;
  const dead = await backend.read(threadId);
  assert.equal(dead.thread.status, 'failed');
  assert.equal(dead.thread.activeRunId, null);
  assert.equal(dead.thread.latestRunId, raced.thread.activeRunId);
  assert.equal(dead.thread.error, 'Orca stopped before replying.');

  // A reply that does arrive clears the failure.
  session.entries.push({ kind: 'message', role: 'assistant', text: 'Second answer' });
  const answered = await backend.read(threadId);
  assert.equal(answered.thread.status, 'idle');
  assert.equal(answered.thread.latestRunId, raced.thread.activeRunId);
});

test('waiting/blocked states map to pendingRequestCount: 1 and error entries map to failed status', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });
  const threadId = await backend.start({
    workspace: { kind: 'folder', path: '/Users/you/notes', name: 'Notes' },
    title: 'Approval test',
    brief: 'Run migration',
  });
  const session = fake.sessions.get(threadId)!;

  // Waiting state takes priority even if read.state reports 'working'
  session.state = 'waiting';
  session.readState = 'working';
  const waiting = await backend.read(threadId);
  assert.equal(waiting.thread.status, 'waiting');
  assert.equal(waiting.thread.pendingRequestCount, 1);
  const turnId = waiting.thread.activeRunId ?? '';
  assert.match(turnId, /^turn-/);
  assert.equal((await backend.wait(threadId, { ...fastWait, after: null })).kind, 'pending');

  // Blocked state also maps to waiting + pendingRequestCount: 1
  session.state = 'blocked';
  const blocked = await backend.read(threadId);
  assert.equal(blocked.thread.status, 'waiting');
  assert.equal(blocked.thread.pendingRequestCount, 1);

  // Latest turn ending with an error entry -> status: 'failed' with error text
  session.state = 'done';
  session.readState = 'done';
  session.entries.push({ kind: 'error', text: 'Authentication failed: sign in to Claude and try again.' });
  const failed = await backend.read(threadId);
  assert.equal(failed.thread.status, 'failed');
  assert.equal(failed.thread.activeRunId, null);
  assert.equal(failed.thread.latestRunId, turnId);
  assert.equal(failed.thread.error, 'Authentication failed: sign in to Claude and try again.');
  const settledFailed = await backend.wait(threadId, { ...fastWait, after: null });
  assert.equal(settledFailed.kind, 'settled');
  assert.equal(settledFailed.kind === 'settled' ? settledFailed.answer : 'x', null);

  // If an assistant reply follows an error in the same turn, the turn recovered -> idle without error
  session.entries.push({ kind: 'message', role: 'assistant', text: 'Recovered and completed.' });
  const recovered = await backend.read(threadId);
  assert.equal(recovered.thread.status, 'idle');
  assert.equal(recovered.thread.error, undefined);

  // Closed session (place: null) still reads as idle with its transcript
  session.closed = true;
  const closed = await backend.read(threadId);
  assert.equal(closed.thread.status, 'idle');
  assert.equal(closed.thread.activeRunId, null);
  assert.equal(closed.thread.latestRunId, turnId);
});

test('list() supports crash recovery matching repo, title, and since (newest first), and returns [] for unknown repo', async () => {
  const fake = createFakeOrcaCli();
  fake.repos.push(
    { id: 'repo-a', path: '/Users/you/acme/project', displayName: 'project', kind: 'git' },
    { id: 'repo-b', path: '/Users/you/acme/other', displayName: 'other', kind: 'git' },
  );
  fake.sessions.set('s-older', {
    sessionId: 's-older', agent: 'claude', title: 'Serra: deploy', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/w1', workspace: '/Users/you/orca/workspaces/w1',
    state: 'done', entries: [], updatedAt: '2026-12-04T18:01:00.000Z',
  });
  fake.sessions.set('s-newer', {
    sessionId: 's-newer', agent: 'claude', title: 'Serra: deploy', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/w2', workspace: '/Users/you/orca/workspaces/w2',
    state: 'working', entries: [], updatedAt: '2026-12-04T18:05:00.000Z',
  });
  fake.sessions.set('s-stale', {
    sessionId: 's-stale', agent: 'claude', title: 'Serra: deploy', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/w3', workspace: '/Users/you/orca/workspaces/w3',
    state: 'done', entries: [], updatedAt: '2026-12-04T17:00:00.000Z',
  });
  fake.sessions.set('s-other-repo', {
    sessionId: 's-other-repo', agent: 'claude', title: 'Serra: deploy', repoId: 'repo-b',
    worktreeId: 'repo-b::/Users/you/orca/workspaces/w4', workspace: '/Users/you/orca/workspaces/w4',
    state: 'done', entries: [], updatedAt: '2026-12-04T18:06:00.000Z',
  });
  fake.sessions.set('s-other-title', {
    sessionId: 's-other-title', agent: 'claude', title: 'Serra: something else', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/w5', workspace: '/Users/you/orca/workspaces/w5',
    state: 'done', entries: [], updatedAt: '2026-12-04T18:07:00.000Z',
  });
  // A restart between Orca's create and Serra's save, before the chat rename: the title is still Orca's, but the
  // worktree carries the slug of the title Serra will save.
  fake.sessions.set('s-slug-workspace', {
    sessionId: 's-slug-workspace', agent: 'claude', title: 'Untitled task', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/w6', workspace: 'serra-crash-recovery',
    state: 'working', entries: [], updatedAt: '2026-12-04T18:08:00.000Z',
  });
  fake.sessions.set('s-slug-worktree', {
    sessionId: 's-slug-worktree', agent: 'claude', title: 'Untitled task', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/serra-crash-recovery', workspace: '/Users/you/orca/workspaces/w7',
    state: 'working', entries: [], updatedAt: '2026-12-04T18:03:00.000Z',
  });
  fake.sessions.set('s-other-agent', {
    sessionId: 's-other-agent', agent: 'codex', title: 'Serra: deploy', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/serra-deploy', workspace: 'serra-deploy',
    state: 'working', entries: [], updatedAt: '2026-12-04T18:09:00.000Z',
  });
  fake.sessions.set('s-generic-task', {
    sessionId: 's-generic-task', agent: 'claude', title: 'Untitled task', repoId: 'repo-a',
    worktreeId: 'repo-a::/Users/you/orca/workspaces/task', workspace: 'task',
    state: 'working', entries: [], updatedAt: '2026-12-04T18:09:00.000Z',
  });

  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });
  assert.deepEqual(
    await backend.list({ project: '/Users/you/acme/project', title: 'Serra: deploy', since: '2026-12-04T18:00:00.000Z' }),
    ['s-newer', 's-older'],
  );
  // With no rename yet, the session's Orca worktree name (or the worktree id's last segment) still finds the chat.
  assert.deepEqual(
    await backend.list({ project: '/Users/you/acme/project', title: 'Serra: crash recovery', since: '2026-12-04T18:00:00.000Z' }),
    ['s-slug-workspace', 's-slug-worktree'],
  );
  // A title with no ASCII slug characters doesn't match unrelated generic `task` worktrees; invalid `since` returns [].
  assert.deepEqual(
    await backend.list({ project: '/Users/you/acme/project', title: '???', since: '2026-12-04T18:00:00.000Z' }),
    [],
  );
  assert.deepEqual(
    await backend.list({ project: '/Users/you/acme/project', title: 'Serra: deploy', since: 'not-a-date' }),
    [],
  );
  // Missing repo never throws
  assert.deepEqual(
    await backend.list({ project: '/Users/you/acme/unregistered', title: 'Serra: deploy', since: '2026-12-04T18:00:00.000Z' }),
    [],
  );
});

test('read and show get a 15s timeout, send 30s, and a start keeps its 180s launch budget', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });

  assert.equal(ORCA_START_TIMEOUT_MS, 180_000);
  assert.equal(ORCA_READ_TIMEOUT_MS, 15_000);
  assert.equal(ORCA_SEND_TIMEOUT_MS, 30_000);

  const threadId = await backend.start({
    workspace: { kind: 'worktree', project: '/Users/you/acme/project', baseRef: 'origin/main', branch: 'serra/timeouts' },
    title: 'Timeout test',
    brief: 'Start',
  });
  await backend.read(threadId);
  await backend.send(threadId, 'Follow-up');

  const startCreate = fake.calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'create');
  assert.equal(startCreate?.timeoutMs, ORCA_START_TIMEOUT_MS);
  const show = fake.calls.find((call) => call.args[0] === 'agent' && call.args[1] === 'show');
  const read = fake.calls.find((call) => call.args[0] === 'agent' && call.args[1] === 'read');
  const send = fake.calls.find((call) => call.args[0] === 'agent' && call.args[1] === 'send');
  assert.equal(show?.timeoutMs, ORCA_READ_TIMEOUT_MS);
  assert.equal(read?.timeoutMs, ORCA_READ_TIMEOUT_MS);
  assert.equal(send?.timeoutMs, ORCA_SEND_TIMEOUT_MS);
});

test('settle(), interrupt(), and check() meet backend contract', async () => {
  const fake = createFakeOrcaCli();
  const backend = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });

  // check() returns appVersion when reachable, throws clearly when unreachable
  assert.deepEqual(await backend.check!(), { version: '1.4.278' });
  fake.setStatus({ running: false, reachable: false, state: 'stopped', appVersion: null });
  await assert.rejects(backend.check!(), /Orca isn't running\. Open Orca and try again\./);
  fake.setStatus({ running: true, reachable: true, state: 'ready', appVersion: '1.4.278' });

  // interrupt() throws a truthful plain sentence
  await assert.rejects(
    backend.interrupt('sess-1', 'stop'),
    /Orca chat sessions can't be interrupted from Serra yet — stop it in Orca\./,
  );

  // settle() marks worktree completed
  const threadId = await backend.start({
    workspace: { kind: 'worktree', project: '/Users/you/acme/project', baseRef: 'origin/main', branch: 'serra/settle-me' },
    title: 'Settle test',
    brief: 'Done',
  });
  await backend.settle(threadId);
  const setCall = fake.calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'set');
  assert.ok(setCall?.args.includes('--workspace-status'));
  assert.ok(setCall?.args.includes('completed'));

  // settle() never throws for missing or already-closed sessions
  await backend.settle('missing-session-id');
  fake.sessions.get(threadId)!.closed = true;
  await backend.settle(threadId);
});

test('bot posts where: "orca" waiting notice and rewrites Orca worktree paths; all four chat adapters render Orca waiting copy', async (t: TestContext) => {
  const { config } = testProfile(t);
  const fake = createFakeOrcaCli();
  const orca = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec: fake.exec });
  const slack = createFakeSlack({ names: { [OWNER]: 'Alex' } });
  const clock = fakeClock();
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const bot = createBot({
    config,
    ...slackChat(slack.client, config, { botUserId: 'UBOT' }),
    agents: singleBackend(orca),
    store: createStore(config.statePath),
    loadIndex: createKnowledge(config.knowledgeDir).loadIndex,
    loadKnowledge: (visibility) => createKnowledge(config.knowledgeDir).briefKnowledge(visibility),
    logger: quiet,
    fetchBase: async () => {},
    clock,
  });

  await bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.001', user: OWNER, text: '<@UBOT> update config', direct: true });
  const session = fake.sessions.get('sess-1')!;

  // Waiting in Orca posts the Slack Orca waiting notice (not T3 or Serra app).
  session.state = 'waiting';
  await bot.poll();
  const posts = slack.callsTo('chat.postMessage');
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]?.text), /waiting for you in Orca: open Orca to answer/);
  assert.doesNotMatch(String(posts[0]?.text), /Jobs › Transcript|waiting for you in T3/);

  // Finishing with a local file link inside Orca's worktrees root rewrites it relative to the worktree root.
  session.state = 'done';
  session.readState = 'done';
  const orcaFile = join(orcaWorktreesDir(), 'project', 'wt-a', 'src', 'index.ts');
  session.entries.push({ kind: 'message', role: 'assistant', text: `Updated [index.ts](${orcaFile}).` });
  await bot.poll();
  const afterDone = slack.callsTo('chat.postMessage');
  assert.equal(afterDone.length, 2);
  assert.doesNotMatch(JSON.stringify(afterDone[1]), new RegExp(orcaWorktreesDir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(JSON.stringify(afterDone[1]), /src\/index\.ts/);

  // Direct adapter check across Slack, Telegram, Discord, and ClickUp for `where: 'orca'`, `where: 'app'`, and default T3.
  const dir = mkdtempSync(join(tmpdir(), 'serra-orca-notices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const slackAdapter = createSlackChat({
    client: slack.client,
    owner: OWNER,
    botUserId: () => 'UBOT',
    botToken: config.botToken,
    profileDir: dir,
    logger: quiet,
    clock,
  });
  await slackAdapter.chat.notice({ conversation: 'C0123456789', thread: '200.001' }, { kind: 'waiting-in-t3', link: null, where: 'app' });
  assert.match(String(slack.callsTo('chat.postMessage').at(-1)?.text), /Jobs › Transcript/);

  const tgFake = createFakeTelegram();
  const tgApi = createTelegramApi(() => TELEGRAM_TOKEN, tgFake.fetch);
  const tgChat = createTelegramChat({
    api: tgApi,
    store: createThreadStore(dir, 'telegram'),
    botId: () => String(TELEGRAM_BOT.id),
    username: () => TELEGRAM_BOT.username,
    owner: () => '4242',
    names: new Map(),
    profileDir: dir,
    logger: quiet,
    clock,
  });
  await tgChat.chat.notice({ conversation: 'telegram:4242', thread: '1' }, { kind: 'waiting-in-t3', link: null, where: 'orca' });
  assert.match(String(tgFake.sent.at(-1)?.text), /waiting for you in Orca: open Orca to answer/);

  const dcFake = createFakeDiscord();
  const dcApi = createDiscordApi(createDiscordRest(() => DISCORD_TOKEN, { makeRequest: dcFake.makeRequest as unknown as RESTOptions['makeRequest'] }));
  const dcChat = createDiscordChat({
    api: dcApi,
    store: createThreadStore(dir, 'discord'),
    botId: () => DISCORD_BOT.id,
    owner: () => '3333333333333333333',
    names: new Map(),
    channels: { dms: new Map([['5555555555555555555', '3333333333333333333']]), guilds: new Map() },
    profileDir: dir,
    logger: quiet,
    clock,
  });
  await dcChat.chat.notice({ conversation: 'discord:5555555555555555555', thread: '1' }, { kind: 'waiting-in-t3', link: null, where: 'orca' });
  assert.match(String(dcFake.sent.at(-1)?.content), /waiting for you in Orca: open Orca to answer/);

  const cuFake = createFakeClickUp({ now: () => clock.now() });
  cuFake.addChannel({ id: 'dm-owner', type: 'DM' });
  const cuApi = createClickUpApi(() => CLICKUP_TOKEN, { fetch: cuFake.fetch });
  const cuChat = createClickUpChat({
    api: cuApi,
    workspace: WORKSPACE,
    store: createThreadStore(dir, 'clickup'),
    botId: () => CLICKUP_BOT.id,
    username: () => CLICKUP_BOT.username,
    owner: () => ({ id: '2222222', dm: 'dm-owner' }),
    names: new Map(),
    poller: { track: () => {}, closeCopy: () => {}, typeOf: () => 'DM' },
    logger: quiet,
    clock,
  });
  await cuChat.chat.notice({ conversation: 'clickup:dm-owner', thread: null }, { kind: 'waiting-in-t3', link: null, where: 'orca' });
  assert.match(String(cuFake.posts.at(-1)?.content), /waiting for you in Orca: open Orca to answer/);

  // A job whose Orca went away gets one fixed sentence per chat, never worker words.
  await slackAdapter.chat.notice({ conversation: 'C0123456789', thread: '200.001' }, { kind: 'orca-unavailable' });
  assert.match(String(slack.callsTo('chat.postMessage').at(-1)?.text), /Orca isn’t running\. Open Orca and this job will continue\./);
  await tgChat.chat.notice({ conversation: 'telegram:4242', thread: '1' }, { kind: 'orca-unavailable' });
  assert.match(String(tgFake.sent.at(-1)?.text), /Orca isn’t running\. Open Orca and this job will continue\./);
  await dcChat.chat.notice({ conversation: 'discord:5555555555555555555', thread: '1' }, { kind: 'orca-unavailable' });
  assert.match(String(dcFake.sent.at(-1)?.content), /Orca isn’t running\. Open Orca and this job will continue\./);
  await cuChat.chat.notice({ conversation: 'clickup:dm-owner', thread: null }, { kind: 'orca-unavailable' });
  assert.match(String(cuFake.posts.at(-1)?.content), /Orca isn’t running\. Open Orca and this job will continue\./);
});

test('a following Orca job says once when Orca is down, again after it returns, and leaves the worktree open for follow-ups', async (t: TestContext) => {
  const { config } = testProfile(t);
  const fake = createFakeOrcaCli();
  let down = false;
  const exec: OrcaRunner = async (cmd, args, options) => {
    if (down) throw new OrcaError('runtime_unavailable', "Orca isn't running.");
    return fake.exec(cmd, args, options);
  };
  const orca = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec });
  const slack = createFakeSlack({ names: { [OWNER]: 'Alex' } });
  const clock = fakeClock();
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const bot = createBot({
    config,
    ...slackChat(slack.client, config, { botUserId: 'UBOT' }),
    agents: singleBackend(orca),
    store: createStore(config.statePath),
    loadIndex: createKnowledge(config.knowledgeDir).loadIndex,
    loadKnowledge: (visibility) => createKnowledge(config.knowledgeDir).briefKnowledge(visibility),
    logger: quiet,
    fetchBase: async () => {},
    clock,
  });
  await bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.001', user: OWNER, text: '<@UBOT> update config', direct: true });
  const notices = (): number => slack.callsTo('chat.postMessage').filter((call) => /Orca isn’t running/.test(String(call.text))).length;

  down = true;
  await bot.poll();
  assert.equal(notices(), 1);
  await bot.poll();
  assert.equal(notices(), 1, 'the same outage is said once, not every poll');

  down = false;
  await bot.poll();
  down = true;
  await bot.poll();
  assert.equal(notices(), 2, 'a new outage is said again');

  down = false;
  const session = fake.sessions.get('sess-1')!;
  session.state = 'done';
  session.readState = 'done';
  session.entries.push({ kind: 'message', role: 'assistant', text: 'Updated.' });
  await bot.poll();
  await bot.poll();
  const setCall = fake.calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'set');
  assert.equal(setCall, undefined, 'posting a turn must not mark the Orca worktree completed while the thread may continue');

  // Once settled to idle, background follow-up checks must not ping the thread if Orca is closed.
  await clock.advance(2 * 60_000);
  down = true;
  await bot.poll();
  assert.equal(notices(), 2, 'an idle job stays quiet when Orca is down');
});

test('a settled Orca job stays quiet while Orca is down, across a restart, and is told again once its worker starts a run', async (t: TestContext) => {
  const { config } = testProfile(t);
  const fake = createFakeOrcaCli();
  let down = false;
  const exec: OrcaRunner = async (cmd, args, options) => {
    if (down) throw new OrcaError('runtime_unavailable', "Orca isn't running.");
    return fake.exec(cmd, args, options);
  };
  const orca = createOrcaBackend({ bin: '/Users/you/bin/orca', agent: 'claude', exec });
  const slack = createFakeSlack({ names: { [OWNER]: 'Alex' } });
  const clock = fakeClock();
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const start = () => createBot({
    config,
    ...slackChat(slack.client, config, { botUserId: 'UBOT' }),
    agents: singleBackend(orca),
    store: createStore(config.statePath),
    loadIndex: createKnowledge(config.knowledgeDir).loadIndex,
    loadKnowledge: (visibility) => createKnowledge(config.knowledgeDir).briefKnowledge(visibility),
    logger: quiet,
    fetchBase: async () => {},
    clock,
  });
  const bot = start();
  await bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.001', user: OWNER, text: '<@UBOT> update config', direct: true });
  const notices = (): number => slack.callsTo('chat.postMessage').filter((call) => /Orca isn’t running/.test(String(call.text))).length;
  const reads = (): number => fake.calls.length;

  const session = fake.sessions.get('sess-1')!;
  session.state = 'done';
  session.readState = 'done';
  session.entries.push({ kind: 'message', role: 'assistant', text: 'Updated.' });
  await bot.poll();
  await bot.poll();
  assert.ok(slack.callsTo('chat.postMessage').some((call) => /Updated\./.test(String(call.text))), 'the reply was posted and the job settled');

  // Each idle check tries Orca and fails; neither they nor a restart (its reconcile and next idle check) may say it's down.
  down = true;
  for (let check = 0; check < 3; check += 1) {
    await clock.advance(2 * 60_000);
    await bot.poll();
  }
  const restarted = start();
  await restarted.reconcile();
  await clock.advance(2 * 60_000);
  await restarted.poll();
  assert.equal(notices(), 0, 'a settled job is not told Orca is down, before or after a restart');

  // Orca is back and the worker starts a run of its own (following CI): the bot follows it, so an outage is said again.
  down = false;
  session.state = 'working';
  session.readState = 'working';
  session.entries.push({ kind: 'message', role: 'user', text: 'CI failed, fixing.' });
  const before = reads();
  await clock.advance(2 * 60_000);
  await restarted.poll();
  assert.ok(reads() > before, 'the idle check read Orca and saw the new run');
  down = true;
  await restarted.poll();
  assert.equal(notices(), 1, 'a job following a run again hears once that Orca is down');
});
