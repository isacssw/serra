// The window's accent: Graphite, the original monochrome look, or one of four palettes tinted in OKLCH. A palette
// overrides styles.css's colour tokens on <html> (each a light-dark() pair, so the theme still picks the half), and
// `data-accent` names it. Pure data and functions: imported by `node --test` as well as the renderer.
import type { Accent } from '../main/bridge.ts';
import type { Action } from './commands/registry.ts';
import { createChoiceStore, type ChoiceIo, type ChoiceStore } from './theme.logic.ts';

export const accents: readonly Accent[] = ['graphite', 'iris', 'tide', 'jade', 'dune'];

export const accentLabels: Record<Accent, string> = { graphite: 'Graphite', iris: 'Iris', tide: 'Tide', jade: 'Jade', dune: 'Dune' };

/** A colour in light mode and in dark mode. */
export type Pair = readonly [light: string, dark: string];

/** The colour tokens a palette sets: the names after `--color-` in styles.css. */
export const tokenNames = [
  'canvas', 'sidebar', 'panel', 'raised', 'overlay', 'control', 'control-hover', 'track', 'field', 'thumb',
  'ink', 'muted', 'faint', 'accent', 'accent-hover', 'accent-press', 'accent-ink', 'data', 'focus', 'ring', 'focus-field', 'selected', 'hover',
] as const;

export type TokenName = (typeof tokenNames)[number];

export interface Palette {
  label: string;
  /** What it is like, under its name in the picker. */
  note: string;
  tokens: Readonly<Record<TokenName, Pair>>;
}

const graphite: Record<TokenName, Pair> = {
  canvas: ['#ffffff', '#09090b'],
  sidebar: ['#ffffff', '#09090b'],
  panel: ['#ffffff', '#0f0f11'],
  raised: ['#f6f6f7', '#16161a'],
  overlay: ['#ffffff', '#1c1c21'],
  control: ['#ffffff', '#18181c'],
  'control-hover': ['#f6f6f7', '#202026'],
  track: ['#f1f1f3', '#0a0a0c'],
  field: ['#ffffff', '#0a0a0c'],
  thumb: ['#ffffff', '#2a2a31'],
  ink: ['#111113', '#ececef'],
  muted: ['#4d4d56', '#a1a1aa'],
  faint: ['#64646d', '#8b8b95'],
  accent: ['#111113', '#e4e4e7'],
  'accent-hover': ['#111113e0', '#e4e4e7e0'],
  'accent-press': ['#111113cc', '#e4e4e7cc'],
  'accent-ink': ['#ffffff', '#09090b'],
  data: ['#111113', '#e4e4e7'],
  focus: ['#111113', '#ececef'],
  ring: ['#1111132e', '#ececef38'],
  'focus-field': ['#3f3f46', '#a1a1aa'],
  selected: ['#0000000d', '#ffffff0f'],
  hover: ['#00000008', '#ffffff08'],
};

const oklch = (l: number, c: number, h: number, alpha?: number): string =>
  `oklch(${l} ${Number(c.toFixed(4))} ${h}${alpha === undefined ? '' : ` / ${alpha}`})`;

/**
 * A palette from one hue: light neutrals carry a trace of it (chroma `n`), dark ones half that, so a dark window stays
 * near-black and the accent carries the hue. The accent is a saturated fill with near-white text in both modes, as on
 * macOS. Lightness steps are the same for every hue, so each palette keeps Graphite's hierarchy, and text reads at
 * 4.5:1 or better on every surface in both modes (tests/app-accent.test.ts measures it).
 */
const tinted = (h: number, n: number, light: readonly [number, number], dark: readonly [number, number]): Record<TokenName, Pair> => {
  const neutral = (l: number, c: number): string => oklch(l, c, h);
  const d = n / 2;
  const accent: Pair = [oklch(light[0], light[1], h), oklch(dark[0], dark[1], h)];
  return {
    canvas: [neutral(0.994, n * 0.25), neutral(0.15, d)],
    sidebar: [neutral(0.994, n * 0.25), neutral(0.15, d)],
    panel: [neutral(0.997, n * 0.2), neutral(0.185, d)],
    raised: [neutral(0.967, n * 0.8), neutral(0.215, d * 1.1)],
    overlay: [neutral(0.999, n * 0.15), neutral(0.245, d * 1.1)],
    control: [neutral(0.999, n * 0.15), neutral(0.225, d * 1.1)],
    'control-hover': [neutral(0.967, n * 0.8), neutral(0.26, d * 1.2)],
    track: [neutral(0.955, n), neutral(0.13, d)],
    field: [neutral(0.999, n * 0.15), neutral(0.13, d)],
    thumb: [neutral(0.999, n * 0.15), neutral(0.3, d * 1.2)],
    ink: [neutral(0.21, n * 1.5), neutral(0.95, d * 0.5)],
    muted: [neutral(0.44, n * 2), neutral(0.76, d * 1.5)],
    faint: [neutral(0.505, n * 2), neutral(0.69, d * 1.6)],
    accent,
    // Hover and press go deeper, opaque, so the near-white label only gains contrast.
    'accent-hover': [oklch(light[0] * 0.9, light[1] * 0.9, h), oklch(dark[0] * 0.9, dark[1] * 0.9, h)],
    'accent-press': [oklch(light[0] * 0.82, light[1] * 0.82, h), oklch(dark[0] * 0.82, dark[1] * 0.82, h)],
    'accent-ink': [oklch(0.995, 0.005, h), oklch(0.995, 0.005, h)],
    // Charts and meters: the accent, lifted in dark mode so thin lines and bars hold their own on a near-black canvas.
    data: [accent[0], oklch(dark[0] + 0.14, dark[1], h)],
    focus: accent,
    ring: [oklch(light[0], light[1], h, 0.28), oklch(dark[0], dark[1], h, 0.45)],
    'focus-field': accent,
    selected: [oklch(light[0], light[1], h, 0.14), oklch(dark[0] + 0.06, dark[1] * 0.9, h, 0.2)],
    hover: [oklch(0.5, n * 2, h, 0.04), oklch(0.9, d, h, 0.045)],
  };
};

export const palettes: Readonly<Record<Accent, Palette>> = {
  graphite: { label: 'Graphite', note: 'No tint', tokens: graphite },
  iris: { label: 'Iris', note: 'Cool violet', tokens: tinted(280, 0.012, [0.53, 0.2], [0.56, 0.17]) },
  tide: { label: 'Tide', note: 'Clear blue', tokens: tinted(248, 0.012, [0.53, 0.17], [0.55, 0.15]) },
  jade: { label: 'Jade', note: 'Deep teal', tokens: tinted(190, 0.01, [0.5, 0.085], [0.52, 0.11]) },
  dune: { label: 'Dune', note: 'Warm terracotta', tokens: tinted(42, 0.012, [0.52, 0.12], [0.56, 0.14]) },
};

const isAccent = (value: unknown): value is Accent => accents.some((accent) => accent === value);

/** The CSS custom properties that give `accent` its colours, for <html> or for a preview that shows it. */
export const accentStyle = (accent: Accent): Record<string, string> => Object.fromEntries(tokenNames.map((name) => {
  const [light, dark] = palettes[accent].tokens[name];
  return [`--color-${name}`, `light-dark(${light}, ${dark})`];
}));

/** Just what `applyAccent` touches, so tests can pass a plain object for <html>. */
export interface AccentRoot {
  dataset: Record<string, string | undefined>;
  style: { setProperty(name: string, value: string): void; removeProperty(name: string): unknown };
}

/** Shows `accent` in the window at once. Graphite drops the overrides, so styles.css's own tokens apply. */
export const applyAccent = (accent: Accent, root: AccentRoot): void => {
  if (accent === 'graphite') {
    delete root.dataset.accent;
    for (const name of tokenNames) root.style.removeProperty(`--color-${name}`);
    return;
  }
  root.dataset.accent = accent;
  for (const [name, value] of Object.entries(accentStyle(accent))) root.style.setProperty(name, value);
};

export type AccentStore = ChoiceStore<Accent>;

export const createAccentStore = (io: ChoiceIo<Accent>): AccentStore => createChoiceStore('Accent', accents, accentLabels, 'graphite', io);

/** The Appearance page's palette picker, in ⌘K: Switch accent… then a palette. */
export const switchAccentAction = (store: AccentStore): Action => ({
  id: 'app:accent',
  title: 'Switch accent…',
  group: 'Actions',
  keywords: ['accent', 'palette', 'colour', 'color', 'appearance', 'theme', ...accents],
  button: 'Settings › Appearance › Accent',
  argument: {
    placeholder: 'Accent',
    hint: 'Each works in light and dark.',
    choices: async () => accents.map((value) => ({
      value,
      label: accentLabels[value],
      detail: value === store.current() ? 'Current' : palettes[value].note,
    })),
  },
  run: async (_context, value = '') => {
    if (!isAccent(value)) throw new Error(`Pick ${accents.map((a) => accentLabels[a]).join(', ')}.`);
    await store.set(value);
  },
});
