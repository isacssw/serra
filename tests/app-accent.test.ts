// The accent pref (Graphite and four tinted palettes): saved and read back, an older prefs file opens on Graphite, the
// window's tokens follow, every palette reads at WCAG AA in light and dark, and ⌘K switches it.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Accent } from '../app/main/bridge.ts';
import { defaultPrefs, mergePrefs, readPrefs } from '../app/main/prefs.ts';
import { PILL_GLASS } from '../app/renderer/voice/pill.logic.ts';
import { accents, applyAccent, createAccentStore, palettes, switchAccentAction, tokenNames, type AccentRoot, type Pair, type TokenName } from '../app/renderer/accent.logic.ts';
import type { ActionContext } from '../app/renderer/commands/registry.ts';

test('accent pref: Graphite by default, each palette saves and reads back, a bad one is refused', () => {
  assert.equal(defaultPrefs.accent, 'graphite');
  for (const accent of accents) {
    const saved = mergePrefs(defaultPrefs, { accent });
    assert.equal(saved.accent, accent);
    assert.equal(readPrefs(JSON.parse(JSON.stringify(saved))).accent, accent);
  }
  assert.throws(() => mergePrefs(defaultPrefs, { accent: 'neon' }), /accent must be one of graphite, iris, tide, jade, dune/);
});

test('accent pref: a prefs file from before accents opens on Graphite and keeps everything else', () => {
  const before = { theme: 'dark', lastScreen: '/knowledge/pages', window: { width: 1200, height: 800, maximized: false } };
  const prefs = readPrefs(before);
  assert.equal(prefs.accent, 'graphite');
  assert.equal(prefs.theme, 'dark');
  assert.equal(prefs.lastScreen, '/knowledge/pages');
  // A hand-edited or future value falls back the same way.
  assert.equal(readPrefs({ ...before, accent: 'sepia' }).accent, 'graphite');
});

const fakeRoot = (): AccentRoot & { props: Map<string, string> } => {
  const props = new Map<string, string>();
  return { dataset: {}, props, style: { setProperty: (name, value) => { props.set(name, value); }, removeProperty: (name) => props.delete(name) } };
};

test('applyAccent: a palette sets every colour token on <html>; Graphite removes them all', () => {
  const root = fakeRoot();
  applyAccent('iris', root);
  assert.equal(root.dataset.accent, 'iris');
  assert.equal(root.props.size, tokenNames.length);
  assert.match(root.props.get('--color-accent') ?? '', /^light-dark\(oklch\(.+\), oklch\(.+\)\)$/);
  applyAccent('tide', root);
  assert.equal(root.dataset.accent, 'tide');
  applyAccent('graphite', root);
  assert.equal(root.dataset.accent, undefined);
  assert.equal(root.props.size, 0);
});

// OKLCH (or #rrggbb[aa]) to sRGB and WCAG 2 contrast, composited over what is behind it.
type Rgba = { rgb: [number, number, number]; a: number };
const parse = (css: string): Rgba => {
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(css);
  if (hex) {
    const n = hex[1]!;
    return { rgb: [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255) as Rgba['rgb'], a: hex[2] ? parseInt(hex[2], 16) / 255 : 1 };
  }
  const m = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(css);
  assert.ok(m, `not a colour: ${css}`);
  const [L, C, h] = [Number(m[1]), Number(m[2]), Number(m[3]) * Math.PI / 180];
  const [a, b] = [C * Math.cos(h), C * Math.sin(h)];
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s];
  const gamma = (v: number): number => { const c = Math.min(1, Math.max(0, v)); return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; };
  return { rgb: linear.map(gamma) as Rgba['rgb'], a: m[4] ? Number(m[4]) : 1 };
};
const over = (top: Rgba, bottom: Rgba): Rgba => ({ rgb: top.rgb.map((v, i) => v * top.a + bottom.rgb[i]! * (1 - top.a)) as Rgba['rgb'], a: 1 });
const luminance = ({ rgb }: Rgba): number => {
  const [r, g, b] = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (fg: Rgba, bg: Rgba): number => {
  const [x, y] = [luminance(over(fg, bg)), luminance(bg)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

const surfaces: TokenName[] = ['canvas', 'sidebar', 'panel', 'raised', 'overlay', 'control', 'control-hover', 'field'];

test('every palette reads at WCAG AA in light and dark: text on every surface and on a selected row, the accent, focus', () => {
  const low: string[] = [];
  for (const accent of accents) {
    for (const [mode, half] of [['light', 0], ['dark', 1]] as const) {
      const token = (name: TokenName): Rgba => parse((palettes[accent].tokens[name] satisfies Pair)[half]);
      const check = (what: string, ratio: number, min: number): void => { if (ratio < min) low.push(`${accent} ${mode}: ${what} ${ratio.toFixed(2)}:1`); };
      const selected = over(token('selected'), token('canvas'));
      for (const text of ['ink', 'muted', 'faint'] as const) {
        for (const surface of surfaces) check(`${text} on ${surface}`, contrast(token(text), token(surface)), 4.5);
        check(`${text} on a selected row`, contrast(token(text), selected), 4.5);
      }
      check('the accent button\'s label', contrast(token('accent-ink'), token('accent')), 4.5);
      for (const state of ['accent-hover', 'accent-press'] as const) {
        check(`the accent button's label on ${state}`, contrast(token('accent-ink'), over(token(state), token('panel'))), 4.5);
      }
      check('a chart or meter on canvas', contrast(token('data'), token('canvas')), 3);
      for (const surface of ['canvas', 'panel', 'overlay'] as const) check(`the focus ring on ${surface}`, contrast(token('focus'), token(surface)), 3);
      check('the accent on canvas', contrast(token('accent'), token('canvas')), 3);
    }
  }
  assert.deepEqual(low, []);
});

test('accent store and ⌘K: Switch accent… lists every palette, marks the current one, and switches', async () => {
  const applied: Accent[] = [];
  const store = createAccentStore({ apply: (accent) => applied.push(accent), save: async (accent) => accent });
  store.load('sepia' as Accent);
  assert.equal(store.current(), 'graphite');
  const action = switchAccentAction(store);
  const context: ActionContext = { bridge: null, navigate: () => {}, toast: () => {} };
  const choices = await action.argument?.choices?.(context);
  assert.deepEqual(choices?.map((choice) => choice.label), ['Graphite', 'Iris', 'Tide', 'Jade', 'Dune']);
  assert.equal(choices?.[0]?.detail, 'Current');
  await action.run(context, 'jade');
  assert.equal(store.current(), 'jade');
  assert.deepEqual(applied, ['graphite', 'jade']);
  await assert.rejects(async () => action.run(context, 'sepia'), /Pick Graphite, Iris, Tide, Jade, Dune/);
});

test('the voice bubble\'s focus ring and picker check read at 3:1 in every palette, even over a white window', () => {
  const rgba = (css: string): Rgba => {
    const parts = /rgba?\(([^)]+)\)/.exec(css)?.[1]?.split(',').map(Number) ?? [];
    return { rgb: [parts[0]! / 255, parts[1]! / 255, parts[2]! / 255], a: parts[3] ?? 1 };
  };
  const glass = over(rgba(PILL_GLASS.top), { rgb: [1, 1, 1], a: 1 });
  const low: string[] = [];
  for (const accent of accents) {
    // The bubble is always dark: the dark half of each pair. The ring is drawn 2px outside a control, on the glass;
    // the check sits on the current row, tinted with 16% of the same colour (pill.css).
    const lifted = parse(palettes[accent].tokens.data[1]);
    const row = over({ ...lifted, a: 0.16 }, glass);
    for (const [what, back] of [['the focus ring on the glass', glass], ['the check on the current row', row]] as const) {
      const ratio = contrast(lifted, back);
      if (ratio < 3) low.push(`${accent}: ${what} ${ratio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(low, []);
});
