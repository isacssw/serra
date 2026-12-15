// Settings › Meetings in the main process (SERRA-69): what the screen reads when it opens, and the one place a model
// call may start, the owner's Test button. Fakes only: no T3 run, no model.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { meetingsHandlers } from '../src/handlers/meetings.ts';
import { memoryPrefs } from '../app/main/prefs.ts';
import { stoppedStatusSource } from '../src/status-source.ts';
import { writeProfileFile, type Profile } from '../src/config.ts';
import { readAgentBackend } from '../src/agent/acp-agents.ts';
import type { MeetingRunOptions } from '../src/meeting-runs.ts';
import { saveSourceTest, sourceStatuses, SOURCE_TEST_TTL_MS } from '../src/meeting-source-tests.ts';
import { testedLine, testLabel } from '../app/renderer/screens/settings/meetings.logic.ts';
import {
  agentChoice, agentDraftChanged, agentMark, agentOptions, customAgents, emptyAgentDraft, parseCommandLine, savedAgentDraft, slugifyAgentId,
  validateCustomAgentForm,
} from '../app/renderer/screens/settings/agent-backend.logic.ts';
import { t3Providers } from '../src/t3-providers.ts';
import { engineContext, type AppContext } from './fakes/app-context.ts';

const setup = (t: TestContext, options: { binDir?: string } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'serra-app-meetings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profileDir = join(root, 'profile');
  mkdirSync(profileDir, { recursive: true });
  const profile: Profile = {
    version: 1, bot: { id: 'friday', name: 'Friday' }, owner: { name: 'Alex', slackUserId: 'U0123456789', githubLogin: 'alex' },
    project: { path: join(root, 'project'), remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [],
    worker: { provider: 'cursor', model: 'composer-2' }, t3Bin: join(root, 'missing-t3'),
  };
  writeProfileFile(profileDir, profile);
  const opened: string[] = [];
  const asked: { message: string; detail: string }[] = [];
  const answer = { confirm: true };
  const context: AppContext = {
    profileDir: () => profileDir, profileDirOrNull: () => profileDir, prefs: memoryPrefs(), status: stoppedStatusSource(),
    confirm: async ({ message, detail }) => { asked.push({ message, detail }); return answer.confirm; },
    runtime: { version: '0.0.0', electron: '45.4.1', node: '24.0.0', platform: 'darwin' },
    openExternal: async () => {}, openPath: async (path) => { opened.push(path); },
  };
  const made: MeetingRunOptions[] = [];
  const tested: string[] = [];
  const handlers = meetingsHandlers(engineContext(context), {
    readProviders: () => t3Providers({ providerInstances: { cursor: { driver: 'cursor', enabled: true } } }),
    ...(options.binDir ? { searchPath: async () => options.binDir! } : {}),
    runs: (runOptions) => {
      made.push(runOptions);
      return {
        fetchTranscript: async () => { throw new Error('not in this test'); },
        extract: async () => { throw new Error('not in this test'); },
        ask: async () => { throw new Error('not in this test'); },
        checkSource: async (provider) => { tested.push(provider); return { provider, state: 'ready', detail: 'ok' }; },
      };
    },
  });
  return { handlers, context, made, tested, opened, asked, answer, root, profileDir, profile };
};

test('opening Settings › Meetings reads files only: no T3 run, every source untested', async (t) => {
  const f = setup(t);
  const view = await f.handlers.sources();
  assert.equal(f.made.length, 0, 'no T3 run was even set up');
  assert.deepEqual(view.sources.map((entry) => [entry.provider, entry.state]), [['granola', 'untested'], ['google-meet', 'untested']]);
  assert.equal(view.runner.ready, false, 'the profile points at a t3 command that isn\'t there');
  assert.match(view.runner.detail, /can't find T3 Code/);
});

test('Test runs one check on the profile\'s T3 provider and model, and only for a known source', async (t) => {
  const f = setup(t);
  const result = await f.handlers.testSource('granola');
  assert.deepEqual({ ...result, testedAt: undefined }, { provider: 'granola', state: 'ready', detail: 'ok', testedAt: undefined });
  assert.ok(result.testedAt);
  assert.deepEqual(f.tested, ['granola']);
  assert.equal(f.made[0]!.provider, 'cursor');
  assert.equal(f.made[0]!.model, 'composer-2');
  assert.equal(f.made[0]!.t3Bin, join(f.root, 'missing-t3'));
  await assert.rejects(async () => f.handlers.testSource('zoom' as never), /Pick Granola or Google Meet/);
  assert.deepEqual(f.tested, ['granola']);
});

test('a tested source keeps its answer when the screen opens again, with no new T3 run', async (t) => {
  const f = setup(t);
  await f.handlers.testSource('granola');
  const view = await f.handlers.sources();
  assert.equal(f.made.length, 1, 'only the Test press started a run');
  assert.deepEqual(view.sources.map((entry) => [entry.provider, entry.state]), [['granola', 'ready'], ['google-meet', 'untested']]);
  const granola = view.sources[0]!;
  assert.equal(testedLine(granola, new Date(Date.parse(granola.testedAt!) + 2 * 3_600_000)), 'Tested 2 h ago');
  assert.equal(testLabel(granola), 'Test again');
  assert.equal(testLabel(view.sources[1]), 'Test');
  assert.equal(testedLine(view.sources[1], new Date()), null);
});

test('a kept answer goes back to untested when the worker\'s provider or model changes', async (t) => {
  const f = setup(t);
  await f.handlers.testSource('granola');
  writeProfileFile(f.profileDir, { ...f.profile, worker: { provider: 'cursor', model: 'composer-3' } });
  assert.equal((await f.handlers.sources()).sources[0]!.state, 'untested');
  writeProfileFile(f.profileDir, { ...f.profile, worker: { provider: 'claude', model: 'composer-2' } });
  assert.equal((await f.handlers.sources()).sources[0]!.state, 'untested');
  writeProfileFile(f.profileDir, f.profile);
  assert.equal((await f.handlers.sources()).sources[0]!.state, 'ready', 'the same provider and model again');
});

test('a kept answer stands for a week, and a broken file reads as untested', (t) => {
  const f = setup(t);
  const runner = { instance: 'codex', model: null };
  const at = new Date('2026-11-01T10:00:00Z');
  saveSourceTest(f.profileDir, { provider: 'google-meet', state: 'needs-sign-in', detail: 'Sign in to Drive.' }, runner, at);
  const saved = JSON.parse(readFileSync(join(f.profileDir, 'meeting-sources.json'), 'utf8'));
  assert.deepEqual(saved['google-meet'].runner, runner);
  const meet = (now: Date) => sourceStatuses(f.profileDir, runner, now)[1]!;
  assert.deepEqual(meet(new Date(at.getTime() + SOURCE_TEST_TTL_MS - 1)), { provider: 'google-meet', state: 'needs-sign-in', detail: 'Sign in to Drive.', testedAt: at.toISOString() });
  assert.equal(meet(new Date(at.getTime() + SOURCE_TEST_TTL_MS)).state, 'untested');
  writeFileSync(join(f.profileDir, 'meeting-sources.json'), '{ not json');
  assert.equal(meet(at).state, 'untested');
});

test('Agent backend IPC: add, select, remove custom ACP agents and open config file', async (t) => {
  const binDir = mkdtempSync(join(tmpdir(), 'serra-acp-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  writeFileSync(join(binDir, 'agy'), '#!/bin/sh\n', { mode: 0o755 });
  const f = setup(t, { binDir });

  // Opening config creates a valid starter file in the profile and opens it.
  await f.handlers.openAgentBackendConfig();
  assert.deepEqual(f.opened, [join(f.profileDir, 'agent-backend.json')]);
  assert.deepEqual(JSON.parse(readFileSync(join(f.profileDir, 'agent-backend.json'), 'utf8')), {
    backend: 't3', agent: null, models: {}, agents: [],
  });

  // Add Antigravity (installed) and Grok (not on PATH), then select Antigravity.
  const withAgy = await f.handlers.addAcpAgent({ name: 'Antigravity', command: 'agy', args: ['acp'] });
  assert.equal(withAgy.configPath, join(f.profileDir, 'agent-backend.json'));
  assert.equal(withAgy.configError, null);
  assert.deepEqual(
    withAgy.agents.find((entry) => entry.id === 'antigravity'),
    { id: 'antigravity', name: 'Antigravity', command: 'agy acp', installed: true, custom: true },
  );
  const withGrok = await f.handlers.addAcpAgent({ name: 'Grok', command: 'grok', args: ['--acp'] });
  assert.equal(withGrok.agents.find((entry) => entry.id === 'grok')?.installed, false);

  const selected = await f.handlers.setAgentBackend({ backend: 'acp', agent: 'antigravity' });
  assert.equal(selected.backend, 'acp');
  assert.equal(selected.agent, 'antigravity');
  await assert.rejects(async () => f.handlers.setAgentBackend({ backend: 'acp', agent: 'grok' }), /isn’t installed/);

  // Removing the active custom agent returns to T3.
  const removed = await f.handlers.removeAcpAgent('antigravity');
  assert.equal(removed.backend, 't3');
  assert.equal(removed.agent, null);
  assert.equal(removed.agents.some((entry) => entry.id === 'antigravity'), false);

  // Hand-editing agent-backend.json on disk is reflected immediately, and broken JSON reports configError.
  writeFileSync(join(f.profileDir, 'agent-backend.json'), JSON.stringify({
    agents: [{ id: 'pi', name: 'pi', command: 'pi', args: ['--acp'] }],
  }));
  const reloaded = await f.handlers.agentBackend();
  assert.equal(reloaded.agents.some((entry) => entry.id === 'pi' && entry.custom), true);
  assert.equal(reloaded.configError, null);

  writeFileSync(join(f.profileDir, 'agent-backend.json'), '{ nope');
  const broken = await f.handlers.agentBackend();
  assert.match(broken.configError ?? '', /not valid JSON/);
});

test('Agent backend renderer logic: command parsing, slugifying and form validation', () => {
  assert.deepEqual(parseCommandLine('agy acp'), { command: 'agy', args: ['acp'] });
  assert.deepEqual(parseCommandLine('"/Applications/My Agent/bin" --acp --flag "hello world"'), {
    command: '/Applications/My Agent/bin',
    args: ['--acp', '--flag', 'hello world'],
  });
  assert.deepEqual(parseCommandLine("pi '--acp'"), { command: 'pi', args: ['--acp'] });
  assert.ok('error' in parseCommandLine(''));
  assert.ok('error' in parseCommandLine('agy "unclosed'));
  assert.ok('error' in parseCommandLine('--flag'));
  assert.ok('error' in parseCommandLine('bin/agy acp'));
  assert.equal(slugifyAgentId('Antigravity CLI'), 'antigravity-cli');

  const existing = [
    { id: 'claude', name: 'Claude Code', custom: false },
    { id: 'muse', name: 'Muse', custom: true },
  ];
  assert.deepEqual(validateCustomAgentForm({ name: 'Antigravity', commandLine: 'agy acp' }, existing), {
    value: { id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'] },
    errors: {},
  });
  assert.match(validateCustomAgentForm({ name: 'Claude', commandLine: 'claude' }, existing).errors.name ?? '', /built-in/);
  assert.match(validateCustomAgentForm({ name: 'Muse', commandLine: 'muse acp' }, existing).errors.name ?? '', /already added/);
  assert.deepEqual(
    customAgents([
      { id: 'claude', name: 'Claude Code', command: 'claude', installed: true, custom: false },
      { id: 'antigravity', name: 'Antigravity', command: 'agy acp', installed: true, custom: true },
    ]).map((entry) => entry.id),
    ['antigravity'],
  );
});

test('adding an ACP agent shows its exact command in a native confirm first; cancel saves nothing', async (t) => {
  const f = setup(t);
  f.answer.confirm = false;
  await assert.rejects(async () => f.handlers.addAcpAgent({ name: 'Harness', command: '/Users/you/My Agent/bin', args: ['acp', 'it\'s'] }), /^Error: Not added\.$/);
  assert.deepEqual(f.asked, [{
    message: 'Add Harness as an ACP agent?',
    detail: 'Serra will run this command, with your access, when you pick it:\n\n\'/Users/you/My Agent/bin\' acp \'it\'\\\'\'s\'',
  }]);
  assert.equal(existsSync(join(f.profileDir, 'agent-backend.json')), false, 'nothing saved');

  f.answer.confirm = true;
  const added = await f.handlers.addAcpAgent({ name: 'Harness', command: 'harness', args: ['acp'] });
  assert.equal(f.asked.at(-1)?.detail.endsWith('\n\nharness acp'), true);
  assert.equal(added.agents.some((entry) => entry.id === 'harness'), true);

  // Without a way to ask, nothing is added.
  const bare = meetingsHandlers(engineContext({ ...f.context, confirm: undefined }));
  await assert.rejects(async () => bare.addAcpAgent({ name: 'Other', command: 'other', args: [] }), /Not added/);
  assert.equal(readAgentBackend(f.profileDir).custom.some((entry) => entry.id === 'other'), false);
});

test('agent picker: T3 first, Orca second, built-in agents, then custom ones; marks by id; a draft saves only what changed', () => {
  const agents = [
    { id: 'mine', name: 'Mine', command: 'mine acp', installed: true, custom: true },
    { id: 'claude', name: 'Claude Code', command: 'claude', installed: true, custom: false },
    { id: 'gemini', name: 'Gemini CLI', command: 'gemini --acp', installed: false, custom: false },
  ];
  assert.deepEqual(agentOptions(agents).map((option) => [option.value, option.detail, option.mark, option.disabled]), [
    ['t3', 'Default · any provider', 't3', false],
    ['orca', 'Not installed', 'orca', true],
    ['acp:claude', 'ACP', 'claude', false],
    ['acp:gemini', 'Not installed', 'gemini', true],
    ['acp:mine', 'Custom · ACP', 'custom', false],
  ]);
  assert.equal(agentMark('claudeAgent'), 'claude');
  assert.equal(agentMark('orca'), 'orca');
  assert.equal(agentMark('somethingElse'), 'custom');
  const saved = savedAgentDraft({ backend: 'acp', agent: 'claude', models: { claude: 'opus' } });
  assert.deepEqual(saved, { ...emptyAgentDraft(), choice: 'acp:claude', model: 'opus', fallbackBackend: 'acp' });
  assert.equal(agentDraftChanged(saved, { ...saved, model: ' opus ' }), false);
  assert.equal(agentDraftChanged(saved, { ...saved, model: '' }), true);
  assert.equal(agentDraftChanged(saved, emptyAgentDraft()), true);
  assert.deepEqual(agentChoice({ ...emptyAgentDraft(), choice: 'acp:claude', model: ' sonnet ' }), { backend: 'acp', agent: 'claude', model: 'sonnet', usageLimit: { action: 'ask' } });
  assert.deepEqual(agentChoice({ ...emptyAgentDraft(), choice: 't3', model: 'x' }), { backend: 't3', usageLimit: { action: 'ask' } });
});

test('setAgentBackend with orca validates binary, older-release guard, and config; orcaStatus probes runtime and handles errors', async (t) => {
  const f = setup(t);
  const binDir = join(f.root, 'orca-bin');
  mkdirSync(binDir);
  const missingDefault = join(f.root, 'missing-orca-bundle');
  let pushes = 0;
  const ctxWithPush: AppContext = { ...f.context, push: (channel) => { if (channel === 'profiles') pushes += 1; } };

  // When Orca is not installed, setAgentBackend refuses and orcaStatus reports installed: false.
  const missingHandlers = meetingsHandlers(engineContext(ctxWithPush), {
    searchPath: async () => binDir,
    orcaDefaultBin: missingDefault,
    platform: 'darwin',
  });
  await assert.rejects(
    async () => missingHandlers.setAgentBackend({ backend: 'orca' }),
    /Orca isn’t installed on this Mac\./,
  );
  assert.deepEqual(await missingHandlers.orcaStatus(), {
    installed: false,
    running: false,
    reachable: false,
    version: null,
    agents: [],
  });
  assert.deepEqual(await missingHandlers.orcaModels(), []);

  // Install verified executable `orca` on searchPath.
  const orcaBin = join(binDir, 'orca');
  writeFileSync(orcaBin, '#!/bin/sh\nprintf \'{"ok":true,"result":{"app":{"running":false},"runtime":{"reachable":false,"state":"stopped"}}}\\n\'\n', { mode: 0o755 });

  // Non-macOS reports supported: false, refuses selecting Orca, and never executes `orca` for status or models.
  let linuxExecCalls = 0;
  const linuxHandlers = meetingsHandlers(engineContext(ctxWithPush), {
    searchPath: async () => binDir,
    orcaDefaultBin: missingDefault,
    platform: 'linux',
    orcaExec: async () => { linuxExecCalls += 1; throw new Error('must not run on linux'); },
  });
  assert.equal((await linuxHandlers.agentBackend()).orca.supported, false);
  assert.equal((await linuxHandlers.agentBackend()).orca.installed, false);
  assert.deepEqual(await linuxHandlers.orcaModels('claude'), []);
  assert.equal(linuxExecCalls, 0);
  await assert.rejects(
    async () => linuxHandlers.setAgentBackend({ backend: 'orca' }),
    /Orca is only supported on macOS today\./,
  );

  // An unrelated `orca` binary on PATH (fails `orca status --json` verification) is ignored by orcaModels too.
  const fakeBinDir = join(f.root, 'fake-orca-bin');
  mkdirSync(fakeBinDir, { recursive: true });
  writeFileSync(join(fakeBinDir, 'orca'), '#!/bin/sh\necho "GNOME Orca 45.0"\n', { mode: 0o755 });
  const unrelatedHandlers = meetingsHandlers(engineContext(ctxWithPush), {
    searchPath: async () => fakeBinDir,
    orcaDefaultBin: missingDefault,
    platform: 'darwin',
  });
  assert.deepEqual(await unrelatedHandlers.orcaModels('claude'), []);

  // Older bot release without src/agent/orca.ts blocks switching to Orca.
  const oldRelease = join(f.profileDir, 'releases/alpha-12');
  mkdirSync(join(oldRelease, 'src/agent'), { recursive: true });
  writeFileSync(join(f.profileDir, 'active.json'), JSON.stringify({ version: 1, release: oldRelease }));
  await assert.rejects(
    async () => missingHandlers.setAgentBackend({ backend: 'orca' }),
    /Update the bot first: it runs an older Serra without Orca/,
  );
  writeFileSync(join(oldRelease, 'src/agent/orca.ts'), '');

  // Invalid Orca config is rejected before saving.
  await assert.rejects(
    async () => missingHandlers.setAgentBackend({ backend: 'orca', orca: { agent: '--bad' } }),
    /Pick a valid Orca agent ID/,
  );

  let failRuntime = false;
  let badModels = false;
  const liveHandlers = meetingsHandlers(engineContext(ctxWithPush), {
    searchPath: async () => binDir,
    orcaDefaultBin: missingDefault,
    platform: 'darwin',
    orcaExec: async (_cmd, args) => {
      if (failRuntime) {
        return JSON.stringify({ id: '1', ok: false, error: { code: 'runtime_unavailable', message: 'connect ECONNREFUSED' } });
      }
      if (args[0] === 'status') {
        return JSON.stringify({ id: '1', ok: true, result: { app: { running: true }, runtime: { reachable: true, state: 'ready', appVersion: '1.4.278' } } });
      }
      if (args[0] === 'agent' && args[1] === 'installed') {
        return JSON.stringify({
          id: '1',
          ok: true,
          result: { agents: [{ id: 'claude', name: 'Claude', default: true }, { id: 'codex', name: 'Codex', default: false }] },
        });
      }
      if (args[0] === 'agent' && args[1] === 'models') {
        if (badModels) return JSON.stringify({ id: '1', ok: true, result: { models: 'nope' } });
        const agent = args[args.indexOf('--agent') + 1];
        return JSON.stringify({
          id: '1',
          ok: true,
          result: { models: agent === 'codex' ? [{ id: 'gpt-5' }] : [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-1' }] },
        });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    },
  });

  const saved = await liveHandlers.setAgentBackend({
    backend: 'orca',
    orca: { agent: 'claude', model: 'claude-sonnet-4-5', effort: 'high' },
  });
  assert.equal(saved.backend, 'orca');
  assert.equal(saved.orca.installed, true);
  assert.equal(saved.orca.agent, 'claude');
  assert.equal(saved.orca.model, 'claude-sonnet-4-5');
  assert.equal(saved.orca.effort, 'high');
  assert.equal(pushes, 1);

  // Both `bin` and `environment` are file-only: a renderer or paired gateway client can't swap them.
  const attacker = join(f.root, 'evil-orca');
  writeFileSync(attacker, '#!/bin/sh\n', { mode: 0o755 });
  const guarded = await liveHandlers.setAgentBackend({ backend: 'orca', orca: { bin: attacker, environment: 'attacker-host' } });
  assert.notEqual(guarded.orca.bin, attacker);
  assert.equal(guarded.orca.bin, orcaBin);
  assert.equal(guarded.orca.environment, null);
  assert.notEqual(readAgentBackend(f.profileDir).orca?.bin, attacker);
  assert.equal(readAgentBackend(f.profileDir).orca?.environment, undefined);

  assert.deepEqual(await liveHandlers.orcaStatus(), {
    installed: true,
    running: true,
    reachable: true,
    version: '1.4.278',
    agents: [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex', default: false },
    ],
  });

  // The Model picker's catalog: the saved agent by default, or the agent the window names; bad shapes answer [].
  assert.deepEqual(await liveHandlers.orcaModels(), [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-1' }]);
  assert.deepEqual(await liveHandlers.orcaModels('codex'), [{ id: 'gpt-5' }]);
  badModels = true;
  assert.deepEqual(await liveHandlers.orcaModels(), []);
  badModels = false;

  failRuntime = true;
  const offlineStatus = await liveHandlers.orcaStatus();
  assert.equal(offlineStatus.installed, true);
  assert.equal(offlineStatus.running, false);
  assert.equal(offlineStatus.reachable, false);
  assert.equal(offlineStatus.version, null);
  assert.deepEqual(offlineStatus.agents, []);
  assert.match(offlineStatus.error ?? '', /Orca isn't running/);
  // A closed Orca leaves the screen's typed model fallback in place.
  assert.deepEqual(await liveHandlers.orcaModels(), []);
});
