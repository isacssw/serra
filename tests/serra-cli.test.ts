// The `serra` command (docs/cli.md): what an agent sees from each command, its exit codes, the tokens it never
// shows, and the actions it refuses. It runs the real engine over temp profiles; Telegram, Slack, the Keychain, T3 and
// the service are fakes.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LogLevel } from '@slack/bolt';
import { ACTIVE_PROFILE_FILE, readActiveProfile } from '../src/active-profile.ts';
import { COMMANDS, EXIT } from '../src/cli/commands.ts';
import { cliEngine } from '../src/cli/engine.ts';
import { runSerra, type SerraIo } from '../src/cli/serra.ts';
import { startDaemon } from '../src/daemon.ts';
import { createEngine } from '../src/handlers/index.ts';
import { botHandlers } from '../src/handlers/bot.ts';
import { channelsHandlers } from '../src/handlers/channels.ts';
import { jobsHandlers } from '../src/handlers/jobs.ts';
import type { CapyDeps } from '../src/agent/capy-connect.ts';
import { CAPY_TEST_KEY, createFakeCapy } from './fakes/capy.ts';
import { meetingsHandlers } from '../src/handlers/meetings.ts';
import { secretsHandlers } from '../src/handlers/secrets.ts';
import type { CoreContext } from '../src/handlers/context.ts';
import { createKnowledge } from '../src/knowledge.ts';
import { createProfile } from '../src/setup.ts';
import { startStatusServer, requestRun, type RunRequest } from '../src/status-socket.ts';
import { fakeClock } from './fakes/clock.ts';
import { fakeKeychain } from './fakes/keychain.ts';
import { testProfile } from './fakes/profile.ts';
import { createSecondChat } from './fakes/second-chat.ts';

const TELEGRAM_TOKEN = '7000000001:AAfixturevalue-telegram-0123456789ab';
const BOT_TOKEN = 'xoxb-1111-2222-fixturevalue';
const APP_TOKEN = 'xapp-1-A111-2222-fixturevalue';
const UP = { state: 'up' as const, pid: 4242, startedAt: '2026-12-02T21:00:00.000Z', slackConnected: true, chats: [{ kind: 'slack', connected: true }, { kind: 'telegram', connected: true }], counts: { needsYou: 0, running: 0 } };

interface World {
  root: string;
  dirs: Record<string, string>;
  keychain: ReturnType<typeof fakeKeychain>;
  restarts: string[];
  /** How each restart went: through the bot handlers, as the app does, or straight to the service, as on a server. */
  restartedBy: ('handlers' | 'service')[];
  run(args: string[], options?: { stdin?: string; env?: NodeJS.ProcessEnv; platform?: string }): Promise<{ code: number; out: string; err: string; json: Record<string, unknown> | null }>;
}

const draft = (id: string, name: string, slackUserId = 'U0123456789') => ({
  version: 1 as const, bot: { id, name }, owner: { name: 'Alex', slackUserId, githubLogin: 'alex' },
  project: { path: '/Users/you/project', remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [],
});

/** A profiles folder with the bots named, each a real profile, and a `serra` that runs over fakes. */
const world = (t: TestContext, bots: [id: string, name: string][] = [['friday', 'Friday']], options: { binDir?: string; orcaDefaultBin?: string; capy?: CapyDeps } = {}): World => {
  // Short: the status socket's path must fit a Unix socket.
  const root = mkdtempSync(join(tmpdir(), 'sc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs: Record<string, string> = {};
  for (const [id, name] of bots) { dirs[id] = join(root, id); createProfile(dirs[id], draft(id, name)); }
  const keychain = fakeKeychain(t);
  const restarts: string[] = [];
  const restartedBy: World['restartedBy'] = [];
  const tools = { ...keychain.tools, op: join(root, 'no-op') };
  const buildFor = (platform: string) => (context: CoreContext) => ({
    ...createEngine(context),
    ...(options.binDir !== undefined || options.orcaDefaultBin !== undefined || options.capy !== undefined
      ? {
          meetings: meetingsHandlers(context, {
            ...(options.binDir !== undefined ? { searchPath: async () => options.binDir! } : {}),
            ...(options.orcaDefaultBin !== undefined ? { orcaDefaultBin: options.orcaDefaultBin } : {}),
            ...(options.capy !== undefined ? { capy: options.capy } : {}),
            platform: platform === 'darwin' ? 'darwin' : 'linux',
          }),
        }
      : {}),
    bot: botHandlers(context, { start: async () => {}, stop: async () => {}, restart: async (dir) => { restarts.push(dir); restartedBy.push('handlers'); } }),
    channels: channelsHandlers(context, {
      tools, testTimeoutMs: 2_000,
      getMe: async (token) => {
        if (token !== TELEGRAM_TOKEN) throw Object.assign(new Error('Unauthorized'), { data: { error: 'Unauthorized' } });
        return { id: '7000000001', username: 'friday_serra_bot', name: 'Friday' };
      },
    }),
    secrets: secretsHandlers(context, { tools, verify: async (_name, token) => { if (!/fixturevalue/.test(token)) throw Object.assign(new Error('invalid_auth'), { data: { error: 'invalid_auth' } }); return { url: 'https://acme.slack.com', team: 'Acme' }; } }),
    jobs: jobsHandlers(context, { run: async () => JSON.stringify({ thread: { link: 'https://t3.example/task-1', pullRequests: [] } }) }),
  });
  return {
    root, dirs, keychain, restarts, restartedBy,
    async run(args, { stdin, env = {}, platform = 'darwin' } = {}) {
      let out = '';
      let err = '';
      const io: SerraIo = {
        stdout: (text) => { out += text; }, stderr: (text) => { err += text; },
        stdinIsTTY: stdin === undefined, readStdin: async () => stdin ?? '',
        env: { PATH: process.env.PATH, ...env }, platform, root,
        engine: (dir) => cliEngine({ root, profileDir: dir, platform, build: buildFor(platform) }),
        restartService: async (dir) => { restarts.push(dir); restartedBy.push('service'); },
        botCommand: async (list, log, error) => {
          log(`bot ${list.join(' ')}`);
          if (list.includes('pair')) log(`{"token":"${TELEGRAM_TOKEN}"}`);
          if (list.includes('releases')) log(`checked with ${BOT_TOKEN}`);
          if (list.includes('rollback')) { error('No earlier release to go back to.'); return 1; }
          return 0;
        },
      };
      const code = await runSerra(args, io);
      let json: Record<string, unknown> | null = null;
      if (args.includes('--json')) json = JSON.parse(out) as Record<string, unknown>;
      return { code, out, err, json };
    },
  };
};

/** A daemon's status socket for `dir` that answers runs with `runs`. */
const fakeDaemon = async (t: TestContext, dir: string, runs: (request: RunRequest) => Promise<unknown> = async () => null) => {
  const server = await startStatusServer({ profileDir: dir, status: () => UP, runs });
  t.after(() => server.close());
  return server;
};

const allText = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && !entry.name.endsWith('.sock')).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n');

test('serra --help names every command, the token rule, what it refuses and the exit codes; each command has its own help', async (t) => {
  const w = world(t);
  const top = await w.run(['--help']);
  assert.equal(top.code, EXIT.ok);
  for (const spec of COMMANDS) assert.ok(top.out.includes(spec.path.join(' ')), `help lists ${spec.path.join(' ')}`);
  assert.match(top.out, /--token-stdin/);
  assert.match(top.out, /never in a command’s arguments/);
  assert.match(top.out, /approving or discarding knowledge/);
  for (const code of Object.values(EXIT)) assert.match(top.out, new RegExp(`^  ${code}  `, 'm'));
  for (const spec of COMMANDS) {
    const help = await w.run([...spec.path, '--help']);
    assert.equal(help.code, EXIT.ok);
    assert.match(help.out, new RegExp(`^Usage: serra ${spec.path.join(' ')}`));
    assert.match(help.out, /--json/);
  }
  const group = await w.run(['channel']);
  assert.equal(group.code, EXIT.usage, 'a group alone is a usage error');
  assert.match(group.err, /serra channel add/);
  assert.equal((await w.run(['channel', '--help'])).code, EXIT.ok);
  const unknown = await w.run(['frobnicate', '--json']);
  assert.equal(unknown.code, EXIT.usage);
  assert.deepEqual(Object.keys(unknown.json!.error as object), ['code', 'message', 'fix']);
  assert.equal((await w.run(['status', '--colour'])).code, EXIT.usage, 'an unknown flag');
});

test('status says no profile and what to do; with one, the bot, profile, channels and agent', async (t) => {
  const empty = world(t, []);
  const none = await empty.run(['status', '--json']);
  assert.equal(none.code, EXIT.ok);
  assert.equal(none.json!.profile, null);
  assert.match(String((none.json!.next as string[])[0]), /profile use/);
  assert.equal((await empty.run(['channel', 'list', '--json'])).code, EXIT.noProfile);

  const w = world(t);
  const stopped = await w.run(['status', '--json']);
  assert.equal(stopped.code, EXIT.ok);
  assert.equal(stopped.json!.running, false);
  assert.equal((stopped.json!.profile as { name: string }).name, 'Friday', 'the only profile is the one in use');
  assert.deepEqual((stopped.json!.agent as { backend: string }).backend, 't3');
  assert.deepEqual((stopped.json!.channels as { chat: string; state: string }[]).map((row) => `${row.chat}:${row.state}`), ['slack:needs-tokens', 'telegram:off', 'discord:off', 'clickup:off']);
  assert.match(String((stopped.json!.next as string[])[0]), /Start the bot/);
  await fakeDaemon(t, w.dirs.friday!);
  const up = await w.run(['status']);
  assert.match(up.out, /Bot: {6}running \(pid 4242/);
  assert.match(up.out, /Profile: {2}Friday \(friday\)/);
});

test('profile list and use: the choice is shared with the app through active-profile.json; names that match nothing are refused', async (t) => {
  const w = world(t, [['friday', 'Friday'], ['scout', 'Scout']]);
  const none = await w.run(['channel', 'list', '--json']);
  assert.equal(none.code, EXIT.noProfile, 'two profiles and none picked: nothing guesses');
  assert.match(String((none.json!.error as { fix: string }).fix), /serra profile use/);
  const list = await w.run(['profile', 'list', '--json']);
  assert.deepEqual((list.json!.profiles as { folder: string; active: boolean }[]).map((row) => `${row.folder}:${row.active}`), ['friday:false', 'scout:false']);

  const used = await w.run(['profile', 'use', 'Scout', '--json']);
  assert.equal(used.code, EXIT.ok);
  assert.equal(readActiveProfile(w.root), w.dirs.scout);
  assert.equal(JSON.parse(readFileSync(join(w.root, ACTIVE_PROFILE_FILE), 'utf8')).dir, w.dirs.scout);
  assert.equal(((await w.run(['status', '--json'])).json!.profile as { name: string }).name, 'Scout');
  assert.equal(((await w.run(['status', '--json', '--profile', 'friday'])).json!.profile as { name: string }).name, 'Friday', '--profile picks one for a single command');
  assert.equal(readActiveProfile(w.root), w.dirs.scout, '--profile changes nothing for later commands');

  const missing = await w.run(['profile', 'use', 'nobody', '--json']);
  assert.equal(missing.code, EXIT.usage);
  assert.deepEqual(missing.json!.profiles, ['friday', 'scout']);
  assert.equal((await w.run(['status', '--profile', 'nobody'])).code, EXIT.usage);
});

test('channel add telegram: without a token, the steps a person does and nothing saved; with one on stdin, kept in the Keychain, never shown, the bot restarted', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  const before = readFileSync(join(dir, 'profile.json'), 'utf8');
  const manual = await w.run(['channel', 'add', 'telegram', '--json']);
  assert.equal(manual.code, EXIT.needsUser);
  assert.match((manual.json!.next as string[]).join('\n'), /@BotFather/);
  assert.match((manual.json!.next as string[]).join('\n'), /--token-stdin/);
  assert.equal(readFileSync(join(dir, 'profile.json'), 'utf8'), before, 'nothing changed');

  await fakeDaemon(t, dir);
  const added = await w.run(['channel', 'add', 'telegram', '--token-stdin', '--json'], { stdin: `${TELEGRAM_TOKEN}\n` });
  assert.equal(added.code, EXIT.ok, added.out);
  const channel = added.json!.channel as { state: string; username: string; pairing: { link: string } };
  assert.equal(channel.state, 'pairing');
  assert.equal(channel.username, 'friday_serra_bot');
  assert.match(channel.pairing.link, /^https:\/\/t\.me\/friday_serra_bot\?start=[A-Z2-9]{8}$/);
  assert.equal(added.json!.restarted, true);
  assert.deepEqual(w.restarts, [dir], 'the running bot restarted to serve Telegram');
  assert.deepEqual(w.restartedBy, ['handlers'], 'on a Mac, as the app restarts it');
  assert.match((added.json!.next as string[]).join('\n'), /serra channel test telegram/);
  assert.equal(w.keychain.items()['dev.serra.friday/TELEGRAM_BOT_TOKEN'], TELEGRAM_TOKEN, 'in the Keychain');
  assert.ok(!added.out.includes(TELEGRAM_TOKEN) && !added.err.includes(TELEGRAM_TOKEN), 'never in the output');
  assert.ok(!allText(dir).includes(TELEGRAM_TOKEN), 'never in a profile file or log');

  const listed = await w.run(['channel', 'list']);
  assert.match(listed.out, /Telegram +waiting for the owner to pair @friday_serra_bot/);
  assert.match(listed.out, /opens https:\/\/t\.me\/friday_serra_bot\?start=/);

  const refused = await w.run(['channel', 'add', 'telegram', '--json'], { env: { TELEGRAM_BOT_TOKEN: '2222222:fixturevalue-telegram-1111111111111' } });
  assert.equal(refused.code, EXIT.failed);
  assert.match(String((refused.json!.error as { message: string }).message), /didn’t accept that token/);
  assert.ok(!refused.out.includes('2222222:fixturevalue'), 'a refused token isn’t shown either');
});

test('on Linux a token goes in the profile .env, readable by its owner only; the service restarts through systemd', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  await fakeDaemon(t, dir);
  const added = await w.run(['channel', 'add', 'telegram', '--json'], { env: { TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN }, platform: 'linux' });
  assert.equal(added.code, EXIT.ok, added.out);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), new RegExp(`^TELEGRAM_BOT_TOKEN=${TELEGRAM_TOKEN}$`, 'm'));
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), /^SLACK_APP_TOKEN=/m, 'the other tokens stay');
  assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);
  assert.deepEqual(w.keychain.items(), {}, 'no Keychain');
  assert.deepEqual(w.restarts, [dir]);
  assert.deepEqual(w.restartedBy, ['service'], 'a server has no app: straight to systemd');
  assert.ok(!added.out.includes(TELEGRAM_TOKEN));
});

test('on a Linux desktop (the app wrote serra) the bot restarts through the handlers, as on a Mac, and the token goes in .env', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  await fakeDaemon(t, dir);
  const desktop = { platform: 'linux', env: { SERRA_DESKTOP: '1' } };
  const added = await w.run(['channel', 'add', 'telegram', '--json'], { ...desktop, env: { ...desktop.env, TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN } });
  assert.equal(added.code, EXIT.ok, added.out);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), new RegExp(`^TELEGRAM_BOT_TOKEN=${TELEGRAM_TOKEN}$`, 'm'));
  assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);
  assert.deepEqual(w.keychain.items(), {}, 'no Keychain');
  assert.deepEqual(w.restarts, [dir]);
  assert.deepEqual(w.restartedBy, ['handlers']);

  // What the app does here isn't sent to `pnpm bot`, and `serra server` is for a server.
  const proposals = await w.run(['proposals', 'list', '--json'], desktop);
  assert.equal(proposals.code, EXIT.refused);
  assert.doesNotMatch((proposals.json!.error as { fix: string }).fix, /pnpm bot/);
  const server = await w.run(['server', 'gateway', '--json'], desktop);
  assert.equal(server.code, EXIT.refused);
  assert.match((server.json!.error as { message: string }).message, /not a computer that runs the Serra app/);
  assert.equal(server.out.includes('bot server'), false);
});

test('a token in the arguments is refused before anything runs, and never echoed', async (t) => {
  const w = world(t);
  for (const args of [
    ['channel', 'add', 'telegram', '--token', TELEGRAM_TOKEN, '--json'],
    ['channel', 'add', 'telegram', `--token=${TELEGRAM_TOKEN}`, '--json'],
    ['channel', 'add', 'slack', '--bot-token', BOT_TOKEN, '--json'],
    ['channel', 'add', 'telegram', TELEGRAM_TOKEN, '--json'],
  ]) {
    const result = await w.run(args);
    assert.equal(result.code, EXIT.usage, args.join(' '));
    assert.match(String((result.json!.error as { fix: string }).fix), /--token-stdin/);
    assert.ok(!result.out.includes(TELEGRAM_TOKEN) && !result.out.includes(BOT_TOKEN), 'not echoed');
  }
  assert.deepEqual(w.keychain.items(), {});
  assert.ok(!readFileSync(join(w.dirs.friday!, 'profile.json'), 'utf8').includes('telegram'));
  const tty = await w.run(['channel', 'add', 'telegram', '--token-stdin', '--json']);
  assert.equal(tty.code, EXIT.usage, 'stdin is a terminal: it never waits for typing');
});

test('channel add slack: without tokens, the Slack app steps with the manifest link; with them on stdin, kept and checked', async (t) => {
  const w = world(t);
  const manual = await w.run(['channel', 'add', 'slack', '--json']);
  assert.equal(manual.code, EXIT.needsUser);
  assert.match((manual.json!.next as string[])[0]!, /https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=/);
  const added = await w.run(['channel', 'add', 'slack', '--token-stdin', '--json'], { stdin: `SLACK_BOT_TOKEN=${BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n` });
  assert.equal(added.code, EXIT.ok, added.out);
  assert.deepEqual((added.json!.tokens as { name: string; ok: boolean }[]).map((each) => `${each.name}:${each.ok}`), ['SLACK_BOT_TOKEN:true', 'SLACK_APP_TOKEN:true']);
  assert.equal(w.keychain.items()['dev.serra.friday/SLACK_BOT_TOKEN'], BOT_TOKEN);
  assert.ok(!added.out.includes(BOT_TOKEN) && !added.out.includes(APP_TOKEN));
  assert.equal(((await w.run(['channel', 'list', '--json'])).json!.channels as { state: string }[])[0]!.state, 'ready');
});

test('channel test: exits 5 with the bot stopped, 3 until the owner pairs, then the bot sends the test message', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  const stopped = await w.run(['channel', 'test', 'telegram', '--json']);
  assert.equal(stopped.code, EXIT.notRunning);
  assert.match(String((stopped.json!.error as { fix: string }).fix), /serra start/);

  const asked: RunRequest[] = [];
  await fakeDaemon(t, dir, async (request) => { asked.push(request); return { chat: 'telegram', sent: true }; });
  assert.equal((await w.run(['channel', 'test', 'telegram', '--json'])).code, EXIT.needsUser, 'not set up');
  await w.run(['channel', 'add', 'telegram', '--token-stdin'], { stdin: TELEGRAM_TOKEN });
  const pairing = await w.run(['channel', 'test', 'telegram', '--json']);
  assert.equal(pairing.code, EXIT.needsUser);
  assert.match((pairing.json!.next as string[])[0]!, /opens https:\/\/t\.me\/friday_serra_bot\?start=/);
  assert.equal(asked.length, 0, 'nothing sent before the owner pairs');

  const profile = JSON.parse(readFileSync(join(dir, 'profile.json'), 'utf8'));
  profile.channels.telegram.ownerId = '42';
  writeFileSync(join(dir, 'profile.json'), JSON.stringify(profile));
  const sent = await w.run(['channel', 'test', 'telegram', '--json']);
  assert.equal(sent.code, EXIT.ok, sent.out);
  assert.deepEqual({ chat: sent.json!.chat, sent: sent.json!.sent }, { chat: 'telegram', sent: true });
  assert.deepEqual(asked.map((request) => ({ op: request.op, chat: request.op === 'test' ? request.chat : null })), [{ op: 'test', chat: 'telegram' }]);
  assert.equal((await w.run(['channel', 'test', 'irc'])).code, EXIT.usage);
});

test('the bot sends the test notice to the owner’s own conversation in that chat, and says what to do when it can’t', async (t) => {
  const { config: base } = testProfile(t);
  const config = { ...base, slack: false, owner: '' } as typeof base;
  const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, getLevel: () => LogLevel.INFO, setName() {} };
  const paired = createSecondChat({ ownerSpace: 'owner-dm' });
  const daemon = await startDaemon({
    config, logger: quiet, knowledge: createKnowledge(config.knowledgeDir), clock: fakeClock(), statusSocket: true, watchProfile: false,
    lock: () => () => {}, checkAccess: async () => {}, chats: [paired.adapter],
    bot: { t3: {} as never, questions: {} as never, fetchBase: async () => {}, share: async (text: string) => text, reviewRequest: async (text: string) => ({ reply: text, postedFor: null }) },
  });
  t.after(() => daemon.stop());
  assert.deepEqual(await requestRun(config.profileDir, { op: 'test', chat: paired.adapter.connection.kind }, { timeoutMs: 5_000 }), { chat: paired.adapter.connection.kind, sent: true });
  assert.deepEqual(paired.notices.map(({ target, notice }) => ({ thread: target.thread, notice })), [{ thread: null, notice: { kind: 'test' } }]);
  assert.match(paired.notices[0]!.target.conversation, /owner-dm/);
  await assert.rejects(requestRun(config.profileDir, { op: 'test', chat: 'discord' }, { timeoutMs: 5_000 }), /isn’t serving Discord. Restart it/);
});

test('agent list and set: T3, Orca, or an installed agent; an unknown one is a usage error', async (t) => {
  const binDir = mkdtempSync(join(tmpdir(), 'sc-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const missingOrca = join(binDir, 'no-orca');

  // Without Orca installed: `orca` is listed right after `t3` with installed: false, and `agent set orca` exits needs_user.
  const noOrca = world(t, [['friday', 'Friday']], { binDir, orcaDefaultBin: missingOrca });
  const listBefore = await noOrca.run(['agent', 'list', '--json']);
  assert.equal(listBefore.code, EXIT.ok);
  assert.equal((listBefore.json!.current as { backend: string }).backend, 't3');
  const agentsBefore = listBefore.json!.agents as { id: string; name: string; installed: boolean; current: boolean }[];
  assert.equal(agentsBefore[0]!.id, 't3');
  assert.deepEqual(agentsBefore[1], { id: 'orca', name: 'Orca', installed: false, current: false });
  const missingSet = await noOrca.run(['agent', 'set', 'orca', '--json']);
  assert.equal(missingSet.code, EXIT.needsUser);

  // Install verified `orca` on binDir and configure Orca with --agent, --model, --effort.
  const orcaBin = join(binDir, 'orca');
  writeFileSync(orcaBin, '#!/bin/sh\nprintf \'{"ok":true,"result":{"app":{"running":false},"runtime":{"reachable":false,"state":"stopped"}}}\\n\'\n', { mode: 0o755 });
  const w = world(t, [['friday', 'Friday']], { binDir, orcaDefaultBin: missingOrca });
  const setOrca = await w.run(['agent', 'set', 'orca', '--agent', 'claude', '--model', 'claude-sonnet-4-5', '--effort', 'high', '--json']);
  assert.equal(setOrca.code, EXIT.ok, setOrca.err);
  assert.deepEqual(setOrca.json!.current, {
    backend: 'orca',
    agent: 'claude',
    name: 'Orca (claude)',
    model: 'claude-sonnet-4-5',
  });
  const listAfter = await w.run(['agent', 'list', '--json']);
  const agentsAfter = listAfter.json!.agents as { id: string; installed: boolean; current: boolean }[];
  assert.deepEqual(agentsAfter[1], { id: 'orca', name: 'Orca', installed: true, current: true });

  // --agent and --effort are rejected for non-orca backends.
  assert.equal((await w.run(['agent', 'set', 't3', '--agent', 'claude', '--json'])).code, EXIT.usage);
  assert.equal((await w.run(['agent', 'set', 't3', '--effort', 'high', '--json'])).code, EXIT.usage);

  const set = await w.run(['agent', 'set', 't3', '--json']);
  assert.equal(set.code, EXIT.ok);
  assert.equal((set.json!.current as { name: string }).name, 'T3 Code');
  const unknown = await w.run(['agent', 'set', 'nobody', '--json']);
  assert.equal(unknown.code, EXIT.usage);
  assert.match(String((unknown.json!.error as { fix: string }).fix), /Use t3 or one of/);

  // On Linux, `agent list` hides Orca and `agent set orca` refuses with needs_user.
  const linuxList = await w.run(['agent', 'list', '--json'], { platform: 'linux' });
  assert.equal(linuxList.code, EXIT.ok);
  assert.equal((linuxList.json!.agents as { id: string }[]).some((entry) => entry.id === 'orca'), false);
  const linuxSet = await w.run(['agent', 'set', 'orca', '--json'], { platform: 'linux' });
  assert.equal(linuxSet.code, EXIT.needsUser);
});

test('agent set capy: refused without a key, the key from stdin is checked with Capy and kept out of every file and output', async (t) => {
  const fake = createFakeCapy();
  const items = new Map<string, string>();
  const capy: CapyDeps = {
    fetch: fake.fetch, platform: 'darwin',
    store: { get: async (service, account) => items.get(`${service}/${account}`) ?? null, set: async (service, account, value) => { items.set(`${service}/${account}`, value); }, remove: async (service, account) => { items.delete(`${service}/${account}`); } },
    readSecret: async (source) => (source.kind === 'keychain' ? items.get(`${source.service}/${source.account}`) ?? '' : ''),
  };
  const w = world(t, [['friday', 'Friday']], { binDir: '', capy });

  const listed = await w.run(['agent', 'list', '--json']);
  assert.deepEqual((listed.json!.agents as { id: string }[]).find((entry) => entry.id === 'capy'), { id: 'capy', name: 'Capy', installed: false, current: false });
  const noKey = await w.run(['agent', 'set', 'capy', '--json']);
  assert.equal(noKey.code, EXIT.needsUser);
  assert.match(String((noKey.json!.error as { fix: string }).fix), /--key-stdin/);
  assert.equal((await w.run(['agent', 'set', 't3', '--project', 'project_acme', '--json'])).code, EXIT.usage, '--project is Capy’s');

  const refused = await w.run(['agent', 'set', 'capy', '--key-stdin', '--json'], { stdin: `capy_${'w'.repeat(43)}\n` });
  assert.equal(refused.code, EXIT.failed);
  assert.match(String((refused.json!.error as { message: string }).message), /Capy refused the API key/);

  const set = await w.run(['agent', 'set', 'capy', '--key-stdin', '--project', 'project_acme', '--model', 'gpt-6', '--json'], { stdin: `${CAPY_TEST_KEY}\n` });
  assert.equal(set.code, EXIT.ok, set.out);
  assert.deepEqual(set.json!.current, { backend: 'capy', agent: null, name: 'Capy', model: 'gpt-6' });
  assert.equal(items.get('dev.serra.friday/capy-api-key'), CAPY_TEST_KEY);
  assert.ok(!set.out.includes(CAPY_TEST_KEY) && !allText(w.dirs.friday!).includes(CAPY_TEST_KEY), 'never in output or in the profile');
  const after = await w.run(['agent', 'list', '--json']);
  assert.deepEqual((after.json!.agents as { id: string }[]).find((entry) => entry.id === 'capy'), { id: 'capy', name: 'Capy', installed: true, current: true });
  // With a key saved, `agent set capy` changes the settings without asking for it again.
  assert.equal((await w.run(['agent', 'set', 'capy', '--dock', 'dock_mac', '--json'])).code, EXIT.ok);
});

test('a suggestion waits in the approval queue and becomes knowledge only when the owner approves it in the app', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  const pagesBefore = (await w.run(['knowledge', 'list', '--json'])).json!.pages as { path: string }[];
  const suggested = await w.run(['knowledge', 'suggest', '--title', 'Deploy days', '--description', 'When Friday may deploy', '--type', 'rule', '--text-stdin', '--json'],
    { stdin: 'Deploy on weekdays before 4pm, never on Fridays.\n' });
  assert.equal(suggested.code, EXIT.ok, suggested.out);
  const id = String(suggested.json!.id);
  assert.match(id, /^from-cli\/\d{4}-\d{2}-\d{2}-deploy-days\.md$/);
  const waiting = (await w.run(['knowledge', 'list', '--waiting', '--json'])).json!.waiting as { id: string; description: string }[];
  assert.deepEqual(waiting.map((each) => each.id), [id]);
  assert.equal(waiting[0]!.description, 'When Friday may deploy');
  assert.deepEqual((await w.run(['knowledge', 'list', '--json'])).json!.pages, pagesBefore, 'not knowledge yet');
  assert.deepEqual((await w.run(['knowledge', 'search', 'fridays', '--json'])).json!.hits, [], 'search reads approved pages only');

  // The approval queue in the app: the same engine, the owner's Approve.
  const app = createEngine({ profileDir: () => dir, profileDirOrNull: () => dir, selectProfile: () => {}, status: { current: () => ({ state: 'stopped' }), subscribe: () => () => {} }, runtime: { version: '0', platform: 'darwin' }, host: { openPath: async () => {} } });
  const queued = await app.proposals.list();
  assert.deepEqual(queued.map((each) => each.path), [id], 'the app’s Proposals queue shows it');
  const diff = await app.proposals.diff(id);
  await app.proposals.promote(id, 'decisions', { proposal: diff.proposed, path: null, page: null });
  const hits = (await w.run(['knowledge', 'search', 'fridays', '--json'])).json!.hits as { path: string; lines: string[] }[];
  assert.deepEqual(hits.map((hit) => hit.path), ['decisions/deploy-days.md']);
  assert.match(hits[0]!.lines[0]!, /never on Fridays/);
  assert.deepEqual((await w.run(['knowledge', 'list', '--waiting', '--json'])).json!.waiting, []);

  const bad = await w.run(['knowledge', 'suggest', '--title', 'X', '--json']);
  assert.equal(bad.code, EXIT.usage);
  assert.equal((await w.run(['knowledge', 'search', '--json'])).code, EXIT.usage);
});

test('jobs list and show', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  writeFileSync(join(dir, 'tasks.json'), JSON.stringify([{ t3ThreadId: 'task-1', requester: 'Alex', title: 'Add a test', branch: 'friday/add-a-test', createdAt: new Date().toISOString() }]));
  const list = await w.run(['jobs', 'list', '--json']);
  assert.equal(list.code, EXIT.ok, list.out);
  const jobs = list.json!.jobs as { id: string; title: string }[];
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.title, 'Add a test');
  const shown = await w.run(['jobs', 'show', jobs[0]!.id, '--json']);
  assert.equal(shown.code, EXIT.ok);
  assert.equal((shown.json!.job as { links: { t3: string } }).links.t3, 'https://t3.example/task-1');
  assert.equal((await w.run(['jobs', 'show', 'nope', '--json'])).code, EXIT.usage);
  assert.equal((await w.run(['jobs', 'list', '--group', 'sideways', '--json'])).code, EXIT.usage);
});

test('approving, the brief and policy, and deleting are refused with where to do them, and change nothing', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  await w.run(['knowledge', 'suggest', '--title', 'Keep', '--description', 'Stays waiting', '--text', 'Waits.']);
  const snapshot = allText(dir);
  const cases: [string[], RegExp][] = [
    [['approve', 'from-cli/x.md'], /Knowledge › Proposals/],
    [['knowledge', 'approve', 'from-cli/x.md'], /Knowledge › Proposals/],
    [['knowledge', 'promote', 'from-cli/x.md'], /Knowledge › Proposals/],
    [['knowledge', 'discard', 'from-cli/x.md'], /Knowledge › Proposals/],
    [['jobs', 'answer', 'x'], /answer a job’s questions/],
    [['proposals', 'promote'], /Knowledge › Proposals/],
    [['brief', 'set'], /brief and policy/],
    [['policy', 'edit'], /brief and policy/],
    [['profile', 'delete', 'friday'], /Settings › Profiles/],
    [['profile', 'remove', 'friday'], /Settings › Profiles/],
    [['channel', 'remove', 'telegram'], /Settings › Channels/],
    [['channel', 'disconnect', 'telegram'], /Settings › Channels/],
    [['delete', 'friday'], /Settings › Profiles/],
    [['settings', 'channels', '--set', 'null'], /Settings/],
    [['jobs', 'start', 'fix it'], /isn’t something the serra command does/],
    [['task', 'fix it'], /isn’t something the serra command does/],
  ];
  for (const [args, where] of cases) {
    const result = await w.run([...args, '--json']);
    assert.equal(result.code, EXIT.refused, args.join(' '));
    const error = result.json!.error as { code: string; fix: string };
    assert.equal(error.code, 'refused');
    assert.match(`${String((result.json!.error as { message: string }).message)} ${error.fix}`, where, args.join(' '));
  }
  assert.equal(allText(dir), snapshot, 'nothing in the profile changed');
  assert.ok(existsSync(dir));
});

test('the service and server commands pass on to pnpm bot, on the profile in use', async (t) => {
  const w = world(t, [['friday', 'Friday'], ['scout', 'Scout']]);
  await w.run(['profile', 'use', 'friday']);
  assert.equal((await w.run(['restart'])).out, `bot restart --profile ${w.dirs.friday}\n`);
  assert.equal((await w.run(['restart', '--profile', '/Users/you/x'])).out, 'bot restart --profile /Users/you/x\n');
  assert.equal((await w.run(['prepare', '--profile', 'Scout'])).out, `bot prepare --profile ${w.dirs.scout}\n`, 'a name is its folder');
  assert.equal((await w.run(['stop', '--profile=scout'])).out, `bot stop --profile ${w.dirs.scout}\n`, 'the = form names the profile too');

  // With --json: one JSON object, the exit code says how it went, and no token in it.
  const started = await w.run(['start', '--json']);
  assert.deepEqual(started.json, { ok: true, command: 'start', output: [`bot start --profile ${w.dirs.friday}`] });
  const releases = await w.run(['releases', '--json']);
  assert.ok(!releases.out.includes(BOT_TOKEN), 'output is cleaned of tokens');
  const rolled = await w.run(['rollback', '--json']);
  assert.equal(rolled.code, 1);
  assert.equal((rolled.json!.error as { message: string }).message, 'No earlier release to go back to.');
  assert.ok(!(await w.run(['releases'])).out.includes(BOT_TOKEN), 'as text too');
});

test('the pnpm bot commands refuse a token in their arguments too, and the server commands stay on the server', async (t) => {
  const w = world(t);
  for (const args of [
    ['secrets', 'set', 'SLACK_BOT_TOKEN', BOT_TOKEN, '--env', '--json'],
    ['secrets', 'set', 'SLACK_BOT_TOKEN', `--value=${BOT_TOKEN}`, '--json'],
    ['start', '--api-key', 'x', '--json'],
  ]) {
    const result = await w.run(args);
    assert.equal(result.code, EXIT.usage, args.join(' '));
    assert.ok(!result.out.includes(BOT_TOKEN) && !result.err.includes(BOT_TOKEN), 'not echoed');
  }
  assert.equal((await w.run(['start', '--json=1'])).code, EXIT.usage);
  assert.equal((await w.run(['start', '--profile'])).code, EXIT.usage, 'a --profile with no name');
  const proposals = await w.run(['proposals', 'list', '--json'], { platform: 'linux' });
  assert.equal(proposals.code, EXIT.refused);
  assert.match((proposals.json!.error as { fix: string }).fix, /pnpm bot proposals/, 'a server has no app: it names the command that does');
  const mac = await w.run(['server', 'gateway', '--json']);
  assert.equal(mac.code, EXIT.refused, 'no gateway, so no port, from the Mac');
  assert.equal(mac.out.includes('bot server'), false);

  const linux = { platform: 'linux' };
  assert.equal((await w.run(['server', 'doctor'], linux)).out, 'bot server doctor\n', 'the server command is about the computer');
  // Pairing over SSH reads the device token from `serra server pair --ssh`'s stdout: it passes through as it is.
  assert.equal((await w.run(['server', 'pair', '--ssh', '--device', 'Mac'], linux)).out, `bot server pair --ssh --device Mac\n{"token":"${TELEGRAM_TOKEN}"}\n`);
});

test('on Linux a Slack token Slack turns away leaves the one in .env as it was', async (t) => {
  const w = world(t);
  const dir = w.dirs.friday!;
  const before = readFileSync(join(dir, '.env'), 'utf8');
  const bad = 'xoxb-9999-8888-mistypedvalue';
  const result = await w.run(['channel', 'add', 'slack', '--token-stdin', '--json'], { stdin: `SLACK_BOT_TOKEN=${bad}\n`, platform: 'linux' });
  assert.equal(result.code, 1);
  assert.match((result.json!.error as { message: string }).message, /invalid_auth/);
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), before);
  assert.ok(!result.out.includes(bad));
  assert.deepEqual(w.restarts, []);
});
