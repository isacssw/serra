// Layer 2 persistent sidebar symbol anchored above Settings: stays visible across every non-Settings screen even
// after dismissing notifications, tracking available → downloading → ready (with 1-click restart) → installing / retry.
import { useState } from 'react';
import { Link } from 'react-router';
import { ArrowDownToLine, ExternalLink, LoaderCircle, RotateCw, TriangleAlert } from 'lucide-react';
import { serra } from '../bridge.ts';
import { words } from '../platform.ts';
import { Button, cx, useToast } from '../ui/index.ts';
import { useAppUpdate } from './app-update.tsx';
import { ringDash, sidebarUpdateView, UPDATES_PATH } from './update.logic.ts';

const R = 6;
const rowClass = cx(
  'group relative flex h-8 items-center gap-2 overflow-hidden rounded-lg border border-line bg-panel px-2 text-[13px] text-ink transition-colors duration-150',
  'hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const UpdateRow = () => {
  const update = useAppUpdate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const view = sidebarUpdateView(update, words);
  if (!view) return null;

  switch (view.kind) {
    case 'available':
      return (
        <Link to={UPDATES_PATH} data-nav data-update-row="available" aria-label={view.ariaLabel} title={view.title} className={rowClass}>
          <ArrowDownToLine size={14} strokeWidth={2} aria-hidden className="shrink-0 text-up" />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{view.label}</span>
          <span className="shrink-0 font-mono text-[10.5px] text-faint tabular-nums">{view.short}</span>
        </Link>
      );

    case 'downloading':
    case 'verifying': {
      const percent = view.kind === 'downloading' ? view.percent : null;
      const ring = ringDash(percent, R);
      return (
        <Link to={UPDATES_PATH} data-nav data-update-row={view.kind} aria-label={view.ariaLabel} className={rowClass}>
          <svg
            viewBox="0 0 16 16"
            width={16}
            height={16}
            aria-hidden
            className={cx('shrink-0 -rotate-90', ring.indeterminate && 'animate-spin motion-reduce:animate-none')}
          >
            <circle cx="8" cy="8" r={R} fill="none" strokeWidth="2" className="stroke-line-strong" />
            <circle cx="8" cy="8" r={R} fill="none" strokeWidth="2" strokeLinecap="round" className="stroke-ink" strokeDasharray={ring.dash} />
          </svg>
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{view.label}</span>
          <span className="shrink-0 font-mono text-[10.5px] text-faint tabular-nums">{view.detail}</span>
          {percent !== null && (
            <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-raised">
              <span className="block h-full bg-accent transition-[width] duration-300" style={{ width: `${percent}%` }} />
            </span>
          )}
        </Link>
      );
    }

    case 'ready': {
      const act = (): void => {
        const bridge = serra();
        if (!bridge || busy) return;
        setBusy(true);
        const call = view.action === 'install' ? bridge.updates.install() : bridge.updates.openInstaller();
        call.catch((error: unknown) => {
          toast({ message: message(error), tone: 'error' });
        }).finally(() => setBusy(false));
      };
      return (
        <div data-update-row="ready" className="flex flex-col gap-2 rounded-lg border border-line-strong bg-raised p-2">
          <Link
            to={UPDATES_PATH}
            data-nav
            aria-label={view.ariaLabel}
            className="flex items-center gap-2 rounded px-0.5 text-[12.5px] text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            <span className="size-[7px] shrink-0 rounded-full bg-up ring-3 ring-up/20" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium">{view.label}</span>
            <span className="shrink-0 font-mono text-[10.5px] text-faint tabular-nums">{view.short}</span>
          </Link>
          <Button
            variant="primary"
            size="sm"
            data-nav
            disabled={busy}
            className="w-full"
            icon={view.action === 'install' ? <RotateCw size={12} aria-hidden /> : <ExternalLink size={12} aria-hidden />}
            onClick={act}
          >
            {view.actionLabel}
          </Button>
        </div>
      );
    }

    case 'installing':
      return (
        <div data-update-row="installing" aria-label={view.ariaLabel} className="flex h-8 items-center gap-2 rounded-lg border border-line bg-panel px-2 text-[12.5px] text-muted">
          <LoaderCircle size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />
          <span className="min-w-0 flex-1 truncate font-medium text-ink">{view.label}</span>
        </div>
      );

    case 'error':
      return (
        <Link to={UPDATES_PATH} data-nav data-update-row="error" aria-label={view.ariaLabel} className={rowClass}>
          <TriangleAlert size={14} strokeWidth={2} aria-hidden className="shrink-0 text-down" />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{view.label}</span>
          <span className="shrink-0 text-[11px] font-medium text-down">{view.detail}</span>
        </Link>
      );
  }
};
