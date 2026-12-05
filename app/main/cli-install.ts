// Settings › Command line's Install command line tool: writes `~/.local/bin/serra`, a small shell script that runs
// the `serra` command (docs/cli.md) bundled in this app (app/out/cli/serra.mjs, app/build.ts) with the app's own
// executable as Node. Free of Electron, so tests drive it with a temp home and Node as the "executable".
//
// A Linux AppImage runs from a mount under /tmp that changes on every launch and is gone once the app quits, so
// there the command runs from a copy: the app folder and `release-source` beside it, as in the app, under
// `<profiles>/cli/<version>/`, run by the computer's own Node. `refreshCli` makes a new copy after an update.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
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
  /** Default: this computer's. Off macOS the wrapper tells `serra` it runs beside the app (`SERRA_DESKTOP`). */
  platform?: string;
  /** A Linux AppImage: the command runs from a copy of the app folder, on the computer's own Node. */
  copy?: CliCopy;
}

export interface CliCopy {
  /** The profiles folder (`~/.local/share/serra`): copies go in its `cli/<version>/`. */
  root: string;
  /** The app's version, which names the copy. */
  version: string;
  /** The computer's Node (`findNode`): the AppImage's executable won't be there once the app quits. */
  findNode: () => Promise<string>;
}

const shellQuote = (value: string): string => `'${value.split("'").join("'\"'\"'")}'`;

/** The wrapper's text: runs the bundle with the app's executable as Node, passing every argument through. */
const cliWrapper = (executable: string, bundle: string, platform: string): string =>
  platform === 'darwin'
    ? `#!/bin/sh\n${CLI_MARKER}\nELECTRON_RUN_AS_NODE=1 exec ${shellQuote(executable)} ${shellQuote(bundle)} "$@"\n`
    : `#!/bin/sh\n${CLI_MARKER}\nSERRA_DESKTOP=1 ELECTRON_RUN_AS_NODE=1 exec ${shellQuote(executable)} ${shellQuote(bundle)} "$@"\n`;

/** The wrapper for a copy: runs the copied bundle with the computer's Node. */
const copyWrapper = (node: string, bundle: string): string =>
  `#!/bin/sh\n${CLI_MARKER}\nSERRA_DESKTOP=1 exec ${shellQuote(node)} ${shellQuote(bundle)} "$@"\n`;

/** Where copies of the app for the command live. */
const copiesDir = (root: string): string => join(root, 'cli');

const VERSION_NAME = /^[\w.+-]{1,64}$/;

/** The copy a Serra-written wrapper at `path` runs, if it runs one under `root`'s copies. */
const copyInUse = (path: string, root: string): string | null => {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  if (text.split('\n', 3)[1] !== CLI_MARKER) return null;
  const prefix = `${copiesDir(root)}/`;
  const at = text.indexOf(prefix);
  if (at === -1) return null;
  const name = text.slice(at + prefix.length).split('/', 1)[0] ?? '';
  return VERSION_NAME.test(name) ? name : null;
};

/**
 * Copies the app folder (the one holding `app/out/cli/serra.mjs`) and the `release-source` beside it to
 * `<root>/cli/<version>/{app,release-source}`, keeping their places to each other: the command reads `templates/`
 * from its code folder, and `serra prepare` finds the bot's code in `release-source` beside it. An existing copy of
 * this version is kept as it is. Every other copy but `keep` (the one in use until now) is removed.
 */
const copyApp = async (appDir: string, { root, version }: CliCopy, keep: string | null): Promise<string> => {
  if (!VERSION_NAME.test(version)) throw new Error(`The app's version (${version}) can't name a folder.`);
  const appFolder = dirname(appDir);
  const releaseSource = join(dirname(appFolder), 'release-source');
  if (!existsSync(releaseSource)) throw new Error(`This copy of Serra has no release-source beside ${appFolder}. Reinstall Serra.`);
  const copies = copiesDir(root);
  const target = join(copies, version);
  mkdirSync(copies, { recursive: true, mode: 0o700 });
  if (!existsSync(target)) {
    // Copied whole into a temporary name, then renamed: a copy under the version's name is always complete.
    const partial = join(copies, `.${version}.${process.pid}.partial`);
    rmSync(partial, { recursive: true, force: true });
    try {
      await cp(appFolder, join(partial, 'app'), { recursive: true, verbatimSymlinks: true });
      await cp(releaseSource, join(partial, 'release-source'), { recursive: true, verbatimSymlinks: true });
      renameSync(partial, target);
    } catch (error) { rmSync(partial, { recursive: true, force: true }); throw error; }
  }
  for (const name of readdirSync(copies)) {
    if (name !== version && name !== keep) rmSync(join(copies, name), { recursive: true, force: true });
  }
  return join(target, 'app', relative(appFolder, appDir));
};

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
export const installCli = async ({ home, executable, appDir, loginPath = () => loginShellPath(), platform = process.platform, copy }: CliInstallOptions): Promise<CliInstall> => {
  const bundle = cliBundle(appDir);
  if (!existsSync(bundle)) {
    throw new Error(`This copy of Serra has no command line tool (${bundle} is missing). Reinstall Serra, or run pnpm app:build in a checkout.`);
  }
  const dir = join(home, '.local/bin');
  const path = join(dir, 'serra');
  if (exists(path) && !isSerras(path)) {
    throw new Error(`There is already a serra at ${path} that Serra didn't write, so it was left as it is. Move or remove it, then install again.`);
  }
  let wrapper: string;
  if (copy) {
    const node = await copy.findNode();
    wrapper = copyWrapper(node, cliBundle(await copyApp(appDir, copy, copyInUse(path, copy.root))));
  } else wrapper = cliWrapper(executable, bundle, platform);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(path, wrapper, { mode: 0o755 });
  // The umask can take bits off the mode the file was made with.
  chmodSync(path, 0o755);
  const searched = (await loginPath().catch(() => null)) ?? process.env.PATH ?? '';
  const onPath = searched.split(delimiter).some((part) => part !== '' && resolve(part) === resolve(dir));
  return { path, onPath };
};

/**
 * After the AppImage was updated, makes the installed `serra` run a copy of this version. Does nothing when no
 * `serra` was installed from the app, or it already runs this version. Returns whether it wrote a new one.
 */
export const refreshCli = async (options: CliInstallOptions & { copy: CliCopy }): Promise<boolean> => {
  const path = join(options.home, '.local/bin/serra');
  if (!exists(path) || !isSerras(path) || readFileSync(path, 'utf8').split('\n', 3)[1] !== CLI_MARKER) return false;
  if (copyInUse(path, options.copy.root) === options.copy.version && existsSync(join(copiesDir(options.copy.root), options.copy.version))) return false;
  await installCli(options);
  return true;
};
