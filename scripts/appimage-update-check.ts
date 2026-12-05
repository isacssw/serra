// `pnpm app:update-check:linux`: the Linux AppImage updating itself for real, on CI's Linux runners (ci.yml, app-linux).
// Starts the AppImage of version `--from` from a scratch HOME, serves a fake GitHub releases list on loopback (the
// only feed a packaged app accepts, `SERRA_UPDATES_FEED`), then drives Check, Download and Restart to update through
// the window's own bridge (`window.serra.updates`, over Chromium's standard `--remote-debugging-port`), and checks what
// runs afterwards:
//   --expect updated:  the new version runs, the AppImage file is the new one and `<file>.previous` is gone;
//   --expect restored: the new version didn't start (it exits, or hangs), so the old file is back and running, and no
//                      process of the new version is left.
// Run it under a display (`xvfb-run -a`) that outlives the first app: the update quits it on purpose.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
  options: {
    from: { type: 'string' }, 'from-version': { type: 'string' },
    to: { type: 'string' }, 'to-version': { type: 'string' },
    expect: { type: 'string' }, out: { type: 'string' },
  },
});
const need = (name: keyof typeof options): string => {
  const value = options[name];
  if (typeof value !== 'string' || !value) throw new Error(`--${name} is required`);
  return value;
};
const [fromImage, fromVersion, toImage, toVersion, expect] = [need('from'), need('from-version'), need('to'), need('to-version'), need('expect')];
if (expect !== 'updated' && expect !== 'restored') throw new Error('--expect is updated or restored');
const out = options.out ?? mkdtempSync(join(tmpdir(), 'serra-update-check-'));
mkdirSync(out, { recursive: true });

const started = Date.now();
const say = (line: string): void => { console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${line}`); };
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const until = async <T>(what: string, ms: number, probe: () => Promise<T | null> | T | null): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    let value: T | null = null;
    try { value = await probe(); } catch { /* not yet */ }
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000}s waiting for ${what}`);
    await sleep(250);
  }
};

// --- The machine: a scratch HOME with the old AppImage where a person keeps it --------------------------------------

const home = join(out, 'home');
const target = join(home, 'Applications', 'Serra.AppImage');
mkdirSync(join(home, 'Applications'), { recursive: true });
copyFileSync(fromImage, target);
chmodSync(target, 0o755);
const fromSha = sha(target);
const toSha = sha(toImage);
/** The app's `<userData>/updates`: Electron names the userData folder after the app (`Serra` or `serra`). */
const updates = (): string => {
  const found = ['Serra', 'serra'].map((name) => join(home, '.config', name, 'updates')).find((path) => existsSync(path));
  return found ?? join(home, '.config', 'Serra', 'updates');
};

// --- The fake releases list, with every file a real release has --------------------------------------------------

const arch = process.arch === 'x64' ? 'x86_64' : 'arm64';
const asset = `Serra-${toVersion}-${arch}.AppImage`;
const server = createServer((request, response) => {
  const base = `http://127.0.0.1:${port()}`;
  if (request.url === '/releases') {
    const other = arch === 'x86_64' ? 'arm64' : 'x86_64';
    const files = [`Serra-${toVersion}-arm64.dmg`, asset, `Serra-${toVersion}-${other}.AppImage`, 'SHA256SUMS'];
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify([{
      tag_name: `v${toVersion}`, name: `Serra ${toVersion}`, body: 'Update check', draft: false, prerelease: toVersion.includes('-'),
      published_at: new Date().toISOString(), html_url: `${base}/release`,
      assets: files.map((name) => ({ name, browser_download_url: `${base}/files/${name}`, size: name === asset ? statSync(toImage).size : 1 })),
    }]));
  } else if (request.url === '/files/SHA256SUMS') {
    response.writeHead(200);
    response.end(`${'0'.repeat(64)}  Serra-${toVersion}-arm64.dmg\n${toSha}  ${asset}\n`);
  } else if (request.url === `/files/${asset}`) {
    response.writeHead(200, { 'content-length': statSync(toImage).size });
    createReadStream(toImage).pipe(response);
  } else { response.writeHead(404); response.end(); }
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
function port(): number { const address = server.address(); return typeof address === 'object' && address ? address.port : 0; }

// --- Driving the window ----------------------------------------------------------------------------------------

const debugPort = 9300 + (process.pid % 500);
/** Evaluates `expression` (a promise) in the app's window, over the DevTools protocol, and returns its value. */
const evaluate = async (expression: string): Promise<unknown> => {
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(5000) })).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
  const page = targets.find((entry) => entry.type === 'page' && !entry.url.startsWith('devtools:'));
  if (!page) throw new Error('no window yet');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  // Resolves (never rejects, so the race's loser can't surface later as an unhandled rejection).
  const timeout = (): Promise<'timeout'> => sleep(30_000).then(() => 'timeout' as const);
  try {
    const opened = await Promise.race([new Promise<'open'>((done, fail) => { socket.onopen = () => done('open'); socket.onerror = fail; }), timeout()]);
    if (opened === 'timeout') throw new Error('the window did not answer');
    const reply = new Promise<{ result?: { result?: { value?: unknown }; exceptionDetails?: unknown } }>((done) => {
      socket.onmessage = (event) => done(JSON.parse(String(event.data)));
    });
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    const answer = await Promise.race([reply, timeout()]);
    if (answer === 'timeout') throw new Error('the window did not answer');
    if (answer.result?.exceptionDetails) throw new Error(JSON.stringify(answer.result.exceptionDetails));
    return answer.result?.result?.value;
  } finally { socket.close(); }
};
interface View { state: string; current: string; updatedFrom: string | null; message?: string; install?: { kind: string }; release?: { version: string } }
const bridge = async (call: string): Promise<View> => JSON.parse(String(await evaluate(`window.serra.updates.${call}().then((view) => JSON.stringify(view))`))) as View;

const launch = (): ChildProcess => {
  const child = spawn(target, [`--remote-debugging-port=${debugPort}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), SERRA_UPDATES_FEED: `http://127.0.0.1:${port()}/releases` },
  });
  child.stdout?.on('data', (chunk: Buffer) => { process.stdout.write(`  app| ${chunk.toString()}`); });
  child.stderr?.on('data', (chunk: Buffer) => { process.stdout.write(`  app| ${chunk.toString()}`); });
  return child;
};

// --- Processes this check started, wherever they run from ----------------------------------------------------------

interface Running { pid: number; exe: string; version: string | null }
/**
 * Every process of an AppImage on this runner, with the version it runs from (read from its mount): the apps run from a
 * `/tmp/.mount_*`, and the AppImage runtimes serving those mounts from the files in this check's HOME. (Chromium
 * rewrites its processes' environment block, so a marker variable can't find them.)
 */
const ours = (): Running[] => readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name): Running[] => {
  let exe: string;
  try { exe = readlinkSync(`/proc/${name}/exe`); } catch { return []; } // gone, or not this user's
  const mount = /^(\/tmp\/\.mount_[^/]+)\//.exec(exe)?.[1];
  if (!mount) return exe.startsWith(`${home}/`) ? [{ pid: Number(name), exe, version: null }] : [];
  // A process of an AppImage that is gone (killed, its mount closed) can't be read: never counted as the old version.
  try { return [{ pid: Number(name), exe, version: (JSON.parse(readFileSync(join(mount, 'resources/app/package.json'), 'utf8')) as { version: string }).version }]; }
  catch (error) { return [{ pid: Number(name), exe, version: `unreadable (${error instanceof Error ? error.message : String(error)})` }]; }
});
const stopAll = (): void => { for (const { pid } of ours()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } };
const lastLog = (): string => { try { return readFileSync(join(updates(), 'swap.log'), 'utf8').trimEnd().split('\n').pop() ?? ''; } catch { return ''; } };

let failed = false;
try {
  say(`starting ${basename(fromImage)} (${fromVersion}) from ${target}`);
  const first = launch();
  const exited = new Promise<void>((done) => first.once('exit', () => done()));
  const idle = await until('the window and its bridge', 90_000, async () => {
    const view = await bridge('appState');
    return view.current ? view : null;
  });
  assert.equal(idle.current, fromVersion);
  const checked = await bridge('check');
  say(`check: ${checked.state} ${checked.release?.version ?? ''}`);
  assert.equal(checked.state, 'available', JSON.stringify(checked));
  assert.equal(checked.release?.version, toVersion);
  await bridge('download');
  const ready = await until('the download to be checked', 300_000, async () => {
    const view = await bridge('appState');
    if (view.state === 'error') throw new Error(`the update failed: ${view.message ?? ''}`);
    return view.state === 'ready' ? view : null;
  }).catch(async (error: unknown) => { say(`last view: ${JSON.stringify(await bridge('appState').catch(() => null))}`); throw error; });
  assert.deepEqual(ready.install, { kind: 'replace' });
  say('ready: restarting to update');
  await bridge('install').catch(() => null); // the app quits as it answers
  await Promise.race([exited, sleep(60_000).then(() => { throw new Error('the old version did not quit'); })]);
  say(`the old version quit; swap log: ${lastLog()}`);

  if (expect === 'updated') {
    const after = await until(`version ${toVersion} to answer`, 180_000, async () => {
      const view = await bridge('appState');
      return view.current === toVersion ? view : null;
    });
    assert.equal(after.updatedFrom, fromVersion);
    await until('the swap to confirm the start', 30_000, () => /swap: the new version started/.test(lastLog()) ? true : null);
    assert.equal(sha(target), toSha, 'the AppImage file is the new one');
    assert.equal(existsSync(`${target}.previous`), false, `${target}.previous is gone`);
    const running = ours().filter((entry) => entry.version);
    assert.ok(running.length > 0 && running.every((entry) => entry.version === toVersion), JSON.stringify(running));
    say(`PASS updated: ${toVersion} runs from ${target}, ${basename(target)}.previous is gone`);
  } else {
    await until('the swap to restore the old version', 240_000, () => /didn't start; restoring the old one/.test(lastLog()) ? true : null);
    const after = await until(`version ${fromVersion} to answer again`, 120_000, async () => {
      const view = await bridge('appState');
      return view.current === fromVersion ? view : null;
    });
    say(`the old version says: ${after.state} ${after.message ?? ''}`);
    assert.equal(after.state, 'error');
    assert.match(after.message ?? '', new RegExp(`Serra ${toVersion.replace(/\./g, '\\.')} didn't start on this computer`));
    assert.equal(sha(target), fromSha, 'the old AppImage file is back');
    for (const leftover of [`${target}.previous`, `${target}.failed`, `${target}.incoming`]) assert.equal(existsSync(leftover), false, leftover);
    await sleep(2000);
    const running = ours();
    const stray = running.filter((entry) => (entry.version !== null && entry.version !== fromVersion) || entry.exe.endsWith(' (deleted)'));
    assert.deepEqual(stray, [], 'no process of the new version is left');
    assert.ok(running.some((entry) => entry.version === fromVersion), 'the old version runs');
    say(`PASS restored: ${fromVersion} is back in ${target} and running; nothing of ${toVersion} is left (${running.length} processes checked)`);
  }
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
  console.log(`--- updates folder ${updates()}: ${(() => { try { return readdirSync(updates()).join(', '); } catch { return 'missing'; } })()}`);
  for (const file of ['swap.log', 'relaunch.log']) {
    try { console.log(`--- ${file}\n${readFileSync(join(updates(), file), 'utf8')}`); } catch { /* none */ }
  }
  if (failed) {
    console.log(`--- ${dirname(target)}: ${readdirSync(dirname(target)).join(', ')}`);
    console.log(`--- processes of this check: ${JSON.stringify(ours())}`);
  }
  stopAll();
  server.close();
}
process.exit(failed ? 1 : 0);
