// Tools (APP-23, SERRA-39): read-only. What the worker can use in a job: the recommended services, the MCP servers
// each provider gives it (managed in Claude or Codex, never here), and the command-line tools on this Mac. Nothing
// on this screen runs an install, a sign-in or an `mcp add`: commands are shown for people to copy.
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { ChevronRight, CircleAlert, Cloud, Copy, ExternalLink, Info, Plug, RefreshCw, Terminal, TriangleAlert } from 'lucide-react';
import type { CliOverview } from '../../../src/clis.ts';
import type { McpOverview, McpServer } from '../../../src/mcp.ts';
import { useNavigate } from 'react-router';
import { serra } from '../bridge.ts';
import { Badge, Button, cx, Page, useToast } from '../ui/index.ts';
import { ToolIcon } from '../ui/ToolIcon.tsx';
import {
  brandFor, cliRows, driverGroups, providerLine, recommendationRows, recommendedCliIds, serverBrand, serverLabel, serverOrigin, serverStatus,
  transportLabel, type CliRow, type DriverGroup, type RecommendationRow, type Status,
} from './tools.logic.ts';
import { catalogFor } from '../../../src/tool-catalog.ts';
import { platform } from '../platform.ts';

/** The install commands for this computer: Homebrew on a Mac, the distribution's or the vendor's on Linux. */
const catalog = catalogFor(platform);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A filled dot for a checked state, a hollow one for "enabled but not checked", grey for off. */
const DOT: Record<Status['tone'], string> = { up: 'bg-up', warn: 'bg-warn', down: 'bg-down', neutral: 'border border-faint', off: 'bg-faint' };

/** A status as a dot and a word, the same width in every list so they line up. */
const StatusPill = ({ status }: { status: Status }) => (
  <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-line px-2 text-xs whitespace-nowrap text-ink">
    <span aria-hidden className={cx('size-1.5 rounded-full', DOT[status.tone])} />
    {status.text}
  </span>
);

const useCopy = () => {
  const toast = useToast();
  return (text: string) => {
    void navigator.clipboard.writeText(text)
      .then(() => toast({ message: 'Copied.', tone: 'success' }))
      .catch((failure: unknown) => toast({ message: errorText(failure), tone: 'error' }));
  };
};

/** A command to copy and run yourself. */
const Command = ({ command, label }: { command: string; label?: string }) => {
  const copy = useCopy();
  return (
    <div className="flex min-w-0 items-center gap-2">
      {label && <span className="w-28 shrink-0 text-xs text-muted">{label}</span>}
      <span className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-[7px] border border-line bg-raised pr-0.5 pl-2.5">
        <code className="min-w-0 flex-1 truncate font-mono text-xs" title={command}>{command}</code>
        <button type="button" aria-label={`Copy: ${command}`} title="Copy" onClick={() => copy(command)}
          className="grid size-6 shrink-0 place-items-center rounded-[5px] text-muted hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
          <Copy size={12} aria-hidden />
        </button>
      </span>
    </div>
  );
};

const openDocs = (url: string, onError: (message: string) => void) => {
  serra()?.app.openExternal(url).catch((failure: unknown) => onError(errorText(failure)));
};

/**
 * One row of any list: icon, name and a short second line, an optional quiet detail, an action, and the status
 * pill in a fixed column. `more` is shown under the row behind a disclosure button.
 */
const Row = ({ icon, title, sub, meta, status, badge, more, moreLabel }: {
  icon: ReactNode;
  title: string;
  sub?: ReactNode;
  meta?: ReactNode;
  status: Status;
  badge?: ReactNode;
  more?: ReactNode;
  moreLabel?: string;
}) => {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <li className="px-4 py-3">
      {/* Name, its line and a quiet detail on the left; the status, then the row's action (if any) at the right edge. */}
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 @xl:grid-flow-col @xl:grid-cols-[auto_minmax(0,1fr)] @xl:auto-cols-auto">
        {icon}
        <div className="flex min-w-0 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-medium">{title}</span>
            {badge}
          </span>
          {(sub || meta) && (
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs text-muted">
              {sub && <span className="min-w-0 break-words">{sub}</span>}
              {sub && meta && <span aria-hidden className="text-faint">·</span>}
              {meta && <span className="min-w-0 truncate text-faint">{meta}</span>}
            </span>
          )}
        </div>
        <span className="col-start-3 flex justify-end @xl:col-start-auto"><StatusPill status={status} /></span>
        {more && (
        <span className="hidden justify-end @xl:flex">
            <Button
              size="sm" aria-expanded={open} aria-controls={panel} aria-label={`${moreLabel}: ${title}`}
              icon={<ChevronRight size={13} aria-hidden className={cx('transition-transform', open && 'rotate-90')} />}
              onClick={() => setOpen((value) => !value)}
            >
              {moreLabel}
            </Button>
        </span>
        )}
      </div>
      {more && (
        <div className="mt-2 flex pl-10 @xl:hidden">
          <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={panel} aria-label={`${moreLabel}: ${title}`} onClick={() => setOpen((value) => !value)}>{moreLabel}</Button>
        </div>
      )}
      {more && open && <div id={panel} className="mt-3 flex flex-col gap-2 pl-10">{more}</div>}
    </li>
  );
};

const Section = ({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) => {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id={id} className="shrink-0 text-sm font-semibold whitespace-nowrap">{title}</h2>
        {aside && <span className="text-xs text-muted">{aside}</span>}
      </div>
      {children}
    </section>
  );
};

const List = ({ label, children }: { label: string; children: ReactNode }) => (
  <ul aria-label={label} className="@container divide-y divide-line-subtle rounded-xl border border-line bg-panel shadow-card">{children}</ul>
);

/** Placeholder rows in a list's shape while it loads; `label` is for screen readers only. */
const Pending = ({ label, rows = 2 }: { label: string; rows?: number }) => (
  <div role="status" aria-label={label} className="divide-y divide-line-subtle rounded-xl border border-line bg-panel shadow-card">
    {Array.from({ length: rows }, (_, index) => (
      <div key={index} aria-hidden className="flex items-center gap-3 px-4 py-3">
        <span className="size-7 shrink-0 rounded-lg bg-raised" />
        <span className="flex flex-1 flex-col gap-1.5">
          <span className="h-3 w-32 rounded bg-raised motion-safe:animate-pulse" />
          <span className="h-2.5 w-52 rounded bg-raised motion-safe:animate-pulse" />
        </span>
        <span className="h-6 w-20 rounded-full bg-raised motion-safe:animate-pulse" />
      </div>
    ))}
  </div>
);

const Failed = ({ text }: { text: string }) => (
  <p role="alert" className="flex items-center gap-2 rounded-xl border border-down/40 px-4 py-3 text-sm text-down">
    <CircleAlert size={15} aria-hidden /> {text}
  </p>
);

/** A recommendation, with its CLI's version and path folded in: the CLI isn't listed again below. */
const RecommendationItem = ({ row, cli }: { row: RecommendationRow; cli: CliRow | undefined }) => (
  <Row
    icon={<ToolIcon brand={brandFor(row.rec.icon)} fallback={<Cloud size={14} />} label={row.rec.label} />}
    // A recommendation that works through its CLI is named for it, so it isn't read as the MCP server of the same name.
    title={row.rec.needsCli ? `${row.rec.label} CLI` : row.rec.label}
    sub={row.reason}
    status={row.state}
    more={row.setup.length ? (
      <>
        {cli?.status?.path && (
          <p className="flex gap-2 text-xs text-muted">
            <span className="w-28 shrink-0">Installed</span>
            <span className="min-w-0 truncate"><span className="font-mono">{cli.status.path}</span>{cli.status.version && ` · v${cli.status.version}`}</span>
          </p>
        )}
        {row.setup.map((step) => <Command key={step.command} label={step.label} command={step.command} />)}
      </>
    ) : undefined}
    moreLabel="Set up"
  />
);

const CliItem = ({ row }: { row: CliRow }) => {
  const account = row.status?.check?.account;
  return (
    <Row
      icon={<ToolIcon brand={brandFor(row.spec.icon)} fallback={row.spec.icon === 'cloud' ? <Cloud size={14} /> : <Terminal size={14} />} label={row.spec.label} />}
      title={row.spec.label}
      badge={row.recommended ? <Badge tone="accent">Recommended</Badge> : undefined}
      sub={row.status?.path ? [row.status.version && `v${row.status.version}`, account].filter(Boolean).join(' · ') || undefined : undefined}
      meta={row.status?.path ? <span className="font-mono" title={row.status.path}>{row.status.path}</span> : undefined}
      status={row.state}
      more={row.command ? <Command command={row.command} /> : undefined}
      moreLabel={row.status?.path ? 'Sign in' : 'Install'}
    />
  );
};

const ServerItem = ({ server }: { server: McpServer }) => (
  <Row
    icon={<ToolIcon brand={serverBrand(server)} fallback={<Plug size={14} />} label={serverLabel(server)} />}
    title={serverLabel(server)}
    // Under its provider's heading, "Added by Claude" says nothing new.
    sub={server.scope === 'provider' ? undefined : serverOrigin(server)}
    meta={transportLabel(server)}
    status={serverStatus(server)}
    more={server.note ? <p className="flex items-start gap-2 text-xs text-muted"><Info size={13} aria-hidden className="mt-0.5 shrink-0" />{server.note}</p> : undefined}
    moreLabel="Why"
  />
);

const ProviderGroup = ({ group, onError }: { group: DriverGroup; onError: (message: string) => void }) => {
  const id = useId();
  return (
    <div className="@container flex flex-col gap-2" data-driver={group.driver ?? group.key}>
      <div className="flex items-center justify-between gap-4">
        <h3 id={id} className="text-[13px] font-medium">
          {group.title} <span className="font-normal text-muted">· {group.summary}</span>
        </h3>
        {group.hint && (
          <Button size="sm" variant="ghost" icon={<ExternalLink size={13} aria-hidden />} aria-label={`${group.title} MCP docs`} onClick={() => openDocs(group.hint!.docs, onError)}>Docs</Button>
        )}
      </div>
      {group.listingNote && <p className="flex items-center gap-2 text-xs text-warn"><TriangleAlert size={13} aria-hidden /> {group.listingNote}</p>}
      {group.unreadable.map((path) => <p key={path} className="text-xs text-warn">Couldn&apos;t read {path}.</p>)}
      {group.unsupported
        ? <p className="flex items-start gap-2 rounded-xl border border-dashed border-line px-4 py-4 text-sm text-muted"><Info size={14} aria-hidden className="mt-0.5 shrink-0" />{group.unsupported}</p>
        : group.servers.length > 0 && <ul aria-labelledby={id} className="@container divide-y divide-line-subtle rounded-xl border border-line bg-panel shadow-card">{group.servers.map((server) => <ServerItem key={`${server.scope}:${server.name}`} server={server} />)}</ul>}
      {/* How to add one: managed in the provider, never here. Copy it and run it yourself. */}
      {group.hint && !group.unsupported && <Command label="Add a server" command={group.hint.command} />}
    </div>
  );
};

export const Tools = () => {
  const toast = useToast();
  const navigate = useNavigate();
  const [mcp, setMcp] = useState<McpOverview | null>(null);
  const [clis, setClis] = useState<CliOverview | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [cliError, setCliError] = useState<string | null>(null);
  const [loading, setLoading] = useState(0);
  const [announce, setAnnounce] = useState('');

  const load = useCallback((fresh = false) => {
    const bridge = serra();
    if (!bridge) {
      const message = 'The Serra bridge is not available in this window.';
      setMcpError(message);
      setCliError(message);
      return;
    }
    setLoading(2);
    setAnnounce('Checking tools…');
    const done = () => setLoading((count) => {
      if (count <= 1) setAnnounce('Tools checked.');
      return Math.max(0, count - 1);
    });
    bridge.tools.overview({ fresh }).then((value) => { setMcp(value); setMcpError(null); }, (failure: unknown) => setMcpError(errorText(failure))).finally(done);
    bridge.tools.clis({ fresh }).then((value) => { setClis(value); setCliError(null); }, (failure: unknown) => setCliError(errorText(failure))).finally(done);
  }, []);
  useEffect(() => { load(); }, [load]);

  const allRecommendations = clis || mcp ? recommendationRows(mcp, clis, catalog, undefined, !mcp && !mcpError) : [];
  // One answered over MCP is already in the server list below: listed once, there.
  const recommendations = allRecommendations.filter((row) => !(row.state.tone === 'up' && !row.rec.needsCli));
  const allClis = clis ? cliRows(clis, recommendedCliIds(allRecommendations), catalog) : [];
  // A recommended CLI is shown in its recommendation's row, not twice.
  const cliList = allClis.filter((row) => !row.recommended);
  const installed = cliList.filter((row) => row.status?.path);
  const notInstalled = cliList.filter((row) => !row.status?.path);
  const onError = (message: string) => toast({ message, tone: 'error' });

  return (
    <Page
      title="Tools"
      actions={(
        <Button
          icon={<RefreshCw size={14} aria-hidden className={cx(loading > 0 && 'motion-safe:animate-spin')} />}
          onClick={() => load(true)} disabled={loading > 0} aria-busy={loading > 0}
        >
          Check again
        </Button>
      )}
    >
      <div aria-live="polite" className="sr-only">{announce}</div>

      {mcp?.warnings.map((warning) => (
        <p key={`${warning.driver}:${warning.tool}`} role="alert" data-missing-tool={warning.tool} className="flex items-start gap-3 rounded-xl border border-warn/50 px-4 py-3 text-sm">
          <TriangleAlert size={16} aria-hidden className="mt-0.5 shrink-0 text-warn" />
          <span>{warning.text}</span>
        </p>
      ))}

      {(recommendations.length > 0 || allRecommendations.length === 0) && (
        <Section title="Recommended">
        {recommendations.length
          ? <List label="Recommended tools">{recommendations.map((row) => <RecommendationItem key={row.rec.id} row={row} cli={allClis.find((entry) => entry.spec.id === row.rec.cli)} />)}</List>
          : <Pending label="Checking recommended tools" rows={1} />}
      </Section>
      )}

      <Section
        title="MCP servers"
        aside={mcp ? (
          <button type="button" onClick={() => void navigate('/settings/worker')} className="inline-flex items-center gap-0.5 rounded text-muted underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
            {providerLine(mcp.worker)}<ChevronRight size={12} aria-hidden />
          </button>
        ) : undefined}
      >
        {mcpError && <Failed text={mcpError} />}
        {!mcp && !mcpError && <Pending label="Loading MCP servers" rows={3} />}
        {mcp && (
          <div className="flex flex-col gap-6">
            {driverGroups(mcp).map((group) => <ProviderGroup key={group.key} group={group} onError={onError} />)}
            <p className="text-xs text-muted">T3 also gives every job its own <code className="font-mono">t3-code</code> server.</p>
          </div>
        )}
      </Section>

      <Section title="Command-line tools" aside={clis && installed.length ? `${installed.length} of ${cliList.length} installed` : undefined}>
        {cliError && <Failed text={cliError} />}
        {!clis && !cliError && <Pending label="Looking for command-line tools" rows={2} />}
        {clis && installed.length > 0 && <List label="Installed command-line tools">{installed.map((row) => <CliItem key={row.spec.id} row={row} />)}</List>}
        {clis && notInstalled.length > 0 && (
          <details className="group rounded-xl border border-line bg-panel shadow-card">
            <summary className="flex cursor-default list-none items-center gap-2 rounded-xl px-4 py-3 text-sm text-muted hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus [&::-webkit-details-marker]:hidden">
              <ChevronRight size={14} aria-hidden className="transition-transform group-open:rotate-90" />
              Not installed<span className="-ml-1 text-faint">· {notInstalled.length}</span>
            </summary>
            <ul aria-label="Command-line tools not installed" className="@container divide-y divide-line-subtle border-t border-line">{notInstalled.map((row) => <CliItem key={row.spec.id} row={row} />)}</ul>
          </details>
        )}
      </Section>
    </Page>
  );
};
