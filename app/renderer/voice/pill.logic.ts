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
 * The caption cut into words and the spaces between them, each marked by where the voice has got to (`upTo`, a character
 * offset): words before it are said, the one it is in is being said, the rest are ahead.
 */
export const captionPieces = (text: string, upTo: number, speaking: boolean): CaptionPiece[] => {
  const pieces: CaptionPiece[] = [];
  const pattern = /(\s+)|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const state: WordState = !speaking || end <= upTo ? 'said' : start < upTo ? 'now' : 'ahead';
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

/** The capsule's second line: where the words go, or what is happening to them. */
export const statusLine = (view: Pick<VoiceView, 'phase' | 'target' | 'ring' | 'typing' | 'available'>): string => {
  const where = view.target.kind === 'new' ? 'a new job' : view.target.title;
  switch (view.phase) {
    case 'listening': return `To ${where}`;
    case 'thinking': return 'Catching the last words…';
    case 'review': return `Sending to ${where}`;
    case 'sending': return `Sending to ${where}…`;
    case 'speaking': return `Next words to ${where}`;
    case 'idle': return view.typing ? `To ${where} · Return to send` : `To ${where}`;
  }
};
