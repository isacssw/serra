import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runtimeFiles } from '../app/main/runtime-files.ts';
import { toolPath } from '../app/main/tool-path.ts';
import { codeRoot } from '../src/config.ts';
import { PACKAGED_SOURCE, releaseSourceRoot, stageReleaseSource } from '../src/deploy.ts';
import { builderConfig, packaged } from '../scripts/lib/packaged-files.ts';

const config = builderConfig();

test('the packaged app adds Homebrew and ~/.local/bin to launchd\'s short PATH, after what is there', () => {
  assert.equal(toolPath('/usr/bin:/bin:/usr/sbin:/sbin', '/Users/me'), '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin');
  assert.equal(toolPath('/opt/homebrew/bin:/usr/bin', '/Users/me'), '/opt/homebrew/bin:/usr/bin:/usr/local/bin:/Users/me/.local/bin', 'no duplicates');
  assert.equal(toolPath(undefined, '/Users/me'), '/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin');
});

test('the package ships a pristine copy of the daemon code for Updates › Prepare, beside the app folder', (t) => {
  // electron-builder.yml's extraResources entry: `to` is relative to Contents/Resources, where the app folder is.
  const block = config.slice(config.indexOf('extraResources:'));
  assert.match(block, /^\s+- from: app\/out\/release-source$/m);
  assert.match(block, new RegExp(`^\\s+to: ${PACKAGED_SOURCE}$`, 'm'), 'the folder prepare looks in (src/deploy.ts)');
  assert.ok(!packaged('app/out/release-source/src/index.ts'), 'not a second time inside the app folder');

  const resources = mkdtempSync(join(tmpdir(), 'serra-resources-')); t.after(() => rmSync(resources, { recursive: true, force: true }));
  const staged = join(resources, PACKAGED_SOURCE);
  stageReleaseSource(codeRoot, staged);
  for (const name of ['src/index.ts', 'templates/brief.md', 'examples/profile.json', 'pnpm-lock.yaml', 'tsconfig.json', 'docs/configuration.md']) {
    assert.ok(existsSync(join(staged, name)), `release-source has ${name}`);
  }
  assert.equal(readFileSync(join(staged, 'package.json'), 'utf8'), readFileSync(join(codeRoot, 'package.json'), 'utf8'), 'the package.json the lockfile matches');
  assert.ok(!existsSync(join(staged, 'docs/app')), 'the screenshots in docs/app stay out');
  assert.equal(releaseSourceRoot(join(resources, 'app')), staged, 'prepare in the app folder finds it');
});

/** A top-level section of electron-builder.yml: its indented lines, comments dropped. */
const section = (name: string): string => {
  const lines = config.split('\n');
  const start = lines.indexOf(`${name}:`);
  assert.notEqual(start, -1, `electron-builder.yml has a ${name} section`);
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line) && !line.startsWith('#'));
  return lines.slice(start + 1, end === -1 ? undefined : end).filter((line) => !/^\s*#/.test(line)).join('\n');
};

test('the Mac build is still a .dmg with the default name, which releases and the updater look for', () => {
  const mac = section('mac');
  assert.match(mac, /^\s+target:\n\s+- dmg$/m);
  assert.match(mac, /^\s+identity: "-"$/m, 'the ad-hoc signature');
  assert.doesNotMatch(config, /^artifactName:/m, 'no top-level name, so the .dmg stays Serra-<version>-<arch>.dmg');
  assert.doesNotMatch(mac, /artifactName:/);
  assert.doesNotMatch(section('dmg'), /artifactName:/);
});

test('the Linux build is one AppImage per architecture, on the runtime that needs no libfuse2', () => {
  const linux = section('linux');
  assert.match(linux, /^\s+target:\n\s+- AppImage$/m, 'an AppImage only');
  assert.match(linux, /^\s+icon: assets\/brand\/serra-icon\.png$/m);
  assert.match(linux, /^\s+category: Development$/m);
  assert.match(linux, /^\s+executableName: serra$/m);
  // electron-builder names x64 x86_64 for an AppImage: Serra-<version>-x86_64.AppImage and Serra-<version>-arm64.AppImage.
  assert.match(linux, /^\s+artifactName: \$\{productName\}-\$\{version\}-\$\{arch\}\.\$\{ext\}$/m);
  assert.match(linux, /^\s+syncDesktopName: true$/m);
  assert.match(section('toolsets'), /^\s+appimage: "1\.0\.3"$/m, 'the static runtime, which needs fusermount3 but not libfuse.so.2');
  const pkg = JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')) as { desktopName?: string; scripts: Record<string, string> };
  const appId = /^appId: (\S+)$/m.exec(config)?.[1];
  assert.equal(pkg.desktopName, `${appId}.desktop`, 'the window and the menu entry share the app ID');
  assert.equal(pkg.scripts['app:package'], 'pnpm app:build && electron-builder --mac --publish never', 'pnpm app:package still builds the Mac app only');
  assert.match(pkg.scripts['app:package:linux'] ?? '', /electron-builder --linux AppImage --publish never$/);
});

test('both layouts carry the same runtime files, with release-source beside the app folder', (t) => {
  // Neither platform section changes what goes in, so `files` and `extraResources` above hold for both.
  for (const name of ['mac', 'linux']) {
    assert.doesNotMatch(section(name), /^\s+(files|extraResources|extraFiles|asar):/m, `${name} packs the same files`);
  }
  assert.deepEqual(runtimeFiles.filter((path) => !packaged(path)), [], 'electron-builder.yml files cover the runtime files');
  const root = mkdtempSync(join(tmpdir(), 'serra-layouts-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  // Serra.app/Contents/Resources on macOS; resources/ in the AppImage (mounted under /tmp/.mount_Serra*).
  for (const resources of ['Serra.app/Contents/Resources', 'squashfs-root/resources']) {
    stageReleaseSource(codeRoot, join(root, resources, PACKAGED_SOURCE));
    assert.equal(releaseSourceRoot(join(root, resources, 'app')), join(root, resources, PACKAGED_SOURCE), resources);
  }
});
