import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { CommandError } from '../src/lib/errors.ts';
import {
  DEFAULT_ORCA_BIN,
  ensureOrcaRepo,
  extractOrcaMailId,
  findOrca,
  installedOrcaAgents,
  listOrcaAgents,
  listOrcaModels,
  listOrcaRepos,
  orcaWorktreesDir,
  OrcaError,
  orcaStatus,
  readOrcaAgent,
  sendOrcaMessage,
  settleOrcaWorktree,
  showOrcaAgent,
  startOrcaFolder,
  startOrcaWorktree,
  stripOrcaMailEnvelope,
  type OrcaRunner,
} from '../src/orca.ts';

const okJson = (result: unknown): string => JSON.stringify({ id: 'req-1', ok: true, result });
const errJson = (code: string, message: string): string => JSON.stringify({ id: 'req-1', ok: false, error: { code, message } });

interface RecordedCall {
  cmd: string;
  args: string[];
  input?: string;
}

const makeRunner = (handler: (call: RecordedCall) => string | Promise<string>): { exec: OrcaRunner; calls: RecordedCall[] } => {
  const calls: RecordedCall[] = [];
  const exec: OrcaRunner = async (cmd, args, options) => {
    const call: RecordedCall = { cmd, args, ...(options?.input !== undefined ? { input: options.input } : {}) };
    calls.push(call);
    return handler(call);
  };
  return { exec, calls };
};

test('findOrca runs only on macOS, prefers ORCA_BIN then app bundle then PATH, and verifies binaries with orca status --json', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'serra-orca-find-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const envBin = join(root, 'custom-orca');
  const pathDir = join(root, 'bin');
  const pathBin = join(pathDir, 'orca');
  const fakeDir = join(root, 'fake-bin');
  const fakeBin = join(fakeDir, 'orca');
  const defaultBin = join(root, 'app-orca');
  const nonExecDir = join(root, 'bad-bin');
  mkdirSync(pathDir);
  mkdirSync(fakeDir);
  mkdirSync(nonExecDir);
  mkdirSync(join(nonExecDir, 'orca')); // directory named orca must not match
  const realOrcaScript = '#!/bin/sh\nprintf \'{"ok":true,"result":{"app":{"running":false},"runtime":{"reachable":false,"state":"stopped"}}}\\n\'\n';
  const plotlyScript = '#!/bin/sh\necho "Plotly orca: unknown command status" >&2\nexit 1\n';
  writeFileSync(envBin, realOrcaScript, { mode: 0o700 });
  writeFileSync(pathBin, realOrcaScript, { mode: 0o700 });
  writeFileSync(defaultBin, realOrcaScript, { mode: 0o700 });
  writeFileSync(fakeBin, plotlyScript, { mode: 0o700 });

  assert.equal(DEFAULT_ORCA_BIN, '/Applications/Orca.app/Contents/Resources/bin/orca');
  assert.equal(orcaWorktreesDir(), join(homedir(), 'orca', 'workspaces'));

  // Non-macOS (e.g. Linux with GNOME /usr/bin/orca) skips discovery completely and never executes the binary.
  let probed = 0;
  const countingExec: OrcaRunner = async () => {
    probed += 1;
    return okJson({ app: { running: false }, runtime: { reachable: false, state: 'stopped' } });
  };
  assert.equal(await findOrca(pathDir, { env: { ORCA_BIN: envBin }, defaultBin, platform: 'linux', exec: countingExec }), null);
  assert.equal(probed, 0, 'non-macOS never spawns any candidate binary');

  // On macOS: ORCA_BIN takes precedence over app bundle and PATH.
  assert.equal(await findOrca(pathDir, { env: { ORCA_BIN: envBin }, defaultBin, platform: 'darwin' }), envBin);
  // App bundle takes precedence over PATH so an unrelated `orca` on PATH cannot shadow Orca.app.
  assert.equal(await findOrca(`${fakeDir}${delimiter}${pathDir}`, { env: {}, defaultBin, platform: 'darwin' }), defaultBin);
  assert.equal(await findOrca(pathDir, { env: { ORCA_BIN: join(root, 'missing-orca') }, defaultBin, platform: 'darwin' }), defaultBin);
  // Without an app bundle, a non-Orca binary on PATH (e.g. Plotly) is rejected and later verified PATH entries still work.
  const missingDefault = join(root, 'no-default');
  assert.equal(await findOrca(fakeDir, { env: {}, defaultBin: missingDefault, platform: 'darwin' }), null);
  assert.equal(await findOrca(`${fakeDir}${delimiter}${pathDir}`, { env: {}, defaultBin: missingDefault, platform: 'darwin' }), pathBin);
  // A relative PATH entry (`:` or `.`) is never trusted: it would resolve against Serra's folder.
  assert.equal(await findOrca(`.${delimiter}${pathDir}`, { env: {}, defaultBin: missingDefault, platform: 'darwin' }), pathBin);
  // null when nothing exists.
  assert.equal(await findOrca(nonExecDir, { env: {}, defaultBin: missingDefault, platform: 'darwin' }), null);
});

test('orcaStatus parses nested v1.4.278 status, stopped state, flat shape, and passes --environment', async () => {
  const nested = makeRunner(() => okJson({
    app: { running: true, pid: 1234 },
    runtime: { reachable: true, state: 'ready', appVersion: '1.4.278' },
  }));
  const status = await orcaStatus('/Users/you/bin/orca', { environment: 'mac-mini', exec: nested.exec });
  assert.deepEqual(status, { running: true, reachable: true, state: 'ready', appVersion: '1.4.278' });
  assert.deepEqual(nested.calls[0]?.args, ['status', '--environment=mac-mini', '--json']);

  const stopped = makeRunner(() => okJson({ app: { running: false }, runtime: null }));
  assert.deepEqual(await orcaStatus('/Users/you/bin/orca', { exec: stopped.exec }), {
    running: false, reachable: false, state: 'stopped', appVersion: null,
  });

  const flat = makeRunner(() => okJson({ running: true, reachable: true, state: 'ready', appVersion: null }));
  assert.deepEqual(await orcaStatus('/Users/you/bin/orca', { exec: flat.exec }), {
    running: true, reachable: true, state: 'ready', appVersion: null,
  });

  const bad = makeRunner(() => okJson({ app: { running: 'yes' } }));
  await assert.rejects(orcaStatus('/Users/you/bin/orca', { exec: bad.exec }), /Unexpected Orca status output/);
});

test('installedOrcaAgents parses agents list and rejects malformed entries', async () => {
  const { exec, calls } = makeRunner(() => okJson({
    agents: [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex', default: false },
    ],
  }));
  const agents = await installedOrcaAgents('/Users/you/bin/orca', { exec });
  assert.deepEqual(agents, [
    { id: 'claude', name: 'Claude', default: true },
    { id: 'codex', name: 'Codex', default: false },
  ]);
  assert.deepEqual(calls[0]?.args, ['agent', 'installed', '--json']);

  const bad = makeRunner(() => okJson({ agents: [{ id: 'claude', name: 'Claude' }] }));
  await assert.rejects(installedOrcaAgents('/Users/you/bin/orca', { exec: bad.exec }), /Unexpected entry/);
});

test('listOrcaModels lists model ids for an agent, forwards --environment, and rejects malformed answers', async () => {
  const { exec, calls } = makeRunner(() => okJson({
    models: [
      { id: 'claude-sonnet-4-5', name: 'Sonnet 4.5' },
      { id: 'claude-opus-4-1' },
    ],
  }));
  assert.deepEqual(
    await listOrcaModels('claude', '/Users/you/bin/orca', { environment: 'mac-mini', exec }),
    [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-1' }],
  );
  assert.deepEqual(calls[0]?.args, ['agent', 'models', '--agent', 'claude', '--environment=mac-mini', '--json']);

  const notList = makeRunner(() => okJson({ models: 'nope' }));
  await assert.rejects(
    listOrcaModels('claude', '/Users/you/bin/orca', { exec: notList.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'invalid_response',
  );

  const badEntry = makeRunner(() => okJson({ models: [{ name: 'No id' }] }));
  await assert.rejects(
    listOrcaModels('claude', '/Users/you/bin/orca', { exec: badEntry.exec }),
    /Unexpected entry in Orca agent models output/,
  );

  // An agent id that would parse as a flag is refused before any spawn.
  const guarded = makeRunner(() => okJson({ models: [] }));
  await assert.rejects(
    listOrcaModels('--environment=evil', '/Users/you/bin/orca', { exec: guarded.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'invalid_argument',
  );
  assert.equal(guarded.calls.length, 0);
});

test('listOrcaRepos and ensureOrcaRepo match by path/realpath and add missing git or folder repos', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'serra-orca-repo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const realDir = join(root, 'acme-project');
  const linkDir = join(root, 'acme-link');
  mkdirSync(realDir);
  symlinkSync(realDir, linkDir);

  const existingRunner = makeRunner(({ args }) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return okJson({ repos: [{ id: 'repo-1', path: realDir, displayName: 'acme/project', kind: 'git' }] });
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  });
  const repos = await listOrcaRepos('/Users/you/bin/orca', { exec: existingRunner.exec });
  assert.deepEqual(repos, [{ id: 'repo-1', path: realDir, displayName: 'acme/project', kind: 'git' }]);
  // Matches via symlink realpath without calling `repo add`
  assert.equal(await ensureOrcaRepo(linkDir, 'git', '/Users/you/bin/orca', { exec: existingRunner.exec }), 'repo-1');
  assert.equal(existingRunner.calls.filter((c) => c.args[1] === 'add').length, 0);

  // Missing git repo -> calls `repo add --path ... --json`
  const addGit = makeRunner(({ args }) => {
    if (args[1] === 'list') return okJson({ repos: [] });
    if (args[1] === 'add') return okJson({ repo: { id: 'repo-new' } });
    throw new Error('unexpected');
  });
  assert.equal(await ensureOrcaRepo('/Users/you/acme/project', 'git', '/Users/you/bin/orca', { exec: addGit.exec }), 'repo-new');
  assert.deepEqual(addGit.calls[1]?.args, ['repo', 'add', '--path', '/Users/you/acme/project', '--json']);

  // Missing folder repo -> passes `--kind folder`
  const addFolder = makeRunner(({ args }) => {
    if (args[1] === 'list') return okJson({ repos: [] });
    if (args[1] === 'add') return okJson({ id: 'folder-1' });
    throw new Error('unexpected');
  });
  assert.equal(await ensureOrcaRepo('/Users/you/meetings', 'folder', '/Users/you/bin/orca', { exec: addFolder.exec }), 'folder-1');
  assert.deepEqual(addFolder.calls[1]?.args, ['repo', 'add', '--path', '/Users/you/meetings', '--kind', 'folder', '--json']);
});

test('startOrcaWorktree creates worktree chat, forwards model/effort, best-effort renames, and surfaces fallback errors', async () => {
  const { exec, calls } = makeRunner(({ args }) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return okJson({ repos: [{ id: 'repo-42', path: '/Users/you/acme/project', displayName: 'project', kind: 'git' }] });
    }
    if (args[0] === 'worktree' && args[1] === 'create') {
      return okJson({
        worktree: { id: 'repo-42::/Users/you/orca/workspaces/fix-bug' },
        launch: { outcome: { kind: 'chat', sessionId: 'sess-123' } },
      });
    }
    if (args[0] === 'chat' && args[1] === 'rename') {
      return errJson('rename_failed', 'Rename temporarily unavailable');
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  });

  const started = await startOrcaWorktree(
    {
      project: '/Users/you/acme/project',
      baseRef: 'origin/main',
      branch: 'serra/fix-bug',
      agent: 'claude',
      brief: 'Fix the flaky test.',
      title: 'Serra: Fix flaky test',
      model: 'claude-sonnet',
      effort: 'high',
    },
    '/Users/you/bin/orca',
    { exec },
  );
  // Best-effort rename failure does NOT fail startup
  assert.deepEqual(started, { sessionId: 'sess-123', worktreeId: 'repo-42::/Users/you/orca/workspaces/fix-bug' });
  assert.deepEqual(calls[1]?.args, [
    'worktree', 'create',
    '--name=serra-fix-flaky-test',
    '--repo', 'id:repo-42',
    '--base-branch', 'origin/main',
    '--branch', 'serra/fix-bug',
    '--agent', 'claude',
    '--surface', 'chat',
    '--prompt=Fix the flaky test.',
    '--model', 'claude-sonnet',
    '--effort', 'high',
    '--no-parent',
    '--json',
  ]);
  assert.deepEqual(calls[2]?.args, ['chat', 'rename', '--session', 'sess-123', '--name=Serra: Fix flaky test', '--json']);

  // Fallback to terminal without sessionId produces a clear error including receipt detail
  const noSession = makeRunner(({ args }) => {
    if (args[0] === 'repo') return okJson({ repos: [{ id: 'repo-42', path: '/Users/you/acme/project', kind: 'git' }] });
    return okJson({
      worktree: { id: 'repo-42::/Users/you/orca/workspaces/x' },
      launch: { outcome: { kind: 'terminal', handle: 'term_1' }, receipt: { detail: 'Agent does not support chat surface' } },
    });
  });
  await assert.rejects(
    startOrcaWorktree(
      { project: '/Users/you/acme/project', baseRef: 'origin/main', branch: 'serra/x', agent: 'claude', brief: 'hi' },
      '/Users/you/bin/orca',
      { exec: noSession.exec },
    ),
    /Agent does not support chat surface/,
  );
});

test('a timed-out worktree launch adopts the session Orca did start, or fails with a clear sentence', async () => {
  const project = '/Users/you/acme/project';
  const repos = { repos: [{ id: 'repo-42', path: project, kind: 'git' }] };
  const timeout = () => Promise.reject(new CommandError('orca worktree create timed out', 'orca worktree create', '', 'timeout'));

  const recovered = makeRunner(({ args }) => {
    if (args[0] === 'repo') return okJson(repos);
    if (args[0] === 'worktree' && args[1] === 'create') return timeout();
    if (args[0] === 'agent' && args[1] === 'list') {
      return okJson({
        agents: [{
          orcaSessionId: 'orca_session_id:sess-recovered',
          kind: 'chat',
          agent: 'claude',
          state: 'working',
          worktreeId: 'repo-42::/Users/you/orca/workspaces/serra-fix-flaky-test',
          workspace: 'serra-fix-flaky-test',
          repo: 'project',
          title: 'Serra: Fix flaky test',
          updatedAt: new Date().toISOString(),
        }],
      });
    }
    if (args[0] === 'chat' && args[1] === 'rename') return okJson({});
    throw new Error(`unexpected: ${args.join(' ')}`);
  });
  const started = await startOrcaWorktree(
    { project, baseRef: 'origin/main', branch: 'serra/fix', agent: 'claude', brief: 'Fix it.', title: 'Serra: Fix flaky test' },
    '/Users/you/bin/orca',
    { exec: recovered.exec },
  );
  assert.deepEqual(started, { sessionId: 'sess-recovered', worktreeId: 'repo-42::/Users/you/orca/workspaces/serra-fix-flaky-test' });
  assert.ok(recovered.calls.some((call) => call.args[0] === 'chat' && call.args.includes('--name=Serra: Fix flaky test')));

  const orphaned = makeRunner(({ args }) => {
    if (args[0] === 'repo') return okJson(repos);
    if (args[0] === 'worktree' && args[1] === 'create') return timeout();
    if (args[0] === 'agent' && args[1] === 'list') return okJson({ agents: [] });
    throw new Error(`unexpected: ${args.join(' ')}`);
  });
  await assert.rejects(
    startOrcaWorktree(
      { project, baseRef: 'origin/main', branch: 'serra/fix', agent: 'claude', brief: 'Fix it.', title: 'Serra: Fix flaky test' },
      '/Users/you/bin/orca',
      { exec: orphaned.exec },
    ),
    (error: unknown) => error instanceof OrcaError && error.code === 'start_timeout' && /didn't confirm the worktree launch/.test(error.message),
  );

  // Entries without updatedAt, or ambiguous multi-match sessions (e.g. concurrent timeouts), are never adopted.
  const noTimestamp = makeRunner(({ args }) => {
    if (args[0] === 'repo') return okJson(repos);
    if (args[0] === 'worktree' && args[1] === 'create') return timeout();
    if (args[0] === 'agent' && args[1] === 'list') {
      return okJson({
        agents: [{
          orcaSessionId: 'orca_session_id:sess-notime',
          kind: 'chat',
          agent: 'claude',
          state: 'working',
          worktreeId: 'repo-42::/Users/you/orca/workspaces/serra-fix-flaky-test',
          workspace: 'serra-fix-flaky-test',
          repo: 'repo-42',
          title: 'Serra: Fix flaky test',
          updatedAt: null,
        }],
      });
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  });
  await assert.rejects(
    startOrcaWorktree(
      { project, baseRef: 'origin/main', branch: 'serra/fix', agent: 'claude', brief: 'Fix it.', title: 'Serra: Fix flaky test' },
      '/Users/you/bin/orca',
      { exec: noTimestamp.exec },
    ),
    (error: unknown) => error instanceof OrcaError && error.code === 'start_timeout',
  );

  const ambiguous = makeRunner(({ args }) => {
    if (args[0] === 'repo') return okJson(repos);
    if (args[0] === 'worktree' && args[1] === 'create') return timeout();
    if (args[0] === 'agent' && args[1] === 'list') {
      const nowIso = new Date().toISOString();
      return okJson({
        agents: [
          {
            orcaSessionId: 'orca_session_id:sess-a',
            kind: 'chat',
            agent: 'claude',
            state: 'working',
            worktreeId: 'repo-42::/Users/you/orca/workspaces/serra-fix-flaky-test',
            workspace: 'serra-fix-flaky-test',
            repo: 'repo-42',
            title: 'Serra: Fix flaky test',
            updatedAt: nowIso,
          },
          {
            orcaSessionId: 'orca_session_id:sess-b',
            kind: 'chat',
            agent: 'claude',
            state: 'working',
            worktreeId: 'repo-42::/Users/you/orca/workspaces/serra-fix-flaky-test',
            workspace: 'serra-fix-flaky-test',
            repo: 'repo-42',
            title: 'Serra: Fix flaky test',
            updatedAt: nowIso,
          },
        ],
      });
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  });
  await assert.rejects(
    startOrcaWorktree(
      { project, baseRef: 'origin/main', branch: 'serra/fix', agent: 'claude', brief: 'Fix it.', title: 'Serra: Fix flaky test' },
      '/Users/you/bin/orca',
      { exec: ambiguous.exec },
    ),
    (error: unknown) => error instanceof OrcaError && error.code === 'start_timeout' && /multiple recent sessions match/.test(error.message),
  );

  // Folder launch timeout does not adopt an older session in the same folder.
  const staleFolder = makeRunner(({ args }) => {
    if (args[0] === 'repo' && args[1] === 'list') return okJson({ repos: [{ id: 'folder-9', path: '/Users/you/notes', kind: 'folder' }] });
    if (args[0] === 'agent' && args[1] === 'launch') return timeout();
    if (args[0] === 'agent' && args[1] === 'list') {
      return okJson({
        agents: [{
          orcaSessionId: 'orca_session_id:sess-old-folder',
          kind: 'chat',
          agent: 'claude',
          state: 'done',
          worktreeId: null,
          workspace: '/Users/you/notes',
          repo: 'folder-9',
          title: 'Older notes chat',
          updatedAt: new Date(Date.now() - 30_000).toISOString(),
        }],
      });
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  });
  await assert.rejects(
    startOrcaFolder(
      { path: '/Users/you/notes', agent: 'claude', brief: 'Summarize', title: 'New notes chat' },
      '/Users/you/bin/orca',
      { exec: staleFolder.exec },
    ),
    (error: unknown) => error instanceof OrcaError && error.code === 'start_timeout',
  );

  // extractOrcaMailId reads Orca's message ID from reply hints/footers only inside mail envelopes.
  assert.equal(
    extractOrcaMailId('──── From: SERRA (serra) ────\nSubject: Follow-up\n\ncontinue\n[Reply: orca orchestration reply --id msg-abc-123]\n────────────────────'),
    'msg-abc-123',
  );
  assert.equal(
    extractOrcaMailId('──── From: SERRA (serra) ────\n\ncontinue\n── Reply with: orca orchestration reply --id msg-xyz-789 ──'),
    'msg-xyz-789',
  );
  assert.equal(extractOrcaMailId('Please run orca orchestration reply --id fake-123'), null);
});

test('startOrcaFolder registers folder repo, launches chat agent, and renames best-effort', async () => {
  const { exec, calls } = makeRunner(({ args }) => {
    if (args[0] === 'repo' && args[1] === 'list') return okJson({ repos: [] });
    if (args[0] === 'repo' && args[1] === 'add') return okJson({ id: 'folder-9' });
    if (args[0] === 'agent' && args[1] === 'launch') {
      return okJson({ outcome: { kind: 'chat', sessionId: 'folder-sess-1' } });
    }
    if (args[0] === 'chat' && args[1] === 'rename') return okJson({});
    throw new Error(`unexpected: ${args.join(' ')}`);
  });

  const sessionId = await startOrcaFolder(
    { path: '/Users/you/notes', agent: 'codex', brief: 'Summarize notes', title: 'Notes summary', model: 'gpt-5', effort: 'medium' },
    '/Users/you/bin/orca',
    { exec },
  );
  assert.equal(sessionId, 'folder-sess-1');
  assert.deepEqual(calls[1]?.args, ['repo', 'add', '--path', '/Users/you/notes', '--kind', 'folder', '--json']);
  assert.deepEqual(calls[2]?.args, [
    'agent', 'launch',
    '--agent', 'codex',
    '--worktree', 'path:/Users/you/notes',
    '--surface', 'chat',
    '--prompt=Summarize notes',
    '--model', 'gpt-5',
    '--effort', 'medium',
    '--json',
  ]);
  assert.deepEqual(calls[3]?.args, ['chat', 'rename', '--session', 'folder-sess-1', '--name=Notes summary', '--json']);
});

test('showOrcaAgent, readOrcaAgent, listOrcaAgents, sendOrcaMessage, and settleOrcaWorktree obey CLI contract', async () => {
  const { exec, calls } = makeRunner(({ args }) => {
    if (args[0] === 'agent' && args[1] === 'show') {
      return okJson({
        orcaSessionId: 'orca_session_id:sess-1',
        kind: 'chat',
        places: [
          { agent: 'claude', state: 'done', worktreeId: 'repo-1::/Users/you/orca/workspaces/a', workspace: '/Users/you/orca/workspaces/a', repo: 'repo-1', title: 'Task A', lastAssistantMessage: 'All set', updatedAt: 1733335200000 },
          { agent: 'claude', state: 'waiting', worktreeId: 'repo-1::/Users/you/orca/workspaces/a', workspace: '/Users/you/orca/workspaces/a', repo: 'repo-1', title: 'Task A', lastAssistantMessage: null, updatedAt: '2026-12-04T18:00:00.000Z' },
        ],
      });
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return okJson({
        orcaSessionId: 'orca_session_id:sess-1',
        kind: 'chat',
        agent: 'claude',
        limited: false,
        state: 'done',
        entries: [
          { kind: 'message', role: 'user', text: 'Hello' },
          { kind: 'tool_note', text: 'ignored future kind' },
          { kind: 'message', role: 'assistant', text: 'World' },
          { kind: 'error', text: 'Token expired' },
        ],
      });
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return okJson({
        agents: [
          { orcaSessionId: 'orca_session_id:sess-1', kind: 'chat', agent: 'claude', state: 'done', worktreeId: 'repo-1::/Users/you/orca/workspaces/a', workspace: '/Users/you/orca/workspaces/a', repo: 'repo-1', title: 'Task A', updatedAt: '2026-12-04T18:00:00.000Z' },
          { kind: 'terminal', agent: 'claude', state: 'working' }, // no orcaSessionId -> skipped
        ],
      });
    }
    if (args[0] === 'agent' && args[1] === 'send') return okJson({ requestId: 'req-send-1', accepted: true });
    if (args[0] === 'orchestration' && args[1] === 'send') return okJson({ delivered: true });
    if (args[0] === 'worktree' && args[1] === 'set') return okJson({ updated: true });
    throw new Error(`unexpected: ${args.join(' ')}`);
  });

  const shown = await showOrcaAgent('sess-1', '/Users/you/bin/orca', { exec });
  assert.equal(shown.place?.state, 'waiting');
  assert.equal(shown.place?.worktreeId, 'repo-1::/Users/you/orca/workspaces/a');

  const read = await readOrcaAgent('sess-1', 250, '/Users/you/bin/orca', { exec });
  assert.deepEqual(calls[1]?.args, ['agent', 'read', 'sess-1', '--limit', '100', '--json']);
  assert.deepEqual(read.entries, [
    { kind: 'message', role: 'user', text: 'Hello' },
    { kind: 'message', role: 'assistant', text: 'World' },
    { kind: 'error', text: 'Token expired' },
  ]);

  const listed = await listOrcaAgents('/Users/you/bin/orca', { worktree: 'id:repo-1::/Users/you/orca/workspaces/a', exec });
  assert.deepEqual(calls[2]?.args, ['agent', 'list', '--worktree', 'id:repo-1::/Users/you/orca/workspaces/a', '--json']);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.orcaSessionId, 'orca_session_id:sess-1');

  await sendOrcaMessage('sess-1', '- Line 1\nLine 2', '/Users/you/bin/orca', { exec });
  assert.deepEqual(calls[3]?.args, [
    'agent', 'send',
    '--id', 'orca_session_id:sess-1',
    '--text=- Line 1\nLine 2',
    '--json',
  ]);

  // Already-prefixed sessionId is not double-prefixed
  await sendOrcaMessage('orca_session_id:sess-1', 'Ping', '/Users/you/bin/orca', { exec });
  assert.equal(calls[4]?.args[3], 'orca_session_id:sess-1');

  // Older Orca without `agent send` falls back to `orchestration send --body-file -` on stdin.
  const legacy = makeRunner(({ args }) => {
    if (args[0] === 'agent' && args[1] === 'send') {
      return errJson('invalid_argument', 'Unknown command: agent send');
    }
    if (args[0] === 'orchestration' && args[1] === 'send') return okJson({ delivered: true });
    throw new Error(`unexpected: ${args.join(' ')}`);
  });
  await sendOrcaMessage('sess-1', 'Legacy follow-up', '/Users/you/bin/orca', { exec: legacy.exec });
  assert.deepEqual(legacy.calls[1]?.args, [
    'orchestration', 'send',
    '--from', 'serra',
    '--to', 'orca_session_id:sess-1',
    '--subject', 'Follow-up',
    '--body-file', '-',
    '--json',
  ]);
  assert.equal(legacy.calls[1]?.input, 'Legacy follow-up');

  // Real errors from `agent send` (such as agent_unknown) propagate without falling back to orchestration mail.
  const missing = makeRunner(({ args }) => {
    if (args[0] === 'agent' && args[1] === 'send') {
      return errJson('agent_unknown', 'No agent orca_session_id:sess-404 on this Orca.');
    }
    throw new Error(`must not fall back: ${args.join(' ')}`);
  });
  await assert.rejects(
    sendOrcaMessage('sess-404', 'Hello', '/Users/you/bin/orca', { exec: missing.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'agent_unknown',
  );
  assert.equal(missing.calls.length, 1);

  await settleOrcaWorktree('repo-1::/Users/you/orca/workspaces/a', '/Users/you/bin/orca', { exec });
  assert.deepEqual(calls[5]?.args, [
    'worktree', 'set',
    '--worktree', 'id:repo-1::/Users/you/orca/workspaces/a',
    '--workspace-status', 'completed',
    '--json',
  ]);

  await settleOrcaWorktree('folder:f1', '/Users/you/bin/orca', { exec });
  assert.equal(calls[6]?.args[3], 'folder:f1');
});

test('stripOrcaMailEnvelope unwraps Orca mail envelopes and leaves normal user text untouched', () => {
  assert.equal(
    stripOrcaMailEnvelope(
      '──── From: SERRA (serra) (status) ────\nSubject: Follow-up\nReply with SPIKE_TWO.\n[Reply: orca orchestration reply --id msg_123 --from orca_session_id:abc --body "..."]\n────────────────────────────────────────────────────────────',
    ),
    'Reply with SPIKE_TWO.',
  );
  assert.equal(
    stripOrcaMailEnvelope('──── From: SERRA (serra) · Follow-up ────\n\nPlease re-run the checks.\n\n─────────────────────────────────────────'),
    'Please re-run the checks.',
  );
  assert.equal(
    stripOrcaMailEnvelope('──── From: SERRA (serra) — Follow-up ────\nLine 1\n\nLine 2\n──── Reply with: orca orchestration reply ────'),
    'Line 1\n\nLine 2',
  );
  assert.equal(
    stripOrcaMailEnvelope('──── From: SERRA (serra) ────\r\nWindows line endings\r\n────'),
    'Windows line endings',
  );
  assert.equal(
    stripOrcaMailEnvelope('──── From: SERRA (serra) ────\nNo footer body'),
    'No footer body',
  );
  // Normal user messages remain completely untouched
  const plain = 'From: U0123456789\nPlease check acme/project\n────\nKeep this divider';
  assert.equal(stripOrcaMailEnvelope(plain), plain);
  assert.equal(stripOrcaMailEnvelope('  leading spaces stay  '), '  leading spaces stay  ');
  // A user's own `Subject:` line after a blank is their text, not the mail's subject.
  assert.equal(
    stripOrcaMailEnvelope('──── From: SERRA (serra) ────\n\nSubject: Q4 Budget\nNumbers attached.'),
    'Subject: Q4 Budget\nNumbers attached.',
  );
  // A user's own box-drawing divider at the end is not Orca's footer.
  assert.equal(
    stripOrcaMailEnvelope('──── From: SERRA (serra) ────\nReport\n──── section ──'),
    'Report\n──── section ──',
  );
});

test('session ids and text arguments cannot smuggle CLI flags', async () => {
  const { exec, calls } = makeRunner(({ args }) => {
    if (args[0] === 'repo' && args[1] === 'add') return okJson({ id: 'folder-1' });
    if (args[0] === 'repo') return okJson({ repos: [] });
    if (args[0] === 'agent' && args[1] === 'launch') return okJson({ outcome: { kind: 'chat', sessionId: 'sess-1' } });
    if (args[0] === 'chat' && args[1] === 'rename') return okJson({});
    throw new Error(`unexpected: ${args.join(' ')}`);
  });

  // A brief that starts with `-` (Markdown frontmatter, a diff) stays one value.
  const brief = '---\ntitle: probe\n---\nDo the thing.';
  await startOrcaFolder({ path: '/Users/you/notes', agent: 'claude', brief }, '/Users/you/bin/orca', { exec });
  const launch = calls.find((call) => call.args[0] === 'agent' && call.args[1] === 'launch');
  assert.ok(launch?.args.includes(`--prompt=${brief}`), 'the brief is one --prompt= argument, never a bare value');
  assert.ok(!launch?.args.includes('--prompt'), 'no space-separated --prompt');

  // A session id that would parse as a flag is refused before any spawn.
  await assert.rejects(
    readOrcaAgent('--environment=evil', 5, '/Users/you/bin/orca', { exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'invalid_session_id',
  );
  await assert.rejects(
    sendOrcaMessage('sess one', 'hi', '/Users/you/bin/orca', { exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'invalid_session_id',
  );
});

test('Orca CLI errors map runtime_unavailable, malformed JSON, non-zero exit envelopes, and missing/timeout errors cleanly', async (t) => {
  // Resolved ok:false runtime_unavailable
  const unavail = makeRunner(() => errJson('runtime_unavailable', 'Socket not reachable'));
  await assert.rejects(
    orcaStatus('/Users/you/bin/orca', { exec: unavail.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'runtime_unavailable' && error.message === "Orca isn't running. Open Orca and try again.",
  );

  // Non-zero exit CommandError carrying JSON error envelope on stdout
  const exitEnvelope = makeRunner(() => Promise.reject(
    new CommandError('orca status exited 1', 'orca status', errJson('runtime_unavailable', 'No local Orca'), 'exit'),
  ));
  await assert.rejects(
    orcaStatus('/Users/you/bin/orca', { exec: exitEnvelope.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'runtime_unavailable' && error.message === "Orca isn't running. Open Orca and try again.",
  );

  // Non-zero exit with a warning on stderr and the JSON envelope on stdout: stdout still wins.
  const exitBoth = makeRunner(() => Promise.reject(
    new CommandError('orca status exited 1', 'orca status', 'warning: deprecated flag', 'exit', errJson('runtime_unavailable', 'No local Orca')),
  ));
  await assert.rejects(
    orcaStatus('/Users/you/bin/orca', { exec: exitBoth.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'runtime_unavailable' && error.message === "Orca isn't running. Open Orca and try again.",
  );

  // Non-zero exit with plain stderr connection error
  const plainStderr = makeRunner(() => Promise.reject(
    new CommandError('orca status exited 1', 'orca status', 'Error: connect ECONNREFUSED /Users/you/.orca/run.sock', 'exit'),
  ));
  await assert.rejects(
    orcaStatus('/Users/you/bin/orca', { exec: plainStderr.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'runtime_unavailable' && error.message === "Orca isn't running. Open Orca and try again.",
  );

  // Malformed JSON output
  const malformed = makeRunner(() => 'not json at all');
  await assert.rejects(
    orcaStatus('/Users/you/bin/orca', { exec: malformed.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'invalid_json',
  );

  // Missing binary & timeout
  const missing = makeRunner(() => Promise.reject(new CommandError('missing', 'orca status', 'ENOENT', 'missing')));
  await assert.rejects(
    orcaStatus('/Users/you/bin/orca', { exec: missing.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'missing_binary' && /Install Orca/.test(error.message),
  );

  const timedOut = makeRunner(() => Promise.reject(new CommandError('timed out', 'orca status', '', 'timeout')));
  await assert.rejects(
    orcaStatus('/Users/you/bin/orca', { exec: timedOut.exec }),
    (error: unknown) => error instanceof OrcaError && error.code === 'timeout' && /in time/.test(error.message),
  );

  // End-to-end with real subprocess runner (`src/t3.ts` `run`): stdin delivery + exit-1 JSON error envelope
  const root = mkdtempSync(join(tmpdir(), 'serra-orca-bin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fakeBin = join(root, 'orca');
  const capture = join(root, 'capture.json');
  writeFileSync(
    fakeBin,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, input }));
  if (args[0] === 'status') {
    console.log(JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', message: 'Orca daemon offline' } }));
    process.exit(1);
  }
  if (args[0] === 'agent' && args[1] === 'send' && args.includes('orca_session_id:sess-legacy')) {
    console.log(JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'Unknown command: agent send' } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, result: { delivered: true } }));
});
`,
    { mode: 0o700 },
  );

  await sendOrcaMessage('sess-chat', 'Multi-line\nfollow-up body', fakeBin);
  const direct = JSON.parse(readFileSync(capture, 'utf8')) as { args: string[]; input: string };
  assert.deepEqual(direct.args, ['agent', 'send', '--id', 'orca_session_id:sess-chat', '--text=Multi-line\nfollow-up body', '--json']);

  await sendOrcaMessage('sess-legacy', 'Legacy\nfollow-up body', fakeBin);
  const captured = JSON.parse(readFileSync(capture, 'utf8')) as { args: string[]; input: string };
  assert.equal(captured.input, 'Legacy\nfollow-up body');
  assert.ok(captured.args.includes('--body-file'));
  await assert.rejects(
    orcaStatus(fakeBin),
    (error: unknown) => error instanceof OrcaError && error.code === 'runtime_unavailable' && error.message === "Orca isn't running. Open Orca and try again.",
  );
});
