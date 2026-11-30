#!/usr/bin/env node
// verify-serra: drives the real Serra Electron app (built from this checkout) against throwaway profiles, with the
// network blocked, and gives PASS, FAIL or INCONCLUSIVE per journey. See SKILL.md beside this file.
//
//   node .agents/skills/verify-serra/control-serra.mjs doctor [--pre] [--run <id>]
//   node .agents/skills/verify-serra/control-serra.mjs drive <journey> --label before|after [--run <id>]
//   node .agents/skills/verify-serra/control-serra.mjs cleanup [--run <id>]
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKILL = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const argv = process.argv.slice(2);
const flag = (name) => { const at = argv.indexOf(`--${name}`); return at === -1 ? null : argv[at + 1] ?? null; };
const has = (name) => argv.includes(`--${name}`);
const command = argv[0];

// Short on purpose: the profile's status socket path must fit in 104 bytes.
const RUN_ID = flag('run') ?? process.env.SERRA_VERIFY_RUN ?? 'verify';
if (!/^[\w-]{1,24}$/.test(RUN_ID)) throw new Error('--run is 1-24 letters, digits, - or _');
const RUN = `/tmp/serra-${RUN_ID}`;
const HOME = join(RUN, 'home');
const ROOT = join(HOME, '.local/share/serra');
const BIN = join(RUN, 'bin');
const EVE = join(RUN, 'eve');
const PIDS = join(RUN, 'pids');
const ELECTRON = join(REPO, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
/** The profiles every drive starts from, in ⌘ order. Placeholder IDs only. */
const PROFILES = [
  { dir: 'scout', bot: { id: 'scout', name: 'Scout' } },
  { dir: 'friday', bot: { id: 'friday', name: 'Friday' } },
];

/** playwright-core is not a repo dependency: an explicit path, the old QA folder's copy, or a cached install. */
const playwrightFrom = () => {
  const candidates = [process.env.PLAYWRIGHT_CORE_FROM, '/tmp/serra-qa/pw/package.json', join(homedir(), '.cache/serra-verify/pw/package.json')].filter(Boolean);
  for (const candidate of candidates) {
    try { createRequire(candidate).resolve('playwright-core'); return candidate; } catch { /* next */ }
  }
  return null;
};
const installPlaywright = () => {
  const dir = join(homedir(), '.cache/serra-verify/pw');
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, 'package.json'))) writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
  const result = spawnSync('npm', ['i', '--silent', '--no-audit', '--no-fund', 'playwright-core@1.56.1'], { cwd: dir, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('npm could not install playwright-core (needs the network once).');
  return join(dir, 'package.json');
};

/** Newest mtime of the sources the app bundle is built from. */
const newestSource = () => {
  let newest = { time: 0, file: '' };
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx|css|html)$/.test(entry.name)) { const time = statSync(path).mtimeMs; if (time > newest.time) newest = { time, file: path }; }
    }
  };
  walk(join(REPO, 'src')); walk(join(REPO, 'app'));
  return newest;
};

const pidsAlive = () => (existsSync(PIDS) ? readFileSync(PIDS, 'utf8').split('\n').filter(Boolean).map(Number) : [])
  .filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });

const doctor = ({ pre }) => {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  add('electron binary', existsSync(ELECTRON), existsSync(ELECTRON) ? relative(REPO, ELECTRON) : 'run: corepack pnpm install --frozen-lockfile && node node_modules/electron/install.js');
  add('playwright-core', Boolean(playwrightFrom()), playwrightFrom() ?? 'missing: doctor --pre installs it into ~/.cache/serra-verify/pw');
  const bundle = [join(REPO, 'app/out/main/index.mjs'), join(REPO, 'app/out/renderer/index.html')];
  const built = bundle.every((file) => existsSync(file)) ? Math.min(...bundle.map((file) => statSync(file).mtimeMs)) : 0;
  const source = newestSource();
  add('bundle matches checkout', built > source.time,
    built > source.time ? `built ${new Date(built).toISOString()}, newest source ${relative(REPO, source.file)}` : `stale or missing: ${relative(REPO, source.file)} is newer. Run: corepack pnpm app:build`);
  const head = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim();
  const dirty = spawnSync('git', ['status', '--porcelain', '--', 'src', 'app'], { cwd: REPO, encoding: 'utf8' }).stdout.trim();
  add('checkout', true, `HEAD ${head}${dirty ? ' + uncommitted src/app changes (the bundle check covers them)' : ''}`);
  const alive = pidsAlive();
  add('no app left running from this run', alive.length === 0, alive.length ? `pids ${alive.join(' ')}: run cleanup` : RUN);
  // Env files: the drive never reads .env or a real profile; it only checks they stay out of git.
  for (const file of ['.env', 'secrets.json']) {
    if (!existsSync(join(REPO, file))) continue;
    const ignored = spawnSync('git', ['check-ignore', '-q', file], { cwd: REPO }).status === 0;
    const tracked = spawnSync('git', ['ls-files', file], { cwd: REPO, encoding: 'utf8' }).stdout.trim() !== '';
    add(`${file} ignored by git`, ignored && !tracked, ignored && !tracked ? 'ok (values never read)' : 'tracked or not ignored');
  }
  for (const check of checks) console.log(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}`);
  return checks.every((check) => check.ok || (pre && check.name === 'playwright-core'));
};

/** A fresh scratch HOME with the same two profiles, a fake eve on the tool PATH, and nothing else. */
const seed = async () => {
  for (const pid of pidsAlive()) throw new Error(`An app from this run is still running (pid ${pid}): run cleanup first.`);
  rmSync(HOME, { recursive: true, force: true }); rmSync(join(RUN, 'ud'), { recursive: true, force: true }); rmSync(EVE, { recursive: true, force: true }); rmSync(join(RUN, 'secrets.log'), { force: true });
  mkdirSync(BIN, { recursive: true }); mkdirSync(EVE, { recursive: true }); mkdirSync(ROOT, { recursive: true });
  const { createProfile } = await import(pathToFileURL(join(REPO, 'src/setup.ts')).href);
  for (const profile of PROFILES) {
    createProfile(join(ROOT, profile.dir), {
      version: 1, bot: profile.bot, owner: { name: 'Alex', slackUserId: 'U0123456789', githubLogin: 'alex' },
      project: { path: join(RUN, 'project'), remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [],
    });
  }
  // eve on Vercel starts as `npx --yes <eve> acp --url …`: this npx is the repo's scripted ACP agent (tests/fakes),
  // which answers like eve and records each start in $EVE. Never the network.
  const npx = join(BIN, 'npx');
  writeFileSync(npx, [
    '#!/bin/sh',
    `export FAKE_ACP_DIR='${EVE}' FAKE_ACP_MODES=none FAKE_ACP_NO_LOAD=1 FAKE_ACP_VERSION=0.0.0-verify`,
    `exec '${process.execPath}' '${join(REPO, 'tests/fakes/acp-agent.ts')}' "$@"`, '',
  ].join('\n'));
  chmodSync(npx, 0o755);
  // Serra runs `security` and `op` from the PATH: these refuse and log, so a drive never reads or writes the login
  // Keychain or 1Password.
  for (const tool of ['security', 'op']) {
    writeFileSync(join(BIN, tool), `#!/bin/sh\necho "${tool} $*" >> '${join(RUN, 'secrets.log')}'\necho 'verify-serra: no ${tool} in a drive' >&2\nexit 1\n`);
    chmodSync(join(BIN, tool), 0o755);
  }
};

const drive = async (name, label) => {
  if (!name) throw new Error('drive <journey> --label before|after');
  const journeyFile = existsSync(join(SKILL, 'journeys', `${name}.mjs`)) ? join(SKILL, 'journeys', `${name}.mjs`) : name;
  if (!existsSync(journeyFile)) throw new Error(`No journey ${name} in ${join(SKILL, 'journeys')}`);
  if (!doctor({ pre: true })) { console.log('VERDICT INCONCLUSIVE (doctor failed)'); process.exitCode = 3; return; }
  await seed();
  const out = join(RUN, 'evidence', label ?? 'run');
  rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
  const { _electron } = createRequire(playwrightFrom())('playwright-core');
  const report = { journey: name, label, run: RUN_ID, head: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim(), started: new Date().toISOString(), assertions: [], notes: [] };
  const logs = [];
  let app;
  let stopFrames = null;
  let verdict = 'INCONCLUSIVE';
  try {
    app = await _electron.launch({
      executablePath: ELECTRON,
      // Chromium's own sandbox can't nest inside sandbox-exec.
      args: [REPO, `--user-data-dir=${join(RUN, 'ud')}`, '--no-sandbox'],
      cwd: REPO,
      env: {
        HOME, USER: process.env.USER ?? 'you', LANG: 'en_US.UTF-8', TMPDIR: process.env.TMPDIR ?? '/tmp',
        PATH: `${BIN}:/usr/bin:/bin:/usr/sbin:/sbin`, SERRA_TOOLS_PATH: `${BIN}:/usr/bin:/bin`, BOT_PROFILE: '', T3CODE_HOME: join(HOME, '.t3'),
      },
      // No recordVideo: with Electron 45 it leaves the window blank. Frames are recorded below instead.
      timeout: 60_000,
    });
    appendFileSync(PIDS, `${app.process().pid}\n`);
    app.process().stdout?.on('data', (data) => logs.push(String(data)));
    app.process().stderr?.on('data', (data) => logs.push(String(data)));
    // The menubar: what main hands to Electron's Tray, recorded in the main process.
    await app.evaluate(({ Tray }) => {
      globalThis.__verify = { menus: [] };
      const set = Tray.prototype.setContextMenu;
      Tray.prototype.setContextMenu = function (menu) {
        globalThis.__verify.menus.push(menu.items.map((item) => ({ label: item.label, sublabel: item.sublabel ?? '' })));
        return set.call(this, menu);
      };
    });
    // The first window can be a placeholder that closes: wait for the renderer's.
    const deadline = Date.now() + 30_000;
    let page = null;
    while (!page && Date.now() < deadline) {
      page = app.windows().find((window) => window.url().includes('/app/out/renderer/index.html')) ?? null;
      if (!page) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!page) throw Object.assign(new Error('the app window never loaded app/out/renderer/index.html'), { inconclusive: true });
    page.on('console', (message) => logs.push(`[console.${message.type()}] ${message.text()}`));
    page.on('pageerror', (error) => logs.push(`[pageerror] ${error.message}`));
    await page.waitForLoadState('domcontentloaded');
    await page.setViewportSize({ width: 1280, height: 820 }).catch(() => {});
    const offline = await app.evaluate(async () => { try { await fetch('https://example.com', { signal: AbortSignal.timeout(5000) }); return 'reached'; } catch (error) { return `refused (${error.cause?.code ?? error.message})`; } });
    report.network = offline;
    if (offline === 'reached') throw Object.assign(new Error('the app reached the network: run drives through control-serra.mjs only'), { inconclusive: true });
    stopFrames = recordFrames(page, join(out, 'frames'));
    let shots = 0;
    const ctx = {
      app, page, run: RUN, root: ROOT, eveDir: EVE, out,
      assert(nameOf, ok, detail = '') { report.assertions.push({ name: nameOf, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${nameOf}${detail ? ` (${detail})` : ''}`); },
      note(text) { report.notes.push(text); console.log(`note ${text}`); },
      need(ok, why) { if (!ok) throw Object.assign(new Error(why), { inconclusive: true }); },
      async shot(title) { const file = join(out, `${String(++shots).padStart(2, '0')}-${title}.png`); await page.screenshot({ path: file }); return file; },
      menus: () => app.evaluate(() => globalThis.__verify.menus),
      go: (hash) => page.evaluate((target) => { location.hash = target; }, hash),
    };
    const journey = (await import(pathToFileURL(journeyFile).href)).default;
    await journey(ctx);
    const failed = report.assertions.filter((entry) => !entry.ok).length;
    verdict = report.assertions.length === 0 ? 'INCONCLUSIVE' : failed ? 'FAIL' : 'PASS';
  } catch (error) {
    report.notes.push(`${error.inconclusive ? 'precondition' : 'error'}: ${error.message}`);
    console.log(`${error.inconclusive ? 'INCONCLUSIVE' : 'ERROR'} ${error.message}`);
    verdict = report.assertions.some((entry) => !entry.ok) ? 'FAIL' : 'INCONCLUSIVE';
  } finally {
    await stopFrames?.();
    if (app) await app.close().catch(() => {});
    rmSync(PIDS, { force: true });
  }
  const video = encodeVideo(join(out, 'frames'), join(out, 'drive.mp4'));
  report.verdict = verdict;
  report.finished = new Date().toISOString();
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, 'app.log'), logs.join(''));
  console.log(`network from the app: ${report.network ?? 'not probed'}`);
  console.log(`evidence: ${out}${video ? ' (video drive.mp4)' : ' (no video: ffmpeg missing or no frames)'}`);
  console.log(`VERDICT ${verdict}`);
  process.exitCode = verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 3;
};

/** A screenshot every 250 ms until stopped: the drive's video, since recordVideo blanks Electron's window. */
const recordFrames = (page, dir) => {
  mkdirSync(dir, { recursive: true });
  let running = true;
  let frame = 0;
  const loop = (async () => {
    while (running) {
      await page.screenshot({ path: join(dir, `${String(++frame).padStart(5, '0')}.png`) }).catch(() => { running = false; });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  })();
  return async () => { running = false; await loop; };
};

const FFMPEG = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((path) => existsSync(path));
const encodeVideo = (frames, file) => {
  if (!FFMPEG || !existsSync(frames) || readdirSync(frames).length === 0) return false;
  const result = spawnSync(FFMPEG, ['-y', '-loglevel', 'error', '-framerate', '4', '-i', join(frames, '%05d.png'), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-pix_fmt', 'yuv420p', file]);
  if (result.status !== 0) return false;
  rmSync(frames, { recursive: true, force: true });
  return true;
};

const cleanup = () => {
  for (const pid of pidsAlive()) { try { process.kill(pid, 'SIGTERM'); console.log(`stopped ${pid}`); } catch { /* gone */ } }
  // Instances and scratch state go; evidence stays.
  for (const path of [HOME, join(RUN, 'ud'), EVE, BIN, PIDS, join(RUN, 'secrets.log')]) rmSync(path, { recursive: true, force: true });
  console.log(`cleaned ${RUN} (evidence kept in ${join(RUN, 'evidence')})`);
};

switch (command) {
  case 'doctor': {
    if (has('pre') && !playwrightFrom()) installPlaywright();
    process.exitCode = doctor({ pre: has('pre') }) ? 0 : 1;
    break;
  }
  case 'drive': {
    // Every drive runs inside offline.sb: loopback and Unix sockets only, for the app and everything it starts.
    if (process.env.SERRA_VERIFY_OFFLINE !== '1') {
      const result = spawnSync('/usr/bin/sandbox-exec', ['-f', join(SKILL, 'offline.sb'), process.execPath, fileURLToPath(import.meta.url), ...argv], { stdio: 'inherit', env: { ...process.env, SERRA_VERIFY_OFFLINE: '1' } });
      process.exitCode = result.status ?? 3;
      break;
    }
    await drive(argv[1], flag('label'));
    break;
  }
  case 'cleanup': cleanup(); break;
  case 'info': console.log(JSON.stringify({ repo: REPO, run: RUN, home: HOME, root: ROOT, evidence: join(RUN, 'evidence'), playwright: playwrightFrom() }, null, 2)); break;
  default:
    console.log('usage: control-serra.mjs doctor [--pre] | drive <journey> --label before|after | cleanup | info   [--run <id>]');
    process.exitCode = command ? 2 : 0;
}
