// The app on a Linux desktop: the window and the menubar start, stop and restart the bot's systemd user service, a
// removed profile takes its unit with it, and tokens go in the profile's `.env` (there is no Keychain). Each case runs
// the same handlers the Mac runs, with the platform set; the Mac's own cases show it is unchanged.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { activate, prepareRelease } from '../src/deploy.ts';
import { botHandlers, type BotService } from '../src/handlers/bot.ts';
import type { CoreContext } from '../src/handlers/context.ts';
import { createEngine } from '../src/handlers/index.ts';
import { profilesHandlers } from '../src/handlers/profiles.ts';
import { secretsHandlers } from '../src/handlers/secrets.ts';
import { serviceHost, type ServiceDriver } from '../src/service.ts';
import { createProfile } from '../src/setup.ts';
import { stoppedStatusSource } from '../src/status-source.ts';
import { fakeKeychain } from './fakes/keychain.ts';

const BOT = 'xoxb-1111-2222-fixturevalue';

/** The engine's context for one profile on `platform`, with a Trash that moves files to `trash`. */
const coreContext = (dir: string | null, platform: string, { root, trash }: { root?: string; trash?: string } = {}): CoreContext => {
  let current = dir;
  return {
    profileDir: () => { if (!current) throw new Error('No bot profile selected.'); return current; },
    profileDirOrNull: () => current,
    selectProfile: (next) => { current = next; },
    status: stoppedStatusSource(),
    runtime: { version: '0.0.0', platform },
    ...(root ? { profileRoot: root } : {}),
    host: {
      openPath: async () => {},
      ...(trash ? { trashItem: async (path: string) => { renameSync(path, join(trash, basename(path))); } } : {}),
    },
  };
};

const makeProfile = (dir: string, id = 'friday', project = '/Users/you/project'): string => {
  createProfile(dir, {
    version: 1, bot: { id, name: 'Friday' }, owner: { name: 'Alex', slackUserId: 'U0123456789', githubLogin: 'alex' },
    project: { path: project, remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [],
  });
  return dir;
};

const temp = (t: TestContext, prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('on Linux the window and the menubar start, stop and restart the bot, as on a Mac', async () => {
  for (const platform of ['linux', 'darwin']) {
    const calls: string[] = [];
    const service: BotService = {
      start: async (dir) => { calls.push(`start ${dir}`); },
      stop: async (dir) => { calls.push(`stop ${dir}`); },
      restart: async (dir) => { calls.push(`restart ${dir}`); },
    };
    const bot = botHandlers(coreContext('/Users/you/.local/share/serra/friday', platform), service);
    await bot.start();
    await bot.restart();
    await bot.stop();
    assert.deepEqual(calls, ['start', 'restart', 'stop'].map((action) => `${action} /Users/you/.local/share/serra/friday`), platform);
  }
});

/** A profiles folder with one finished profile, its installed service file, a Trash and a fake service manager. */
const removal = (t: TestContext, platform: string) => {
  const base = temp(t, 'serra-linux-remove-');
  const root = join(base, 'serra');
  const units = join(base, 'units');
  const trash = join(base, 'Trash');
  for (const dir of [root, units, trash]) mkdirSync(dir, { recursive: true });
  const dir = makeProfile(join(root, 'friday'));
  const unit = join(units, serviceHost(platform).fileName('dev.serra.friday'));
  writeFileSync(unit, 'the service file');
  const events: string[] = [];
  const driver: ServiceDriver = {
    loaded: async () => true, stop: async (label) => { events.push(`stop ${label}`); }, start: async () => {}, ready: async () => {},
    forget: async (path) => { events.push(`forget ${basename(path)}`); },
  };
  const handlers = profilesHandlers(coreContext(dir, platform, { root, trash }), { root, launchAgentsDir: units, service: driver, probeMs: 100, searchPath: async () => '' });
  return { root, dir, unit, trash, events, handlers };
};

test('removing a profile on Linux stops its systemd unit, moves the unit to the Trash and disables it', async (t) => {
  const { dir, unit, trash, events, handlers } = removal(t, 'linux');
  const [entry] = (await handlers.list()).profiles;
  await handlers.remove(entry!.ref);
  assert.deepEqual(events, ['stop dev.serra.friday', 'forget dev.serra.friday.service']);
  assert.equal(existsSync(unit), false);
  assert.equal(readFileSync(join(trash, 'dev.serra.friday.service'), 'utf8'), 'the service file');
  assert.equal(existsSync(dir), false);
  assert.ok(existsSync(join(trash, 'friday', 'profile.json')));
});

test('removing a profile on a Mac still stops its launchd agent and moves the plist to the Trash', async (t) => {
  const { unit, trash, events, handlers } = removal(t, 'darwin');
  assert.equal(basename(unit), 'dev.serra.friday.plist');
  const [entry] = (await handlers.list()).profiles;
  await handlers.remove(entry!.ref);
  assert.deepEqual(events.slice(0, 1), ['stop dev.serra.friday']);
  assert.equal(existsSync(unit), false);
  assert.ok(existsSync(join(trash, 'dev.serra.friday.plist')));
});

test('on Linux a pasted token goes in the profile .env (mode 600), and the Keychain is refused before anything runs', async (t) => {
  const dir = makeProfile(join(temp(t, 'serra-linux-secrets-'), 'friday'));
  const keychain = fakeKeychain(t);
  const secrets = secretsHandlers(coreContext(dir, 'linux'), { tools: keychain.tools, verify: async () => ({ url: 'https://acme.slack.com', team: 'Acme' }) });
  await assert.rejects(Promise.resolve(secrets.setSource('SLACK_BOT_TOKEN', { kind: 'keychain', service: '', account: '' }, BOT)), /Keychain is only on macOS/);
  assert.equal(keychain.calls(), '', 'the Keychain was never asked');
  assert.deepEqual(keychain.items(), {});

  const saved = await secrets.setSource('SLACK_BOT_TOKEN', { kind: 'env' }, BOT);
  assert.deepEqual(saved.source, { kind: 'env' });
  assert.equal(saved.set, true);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), new RegExp(`^SLACK_BOT_TOKEN=${BOT}$`, 'm'));
  assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);
});

test('on a Mac a pasted token still goes in the bot’s Keychain item', async (t) => {
  const dir = makeProfile(join(temp(t, 'serra-mac-secrets-'), 'friday'));
  const keychain = fakeKeychain(t);
  const secrets = secretsHandlers(coreContext(dir, 'darwin'), { tools: keychain.tools });
  const saved = await secrets.setSource('SLACK_BOT_TOKEN', { kind: 'keychain', service: '', account: '' }, BOT);
  assert.equal(saved.source.kind, 'keychain');
  assert.equal(keychain.items()['dev.serra.friday/SLACK_BOT_TOKEN'], BOT);
});

// With a real systemd user manager (CI's Linux job sets SERRA_SYSTEMD_TEST=1): the engine as the app runs it on Linux
// restarts, stops and starts the bot's unit, and removing the profile takes the unit away.
test('the app’s engine manages a real systemd user service on Linux', { skip: process.platform !== 'linux' || process.env.SERRA_SYSTEMD_TEST !== '1' }, async (t) => {
  const id = `citest-app-${process.pid}`;
  const label = `dev.serra.${id}`;
  const base = realpathSync(mkdtempSync(join(homedir(), '.serra-app-systemd-test-')));
  const root = join(base, 'serra');
  const trash = join(base, 'Trash');
  mkdirSync(root, { recursive: true });
  mkdirSync(trash);
  const host = serviceHost();
  const unit = join(host.dir, host.fileName(label));
  t.after(async () => {
    await host.driver.stop(label).catch(() => {});
    rmSync(unit, { force: true });
    await host.driver.forget?.(unit).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  const project = join(base, 'project');
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  execFileSync('git', ['-C', project, 'remote', 'add', 'origin', 'git@github.com:acme/project.git']);
  const directory = makeProfile(join(root, id), id, project);
  // The "node" the unit runs: marks the daemon ready with its own PID, then waits like a daemon does.
  const node = join(base, 'bin/node');
  mkdirSync(join(base, 'bin'));
  writeFileSync(node, '#!/bin/sh\nmkdir -p "$3/logs"\nprintf \'{"pid":%s}\' "$$" > "$3/ready.json"\nexec sleep 3600\n');
  chmodSync(node, 0o755);
  const plan = await prepareRelease(directory, { install: false, node });
  mkdirSync(join(plan.release, 'node_modules/@slack/bolt'), { recursive: true });
  await activate(directory, { preflight: async () => {} });

  const systemctl = (...args: string[]): string => {
    try { return execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8' }).trim(); }
    catch (error) { return String((error as { stdout?: string }).stdout ?? '').trim(); }
  };
  const engine = createEngine(coreContext(directory, 'linux', { root, trash }));
  assert.equal(systemctl('is-active', `${label}.service`), 'active');
  const first = JSON.parse(readFileSync(join(directory, 'ready.json'), 'utf8')) as { pid: number };
  await engine.bot.restart();
  const second = JSON.parse(readFileSync(join(directory, 'ready.json'), 'utf8')) as { pid: number };
  assert.notEqual(second.pid, first.pid, 'a new daemon');
  assert.equal(systemctl('is-active', `${label}.service`), 'active');
  await engine.bot.stop();
  assert.equal(systemctl('is-active', `${label}.service`), 'inactive');
  await engine.bot.start();
  assert.equal(systemctl('is-active', `${label}.service`), 'active');

  const entry = (await engine.profiles.list()).profiles.find((each) => each.dir === directory);
  assert.ok(entry);
  await engine.profiles.remove(entry.ref);
  assert.equal(existsSync(unit), false);
  assert.ok(existsSync(join(trash, basename(unit))));
  assert.notEqual(systemctl('is-active', `${label}.service`), 'active');
  assert.notEqual(systemctl('is-enabled', `${label}.service`), 'enabled');
});
