// Screen changes as view transitions (styles.css): the old screen fades, the new one rises in and the sidebar's
// selection glides to its row. A sidebar link click goes through here, and so do ⌘K's Go to and the shortcuts.
import { useEffect, useLayoutEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { inSettings } from '../routes.ts';
import { startTransition } from '../view-transition.ts';

let settle: (() => void) | null = null;
/** Screens still waiting for their first data (`useSettleWhenReady`); the new screen is pictured once none are. */
let waiting = 0;
let swaps = 0;

const trySettle = (): void => {
  if (waiting > 0 || !settle) return;
  settle();
  settle = null;
};

/**
 * Holds a screen change until this screen has its first data, so it rises in whole instead of landing as a title and
 * filling in after. Capped by `transitionTo`'s 250 ms; outside a screen change it does nothing.
 */
export const useSettleWhenReady = (ready: boolean): void => {
  useLayoutEffect(() => {
    if (ready) return undefined;
    waiting += 1;
    return () => { waiting -= 1; queueMicrotask(trySettle); };
  }, [ready]);
};

const reduced = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Opens `path` inside a view transition. The browser keeps a picture of the old screen until the new one is drawn,
 * which `ScreenTransitions` reports from a layout effect (or after 250 ms, should the route not change).
 */
export const transitionTo = (navigate: (path: string) => void, path: string): void => {
  const here = window.location.hash.replace(/^#/, '') || '/';
  if (!document.startViewTransition || reduced() || here === path) { navigate(path); return; }
  settle?.();
  const root = document.documentElement;
  // Settings has its own sidebar menu: a move in or out of it swaps the menu, and the selection fades with it instead
  // of gliding between the two (styles.css). Set before the old menu is pictured.
  const menu = inSettings(here) !== inSettings(path);
  const swap = ++swaps;
  if (menu) root.dataset.menuswap = '';
  const transition = startTransition(() => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 250);
    settle = () => { clearTimeout(timer); resolve(); };
    navigate(path);
  }), menu ? ['screen', 'menu'] : ['screen']);
  // A quick second change skips this one; only the newest may clear the flag.
  const done = (): void => { if (swap === swaps) delete root.dataset.menuswap; };
  if (transition) void transition.finished.finally(done);
  else done();
};

const plainClick = (event: MouseEvent): boolean =>
  event.button === 0 && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** Mounted once in the shell: sidebar links open their screens through `transitionTo`. */
export const ScreenTransitions = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // The new route is laid out; screens that wait for data said so in their own layout effects, which ran first.
  useLayoutEffect(() => { queueMicrotask(trySettle); }, [pathname]);
  useEffect(() => {
    const onClick = (event: MouseEvent): void => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('[data-serra-sidebar] a[href^="#/"]') : null;
      if (!link || !plainClick(event)) return;
      event.preventDefault();
      transitionTo((path) => { void navigate(path); }, link.getAttribute('href')!.slice(1));
    };
    // Capture phase, before React's: the link sees the click as handled and leaves the navigation to us.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [navigate]);
  return null;
};
