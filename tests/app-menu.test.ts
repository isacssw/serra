// The Linux AppImage's applications menu entry: where it goes, its text (the Desktop Entry spec's quoting), Add and
// Remove on disk, the first launch's single offer, and that a Mac has none of it.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appMenu } from '../app/main/app-menu.ts';
import { appImageOf, appMenuPaths, appMenuState, dataHome, DESKTOP_ID, desktopEntry, execArgument } from '../app/main/app-menu.logic.ts';
import { appHandlers, type HostContext } from '../app/main/host.ts';
import { memoryPrefs } from '../app/main/prefs.ts';
import { appMenuRow, showsAppMenuOffer } from '../app/renderer/screens/settings/app-menu.logic.ts';
import type { AppMenuState } from '../src/api.ts';
import { codeRoot } from '../src/config.ts';

const IMAGE = '/home/you/Applications/Serra-0.1.0-x86_64.AppImage';
const ICON = '/home/you/.local/share/icons/hicolor/512x512/apps/dev.serra.app.png';
const FRESH: AppMenuState = { available: true, installed: false, stale: false, offer: true };

test('the entry is named and matched to the window by package.json’s desktopName, as the AppImage’s own entry is', () => {
  const pkg = JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')) as { desktopName: string };
  assert.equal(`${DESKTOP_ID}.desktop`, pkg.desktopName);
  assert.match(desktopEntry({ appImage: IMAGE, icon: ICON }), new RegExp(`^StartupWMClass=${pkg.desktopName.replace(/\.desktop$/, '').replaceAll('.', '\\.')}$`, 'm'));
});

test('the entry and its icon go under $XDG_DATA_HOME, or ~/.local/share when it is unset or relative', () => {
  assert.equal(dataHome({}, '/home/you'), '/home/you/.local/share');
  assert.equal(dataHome({ XDG_DATA_HOME: '/data/you/' }, '/home/you'), '/data/you');
  assert.equal(dataHome({ XDG_DATA_HOME: 'relative/share' }, '/home/you'), '/home/you/.local/share', 'the spec says to ignore a relative path');
  assert.equal(dataHome({ XDG_DATA_HOME: '' }, '/home/you'), '/home/you/.local/share');
  assert.deepEqual(appMenuPaths('/home/you/.local/share'), {
    applications: '/home/you/.local/share/applications',
    desktopFile: '/home/you/.local/share/applications/dev.serra.app.desktop',
    icon: ICON,
  });
});

test('only an AppImage on Linux offers it: never macOS, never a launch without APPIMAGE', () => {
  assert.equal(appImageOf('linux', { APPIMAGE: IMAGE }), IMAGE);
  assert.equal(appImageOf('darwin', { APPIMAGE: IMAGE }), null);
  assert.equal(appImageOf('linux', {}), null);
  assert.equal(appImageOf('linux', { APPIMAGE: 'Serra.AppImage' }), null, 'a relative path is no file the desktop can open');
});

test('the entry opens the AppImage, quoted per the Desktop Entry spec, under Development', () => {
  assert.equal(desktopEntry({ appImage: IMAGE, icon: ICON }), [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Serra',
    'Comment=Turns chat requests into coding agent threads',
    `Exec="${IMAGE}"`,
    `TryExec=${IMAGE}`,
    `Icon=${ICON}`,
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=dev.serra.app',
    '',
  ].join('\n'));
  assert.equal(execArgument('/home/you/My Apps/Serra.AppImage'), '"/home/you/My Apps/Serra.AppImage"');
  assert.equal(execArgument('/home/you/$HOME/"x"/`y`'), String.raw`"/home/you/\\$HOME/\\"x\\"/\\` + '`' + String.raw`y\\` + '`"');
  // A literal backslash takes four: one for the quoting, doubled again as any string value's.
  assert.equal(execArgument(String.raw`/home/you/a\b`), String.raw`"/home/you/a\\\\b"`);
  assert.equal(execArgument('/home/you/100%/Serra.AppImage'), '"/home/you/100%%/Serra.AppImage"', 'not a field code');
  assert.equal(desktopEntry({ appImage: String.raw`/home/you/a\b`, icon: ICON }).split('\n')[5], String.raw`TryExec=/home/you/a\\b`);
  assert.throws(() => desktopEntry({ appImage: '/home/you/a\nExec=evil', icon: ICON }), /control character/);
});

test('the row and the offer follow the entry on disk; the offer shows once, and never once the entry is there', () => {
  assert.deepEqual(appMenuState({ appImage: null, entry: 'anything', offered: false }), { available: false, installed: false, stale: false, offer: false });
  assert.deepEqual(appMenuState({ appImage: IMAGE, entry: null, offered: false }), FRESH);
  assert.deepEqual(appMenuState({ appImage: IMAGE, entry: null, offered: true }), { ...FRESH, offer: false });
  const entry = desktopEntry({ appImage: IMAGE, icon: ICON });
  assert.deepEqual(appMenuState({ appImage: IMAGE, entry, offered: false }), { available: true, installed: true, stale: false, offer: false });
  // The AppImage was moved: the old entry opens nothing, so Add again points it here.
  assert.deepEqual(appMenuState({ appImage: '/home/you/Downloads/Serra.AppImage', entry, offered: true }), { available: true, installed: true, stale: true, offer: false });
});

const temp = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-app-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('Add writes the entry and the icon and refreshes the folder; Remove deletes both', async (t) => {
  const dir = temp(t);
  const refreshed: string[] = [];
  const menu = appMenu({
    appImage: IMAGE, dataHome: join(dir, 'share'), iconPng: () => Buffer.from('png'), offeredFile: join(dir, 'config/app-menu-offered'),
    refresh: async (folder) => { refreshed.push(folder); },
  });
  assert.deepEqual(menu.state(), FRESH);
  assert.deepEqual(await menu.add(), { available: true, installed: true, stale: false, offer: false });
  const { desktopFile, icon, applications } = appMenuPaths(join(dir, 'share'));
  assert.equal(readFileSync(desktopFile, 'utf8'), desktopEntry({ appImage: IMAGE, icon }));
  assert.equal(readFileSync(icon, 'utf8'), 'png');
  assert.equal(statSync(desktopFile).mode & 0o777, 0o644, 'readable by the desktop, as entries are');
  assert.deepEqual(refreshed, [applications]);
  assert.deepEqual(await menu.remove(), FRESH);
  assert.ok(!existsSync(desktopFile) && !existsSync(icon));
  assert.deepEqual(refreshed, [applications, applications]);
  menu.offered();
  assert.equal(menu.state().offer, false, 'offered once, never again');
});

test('without update-desktop-database on the computer, Add still works', async (t) => {
  const dir = temp(t);
  const path = process.env.PATH;
  process.env.PATH = join(dir, 'empty');
  t.after(() => { process.env.PATH = path; });
  const menu = appMenu({ appImage: IMAGE, dataHome: dir, iconPng: () => Buffer.from('png'), offeredFile: join(dir, 'offered') });
  assert.equal((await menu.add()).installed, true);
});

const host = (extra: Partial<HostContext> = {}): HostContext => ({
  prefs: memoryPrefs(),
  runtime: { version: '0.1.0', electron: '45.4.1', node: '24.0.0', platform: 'darwin' },
  profileDirOrNull: () => null,
  profileDir: () => { throw new Error('no profile'); },
  openExternal: async () => {},
  openPath: async () => {},
  ...extra,
});

test('on a Mac the app answers “unavailable”, and Add and Remove refuse', async () => {
  const handlers = appHandlers(host());
  assert.deepEqual(await handlers.appMenu(), { available: false, installed: false, stale: false, offer: false });
  await assert.rejects(async () => handlers.addToAppMenu(), /AppImage on Linux/);
  await assert.rejects(async () => handlers.removeFromAppMenu(), /AppImage on Linux/);
  await handlers.appMenuOffered();
});

test('the bridge reaches the AppImage’s entry', async (t) => {
  const dir = temp(t);
  const menu = appMenu({ appImage: IMAGE, dataHome: dir, iconPng: () => Buffer.from('png'), offeredFile: join(dir, 'offered'), refresh: async () => {} });
  const handlers = appHandlers(host({ appMenu: menu }));
  assert.equal((await handlers.addToAppMenu()).installed, true);
  assert.equal((await handlers.appMenu()).installed, true);
  assert.equal((await handlers.removeFromAppMenu()).installed, false);
  await handlers.appMenuOffered();
  assert.equal((await handlers.appMenu()).offer, false);
});

test('Settings shows no Applications menu row and no notice on a Mac, whatever main says', () => {
  assert.equal(appMenuRow('darwin', FRESH), null);
  assert.equal(appMenuRow('darwin', { ...FRESH, installed: true }), null);
  assert.equal(showsAppMenuOffer('darwin', FRESH, '/jobs/needs-you'), false);
  assert.equal(appMenuRow('linux', null), null, 'nothing until main answers');
  assert.equal(appMenuRow('linux', { ...FRESH, available: false }), null, 'Linux, not from an AppImage');
});

test('on a Linux AppImage the row offers Add, then Remove, and Add again for a moved AppImage; the notice skips setup', () => {
  assert.deepEqual(appMenuRow('linux', FRESH), { description: 'Open Serra from your desktop’s applications menu, like any other app.', add: 'Add', remove: false });
  assert.deepEqual(appMenuRow('linux', { ...FRESH, installed: true, offer: false }), { description: 'Serra is in your desktop’s applications menu.', add: null, remove: true });
  assert.equal(appMenuRow('linux', { ...FRESH, installed: true, stale: true })?.add, 'Add again');
  assert.equal(showsAppMenuOffer('linux', FRESH, '/jobs/needs-you'), true);
  assert.equal(showsAppMenuOffer('linux', FRESH, '/setup/welcome'), false);
  assert.equal(showsAppMenuOffer('linux', { ...FRESH, offer: false }, '/jobs/needs-you'), false);
});
