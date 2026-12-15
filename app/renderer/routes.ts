// Every screen the window can show, in sidebar order. The router (App.tsx) and the sidebar both read this table,
// so a sidebar item can't exist without a route. Screen tickets replace their own `screens/<Screen>.tsx` and don't
// edit this file or the router.
// Pure data and functions: imported by `node --test` as well as the renderer.

export type SidebarSection = 'jobs' | 'knowledge' | 'settings';

/** Settings' own sub-menu, in order: what the bot is, what it knows, what it may reach, and the app itself. */
export type SettingsGroup = 'Bot' | 'Knowledge' | 'Access' | 'App';
export const settingsGroups: readonly SettingsGroup[] = ['Bot', 'Knowledge', 'Access', 'App'];

/** The live counts a sidebar item can show (see badges.logic.ts). */
export type BadgeKey = 'needsYou' | 'running' | 'proposals' | 'untagged' | 'drift';

export interface Route {
  id: string;
  path: string;
  /** The sidebar label and the screen's title. */
  label: string;
  section: SidebarSection;
  badge?: BadgeKey;
  /** The sidebar's name for the item when it differs from the screen's (Needs you is the sidebar's Jobs). */
  navLabel?: string;
  /** Where a settings screen sits in Settings' sub-menu. */
  group?: SettingsGroup;
  /** False for a screen reached from inside another (a Jobs tab, New task's button), not from its own sidebar item. */
  nav?: false;
  /** The ticket that builds the screen, shown on its placeholder. */
  ticket: string;
  /**
   * What the screen needs from setup before it can show anything (SERRA-51). Until then the shell shows the shared
   * "finish setup" state (setup/SetupRequired.tsx) in its place. Screens without it work with no profile.
   */
  needs?: SetupNeed;
  /** A paired server does instead (SB-34): with every profile moved to a server, its list still opens. */
  orServer?: true;
}

/** `profile`: the screen reads or writes the bot's profile folder. */
type SetupNeed = 'profile';

export const routes = [
  { id: 'jobs-needs-you', path: '/jobs/needs-you', label: 'Needs you', navLabel: 'Jobs', section: 'jobs', badge: 'needsYou', needs: 'profile', ticket: 'APP-12' },
  { id: 'jobs-running', path: '/jobs/running', label: 'Running', section: 'jobs', badge: 'running', nav: false, needs: 'profile', ticket: 'APP-12' },
  { id: 'jobs-done', path: '/jobs/done', label: 'Done today', section: 'jobs', nav: false, needs: 'profile', ticket: 'APP-12' },
  { id: 'new-task', path: '/jobs/new', label: 'New task', section: 'jobs', nav: false, needs: 'profile', ticket: 'APP-25' },
  { id: 'knowledge-overview', path: '/knowledge/overview', label: 'Overview', section: 'knowledge', needs: 'profile', ticket: 'SERRA-KB-GROWTH' },
  { id: 'knowledge-graph', path: '/knowledge/graph', label: 'Graph', section: 'knowledge', needs: 'profile', ticket: 'SERRA-93' },
  { id: 'about-me', path: '/knowledge/about', label: 'About me', section: 'knowledge', needs: 'profile', ticket: 'SERRA-41' },
  { id: 'proposals', path: '/knowledge/proposals', label: 'Proposals', section: 'knowledge', badge: 'proposals', needs: 'profile', ticket: 'APP-13' },
  { id: 'pages', path: '/knowledge/pages', label: 'Pages', section: 'knowledge', needs: 'profile', ticket: 'APP-20' },
  { id: 'settings-bot', path: '/settings/bot', label: 'Bot & Slack', section: 'settings', group: 'Bot', needs: 'profile', ticket: 'APP-14' },
  { id: 'settings-channels', path: '/settings/channels', label: 'Channels', section: 'settings', group: 'Bot', needs: 'profile', ticket: 'SB-5' },
  { id: 'settings-people', path: '/settings/people', label: 'People', section: 'settings', group: 'Bot', needs: 'profile', ticket: 'APP-14' },
  { id: 'settings-repositories', path: '/settings/repositories', label: 'Repositories', section: 'settings', group: 'Bot', needs: 'profile', ticket: 'APP-14' },
  { id: 'settings-worker', path: '/settings/worker', label: 'Worker', section: 'settings', group: 'Bot', needs: 'profile', ticket: 'APP-14' },
  { id: 'settings-alerts', path: '/settings/alerts', label: 'Alerts', section: 'settings', group: 'Bot', needs: 'profile', ticket: 'APP-14' },
  { id: 'brief', path: '/settings/brief', label: 'Brief & policy', section: 'settings', group: 'Knowledge', needs: 'profile', ticket: 'APP-21' },
  { id: 'settings-meetings', path: '/settings/meetings', label: 'Meetings', section: 'settings', group: 'Knowledge', needs: 'profile', ticket: 'SERRA-62' },
  { id: 'secrets', path: '/settings/secrets', label: 'Secrets', section: 'settings', group: 'Access', needs: 'profile', ticket: 'APP-15' },
  { id: 'tools', path: '/settings/tools', label: 'Tools', section: 'settings', group: 'Access', needs: 'profile', ticket: 'APP-23' },
  { id: 'settings-profiles', path: '/settings/profiles', label: 'Profiles', section: 'settings', group: 'App', needs: 'profile', orServer: true, ticket: 'SB-10' },
  { id: 'settings-servers', path: '/settings/servers', label: 'Servers', section: 'settings', group: 'App', ticket: 'SB-33' },
  { id: 'settings-appearance', path: '/settings/appearance', label: 'Appearance', section: 'settings', group: 'App', ticket: 'APP-28' },
  { id: 'settings-voice', path: '/settings/voice', label: 'Voice', section: 'settings', group: 'App', ticket: 'VOICE-1' },
  { id: 'updates', path: '/settings/updates', label: 'Updates', section: 'settings', group: 'App', ticket: 'APP-19' },
  { id: 'settings-command-line', path: '/settings/command-line', label: 'Command line', section: 'settings', group: 'App', ticket: 'CLI-1' },
  { id: 'diagnostics', path: '/settings/diagnostics', label: 'Diagnostics', section: 'settings', group: 'App', needs: 'profile', ticket: 'APP-22' },
] as const satisfies readonly Route[];

export type RouteId = (typeof routes)[number]['id'];

/**
 * Sidebar group headings, in order. Jobs is a single item under New task. Knowledge holds only what the owner checks:
 * what the bot knows and what to add or remove; Brief & policy is a setting. Settings is one entry at the foot of the
 * sidebar that opens its own grouped sub-menu (`settingsGroups`).
 */
export const sections: readonly { id: SidebarSection; heading: string | null }[] = [
  { id: 'jobs', heading: null },
  { id: 'knowledge', heading: 'Knowledge' },
  { id: 'settings', heading: 'Settings' },
];

/** True for a path inside Settings, where the sidebar shows Settings' sub-menu. */
export const inSettings = (path: string): boolean => path.startsWith('/settings/');

/** What the window opens on when it has no saved screen: the jobs that need the owner. */
export const defaultPath = '/jobs/needs-you';

export const routeForPath = (path: string): Route | undefined => routes.find((route) => route.path === path);

/** Where to start: the screen saved in prefs if it still exists, otherwise the default. */
export const initialPath = (lastScreen: string | null | undefined): string =>
  lastScreen && routeForPath(lastScreen) ? lastScreen : defaultPath;
