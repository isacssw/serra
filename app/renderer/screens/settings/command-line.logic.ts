// Settings › Command line: what the page says after Install command line tool (app/main/cli-install.ts).
// Pure data and functions: imported by `node --test` as well as the renderer.
import type { CliInstall } from '../../../../src/api.ts';
import { REPO_URL } from '../../star.logic.ts';

/** The guide to the command, in the repository. */
export const CLI_DOCS_URL = `${REPO_URL}/blob/main/docs/cli.md`;

/** The first command to run once it's installed. */
export const NEXT_COMMAND = 'serra --help';

/** The line that puts `~/.local/bin` on PATH, for the shell's startup file. */
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

/** `/Users/you/.local/bin/serra` → `~/.local/bin/serra`: the home folder is the reader's own. */
const shortPath = (path: string): string => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, '~');

/** What the page says once it's installed, and the PATH line to add when a new terminal wouldn't find it. */
export const installedView = (install: CliInstall): { where: string; pathLine: string | null } => ({
  where: install.onPath
    ? `Installed at ${shortPath(install.path)}. Open a new terminal to use it.`
    : `Installed at ${shortPath(install.path)}, which isn’t on your PATH yet. Add this line to ~/.zshrc, then open a new terminal:`,
  pathLine: install.onPath ? null : PATH_LINE,
});
