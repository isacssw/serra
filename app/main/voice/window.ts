// The voice bubble's window: a transparent, frameless panel that floats over every Space (full-screen ones too) and
// never takes focus from the app in front until it is clicked. Its transparent margin lets clicks pass through to what
// is behind; only the bubble itself takes them (`interactive`). It loads the app's own page at `#/voice-pill`, with the
// same locked-down web preferences as the main window. The page never gets the microphone: the speech helper holds it.
import { BrowserWindow, screen, shell } from 'electron';
import { isExternalUrl, windowOptions } from '../window-options.ts';

const PILL_WIDTH = 560;
const PILL_HEIGHT = 420;
/** Gap between the bubble and the bottom of the screen's work area. */
const MARGIN = 28;

export const createPillWindow = ({ preload, url, isAppUrl }: { preload: string; url: string; isAppUrl: (url: string) => boolean }): BrowserWindow => {
  const { webPreferences } = windowOptions(preload, { width: PILL_WIDTH, height: PILL_HEIGHT, maximized: false });
  const pill = new BrowserWindow({
    width: PILL_WIDTH,
    height: PILL_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: 'Serra voice',
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
    // Its earcons play without a click first; it never takes focus to get one.
    webPreferences: { ...webPreferences, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
  });
  pill.setAlwaysOnTop(true, 'floating');
  pill.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  pill.setIgnoreMouseEvents(true, { forward: true });

  const { webContents } = pill;
  webContents.setWindowOpenHandler(({ url: target }) => {
    if (isExternalUrl(target)) void shell.openExternal(target);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', (event, target) => { if (!isAppUrl(target)) event.preventDefault(); });
  webContents.on('will-attach-webview', (event) => event.preventDefault());
  // Permissions: the default session is shared with the main window, whose handler (window.ts) refuses everything but
  // clipboard writes, microphone included. Setting one here would replace it, so none is set.
  void pill.loadURL(url);
  return pill;
};

/** Puts the bubble at the bottom centre of the screen the pointer is on. */
export const placePill = (pill: BrowserWindow): void => {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  pill.setBounds({
    x: Math.round(area.x + (area.width - PILL_WIDTH) / 2),
    y: Math.round(area.y + area.height - PILL_HEIGHT - MARGIN),
    width: PILL_WIDTH,
    height: PILL_HEIGHT,
  });
};
