// Settings › Appearance's Applications menu, the pure half (app-menu.ts does the files): where the entry and its icon
// go, and the entry's text. Only a Linux AppImage offers it: the image is one file the desktop doesn't know about
// until an entry in `~/.local/share/applications` points at it. An in-app update replaces that same file, so the
// entry keeps working. Free of Node and Electron values, so `node --test` checks the text.
import type { AppMenuState } from '../../src/api.ts';

/**
 * The entry's name and the window's class, after package.json's `desktopName`: Electron takes the class (Wayland's
 * app_id, X11's WM_CLASS) from it, and electron-builder names the AppImage's own entry and its `StartupWMClass` the same.
 */
export const DESKTOP_ID = 'dev.serra.app';

/** Where the entry and the icon go, under the data folder (`$XDG_DATA_HOME`, or `~/.local/share`). */
export interface AppMenuPaths {
  /** `<data>/applications`, which `update-desktop-database` reads. */
  applications: string;
  desktopFile: string;
  icon: string;
}

/** `$XDG_DATA_HOME` when it is an absolute path (the spec says to ignore a relative one), else `~/.local/share`. */
export const dataHome = (env: Readonly<Record<string, string | undefined>>, home: string): string => {
  const value = env.XDG_DATA_HOME;
  return value && value.startsWith('/') ? value.replace(/\/+$/, '') || '/' : `${home.replace(/\/+$/, '')}/.local/share`;
};

export const appMenuPaths = (data: string): AppMenuPaths => ({
  applications: `${data}/applications`,
  desktopFile: `${data}/applications/${DESKTOP_ID}.desktop`,
  icon: `${data}/icons/hicolor/512x512/apps/${DESKTOP_ID}.png`,
});

/** The AppImage the app runs from, when it is one on Linux; null everywhere else (macOS, a checkout, a .deb). */
export const appImageOf = (platform: string, env: Readonly<Record<string, string | undefined>>): string | null => {
  const image = env.APPIMAGE;
  return platform === 'linux' && image && image.startsWith('/') ? image : null;
};

/** A line break, tab or other control character: a desktop entry's line can't hold one. */
const hasControl = (text: string): boolean => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** A path as a desktop entry's string value: backslashes doubled. A path with a line break or control character has no safe form. */
const stringValue = (path: string): string => {
  if (hasControl(path)) throw new Error(`The path ${JSON.stringify(path)} has a control character, so no applications menu entry can name it.`);
  return path.replaceAll('\\', '\\\\');
};

/**
 * One `Exec=` argument, quoted per the Desktop Entry spec: in double quotes, with `"`, `` ` ``, `$` and `\` escaped
 * by a backslash; then, as for any string value, each backslash doubled; and `%` written `%%`, as field codes use it.
 */
export const execArgument = (argument: string): string => {
  if (hasControl(argument)) throw new Error(`The path ${JSON.stringify(argument)} has a control character, so no applications menu entry can name it.`);
  const quoted = `"${argument.replace(/["`$\\]/g, '\\$&')}"`;
  return quoted.replaceAll('\\', '\\\\').replaceAll('%', '%%');
};

/** The entry: opens the AppImage at `appImage`, with the icon at `icon`, under Development. */
export const desktopEntry = ({ appImage, icon }: { appImage: string; icon: string }): string => [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Serra',
  'Comment=Turns chat requests into coding agent threads',
  `Exec=${execArgument(appImage)}`,
  // Hidden while the AppImage isn't there (moved or deleted), instead of an entry that does nothing.
  `TryExec=${stringValue(appImage)}`,
  `Icon=${stringValue(icon)}`,
  'Terminal=false',
  'Categories=Development;',
  `StartupWMClass=${DESKTOP_ID}`,
  '',
].join('\n');

/** What Settings shows: nothing off an AppImage; otherwise whether the entry is there and opens this AppImage. */
export interface AppMenuFacts {
  appImage: string | null;
  /** The entry's text, or null when there is none. */
  entry: string | null;
  /** The first launch's notice was shown already. */
  offered: boolean;
}

export const appMenuState = ({ appImage, entry, offered }: AppMenuFacts): AppMenuState => {
  if (!appImage) return { available: false, installed: false, stale: false, offer: false };
  const installed = entry !== null;
  const stale = installed && !entry.split('\n').includes(`Exec=${execArgument(appImage)}`);
  return { available: true, installed, stale, offer: !installed && !offered };
};
