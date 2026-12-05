// The Linux AppImage's own needs: its mount's folders kept out of the bot's unit and the tools the app runs, the
// `serra` command run from a copy that outlives the mount, the setup and Secrets choices without a Keychain, and the
// paired servers' device tokens in an owner-only file. The Mac's choices are shown unchanged beside each.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appImageEnvFixes } from '../app/main/appimage-env.logic.ts';
import { cliBundle, installCli, refreshCli } from '../app/main/cli-install.ts';
import { platformWords } from '../app/renderer/platform.logic.ts';
import { pasteRequest, saveRequest, sourceOptions } from '../app/renderer/screens/secrets.logic.ts';
import type { SecretStatus } from '../src/contracts.ts';
import { releaseSourceRoot } from '../src/deploy.ts';
import { fileSecretStore } from '../src/secrets.ts';
import { serviceUnit } from '../src/service.ts';

const BOT = 'xoxb-1111-2222-fixturevalue';
const MOUNT = '/tmp/.mount_SerraAb12cd';
/** What `AppRun` sets before starting the app (app-builder-lib's AppImage template). */
const APPRUN_ENV = {
  APPIMAGE: '/home/you/Applications/Serra-0.1.0-x86_64.AppImage',
  APPDIR: MOUNT,
  PATH: `${MOUNT}:${MOUNT}/usr/sbin:/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin`,
  XDG_DATA_DIRS: `${MOUNT}/usr/share/:/usr/local/share:/usr/share:/usr/share/gnome:/usr/local/share/:/usr/share/`,
  LD_LIBRARY_PATH: `${MOUNT}/usr/lib`,
  GSETTINGS_SCHEMA_DIR: `${MOUNT}/usr/share/glib-2.0/schemas`,
};

test('started from an AppImage, the mount’s folders leave the search paths, and nothing else changes', () => {
  assert.deepEqual(appImageEnvFixes(APPRUN_ENV), {
    PATH: '/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin',
    XDG_DATA_DIRS: '/usr/local/share:/usr/share:/usr/share/gnome:/usr/local/share/:/usr/share/',
    LD_LIBRARY_PATH: null,
    GSETTINGS_SCHEMA_DIR: null,
  });
  // A folder that only starts with the mount's name is someone else's.
  assert.deepEqual(appImageEnvFixes({ ...APPRUN_ENV, PATH: `${MOUNT}:${MOUNT}-tools/bin:/usr/bin`, XDG_DATA_DIRS: undefined, LD_LIBRARY_PATH: undefined, GSETTINGS_SCHEMA_DIR: undefined }),
    { PATH: `${MOUNT}-tools/bin:/usr/bin` });
  // Not an AppImage (a Mac, the unpacked folder, a source run): nothing to do.
  assert.deepEqual(appImageEnvFixes({ PATH: '/opt/homebrew/bin:/usr/bin:/bin' }), {});
  assert.deepEqual(appImageEnvFixes({ ...APPRUN_ENV, APPIMAGE: undefined }), {});
  assert.deepEqual(appImageEnvFixes({ ...APPRUN_ENV, APPDIR: undefined }), {});
});

test('the bot’s systemd unit written after the clean-up has no path into the AppImage’s mount', (t) => {
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  const spec = { directory: '/home/you/.local/share/serra/friday', release: '/home/you/.local/share/serra/friday/releases/r1', label: 'dev.serra.friday', node: '/usr/bin/node' };
  process.env.PATH = APPRUN_ENV.PATH;
  assert.match(serviceUnit(spec, '/home/you'), /\.mount_/, 'without it, the unit would carry the mount');
  process.env.PATH = appImageEnvFixes(APPRUN_ENV).PATH ?? '';
  const unit = serviceUnit(spec, '/home/you');
  assert.doesNotMatch(unit, /\.mount_/);
  assert.match(unit, /"PATH=\/usr\/bin:\/home\/you\/\.local\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin"/);
});

const status = (source: SecretStatus['source']): SecretStatus => ({ name: 'SLACK_BOT_TOKEN', source, set: false, verifiedAt: null, error: null });

test('off macOS the source picker has no Keychain, unless a token already names one; on a Mac it is as it was', () => {
  const kinds = (platform: string, current: SecretStatus['source']['kind'] = 'env') => sourceOptions(platformWords(platform), current).map((option) => option.kind);
  assert.deepEqual(kinds('darwin'), ['keychain', '1password', 'env']);
  assert.deepEqual(kinds('darwin', 'env'), ['keychain', '1password', 'env']);
  assert.deepEqual(kinds('linux'), ['1password', 'env']);
  assert.deepEqual(kinds('linux', 'env'), ['1password', 'env']);
  assert.deepEqual(kinds('linux', 'keychain'), ['keychain', '1password', 'env'], 'the picker shows what the token uses now');
});

test('setup saves a pasted token in the Keychain on a Mac and in the profile .env on Linux', () => {
  const env = status({ kind: 'env' });
  // On a Mac, exactly what setup sent before.
  assert.deepEqual(pasteRequest(env, ` ${BOT}\n`, 'darwin'), saveRequest(env, { kind: 'keychain', reference: '', value: ` ${BOT}\n` }));
  assert.deepEqual(pasteRequest(env, BOT, 'darwin'), { source: { kind: 'keychain', service: '', account: '' }, value: BOT });
  assert.deepEqual(pasteRequest(env, ` ${BOT}\n`, 'linux'), { source: { kind: 'env' }, value: BOT });
  assert.deepEqual(pasteRequest(status({ kind: '1password', reference: 'op://Private/Serra/bot' }), BOT, 'linux'), { source: { kind: 'env' }, value: BOT });
  assert.deepEqual(pasteRequest(env, 'xapp-1-A111-2222-fixturevalue', 'linux'), { error: 'A Slack bot token starts with xoxb-' });
  assert.deepEqual(pasteRequest(env, '', 'linux'), { source: { kind: 'env' } });
});

test('without a Keychain, a paired server’s device token is kept in a file only its owner can read', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'serra-device-secrets-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const path = join(base, 'serra', 'device-secrets.json');
  const store = fileSecretStore(path);
  assert.equal(await store.get('dev.serra.server.s1', 'device-token'), null);
  await store.set('dev.serra.server.s1', 'device-token', 'fixturevalue-one');
  await store.set('dev.serra.server.s2', 'device-token', 'fixturevalue-two');
  assert.equal(await store.get('dev.serra.server.s1', 'device-token'), 'fixturevalue-one');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(base, 'serra')).mode & 0o777, 0o700);
  // A second store over the same file (the app's next launch) reads it back.
  assert.equal(await fileSecretStore(path).get('dev.serra.server.s2', 'device-token'), 'fixturevalue-two');
  await store.remove('dev.serra.server.s1', 'device-token');
  await store.remove('dev.serra.server.s1', 'device-token');
  assert.equal(await store.get('dev.serra.server.s1', 'device-token'), null);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { 'dev.serra.server.s2': { 'device-token': 'fixturevalue-two' } });
  await assert.rejects(store.set('-bad', 'device-token', 'x'), /Secret names/);
  await assert.rejects(store.set('dev.serra.server.s3', 'device-token', 'has space'), /may not be empty or hold/);
  writeFileSync(path, '{"half":');
  await assert.rejects(store.get('dev.serra.server.s2', 'device-token'), /isn't valid JSON/);
});

/**
 * An AppImage's resources folder at `<base>/<mount>/resources`: the app folder (its bundled command imports a package
 * from the app's node_modules and prints what it ran with) and `release-source` beside it.
 */
const appImage = (base: string, mount: string, version: string): string => {
  const resources = join(base, mount, 'resources');
  const appDir = join(resources, 'app/app');
  mkdirSync(join(appDir, 'out/cli'), { recursive: true });
  writeFileSync(join(resources, 'app/package.json'), JSON.stringify({ name: 'serra', version }));
  mkdirSync(join(resources, 'app/templates'), { recursive: true });
  writeFileSync(join(resources, 'app/templates/brief.md'), 'brief');
  mkdirSync(join(resources, 'app/node_modules/fixture-dep'), { recursive: true });
  writeFileSync(join(resources, 'app/node_modules/fixture-dep/package.json'), JSON.stringify({ name: 'fixture-dep', main: 'index.js' }));
  writeFileSync(join(resources, 'app/node_modules/fixture-dep/index.js'), `module.exports = 'fixture-dep ${version}';\n`);
  writeFileSync(cliBundle(appDir), [
    "import dep from 'fixture-dep';",
    'console.log(JSON.stringify({ args: process.argv.slice(2), desktop: process.env.SERRA_DESKTOP ?? null, asNode: process.env.ELECTRON_RUN_AS_NODE ?? null, dep, bundle: new URL(import.meta.url).pathname }));',
  ].join('\n'));
  const source = join(resources, 'release-source');
  for (const folder of ['src', 'templates', 'examples']) mkdirSync(join(source, folder), { recursive: true });
  for (const file of ['package.json', 'pnpm-lock.yaml', 'tsconfig.json']) writeFileSync(join(source, file), '{}');
  return appDir;
};

const fixture = (t: TestContext) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'serra-appimage-cli-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const profiles = join(home, '.local/share/serra');
  mkdirSync(profiles, { recursive: true });
  const run = (...args: string[]) => JSON.parse(execFileSync(join(home, '.local/bin/serra'), args, { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } })) as Record<string, unknown>;
  const install = async (mount: string, version: string, refresh = false) => {
    const options = {
      home, executable: join(base, mount, 'serra'), appDir: appImage(base, mount, version), loginPath: async () => null, platform: 'linux',
      copy: { root: profiles, version, findNode: async () => process.execPath },
    };
    return refresh ? refreshCli(options) : installCli(options);
  };
  return { base, home, profiles, run, install, copies: () => readdirSync(join(profiles, 'cli')).sort() };
};

test('from an AppImage, serra runs a copy of the app on the computer’s Node, which still works once the mount is gone', async (t) => {
  const f = fixture(t);
  await f.install('.mount_SerraAb12cd', '0.1.0-alpha.13');
  const wrapper = readFileSync(join(f.home, '.local/bin/serra'), 'utf8');
  assert.doesNotMatch(wrapper, /\.mount_|ELECTRON_RUN_AS_NODE/);
  assert.match(wrapper, /^#!\/bin\/sh\n# Serra CLI, written by the Serra app/);
  // The AppImage quits and its mount goes away.
  rmSync(join(f.base, '.mount_SerraAb12cd'), { recursive: true });
  const copy = join(f.profiles, 'cli/0.1.0-alpha.13');
  assert.deepEqual(f.run('status', '--json', 'two words'), {
    args: ['status', '--json', 'two words'], desktop: '1', asNode: null, dep: 'fixture-dep 0.1.0-alpha.13', bundle: join(copy, 'app/app/out/cli/serra.mjs'),
  });
  // The command's code folder has templates/, and `serra prepare` finds the bot's code beside it.
  assert.ok(existsSync(join(copy, 'app/templates/brief.md')));
  assert.equal(releaseSourceRoot(join(copy, 'app')), join(copy, 'release-source'));
});

test('after an update the copy follows the app’s version, keeping the one before it and no older', async (t) => {
  const f = fixture(t);
  // Nothing installed from the app: an update writes nothing.
  assert.equal(await f.install('.mount_SerraAb12cd', '0.1.0-alpha.13', true), false);
  assert.equal(existsSync(join(f.profiles, 'cli')), false);
  await f.install('.mount_SerraAb12cd', '0.1.0-alpha.13');
  assert.equal(await f.install('.mount_SerraEf34gh', '0.1.0-alpha.13', true), false, 'the same version: nothing to do');
  assert.equal(await f.install('.mount_SerraEf34gh', '0.1.0-alpha.14', true), true);
  assert.equal(f.run().dep, 'fixture-dep 0.1.0-alpha.14');
  assert.deepEqual(f.copies(), ['0.1.0-alpha.13', '0.1.0-alpha.14']);
  assert.equal(await f.install('.mount_SerraIj56kl', '0.1.0-alpha.15', true), true);
  assert.equal(f.run().dep, 'fixture-dep 0.1.0-alpha.15');
  assert.deepEqual(f.copies(), ['0.1.0-alpha.14', '0.1.0-alpha.15']);
});

test('the wrapper runs the app’s executable on a Mac exactly as before, and says it is a desktop on Linux', async (t) => {
  const f = fixture(t);
  const appDir = appImage(f.base, 'Serra.app', '0.1.0');
  const wrapper = async (platform: string) => {
    await installCli({ home: f.home, executable: '/Applications/Serra.app/Contents/MacOS/Serra', appDir, loginPath: async () => null, platform });
    return readFileSync(join(f.home, '.local/bin/serra'), 'utf8');
  };
  const bundle = `'${cliBundle(appDir)}'`;
  assert.equal(await wrapper('darwin'),
    `#!/bin/sh\n# Serra CLI, written by the Serra app (Settings › Command line)\nELECTRON_RUN_AS_NODE=1 exec '/Applications/Serra.app/Contents/MacOS/Serra' ${bundle} "$@"\n`);
  assert.equal(await wrapper('linux'),
    `#!/bin/sh\n# Serra CLI, written by the Serra app (Settings › Command line)\nSERRA_DESKTOP=1 ELECTRON_RUN_AS_NODE=1 exec '/Applications/Serra.app/Contents/MacOS/Serra' ${bundle} "$@"\n`);
});
