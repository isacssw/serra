// Pure UI logic for the shell's update surfaces: the persistent sidebar footer symbol, the Settings › Updates badge,
// and when to pop the dismissible in-app notification card. Kept free of React and Electron so `node --test` tests it.
import type { AppUpdateView } from '../../../src/app-updates.ts';
import { keepVersions, progressPercent } from '../screens/updates.logic.ts';
import { MAC, type PlatformWords } from '../platform.logic.ts';

export const UPDATES_PATH = '/settings/updates';

/** Short tag for tight chrome (`0.1.0-alpha.12` → `alpha.12`, `0.2.0` → `0.2.0`). */
export const shortVersion = (version: string): string => {
  const match = /^\d+\.\d+\.\d+-(.+)$/.exec(version.trim());
  if (match && match[1] && match[1].length <= 12) return keepVersions(match[1]);
  return keepVersions(version);
};

/** Circular SVG progress dash for the sidebar ring (matching SetupRow's geometry). */
export const ringDash = (percent: number | null, radius: number): { dash: string; indeterminate: boolean } => {
  const circumference = 2 * Math.PI * radius;
  if (percent === null) return { dash: `${(circumference * 0.3).toFixed(2)} ${circumference.toFixed(2)}`, indeterminate: true };
  const clamped = Math.max(0, Math.min(100, percent));
  return { dash: `${((clamped / 100) * circumference).toFixed(2)} ${circumference.toFixed(2)}`, indeterminate: false };
};

export type SidebarUpdateView =
  | { kind: 'available'; version: string; short: string; label: string; title: string; ariaLabel: string }
  | { kind: 'downloading'; version: string; short: string; percent: number | null; label: string; detail: string; ariaLabel: string }
  | { kind: 'verifying'; version: string; short: string; label: string; detail: string; ariaLabel: string }
  | { kind: 'ready'; version: string; short: string; label: string; action: 'install' | 'openInstaller'; actionLabel: string; ariaLabel: string }
  | { kind: 'installing'; version: string; short: string; label: string; ariaLabel: string }
  | { kind: 'error'; version: string; short: string; label: string; detail: string; ariaLabel: string };

/** Persistent sidebar footer view while an app update is relevant across screens; null when idle or up to date. */
export const sidebarUpdateView = (view: AppUpdateView | null, words: Pick<PlatformWords, 'mac'> = MAC): SidebarUpdateView | null => {
  if (!view) return null;
  switch (view.state) {
    case 'available': {
      const { version } = view.release;
      return {
        kind: 'available',
        version,
        short: shortVersion(version),
        label: 'Update available',
        title: keepVersions(`Serra ${version} is available`),
        ariaLabel: keepVersions(`Serra ${version} is available. Open Updates.`),
      };
    }
    case 'downloading': {
      const { version } = view.release;
      const percent = progressPercent(view.received, view.total);
      return {
        kind: 'downloading',
        version,
        short: shortVersion(version),
        percent,
        label: 'Downloading',
        detail: percent !== null ? `${percent}%` : '…',
        ariaLabel: percent !== null ? keepVersions(`Downloading Serra ${version}, ${percent}%`) : keepVersions(`Downloading Serra ${version}`),
      };
    }
    case 'verifying': {
      const { version } = view.release;
      return {
        kind: 'verifying',
        version,
        short: shortVersion(version),
        label: 'Checking update',
        detail: '…',
        ariaLabel: keepVersions(`Checking Serra ${version}`),
      };
    }
    case 'ready': {
      const { version } = view.release;
      const replace = view.install.kind === 'replace';
      return {
        kind: 'ready',
        version,
        short: shortVersion(version),
        label: 'Update ready',
        action: replace ? 'install' : 'openInstaller',
        // Linux has no installer: the downloaded AppImage is shown in the file manager.
        actionLabel: replace ? 'Restart to update' : words.mac ? 'Open installer' : 'Show download',
        ariaLabel: keepVersions(`Serra ${version} is ready to install`),
      };
    }
    case 'installing': {
      const { version } = view.release;
      return {
        kind: 'installing',
        version,
        short: shortVersion(version),
        label: 'Installing…',
        ariaLabel: keepVersions(`Installing Serra ${version}`),
      };
    }
    case 'error': {
      if (!view.release || (view.stage !== 'download' && view.stage !== 'verify')) return null;
      const { version } = view.release;
      return {
        kind: 'error',
        version,
        short: shortVersion(version),
        label: 'Update failed',
        detail: 'Retry',
        ariaLabel: keepVersions(`Update to Serra ${version} failed. Open Updates to try again.`),
      };
    }
    case 'unavailable':
    case 'idle':
    case 'checking':
    case 'up-to-date':
    case 'no-build':
      return null;
  }
};

export interface SettingsUpdateBadge {
  text: string;
  tone: 'up' | 'muted' | 'down';
  ariaLabel: string;
}

/** Pill badge beside Settings › App › Updates. */
export const settingsUpdateBadge = (view: AppUpdateView | null): SettingsUpdateBadge | null => {
  if (!view) return null;
  switch (view.state) {
    case 'available':
      return { text: 'New', tone: 'up', ariaLabel: 'Update available' };
    case 'downloading': {
      const percent = progressPercent(view.received, view.total);
      return { text: percent !== null ? `${percent}%` : '…', tone: 'muted', ariaLabel: 'Downloading update' };
    }
    case 'verifying':
    case 'installing':
      return { text: '…', tone: 'muted', ariaLabel: 'Preparing update' };
    case 'ready':
      return { text: 'Ready', tone: 'up', ariaLabel: 'Update ready' };
    case 'error':
      return view.release && (view.stage === 'download' || view.stage === 'verify')
        ? { text: 'Failed', tone: 'down', ariaLabel: 'Update failed' }
        : null;
    case 'unavailable':
    case 'idle':
    case 'checking':
    case 'up-to-date':
    case 'no-build':
      return null;
  }
};

export type UpdatePromptDecision =
  | { kind: 'none' }
  | { kind: 'mark-seen'; version: string }
  | { kind: 'show'; version: string; title: string; body: string };

/**
 * Decides whether to show the in-app corner notification card for an available update. Already-notified versions (OS
 * notification or prior in-app show), dismissed versions, and Setup stay silent; visiting Updates marks it seen.
 */
export const inAppUpdatePrompt = ({
  view,
  pathname,
  notifiedVersion,
  dismissedVersion,
}: {
  view: AppUpdateView | null;
  pathname: string;
  notifiedVersion: string | null;
  dismissedVersion: string | null;
}): UpdatePromptDecision => {
  if (view?.state !== 'available') return { kind: 'none' };
  const { version } = view.release;
  if (version === notifiedVersion || version === dismissedVersion) return { kind: 'none' };
  if (pathname === UPDATES_PATH) return { kind: 'mark-seen', version };
  if (pathname.startsWith('/setup')) return { kind: 'none' };
  return {
    kind: 'show',
    version,
    title: keepVersions(`Serra ${version} is available`),
    body: 'A newer version is ready to download.',
  };
};
