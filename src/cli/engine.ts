// The engine the `serra` command runs (docs/cli.md): the same handlers the Mac app runs (src/handlers), in this
// process, over a headless context for one profile folder. Nothing listens: changes land in the profile's files, which
// the app and the bot already follow. Only the calls `commands.ts` names are made; this file hands out no others.
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { readActiveProfile, writeActiveProfile } from '../active-profile.ts';
import { codeRoot, defaultProfileRoot } from '../config.ts';
import { createEngine, type EngineHandlers } from '../handlers/index.ts';
import type { CoreContext, HostPort } from '../handlers/context.ts';
import { profileName, profilesUnder } from '../profiles.ts';
import { isRecord } from '../lib/guards.ts';
import { SetupIncomplete } from '../setup-incomplete.ts';
import { socketStatusSource } from '../status-source.ts';

const IN_THE_APP = 'That needs the Serra app: the serra command doesn’t open windows or folders.';

/** What the command can do for the engine: nothing that needs a window, a dialog or a click. */
const cliHost: HostPort = {
  openPath: () => Promise.reject(new Error(IN_THE_APP)),
};

/** This Serra's version, from its package.json. */
export const serraVersion = (): string => {
  try {
    const value: unknown = JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8'));
    return isRecord(value) && typeof value.version === 'string' ? value.version : 'unknown';
  } catch { return 'unknown'; }
};

/**
 * The profile a command acts on: `--profile` (a path, or a profile's folder or bot name), else `SERRA_PROFILE` or
 * `BOT_PROFILE`, else the one in use (`active-profile.json`), else the only profile there is. Null when none of those
 * names one; throws when `--profile` names no profile here.
 */
export const resolveProfileDir = (root: string, named: string | null, env: NodeJS.ProcessEnv): string | null => {
  const given = named ?? (env.SERRA_PROFILE || env.BOT_PROFILE || null);
  if (given) {
    if (given.includes('/')) return resolve(given);
    const lower = given.toLowerCase();
    const matches = profilesUnder(root).filter((dir) => basename(dir).toLowerCase() === lower || profileName(dir).toLowerCase() === lower);
    if (matches.length !== 1) throw new Error(`No single profile is named ${JSON.stringify(given)}. Run \`serra profile list\` for the names.`);
    return resolve(matches[0]!);
  }
  const active = readActiveProfile(root);
  if (active) return active;
  const all = profilesUnder(root);
  return all.length === 1 ? resolve(all[0]!) : null;
};

export interface CliEngine {
  handlers: EngineHandlers;
  /** The profile folder in use, or null. A `profile use` changes it. */
  profileDir(): string | null;
  close(): void;
}

export const cliEngine = ({ root = defaultProfileRoot, profileDir, platform = process.platform, build = createEngine }: {
  root?: string; profileDir: string | null; platform?: string;
  /** Makes the handlers over the context. Tests hand in fakes for Telegram, the Keychain and the service. */
  build?: (context: CoreContext) => EngineHandlers;
}): CliEngine => {
  let dir = profileDir ? resolve(profileDir) : null;
  const status = socketStatusSource(dir);
  const context: CoreContext = {
    profileDir: () => { if (!dir) throw new SetupIncomplete(); return dir; },
    profileDirOrNull: () => dir,
    profileRoot: root,
    selectProfile: (next) => {
      writeActiveProfile(root, next);
      dir = next ? resolve(next) : null;
      status.follow(dir);
    },
    status,
    runtime: { version: serraVersion(), platform },
    host: cliHost,
  };
  return { handlers: build(context), profileDir: () => dir, close: () => status.close() };
};
