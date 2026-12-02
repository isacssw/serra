// Settings › Command line's Install command line tool: writes `~/.local/bin/serra`, a small shell script that runs
// the `serra` command (docs/cli.md) bundled in this app (app/out/cli/serra.mjs, app/build.ts) with the app's own
// executable as Node. Free of Electron, so tests drive it with a temp home and Node as the "executable".
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import type { CliInstall } from '../../src/api.ts';
import { writeFileAtomic } from '../../src/lib/atomic.ts';
import { loginShellPath } from '../../src/shell-path.ts';

/** The line that marks a `serra` this app wrote, so installing again replaces it and never anything else. */
const CLI_MARKER = '# Serra CLI, written by the Serra app (Settings › Command line)';
/** scripts/install.sh's own `serra` on a server checkout: also Serra's, so the app may replace it. */
const INSTALL_SCRIPT_MARKER = '# Serra CLI, written by scripts/install.sh';

/** Where the bundled command sits in the app folder (`app/` in a checkout, `Contents/Resources/app/app` packaged). */
export const cliBundle = (appDir: string): string => join(appDir, 'out/cli/serra.mjs');

export interface CliInstallOptions {
  home: string;
  /** The app's executable (`app.getPath('exe')`), run as Node with ELECTRON_RUN_AS_NODE. */
  executable: string;
  /** The folder holding `out/` (index.ts's `appDir`). */
  appDir: string;
  /** PATH as a new login shell sets it, or null when the shell can't say (then this process's PATH is used). */
  loginPath?: () => Promise<string | null>;
}

const shellQuote = (value: string): string => `'${value.split("'").join("'\"'\"'")}'`;

/** The wrapper's text: runs the bundle with the app's executable as Node, passing every argument through. */
const cliWrapper = (executable: string, bundle: string): string =>
  `#!/bin/sh\n${CLI_MARKER}\nELECTRON_RUN_AS_NODE=1 exec ${shellQuote(executable)} ${shellQuote(bundle)} "$@"\n`;

/** True when `path` is a file one of Serra's installers wrote (its second line is a marker). */
const isSerras = (path: string): boolean => {
  try {
    if (!lstatSync(path).isFile()) return false;
    const lines = readFileSync(path, 'utf8').split('\n', 3);
    return lines[1] === CLI_MARKER || lines[1] === INSTALL_SCRIPT_MARKER;
  } catch { return false; }
};

const exists = (path: string): boolean => {
  try { lstatSync(path); return true; } catch { return false; }
};

/** Writes `~/.local/bin/serra`, replacing only a `serra` Serra wrote. Throws a sentence that says what to do otherwise. */
export const installCli = async ({ home, executable, appDir, loginPath = () => loginShellPath() }: CliInstallOptions): Promise<CliInstall> => {
  const bundle = cliBundle(appDir);
  if (!existsSync(bundle)) {
    throw new Error(`This copy of Serra has no command line tool (${bundle} is missing). Reinstall Serra, or run pnpm app:build in a checkout.`);
  }
  const dir = join(home, '.local/bin');
  const path = join(dir, 'serra');
  if (exists(path) && !isSerras(path)) {
    throw new Error(`There is already a serra at ${path} that Serra didn't write, so it was left as it is. Move or remove it, then install again.`);
  }
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(path, cliWrapper(executable, bundle), { mode: 0o755 });
  // The umask can take bits off the mode the file was made with.
  chmodSync(path, 0o755);
  const searched = (await loginPath().catch(() => null)) ?? process.env.PATH ?? '';
  const onPath = searched.split(delimiter).some((part) => part !== '' && resolve(part) === resolve(dir));
  return { path, onPath };
};
