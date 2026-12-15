// Screen changes as view transitions (styles.css): the old screen fades, the new one rises in and the sidebar's
// selection glides to its row. A sidebar link click goes through here, and so do ⌘K's Go to and the shortcuts.
import { useEffect, useLayoutEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { inSettings } from '../routes.ts';

let settle: (() => void) | null = null;

const reduced = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Opens `path` inside a view transition. The browser keeps a picture of the old screen until the new one is drawn,
 * which `ScreenTransitions` reports from a layout effect (or after 250 ms, should the route not change).
 */
export const transitionTo = (navigate: (path: string) => void, path: string): void => {
  const here = window.location.hash.replace(/^#/, '') || '/';
  if (!document.startViewTransition || reduced() || here === path) { navigate(path); return; }
  settle?.();
  document.startViewTransition({
    update: () => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 250);
      settle = () => { clearTimeout(timer); resolve(); };
      navigate(path);
    }),
    // Settings has its own sidebar menu: a move in or out of it swaps the menu too.
    types: inSettings(here) === inSettings(path) ? ['screen'] : ['screen', 'menu'],
  });
};

const plainClick = (event: MouseEvent): boolean =>
  event.button === 0 && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** Mounted once in the shell: sidebar links open their screens through `transitionTo`. */
export const ScreenTransitions = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useLayoutEffect(() => { settle?.(); settle = null; }, [pathname]);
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
