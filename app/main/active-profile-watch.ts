// The app follows the profile in use shared with the `serra` command (src/active-profile.ts): it records the one the
// window shows in `active-profile.json`, and when `serra profile use` names another listed profile there, it switches
// through the engine's `profiles.switch`, so a pinned window or a bot update under way still refuses. Free of
// Electron, so tests drive it with a real folder.
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { readActiveProfile, writeActiveProfile } from '../../src/active-profile.ts';
import { findProfiles } from '../../src/profiles.ts';
import { watchActiveProfile, type ProfileWatcher } from '../../src/profile-reload.ts';

export interface ActiveProfileFollower {
  /** Records `dir` (the profile the window shows now, or null) as the one in use. */
  record(dir: string | null): void;
  close(): void;
}

export interface ActiveProfileOptions {
  /** The profiles folder that holds `active-profile.json`. */
  root: string;
  /** The profile the window shows, or null. */
  shown(): string | null;
  /** The engine's `profiles.switch`. */
  switchProfile(ref: string): Promise<unknown>;
  debounceMs?: number;
  log?: (message: string) => void;
}

export const followActiveProfile = ({
  root, shown, switchProfile, debounceMs = 150, log = (message: string) => console.error(message),
}: ActiveProfileOptions): ActiveProfileFollower => {
  const same = (a: string | null, b: string | null): boolean => (a === null ? b === null : b !== null && resolve(a) === resolve(b));
  const changed = (): void => {
    const named = readActiveProfile(root);
    // Gone, or naming a folder that's no longer a profile: nothing to follow. Already shown: our own write, or a no-op.
    if (!named || same(named, shown())) return;
    const ref = findProfiles(root, shown()).find((profile) => same(profile.dir, named))?.ref;
    if (!ref) return;
    switchProfile(ref).catch((error: unknown) => {
      log(`[serra] did not switch to the profile serra picked: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  // Watching only costs the live switch when it fails: the window keeps showing the profile it has.
  try { mkdirSync(root, { recursive: true, mode: 0o700 }); } catch { /* the watch below reports it */ }
  let watcher: ProfileWatcher | null = watchActiveProfile(root, changed, {
    debounceMs,
    onError: (error) => log(`[serra] not watching ${root} for the profile in use: ${error.message}`),
  });
  return {
    record(dir) {
      try { writeActiveProfile(root, dir); }
      catch (error) { log(`[serra] could not record the profile in use: ${error instanceof Error ? error.message : String(error)}`); }
    },
    close() {
      watcher?.close();
      watcher = null;
    },
  };
};
