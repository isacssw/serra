// Puts the voice bubble into the app: the speech helper, the pill window (made the first time it is needed), the global
// shortcut, and the coordinator over the engine's own task and job calls. `SERRA_VOICE_DEMO=1` swaps the engine for
// simulated jobs, and `SERRA_VOICE_FILE` listens to a recording instead of the microphone, for demos.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { globalShortcut, shell, type BrowserWindow } from 'electron';
import type { Handlers, VoiceView } from '../../../src/api.ts';
import { pushChannel } from '../bridge.ts';
import { demoEngine } from './demo.ts';
import { startHelper } from './helper.ts';
import { createVoiceSession, type VoiceEngine, type VoiceSession } from './session.ts';
import type { Identity } from './voice.logic.ts';
import { createPillWindow, placePill } from './window.ts';

type EngineHandlers = { tasks: Handlers<'tasks'>; jobs: Handlers<'jobs'>; bot: Handlers<'bot'> };

/** Tried in order: the first that no other app holds is the bubble's. */
const HOTKEYS = ['Alt+Space', 'Control+Alt+Space'];

const JOB_PATHS = { 'needs you': '/jobs/needs-you', running: '/jobs/running', done: '/jobs/done' } as const;

const SETTINGS_URLS = {
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  voices: 'x-apple.systempreferences:com.apple.Accessibility-Settings.extension?SpokenContent',
};

export interface VoiceOptions {
  appDir: string;
  preload: string;
  pageUrl: () => string;
  isAppUrl: (url: string) => boolean;
  handlers: EngineHandlers;
  /** Shows the main window on a route, as a notification click does. */
  showAt: (route: string) => Promise<void>;
  scrub: (text: string) => string;
  /** The active profile's bot and owner names, for "who are you". */
  identity: () => Identity;
  /** The smoke test: the bridge answers, but no shortcut is taken and no helper starts. */
  quiet?: boolean;
}

export interface Voice extends Pick<VoiceSession, 'handlers' | 'profileChanged'> {
  toggle(): void;
  close(): void;
}

/** Built by `pnpm app:build` into app/out, which the packaged app carries as it is. */
const helperPath = (appDir: string): string => join(appDir, 'out/native/serra-voice');

const engineOver = (handlers: EngineHandlers, identity: () => Identity): VoiceEngine => ({
  start: async (text) => await handlers.tasks.start(text),
  list: async () => await handlers.jobs.list(),
  chat: async (run) => await handlers.jobs.chat(run),
  reply: async (run, text) => { await handlers.jobs.reply(run, text); },
  answer: async (threadId, requestId, answers) => { await handlers.jobs.answer(threadId, requestId, answers); },
  startBot: async () => { await handlers.bot.start(); },
  identity: async () => identity(),
});

export const startVoice = (options: VoiceOptions): Voice => {
  const demo = process.env.SERRA_VOICE_DEMO === '1';
  const engine = demo ? demoEngine() : engineOver(options.handlers, options.identity);
  const utteranceFile = process.env.SERRA_VOICE_FILE;
  let pill: BrowserWindow | null = null;
  let latest: VoiceView | null = null;

  const ensurePill = (): BrowserWindow => {
    if (pill && !pill.isDestroyed()) return pill;
    const created = createPillWindow({ preload: options.preload, url: `${options.pageUrl()}#/voice-pill`, isAppUrl: options.isAppUrl });
    // A reload (or the first load) gets the current view straight away.
    created.webContents.on('did-finish-load', () => { if (latest) created.webContents.send(pushChannel('voice'), latest); });
    created.on('closed', () => { if (pill === created) pill = null; });
    pill = created;
    return created;
  };

  // The shortcut is taken first, so the view names the one that was free; it calls the session made just below.
  let toggle = (): void => {};
  let hotkey: string | null = null;
  for (const accelerator of options.quiet ? [] : HOTKEYS) {
    try {
      if (globalShortcut.register(accelerator, () => toggle())) { hotkey = accelerator; break; }
    } catch (error) { console.error(`[serra] voice: could not register ${accelerator}:`, error); }
  }
  if (!hotkey && !options.quiet) console.error('[serra] voice: no shortcut was free; use the menubar’s Talk to Serra');

  const session = createVoiceSession({
    engine,
    demo,
    ...(utteranceFile && existsSync(utteranceFile) ? { utteranceFile } : {}),
    hotkey,
    scrub: options.scrub,
    helper: (onEvent) => options.quiet ? null : startHelper(helperPath(options.appDir), onEvent, (line) => console.error(line)),
    host: {
      show: () => {
        const window = ensurePill();
        if (!window.isVisible()) placePill(window);
        window.showInactive();
      },
      hide: () => { if (pill && !pill.isDestroyed()) { pill.setIgnoreMouseEvents(true, { forward: true }); pill.hide(); } },
      interactive: (on) => { if (pill && !pill.isDestroyed()) pill.setIgnoreMouseEvents(!on, { forward: true }); },
      focus: () => { if (pill && !pill.isDestroyed()) { pill.setIgnoreMouseEvents(false); pill.focus(); } },
      push: (view) => {
        latest = view;
        if (pill && !pill.isDestroyed() && !pill.webContents.isDestroyed()) pill.webContents.send(pushChannel('voice'), view);
      },
      openJob: (threadId) => {
        void engine.list().then((jobs) => {
          const job = jobs.find((row) => row.chat?.threadId === threadId);
          return options.showAt(job ? `${JOB_PATHS[job.group]}?job=${encodeURIComponent(job.key)}` : '/jobs/running');
        }).catch((error: unknown) => console.error('[serra] voice: could not open the job:', error));
      },
      openLink: (url) => { if (/^https?:\/\//.test(url)) void shell.openExternal(url); },
      openSettings: (what) => { void shell.openExternal(SETTINGS_URLS[what]); },
    },
  });

  toggle = () => session.toggle();

  return {
    handlers: session.handlers,
    toggle,
    profileChanged: () => session.profileChanged(),
    close: () => {
      if (hotkey) globalShortcut.unregister(hotkey);
      session.close();
      if (pill && !pill.isDestroyed()) pill.destroy();
      pill = null;
    },
  };
};
