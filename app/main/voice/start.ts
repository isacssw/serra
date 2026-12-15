// Puts the voice bubble into the app: the speech helper, the pill window (made the first time it is needed), the global
// shortcut, and the coordinator over the engine's own task and job calls. `SERRA_VOICE_DEMO=1` swaps the engine for
// simulated jobs, and `SERRA_VOICE_FILE` listens to a recording instead of the microphone, for demos.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { globalShortcut, shell, type BrowserWindow } from 'electron';
import type { Handlers, VoiceSettings, VoiceView } from '../../../src/api.ts';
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
  /** Settings › Voice's choices, kept in the app's prefs. */
  prefs: { get(): VoiceChoices; set(next: VoiceChoices): void };
  /** The active profile's bot and owner names, for "who are you". */
  identity: () => Identity;
  /** The smoke test: the bridge answers, but no shortcut is taken and no helper starts. */
  quiet?: boolean;
}

/** What Settings › Voice keeps: null for the defaults. */
interface VoiceChoices { hotkey: string | null; voiceId: string | null }

export interface Voice extends Pick<VoiceSession, 'profileChanged'> {
  handlers: Handlers<'voice'>;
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
  /** Takes the first of `accelerators` no other app holds, letting go of the one held before. */
  const takeHotkey = (accelerators: string[]): string | null => {
    if (hotkey) globalShortcut.unregister(hotkey);
    hotkey = null;
    for (const accelerator of accelerators) {
      try {
        if (globalShortcut.register(accelerator, () => toggle())) { hotkey = accelerator; break; }
      } catch (error) { console.error(`[serra] voice: could not register ${accelerator}:`, error); }
    }
    return hotkey;
  };
  const chosen = options.prefs.get();
  if (!options.quiet) {
    // A chosen shortcut another app took since falls back to the defaults, so the bubble can still be called.
    takeHotkey(chosen.hotkey ? [chosen.hotkey, ...HOTKEYS] : HOTKEYS);
    if (!hotkey) console.error('[serra] voice: no shortcut was free; use the menubar’s Talk to Serra');
  }

  const session = createVoiceSession({
    engine,
    demo,
    ...(utteranceFile && existsSync(utteranceFile) ? { utteranceFile } : {}),
    hotkey,
    voiceId: chosen.voiceId,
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

  const settings = async (): Promise<VoiceSettings> => {
    const prefs = options.prefs.get();
    const view = session.handlers.view();
    return { available: view.available, hotkey, chosenHotkey: prefs.hotkey, voices: await session.voices(), chosenVoice: prefs.voiceId, voice: view.voice };
  };
  const handlers: Handlers<'voice'> = {
    ...session.handlers,
    settings,
    setHotkey: async (accelerator) => {
      if (options.quiet) return await settings();
      const before = hotkey;
      const taken = takeHotkey(accelerator ? [accelerator] : HOTKEYS);
      if (!taken) {
        if (before) takeHotkey([before]);
        throw new Error(accelerator ? 'Another app or macOS already uses that shortcut. Try a different one.' : 'Neither ⌥Space nor ⌃⌥Space is free.');
      }
      options.prefs.set({ ...options.prefs.get(), hotkey: accelerator });
      session.hotkeyChanged(taken);
      return await settings();
    },
    setVoice: async (id) => {
      options.prefs.set({ ...options.prefs.get(), voiceId: id });
      session.useVoice(id);
      // The helper answers the switch with the voice now in use; give it a moment to land in the view.
      await new Promise((resolve) => setTimeout(resolve, 150));
      return await settings();
    },
    preview: (id) => session.preview(id),
  };

  return {
    handlers,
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
