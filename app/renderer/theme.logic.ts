// The window's theme (APP-28): System, Light or Dark, from app prefs. `system` follows macOS; light and dark set
// `data-theme` on <html>, which overrides `color-scheme` (see styles.css). One store holds the choice, so the
// Appearance page and ⌘K always agree. Pure data and functions: imported by `node --test` as well as the renderer.
import type { Theme } from '../main/bridge.ts';
import type { Action } from './commands/registry.ts';
import { MAC, type PlatformWords } from './platform.logic.ts';

export const themes: readonly Theme[] = ['system', 'light', 'dark'];

export const themeLabels: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' };

const isTheme = (value: unknown): value is Theme => themes.includes(value as Theme);

/** Just what `applyTheme` touches, so tests can pass a plain object for <html>. */
export interface ThemeRoot { dataset: Record<string, string | undefined> }

/** Shows `theme` in the window at once: no reload, every light-dark() colour follows. */
export const applyTheme = (theme: Theme, root: ThemeRoot): void => {
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
};

/** One app pref shown in the window at once and saved after: the theme, the accent. */
export interface ChoiceStore<T extends string> {
  current(): T;
  subscribe(listener: () => void): () => void;
  /** The value saved in prefs at launch. Applies it without saving it again. */
  load(value: T): void;
  /**
   * Applies `value` straight away, then saves it. When saving fails, the window goes back to the value it had and the
   * error is thrown for the caller to show.
   */
  set(value: T): Promise<void>;
}

export interface ChoiceIo<T extends string> {
  apply(value: T): void;
  /** Saves the value in prefs and returns the one saved. */
  save(value: T): Promise<T>;
}

export const createChoiceStore = <T extends string>(
  name: string, values: readonly T[], labels: Record<T, string>, fallback: T, { apply, save }: ChoiceIo<T>,
): ChoiceStore<T> => {
  const valid = (value: unknown): value is T => values.includes(value as T);
  let current: T = fallback;
  const listeners = new Set<() => void>();
  const show = (next: T): void => {
    current = next;
    apply(next);
    for (const listener of listeners) listener();
  };
  return {
    current: () => current,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    load: (next) => show(valid(next) ? next : fallback),
    set: async (next) => {
      if (!valid(next)) throw new Error(`${name} must be ${values.map((value) => labels[value]).join(', ')}.`);
      const before = current;
      show(next);
      try {
        const saved = await save(next);
        // Another change may have come in while this one saved; the latest one wins.
        if (current === next && saved !== next) show(saved);
      } catch (error) {
        if (current === next) show(before);
        throw error;
      }
    },
  };
};

/** main sets macOS's `nativeTheme` from the saved prefs. */
export type ThemeStore = ChoiceStore<Theme>;

export const createThemeStore = (io: ChoiceIo<Theme>): ThemeStore => createChoiceStore('Theme', themes, themeLabels, 'system', io);

/** The Appearance page's control, in ⌘K: Switch theme… then System, Light or Dark. */
export const switchThemeAction = (store: ThemeStore, words: PlatformWords = MAC): Action => ({
  id: 'app:theme',
  title: 'Switch theme…',
  group: 'Actions',
  keywords: ['theme', 'appearance', 'dark mode', 'light mode', 'system', 'colour', 'color'],
  button: 'Settings › Appearance › Theme',
  argument: {
    placeholder: 'Theme',
    hint: `System follows ${words.system}.`,
    choices: async () => themes.map((value) => ({
      value,
      label: themeLabels[value],
      ...(value === store.current() ? { detail: 'Current' } : {}),
    })),
  },
  run: async (_context, value = '') => {
    if (!isTheme(value)) throw new Error('Pick System, Light or Dark.');
    await store.set(value);
  },
});
