// View transitions that never hold up the change itself. The browser runs a transition's update only after it has
// pictured the old state, which takes a painted frame; a window that isn't painting (hidden, or busy starting up on
// a slow machine) would leave a click waiting. Screen changes (shell/screen-transition.ts) and colour changes
// (theme.ts) start here.

/** How long a change waits for the old state's picture before it happens without the animation. */
const CAPTURE_MS = 100;

/**
 * Runs `change` inside a view transition of `types`, or at once when the window is hidden or the old state isn't
 * pictured within 100 ms. `change` runs exactly once either way. Returns the transition, or null when there was none.
 */
export const startTransition = (change: () => void | Promise<void>, types: string[]): ViewTransition | null => {
  if (document.visibilityState !== 'visible') { void change(); return null; }
  let ran = false;
  let stall: ReturnType<typeof setTimeout> | undefined;
  const once = (): void | Promise<void> => {
    clearTimeout(stall);
    if (ran) return undefined;
    ran = true;
    return change();
  };
  const transition = document.startViewTransition({ update: once, types });
  // A skipped transition rejects `ready`; nothing waits on it here.
  transition.ready.catch(() => {});
  stall = setTimeout(() => {
    if (ran) return;
    void once();
    transition.skipTransition();
  }, CAPTURE_MS);
  return transition;
};
