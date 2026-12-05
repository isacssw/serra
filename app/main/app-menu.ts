// Settings › Appearance's Applications menu: Add writes `dev.serra.app.desktop` to `~/.local/share/applications`
// (or `$XDG_DATA_HOME/applications`), opening the AppImage the app runs from, with Serra's icon beside it in the
// hicolor theme; Remove deletes both. The text is app-menu.logic.ts's. Free of Electron: the icon's bytes come in as
// a function, so tests drive it with a temp folder.
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppMenuState } from '../../src/api.ts';
import { writeFileAtomic } from '../../src/lib/atomic.ts';
import { appMenuPaths, appMenuState, desktopEntry } from './app-menu.logic.ts';

export interface AppMenuOptions {
  /** The AppImage the app runs from (`APPIMAGE`), or null: then nothing shows and nothing can be added. */
  appImage: string | null;
  /** The data folder (`dataHome` in app-menu.logic.ts). */
  dataHome: string;
  /** The icon as a 512×512 PNG. */
  iconPng: () => Buffer;
  /** Remembers that the first launch's notice was shown: a file in the app's own folder. */
  offeredFile: string;
  /** Default: runs `update-desktop-database` on the applications folder, if the computer has it. */
  refresh?: (applications: string) => Promise<void>;
}

/** The freedesktop tool that rebuilds a folder's entry cache (desktop-file-utils). */
const UPDATE_DATABASE = 'update-desktop-database';

/** Tells the desktop the folder changed. Many desktops watch it anyway, so a missing or failing tool is fine. */
const updateDesktopDatabase = (applications: string): Promise<void> => new Promise((done) => {
  execFile(UPDATE_DATABASE, [applications], { timeout: 15_000 }, () => done());
});

const readText = (path: string): string | null => {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
};

export const appMenu = (options: AppMenuOptions) => {
  const paths = appMenuPaths(options.dataHome);
  const refresh = options.refresh ?? updateDesktopDatabase;
  const state = (): AppMenuState => appMenuState({
    appImage: options.appImage,
    entry: options.appImage ? readText(paths.desktopFile) : null,
    offered: existsSync(options.offeredFile),
  });
  const appImage = (): string => {
    if (!options.appImage) throw new Error('Only Serra’s AppImage on Linux can add itself to the applications menu.');
    return options.appImage;
  };
  return {
    paths,
    state,
    add: async (): Promise<AppMenuState> => {
      const image = appImage();
      const entry = desktopEntry({ appImage: image, icon: paths.icon });
      mkdirSync(dirname(paths.icon), { recursive: true });
      writeFileSync(paths.icon, options.iconPng());
      mkdirSync(paths.applications, { recursive: true });
      writeFileAtomic(paths.desktopFile, entry, { mode: 0o644 });
      // The umask can take bits off the mode the file was made with; the desktop reads it as any entry.
      chmodSync(paths.desktopFile, 0o644);
      await refresh(paths.applications);
      return state();
    },
    remove: async (): Promise<AppMenuState> => {
      appImage();
      rmSync(paths.desktopFile, { force: true });
      rmSync(paths.icon, { force: true });
      await refresh(paths.applications);
      return state();
    },
    offered: (): void => {
      mkdirSync(dirname(options.offeredFile), { recursive: true });
      writeFileSync(options.offeredFile, `${new Date().toISOString()}\n`);
    },
  };
};

export type AppMenu = ReturnType<typeof appMenu>;
