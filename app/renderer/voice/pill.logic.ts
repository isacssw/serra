// The voice bubble's pure half: how its words, keys and states read. Pill.tsx draws them.
import type { VoiceView } from '../../../src/api.ts';

/** Electron's accelerator as a Mac shows it: `Control+Alt+Space` reads `⌃⌥Space`. */
export const hotkeyLabel = (accelerator: string | null): string | null => {
  if (!accelerator) return null;
  const symbols: Record<string, string> = { Control: '⌃', Ctrl: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Command: '⌘', Cmd: '⌘', CommandOrControl: '⌘' };
  const parts = accelerator.split('+');
  const key = parts.pop() ?? '';
  return `${parts.map((part) => symbols[part] ?? part).join('')}${key === 'Space' ? ' Space' : key}`;
};

type WordState = 'said' | 'now' | 'ahead';
export interface CaptionPiece { text: string; state: WordState }

/**
 * The caption cut into words and the spaces between them, each marked by where the voice has got to. `upTo` is a
 * character offset: while speaking, the end of the word being said (the speech helper reports each word as it starts,
 * as its start plus its length), so words that end before it are said, the one it falls in or ends at is being said,
 * and the rest are ahead. Not speaking, it is all said.
 */
export const captionPieces = (text: string, upTo: number, speaking: boolean): CaptionPiece[] => {
  const pieces: CaptionPiece[] = [];
  const pattern = /(\s+)|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const state: WordState = !speaking || end < upTo ? 'said' : start < upTo ? 'now' : 'ahead';
    pieces.push({ text: match[0], state: match[1] ? (state === 'now' ? 'said' : state) : state });
  }
  return pieces;
};

type Activity = NonNullable<VoiceView['activity']>;

export const activityLabel: Record<Activity['state'], string> = {
  starting: 'Starting',
  working: 'Working',
  waiting: 'Needs you',
  done: 'Replied',
  failed: 'Stopped',
};

/** How long ago, short: `now`, `12s`, `3m`, `1h`. */
export const elapsed = (since: number, now: number): string => {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  if (seconds < 2) return 'now';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
};

/** The colour family the orb takes in each moment. */
export type Mood = 'rest' | 'listen' | 'think' | 'speak' | 'attention' | 'error';

export const moodOf = (view: Pick<VoiceView, 'phase' | 'card' | 'elsewhere' | 'notice'>): Mood => {
  if (view.phase === 'listening') return 'listen';
  if (view.phase === 'thinking' || view.phase === 'sending' || view.phase === 'review') return 'think';
  if (view.phase === 'speaking') return 'speak';
  if (view.card || view.elsewhere) return 'attention';
  if (view.notice?.tone === 'error') return 'error';
  return 'rest';
};

/**
 * The capsule's second line: where the words go (the ↵ before it says "to"), or what is happening to them. The job's
 * name reads as it does in the picker: "New job" or the job's title.
 */
export const statusLine = (view: Pick<VoiceView, 'phase' | 'target' | 'ring' | 'typing' | 'available'>): string => {
  const where = view.target.kind === 'new' ? 'New job' : view.target.title;
  switch (view.phase) {
    case 'listening': return where;
    case 'thinking': return 'Catching the last words…';
    case 'review': return `Sending to ${view.target.kind === 'new' ? 'a new job' : where}`;
    case 'sending': return `Sending to ${view.target.kind === 'new' ? 'a new job' : where}…`;
    case 'speaking': return where;
    case 'idle': return view.typing ? `${where} · Return to send` : where;
  }
};

/** The picker's arrow keys: the row a key moves to from `index` among `count`, wrapping, or null for any other key. */
export const pickerMove = (index: number, key: string, count: number): number | null => {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowDown': return (index + 1) % count;
    case 'ArrowUp': return (index - 1 + count) % count;
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return null;
  }
};

/**
 * The bubble's glass and the greys of its words. It floats over any app, so its look is its own, the app's dark look;
 * tests/voice.test.ts holds every grey to WCAG AA (4.5:1) on the lightest glass over a white window, where it reads worst.
 * Pill.tsx sets them on the stage as `--vp-*`.
 */
export const PILL_GLASS = { top: 'rgba(34, 35, 42, 0.95)', middle: 'rgba(20, 21, 27, 0.96)', bottom: 'rgba(14, 15, 19, 0.97)' } as const;
/** How much a control lifts off the glass (`--vp-raise`), and as much again under the pointer. */
export const PILL_RAISE = 0.07;
export const PILL_INK = {
  /** Words: what was heard, what Serra says. */
  ink: 'rgb(244, 244, 246)',
  /** Second lines and icons on a raised control. */
  soft: 'rgba(235, 237, 245, 0.74)',
  /** Hints, times and where the words go, also on a control or a hovered row. */
  faint: 'rgba(235, 237, 245, 0.62)',
  /** Serra's words the voice hasn't reached yet. */
  ahead: 'rgba(235, 237, 245, 0.55)',
} as const;

/** The stage's custom properties, from the values above. */
export const pillStyle = (): Record<string, string> => ({
  '--vp-glass': `linear-gradient(180deg, ${PILL_GLASS.top} 0%, ${PILL_GLASS.middle} 55%, ${PILL_GLASS.bottom} 100%)`,
  '--vp-raise': `rgba(255, 255, 255, ${PILL_RAISE})`,
  '--vp-raise-hover': `rgba(255, 255, 255, ${PILL_RAISE * 2})`,
  '--vp-ink': PILL_INK.ink,
  '--vp-soft': PILL_INK.soft,
  '--vp-faint': PILL_INK.faint,
  '--vp-ahead': PILL_INK.ahead,
});

/** Whether the bubble's card has anything to show above the capsule. */
export const hasResponse = (view: Pick<VoiceView, 'activity' | 'caption' | 'card' | 'elsewhere' | 'notice'>): boolean =>
  view.activity !== null || view.caption !== null || view.card !== null || view.elsewhere !== null || view.notice !== null;
