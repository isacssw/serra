// In-app updates for the Linux AppImage: which file a release offers each system, whether the AppImage can replace
// itself, the check of a downloaded AppImage, and the Linux swap script run for real. Also proves Macs are unaffected:
// alpha.12's own picking still finds the same .dmg in a release that lists the AppImages, and the Mac swap script is
// the one main ships.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appImageInstallPlan, createAppUpdater, LINUX_SWAP_SCRIPT, stageAppImage, SWAP_SCRIPT } from '../app/main/app-updater.ts';
import { assetFor, pickUpdate, type GithubRelease } from '../src/app-updates.ts';
import { appCard } from '../app/renderer/screens/updates.logic.ts';
import { sidebarUpdateView } from '../app/renderer/shell/update.logic.ts';
import { platformWords } from '../app/renderer/platform.logic.ts';
import * as alpha12 from './fixtures/alpha12-updates.ts';

const temp = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-linux-updates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const asset = (name: string) => ({ name, browser_download_url: `https://example.test/${name}`, size: 100 });

/** A release as the next one will be published: the Mac .dmg, both AppImages and one SHA256SUMS. */
const withLinux = (tag: string): GithubRelease => {
  const version = tag.slice(1);
  return {
    tag_name: tag, name: `Serra ${tag}`, body: 'Notes', draft: false, prerelease: tag.includes('-'), published_at: '2026-12-04T10:00:00Z',
    html_url: `https://github.com/acme/serra/releases/tag/${tag}`,
    assets: [asset(`Serra-${version}-arm64.dmg`), asset(`Serra-${version}-x86_64.AppImage`), asset(`Serra-${version}-arm64.AppImage`), asset('SHA256SUMS')],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Which file each system gets
// ---------------------------------------------------------------------------------------------------------------

test('each system and architecture gets its own file from a release, and never another system\'s', () => {
  const { assets } = withLinux('v0.1.0-alpha.13');
  const name = (platform: string, arch: string) => assetFor(assets, platform, arch)?.name ?? null;
  assert.equal(name('darwin', 'arm64'), 'Serra-0.1.0-alpha.13-arm64.dmg');
  assert.equal(name('darwin', 'x64'), null, 'no Intel .dmg in this release, and never an AppImage');
  assert.equal(name('linux', 'x64'), 'Serra-0.1.0-alpha.13-x86_64.AppImage');
  assert.equal(name('linux', 'arm64'), 'Serra-0.1.0-alpha.13-arm64.AppImage');
  assert.equal(name('linux', 'ia32'), null);
  assert.equal(name('win32', 'x64'), null);
  // A release with only the Mac's files has no build for Linux.
  const macOnly = [asset('Serra-0.1.0-alpha.13-arm64.dmg'), asset('Serra-0.1.0-alpha.13.dmg'), asset('SHA256SUMS')];
  assert.equal(assetFor(macOnly, 'linux', 'arm64'), null);
  assert.equal(assetFor(macOnly, 'linux', 'x64'), null);
});

test('a Linux arm64 app is offered the arm64 AppImage, never the Mac arm64 .dmg; with no AppImage it has no build', () => {
  const pick = pickUpdate([withLinux('v0.1.0-alpha.13')], { current: '0.1.0-alpha.12', arch: 'arm64', prereleases: true, platform: 'linux' });
  assert.ok(pick.kind === 'available');
  assert.equal(pick.release.dmg.name, 'Serra-0.1.0-alpha.13-arm64.AppImage');
  assert.equal(pick.release.dmg.url, 'https://example.test/Serra-0.1.0-alpha.13-arm64.AppImage');
  const x64 = pickUpdate([withLinux('v0.1.0-alpha.13')], { current: '0.1.0-alpha.12', arch: 'x64', prereleases: true, platform: 'linux' });
  assert.ok(x64.kind === 'available' && x64.release.dmg.name === 'Serra-0.1.0-alpha.13-x86_64.AppImage');
  const macOnly = { ...withLinux('v0.1.0-alpha.13'), assets: [asset('Serra-0.1.0-alpha.13-arm64.dmg'), asset('SHA256SUMS')] };
  assert.deepEqual(pickUpdate([macOnly], { current: '0.1.0-alpha.12', arch: 'arm64', prereleases: true, platform: 'linux' }), {
    kind: 'no-build', version: '0.1.0-alpha.13', url: macOnly.html_url, reason: 'arch',
  });
});

test('a Mac picks the same .dmg as before from a release with the AppImages: today\'s code and alpha.12\'s own', () => {
  const releases = [withLinux('v0.1.0-alpha.13'), withLinux('v0.1.0-alpha.12')];
  const options = { current: '0.1.0-alpha.12', arch: 'arm64', prereleases: true };
  const installed = alpha12.pickUpdate(releases, options);
  assert.ok(installed.kind === 'available');
  assert.equal(installed.release.dmg.name, 'Serra-0.1.0-alpha.13-arm64.dmg', 'alpha.12, as installed on Macs today');
  assert.equal(alpha12.dmgFor(releases[0]!.assets, 'arm64')?.name, 'Serra-0.1.0-alpha.13-arm64.dmg');
  // Today's code gives the Mac the very same answer, with and without naming the platform.
  assert.deepEqual(pickUpdate(releases, options), installed);
  assert.deepEqual(pickUpdate(releases, { ...options, platform: 'darwin' }), installed);
  // And an Intel Mac on alpha.12 still sees no build for it, as before.
  assert.deepEqual(pickUpdate(releases, { ...options, arch: 'x64' }), alpha12.pickUpdate(releases, { ...options, arch: 'x64' }));
  const offered: alpha12.AppRelease = installed.release;
  assert.equal(offered.sums.url, 'https://example.test/SHA256SUMS');
  assert.equal(alpha12.compareVersions('0.1.0-alpha.13', '0.1.0-alpha.12'), 1);
  assert.ok(alpha12.parseVersion('0.1.0-alpha.13') && alpha12.isPrerelease('0.1.0-alpha.13'));
});

test('the Mac swap script is byte for byte the one main ships', () => {
  assert.equal(SWAP_SCRIPT, readFileSync(new URL('./fixtures/swap-script-macos.sh', import.meta.url), 'utf8'));
  assert.equal(sha(SWAP_SCRIPT), '3559427609922fe42a9a6a5bdcf42703d7cc369240f60817b44207a0f6be9250');
  assert.notEqual(LINUX_SWAP_SCRIPT, SWAP_SCRIPT);
});

// ---------------------------------------------------------------------------------------------------------------
// Whether the AppImage can replace itself, and what the screen says
// ---------------------------------------------------------------------------------------------------------------

test('the AppImage replaces itself only when it and its folder are writable, and not without $APPIMAGE', () => {
  const file = '/home/you/Applications/Serra-0.1.0-alpha.12-x86_64.AppImage';
  assert.deepEqual(appImageInstallPlan(file, () => true), { kind: 'replace' });
  assert.deepEqual(appImageInstallPlan(file, (path) => path !== '/home/you/Applications'), {
    kind: 'installer', reason: "Serra can't write to /home/you/Applications, so it can't replace itself.", folder: '/home/you/Applications',
  });
  assert.deepEqual(appImageInstallPlan(file, (path) => path !== file), {
    kind: 'installer', reason: "Serra can't write to /home/you/Applications, so it can't replace itself.", folder: '/home/you/Applications',
  });
  assert.deepEqual(appImageInstallPlan(null, () => true), { kind: 'installer', reason: "This copy of Serra can't replace itself.", folder: '' });
});

test('on Linux the Updates screen and the sidebar offer the download, never a disk image or Applications; the Mac\'s words stay', () => {
  const release = { version: '0.1.0-alpha.13', prerelease: true, notes: '', publishedAt: null, url: 'https://github.com/acme/serra/releases/tag/v0.1.0-alpha.13', dmg: { name: 'Serra-0.1.0-alpha.13-x86_64.AppImage', url: 'u', size: 1 }, sums: { url: 'u' } };
  const base = { current: '0.1.0-alpha.12', prereleases: { on: true, choice: null, byDefault: true }, updatedFrom: null };
  const linux = platformWords('linux');
  const readOnly = appCard({ ...base, state: 'ready', release, install: { kind: 'installer', reason: "Serra can't write to /opt/serra, so it can't replace itself.", folder: '/opt/serra' } }, new Date(), linux);
  assert.equal(readOnly.body, "Serra can't write to /opt/serra, so it can't replace itself. Show the download, quit Serra, then move the new AppImage into /opt/serra, replacing the old one.");
  assert.deepEqual(readOnly.primary, { action: 'openInstaller', label: 'Show download' });
  assert.equal(readOnly.link, release.url, 'the release page is linked');
  const noAppImage = appCard({ ...base, state: 'ready', release, install: { kind: 'installer', reason: "This copy of Serra can't replace itself.", folder: '' } }, new Date(), linux);
  assert.equal(noAppImage.body, "This copy of Serra can't replace itself. Show the download, quit Serra, then move the new AppImage to where you keep Serra, replacing the old one.");
  assert.equal(noAppImage.link, release.url);
  for (const card of [readOnly, noAppImage]) assert.doesNotMatch(`${card.title} ${card.body}`, /disk image|Applications|drag|installer|\bMac\b|Finder/);
  const replace = appCard({ ...base, state: 'ready', release, install: { kind: 'replace' } }, new Date(), linux);
  assert.equal(replace.body, 'Serra closes, installs the new version and opens again.');
  const sidebar = sidebarUpdateView({ ...base, state: 'ready', release, install: { kind: 'installer', reason: 'r', folder: '' } }, linux);
  assert.equal(sidebar?.kind === 'ready' ? sidebar.actionLabel : null, 'Show download');
  // The Mac keeps its words.
  const mac = appCard({ ...base, state: 'ready', release, install: { kind: 'installer', reason: 'Serra needs an administrator to replace itself in Applications.', folder: 'Applications' } }, new Date());
  assert.equal(mac.body, 'Serra needs an administrator to replace itself in Applications. Open the installer, quit Serra, then drag it into Applications, replacing the old copy.');
  assert.deepEqual(mac.primary, { action: 'openInstaller', label: 'Open installer' });
  assert.equal(mac.link, null);
  const macSidebar = sidebarUpdateView({ ...base, state: 'ready', release, install: { kind: 'installer', reason: 'r', folder: 'Applications' } });
  assert.equal(macSidebar?.kind === 'ready' ? macSidebar.actionLabel : null, 'Open installer');
});

// ---------------------------------------------------------------------------------------------------------------
// Checking a downloaded AppImage
// ---------------------------------------------------------------------------------------------------------------

/**
 * A stand-in AppImage: `--appimage-extract <path>` writes its package.json under `squashfs-root/` in the current folder,
 * as the AppImage runtime does; started otherwise, it runs `body`.
 */
const fakeAppImage = (pkg: object, body = 'exit 0'): string => `#!/bin/bash
if [ "\${1:-}" = "--appimage-extract" ]; then
  mkdir -p "squashfs-root/$(dirname "$2")"
  printf '%s' '${JSON.stringify(pkg)}' > "squashfs-root/$2"
  exit 0
fi
${body}
`;

test('a downloaded AppImage is made runnable, then read without starting it: another app or version is refused', async (t) => {
  const dir = temp(t);
  const file = join(dir, 'Serra-0.1.0-alpha.13-x86_64.AppImage');
  writeFileSync(file, fakeAppImage({ name: 'serra', version: '0.1.0-alpha.13' }, 'touch "$(dirname "$0")/it-ran"'), { mode: 0o600 });
  assert.equal(await stageAppImage(file, { version: '0.1.0-alpha.13' }, file), file);
  assert.equal(statSync(file).mode & 0o777, 0o755);
  assert.equal(existsSync(join(dir, 'it-ran')), false, 'only extracted, never started');
  await assert.rejects(stageAppImage(file, { version: '0.1.0-alpha.14' }, file), /^Error: The AppImage holds version 0\.1\.0-alpha\.13, not 0\.1\.0-alpha\.14\.$/);
  writeFileSync(file, fakeAppImage({ name: 'other', version: '0.1.0-alpha.13' }));
  await assert.rejects(stageAppImage(file, { version: '0.1.0-alpha.13' }, file), /The AppImage holds other, not Serra\./);
  writeFileSync(file, '#!/bin/bash\nexit 0\n');
  await assert.rejects(stageAppImage(file, { version: '0.1.0-alpha.13' }, file), /no readable resources\/app\/package\.json/);
  writeFileSync(file, '#!/bin/bash\necho "not an AppImage" >&2\nexit 1\n');
  await assert.rejects(stageAppImage(file, { version: '0.1.0-alpha.13' }, file), /The AppImage couldn't be read: not an AppImage/);
  // The reader can be swapped, as the version check doesn't depend on how the file is read.
  await assert.rejects(stageAppImage(file, { version: '0.1.0-alpha.13' }, file, async () => ({ name: 'serra', version: '0.1.0-alpha.12' })), /holds version 0\.1\.0-alpha\.12/);
});

/** A local HTTP server: `routes` maps a path to its body. */
const serve = async (t: TestContext, routes: Record<string, string>): Promise<string> => {
  const server = createServer((request, response) => {
    const route = routes[request.url ?? ''];
    if (route === undefined) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'content-length': Buffer.byteLength(route) });
    response.end(route);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
};

test('on Linux: check, download, verify the AppImage and restart: the Linux swap script gets the AppImage to swap in', async (t) => {
  const dir = temp(t);
  const name = 'Serra-0.1.0-alpha.13-x86_64.AppImage';
  const good = fakeAppImage({ name: 'serra', version: '0.1.0-alpha.13' });
  const base = await serve(t, { '/appimage': good, '/SHA256SUMS': `${sha('x')}  Serra-0.1.0-alpha.13-arm64.dmg\n${sha(good)}  ${name}\n` });
  const release = withLinux('v0.1.0-alpha.13');
  release.assets = release.assets.map((entry) => entry.name === name ? { ...entry, browser_download_url: `${base}/appimage`, size: good.length }
    : entry.name === 'SHA256SUMS' ? { ...entry, browser_download_url: `${base}/SHA256SUMS` } : entry);
  const target = join(dir, 'Applications/Serra.AppImage');
  mkdirSync(join(dir, 'Applications'));
  writeFileSync(target, 'the old AppImage');
  const calls: string[] = [];
  const updater = createAppUpdater({
    current: '0.1.0-alpha.12', arch: 'x64', platform: 'linux', unavailable: null, dir: join(dir, 'updates'),
    fetch: async (url, init) => url === 'feed' ? new Response(JSON.stringify([release])) : fetch(url, init),
    feedUrl: 'feed', bundlePath: target, getChoice: () => null, setChoice: () => {},
    launchSwap: (script, args) => {
      assert.equal(readFileSync(script, 'utf8'), LINUX_SWAP_SCRIPT);
      calls.push(`swap ${args.slice(1, 3).map((path) => path.split('/').slice(-2).join('/')).join(' ')} ${args.slice(5).join(' ')}`);
    },
    relaunchArgs: ['--profile', '/home/you/bot'],
    quit: () => { calls.push('quit'); }, openPath: async () => {},
  });
  const checked = await updater.check();
  assert.ok(checked.state === 'available' && checked.release.dmg.name === name);
  updater.download();
  for (let i = 0; i < 300 && ['downloading', 'verifying'].includes(updater.view().state); i++) await new Promise((done) => setTimeout(done, 10));
  const ready = updater.view();
  assert.ok(ready.state === 'ready', JSON.stringify(ready));
  assert.deepEqual(ready.install, { kind: 'replace' }, 'a writable AppImage replaces itself');
  const staged = join(dir, 'updates/0.1.0-alpha.13', name);
  assert.equal(statSync(staged).mode & 0o777, 0o755);
  updater.install();
  assert.deepEqual(calls, [`swap Applications/Serra.AppImage 0.1.0-alpha.13/${name} 0.1.0-alpha.13 --profile /home/you/bot`, 'quit']);
});

test('on Linux the installer plan shows the verified AppImage in the file manager, and never opens it', async (t) => {
  const dir = temp(t);
  const release = { version: '0.1.0-alpha.13', prerelease: true, notes: '', publishedAt: null, url: 'r', dmg: { name: 'Serra-0.1.0-alpha.13-x86_64.AppImage', url: 'u', size: 1 }, sums: { url: 's' } };
  const file = join(dir, 'updates/0.1.0-alpha.13', release.dmg.name);
  mkdirSync(join(dir, 'updates/0.1.0-alpha.13'), { recursive: true });
  writeFileSync(file, 'verified');
  // Serra couldn't replace itself last time: the download is kept and offered.
  writeFileSync(join(dir, 'updates/swap.log'), "couldn't move the old app aside\n");
  writeFileSync(join(dir, 'updates/pending.json'), JSON.stringify({ from: '0.1.0-alpha.12', to: '0.1.0-alpha.13', target: '/opt/serra/Serra.AppImage', release }));
  const calls: string[] = [];
  const updater = createAppUpdater({
    current: '0.1.0-alpha.12', arch: 'x64', platform: 'linux', unavailable: null, dir: join(dir, 'updates'), fetch: async () => new Response('[]'),
    feedUrl: 'feed', bundlePath: '/opt/serra/Serra.AppImage', getChoice: () => null, setChoice: () => {}, quit: () => {},
    openPath: async (path) => { calls.push(`open ${path}`); }, reveal: (path) => { calls.push(`reveal ${path}`); },
  });
  const view = updater.view();
  assert.ok(view.state === 'ready' && view.install.kind === 'installer' && view.install.folder === '/opt/serra');
  await updater.openInstaller();
  assert.deepEqual(calls, [`reveal ${file}`]);
});

test('on Linux a version that did not start is named for this computer', (t) => {
  const dir = temp(t);
  mkdirSync(join(dir, 'updates'));
  writeFileSync(join(dir, 'updates/swap.log'), "Fri swap: the new version didn't start; restoring the old one\n");
  writeFileSync(join(dir, 'updates/pending.json'), JSON.stringify({ from: '0.1.0-alpha.12', to: '0.1.0-alpha.13', target: '/home/you/Serra.AppImage' }));
  const updater = createAppUpdater({
    current: '0.1.0-alpha.12', arch: 'x64', platform: 'linux', unavailable: null, dir: join(dir, 'updates'), fetch: async () => new Response('[]'),
    feedUrl: 'feed', bundlePath: '/home/you/Serra.AppImage', getChoice: () => null, setChoice: () => {}, quit: () => {}, openPath: async () => {},
  });
  const view = updater.view();
  assert.equal(view.state === 'error' ? view.message : '', "Serra 0.1.0-alpha.13 didn't start on this computer, so Serra put 0.1.0-alpha.12 back. It isn't offered again; a newer version will be.");
});

// ---------------------------------------------------------------------------------------------------------------
// The Linux swap script, run for real (it needs setsid, so Linux only)
// ---------------------------------------------------------------------------------------------------------------

const linuxOnly = { skip: process.platform !== 'linux' ? 'the Linux swap script needs setsid' : false };

/** Runs the swap script as Serra would, after a process that already exited, with an AppImage's variables set. */
const runSwap = async (dir: string, { newBody, oldBody }: { newBody: string; oldBody: string }) => {
  const updates = join(dir, 'updates');
  mkdirSync(join(updates, '0.1.0-alpha.13'), { recursive: true });
  const target = join(dir, 'Applications/Serra.AppImage');
  mkdirSync(join(dir, 'Applications'), { recursive: true });
  writeFileSync(target, fakeAppImage({ name: 'serra', version: '0.1.0-alpha.12' }, oldBody), { mode: 0o755 });
  const staged = join(updates, '0.1.0-alpha.13/Serra-0.1.0-alpha.13-x86_64.AppImage');
  writeFileSync(staged, fakeAppImage({ name: 'serra', version: '0.1.0-alpha.13' }, newBody), { mode: 0o755 });
  const script = join(updates, 'swap.sh');
  writeFileSync(script, LINUX_SWAP_SCRIPT, { mode: 0o700 });
  const gone = spawnSync('true').pid;
  const mount = '/tmp/.mount_SerraAbCdEf';
  const child = spawn('/bin/bash', [script, String(gone), target, staged, join(updates, 'swap.log'), join(updates, 'started'), '0.1.0-alpha.13', '--profile', '/home/you/my bot'], {
    // fd 5 stands for a socket the old app left open without close-on-exec.
    stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'pipe'],
    env: {
      HOME: dir, APPDIR: mount, APPIMAGE: target, ARGV0: 'Serra.AppImage', OWD: dir,
      PATH: `${mount}/usr/bin:${mount}:/usr/local/bin:/usr/bin:/bin`, LD_LIBRARY_PATH: `${mount}/usr/lib`,
      XDG_DATA_DIRS: `${mount}/usr/share/:/usr/local/share:/usr/share`, GSETTINGS_SCHEMA_DIR: `${mount}/usr/share/glib-2.0/schemas`,
    },
  });
  const code = await new Promise<number | null>((done) => child.on('exit', done));
  const log = readFileSync(join(updates, 'swap.log'), 'utf8').trimEnd().split('\n');
  return { code, target, staged, updates, log };
};

const waitFor = async (path: string): Promise<boolean> => {
  for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise((done) => setTimeout(done, 50));
  return existsSync(path);
};

test('Linux swap: the new AppImage takes the old one\'s place and starts clean, with Serra\'s arguments; the old copy goes', linuxOnly, async (t) => {
  const dir = temp(t);
  const out = join(dir, 'out');
  mkdirSync(out);
  const newBody = `env > "${out}/env"; printf '%s\\n' "$@" > "${out}/args"; ps -o pgid= -p $$ | tr -d ' ' > "${out}/pgid"; echo $$ > "${out}/pid"; [ -e /proc/$$/fd/5 ] && touch "${out}/fd5"
printf '0.1.0-alpha.13' > "${dir}/updates/started"`;
  const run = await runSwap(dir, { newBody, oldBody: `touch "${out}/old-ran"` });
  assert.equal(run.code, 0, run.log.join('\n'));
  assert.match(run.log.at(-1)!, /swap: the new version started$/);
  assert.match(readFileSync(run.target, 'utf8'), /"version":"0\.1\.0-alpha\.13"/);
  assert.equal(existsSync(`${run.target}.previous`), false, 'the old copy is removed once the new one started');
  assert.equal(existsSync(run.staged), false);
  assert.equal(existsSync(join(run.updates, 'started')), false);
  assert.equal(existsSync(join(out, 'old-ran')), false);
  assert.deepEqual(readFileSync(join(out, 'args'), 'utf8').trimEnd().split('\n'), ['--profile', '/home/you/my bot']);
  assert.equal(readFileSync(join(out, 'pgid'), 'utf8').trim(), readFileSync(join(out, 'pid'), 'utf8').trim(), 'started in its own process group');
  assert.equal(existsSync(join(out, 'fd5')), false, 'nothing the old app had open reaches the new one');
  const env = Object.fromEntries(readFileSync(join(out, 'env'), 'utf8').trimEnd().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  for (const name of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD', 'LD_LIBRARY_PATH', 'GSETTINGS_SCHEMA_DIR']) assert.equal(env[name], undefined, name);
  assert.equal(env.PATH, '/usr/local/bin:/usr/bin:/bin');
  assert.equal(env.XDG_DATA_DIRS, '/usr/local/share:/usr/share');
});

test('Linux swap: a new AppImage that exits at start is replaced by the old one, which opens again', linuxOnly, async (t) => {
  const dir = temp(t);
  const out = join(dir, 'out');
  mkdirSync(out);
  const run = await runSwap(dir, { newBody: 'exit 3', oldBody: `printf '%s\\n' "$@" > "${out}/old-args"` });
  assert.equal(run.code, 1);
  assert.match(run.log.at(-1)!, /swap: the new version didn't start; restoring the old one$/, 'the last line, which the old version reads');
  assert.match(readFileSync(run.target, 'utf8'), /"version":"0\.1\.0-alpha\.12"/);
  assert.equal(existsSync(`${run.target}.previous`), false);
  assert.equal(existsSync(`${run.target}.failed`), false);
  assert.ok(await waitFor(join(out, 'old-args')), 'the old version was started again');
  assert.deepEqual(readFileSync(join(out, 'old-args'), 'utf8').trimEnd().split('\n'), ['--profile', '/home/you/my bot']);
});
