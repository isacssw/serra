// The window's words per platform: a Mac reads exactly what it always has; Linux reads no Mac-only word.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppUpdateView } from '../src/app-updates.ts';
import type { SecretStatus } from '../src/contracts.ts';
import { catalogFor, CLI_CATALOG } from '../src/tool-catalog.ts';
import { moveTitle } from '../app/renderer/moves.logic.ts';
import { MAC, platformOf, platformWords } from '../app/renderer/platform.logic.ts';
import { sourceOptions } from '../app/renderer/screens/secrets.logic.ts';
import { appCard, botLine, homeOf } from '../app/renderer/screens/updates.logic.ts';
import { deviceLine, forgetToast } from '../app/renderer/servers.logic.ts';
import { EVE_DETAILS, eveDetails, eveSecretHint } from '../app/renderer/setup/eve.logic.ts';
import { createThemeStore, switchThemeAction } from '../app/renderer/theme.logic.ts';

const mac = platformWords('darwin');
const linux = platformWords('linux');
/** The words a Linux screen must never show. */
const MAC_ONLY = /\bKeychain\b|\bMac\b|\bmacOS\b|\bFinder\b|\blaunchd\b|⌘|menu bar|\bbrew\b|Homebrew/;

const now = new Date('2026-12-04T12:00:00Z');
const device = { id: 'd1', name: 'laptop', addedAt: '2026-12-01T12:00:00Z', lastUsed: '2026-12-04T11:00:00Z', thisMac: true };
const noBuild = { state: 'no-build', version: '0.1.0-alpha.13', url: 'https://example.com', reason: 'arch', checkedAt: '2026-12-04T11:58:00Z',
  current: '0.1.0-alpha.12', prereleases: { on: true, choice: null, byDefault: true }, updatedFrom: null } as AppUpdateView;
const stopped = { state: 'stopped', from: '0.1.0-alpha.12', to: null, downgrade: false } as const;
const store = createThemeStore({ apply: () => {}, save: async (theme) => theme });
const env: SecretStatus = { name: 'SLACK_BOT_TOKEN', source: { kind: 'env' }, set: true, verifiedAt: null, error: null };

test('the platform comes from the user agent: Macintosh is darwin, X11 Linux is linux', () => {
  assert.equal(platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Electron/45.4.1'), 'darwin');
  assert.equal(platformOf('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0.0.0 Electron/45.4.1'), 'linux');
  assert.equal(platformOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0'), 'win32');
  assert.equal(platformOf(''), 'linux');
  assert.equal(MAC, mac);
  assert.equal(platformWords('win32'), linux);
});

test('on a Mac every line reads as it did before Linux', () => {
  assert.deepEqual(moveTitle('Friday', 'this Mac', mac), { title: 'Move Friday back', button: 'Move Friday back' });
  assert.deepEqual(moveTitle('Friday', 't480', mac), { title: 'Move Friday to t480', button: 'Move Friday' });
  assert.equal(deviceLine(device, now, mac), 'this Mac');
  assert.equal(forgetToast('t480', false, mac), 't480 forgotten. On t480, run serra server devices revoke to remove this Mac.');
  assert.deepEqual(eveDetails(mac), [
    'Sent: each request, its follow-ups, and your answers to the agent’s questions and approvals.',
    'Sent: the knowledge index, with every request. Pages and files on this Mac aren’t.',
    'Stays here: your files, Slack tokens, meeting transcripts and your Vercel login.',
    'A bypass secret stays in your Keychain and goes only to eve on this Mac.',
    'To stop: remove it in Settings › Worker, then run vercel logout or rotate the secret in Vercel. What was sent stays in that project.',
  ]);
  assert.deepEqual(EVE_DETAILS, eveDetails(mac));
  assert.equal(eveSecretHint(mac), 'Stored in Keychain.');
  assert.equal(appCard(noBuild, now, mac).body, 'Serra 0.1.0-alpha.13 is out, but it has no build for this Mac yet.');
  assert.equal(botLine(stopped, mac)?.detail, 'Start it from the menu bar.');
  assert.equal(switchThemeAction(store, mac).argument?.hint, 'System follows macOS.');
  assert.deepEqual(sourceOptions(mac, 'env').map((option) => option.label), ['Keychain', '1Password', '.env file']);
  assert.deepEqual([mac.here, mac.Here, mac.tokenStore, mac.tokenKind], ['this Mac', 'This Mac', 'your Keychain', 'keychain']);
  // The screens' own defaults are the Mac's words.
  assert.deepEqual(moveTitle('Friday', 'this Mac'), moveTitle('Friday', 'this Mac', mac));
  assert.equal(botLine(stopped)?.detail, botLine(stopped, mac)?.detail);
  assert.equal(catalogFor('darwin'), CLI_CATALOG);
  assert.deepEqual(catalogFor('darwin').map((spec) => spec.install), [
    'brew install gh', 'npm i -g vercel', 'brew tap atlassian/homebrew-acli && brew install acli', 'brew install getsentry/tools/sentry-cli',
    'brew install --cask docker', 'brew install awscli', 'brew install --cask gcloud-cli', 'brew install azure-cli', 'brew install flyctl',
  ]);
});

test('on Linux no line names the Mac, the Keychain, the menu bar or Homebrew', () => {
  const title = moveTitle('Friday', 'this computer', linux);
  assert.deepEqual(title, { title: 'Move Friday back', button: 'Move Friday back' });
  assert.equal(deviceLine(device, now, linux), 'this computer');
  assert.equal(forgetToast('t480', false, linux), 't480 forgotten. On t480, run serra server devices revoke to remove this computer.');
  assert.equal(eveDetails(linux)[3], 'A bypass secret stays in 1Password and goes only to eve on this computer.');
  assert.equal(eveSecretHint(linux), 'A 1Password reference (op://…).');
  assert.equal(appCard(noBuild, now, linux).body, 'Serra 0.1.0-alpha.13 is out, but it has no build for this computer yet.');
  assert.equal(botLine(stopped, linux)?.detail, 'Start it from the tray.');
  assert.equal(switchThemeAction(store, linux).argument?.hint, 'System follows your desktop’s theme.');
  // No Keychain to pick, unless a token already points at one.
  assert.deepEqual(sourceOptions(linux, env.source.kind).map((option) => option.label), ['1Password', '.env file']);
  assert.deepEqual(sourceOptions(linux, 'keychain').map((option) => option.kind), ['keychain', '1password', 'env']);
  assert.equal(linux.tokenKind, 'env');
  const lines = [
    ...Object.values(title), deviceLine(device, now, linux), forgetToast('t480', false, linux), ...eveDetails(linux), eveSecretHint(linux),
    appCard(noBuild, now, linux).body, botLine(stopped, linux)?.detail ?? '', switchThemeAction(store, linux).argument?.hint ?? '',
    ...Object.values(linux).filter((value) => typeof value === 'string'),
    ...catalogFor('linux').flatMap((spec) => [spec.install, spec.docs]),
  ];
  for (const line of lines) assert.doesNotMatch(line, MAC_ONLY, line);
});

test('the Linux tool hints keep every tool, its command names and sign-in, and change only the install and docs', () => {
  const linuxCatalog = catalogFor('linux');
  assert.deepEqual(linuxCatalog.map((spec) => [spec.id, spec.bins, spec.login]), CLI_CATALOG.map((spec) => [spec.id, spec.bins, spec.login]));
  assert.equal(linuxCatalog.find((spec) => spec.id === 'gh')?.install, 'sudo apt install gh || sudo dnf install gh');
  assert.equal(linuxCatalog.find((spec) => spec.id === 'vercel')?.install, 'npm i -g vercel');
  assert.ok(linuxCatalog.every((spec) => !('linux' in spec)));
});

test('the home folder is found under /Users on a Mac and /home on Linux', () => {
  assert.equal(homeOf('/Users/you/.local/share/serra/friday'), '/Users/you');
  assert.equal(homeOf('/home/you/.local/share/serra/friday'), '/home/you');
  assert.equal(homeOf('/opt/serra/friday'), null);
  assert.equal(homeOf(null), null);
});
