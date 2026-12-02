// The profile in use, shared by the Mac app and the `serra` command (docs/cli.md): `active-profile.json` in the
// profiles folder. The app writes it on launch and on every switch, and follows it, so `serra profile use` switches the
// open window too. On a Linux server, with no app, only the command reads and writes it. A new file, so an older app
// that doesn't know it reads nothing different.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writeFileAtomic } from './lib/atomic.ts';
import { isRecord, isString } from './lib/guards.ts';

export const ACTIVE_PROFILE_FILE = 'active-profile.json';

/** The profile folder `active-profile.json` names, when it still holds a profile; otherwise null. */
export const readActiveProfile = (root: string): string | null => {
  try {
    const value: unknown = JSON.parse(readFileSync(join(root, ACTIVE_PROFILE_FILE), 'utf8'));
    if (!isRecord(value) || !isString(value.dir) || !value.dir) return null;
    const dir = resolve(value.dir);
    return existsSync(join(dir, 'profile.json')) ? dir : null;
  } catch { return null; }
};

/** Records `dir` as the profile in use (null: none). Writes nothing when the file already says so. */
export const writeActiveProfile = (root: string, dir: string | null): void => {
  const next = dir ? resolve(dir) : null;
  let before: unknown;
  try { before = JSON.parse(readFileSync(join(root, ACTIVE_PROFILE_FILE), 'utf8')); } catch { before = undefined; }
  if (isRecord(before) && (before.dir ?? null) === next) return;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(root, ACTIVE_PROFILE_FILE), `${JSON.stringify({ version: 1, dir: next }, null, 2)}\n`);
};
