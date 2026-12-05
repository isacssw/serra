// The computer's own words: a Mac says "this Mac", keeps tokens in the Keychain and starts the bot from the menu bar;
// Linux (and any other system) says "this computer", keeps tokens in the profile's .env and has a tray. Pure: the
// window takes its platform from platform.ts, and `node --test` passes either.

export interface PlatformWords {
  /** macOS: the Keychain is there, and shortcuts use ⌘. */
  mac: boolean;
  /** This computer, mid-sentence: `this Mac`. */
  here: string;
  /** The same at the start of a line: `This Mac`. */
  Here: string;
  /** The source a token pasted in the window is saved to. */
  tokenKind: 'keychain' | 'env';
  /** Where a token pasted in the window is kept, after "in" or "to": `your Keychain`. */
  tokenStore: string;
  /** Where the owner starts and stops the bot outside the window. */
  tray: string;
  /** What the System theme follows. */
  system: string;
}

const MAC_WORDS: PlatformWords = {
  mac: true, here: 'this Mac', Here: 'This Mac', tokenKind: 'keychain', tokenStore: 'your Keychain', tray: 'the menu bar', system: 'macOS',
};

const OTHER_WORDS: PlatformWords = {
  mac: false, here: 'this computer', Here: 'This computer', tokenKind: 'env', tokenStore: 'the profile .env', tray: 'the tray', system: 'your desktop’s theme',
};

/** The words for `platform`, as Node names it (`darwin`, `linux`, `win32`). */
export const platformWords = (platform: string): PlatformWords => (platform === 'darwin' ? MAC_WORDS : OTHER_WORDS);

/** The Mac's words: the default where a screen's logic is called without a platform. */
export const MAC = MAC_WORDS;

/** The platform from the window's user agent, as Node names it. Chromium says `Macintosh` on a Mac, `X11; Linux` on Linux. */
export const platformOf = (userAgent: string): string => (/Mac/.test(userAgent) ? 'darwin' : /Windows/.test(userAgent) ? 'win32' : 'linux');
