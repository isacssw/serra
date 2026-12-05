// An AppImage starts the app through its `AppRun`, which puts the image's own folders (`$APPDIR`, a mount under /tmp
// that changes on every launch and is gone once the app quits) in front of PATH, LD_LIBRARY_PATH, XDG_DATA_DIRS and
// GSETTINGS_SCHEMA_DIR. Left there, the bot's systemd unit would get that PATH (`serviceUnit` copies it), and every
// tool the app runs would find the AppImage's files first. main/index.ts applies these fixes before anything spawns.

/** The search paths `AppRun` adds `$APPDIR` folders to. */
const APPIMAGE_PATH_VARS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR'] as const;

/**
 * The variables to change so no entry points into the AppImage's mount: each one's value without those entries, or
 * null when nothing is left (unset it). Empty when this isn't an AppImage (`APPIMAGE` and `APPDIR` unset), so
 * macOS and every other launch are untouched.
 */
export const appImageEnvFixes = (env: Readonly<Record<string, string | undefined>>): Record<string, string | null> => {
  if (!env.APPIMAGE || !env.APPDIR) return {};
  const appDir = env.APPDIR.replace(/\/+$/, '');
  if (!appDir.startsWith('/')) return {};
  const inside = (entry: string): boolean => {
    const path = entry.replace(/\/+$/, '');
    return path === appDir || path.startsWith(`${appDir}/`);
  };
  const fixes: Record<string, string | null> = {};
  for (const name of APPIMAGE_PATH_VARS) {
    const value = env[name];
    if (value === undefined) continue;
    const entries = value.split(':');
    const kept = entries.filter((entry) => !inside(entry));
    if (kept.length === entries.length) continue;
    fixes[name] = kept.some((entry) => entry !== '') ? kept.filter((entry) => entry !== '').join(':') : null;
  }
  return fixes;
};
