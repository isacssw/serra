// The window's platform, read once from the user agent, and its words (platform.logic.ts). Shortcut hints (shell/keys.ts)
// read the same value, so the words and the hints always agree.
import { platformOf, platformWords } from './platform.logic.ts';

export const platform = platformOf(typeof navigator !== 'undefined' ? navigator.userAgent : '');

/** The words the screens use for this computer, the Keychain and the menu bar. */
export const words = platformWords(platform);
