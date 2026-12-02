import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { cliBundle, installCli } from '../app/main/cli-install.ts';

/** A temp home and an app folder whose bundled command prints what it was run with. */
const fixture = (t: TestContext, appName = 'Serra.app') => {
  const root = mkdtempSync(join(tmpdir(), 'serra-cli-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home);
  // A space and a quote in the app's path: the wrapper has to quote it.
  const appDir = join(root, `Applications/${appName}/Contents/Resources/app/app`);
  mkdirSync(join(appDir, 'out/cli'), { recursive: true });
  writeFileSync(cliBundle(appDir), 'console.log(JSON.stringify({ args: process.argv.slice(2), asNode: process.env.ELECTRON_RUN_AS_NODE }));\n');
  return { home, appDir, serra: join(home, '.local/bin/serra') };
};

const loginPath = (path: string | null) => () => Promise.resolve(path);

test('writes ~/.local/bin/serra, which runs the bundled command with the app as Node and passes arguments through', async (t) => {
  const { home, appDir, serra } = fixture(t, "Serra's copy.app");
  const result = await installCli({ home, executable: process.execPath, appDir, loginPath: loginPath('/usr/bin:/bin') });
  assert.deepEqual(result, { path: serra, onPath: false });
  assert.equal(statSync(serra).mode & 0o777, 0o755);
  assert.match(readFileSync(serra, 'utf8'), /^#!\/bin\/sh\n# Serra CLI, written by the Serra app/);
  const out = execFileSync(serra, ['status', '--json', 'two words'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  assert.deepEqual(JSON.parse(out), { args: ['status', '--json', 'two words'], asNode: '1' });
});

test('says it is on PATH when the login shell has ~/.local/bin', async (t) => {
  const { home, appDir } = fixture(t);
  const result = await installCli({ home, executable: process.execPath, appDir, loginPath: loginPath(`/usr/bin:${join(home, '.local/bin')}/:/bin`) });
  assert.equal(result.onPath, true);
});

test('installing again replaces its own serra with one for the app as it is now', async (t) => {
  const { home, appDir, serra } = fixture(t);
  await installCli({ home, executable: '/Applications/Old Serra.app/Contents/MacOS/Serra', appDir, loginPath: loginPath(null) });
  assert.match(readFileSync(serra, 'utf8'), /Old Serra/);
  await installCli({ home, executable: process.execPath, appDir, loginPath: loginPath(null) });
  assert.doesNotMatch(readFileSync(serra, 'utf8'), /Old Serra/);
  assert.equal(JSON.parse(execFileSync(serra, ['--help'], { encoding: 'utf8' })).asNode, '1');
});

test('a serra Serra did not write is left alone, and the error says where it is and what to do', async (t) => {
  const { home, appDir, serra } = fixture(t);
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(serra, '#!/bin/sh\necho someone else\n', { mode: 0o755 });
  await assert.rejects(
    installCli({ home, executable: process.execPath, appDir, loginPath: loginPath(null) }),
    (error: Error) => error.message.includes(serra) && /didn't write/.test(error.message) && /Move or remove it/.test(error.message),
  );
  assert.equal(readFileSync(serra, 'utf8'), '#!/bin/sh\necho someone else\n');
});

test('an app without the bundled command refuses and says so', async (t) => {
  const { home, appDir, serra } = fixture(t);
  rmSync(cliBundle(appDir));
  await assert.rejects(installCli({ home, executable: process.execPath, appDir, loginPath: loginPath(null) }), /no command line tool/);
  assert.throws(() => statSync(serra));
});
