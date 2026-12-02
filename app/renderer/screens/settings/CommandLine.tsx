// Command line: installs `serra` (docs/cli.md) in ~/.local/bin, so any agent you use can set up and manage Serra from
// a terminal. An app action, not part of the bot's profile, so it works with no profile.
import { useState } from 'react';
import { Copy, ExternalLink, Terminal } from 'lucide-react';
import type { CliInstall } from '../../../../src/api.ts';
import { serra } from '../../bridge.ts';
import { Button, Page, useToast } from '../../ui/index.ts';
import { CLI_DOCS_URL, installedView, NEXT_COMMAND } from './command-line.logic.ts';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A command to copy and run yourself. */
const Command = ({ command }: { command: string }) => {
  const toast = useToast();
  const copy = (): void => {
    void navigator.clipboard.writeText(command)
      .then(() => toast({ message: 'Copied.', tone: 'success' }))
      .catch((failure: unknown) => toast({ message: errorText(failure), tone: 'error' }));
  };
  return (
    <span className="flex h-7 min-w-0 items-center gap-1 rounded-[7px] border border-line bg-raised pr-0.5 pl-2.5">
      <code className="min-w-0 flex-1 truncate font-mono text-xs" title={command}>{command}</code>
      <button type="button" aria-label={`Copy: ${command}`} title="Copy" onClick={copy}
        className="grid size-6 shrink-0 place-items-center rounded-[5px] text-muted hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
        <Copy size={12} aria-hidden />
      </button>
    </span>
  );
};

export const CommandLine = () => {
  const toast = useToast();
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState<CliInstall | null>(null);
  const [error, setError] = useState<string | null>(null);

  const install = async (): Promise<void> => {
    const bridge = serra();
    if (!bridge) return;
    setInstalling(true);
    setError(null);
    try {
      setInstalled(await bridge.app.installCli());
      toast({ message: 'Command line tool installed.', tone: 'success' });
    } catch (failure) { setError(errorText(failure)); }
    finally { setInstalling(false); }
  };
  const openDocs = (): void => {
    serra()?.app.openExternal(CLI_DOCS_URL).catch((failure: unknown) => toast({ message: errorText(failure), tone: 'error' }));
  };
  const view = installed ? installedView(installed) : null;

  return (
    <Page title="Command line" subtitle="Set up and manage Serra from a terminal.">
      <section className="flex flex-col gap-4 rounded-xl border border-line bg-panel px-5 py-4 shadow-card" data-command-line>
        <p className="text-[13px] text-muted">
          The <code className="font-mono text-ink">serra</code> command does what this window does, from a terminal. Any agent you use,
          like Claude Code or Codex, can set up and manage Serra through it: connect a chat, check the bot, pick its agent.
        </p>
        <div>
          <Button variant="primary" icon={<Terminal size={14} aria-hidden />} onClick={() => { void install(); }} disabled={installing}>
            {installing ? 'Installing…' : installed ? 'Install again' : 'Install command line tool'}
          </Button>
        </div>
        {error && <p role="alert" className="rounded-lg border border-down/30 bg-down/8 px-3 py-2 text-[13px]">{error}</p>}
        {view && (
          <div className="flex flex-col gap-2 text-[13px]" data-cli-installed>
            <p>{view.where}</p>
            {view.pathLine && <Command command={view.pathLine} />}
          </div>
        )}
      </section>
      <section className="flex flex-col gap-2 text-[13px]">
        <h2 className="font-medium">Next</h2>
        <p className="text-muted">In a terminal, see what it can do:</p>
        <Command command={NEXT_COMMAND} />
        <p className="text-muted">
          Every command and what it prints are in docs/cli.md.{' '}
          <Button variant="ghost" size="sm" flush icon={<ExternalLink size={12} aria-hidden />} onClick={openDocs}>Open docs/cli.md</Button>
        </p>
      </section>
    </Page>
  );
};
