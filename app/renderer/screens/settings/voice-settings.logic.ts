// Settings › Voice: a key press read as the bubble's new shortcut, and the installed voices as the picker lists them.
// Pure.
import type { VoiceOption } from '../../../../src/api.ts';

/** What a key press carries, as a KeyboardEvent has it. */
export interface KeyPress { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

const NAMED: Record<string, string> = {
  Space: 'Space', Enter: 'Return', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Escape: 'Escape',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`',
};

/** The key itself, by its place on the keyboard (so ⌥ changing the character doesn't matter), or null for a modifier. */
const keyOf = (code: string): string | null => {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F(?:[1-9]|1\d|2[0-4])$/.test(code)) return code;
  return NAMED[code] ?? null;
};

export type ShortcutRead =
  | { kind: 'waiting' }
  | { kind: 'cancel' }
  | { kind: 'shortcut'; accelerator: string }
  | { kind: 'invalid'; reason: string };

/**
 * A key press while recording: Esc alone cancels, modifiers alone keep waiting, and a key needs ⌘, ⌃ or ⌥ with it
 * (a function key may stand alone), so typing in other apps never calls the bubble. Electron's accelerator form.
 */
export const readShortcut = (press: KeyPress): ShortcutRead => {
  const modifiers = [press.ctrlKey && 'Control', press.altKey && 'Alt', press.shiftKey && 'Shift', press.metaKey && 'Command'].filter((part): part is string => Boolean(part));
  if (press.code === 'Escape' && !modifiers.length) return { kind: 'cancel' };
  const key = keyOf(press.code);
  if (!key) return { kind: 'waiting' };
  const strong = press.ctrlKey || press.altKey || press.metaKey;
  if (!strong && !/^F\d+$/.test(key)) return { kind: 'invalid', reason: 'Use ⌘, ⌃ or ⌥ with the key, so typing elsewhere never opens the bubble.' };
  return { kind: 'shortcut', accelerator: [...modifiers, key].join('+') };
};

const SYMBOLS: Record<string, string> = { Control: '⌃', Ctrl: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Command: '⌘', Cmd: '⌘', CommandOrControl: '⌘' };

/** A shortcut as keycaps, in the Mac's order and symbols: `Control+Alt+Space` → ⌃ ⌥ Space. */
export const keycaps = (accelerator: string): string[] => accelerator.split('+').filter(Boolean).map((part) => SYMBOLS[part] ?? part);

const QUALITY_GROUP: Record<VoiceOption['quality'], string> = { premium: 'Premium', enhanced: 'Enhanced', compact: 'Standard' };
const PLACES: Record<string, string> = {
  'en-US': 'US', 'en-GB': 'UK', 'en-AU': 'Australia', 'en-IE': 'Ireland', 'en-IN': 'India', 'en-ZA': 'South Africa',
  'en-NZ': 'New Zealand', 'en-CA': 'Canada', 'en-SG': 'Singapore', 'en-SC': 'Scotland',
};

/** The automatic choice, as the picker's value. */
export const AUTOMATIC = 'auto';

export interface VoiceRow { value: string; label: string; detail?: string; group?: string }

/** The picker: Automatic first, then the voices under Premium, Enhanced and Standard, each with where it's from. */
export const voiceRows = (voices: readonly VoiceOption[], inUse: string | null): VoiceRow[] => [
  { value: AUTOMATIC, label: 'Automatic', detail: inUse ? `the best installed: ${inUse}` : 'the best installed' },
  ...(['premium', 'enhanced', 'compact'] as const).flatMap((quality) => voices
    .filter((voice) => voice.quality === quality)
    .map((voice) => ({ value: voice.id, label: voice.name, detail: PLACES[voice.language] ?? voice.language, group: QUALITY_GROUP[quality] }))),
];

/** A nudge when nothing better than the standard voices is installed. */
export const needsBetterVoice = (voices: readonly VoiceOption[]): boolean => voices.length > 0 && voices.every((voice) => voice.quality === 'compact');

/** The modifiers held during a press, as keycaps in the Mac's order: what the recorder shows before the key comes. */
export const heldKeycaps = (press: Pick<KeyPress, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): string[] =>
  [press.ctrlKey && '⌃', press.altKey && '⌥', press.shiftKey && '⇧', press.metaKey && '⌘'].filter((part): part is string => Boolean(part));
