// The Electron main process: one window, the menubar item, the typed bridge, app prefs and the daemon's status
// forwarded to both. The daemon itself keeps running under launchd and survives the window and the app closing.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, shell } from 'electron';
import { defaultProfileRoot, profileArgument, readProfileFile } from '../../src/config.ts';
import { pushChannel } from './bridge.ts';
import { createEngine } from '../../src/handlers/index.ts';
import type { CoreContext } from '../../src/handlers/context.ts';
import { appHandlers, selectProfileIn, type HostContext } from './host.ts';
import { serverHandlers } from './servers.ts';
import { movesRunner } from './moves.ts';
import { localMoveHost } from '../../src/moves/host.ts';
import { secretPort } from '../../src/moves/secret-port.ts';
import { findNode } from '../../src/releases.ts';
import { installService } from '../../src/setup.ts';
import { serverPairing } from '../../src/gateway/pairing.ts';
import { serverHealth } from '../../src/gateway/health.ts';
import { DEVICE_SECRETS_FILE, fileSecretStore, keychainStore, scrub } from '../../src/secrets.ts';
import { hasServiceHost } from '../../src/service.ts';
import { registerHandlers, routeHandlers } from './router.ts';
import { electronPrefs } from './prefs-store.ts';
import { followTheme } from './native-theme.ts';
import { profileToRemember, startupProfile } from './profile-location.ts';
import { profilesUnder } from '../../src/profiles.ts';
import { forwardStatus } from './status.ts';
import { socketStatusSource } from '../../src/status-source.ts';
import { presenceMap } from '../../src/presence-map.ts';
import type { ProfilesView } from './bridge.ts';
import type { TrayProfile } from './tray.logic.ts';
import { trayUpdateItem } from './tray.logic.ts';
import { createUpdateNotificationTracker } from './update-notifications.logic.ts';
import { restartBot, stopBot } from '../../src/bot-service.ts';
import { createTray, type SerraTray } from './tray.ts';
import { createMainWindow } from './window.ts';
import { expectStopsFrom, jobFrom, startNotifications, type SerraNotifications } from './notifications.ts';
import { targetScreen } from './notifications.logic.ts';
import { isAppUrl } from './window-options.ts';
import { runSmokeChecks } from './smoke.ts';
import { followProposals, type ProposalsFollower } from './proposals-watch.ts';
import { followAgentBackend, type AgentBackendFollower } from './agent-backend-watch.ts';
import { followActiveProfile, type ActiveProfileFollower } from './active-profile-watch.ts';
import { toolPath } from './tool-path.ts';
import { refreshCli, type CliCopy } from './cli-install.ts';
import { appImageEnvFixes } from './appimage-env.logic.ts';
import { appMenu } from './app-menu.ts';
import { appImageOf, dataHome } from './app-menu.logic.ts';
import { stopAll as stopToolChecks } from '../../src/exec.ts';
import { releasesUrl, type AppUpdateView } from '../../src/app-updates.ts';
import { createAppUpdater, type AppUpdater } from './app-updater.ts';
import { menuTemplate } from './menu.ts';
import { SetupIncomplete } from '../../src/setup-incomplete.ts';
import { startVoice, type Voice } from './voice/start.ts';

// The build rewrites `import.meta.url` to this source file, so this is `app/` in the checkout (see app/build.ts).
const appDir = fileURLToPath(new URL('..', import.meta.url));
const preload = join(appDir, 'out/preload.cjs');
/** APP-10's Vite dev server, when running the renderer in dev mode. */
const devUrl = process.env.SERRA_RENDERER_URL || undefined;
const isAppPage = (url: string): boolean => isAppUrl(url, { fileRoot: appDir, devUrl });

/** The renderer's page: the dev server, the built renderer (APP-10), or a placeholder until it exists. */
const pageUrl = (): string => {
  if (devUrl) return devUrl;
  const built = join(appDir, 'out/renderer/index.html');
  return pathToFileURL(existsSync(built) ? built : join(appDir, 'main/placeholder.html')).href;
};

/** The AppImage file Serra was started from (its runtime sets `APPIMAGE`): what an update replaces on Linux. */
const appImageFile = process.platform === 'linux' ? process.env.APPIMAGE || null : null;
// Started as a Linux AppImage, drop the image's own folders that `AppRun` put in the search paths, before anything is
// spawned or a service unit is written (appimage-env.logic.ts). Nothing to do anywhere else.
if (process.platform === 'linux') {
  for (const [name, value] of Object.entries(appImageEnvFixes(process.env))) {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
}
// Opened from Finder, the packaged app has launchd's short PATH; add where Homebrew installs `op` and friends.
if (app.isPackaged) process.env.PATH = toolPath(process.env.PATH, homedir());

// `--smoke` checks the window's isolation and the bridge, then quits. It uses throwaway prefs.
const smoke = process.argv.includes('--smoke');
const smokeUserData = smoke ? mkdtempSync(join(tmpdir(), 'serra-app-smoke-')) : null;
if (smokeUserData) app.setPath('userData', smokeUserData);
/** Where profiles are made and found. The smoke test's are its own, so this Mac's profiles never show in its checks. */
const profileRoot = smokeUserData ? join(smokeUserData, 'profiles') : defaultProfileRoot;

/** The menubar item. While it exists, closing the window leaves the app (and the daemon) running. */
let tray: SerraTray | null = null;
/** macOS notifications (APP-24). */
let notifications: SerraNotifications | null = null;
/** Watches the profile's `knowledge/proposals/` and tells the window (APP-26). */
let proposals: ProposalsFollower | null = null;
/** Watches the profile's `agent-backend.json` and tells the window when custom ACP agents change on disk. */
let agentBackendWatch: AgentBackendFollower | null = null;
/** The voice bubble (app/main/voice): ⌥Space, or Talk to Serra in the menubar. */
let voice: Voice | null = null;
/** Shares the profile in use with the `serra` command, and follows `serra profile use` (src/active-profile.ts). */
let activeProfile: ActiveProfileFollower | null = null;

const start = async (): Promise<void> => {
  // The saved theme applies to native parts before any window opens, and follows every save (APP-28).
  const stored = followTheme(electronPrefs(), nativeTheme);
  // `electron . --profile x` has the app folder at argv[1]; the packaged app (APP-17) starts its arguments there.
  const argument = profileArgument(process.argv.slice(app.isPackaged ? 1 : 2)) || undefined;
  if (!smoke) {
    // Opened from Finder there is no argument: remember the profile so later launches find it (docs/app/install.md).
    const saved = stored.get().profileDir;
    const discovered = argument || saved ? [] : profilesUnder(defaultProfileRoot);
    const remember = profileToRemember(startupProfile({ argument, saved, discovered }), saved);
    if (remember) stored.set({ ...stored.get(), profileDir: remember });
  }
  const push: NonNullable<CoreContext['push']> = (channel, payload) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed() && !target.webContents.isDestroyed()) target.webContents.send(pushChannel(channel), payload);
    }
  };
  const profileDirOrNull = (): string | null => argument ?? stored.get().profileDir;
  // Live status from the profile's status.sock; it follows the profile when Settings picks another one.
  const status = socketStatusSource(profileDirOrNull());
  // Every listed profile's status at once (SB-11): the switcher, the menubar rows and notifications.
  const presence = presenceMap();
  /** The last list of profiles main read, for the menubar's rows and the notifications' titles. */
  let listed: ProfilesView | null = null;
  const prefs: typeof stored = {
    get: () => stored.get(),
    set: (next) => {
      const before = profileDirOrNull();
      stored.set(next);
      // Each profile's notifications follow its own daemon, so a switch reports nothing.
      if (profileDirOrNull() !== before) { push('profiles', null); refreshProfiles(); activeProfile?.record(profileDirOrNull()); voice?.profileChanged(); }
      status.follow(profileDirOrNull());
      proposals?.follow(profileDirOrNull());
      agentBackendWatch?.follow(profileDirOrNull());
      tray?.refresh();
    },
  };
  /**
   * The running Serra.app: `.../Serra.app/Contents/MacOS/Serra`, three folders up. On Linux, the AppImage file; without
   * one (an unpacked build) Serra can't replace itself, and the Updates screen says so.
   */
  const bundlePath = !app.isPackaged ? null : process.platform === 'linux' ? appImageFile : join(app.getPath('exe'), '../../..');
  // SERRA_UPDATES_FEED (QA's fake feed) turns updates on in a copy run from source; installing then opens the disk image.
  // In a packaged app only a feed on this Mac is accepted, so an environment variable can't point updates elsewhere.
  const loopback = (value: string): boolean => {
    try { const url = new URL(value); return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname); } catch { return false; }
  };
  const feed = process.env.SERRA_UPDATES_FEED && (!app.isPackaged || loopback(process.env.SERRA_UPDATES_FEED))
    ? process.env.SERRA_UPDATES_FEED : undefined;
  let window: BrowserWindow | null = null;
  const windowFocused = (): boolean => Boolean(window && !window.isDestroyed() && window.isVisible() && window.isFocused());
  let openUpdates = (): void => {};
  const shownUpdateNotifications = new Set<Notification>();
  const updateNotifier = createUpdateNotificationTracker({
    getNotifiedAvailable: () => stored.get().updateNotifiedVersion,
    setNotifiedAvailable: (version) => stored.set({ ...stored.get(), updateNotifiedVersion: version }),
  });
  let lastTrayUpdateKey = '';
  const handleAppUpdate = (view: AppUpdateView): void => {
    if (!smoke) {
      const plan = updateNotifier.onUpdate(view, { windowFocused: windowFocused() });
      if (plan && Notification.isSupported()) {
        const notification = new Notification({ title: plan.title, body: plan.body });
        const done = (): void => { shownUpdateNotifications.delete(notification); };
        notification.on('click', () => { done(); openUpdates(); });
        notification.on('close', done);
        notification.on('failed', (_event, error) => { done(); console.error('[serra] could not show update notification:', error); });
        shownUpdateNotifications.add(notification);
        notification.show();
      }
    }
    push('appUpdate', view);
    const trayItem = trayUpdateItem(view);
    const key = trayItem ? `${trayItem.label}|${trayItem.enabled}` : '';
    if (key !== lastTrayUpdateKey) { lastTrayUpdateKey = key; tray?.refresh(); }
  };
  const appUpdater: AppUpdater = createAppUpdater({
    current: app.getVersion(),
    arch: process.arch,
    platform: process.platform,
    unavailable: smoke ? 'Updates are off in the smoke test.' : app.isPackaged || feed ? null : 'Running from source. Pull the repository to update.',
    dir: join(app.getPath('userData'), 'updates'),
    // Electron's net follows the system's proxy settings. Files it writes carry no quarantine flag.
    fetch: (url, init) => net.fetch(url, init),
    feedUrl: releasesUrl({ SERRA_UPDATES_FEED: feed }),
    relaunchArgs: process.argv.slice(1),
    bundlePath,
    getChoice: () => stored.get().includePrereleases,
    setChoice: (choice) => stored.set({ ...stored.get(), includePrereleases: choice }),
    quit: () => app.quit(),
    openPath: async (path) => { const error = await shell.openPath(path); if (error) throw new Error(error); },
    reveal: (path) => shell.showItemInFolder(path),
    push: handleAppUpdate,
    log: (line) => console.log(`[serra] app update: ${line}`),
  });
  const timers: NodeJS.Timeout[] = [];
  const every = (firstMs: number, everyMs: number, task: () => void): void => {
    if (smoke) return;
    timers.push(setTimeout(() => { task(); timers.push(setInterval(task, everyMs)); }, firstMs));
  };
  // Look for a new release 15 seconds after launch, then every 6 hours. Nothing downloads without a click.
  every(15_000, 6 * 60 * 60_000, () => { void appUpdater.check(); });
  const quitGuards: (() => Promise<unknown> | null)[] = [];
  const profileDir = (): string => {
    const directory = profileDirOrNull();
    // The window shows its setup state for this, never the message.
    if (!directory) throw new SetupIncomplete();
    return directory;
  };
  const runtime = { version: app.getVersion(), electron: process.versions.electron ?? '', node: process.versions.node, platform: process.platform };
  // A Linux AppImage's files are gone once it quits, so the `serra` command runs from a copy of them.
  const cliCopy: CliCopy | null = process.platform === 'linux' && app.isPackaged && process.env.APPIMAGE
    ? { root: profileRoot, version: app.getVersion(), findNode: () => findNode(profileDirOrNull() ?? profileRoot) }
    : null;
  /** The AppImage this runs from (Linux only): what the applications menu entry opens. Null on macOS. */
  const appImage = app.isPackaged ? appImageOf(process.platform, process.env) : null;
  // Settings › Appearance's Applications menu: only a Linux AppImage has it (app-menu.ts). The smoke test's entry goes
  // in its own throwaway folder, never this computer's menu, and its window shows no first-launch notice.
  const menu = appImage ? appMenu({
    appImage,
    dataHome: smokeUserData ? join(smokeUserData, 'data') : dataHome(process.env, homedir()),
    iconPng: () => {
      const icon = nativeImage.createFromPath(join(appDir, '../assets/brand/serra-icon.png'));
      if (icon.isEmpty()) throw new Error('This copy of Serra has no icon (assets/brand/serra-icon.png). Reinstall Serra.');
      return icon.resize({ width: 512, height: 512, quality: 'best' }).toPNG();
    },
    offeredFile: join(app.getPath('userData'), 'app-menu-offered'),
  }) : null;
  if (menu && smoke) menu.offered();
  // What only this Mac can do: its dialogs, the Finder, the Trash and the browser, and the app's own prefs.
  const host: HostContext = {
    prefs,
    runtime,
    profileDirOrNull,
    profileDir,
    appUpdater,
    // Settings › Command line: `serra` runs this executable as Node on the bundle in this app folder; from an AppImage,
    // the computer's Node on a copy of it (cli-install.ts).
    cli: { home: homedir(), executable: app.getPath('exe'), appDir, ...(cliCopy ? { copy: cliCopy } : {}) },
    ...(menu ? { appMenu: menu } : {}),
    trashItem: (path) => shell.trashItem(path),
    chooseFolder: async ({ title, buttonLabel, defaultPath }) => {
      const options = { title, buttonLabel, properties: ['openDirectory' as const, 'createDirectory' as const], ...(defaultPath && existsSync(defaultPath) ? { defaultPath } : {}) };
      const owner = BrowserWindow.getFocusedWindow();
      const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    // The smoke test drives Add ACP agent in the window, so it confirms itself, saying what it was asked.
    confirm: async ({ message, detail, confirmLabel }) => {
      if (smoke) { console.log('[serra] smoke confirm:', JSON.stringify({ message, detail })); return true; }
      const options = { type: 'warning' as const, message, detail, buttons: [confirmLabel, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true };
      const owner = BrowserWindow.getFocusedWindow();
      const result = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
      return result.response === 0;
    },
    openExternal: (url) => shell.openExternal(url),
    openPath: async (path) => {
      const error = await shell.openPath(path);
      if (error) throw new Error(error);
    },
  };
  // After an update, an installed `serra` moves to a copy of this version (and the copy before it stays).
  if (cliCopy && host.cli && !smoke) {
    refreshCli({ ...host.cli, copy: cliCopy }).then(
      (wrote) => { if (wrote) console.log(`[serra] serra command now runs ${cliCopy.version}`); },
      (error: unknown) => console.error('[serra] could not update the serra command:', error),
    );
  }
  // The engine, in this process: every profile on this Mac.
  const context: CoreContext = {
    host,
    appUpdater,
    botFollowsApp: app.isPackaged,
    guardQuit: (pending) => { quitGuards.push(pending); },
    // A bot update switching releases holds its profile's folder; the window waits for it before switching away.
    switchBlocked: () => (quitGuards.some((guard) => guard() !== null) ? 'A bot update is switching versions. Try again when it finishes.' : null),
    every,
    expectStop: (dir) => { const target = dir ?? profileDirOrNull(); if (target) notifications?.expectStop(resolve(target)); },
    presence,
    profileDirs: () => (listed?.profiles ?? []).map((profile) => profile.dir),
    profileDirOrNull,
    profileDir,
    profilePinned: argument !== undefined,
    profileRoot,
    selectProfile: selectProfileIn(prefs),
    status,
    runtime: { version: runtime.version, platform: runtime.platform },
    push: (channel, payload) => {
      push(channel, payload);
      // Added, removed, moved or recoloured: the menubar lists them again.
      if (channel === 'profiles') refreshProfiles();
    },
  };
  proposals = followProposals(() => context.push?.('proposals', null));
  proposals.follow(profileDirOrNull());
  agentBackendWatch = followAgentBackend(() => context.push?.('agentBackend', null));
  agentBackendWatch.follow(profileDirOrNull());
  // Servers this Mac is paired with (SB-32). The smoke test pairs with nothing and keeps its file in its own folder.
  const pairingRoot = smokeUserData ? join(smokeUserData, 'servers') : defaultProfileRoot;
  const pairing = serverPairing({
    root: pairingRoot,
    // Off macOS there is no Keychain: device tokens go in an owner-only file beside `servers.json`.
    secrets: process.platform === 'darwin' ? keychainStore() : fileSecretStore(join(pairingRoot, DEVICE_SECRETS_FILE)),
    // `Alexs-MacBook-Air.local` → `Alexs MacBook Air`: how the server lists this Mac.
    device: (hostname().split('.')[0] ?? '').replaceAll('-', ' '),
  });
  // How each paired server is doing (SB-33): one event stream per server, for the menubar and Settings › Servers.
  const health = serverHealth({ servers: () => pairing.list(), client: (id) => pairing.client(id), log: (line) => console.error(line), appVersion: app.getVersion() });
  let healthTimer: NodeJS.Timeout | null = null;
  health.subscribe(() => {
    // A burst (a server's profiles reporting in) is one push and one redraw.
    if (healthTimer) return;
    healthTimer = setTimeout(() => { healthTimer = null; push('servers', health.snapshot()); tray?.refresh(); }, 100);
  });
  if (!smoke) health.sync();
  // After sleep the streams are stale: connect again now instead of waiting out the backoff.
  powerMonitor.on('resume', () => health.retry());
  // Moves and restores (SB-34): this Mac's side, and the runner that spans it and the servers. The window names this
  // side the same way (app/renderer/platform.logic.ts).
  const here = process.platform === 'darwin' ? 'this Mac' : 'this computer';
  const moves = movesRunner({
    root: profileRoot,
    pairing,
    health,
    local: localMoveHost({
      root: profileRoot,
      name: here,
      install: async (dir) => {
        const node = await findNode(dir);
        // launchd's plist and pnpm both find Node beside it, as the bot's own updates do.
        if (!(process.env.PATH ?? '').split(delimiter).includes(dirname(node))) process.env.PATH = `${dirname(node)}${delimiter}${process.env.PATH ?? ''}`;
        const outcome = await installService(dir, { node, log: (line) => console.log(`[serra] ${basename(dir)}: ${line}`) });
        if (!outcome.ok) throw new Error(`It didn’t start on ${here}: ${outcome.error}`);
      },
      trash: (path) => shell.trashItem(path),
      secrets: secretPort({ keychain: process.platform === 'darwin' }),
      expectStop: (dir) => context.expectStop?.(dir),
    }),
    push: (view) => push('move', view),
    changed: (left) => {
      // The profile in use just left this Mac: the window shows another one.
      const active = profileDirOrNull();
      if (left && active && resolve(active) === resolve(left)) {
        const next = listed?.profiles.find((profile) => resolve(profile.dir) !== resolve(left))?.dir ?? null;
        context.selectProfile(next);
      }
      context.push?.('profiles', null);
    },
  });
  // A move left part way (a quit, a server away) settles when the app is back, and when a server answers again.
  let movesSeen = '';
  health.subscribe(() => {
    const up = health.snapshot().filter((server) => server.state === 'up').map((server) => server.id).join(',');
    if (up === movesSeen) return;
    movesSeen = up;
    if (!smoke) void moves.settleAll();
  });
  if (!smoke) void moves.settleAll();
  const engine = createEngine(context);
  voice = startVoice({
    appDir, preload, pageUrl, isAppUrl: isAppPage, handlers: engine, quiet: smoke,
    showAt: (route) => showAt(route),
    scrub: (text) => scrub(text),
    prefs: { get: () => prefs.get().voice, set: (voice) => prefs.set({ ...prefs.get(), voice }) },
    identity: () => {
      const dir = profileDirOrNull();
      try {
        const profile = dir ? readProfileFile(dir) : null;
        return { bot: profile?.bot.name ?? null, owner: profile?.owner.name ?? null };
      } catch { return { bot: null, owner: null }; }
    },
  });
  const handlers = routeHandlers(appHandlers(host), serverHandlers(pairing, health, app.getVersion()), moves.handlers, voice.handlers, engine);
  // Stops the app causes itself don't notify; wrapped before registering so the window and menubar share it.
  expectStopsFrom(handlers, () => context.expectStop?.());
  /** Reads the list again (which also tells the presence map whom to follow), then redraws the menubar. */
  let reading: Promise<void> | null = null;
  let again = false;
  function refreshProfiles(): void {
    if (reading) { again = true; return; }
    reading = Promise.resolve(handlers.profiles.list()).then((view) => { listed = view; tray?.refresh(); }, (error: unknown) => {
      console.error('[serra] could not list profiles:', error);
    }).finally(() => {
      reading = null;
      if (again) { again = false; refreshProfiles(); }
    });
  }
  /** Profiles in ⌘ order for the menubar, with live status. Empty with one profile or when pinned. */
  const trayProfiles = (): TrayProfile[] => {
    if (!listed || listed.pinned) return [];
    const local: TrayProfile[] = listed.profiles.map((profile) => ({
      dir: profile.dir, name: profile.name, color: profile.color, setupDone: profile.setupDone, status: presence.status(profile.dir),
    }));
    // A server's profiles follow this Mac's, in the order the server lists them, each with its server (SB-33).
    const taken = new Set(local.map((profile) => profile.color));
    const free = listed.palette.filter((color) => !taken.has(color));
    const remote: TrayProfile[] = health.snapshot().flatMap((server) => server.profiles.map((profile) => ({
      dir: `${server.id}/${profile.id}`, name: profile.name, color: '', setupDone: true, status: profile.status,
      server: { id: server.id, name: server.name, state: server.state, skew: server.skew },
    })));
    remote.forEach((profile, index) => { profile.color = free[index % Math.max(1, free.length)] ?? listed?.palette[0] ?? '#2b2b30'; });
    const all = [...local, ...remote];
    return all.length < 2 ? [] : all;
  };
  const isActive = (dir: string): boolean => { const active = profileDirOrNull(); return active !== null && resolve(active) === resolve(dir); };
  /** Makes `dir` the profile in use. False when it can't be (pinned, a bot update under way): the window opens as it is. */
  const switchTo = async (dir: string): Promise<boolean> => {
    if (isActive(dir)) return true;
    const ref = listed?.profiles.find((profile) => profile.dir === resolve(dir))?.ref;
    if (!ref) return false;
    try { await handlers.profiles.switch(ref); return true; }
    catch (error) { console.error('[serra] could not switch profiles:', error); return false; }
  };
  // Another profile's status changed: the window's switcher and the menubar show it.
  const pushPresence = (): void => { push('presence', presence.snapshot()); tray?.refresh(); };
  let presenceTimer: NodeJS.Timeout | null = null;
  presence.subscribe({
    // Reports come in bursts (each job's counts); one push covers a burst.
    status: () => { if (!presenceTimer) presenceTimer = setTimeout(() => { presenceTimer = null; pushPresence(); }, 100); },
    profiles: () => { refreshProfiles(); },
  });
  registerHandlers(ipcMain, handlers, isAppPage);
  // Started with --profile, the window is pinned and isn't the profile in use; the smoke test keeps to its own folder.
  if (!argument && !smoke) {
    activeProfile = followActiveProfile({ root: profileRoot, shown: profileDirOrNull, switchProfile: (ref) => Promise.resolve(handlers.profiles.switch(ref)) });
    activeProfile.record(profileDirOrNull());
  }

  let resendStatus = (): void => {};
  const open = async (): Promise<BrowserWindow> => {
    const created = createMainWindow({ preload, prefs, isAppUrl: isAppPage });
    window = created;
    const forwarder = forwardStatus(status, {
      isDestroyed: () => created.isDestroyed() || created.webContents.isDestroyed(),
      send: (channel, payload) => created.webContents.send(pushChannel(channel), payload),
    });
    // A (re)load drops what the page was sent, so send the current status again once it is ready.
    created.webContents.on('did-finish-load', () => forwarder.resend());
    created.on('closed', () => { forwarder.stop(); if (window === created) window = null; });
    resendStatus = () => forwarder.resend();
    await created.loadURL(pageUrl());
    return created;
  };

  const show = (): void => {
    if (!window) { void open(); return; }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  /** Shows the window on a route (clicking a notification). A window opened fresh starts on that screen. */
  const showAt = async (target: string): Promise<void> => {
    if (!window) {
      prefs.set({ ...prefs.get(), lastScreen: targetScreen(target) });
      await open();
    } else show();
    app.focus({ steal: true });
    context.push?.('navigate', target);
  };
  openUpdates = () => { void showAt('/settings/updates').catch((error: unknown) => console.error('[serra] could not open updates:', error)); };
  const checkForUpdates = (): void => { openUpdates(); void appUpdater.check(); };
  app.on('second-instance', show);
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(
    () => { void showAt('/setup').catch((error: unknown) => console.error('[serra] could not open setup:', error)); },
    process.platform,
    checkForUpdates,
  )));
  // A bot switch stops the old bot before starting the new one: quitting halfway would leave none running.
  let waitingToQuit = false;
  app.on('before-quit', (event) => {
    const pending = quitGuards.map((guard) => guard()).filter((p): p is Promise<unknown> => p !== null);
    if (!pending.length) return;
    event.preventDefault();
    console.log('[serra] waiting for the bot switch to finish before quitting');
    // Without a word, Quit would look ignored for the few seconds the switch takes.
    if (!waitingToQuit && Notification.isSupported()) new Notification({ title: 'Serra', body: 'Finishing the bot restart, then quitting.' }).show();
    waitingToQuit = true;
    void Promise.allSettled(pending).then(() => app.quit());
  });
  app.on('will-quit', () => {
    for (const timer of timers) clearTimeout(timer);
    stopToolChecks();
    for (const notification of shownUpdateNotifications) notification.close();
    shownUpdateNotifications.clear();
    voice?.close(); voice = null;
    notifications?.stop(); notifications = null; tray?.destroy(); tray = null; proposals?.close(); proposals = null; agentBackendWatch?.close(); agentBackendWatch = null; activeProfile?.close(); activeProfile = null; status.close();
    health.close();
    if (healthTimer) clearTimeout(healthTimer);
    pairing.close();
    if (presenceTimer) clearTimeout(presenceTimer);
    presence.close();
  });
  try {
    tray = createTray({
      iconsDir: join(appDir, '../assets/brand'),
      status,
      profileSelected: () => profileDirOrNull() !== null,
      restart: async () => { await handlers.bot.restart(); },
      openWindow: () => { show(); app.focus({ steal: true }); },
      talk: () => voice?.toggle(),
      profiles: trayProfiles,
      appUpdate: () => appUpdater.view(),
      openUpdates,
      actions: {
        openServer: (id) => { void showAt(`/settings/servers?server=${id}`).catch((error: unknown) => console.error('[serra] could not open Servers:', error)); },
        open: (dir) => { void switchTo(dir).then(() => { show(); app.focus({ steal: true }); }); },
        newTask: (dir) => { void switchTo(dir).then((ok) => (ok ? showAt('/jobs/new') : undefined)).catch((error: unknown) => console.error('[serra] could not open New task:', error)); },
        // The profile in use goes through the window's handlers, so the two share one restart at a time.
        restart: async (dir) => {
          if (isActive(dir)) { await handlers.bot.restart(); return; }
          if (!hasServiceHost(process.platform)) throw new Error('Restarting a bot needs launchd or systemd.');
          context.expectStop?.(dir);
          await restartBot(dir);
        },
        stop: async (dir) => {
          if (isActive(dir)) { await handlers.bot.stop(); return; }
          if (!hasServiceHost(process.platform)) throw new Error('Stopping a bot needs launchd or systemd.');
          context.expectStop?.(dir);
          await stopBot(dir);
        },
      },
    });
  } catch (error) {
    // The window still works without the menubar item; `--smoke` fails on it.
    if (smoke) throw error;
    console.error('[serra] could not create the menubar item:', error);
  }
  try {
    notifications = startNotifications({
      feeds: presence,
      describe: jobFrom(handlers, profileDirOrNull),
      // Clicking switches to that profile first (UX rule G6). If it can't switch, the window opens without the job.
      open: (dir, target) => {
        void switchTo(dir).then((ok) => showAt(ok ? target : '/jobs/needs-you')).catch((error: unknown) => console.error('[serra] could not open the window:', error));
      },
      namesProfiles: () => listed !== null && !listed.pinned && listed.profiles.length > 1,
    });
  } catch (error) {
    if (smoke) throw error;
    console.error('[serra] could not start notifications:', error);
  }
  refreshProfiles();
  // macOS keeps the app open with no window; clicking the Dock icon brings one back.
  app.on('activate', () => { if (!window) void open(); });
  const first = await open();
  if (smokeUserData) {
    const ok = await runSmokeChecks(first, () => resendStatus(), { appDir, home: smokeUserData });
    // `app.exit` skips `will-quit`, so clean up here.
    for (const notification of shownUpdateNotifications) notification.close();
    shownUpdateNotifications.clear();
    notifications?.stop();
    voice?.close();
    tray?.destroy();
    proposals?.close();
    agentBackendWatch?.close();
    status.close();
    presence.close();
    health.close();
    pairing.close();
    rmSync(smokeUserData, { recursive: true, force: true });
    app.exit(ok ? 0 : 1);
  }
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // The menubar item keeps the app running with no window, so the owner can still see and restart the bot.
  app.on('window-all-closed', () => { if (smoke || (process.platform !== 'darwin' && !tray)) app.quit(); });
  // Don't `await app.whenReady()` at top level: Electron emits `ready` only after the ESM entry finishes evaluating.
  app.whenReady().then(start).catch((error: unknown) => { console.error('[serra] failed to start:', error); app.exit(1); });
}
