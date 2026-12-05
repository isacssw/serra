// The Linux AppImage's Applications menu: a row on Settings › Appearance with Add and Remove, and a notice that offers
// it once on the first launch. Neither exists on a Mac, which never asks main (app-menu.logic.ts).
import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router';
import { LayoutGrid, X } from 'lucide-react';
import type { AppMenuState } from '../../../../src/api.ts';
import { serra } from '../../bridge.ts';
import { platform } from '../../platform.ts';
import { Button, useToast, useToastStack } from '../../ui/index.ts';
import { APP_MENU_OFFER, appMenuRow, asksForAppMenu, showsAppMenuOffer } from './app-menu.logic.ts';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Main's answer, asked once per mount; null until it comes, and always on a Mac. */
const useAppMenuState = (): [AppMenuState | null, (next: AppMenuState) => void] => {
  const [state, setState] = useState<AppMenuState | null>(null);
  useEffect(() => {
    const bridge = serra();
    if (!asksForAppMenu(platform) || !bridge) return;
    let live = true;
    bridge.app.appMenu().then((next) => { if (live) setState(next); }, () => {});
    return () => { live = false; };
  }, []);
  return [state, setState];
};

/** Settings › Appearance's row. Nothing at all off a Linux AppImage. */
export const AppMenuRow = () => {
  const toast = useToast();
  const [state, setState] = useAppMenuState();
  const [busy, setBusy] = useState(false);
  const row = appMenuRow(platform, state);
  if (!row) return null;
  const run = async (action: 'add' | 'remove'): Promise<void> => {
    const bridge = serra();
    if (!bridge) return;
    setBusy(true);
    try {
      setState(await (action === 'add' ? bridge.app.addToAppMenu() : bridge.app.removeFromAppMenu()));
      toast({ message: action === 'add' ? 'Added to the applications menu.' : 'Removed from the applications menu.', tone: 'success' });
    } catch (failure) { toast({ message: errorText(failure), tone: 'error' }); }
    finally { setBusy(false); }
  };
  return (
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-line bg-panel px-5 py-4 shadow-card" data-app-menu={state?.installed ? 'installed' : 'absent'}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 className="text-[13px] font-medium">Applications menu</h2>
        <p className="text-xs text-muted">{row.description}</p>
      </div>
      <div className="flex items-center gap-1.5">
        {row.remove && <Button size="sm" variant="secondary" data-app-menu-remove disabled={busy} onClick={() => { void run('remove'); }}>Remove</Button>}
        {row.add && <Button size="sm" variant="primary" data-app-menu-add disabled={busy} onClick={() => { void run('add'); }}>{row.add}</Button>}
      </div>
    </section>
  );
};

/** Shown once per window, even when the shell mounts again for another profile. */
let offeredThisRun = false;

/** The first launch's notice in the toast corner: Add, or close it. Either way it never shows again. */
export const AppMenuOffer = () => {
  const { pathname } = useLocation();
  const stack = useToastStack();
  const toast = useToast();
  const id = useId();
  const [state] = useAppMenuState();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (offeredThisRun || !showsAppMenuOffer(platform, state, pathname)) return;
    offeredThisRun = true;
    setOpen(true);
    void serra()?.app.appMenuOffered().catch(() => {});
  }, [state, pathname]);
  if (!open || !stack) return null;
  const close = (): void => setOpen(false);
  const add = (): void => {
    close();
    serra()?.app.addToAppMenu().then(
      () => toast({ message: 'Added to the applications menu.', tone: 'success' }),
      (failure: unknown) => toast({ message: errorText(failure), tone: 'error' }),
    );
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
  };
  return createPortal(
    <aside data-toast data-app-menu-offer aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`} onKeyDown={onKeyDown}
      className="flex flex-col gap-3 rounded-xl border border-line bg-panel p-3.5 text-[13px] shadow-overlay">
      <div className="flex items-start gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-raised text-muted" aria-hidden>
          <LayoutGrid size={16} strokeWidth={2} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 id={`${id}-title`} className="font-medium text-ink">{APP_MENU_OFFER.title}</h2>
          <p id={`${id}-body`} className="text-xs text-muted">{APP_MENU_OFFER.body}</p>
        </div>
        <Button variant="ghost" size="sm" aria-label="Dismiss" className="-mt-1 -mr-1 px-1.5" onClick={close} icon={<X size={14} />} />
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <Button variant="ghost" size="sm" onClick={close}>Not now</Button>
        <Button variant="primary" size="sm" onClick={add}>Add</Button>
      </div>
    </aside>,
    stack,
  );
};
