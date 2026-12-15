// The window's theme and accent stores (theme.logic.ts, accent.logic.ts) wired to <html> and app prefs, and hooks for
// components. A change made in the window cross-fades (styles.css, `theme` view transition); the one at launch doesn't.
import { useSyncExternalStore } from 'react';
import type { Accent, Theme } from '../main/bridge.ts';
import { serra } from './bridge.ts';
import { applyAccent, createAccentStore } from './accent.logic.ts';
import { applyTheme, createThemeStore } from './theme.logic.ts';
import { startTransition } from './view-transition.ts';

let live = false;

/** From now on a change cross-fades: called once the first screen is up. */
export const goLive = (): void => { live = true; };

const reduced = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let fades = 0;

/** Runs a change of colours as a view transition of type `theme`, so the whole window cross-fades into it. */
const crossFade = (change: () => void): void => {
  if (!live || reduced() || !document.startViewTransition) { change(); return; }
  const root = document.documentElement;
  root.dataset.crossfade = '';
  const fade = ++fades;
  const transition = startTransition(change, ['theme']);
  // A quick second pick skips this fade; only the newest one may name the window's parts again.
  const done = (): void => { if (fade === fades) delete root.dataset.crossfade; };
  if (transition) void transition.finished.finally(done);
  else done();
};

export const themeStore = createThemeStore({
  apply: (theme) => crossFade(() => applyTheme(theme, document.documentElement)),
  // Outside the app (a plain browser on the Vite dev server) the theme still applies, it just isn't saved.
  save: async (theme) => {
    const bridge = serra();
    return bridge ? (await bridge.app.setPrefs({ theme })).theme : theme;
  },
});

export const accentStore = createAccentStore({
  apply: (accent) => crossFade(() => applyAccent(accent, document.documentElement)),
  save: async (accent) => {
    const bridge = serra();
    return bridge ? (await bridge.app.setPrefs({ accent })).accent : accent;
  },
});

/** The current theme, re-rendering when it changes from anywhere (the Appearance page, ⌘K). */
export const useTheme = (): Theme => useSyncExternalStore(themeStore.subscribe, themeStore.current);

/** The current accent, re-rendering when it changes from anywhere. */
export const useAccent = (): Accent => useSyncExternalStore(accentStore.subscribe, accentStore.current);
