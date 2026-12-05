// Settings › Appearance's Applications menu row and the first launch's notice (app/main/app-menu.ts adds the entry).
// Pure data and functions: imported by `node --test` as well as the renderer.
import type { AppMenuState } from '../../../../src/api.ts';
import { SETUP_PATH } from '../../setup/setup.logic.ts';

/** Only Linux asks main at all: on a Mac the row and the notice never exist, and no call is made. */
export const asksForAppMenu = (platform: string): boolean => platform === 'linux';

/** What the row shows, or null for no row (macOS, or Linux not run from an AppImage). */
export interface AppMenuRow {
  description: string;
  /** Add's label, or null once the entry is there and opens this AppImage. */
  add: string | null;
  remove: boolean;
}

export const appMenuRow = (platform: string, state: AppMenuState | null): AppMenuRow | null => {
  if (!asksForAppMenu(platform) || !state?.available) return null;
  if (!state.installed) return { description: 'Open Serra from your desktop’s applications menu, like any other app.', add: 'Add', remove: false };
  if (state.stale) return { description: 'Serra’s entry in the applications menu opens another copy of Serra. Add it again to open this one.', add: 'Add again', remove: true };
  return { description: 'Serra is in your desktop’s applications menu.', add: null, remove: true };
};

/** The first launch's notice: once, only from an AppImage with no entry, never during setup. */
export const showsAppMenuOffer = (platform: string, state: AppMenuState | null, pathname: string): boolean =>
  asksForAppMenu(platform) && state?.available === true && state.offer && !pathname.startsWith(SETUP_PATH);

export const APP_MENU_OFFER = {
  title: 'Add Serra to the applications menu?',
  body: 'Then you can open it like any other app, without finding the AppImage. You can change this in Settings › Appearance.',
};
