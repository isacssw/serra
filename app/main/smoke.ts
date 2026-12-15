// `--smoke` checks, run against the real window: no Node in the page, the bridge is there, and with no daemon the
// window gets `stopped` and a failing call rejects with its message instead of crashing anything.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, nativeTheme } from 'electron';
import type { Accent, Theme } from './bridge.ts';
import { accents } from './prefs.ts';
import { codeRoot } from '../../src/config.ts';
import { createJournal } from '../../src/knowledge-journal.ts';
import { createProfile } from '../../src/setup.ts';
import { readProfileFile, writeProfileFile } from '../../src/config.ts';
import { findOrca } from '../../src/orca.ts';
import { startStatusServer } from '../../src/status-socket.ts';
import type { BotStatus } from '../../src/contracts.ts';
import { writeChatFixture } from './chat-fixture.ts';
import { writeGraphFixture } from './graph-fixture.ts';
import { windowOptions } from './window-options.ts';
import { missingRuntimeFiles } from './runtime-files.ts';
import { cliBundle } from './cli-install.ts';
import { appMenuPaths, DESKTOP_ID, desktopEntry } from './app-menu.logic.ts';

interface PageReport {
  require: string;
  process: string;
  module: string;
  bridge: string[];
  status: unknown;
  pushed: unknown;
  rejected: string;
  fileLink: string;
  prefsTheme: unknown;
  savedScreen: unknown;
  renderer: RendererReport;
}

/** APP-10: the built renderer mounted, its header shows real state, and each sidebar link opens its own screen. */
interface RendererReport {
  title: string;
  /** SERRA-51: with no profile the window opens on setup's welcome, full-window, with no sidebar. */
  setup: { hash: string; heading: string | null; sidebar: boolean };
  /** Sidebar items that showed the shared "finish setup" state instead of their screen. */
  gated: string[];
  header: string | null;
  visited: { route: string; label: string; heading: string | null; hash: string }[];
  /**
   * APP-16: ⌘K on each screen opens the palette and Escape closes it; a search then Enter opens the screen found.
   * `shutByLateClose`: screens where a late `close` event from an earlier close shut the reopened palette.
   */
  palette: { opened: string[]; notOpened: string[]; shutByLateClose: string[]; options: number; ranTo: string | null };
}

// Runs in the page, through the same `window.serra` the renderer uses. Listens for the next status push first,
// then asks main to resend.
const pageScript = `(async () => {
  const pushed = new Promise((resolve) => { const off = window.serra.on.status((s) => { off(); resolve(s); }); });
  const rejected = (promise) => promise.then(() => 'resolved', (error) => error.message);
  return {
    require: typeof require, process: typeof process, module: typeof module,
    bridge: Object.keys(window.serra).sort(),
    status: await window.serra.bot.status(),
    pushed: await Promise.race([pushed, new Promise((r) => setTimeout(() => r('no push'), 3000))]),
    rejected: await rejected(window.serra.diagnostics.logTail(0)),
    fileLink: await rejected(window.serra.app.openExternal('file:///etc/hosts')),
    prefsTheme: (await window.serra.app.getPrefs()).theme,
    savedScreen: (await window.serra.app.setPrefs({ lastScreen: '/smoke' }), (await window.serra.app.getPrefs()).lastScreen),
    renderer: await (async () => {
      const wait = async (check) => { for (let i = 0; i < 60 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
      const header = () => document.querySelector('[data-status-tone]')?.textContent ?? null;
      await wait(() => document.querySelector('[data-serra-setup] h1'));
      const setup = { hash: location.hash, heading: document.querySelector('[data-serra-setup] h1')?.textContent ?? null, sidebar: Boolean(document.querySelector('[data-serra-sidebar]')) };
      location.hash = '#/jobs/needs-you';
      await wait(() => header() === 'Serra · stopped');
      const visited = [];
      const gated = [];
      for (const link of document.querySelectorAll('[data-serra-sidebar] a[data-route]')) {
        const label = link.querySelector('span')?.textContent ?? '';
        link.click();
        // A screen shared by several items (Jobs) names the item it shows in data-screen-label; others use their h1.
        const heading = () => document.querySelector('[data-serra-main] [data-screen-label]')?.getAttribute('data-screen-label')
          ?? document.querySelector('[data-serra-main] h1')?.textContent ?? null;
        await wait(() => heading() === label);
        visited.push({ route: link.dataset.route, label, heading: heading(), hash: location.hash });
        if (document.querySelector('[data-serra-main] [data-setup-required]')) gated.push(link.dataset.route);
      }
      const palette = await (async () => {
        const dialog = () => document.querySelector('dialog[data-command-palette]');
        const field = () => dialog()?.querySelector('input') ?? null;
        const opened = [], notOpened = [], shutByLateClose = [];
        let options = 0;
        for (const link of document.querySelectorAll('[data-serra-sidebar] a[data-route]')) {
          link.click();
          document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
          if (await wait(() => dialog()?.open && field())) opened.push(link.dataset.route); else notOpened.push(link.dataset.route);
          // A dialog's close event comes a task after it shut, and Chromium can hold several back while frames are
          // slow (a cold CI runner), so one from the last Escape can reach the palette just reopened. It must stay open.
          if (dialog()?.open) {
            dialog().dispatchEvent(new Event('close'));
            await new Promise((r) => setTimeout(r, 50));
            if (!dialog()?.open) { shutByLateClose.push(link.dataset.route); continue; }
          }
          options = Math.max(options, document.querySelectorAll('dialog[data-command-palette] [role=option]').length);
          field()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await wait(() => !dialog()?.open);
        }
        window.dispatchEvent(new Event('serra:open-command-palette'));
        await wait(() => field());
        const input = field();
        if (input) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'diagnostics');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(() => dialog()?.querySelector('[role=option]')?.textContent?.startsWith('Diagnostics'));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        }
        const heading = () => document.querySelector('[data-serra-main] h1')?.textContent ?? null;
        await wait(() => heading() === 'Diagnostics' && !dialog()?.open);
        return { opened, notOpened, shutByLateClose, options, ranTo: dialog()?.open ? null : heading() };
      })();
      return { title: document.title, setup, gated, header: header(), visited, palette };
    })(),
  };
})()`;

/** The window's smallest size (window-options.ts): every screen must still fit its width. */
const NARROW = { width: 640, height: 720 };
/** A split view's detail pane (a proposal's diff, the page editor) narrower than this is unusable. */
const MIN_DETAIL_WIDTH = 320;

/**
 * A throwaway profile with one indexed page and one proposal that changes it, so Proposals and Pages show their
 * list and detail side by side (or stacked) instead of an empty state.
 */
const layoutProfile = (): string => {
  const directory = join(mkdtempSync(join(tmpdir(), 'serra-smoke-profile-')), 'profile');
  createProfile(directory, {
    version: 1, bot: { id: 'smoke', name: 'Smoke' }, owner: { name: 'Smoke Owner', slackUserId: 'U0123456789', githubLogin: 'smoke' },
    project: { path: codeRoot, remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [], repositories: [],
  });
  const page = (description: string, extra: string[], text: string): string =>
    ['---', 'type: preference', `description: ${description}`, 'written: 2026-11-19', ...extra, 'sources:', '  - Owner interview, 2026-11-19', '---', '', text, ''].join('\n');
  const knowledge = join(directory, 'knowledge');
  mkdirSync(join(knowledge, 'owner'), { recursive: true });
  mkdirSync(join(knowledge, 'people'), { recursive: true });
  const team = ['verified: 2026-11-19', 'audience: team'];
  writeFileSync(join(knowledge, 'owner/role.md'), page("The owner's role", team, '# Smoke Owner\n\n- Tech lead for the payments API.\n- Works 09:00–17:00, Monday to Thursday.'));
  writeFileSync(join(knowledge, 'owner/working-style.md'), page('How the owner decides', team, '# How I work\n\n- Risky releases ship on Tuesday.\n- A bug fix starts with a failing test.'));
  writeFileSync(join(knowledge, 'owner/voice.md'), page('How the owner writes', team, '# Voice\n\n- Lead with the answer.\n- No exclamation marks.'));
  writeFileSync(join(knowledge, 'owner/notes.md'), page('Private notes', ['verified: 2026-11-19'], '# Notes\n\n- Owner-only.'));
  writeFileSync(join(knowledge, 'people/ana-silva.md'), page('Who Ana is', team, '# Ana Silva\n\n- Product manager. Prefers short written notes.'));
  writeFileSync(join(knowledge, 'index.md'), "# Knowledge index\n\n| When the request | Open | What it gives you |\n|---|---|---|\n"
    + "| who owns what | `owner/role.md` | The owner's role |\n| releases, tests | `owner/working-style.md` | How the owner decides |\n"
    + "| writing | `owner/voice.md` | How the owner writes |\n| private | `owner/notes.md` | Private notes |\n| mentions Ana | `people/ana-silva.md` | Who Ana is |\n");
  // A history for Overview: each page approved on its own day, one later edit that left an old rule beside its
  // replacement, and replies that named the pages they used.
  const backups = join(directory, 'backups', 'knowledge');
  const approved = [['owner/role.md', '2026-10-06'], ['owner/voice.md', '2026-10-06'], ['owner/notes.md', '2026-10-13'], ['owner/working-style.md', '2026-10-20'], ['people/ana-silva.md', '2026-11-03']] as const;
  const styleBefore = page('How the owner decides', team, '# How I work\n\n- Risky releases ship on Tuesday.\n- A bug fix starts with a failing test.');
  const styleAfter = page('How the owner decides', team, '# How I work\n\n- Risky releases ship on Tuesday.\n- A bug fix starts with a failing test.\n- Risky releases ship on Thursday now.');
  writeFileSync(join(knowledge, 'owner/working-style.md'), styleAfter);
  const record = (id: string, at: string, files: { path: string; before: string | null; after: string }[]): void => {
    mkdirSync(join(backups, id), { recursive: true });
    writeFileSync(join(backups, id, 'change.json'), JSON.stringify({ id, action: files[0]!.before === null ? 'promote' : 'edit', at: `${at}T10:00:00.000Z`, proposal: 'smoke', page: files[0]!.path, files }));
  };
  for (const [path, at] of approved) {
    record(`${at.replaceAll('-', '')}-${path.replace(/\W/g, '-')}`, at, [{ path, before: null, after: path === 'owner/working-style.md' ? styleBefore : readFileSync(join(knowledge, path), 'utf8') }]);
  }
  record('20261118-edit-working-style', '2026-11-18', [{ path: 'owner/working-style.md', before: styleBefore, after: styleAfter }]);
  mkdirSync(join(directory, 'logs'), { recursive: true });
  const uses: [string[], string, string][] = [
    [['owner/role.md', 'owner/working-style.md'], 'can we ship the refunds change on Thursday?', 'Yes: risky releases ship on Thursday now. Run the smoke suite first.'],
    [['owner/working-style.md'], 'do I need a test for this one-line fix?', 'Yes. A bug fix starts with a failing test.'],
    [[], 'thanks!', 'Any time.'],
    [['people/ana-silva.md', 'owner/role.md'], 'how should I send Ana the launch numbers?', 'A short written note: Ana prefers that to a call.'],
    [['owner/working-style.md'], 'is Thursday ok for the webhook release?', 'Thursday works: that is the current release day.'],
  ];
  writeFileSync(join(directory, 'logs', 'knowledge-usage.jsonl'), uses.map(([cited, request, reply], at) =>
    JSON.stringify({ at: new Date(Date.now() - (at + 1) * 86_400_000).toISOString(), runId: `smoke-${at}`, visibility: 'team', cited, offered: 4, request, reply })).join('\n') + '\n');
  // A weekly review, as the T3 run would have written it, with the rewrite it proposed, so Overview shows its digest.
  mkdirSync(join(knowledge, 'proposals', 'from-review', new Date().toISOString().slice(0, 10)), { recursive: true });
  writeFileSync(join(knowledge, 'proposals', 'from-review', new Date().toISOString().slice(0, 10), '.from.json'), JSON.stringify({ who: 'Weekly review', owner: false, via: 'review' }));
  writeFileSync(join(knowledge, 'proposals', 'from-review', new Date().toISOString().slice(0, 10), `${new Date().toISOString().slice(0, 10)}-owner-working-style.md`),
    page('How the owner decides', ['verified: no', 'audience: team', 'target: owner/working-style.md'], '# How I work\n\n- Risky releases ship on Thursday now.\n- A bug fix starts with a failing test.\n\n## Replaced\n\n- Until 2026-11-18: Risky releases ship on Tuesday.')
      .replace('  - Owner interview, 2026-11-19\n', `  - Owner interview, 2026-11-19\n  - Weekly review, ${new Date().toISOString().slice(0, 10)}\n`));
  mkdirSync(join(directory, 'knowledge-reviews'), { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  writeFileSync(join(directory, 'knowledge-reviews', `${today}.json`), JSON.stringify({
    id: today, at: new Date().toISOString(), from: new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10), to: today,
    summary: 'Your notes shaped 4 of 5 replies this week, most of all how you decide about releases. Two rules on that page disagree: settle the release day.',
    replies: 5, withKnowledge: 4, score: { before: 91, now: 84 }, facts: { before: 6, now: 7 },
    used: [{ page: 'owner/working-style.md', title: 'How the owner decides', uses: 3 }, { page: 'owner/role.md', title: "The owner's role", uses: 2 }],
    missing: [{ topic: 'who approves refunds over 500 EUR', count: 2 }],
    suggestions: [
      { id: 'replace:owner/working-style.md', kind: 'replace', page: 'owner/working-style.md', title: 'How the owner decides', why: 'Keeps Thursday, the newer rule, and moves Tuesday under Replaced.', proposal: `from-review/${today}/${today}-owner-working-style.md` },
    ],
    examples: [{ page: 'owner/working-style.md', title: 'How the owner decides', request: 'can we ship the refunds change on Thursday?', withPage: 'Yes, Thursday works: risky releases ship on Thursday now. Run the smoke suite first.', without: "I don't know which day risky releases ship. Check with the owner before shipping anything risky." }],
  }));
  writeFileSync(join(knowledge, 'proposals/2026-11-19-role.md'), page("The owner's role", ['verified: no', 'target: owner/role.md'], 'Owns the API and reviews every PR.'));
  // A correction that repeats a page the owner has, so Proposals shows where it belongs.
  writeFileSync(join(knowledge, 'proposals/2026-11-20-release-days.md'), page('When the owner ships', ['verified: no'], '- Risky releases ship on Thursday now.'));
  // A page changed outside Serra after the owner approved the rest, so Pages shows its notice.
  createJournal(knowledge).seed();
  writeFileSync(join(knowledge, 'owner/voice.md'), page('How the owner writes', team, '# Voice\n\n- Lead with the answer.\n- No exclamation marks.\n- Edited by hand.'));
  return directory;
};

interface LayoutReport { width: number; screens: { route: string; overflow: number; detailWidth: number | null }[] }

// At the narrowest window (macOS may keep it a little wider than asked), on every screen but Diagnostics (its checks
// reach T3, GitHub and Slack): nothing sticks out past the right edge, and a split view's detail pane stays usable.
const layoutScript = (profileDir: string): string => `(async () => {
  const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
  await window.serra.app.setPrefs({ profileDir: ${JSON.stringify(profileDir)} });
  window.dispatchEvent(new Event('serra:setup-changed'));
  await wait(() => !document.querySelector('[data-setup-required]'));
  // The sidebar counts load a moment after the profile: wait for one so every capture shows them.
  await wait(() => document.querySelector('[data-serra-sidebar] a[data-route] span[aria-label]'));
  const screens = [];
  for (const link of document.querySelectorAll('[data-serra-sidebar] a[data-route]')) {
    if (link.dataset.route === 'diagnostics') continue;
    const label = link.querySelector('span')?.textContent ?? '';
    link.click();
    // The list is a <nav> beside (or above) the selected item's detail: a proposal's diff, the page editor.
    const detailPane = () => document.querySelector('[data-serra-main] nav[aria-label="' + label + '"]')?.nextElementSibling ?? null;
    const split = ['proposals', 'pages'].includes(link.dataset.route);
    await wait(() => (split ? detailPane() : document.querySelector('[data-serra-main] h1, [data-serra-main] [data-screen-label]')));
    await new Promise((r) => setTimeout(r, 300));
    const main = document.querySelector('[data-serra-main]');
    const detail = split ? detailPane() : null;
    // A control past the page's content edge (its title row spans it) spills into the padding or is cut off, which
    // scrollWidth doesn't show.
    const right = main.querySelector('header').getBoundingClientRect().right;
    const cut = Math.max(0, ...[...main.querySelectorAll('button, input, select, textarea, a')].map((el) => Math.round(el.getBoundingClientRect().right - right)));
    screens.push({ route: link.dataset.route, overflow: Math.max(main.scrollWidth - main.clientWidth, cut), detailWidth: detail ? Math.round(detail.getBoundingClientRect().width) : null });
  }
  await window.serra.app.setPrefs({ profileDir: null });
  window.dispatchEvent(new Event('serra:setup-changed'));
  return { width: window.innerWidth, screens };
})()`;

const runLayoutChecks = async (window: BrowserWindow): Promise<string[]> => {
  const directory = layoutProfile();
  const [width, height] = window.getSize();
  try {
    window.setSize(NARROW.width, NARROW.height);
    const report = await window.webContents.executeJavaScript(layoutScript(directory)) as LayoutReport;
    console.log(`[serra] smoke layout at ${report.width}px:`, JSON.stringify(report.screens));
    return [
      report.screens.length < 14 && 'the layout check did not visit every screen',
      ...report.screens.filter((screen) => screen.overflow > 1).map((screen) => `${screen.route} is ${screen.overflow}px too wide for a ${report.width}px window`),
      ...['proposals', 'pages'].filter((route) => {
        const screen = report.screens.find((item) => item.route === route);
        return !screen || screen.detailWidth === null || screen.detailWidth < MIN_DETAIL_WIDTH;
      }).map((route) => `${route}'s detail pane is narrower than ${MIN_DETAIL_WIDTH}px in a ${report.width}px window`),
    ].filter((failure): failure is string => typeof failure === 'string');
  } finally {
    if (width && height) window.setSize(width, height);
    rmSync(join(directory, '..'), { recursive: true, force: true });
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Theme (APP-28)
// ---------------------------------------------------------------------------------------------------------------

/** What the window shows after a theme change, read in the page. */
interface ThemeReport { dataTheme: string | null; saved: unknown; checked: string | null; prefersDark: boolean; how: string }

const themeHelpers = `
  const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
  const openAppearance = async () => {
    document.querySelector('[data-serra-sidebar] a[data-route="settings-appearance"]')?.click();
    return wait(() => document.querySelector('[data-serra-main] input[data-theme-option]'));
  };
  const report = async (theme, how) => {
    const shown = () => (theme === 'system' ? !('theme' in document.documentElement.dataset) : document.documentElement.dataset.theme === theme);
    await wait(shown);
    await openAppearance();
    // Saved once prefs say so; matchMedia then reflects nativeTheme, which main set from the save.
    await wait(async () => (await window.serra.app.getPrefs()).theme === theme);
    await new Promise((r) => setTimeout(r, 150));
    return {
      dataTheme: document.documentElement.dataset.theme ?? null,
      saved: (await window.serra.app.getPrefs()).theme,
      checked: document.querySelector('[data-serra-main] input[data-theme-option]:checked')?.value ?? null,
      prefersDark: matchMedia('(prefers-color-scheme: dark)').matches,
      how,
    };
  };`;

/** Picks a theme on Settings › Appearance. */
const themeControlScript = (theme: Theme): string => `(async () => {${themeHelpers}
  await openAppearance();
  document.querySelector('[data-serra-main] input[data-theme-option="${theme}"]')?.click();
  return report('${theme}', 'Settings › Appearance');
})()`;

/** What the window shows after an accent change, read in the page. */
interface AccentReport { dataAccent: string | null; saved: unknown; checked: string | null; overrides: number }

/** Picks an accent card on Settings › Appearance and waits for the window and the saved pref to follow. */
const accentControlScript = (accent: Accent): string => `(async () => {${themeHelpers}
  await openAppearance();
  document.querySelector('[data-serra-main] input[data-accent-option="${accent}"]')?.click();
  const want = ${JSON.stringify(accent === 'graphite' ? null : accent)};
  await wait(() => (document.documentElement.dataset.accent ?? null) === want);
  await wait(async () => (await window.serra.app.getPrefs()).accent === '${accent}');
  // Past the cross-fade.
  await new Promise((r) => setTimeout(r, 400));
  return {
    dataAccent: document.documentElement.dataset.accent ?? null,
    saved: (await window.serra.app.getPrefs()).accent,
    checked: document.querySelector('[data-serra-main] input[data-accent-option]:checked')?.value ?? null,
    overrides: [...document.documentElement.style].filter((name) => name.startsWith('--color-')).length,
  };
})()`;

/** Picks a theme with ⌘K › Switch theme…, then checks the Appearance control followed. */
const themePaletteScript = (theme: Theme, label: string): string => `(async () => {${themeHelpers}
  const dialog = () => document.querySelector('dialog[data-command-palette]');
  const field = () => dialog()?.querySelector('input') ?? null;
  const type = (text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field(), text);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const enter = () => field()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  window.dispatchEvent(new Event('serra:open-command-palette'));
  await wait(() => field());
  type('switch theme');
  await wait(() => dialog()?.querySelector('[role=option]')?.textContent?.startsWith('Switch theme'));
  enter();
  await wait(() => [...(dialog()?.querySelectorAll('[role=option]') ?? [])].some((o) => o.textContent?.startsWith('${label}')));
  type('${label}');
  await wait(() => dialog()?.querySelector('[role=option]')?.textContent?.startsWith('${label}'));
  enter();
  await wait(() => !dialog()?.open);
  return report('${theme}', '⌘K › Switch theme…');
})()`;

/** The knowledge screens whose visible words the smoke run counts. */
const KNOWLEDGE_ROUTES = ['knowledge-overview', 'about-me', 'proposals', 'pages', 'brief'];

/** Words a person can see in the main pane: everything rendered, and what fits in the first screenful. */
const wordsScript = `(() => {
  const main = document.querySelector('[data-serra-main]');
  const count = (text) => (text.match(/[\\p{L}\\p{N}][\\p{L}\\p{N}'’.-]*/gu) ?? []).length;
  let total = 0; let firstScreen = 0;
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !node.textContent.trim() || el.closest('[hidden], [aria-hidden="true"], dialog:not([open])')) continue;
    // Inside a closed <details>, only its summary shows.
    const shut = el.closest('details:not([open])');
    if (shut && !el.closest('summary')) continue;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) continue;
    const range = document.createRange(); range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (rects.length === 0) continue;
    const words = count(node.textContent);
    total += words;
    if (rects[0].top < window.innerHeight && rects[0].bottom > 0) firstScreen += words;
  }
  return { total, firstScreen };
})()`;

/** The least contrast text may have with what is behind it (WCAG AA for normal text). */
const MIN_CONTRAST = 4.5;

interface ContrastReport {
  route: string;
  checked: number;
  low: { text: string; ratio: number; color: string; background: string }[];
  /** Texts left out, by reason, so a read that finds none says which filter took them. */
  skipped: Record<'box' | 'hidden' | 'disabled' | 'faded', number>;
  /** On a read that finds no text: where the window was and what its dialogs were doing. */
  state?: unknown;
}

/** The failure for a read that found no text, with why, so a one-off on CI can be explained from its log. */
const noText = (theme: string, name: string, report: ContrastReport): string =>
  `${theme}: no text found on ${name} (skipped ${JSON.stringify(report.skipped)}, state ${JSON.stringify(report.state)})`;

/**
 * Opens one screen and measures every visible bit of text against the colours behind it (alpha layers composited,
 * colours resolved by drawing them on a canvas, so oklab and color-mix work). Disabled or faded text is skipped.
 */
/** Where the contrast check reads text on a screen. */
const SCREEN_SCOPES = '[data-serra-sidebar], [data-serra-main]';

/** Reads every text node in `scopes` against what is drawn behind it, in the page as it is now. */
const contrastMeasure = (route: string, scopes: string): string => `
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (css) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = 'rgba(0, 0, 0, 0)';
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const over = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);
  const page = rgba(getComputedStyle(document.body).backgroundColor);
  const behind = (el) => {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const colour = rgba(getComputedStyle(node).backgroundColor);
      if (colour[3] > 0) layers.push(colour);
      if (colour[3] >= 0.999) break;
    }
    return layers.reduceRight((acc, layer) => over(layer, acc), page);
  };
  const luminance = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  const faded = (el) => { for (let node = el; node; node = node.parentElement) if (Number(getComputedStyle(node).opacity) < 1) return true; return false; };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const seen = new Set();
  const low = [];
  let checked = 0;
  const skipped = { box: 0, hidden: 0, disabled: 0, faded: 0 };
  const fadedBy = [];
  const animations = (node) => node.getAnimations().map((a) => a.animationName + ' ' + a.playState + ' at ' + Math.round(Number(a.currentTime ?? -1)) + 'ms');
  for (const scope of document.querySelectorAll('${scopes}')) {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const el = text.parentElement;
      if (!el || seen.has(el) || !text.textContent.trim()) continue;
      seen.add(el);
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (box.width <= 1 || box.height <= 1) { skipped.box += 1; continue; }
      if (style.visibility === 'hidden') { skipped.hidden += 1; continue; }
      if (el.closest(':disabled, [aria-disabled="true"]')) { skipped.disabled += 1; continue; }
      if (faded(el)) {
        skipped.faded += 1;
        let node = el;
        while (Number(getComputedStyle(node).opacity) >= 1) node = node.parentElement;
        if (fadedBy.length < 3) fadedBy.push({ tag: node.tagName, opacity: getComputedStyle(node).opacity, animations: animations(node) });
        continue;
      }
      const background = behind(el);
      const color = over(rgba(style.color), background);
      const value = ratio(color, background);
      checked += 1;
      if (value < ${MIN_CONTRAST}) low.push({ text: text.textContent.trim().slice(0, 40), ratio: Math.round(value * 100) / 100, color: hex(color), background: hex(background) });
    }
  }
  const state = checked > 0 ? undefined : {
    hash: location.hash, scopes: document.querySelectorAll('${scopes}').length, visibility: document.visibilityState, focused: document.hasFocus(),
    h1: document.querySelector('[data-serra-main] h1')?.textContent ?? null, fadedBy,
    dialogs: [...document.querySelectorAll('dialog')].map((d) => ({ open: d.open, title: d.querySelector('h2')?.textContent ?? null, opacity: getComputedStyle(d).opacity, animations: animations(d) })),
  };
  return { route: '${route}', checked, low, skipped, state };
`;

const contrastScript = (route: string, scopes = SCREEN_SCOPES): string => `(async () => {
  const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
  ${route.startsWith('#') ? `location.hash = '${route}'; await new Promise((r) => setTimeout(r, 100));` : `document.querySelector('[data-serra-sidebar] a[data-route="${route}"]')?.click();`}
  await wait(() => document.querySelector('[data-serra-main] h1, [data-serra-main] [data-screen-label]'));
  // With a profile, the sidebar counts load a moment later; the capture should show them.
  ${route.startsWith('#') ? '' : "window.dispatchEvent(new Event('serra:refresh-counts')); await wait(() => document.querySelector('[data-serra-sidebar] a[data-route=proposals] span[aria-label]'));"}
  await new Promise((r) => setTimeout(r, 400));
${contrastMeasure(route, scopes)}})()`;

/** A palette in one mode, as the Appearance picker left <html>: its inline colour tokens. */
interface Look { accent: Accent; theme: 'light' | 'dark'; style: string }

/** Opens a sidebar screen the way `contrastScript` does, without reading it. */
const openScreenScript = (route: string): string => `(async () => {
  const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
  document.querySelector('[data-serra-sidebar] a[data-route="${route}"]')?.click();
  await wait(() => document.querySelector('[data-serra-main] h1, [data-serra-main] [data-screen-label]'));
  window.dispatchEvent(new Event('serra:refresh-counts'));
  await wait(() => document.querySelector('[data-serra-sidebar] a[data-route=proposals] span[aria-label]'));
  await new Promise((r) => setTimeout(r, 400));
})()`;

/**
 * Puts `look` on <html> with transitions held, so every colour is at rest at once, then reads the screen. `null`
 * lets transitions run again (the caller restores the real accent and theme through the picker).
 */
const lookScript = (look: Look | null, route: string): string => look === null
  ? "document.getElementById('serra-smoke-hold')?.remove()"
  : `(async () => {
  const root = document.documentElement;
  if (!document.getElementById('serra-smoke-hold')) {
    const hold = document.createElement('style');
    hold.id = 'serra-smoke-hold';
    hold.textContent = '*, *::before, *::after, ::details-content { transition: none !important; }';
    document.head.append(hold);
  }
  // A closed <details> keeps its content's style from when it last rendered (Chromium skips that subtree), so the
  // text would read in the look before this one. Open them: what a person sees once they expand it is measured.
  for (const details of document.querySelectorAll('[data-serra-main] details:not([open])')) details.open = true;
  root.style.cssText = ${JSON.stringify(look.style)};
  root.dataset.theme = '${look.theme}';
  root.dataset.accent = '${look.accent}';
  getComputedStyle(root).color;
  await new Promise((r) => requestAnimationFrame(() => r()));
${contrastMeasure(route, SCREEN_SCOPES)}})()`;

/** The screens the contrast check visits: every sidebar item but Diagnostics (its checks reach T3, GitHub, Slack). */
const routesScript = `[...document.querySelectorAll('[data-serra-sidebar] a[data-route]')].map((a) => a.dataset.route).filter((r) => r !== 'diagnostics')`;

/**
 * Switches the theme with the Appearance control and with ⌘K, and checks the page (`data-theme`, the control, the
 * saved pref, prefers-color-scheme) and main (`nativeTheme.themeSource`) follow. Then reads every screen in forced
 * light and forced dark for unreadable text. `SERRA_SMOKE_SHOTS=<folder>` also saves a screenshot of each.
 */
const runThemeChecks = async (window: BrowserWindow): Promise<string[]> => {
  const failures: string[] = [];
  const directory = layoutProfile();
  const shots = process.env.SERRA_SMOKE_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  // Screenshots from every run at one size, so before and after line up whatever the display allows the window.
  const { debugger: devtools } = window.webContents;
  if (shots) {
    if (!devtools.isAttached()) devtools.attach('1.3');
    await devtools.sendCommand('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
  }
  const capture = async (): Promise<Buffer> =>
    Buffer.from((await devtools.sendCommand('Page.captureScreenshot', { format: 'png' }) as { data: string }).data, 'base64');
  const run = async <T>(script: string): Promise<T> => await window.webContents.executeJavaScript(script) as T;
  const expect = (theme: Theme, report: ThemeReport): void => {
    const where = `${report.how} → ${theme}`;
    console.log(`[serra] smoke theme: ${where}: data-theme ${report.dataTheme ?? '(none)'}, saved ${String(report.saved)}, control ${report.checked}, nativeTheme ${nativeTheme.themeSource}, prefers dark ${report.prefersDark}`);
    if (report.dataTheme !== (theme === 'system' ? null : theme)) failures.push(`${where}: data-theme is ${report.dataTheme ?? '(none)'}`);
    if (report.saved !== theme) failures.push(`${where}: the pref saved is ${String(report.saved)}`);
    if (report.checked !== theme) failures.push(`${where}: the Appearance control shows ${report.checked}`);
    if (nativeTheme.themeSource !== theme) failures.push(`${where}: nativeTheme.themeSource is ${nativeTheme.themeSource}`);
    if (theme !== 'system' && report.prefersDark !== (theme === 'dark')) failures.push(`${where}: the page's prefers-color-scheme did not follow nativeTheme`);
  };
  const expectAccent = (accent: Accent, report: AccentReport): void => {
    console.log(`[serra] smoke accent → ${accent}: data-accent ${report.dataAccent ?? '(none)'}, saved ${String(report.saved)}, card ${report.checked}, overrides ${report.overrides}`);
    if (report.dataAccent !== (accent === 'graphite' ? null : accent)) failures.push(`accent → ${accent}: data-accent is ${report.dataAccent ?? '(none)'}`);
    if (report.saved !== accent) failures.push(`accent → ${accent}: the pref saved is ${String(report.saved)}`);
    if (report.checked !== accent) failures.push(`accent → ${accent}: the Appearance picker shows ${report.checked}`);
    if ((accent === 'graphite') !== (report.overrides === 0)) failures.push(`accent → ${accent}: <html> holds ${report.overrides} colour overrides`);
  };
  /** Selects a profile (or none) the way setup does, so the shell's gate and setup's state follow. */
  const useProfile = (dir: string | null): Promise<unknown> => run(`(async () => {
    await window.serra.app.setPrefs({ profileDir: ${JSON.stringify(dir)} });
    window.dispatchEvent(new Event('serra:setup-changed'));
    await new Promise((r) => setTimeout(r, 300));
  })()`);
  /** Setup's screens (SERRA-51): with the layout profile (made, nothing else), then with none, plus a gated screen. */
  const withProfile = ['#/setup', '#/setup/you', '#/setup/slack', '#/setup/owner', '#/setup/service'];
  const withoutProfile = ['#/setup', '#/setup/you', '#/settings/bot'];
  try {
    await useProfile(directory);
    if (nativeTheme.themeSource !== 'system') failures.push(`nativeTheme.themeSource starts as ${nativeTheme.themeSource}, not the default system`);
    for (const theme of ['dark', 'light', 'system'] as const) expect(theme, await run(themeControlScript(theme)));
    for (const [theme, label] of [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']] as const) expect(theme, await run(themePaletteScript(theme, label)));

    const routes = await run<string[]>(routesScript);
    // Nothing about servers before the first one is paired (UX rule D4, SB-33): the smoke run pairs with none.
    if (routes.includes('settings-servers')) failures.push('Settings › Servers shows before any server is paired');
    // Visible words on each knowledge screen, all of it and the first screenful, so copy cuts can be measured.
    const words: Record<string, { total: number; firstScreen: number }> = {};
    const countWords = async (name: string): Promise<void> => { words[name] = await run<{ total: number; firstScreen: number }>(wordsScript); };
    for (const theme of ['light', 'dark'] as const) {
      await run(themeControlScript(theme));
      const reports: ContrastReport[] = [];
      for (const route of routes) {
        const report = await run<ContrastReport>(contrastScript(route));
        reports.push(report);
        if (theme === 'light' && KNOWLEDGE_ROUTES.includes(route)) await countWords(route);
        if (shots) {
          writeFileSync(join(shots, `${theme}-${route}.png`), await capture());
          // Pages with a page open, and its Retire dialog.
          if (route === 'pages') {
            await run(`(async () => { location.hash = '#/knowledge/pages?page=owner%2Fworking-style.md'; await new Promise((r) => setTimeout(r, 400)); (document.querySelector('[data-serra-main] nav[aria-label="Pages"]')?.nextElementSibling ?? document.querySelector('[data-serra-main] textarea'))?.scrollIntoView({ block: 'start' }); await new Promise((r) => setTimeout(r, 150)); })()`);
            if (theme === 'light') await countWords('pages-detail');
            writeFileSync(join(shots, `${theme}-pages-detail.png`), await capture());
            await run(`(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Retire…')?.click(); await new Promise((r) => setTimeout(r, 300)); })()`);
            writeFileSync(join(shots, `${theme}-pages-retire.png`), await capture());
            await run(`(async () => { [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Cancel')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
          }
          // Overview is long: what the notes do, and its lower half, scrolled into view.
          if (route === 'knowledge-overview') {
            // Details open: what each page does, then the rest.
            await run(`(async () => { for (const d of document.querySelectorAll('[data-serra-main] details')) d.open = true; await new Promise((r) => setTimeout(r, 150)); document.querySelector('#value-title')?.scrollIntoView({ block: 'start' }); await new Promise((r) => setTimeout(r, 150)); })()`);
            writeFileSync(join(shots, `${theme}-${route}-value.png`), await capture());
            await run(`(async () => { for (const el of document.querySelectorAll('*')) if (el.scrollHeight > el.clientHeight + 40 && getComputedStyle(el).overflowY.match(/auto|scroll/)) el.scrollTop = el.scrollHeight; await new Promise((r) => setTimeout(r, 150)); })()`);
            writeFileSync(join(shots, `${theme}-${route}-end.png`), await capture());
          }
        }
        if (report.checked === 0) failures.push(noText(theme, route, report));
        for (const item of report.low) failures.push(`${theme}: "${item.text}" on ${route} reads at ${item.ratio}:1 (${item.color} on ${item.background})`);
      }
      const setupPass = async (hashes: string[], tag: string): Promise<void> => {
        for (const hash of hashes) {
          const report = await run<ContrastReport>(contrastScript(hash));
          const name = `${tag}${hash.slice(2).replaceAll('/', '-')}`;
          reports.push({ ...report, route: name });
          if (shots) writeFileSync(join(shots, `${theme}-${name}.png`), await capture());
          if (report.checked === 0) failures.push(noText(theme, name, report));
          for (const item of report.low) failures.push(`${theme}: "${item.text}" on ${name} reads at ${item.ratio}:1 (${item.color} on ${item.background})`);
        }
      };
      await setupPass(withProfile, '');
      // Add… and its Server step (SB-32), over Jobs: the dialog's own text against the overlay.
      for (const [start, step] of [['add', 'add'], ['server', 'address'], ['ssh', 'ssh']] as const) {
        await run(`(async () => {
          const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
          location.hash = '#/jobs/needs-you';
          await wait(() => document.querySelector('[data-serra-main] h1'));
          // The shell may still be mounting after a profile switch: ask again until the sheet is there.
          for (let i = 0; i < 20 && !document.querySelector('dialog[open] [data-pair-step]'); i++) {
            window.dispatchEvent(new CustomEvent('serra:open-add', { detail: ${JSON.stringify(start === 'ssh' ? 'server' : start)} }));
            await wait(() => document.querySelector('dialog[open] [data-pair-step]'));
          }
          ${start === 'ssh' ? `[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.includes('SSH'))?.click(); await wait(() => document.querySelector('dialog[open] [data-pair-step="ssh"]'));` : ''}
        })()`);
        const report = await run<ContrastReport>(contrastScript('#/jobs/needs-you', 'dialog[open]'));
        const name = `add-${step}`;
        reports.push({ ...report, route: name });
        if (shots) writeFileSync(join(shots, `${theme}-${name}.png`), await capture());
        if (report.checked === 0) failures.push(noText(theme, name, report));
        for (const item of report.low) failures.push(`${theme}: "${item.text}" on ${name} reads at ${item.ratio}:1 (${item.color} on ${item.background})`);
        await run(`(async () => { document.querySelector('dialog[open] button[aria-label="Close"]')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      }
      // eve on Vercel (SB-17): New profile with eve picked, the notice and Details open; Connect eve agent; the
      // connected agent's row, Checked and with its login expired; and the switcher's cloud mark when it shows.
      // `hash` is where the script leaves the window, so the contrast read stays there.
      const evePass = async (name: string, hash: string, script: string, scope?: string): Promise<void> => {
        const ready = await run<boolean>(script);
        if (!ready) { failures.push(`${theme}: ${name} didn't open`); return; }
        const report = await run<ContrastReport>(contrastScript(hash, scope));
        reports.push({ ...report, route: name });
        if (shots) writeFileSync(join(shots, `${theme}-${name}.png`), await capture());
        if (report.checked === 0) failures.push(noText(theme, name, report));
        for (const item of report.low) failures.push(`${theme}: "${item.text}" on ${name} reads at ${item.ratio}:1 (${item.color} on ${item.background})`);
      };
      const type = `const type = (input, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); };
        const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
        const click = (root, text) => [...root.querySelectorAll('button, label')].find((b) => b.textContent.trim() === text)?.click();`;
      await evePass('new-profile-eve', '#/setup/new', `(async () => { ${type}
        location.hash = '#/setup/new';
        if (!await wait(() => document.querySelector('input[name="agent"]'))) return false;
        type(document.getElementById('new-profile-name'), 'Researcher');
        [...document.querySelectorAll('label')].find((l) => l.textContent.trim().startsWith('eve'))?.click();
        if (!await wait(() => [...document.querySelectorAll('input')].find((i) => i.placeholder === 'https://researcher.vercel.app'))) return false;
        type([...document.querySelectorAll('input')].find((i) => i.placeholder === 'https://researcher.vercel.app'), 'researcher.vercel.app');
        await wait(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'More'));
        click(document, 'More');
        await wait(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Details'));
        click(document, 'Details');
        await new Promise((r) => setTimeout(r, 200));
        [...document.querySelectorAll('button[type="submit"]')].at(-1)?.scrollIntoView({ block: 'end' });
        await new Promise((r) => setTimeout(r, 150));
        return [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Continue with researcher.vercel.app'));
      })()`);
      await evePass('connect-eve', '#/settings/worker', `(async () => { ${type}
        location.hash = '#/settings/worker';
        if (!await wait(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Connect eve agent'))) return false;
        click(document, 'Connect eve agent');
        if (!await wait(() => document.querySelector('dialog[open] input'))) return false;
        type(document.querySelector('dialog[open] input'), 'https://researcher.vercel.app');
        await wait(() => [...document.querySelectorAll('dialog[open] button')].some((b) => b.textContent.trim() === 'Connect researcher.vercel.app'));
        await new Promise((r) => setTimeout(r, 200));
        return true;
      })()`, 'dialog[open]');
      await run(`(async () => { document.querySelector('dialog[open] button[aria-label="Close"]')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      const eveConfig = (result: string): string => `${JSON.stringify({ backend: 'acp', agent: 'eve-cloud', models: {}, agents: [], eve: {
        url: 'https://researcher.vercel.app', team: 'acme', bypass: null, secretSavedAt: null,
        notice: { host: 'researcher.vercel.app', version: 1, acceptedAt: '2026-11-28T12:00:00.000Z' },
        check: { at: '2026-11-28T12:00:00.000Z', result, version: result === 'ok' ? '1.5.0' : null },
      } }, null, 2)}\n`;
      for (const [result, name] of [['ok', 'worker-eve'], ['login', 'worker-eve-login']] as const) {
        writeFileSync(join(directory, 'agent-backend.json'), eveConfig(result));
        await evePass(name, '#/settings/worker', `(async () => { ${type}
          location.hash = '#/jobs/needs-you';
          await new Promise((r) => setTimeout(r, 200));
          location.hash = '#/settings/worker';
          if (!await wait(() => document.querySelector('[data-eve-status]'))) return false;
          document.querySelector('[data-eve-status]').scrollIntoView({ block: 'center' });
          await new Promise((r) => setTimeout(r, 200));
          return true;
        })()`);
      }
      // The switcher shows from the second profile: on a Mac with another profile its menu carries the cloud mark.
      const switcher = await run<boolean>(`(async () => {
        location.hash = '#/jobs/needs-you';
        // The switcher rereads the profiles when the window gains focus.
        window.dispatchEvent(new Event('focus'));
        await new Promise((r) => setTimeout(r, 400));
        const button = document.querySelector('[data-serra-sidebar] button[aria-haspopup="menu"]');
        if (!button) return false;
        button.click();
        for (let i = 0; i < 40 && !document.querySelector('[role="menu"] [data-cloud]'); i++) await new Promise((r) => setTimeout(r, 50));
        // Past the menu's fade-in, so the capture shows it settled.
        await new Promise((r) => setTimeout(r, 500));
        return Boolean(document.querySelector('[role="menu"] [data-cloud]'));
      })()`);
      if (switcher && shots) writeFileSync(join(shots, `${theme}-switcher-cloud.png`), await capture());
      await run(`(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.querySelector('[role="menu"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 200)); })()`);
      rmSync(join(directory, 'agent-backend.json'), { force: true });
      await useProfile(null);
      await setupPass(withoutProfile, 'none-');
      await useProfile(directory);
      await run(`location.hash = '#/jobs/needs-you'`);
      if (theme === 'light') {
        console.log('[serra] smoke words:', JSON.stringify(words));
        if (shots) writeFileSync(join(shots, 'words.json'), `${JSON.stringify(words, null, 2)}\n`);
      }
      console.log(`[serra] smoke contrast in ${theme}:`, JSON.stringify(reports.map(({ route, checked, low }) => ({ route, checked, low: low.length }))));
    }
    // Each tinted accent, in light and dark: the Appearance picker sets it (the page, the saved pref, the card), and
    // every screen's text reads at AA. Each screen opens once and is read in all eight looks, each the exact <html>
    // state the picker produced, with transitions held so colours are read at rest. Graphite goes back last and must
    // leave no override behind.
    const looks: Look[] = [];
    for (const accent of accents.filter((a) => a !== 'graphite')) {
      expectAccent(accent, await run(accentControlScript(accent)));
      const style = await run<string>('document.documentElement.style.cssText');
      for (const theme of ['light', 'dark'] as const) looks.push({ accent, theme, style });
    }
    const counts = new Map(looks.map((look) => [`${look.accent} ${look.theme}`, [] as { route: string; checked: number; low: number }[]]));
    for (const route of routes) {
      await run(openScreenScript(route));
      for (const look of looks) {
        const name = `${look.accent} ${look.theme}`;
        const report = await run<ContrastReport>(lookScript(look, route));
        counts.get(name)?.push({ route, checked: report.checked, low: report.low.length });
        if (shots) writeFileSync(join(shots, `${look.accent}-${look.theme}-${route}.png`), await capture());
        if (report.checked === 0) failures.push(noText(name, route, report));
        for (const item of report.low) failures.push(`${name}: "${item.text}" on ${route} reads at ${item.ratio}:1 (${item.color} on ${item.background})`);
      }
    }
    await run(lookScript(null, ''));
    for (const [name, list] of counts) console.log(`[serra] smoke contrast in ${name}:`, JSON.stringify(list));
    expectAccent('graphite', await run(accentControlScript('graphite')));
  } finally {
    if (shots && devtools.isAttached()) {
      await devtools.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
      devtools.detach();
    }
    await run(accentControlScript('graphite')).catch(() => null);
    await run(themeControlScript('system')).catch(() => null);
    await useProfile(null).catch(() => null);
    rmSync(join(directory, '..'), { recursive: true, force: true });
  }
  return failures;
};

/** A throwaway profile holding the graph fixture: about sixty realistic pages, or `size`. */
const graphProfile = (size?: number): string => {
  const directory = join(mkdtempSync(join(tmpdir(), 'serra-smoke-graph-')), 'profile');
  createProfile(directory, {
    version: 1, bot: { id: 'smoke', name: 'Smoke' }, owner: { name: 'Smoke Owner', slackUserId: 'U0123456789', githubLogin: 'smoke' },
    project: { path: codeRoot, remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [], repositories: [],
  });
  writeGraphFixture(directory, size ? { size } : {});
  return directory;
};

interface GraphReport { replayed: boolean; pages: string | null; rested: boolean; frameMs: string | null; arrowCard: string | null; disagrees: string | null; keeps: string[] }

/** Opens Knowledge › Graph as on a first visit, waits for the replay to end, then drives it with the keyboard. */
const graphScript = `(async () => {
  const wait = async (ok, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  const canvas = () => document.querySelector('[data-serra-main] canvas');
  const card = () => document.querySelector('[data-serra-main] aside');
  const button = (text) => [...document.querySelectorAll('[data-serra-main] button')].find((b) => b.textContent.trim() === text);
  localStorage.removeItem('serra.graph.seen');
  location.hash = '#/knowledge/graph';
  await wait(() => canvas());
  const replayed = await wait(() => button('Skip'), 4000);
  const rested = await wait(() => button('Replay') && canvas()?.dataset.settled === 'true');
  const frameMs = canvas()?.dataset.frameMs ?? null;
  const pages = document.querySelector('[data-serra-main] .tabular-nums')?.textContent ?? null;
  canvas().focus();
  canvas().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await wait(() => card());
  const arrowCard = card()?.querySelector('h2')?.textContent ?? null;
  const find = document.querySelector('[data-serra-main] input[placeholder="Find a page"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(find, 'Release days');
  find.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(() => card()?.querySelector('h2')?.textContent === 'Release days');
  await new Promise((r) => setTimeout(r, 700));
  const disagrees = [...(card()?.querySelectorAll('p') ?? [])].find((p) => p.textContent.startsWith('Disagrees'))?.textContent ?? null;
  // Each Keep button with the rule it keeps, in the order the card shows them (older first).
  const keeps = [...(card()?.querySelectorAll('button') ?? [])].filter((b) => b.textContent.trim().startsWith('Keep')).map((b) => b.parentElement.textContent.trim());
  return { replayed, pages, rested, frameMs, arrowCard, disagrees, keeps };
})()`;

/**
 * SERRA-93: Knowledge › Graph on a realistic profile, through the real backend. The first visit replays and comes to
 * rest; the arrow keys select a page; the card names the disagreement and Keep on the Thursday rule settles it on disk; Enter
 * opens the page; the next visit doesn't replay. `SERRA_SMOKE_SHOTS` also saves the graph in both themes (and the
 * frames of a replay with `SERRA_SMOKE_FRAMES=1`), plus an 800-page run's frame cost.
 */
const runGraphChecks = async (main: BrowserWindow): Promise<string[]> => {
  const failures: string[] = [];
  const shots = process.env.SERRA_SMOKE_SHOTS;
  // Screenshots come from a second app window, offscreen at a common laptop size, so a tiling window manager can't
  // resize it; it has the same preload and bridge. Without screenshots the checks run in the main window.
  let window = main;
  if (shots) {
    const options = windowOptions(join(fileURLToPath(new URL('..', import.meta.url)), 'out/preload.cjs'), { width: 1440, height: 900, maximized: false });
    window = new BrowserWindow({ ...options, webPreferences: { ...options.webPreferences, offscreen: true } });
    window.webContents.setFrameRate(60);
    await window.loadURL(main.webContents.getURL().replace(/#.*$/, ''));
  }
  const run = async <T>(script: string): Promise<T> => await window.webContents.executeJavaScript(script) as T;
  const useProfile = (dir: string | null): Promise<unknown> => run(`(async () => {
    await window.serra.app.setPrefs({ profileDir: ${JSON.stringify(dir)} });
    window.dispatchEvent(new Event('serra:setup-changed'));
    await new Promise((r) => setTimeout(r, 300));
  })()`);
  const shot = async (name: string): Promise<void> => {
    if (shots) writeFileSync(join(shots, `graph-${name}.png`), (await window.webContents.capturePage()).toPNG());
  };
  const directory = graphProfile();
  // The replay follows the system's reduced-motion setting, which differs between Macs (CI's runner asks for reduced
  // motion). Both ways are checked, each set here rather than taken from the machine.
  const { debugger: devtools } = window.webContents;
  if (!devtools.isAttached()) devtools.attach('1.3');
  const motion = async (reduce: boolean): Promise<void> => {
    await devtools.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }] });
  };
  try {
    await useProfile(directory);
    await motion(false);
    for (const theme of shots ? ['dark', 'light'] as const : ['light'] as const) {
      await run(themeControlScript(theme));
      let frames: Promise<void> | null = null;
      if (shots && process.env.SERRA_SMOKE_FRAMES) {
        // A replay, frame by frame, for a GIF: every 50 ms for 12 s.
        const folder = join(shots, `graph-frames-${theme}`);
        mkdirSync(folder, { recursive: true });
        frames = (async () => {
          await new Promise((r) => setTimeout(r, 150));
          for (let f = 0; f < 240; f++) {
            const started = Date.now();
            writeFileSync(join(folder, `f${String(f).padStart(4, '0')}.png`), (await window.webContents.capturePage()).toPNG());
            await new Promise((r) => setTimeout(r, Math.max(0, 50 - (Date.now() - started))));
          }
        })();
      }
      const report = await run<GraphReport>(graphScript);
      await frames;
      console.log(`[serra] smoke graph (${theme}):`, JSON.stringify(report));
      if (!report.replayed) failures.push(`${theme}: the graph did not replay on its first visit`);
      if (!report.rested) failures.push(`${theme}: the graph did not come to rest with Replay after its replay`);
      if (report.pages !== '58') failures.push(`${theme}: the graph counts ${String(report.pages)} pages, not the fixture's 58`);
      if (!report.arrowCard) failures.push(`${theme}: an arrow key on the graph selected no page`);
      if (report.disagrees !== 'Disagrees with Thursday releases') failures.push(`${theme}: Release days' card says ${String(report.disagrees)}, not that it disagrees with Thursday releases`);
      if (!/Tuesday/.test(report.keeps[0] ?? '') || !/Thursday/.test(report.keeps[1] ?? '')) failures.push(`${theme}: the card offers ${report.keeps.join(' | ') || 'no Keep buttons'}, not a Keep for the Tuesday rule and then the Thursday one`);
      await shot(`${theme}-focus`);
      await run(`(async () => { document.querySelector('[data-serra-main] canvas').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 900)); })()`);
      await shot(`${theme}-rest`);
      if (shots) {
        // The map fills the window at a small laptop's size and a large display's, refitting as the window changes.
        for (const [size, width, height] of [['small', 1280, 800], ['large', 2048, 1240]] as const) {
          window.setContentSize(width, height);
          await run(`new Promise((r) => setTimeout(r, 900))`);
          await shot(`${theme}-rest-${size}`);
        }
        window.setContentSize(1440, 900);
      }
    }
    // Reduced motion: even a first visit shows the finished map at once, with no replay and no Replay button.
    await motion(true);
    const still = await run<{ count: string | null; skip: boolean; replay: boolean; settled: boolean }>(`(async () => {
      const wait = async (ok, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
      const canvas = () => document.querySelector('[data-serra-main] canvas');
      const button = (text) => [...document.querySelectorAll('[data-serra-main] button')].some((b) => b.textContent.trim() === text);
      location.hash = '#/knowledge/pages';
      await wait(() => !canvas());
      localStorage.removeItem('serra.graph.seen');
      location.hash = '#/knowledge/graph';
      await wait(() => canvas());
      const settled = await wait(() => canvas()?.dataset.settled === 'true');
      return { count: document.querySelector('[data-serra-main] .tabular-nums')?.textContent ?? null, skip: button('Skip'), replay: button('Replay'), settled };
    })()`);
    console.log('[serra] smoke graph (reduced motion):', JSON.stringify(still));
    if (still.skip || still.count !== '58') failures.push(`with reduced motion the graph replayed (${String(still.count)} pages shown) instead of showing the finished map`);
    if (still.replay) failures.push('with reduced motion the graph offers Replay');
    if (!still.settled) failures.push('with reduced motion the graph did not come to rest');
    await motion(false);
    // Settle it from the card: Thursday stays, Tuesday moves under Replaced on its page, and the map redraws without it.
    const kept = await run<{ toast: boolean; after: string | null }>(`(async () => {
      const wait = async (ok, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
      const card = () => document.querySelector('[data-serra-main] aside');
      const find = document.querySelector('[data-serra-main] input[placeholder="Find a page"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(find, 'Release days');
      find.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(() => card()?.querySelector('h2')?.textContent === 'Release days');
      [...card().querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('Keep') && b.parentElement.textContent.includes('Thursday'))?.click();
      const toast = await wait(() => document.querySelector('[data-toast]')?.textContent?.includes('Kept'));
      await wait(() => !card() || !card().textContent.includes('Disagrees'));
      await new Promise((r) => setTimeout(r, 600));
      const find2 = document.querySelector('[data-serra-main] input[placeholder="Find a page"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(find2, 'Release days');
      find2.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(() => card()?.querySelector('h2')?.textContent === 'Release days');
      return { toast, after: card()?.textContent ?? null };
    })()`);
    const page = readFileSync(join(directory, 'knowledge', 'owner', 'releases.md'), 'utf8');
    if (!kept.toast) failures.push('Keep on the Thursday rule on the graph showed no "Kept." toast');
    if (!/## Replaced\n\n- Until \d{4}-\d{2}-\d{2}: Risky releases ship on Tuesday\./.test(page)) failures.push('Keep on the Thursday rule did not move Tuesday under Replaced on owner/releases.md');
    if (kept.after?.includes('Disagrees')) failures.push('after Keep on the Thursday rule the card still says Release days disagrees');
    // Enter opens the selected page; coming back shows the map at rest, with no replay.
    const opened = await run<{ hash: string; replayedAgain: boolean }>(`(async () => {
      const wait = async (ok, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
      document.querySelector('[data-serra-main] canvas').focus();
      document.querySelector('[data-serra-main] canvas').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await wait(() => location.hash.startsWith('#/knowledge/pages'));
      const hash = location.hash;
      location.hash = '#/knowledge/graph';
      await wait(() => document.querySelector('[data-serra-main] canvas'));
      await new Promise((r) => setTimeout(r, 800));
      const replayedAgain = [...document.querySelectorAll('[data-serra-main] button')].some((b) => b.textContent.trim() === 'Skip');
      return { hash, replayedAgain };
    })()`);
    if (opened.hash !== '#/knowledge/pages?page=owner%2Freleases.md') failures.push(`Enter on the graph opened ${opened.hash}, not the Release days page`);
    if (opened.replayedAgain) failures.push('the graph replayed again on a second visit with no new pages');
    if (shots) {
      // 800 pages: what a frame costs while it replays and at rest.
      const big = graphProfile(800);
      try {
        await useProfile(big);
        await run(themeControlScript('dark'));
        const perf = await run<{ replaying: string | null; rest: string | null }>(`(async () => {
          const wait = async (ok, ms = 40000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
          const canvas = () => document.querySelector('[data-serra-main] canvas');
          localStorage.removeItem('serra.graph.seen');
          location.hash = '#/knowledge/graph';
          await wait(() => canvas());
          await new Promise((r) => setTimeout(r, 6000));
          const replaying = canvas()?.dataset.frameMs ?? null;
          await wait(() => canvas()?.dataset.settled === 'true' && [...document.querySelectorAll('[data-serra-main] button')].some((b) => b.textContent.trim() === 'Replay'));
          return { replaying, rest: canvas()?.dataset.frameMs ?? null };
        })()`);
        console.log('[serra] smoke graph 800 pages, ms per frame:', JSON.stringify(perf));
        await shot('dark-800');
      } finally { rmSync(join(big, '..'), { recursive: true, force: true }); }
    }
  } finally {
    await useProfile(null);
    rmSync(join(directory, '..'), { recursive: true, force: true });
    if (devtools.isAttached()) {
      await devtools.sendCommand('Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
      devtools.detach();
    }
    if (window !== main) window.destroy();
  }
  return failures;
};

/**
 * Verifies custom ACP harnesses in the real window: adding one via the Add ACP agent dialog, live reload when
 * `agent-backend.json` is edited on disk without a restart, and removing it from the UI.
 */
// ---------------------------------------------------------------------------------------------------------------
// Jobs › Chat (stream E): the fixture's ACP runs open as a chat, in both themes, with readable text
// ---------------------------------------------------------------------------------------------------------------

interface ChatReport { opened: boolean; tools: number; allowed: boolean; images: number; composer: boolean; card: boolean; working: boolean }

/** Opens the chat of the row titled `title` on `hash`, and reads what the sheet shows. */
const chatScript = (hash: string, title: string): string => `(async () => {
  const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
  for (const open of document.querySelectorAll('dialog[data-sheet][open]')) open.close();
  location.hash = '${hash}';
  const row = () => [...document.querySelectorAll('[data-serra-main] li')].find((li) => li.textContent.includes(${JSON.stringify(title)}));
  await wait(() => row()?.querySelector('button[aria-label^="Chat"]'));
  row()?.querySelector('button[aria-label^="Chat"]')?.click();
  const sheet = () => document.querySelector('dialog[data-sheet][open]');
  await wait(() => sheet()?.querySelector('[role=log] p, [role=log] [data-question-card]') && sheet()?.dataset.chatStatus);
  await new Promise((r) => setTimeout(r, 600));
  const box = sheet();
  return {
    opened: Boolean(box),
    tools: box?.querySelectorAll('[role=log] button[aria-expanded]').length ?? 0,
    allowed: Boolean(box && [...box.querySelectorAll('[role=log] span')].some((span) => span.textContent === 'Allowed')),
    images: box?.querySelectorAll('img[src^="data:image/png"]').length ?? 0,
    // With the bot stopped (as here), the box says so instead.
    composer: Boolean(box?.querySelector('#run-chat-input') || [...(box?.querySelectorAll('footer p') ?? [])].some((p) => p.textContent === 'Start Serra to reply')),
    card: Boolean(box?.querySelector('[data-question-card] button')),
    working: box?.dataset.chatStatus === 'running',
  };
})()`;

const runChatChecks = async (window: BrowserWindow): Promise<string[]> => {
  const failures: string[] = [];
  const run = async <T>(script: string): Promise<T> => await window.webContents.executeJavaScript(script) as T;
  const useProfile = (dir: string | null): Promise<unknown> => run(`(async () => {
    await window.serra.app.setPrefs({ profileDir: ${JSON.stringify(dir)} });
    window.dispatchEvent(new Event('serra:setup-changed'));
    await new Promise((r) => setTimeout(r, 300));
  })()`);
  const directory = layoutProfile();
  const { imageOut } = writeChatFixture(directory);
  const shots = process.env.SERRA_SMOKE_SHOTS;
  try {
    await useProfile(directory);
    for (const theme of ['light', 'dark'] as const) {
      await run(themeControlScript(theme));
      const finished = await run<ChatReport>(chatScript('#/jobs/done', 'Fix the flaky checkout test'));
      if (!finished.opened) { failures.push(`${theme}: the Chat button did not open the run's chat`); continue; }
      if (finished.tools < 1) failures.push(`${theme}: the chat shows no folded tool calls`);
      if (!finished.allowed) failures.push(`${theme}: the chat does not show the permission as Allowed`);
      if (finished.images < 2) failures.push(`${theme}: the chat shows ${finished.images} of the run's 2 images`);
      if (!finished.composer) failures.push(`${theme}: the chat has no box to follow up`);
      const contrast = await run<ContrastReport>(contrastScript('#/jobs/done', 'dialog[data-sheet][open]'));
      if (contrast.checked === 0) failures.push(`${theme}: no text found in the chat`);
      for (const item of contrast.low) failures.push(`${theme}: "${item.text}" in the chat reads at ${item.ratio}:1 (${item.color} on ${item.background})`);
      if (shots) writeFileSync(join(shots, `${theme}-chat.png`), (await window.webContents.capturePage()).toPNG());
      // A run waiting on an approval is a Needs-you row that names no one chat: it may be answered in any of them.
      const asked = await run<string>(`(async () => { for (const open of document.querySelectorAll('dialog[data-sheet][open]')) open.close(); location.hash = '#/jobs/needs-you'; await new Promise((r) => setTimeout(r, 600)); return document.querySelector('[data-serra-main]')?.textContent ?? ''; })()`);
      if (!asked.includes('Asked in chat')) failures.push(`${theme}: a run waiting on an approval doesn't read "Asked in chat" in Needs you`);
      if (shots) writeFileSync(join(shots, `${theme}-jobs-asked.png`), (await window.webContents.capturePage()).toPNG());
      const waiting = await run<ChatReport>(chatScript('#/jobs/needs-you', 'Remove the stale feature flags'));
      if (!waiting.card) failures.push(`${theme}: a run waiting on a permission shows no Allow or Deny`);
      const streaming = await run<ChatReport>(chatScript('#/jobs/running', 'Draft the 4.2 release notes'));
      if (!streaming.working) failures.push(`${theme}: a streaming run does not show as working`);
      await run(`for (const open of document.querySelectorAll('dialog[data-sheet][open]')) open.close();`);
    }
  } finally {
    await run(themeControlScript('system')).catch(() => null);
    await useProfile(null).catch(() => null);
    rmSync(join(directory, '..'), { recursive: true, force: true });
    rmSync(imageOut, { force: true });
  }
  return failures;
};

const runCustomAcpAgentChecks = async (window: BrowserWindow): Promise<string[]> => {
  const failures: string[] = [];
  const directory = layoutProfile();
  const shots = process.env.SERRA_SMOKE_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const run = async <T>(script: string): Promise<T> => await window.webContents.executeJavaScript(script) as T;
  const setInput = `
    const setValue = (el, text) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const wait = async (check, ticks = 80) => { for (let i = 0; i < ticks && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
  `;
  try {
    await run(`(async () => {${setInput}
      await window.serra.app.setPrefs({ profileDir: ${JSON.stringify(directory)} });
      window.dispatchEvent(new Event('serra:setup-changed'));
      await wait(() => !document.querySelector('[data-setup-required]'));
      document.querySelector('[data-serra-sidebar] a[data-route="settings-worker"]')?.click();
      await wait(() => document.querySelector('#agent-backend'));
    })()`);

    // 1. Add via UI button & dialog.
    const openedDialog = await run<boolean>(`(async () => {${setInput}
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Add ACP agent');
      btn?.click();
      if (!(await wait(() => document.querySelector('dialog[open] input')))) return false;
      const inputs = [...document.querySelectorAll('dialog[open] input')];
      setValue(inputs[0], 'Example ACP');
      setValue(inputs[1], '/bin/echo acp');
      await new Promise((r) => setTimeout(r, 100));
      return true;
    })()`);
    if (!openedDialog) { failures.push('Add ACP agent dialog did not open'); return failures; }
    if (shots) writeFileSync(join(shots, 'worker-add-acp-dialog.png'), (await window.webContents.capturePage()).toPNG());

    const addedInUi = await run<{ optionFound: boolean; enabled: boolean }>(`(async () => {${setInput}
      [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Add agent')?.click();
      await wait(() => !document.querySelector('dialog[open]'));
      const found = await wait(() => document.querySelector('#agent-backend [role=radio][data-value="acp:example-acp"]'));
      const opt = document.querySelector('#agent-backend [role=radio][data-value="acp:example-acp"]');
      return { optionFound: Boolean(found), enabled: Boolean(opt && opt.getAttribute('aria-disabled') !== 'true') };
    })()`);
    if (!addedInUi.optionFound) failures.push('Example ACP did not appear in the Agent picker after adding via UI');
    if (!addedInUi.enabled) failures.push('Example ACP (/bin/echo acp) was unexpectedly disabled');

    // 2. Live config-file reload: edit agent-backend.json on disk while the window stays open.
    const configPath = join(directory, 'agent-backend.json');
    const saved = JSON.parse(readFileSync(configPath, 'utf8')) as { agents?: unknown[] };
    if (!Array.isArray(saved.agents) || saved.agents.length !== 1) failures.push('agent-backend.json did not persist the UI-added agent');
    const updated = JSON.stringify({
      ...saved,
      agents: [...(saved.agents ?? []), { id: 'pi', name: 'pi', command: 'pi', args: ['--acp'] }],
    }, null, 2);
    let liveReloaded = false;
    for (let attempt = 0; attempt < 20 && !liveReloaded; attempt += 1) {
      writeFileSync(configPath, `${updated}\n`);
      liveReloaded = await run<boolean>(`(async () => {${setInput}
        return Boolean(await wait(() => document.querySelector('#agent-backend [role=radio][data-value="acp:pi"]'), 8));
      })()`);
    }
    if (!liveReloaded) failures.push('editing agent-backend.json on disk did not live-reload into the open window');
    if (shots) writeFileSync(join(shots, 'worker-custom-acp-loaded.png'), (await window.webContents.capturePage()).toPNG());

    // 3. Remove via UI button.
    const removed = await run<boolean>(`(async () => {${setInput}
      document.querySelector('button[aria-label="Remove Example ACP"]')?.click();
      return Boolean(await wait(() => !document.querySelector('#agent-backend [role=radio][data-value="acp:example-acp"]')));
    })()`);
    if (!removed) failures.push('removing Example ACP from the UI did not update the Agent picker');
    console.log('[serra] smoke custom ACP agents:', JSON.stringify({ addedInUi, liveReloaded, removed }));
  } finally {
    await run(`(async () => {
      await window.serra.app.setPrefs({ profileDir: null });
      window.dispatchEvent(new Event('serra:setup-changed'));
    })()`).catch(() => null);
    rmSync(join(directory, '..'), { recursive: true, force: true });
  }
  return failures;
};

interface ChannelsReport { slack: string | null; telegram: string | null; discord: string | null; clickup: string | null; buttons: string[]; discordButtons: string[]; clickupButtons: string[]; code: string | null; dialog: string | null; error: string | null }

/** Settings › Channels as the owner sees it: each row's pill and buttons, and an open dialog's title and error. */
const channelsScript = (action = ''): string => `(async () => {
  const wait = async (check) => { for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
  const row = (name) => [...document.querySelectorAll('[data-serra-main] li')].find((li) => li.textContent.includes(name));
  ${action}
  await wait(() => row('Telegram')?.querySelector('button, [class*="rounded-md"]'));
  const pill = (name) => row(name)?.querySelector('span.rounded-md')?.textContent ?? null;
  // Each row reads "Checking…" until its chat's state has loaded; on a busy machine that takes longer than the settle below.
  await wait(() => !['Slack', 'Telegram', 'Discord', 'ClickUp'].some((name) => pill(name) === 'Checking…'));
  await new Promise((r) => setTimeout(r, 300));
  const dialog = document.querySelector('dialog[open]');
  return {
    slack: pill('Slack'), telegram: pill('Telegram'), discord: pill('Discord'), clickup: pill('ClickUp'),
    buttons: [...(row('Telegram')?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim()),
    discordButtons: [...(row('Discord')?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim()),
    clickupButtons: [...(row('ClickUp')?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim()),
    code: document.querySelector('[data-serra-main] button[aria-label^="Copy the code"]')?.textContent?.trim() ?? null,
    dialog: dialog?.querySelector('h2')?.textContent ?? null,
    error: dialog?.querySelector('[class*="text-down"]')?.textContent?.split(' · ')[0] ?? null,
  };
})()`;

/**
 * SB-5, SB-6: Settings › Channels in every state, against a fake status socket (Slack, Telegram, Discord and ClickUp, no
 * real chat): not connected, the Connect dialog refusing a bad token, waiting for the owner, connected, and Disconnect.
 * No call reaches Telegram, Discord or ClickUp. `SERRA_SMOKE_SHOTS` saves each state in light and dark.
 */
const runChannelsChecks = async (window: BrowserWindow): Promise<string[]> => {
  const failures: string[] = [];
  const directory = layoutProfile();
  const shots = process.env.SERRA_SMOKE_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const run = async <T>(script: string): Promise<T> => await window.webContents.executeJavaScript(script) as T;
  const telegram = { bot: { id: '1111111', username: 'friday_serra_bot' } };
  const discord = { bot: { id: '1111111111111111111', username: 'friday-serra', applicationId: '1111111111111111111' } };
  const clickup = { bot: { id: '1111111', username: 'Serra' }, workspaceId: '9000001' };
  const setChannel = <K extends 'telegram' | 'discord' | 'clickup'>(kind: K, value: NonNullable<ReturnType<typeof readProfileFile>['channels']>[K] | null): void => {
    const { channels, ...rest } = readProfileFile(directory);
    const others = { ...channels };
    delete others[kind];
    const merged = value ? { ...others, [kind]: value } : others;
    writeProfileFile(directory, Object.keys(merged).length ? { ...rest, channels: merged } : rest);
  };
  const setTelegram = (value: typeof telegram & { ownerId?: string } | null): void => setChannel('telegram', value);
  const setDiscord = (value: typeof discord & { ownerId?: string } | null): void => setChannel('discord', value);
  const setClickUp = (value: typeof clickup & { ownerId?: string; ownerDm?: string } | null): void => setChannel('clickup', value);
  let telegramUp = false;
  let discordUp = false;
  let clickupUp = false;
  const status = (): Extract<BotStatus, { state: 'up' }> => ({
    state: 'up', pid: process.pid, startedAt: new Date().toISOString(), slackConnected: true,
    chats: [{ kind: 'slack', connected: true }, ...(telegramUp ? [{ kind: 'telegram', connected: true }] : []), ...(discordUp ? [{ kind: 'discord', connected: true }] : []), ...(clickupUp ? [{ kind: 'clickup', connected: true }] : [])],
    counts: { needsYou: 0, running: 0 },
  });
  const server = await startStatusServer({ profileDir: directory, status });
  let serverOpen = true;
  const open = `location.hash = '#/settings/bot'; await new Promise((r) => setTimeout(r, 150)); location.hash = '#/settings/channels';`;
  const shot = async (name: string): Promise<void> => {
    if (!shots) return;
    // Toasts left by earlier checks would cover the screen.
    await run(`(async () => { for (const b of document.querySelectorAll('button[aria-label="Dismiss"]')) b.click(); await new Promise((r) => setTimeout(r, 250)); })()`);
    writeFileSync(join(shots, `${name}.png`), (await window.webContents.capturePage()).toPNG());
  };
  const expect = (where: string, report: ChannelsReport, want: Partial<ChannelsReport>): void => {
    for (const [key, value] of Object.entries(want)) {
      const got = report[key as keyof ChannelsReport];
      if (JSON.stringify(got) !== JSON.stringify(value)) failures.push(`channels ${where}: ${key} is ${JSON.stringify(got)}, not ${JSON.stringify(value)}`);
    }
  };
  try {
    await run(`(async () => {
      await window.serra.app.setPrefs({ profileDir: ${JSON.stringify(directory)} });
      window.dispatchEvent(new Event('serra:setup-changed'));
      await new Promise((r) => setTimeout(r, 500));
    })()`);
    for (const theme of ['light', 'dark'] as const) {
      await run(themeControlScript(theme));
      setTelegram(null);
      telegramUp = false;
      server.refresh();
      expect(`${theme} off`, await run(channelsScript(open)), { slack: 'Connected', telegram: 'Not connected', buttons: ['Connect'] });
      const contrast = await run<ContrastReport>(contrastScript('#/settings/channels'));
      for (const item of contrast.low) failures.push(`${theme}: "${item.text}" on Channels reads at ${item.ratio}:1`);
      await shot(`${theme}-channels-off`);
      // Connect: a pasted Slack token is refused before Telegram is asked.
      expect(`${theme} connect`, await run(channelsScript(`
        [...document.querySelectorAll('[data-serra-main] li button')].find((b) => b.textContent.trim() === 'Connect')?.click();
        await wait(() => document.querySelector('dialog[open] input'));
        const field = document.querySelector('dialog[open] input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'xoxb-not-a-telegram-token');
        field.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('dialog[open] button[type=submit]')?.click();
        await wait(() => document.querySelector('dialog[open] [class*="text-down"]'));
      `)), { dialog: 'Connect Telegram', error: 'That doesn’t look like a bot token. It looks like 123456:ABC…' });
      await shot(`${theme}-channels-connect`);
      await run(`(async () => { [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Cancel')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      // Connected, waiting for the owner to open the bot.
      setTelegram(telegram);
      expect(`${theme} pairing`, await run(channelsScript(open)), { telegram: 'Waiting for you', buttons: ['Open in Telegram'] });
      await shot(`${theme}-channels-pairing`);
      // Paired, and the running bot reaches Telegram.
      setTelegram({ ...telegram, ownerId: '2222222' });
      telegramUp = true;
      server.refresh();
      expect(`${theme} paired`, await run(channelsScript(open)), { slack: 'Connected', telegram: 'Connected', buttons: ['Disconnect'] });
      await shot(`${theme}-channels-connected`);
      expect(`${theme} disconnect`, await run(channelsScript(`
        [...document.querySelectorAll('[data-serra-main] li button')].find((b) => b.textContent.trim() === 'Disconnect')?.click();
        await wait(() => document.querySelector('dialog[open]'));
      `)), { dialog: 'Disconnect Telegram?' });
      await shot(`${theme}-channels-disconnect`);
      await run(`(async () => { [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Cancel')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      // SB-6, Discord: off, Connect refusing a Telegram token, waiting for the owner (invite and code), connected.
      setDiscord(null);
      discordUp = false;
      server.refresh();
      expect(`${theme} discord off`, await run(channelsScript(open)), { discord: 'Not connected', discordButtons: ['Connect'], code: null });
      expect(`${theme} discord connect`, await run(channelsScript(`
        [...(row('Discord')?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Connect')?.click();
        await wait(() => document.querySelector('dialog[open] input'));
        const field = document.querySelector('dialog[open] input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, '123456:not-a-discord-token');
        field.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('dialog[open] button[type=submit]')?.click();
        await wait(() => document.querySelector('dialog[open] [class*="text-down"]'));
      `)), { dialog: 'Connect Discord', error: 'That doesn’t look like a Discord bot token. Copy it from Bot › Reset Token' });
      await shot(`${theme}-channels-discord-connect`);
      await run(`(async () => { [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Cancel')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      setDiscord(discord);
      const pairing = await run<ChannelsReport>(channelsScript(open));
      expect(`${theme} discord pairing`, pairing, { discord: 'Waiting for you', discordButtons: ['Add to server'] });
      if (!/^[A-Z2-9]{4} [A-Z2-9]{4}$/.test(pairing.code ?? '')) failures.push(`channels ${theme} discord pairing: the code shows as ${JSON.stringify(pairing.code)}`);
      await shot(`${theme}-channels-discord-pairing`);
      setDiscord({ ...discord, ownerId: '3333333333333333333' });
      setTelegram({ ...telegram, ownerId: '2222222' });
      telegramUp = true;
      discordUp = true;
      server.refresh();
      expect(`${theme} all connected`, await run(channelsScript(open)), { slack: 'Connected', telegram: 'Connected', discord: 'Connected', buttons: ['Disconnect'], discordButtons: ['Disconnect'], code: null });
      await shot(`${theme}-channels-all-connected`);
      expect(`${theme} discord disconnect`, await run(channelsScript(`
        [...(row('Discord')?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Disconnect')?.click();
        await wait(() => document.querySelector('dialog[open]'));
      `)), { dialog: 'Disconnect Discord?' });
      await run(`(async () => { [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Cancel')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      setDiscord(null);
      discordUp = false;
      server.refresh();
      setClickUp(null);
      clickupUp = false;
      server.refresh();
      expect(`${theme} clickup off`, await run(channelsScript(open)), { clickup: 'Not connected', clickupButtons: ['Connect'], code: null });
      expect(`${theme} clickup connect`, await run(channelsScript(`
        [...(row('ClickUp')?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Connect')?.click();
        await wait(() => document.querySelector('dialog[open] input'));
        const field = document.querySelector('dialog[open] input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, '123456:not-a-clickup-token');
        field.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('dialog[open] button[type=submit]')?.click();
        await wait(() => document.querySelector('dialog[open] [class*="text-down"]'));
      `)), { dialog: 'Connect ClickUp', error: 'That doesn’t look like a ClickUp API token. It starts with pk_' });
      await shot(`${theme}-channels-clickup-connect`);
      await run(`(async () => { [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Cancel')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      setClickUp(clickup);
      const clickupPairing = await run<ChannelsReport>(channelsScript(open));
      expect(`${theme} clickup pairing`, clickupPairing, { clickup: 'Waiting for you', clickupButtons: [] });
      if (!/^[A-Z2-9]{4} [A-Z2-9]{4}$/.test(clickupPairing.code ?? '')) failures.push(`channels ${theme} clickup pairing: the code shows as ${JSON.stringify(clickupPairing.code)}`);
      await shot(`${theme}-channels-clickup-pairing`);
      setClickUp({ ...clickup, ownerId: '2222222', ownerDm: 'dm-owner' });
      clickupUp = true;
      server.refresh();
      expect(`${theme} clickup connected`, await run(channelsScript(open)), { clickup: 'Connected', clickupButtons: ['Disconnect'], code: null });
      await shot(`${theme}-channels-clickup-connected`);
      expect(`${theme} clickup disconnect`, await run(channelsScript(`
        [...(row('ClickUp')?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Disconnect')?.click();
        await wait(() => document.querySelector('dialog[open]'));
      `)), { dialog: 'Disconnect ClickUp?' });
      await run(`(async () => { [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Cancel')?.click(); await new Promise((r) => setTimeout(r, 200)); })()`);
      setClickUp(null);
      clickupUp = false;
      server.refresh();
    }
    // Disconnect for real, with the bot stopped (a running one would be restarted through launchd).
    setDiscord({ ...discord, ownerId: '3333333333333333333' });
    setClickUp({ ...clickup, ownerId: '2222222', ownerDm: 'dm-owner' });
    await server.close();
    serverOpen = false;
    const disconnectFor = (name: string): string => `
      await new Promise((r) => setTimeout(r, 300));
      [...(row('${name}')?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Disconnect')?.click();
      await wait(() => document.querySelector('dialog[open]'));
      [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.trim() === 'Disconnect')?.click();
      await wait(() => [...(row('${name}')?.querySelectorAll('button') ?? [])].some((b) => b.textContent.trim() === 'Connect'));
    `;
    expect('disconnected', await run(channelsScript(`location.hash = '#/settings/bot'; await new Promise((r) => setTimeout(r, 150)); location.hash = '#/settings/channels'; ${disconnectFor('Telegram')}`)), { slack: 'Bot stopped', telegram: 'Not connected', buttons: ['Connect'] });
    expect('discord disconnected', await run(channelsScript(disconnectFor('Discord'))), { discord: 'Not connected', discordButtons: ['Connect'] });
    expect('clickup disconnected', await run(channelsScript(disconnectFor('ClickUp'))), { clickup: 'Not connected', clickupButtons: ['Connect'] });
    if (readProfileFile(directory).channels?.telegram) failures.push('channels: Disconnect left Telegram in the profile');
    if (readProfileFile(directory).channels?.discord) failures.push('channels: Disconnect left Discord in the profile');
    if (readProfileFile(directory).channels?.clickup) failures.push('channels: Disconnect left ClickUp in the profile');
    await shot('dark-channels-disconnected');
  } finally {
    if (serverOpen) await server.close().catch(() => {});
    await run(themeControlScript('system')).catch(() => null);
    await run(`(async () => { await window.serra.app.setPrefs({ profileDir: null }); window.dispatchEvent(new Event('serra:setup-changed')); })()`).catch(() => null);
    rmSync(join(directory, '..'), { recursive: true, force: true });
  }
  return failures;
};

interface FirstRunScreen {
  hash: string;
  heading: string | null;
  /** Enabled primary buttons in view: each step has exactly one way on. */
  primary: string[];
  /** The welcome's chat choices: three equals, none picked. */
  choices: number;
  words: number;
  /** Wording a first run must not show: power features (profiles, servers, cloud agents) and their jargon. */
  extras: string[];
}

/** What a first-run screen shows, read in the page. Toasts left by earlier checks are dismissed first. */
const firstRunScreenScript = `(async () => {
  for (const b of document.querySelectorAll('button[aria-label="Dismiss"]')) b.click();
  await new Promise((r) => setTimeout(r, 250));
  const main = document.querySelector('[data-serra-main]');
  const visible = (el) => el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : el.offsetParent !== null;
  const primary = [...document.querySelectorAll('button')].filter((b) => /(^|\\s)bg-accent(\\s|$)/.test(b.className) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && visible(b)).map((b) => b.textContent.trim());
  const count = (text) => (text.match(/[\\p{L}\\p{N}][\\p{L}\\p{N}'’.-]*/gu) ?? []).length;
  let words = 0; let shown = '';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !node.textContent.trim() || el.closest('[hidden], [aria-hidden="true"], .sr-only, dialog:not([open])')) continue;
    if (el.closest('details:not([open])') && !el.closest('summary')) continue;
    if (!visible(el)) continue;
    words += count(node.textContent); shown += ' ' + node.textContent;
  }
  const extras = ['server', 'servers', 'host', 'pairing', 'paired', 'cloud', 'eve', 'vercel', 'profiles', '1password'].filter((w) => new RegExp('\\\\b' + w + '\\\\b', 'i').test(shown));
  return { hash: location.hash, heading: main?.querySelector('h1')?.textContent ?? null, primary, choices: document.querySelectorAll('[data-chat]').length, words, extras };
})()`;

/**
 * A brand-new owner's first run, end to end, with fakes (no Slack, Telegram, Keychain or launchd), once on Slack and
 * once on Telegram: the welcome's one question (where to talk to the agent), the profile form, connecting the chat
 * (fixture tokens marked checked; a fixture Telegram bot), the install, making it yours, the end, and where setup
 * lands. Each screen has one primary action and few words, and never says server, host, pairing, cloud or profiles.
 * `SERRA_SMOKE_SHOTS` saves each in light and dark as `first-run-<theme>-<n>-<step>.png`.
 */
const runFirstRunChecks = async (window: BrowserWindow): Promise<string[]> => {
  const failures: string[] = [];
  const shots = process.env.SERRA_SMOKE_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const root = mkdtempSync(join(tmpdir(), 'serra-smoke-first-run-'));
  const repo = join(root, 'project');
  mkdirSync(repo, { recursive: true });
  const run = async <T>(script: string): Promise<T> => await window.webContents.executeJavaScript(script) as T;
  const helpers = `const wait = async (check, tries = 100) => { for (let i = 0; i < tries && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
    const settle = () => new Promise((r) => setTimeout(r, 450));
    const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith(text));
    const type = (input, value) => { if (!input) return; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); };
    const field = (label) => { const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim() === label); return l ? document.getElementById(l.htmlFor) : null; };`;
  /** Each step's screen: read, checked, and saved for both themes. */
  const screens: Record<string, FirstRunScreen> = {};
  let n = 0;
  const capture = async (step: string, want: { primary: number | null; maxWords: number }): Promise<void> => {
    n += 1;
    await run(`(async () => { ${helpers} await settle(); })()`);
    const screen = await run<FirstRunScreen>(firstRunScreenScript);
    screens[step] = screen;
    if (want.primary !== null && screen.primary.length !== want.primary) failures.push(`first run ${step}: ${screen.primary.length} primary buttons (${screen.primary.join(', ')}), not ${want.primary}`);
    if (screen.words > want.maxWords) failures.push(`first run ${step}: ${screen.words} words on screen, more than ${want.maxWords}`);
    if (screen.extras.length) failures.push(`first run ${step}: says ${screen.extras.join(', ')}`);
    // Setup has no sidebar, so the theme is picked on Appearance (opened by its address) and the step opened again.
    const pick = async (theme: 'light' | 'dark' | 'system'): Promise<void> => {
      await run(`(async () => { ${helpers} location.hash = '#/settings/appearance'; await wait(() => document.querySelector('[data-serra-sidebar]')); })()`);
      await run(themeControlScript(theme));
    };
    for (const theme of ['light', 'dark'] as const) {
      await pick(theme);
      const report = await run<ContrastReport>(contrastScript(screen.hash));
      for (const item of report.low) failures.push(`first run ${theme} ${step}: "${item.text}" reads at ${item.ratio}:1`);
      if (shots) writeFileSync(join(shots, `first-run-${theme}-${String(n).padStart(2, '0')}-${step}.png`), (await window.webContents.capturePage()).toPNG());
    }
    await pick('system');
    await run(`(async () => { ${helpers} location.hash = ${JSON.stringify(screen.hash)}; await settle(); })()`);
  };
  const servers: Awaited<ReturnType<typeof startStatusServer>>[] = [];
  const now = new Date().toISOString();
  /** The installed bot answering on its chat: `active.json`, the answer in setup.json, and a fake status socket. */
  const answering = async (directory: string, chat: string, setup: Record<string, unknown>): Promise<void> => {
    writeFileSync(join(directory, 'active.json'), `${JSON.stringify({ version: 1 })}\n`);
    writeFileSync(join(directory, 'setup.json'), `${JSON.stringify({ version: 1, ...setup, serviceAnsweredAt: now }, null, 2)}\n`);
    servers.push(await startStatusServer({ profileDir: directory, status: () => ({ state: 'up', pid: process.pid, startedAt: now, slackConnected: true, chats: [{ kind: chat, connected: true }], counts: { needsYou: 0, running: 0 } }) }));
  };
  /** From a clean slate to the welcome, then the chat picked and the form filled; the profile's folder, or null. */
  const start = async (chat: 'slack' | 'telegram' | 'discord', bot: string, welcome: boolean, agent?: string): Promise<string | null> => {
    await run(`(async () => { ${helpers}
      await window.serra.app.setPrefs({ profileDir: null, setupDraft: null });
      window.dispatchEvent(new Event('serra:setup-changed'));
      location.hash = '#/jobs/needs-you'; await settle(); location.hash = '#/setup';
      // The first screen waits for the profile folders to be read; a busy machine can take a few seconds.
      await wait(() => document.querySelectorAll('[data-chat]').length === 3, 400);
    })()`);
    if (welcome) {
      await capture('welcome', { primary: 0, maxWords: 45 });
      if (screens.welcome?.choices !== 3) failures.push(`first run: the welcome offers ${screens.welcome?.choices} chats, not Slack, Telegram and Discord`);
    }
    await run(`(async () => { ${helpers}
      document.querySelector('[data-chat="${chat}"]')?.click();
      await wait(() => document.querySelector('[data-serra-setup] form'));
      await settle();
    })()`);
    await capture(`${chat}-you`, { primary: 1, maxWords: 55 });
    // The coding agent: T3 leads when it's found (preselected); an ACP agent is one pick away.
    const picked = await run<{ value: string; options: string[] }>(`(async () => { ${helpers}
      // The choice shows once setup's defaults arrive, which wait on \`gh api user\` (up to its 15 s timeout).
      const find = () => [...document.querySelectorAll('[role="combobox"]')].find((b) => b.closest('div')?.parentElement?.textContent?.includes('Coding agent'));
      await wait(find, 400);
      const box = find();
      if (!box) return { value: '', options: [] };
      box.click();
      await wait(() => document.querySelector('[role="listbox"] [role="option"]'));
      const options = [...document.querySelectorAll('[role="listbox"] [role="option"]')].map((o) => o.dataset.value);
      ${agent ? `document.querySelector('[role="listbox"] [role="option"][data-value="${agent}"]')?.click();` : `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`}
      await settle();
      return { value: box.textContent.trim(), options };
    })()`);
    // Orca joins T3 and the ACP agents on macOS when verified Orca is installed (Linux always skips Orca).
    const expectedAgents = ['t3', ...(await findOrca(tools) ? ['orca'] : []), 'codex'];
    if (JSON.stringify(picked.options) !== JSON.stringify(expectedAgents)) failures.push(`first run ${chat}: the agent choice offers ${JSON.stringify(picked.options)}, not ${JSON.stringify(expectedAgents)}`);
    if (picked.value !== (agent === 'codex' ? 'Codex' : 'T3 Code')) failures.push(`first run ${chat}: the agent shows ${picked.value}`);
    const askedForId = await run<boolean>(`Boolean([...document.querySelectorAll('label')].find((l) => l.textContent.trim() === 'Slack member ID'))`);
    if (askedForId !== (chat === 'slack')) failures.push(`first run ${chat}: the form ${askedForId ? 'asks' : 'doesn’t ask'} for a Slack member ID`);
    const path = `#/setup/${chat}`;
    return run<string | null>(`(async () => { ${helpers}
      type(field('Your name'), 'Alex Morgan');
      type(field('GitHub login'), 'octocat');
      type(field('Slack member ID'), 'U0123456789');
      type(field('Repository'), ${JSON.stringify(repo)});
      type(field('Base branch'), 'origin/main');
      type(field('GitHub repository'), 'acme/project');
      type(field('Bot name'), ${JSON.stringify(bot)});
      type(field('Profile folder'), ${JSON.stringify(join(root, bot.toLowerCase()))});
      await settle();
      document.querySelector('[data-serra-setup] form button[type="submit"]')?.click();
      await wait(() => location.hash === '${path}');
      return location.hash === '${path}' ? (await window.serra.app.getPrefs()).profileDir : null;
    })()`);
  };
  /** Open Serra from the end, and check where it lands. */
  const home = async (chat: string): Promise<void> => {
    await run(`(async () => { ${helpers} button('Open Serra')?.click(); await wait(() => document.querySelector('[data-serra-sidebar]')); })()`);
    await capture(`${chat}-home`, { primary: null, maxWords: 90 });
    if (!screens[`${chat}-home`]?.hash.startsWith('#/jobs')) failures.push(`first run ${chat}: Open Serra opened ${screens[`${chat}-home`]?.hash}, not Jobs`);
  };
  // Fake `t3` and `codex` commands are the coding agents this Mac has (SERRA_TOOLS_PATH is the tool search path).
  const tools = join(root, 'tools');
  mkdirSync(tools, { recursive: true });
  for (const name of ['t3', 'codex']) writeFileSync(join(tools, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const toolsPath = process.env.SERRA_TOOLS_PATH;
  process.env.SERRA_TOOLS_PATH = tools;
  const [width, height] = window.getSize();
  window.setSize(1100, 720);
  try {
    // Slack: the app and its two tokens, your member ID, the install.
    const slack = await start('slack', 'Friday', true);
    if (!slack) { failures.push('first run slack: the form did not go on to Slack'); return failures; }
    await run(`(async () => { ${helpers} await wait(() => document.querySelector('[data-token]')); })()`);
    await capture('slack-connect', { primary: 1, maxWords: 60 });
    // Fixture tokens, already checked (as if pasted and accepted), and the owner Slack confirmed.
    const owner = { slackUserId: 'U0123456789', slackName: 'alex', checkedAt: now };
    writeFileSync(join(slack, '.env'), 'SLACK_BOT_TOKEN=xoxb-1111-2222-fixturevalue\nSLACK_APP_TOKEN=xapp-1-A111-2222-fixturevalue\n', { mode: 0o600 });
    writeFileSync(join(slack, 'secrets.json'), `${JSON.stringify({ version: 1, sources: { SLACK_BOT_TOKEN: { kind: 'env' }, SLACK_APP_TOKEN: { kind: 'env' } }, checks: { SLACK_BOT_TOKEN: { verifiedAt: now, error: null }, SLACK_APP_TOKEN: { verifiedAt: now, error: null } } }, null, 2)}\n`);
    writeFileSync(join(slack, 'setup.json'), `${JSON.stringify({ version: 1, owner }, null, 2)}\n`);
    await run(`(async () => { ${helpers}
      location.hash = '#/setup/you'; await settle(); location.hash = '#/setup/slack';
      window.dispatchEvent(new Event('serra:setup-changed'));
      await wait(() => [...document.querySelectorAll('[data-token]')].every((row) => row.dataset.state === 'verified'));
    })()`);
    await capture('slack-connected', { primary: 1, maxWords: 60 });
    // The owner is already confirmed by the fixture, so Continue goes straight to the install.
    const onService = await run<boolean>(`(async () => { ${helpers} button('Continue')?.click(); await wait(() => location.hash === '#/setup/service'); return location.hash === '#/setup/service'; })()`);
    if (!onService) { failures.push('first run slack: Continue did not open the install'); return failures; }
    await capture('slack-install', { primary: 1, maxWords: 45 });
    await answering(slack, 'slack', { owner });
    const slackDone = await run<boolean>(`(async () => { ${helpers}
      window.dispatchEvent(new Event('serra:setup-changed'));
      await wait(() => button('Continue'));
      button('Continue')?.click();
      // The end's main button is Open Serra once the status says the bot is up and on its chat.
      await wait(() => location.hash === '#/setup/done' && /bg-accent/.test(button('Open Serra')?.className ?? ''));
      return location.hash === '#/setup/done';
    })()`);
    if (!slackDone) { failures.push('first run slack: the install step did not reach the end'); return failures; }
    await capture('slack-done', { primary: 1, maxWords: 30 });
    await home('slack');

    // Telegram and Discord: the bot's token, the install, then you make it yours in the chat (tap Start; send the code).
    const other = async (chat: 'telegram' | 'discord', name: string, bot: Record<string, string>, ownerId: string, open: string, agent?: string): Promise<boolean> => {
      const directory = await start(chat, name, false, agent);
      if (!directory) { failures.push(`first run ${chat}: the form did not go on to ${chat}`); return false; }
      // An ACP pick is saved as the profile's agent; T3 needs no file.
      const backend = existsSync(join(directory, 'agent-backend.json')) ? JSON.parse(readFileSync(join(directory, 'agent-backend.json'), 'utf8')) as { backend?: string; agent?: string } : null;
      if (agent ? backend?.backend !== 'acp' || backend.agent !== agent : backend !== null) failures.push(`first run ${chat}: the agent saved is ${JSON.stringify(backend)}`);
      await capture(`${chat}-connect`, { primary: 1, maxWords: 45 });
      // A fixture bot, as Connect leaves it once the chat accepted the token.
      const profile = JSON.parse(readFileSync(join(directory, 'profile.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(directory, 'profile.json'), `${JSON.stringify({ ...profile, channels: { [chat]: { bot } } }, null, 2)}\n`);
      const service = await run<boolean>(`(async () => { ${helpers}
        location.hash = '#/setup/you'; window.dispatchEvent(new Event('serra:setup-changed')); await settle(); location.hash = '#/setup/${chat}';
        await wait(() => button('Continue'));
        button('Continue')?.click();
        await wait(() => location.hash === '#/setup/service');
        return location.hash === '#/setup/service';
      })()`);
      if (!service) { failures.push(`first run ${chat}: connecting did not open the install`); return false; }
      await capture(`${chat}-install`, { primary: 1, maxWords: 45 });
      await answering(directory, chat, { chat });
      const yours = await run<boolean>(`(async () => { ${helpers}
        window.dispatchEvent(new Event('serra:setup-changed'));
        await wait(() => button('Continue'));
        button('Continue')?.click();
        await wait(() => location.hash === '#/setup/${chat}/yours' && button(${JSON.stringify(open)}));
        return Boolean(button(${JSON.stringify(open)}));
      })()`);
      if (!yours) { failures.push(`first run ${chat}: the install did not open Make it yours`); return false; }
      await capture(`${chat}-yours`, { primary: 1, maxWords: 40 });
      // Made yours in the chat: the step sees it and opens the end by itself.
      writeFileSync(join(directory, 'profile.json'), `${JSON.stringify({ ...profile, channels: { [chat]: { bot, ownerId } } }, null, 2)}\n`);
      const done = await run<boolean>(`(async () => { ${helpers}
        await wait(() => location.hash === '#/setup/done' && /bg-accent/.test(button('Open Serra')?.className ?? ''), 200);
        return location.hash === '#/setup/done';
      })()`);
      if (!done) { failures.push(`first run ${chat}: making it yours did not open the end by itself`); return false; }
      await capture(`${chat}-done`, { primary: 1, maxWords: 30 });
      await home(chat);
      return true;
    };
    if (!await other('telegram', 'Scout', { id: '1111111', username: 'scout_serra_bot' }, '2222222', 'Open in Telegram', 'codex')) return failures;
    if (!await other('discord', 'Atlas', { id: '1111111111111111111', username: 'atlas-serra', applicationId: '1111111111111111111' }, '3333333333333333333', 'Add to Discord')) return failures;
    console.log('[serra] smoke first run:', JSON.stringify(Object.fromEntries(Object.entries(screens).map(([step, s]) => [step, { words: s.words, primary: s.primary }]))));
  } finally {
    for (const server of servers) await server.close().catch(() => {});
    await run(themeControlScript('system')).catch(() => null);
    await run(`(async () => { await window.serra.app.setPrefs({ profileDir: null, setupDraft: null }); window.dispatchEvent(new Event('serra:setup-changed')); })()`).catch(() => null);
    window.setSize(width ?? 1100, height ?? 720);
    if (toolsPath === undefined) delete process.env.SERRA_TOOLS_PATH; else process.env.SERRA_TOOLS_PATH = toolsPath;
    rmSync(root, { recursive: true, force: true });
  }
  return failures;
};

/** What a run of the bundled command gave: its exit code (null: it didn't start or was killed) and what it printed. */
interface CliRun { code: number | null; stdout: string; stderr: string }

/**
 * The bundled `serra` (app/out/cli/serra.mjs), run the way Install command line tool's wrapper runs it: this app's
 * executable as Node. HOME is the smoke's throwaway folder, so it finds no profile on this Mac.
 */
const runCli = (appDir: string, home: string, args: string[]): Promise<CliRun> => new Promise((done) => {
  execFile(process.execPath, [cliBundle(appDir), ...args], { env: { ...process.env, HOME: home, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30_000 },
    (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      done({ code, stdout: String(stdout), stderr: String(stderr) });
    });
});

/** The command line tool ships in the app and runs on its executable: `--help` and `status --json` with no profile. */
const runCliChecks = async (appDir: string, home: string): Promise<string[]> => {
  if (!existsSync(cliBundle(appDir))) return [`the command line tool is missing: ${cliBundle(appDir)}`];
  const failures: string[] = [];
  const help = await runCli(appDir, home, ['--help']);
  if (help.code !== 0) failures.push(`serra --help exited ${help.code}: ${help.stderr.trim().split('\n').slice(-3).join(' ')}`);
  else if (!help.stdout.includes('channel add')) failures.push('serra --help does not list channel add');
  const status = await runCli(appDir, home, ['status', '--json']);
  let parsed: unknown = null;
  try { parsed = JSON.parse(status.stdout); } catch { /* reported below */ }
  if ((parsed as { ok?: unknown } | null)?.ok !== true) {
    failures.push(`serra status --json did not print ok:true (exit ${status.code}): ${(status.stdout || status.stderr).trim().slice(0, 300)}`);
  }
  console.log(`[serra] smoke cli: --help exit ${help.code}, status --json exit ${status.code}${failures.length ? '' : ', ok:true'}`);
  return failures;
};

/** The PNG's width and height, from its IHDR chunk; null when it isn't a PNG. */
const pngSize = (bytes: Buffer): { width: number; height: number } | null =>
  bytes.length >= 24 && bytes.toString('latin1', 1, 4) === 'PNG' ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : null;

/**
 * Settings › Appearance's Applications menu. From a Linux AppImage: the row is there, its Add writes the entry
 * (`dataHome` is the smoke's own folder, app/main/index.ts) and the icon, and Remove deletes both. With
 * `SERRA_SMOKE_DESKTOP_COPY` set, the entry is also copied there for `desktop-file-validate`. Anywhere else (the
 * Mac): no row at all, and main says it is unavailable.
 */
const runAppMenuChecks = async (window: BrowserWindow, dataHome: string): Promise<string[]> => {
  const run = async <T>(script: string): Promise<T> => await window.webContents.executeJavaScript(script) as T;
  const appImage = process.platform === 'linux' ? process.env.APPIMAGE ?? null : null;
  const failures: string[] = [];
  const open = `(async () => {
    const wait = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); return check(); };
    location.hash = '#/settings/appearance';
    await wait(() => document.querySelector('[data-serra-main] h1')?.textContent === 'Appearance');
    // The row waits for main's answer: give it time to come (a second where none should), so "no row" means none.
    for (let i = 0; i < ${appImage ? 100 : 20} && !document.querySelector('[data-app-menu]'); i++) await new Promise((r) => setTimeout(r, 50));
    return { heading: document.querySelector('[data-serra-main] h1')?.textContent ?? null, row: document.querySelector('[data-app-menu]')?.getAttribute('data-app-menu') ?? null, state: await window.serra.app.appMenu() };
  })()`;
  const opened = await run<{ heading: string | null; row: string | null; state: { available: boolean } }>(open);
  if (opened.heading !== 'Appearance') return [`Settings › Appearance did not open (${opened.heading})`];
  if (!appImage) {
    if (opened.row !== null) failures.push('Settings › Appearance shows an Applications menu row off a Linux AppImage');
    if (opened.state.available) failures.push('main offers the applications menu off a Linux AppImage');
    console.log(`[serra] smoke app menu: ${process.platform}, no AppImage: row ${opened.row ?? 'absent'}, available ${opened.state.available}`);
    return failures;
  }
  if (opened.row !== 'absent') return [`the Applications menu row is ${opened.row ?? 'missing'}, not offering Add`];
  const click = (button: string, want: string): string => `(async () => {
    document.querySelector('[data-app-menu-${button}]')?.click();
    for (let i = 0; i < 200 && document.querySelector('[data-app-menu]')?.getAttribute('data-app-menu') !== '${want}'; i++) await new Promise((r) => setTimeout(r, 50));
    return document.querySelector('[data-app-menu]')?.getAttribute('data-app-menu') ?? null;
  })()`;
  const paths = appMenuPaths(dataHome);
  const added = await run<string | null>(click('add', 'installed'));
  if (added !== 'installed') return [`Add did not install the applications menu entry (row: ${added})`];
  const entry = existsSync(paths.desktopFile) ? readFileSync(paths.desktopFile, 'utf8') : null;
  if (entry !== desktopEntry({ appImage, icon: paths.icon })) failures.push(`the entry at ${paths.desktopFile} is not the one for ${appImage}: ${JSON.stringify(entry)}`);
  const icon = existsSync(paths.icon) ? pngSize(readFileSync(paths.icon)) : null;
  if (icon?.width !== 512 || icon.height !== 512) failures.push(`the icon at ${paths.icon} is not a 512×512 PNG (${JSON.stringify(icon)})`);
  // The AppImage's own entry (electron-builder's) names the window class this entry must match.
  const own = process.env.APPDIR ? join(process.env.APPDIR, `${DESKTOP_ID}.desktop`) : null;
  const ownClass = own && existsSync(own) ? /^StartupWMClass=(.*)$/m.exec(readFileSync(own, 'utf8'))?.[1] ?? null : null;
  if (ownClass !== DESKTOP_ID) failures.push(`the AppImage's own ${own ?? 'entry'} has StartupWMClass ${ownClass}, not ${DESKTOP_ID}`);
  const copy = process.env.SERRA_SMOKE_DESKTOP_COPY;
  if (copy && entry !== null) copyFileSync(paths.desktopFile, copy);
  const removed = await run<string | null>(click('remove', 'absent'));
  if (removed !== 'absent') failures.push(`Remove did not remove the applications menu entry (row: ${removed})`);
  if (existsSync(paths.desktopFile) || existsSync(paths.icon)) failures.push('Remove left the entry or its icon behind');
  console.log(`[serra] smoke app menu: added ${paths.desktopFile} (icon ${JSON.stringify(icon)}, AppImage's own StartupWMClass ${ownClass}), removed ${removed === 'absent' ? 'both' : 'nothing'}`);
  console.log(`[serra] smoke app menu entry:\n${entry ?? '(none)'}`);
  return failures;
};

export const runSmokeChecks = async (window: BrowserWindow, resendStatus: () => void, cli: { appDir: string; home: string }): Promise<boolean> => {
  const timer = setTimeout(resendStatus, 300);
  let report: PageReport;
  try { report = await window.webContents.executeJavaScript(pageScript) as PageReport; }
  finally { clearTimeout(timer); }
  console.log('[serra] smoke:', JSON.stringify(report, null, 2));
  // APP-17: the packaged app has to carry the files the code reads next to the bundle.
  const missing = missingRuntimeFiles(codeRoot);
  console.log(`[serra] smoke: codeRoot ${codeRoot}, runtime files ${missing.length ? `missing: ${missing.join(', ')}` : 'all present'}`);
  // On Linux, how the AppImage ran: from its FUSE mount (APPDIR under /tmp/.mount_*) or extracted, and whether its
  // AppRun turned Chromium's sandbox off (it adds --no-sandbox where unprivileged user namespaces are blocked).
  if (process.platform === 'linux') {
    const sandbox = process.argv.includes('--no-sandbox') ? 'off (--no-sandbox)' : 'on';
    console.log(`[serra] smoke linux: APPIMAGE ${process.env.APPIMAGE ?? '(none)'}, APPDIR ${process.env.APPDIR ?? '(none)'}, sandbox ${sandbox}`);
  }
  const stopped = (value: unknown): boolean => (value as { state?: string } | null)?.state === 'stopped';
  // `SERRA_SMOKE_ONLY=first-run` runs only the first-run walk, for a quick look at setup's screens.
  if (process.env.SERRA_SMOKE_ONLY === 'first-run') {
    const only = await runFirstRunChecks(window);
    for (const failure of only) console.error(`[serra] smoke failed: ${failure}`);
    if (only.length === 0) console.log('[serra] smoke passed');
    return only.length === 0;
  }
  const failures = [
    report.require !== 'undefined' && 'the page can reach require',
    report.process !== 'undefined' && 'the page can reach process',
    report.module !== 'undefined' && 'the page can reach module',
    !stopped(report.status) && 'bot.status() is not stopped',
    !stopped(report.pushed) && 'the window was not sent a stopped status',
    !report.rejected.includes('log lines') && 'a failing call did not reject with its plain message',
    !report.fileLink.includes('http') && 'openExternal accepted a file: link',
    report.prefsTheme !== 'system' && 'prefs did not load their defaults',
    report.savedScreen !== '/smoke' && 'prefs did not save',
    report.renderer.title !== 'Serra' && 'the window is not titled Serra',
    report.renderer.header !== 'Serra · stopped' && 'the sidebar header does not show the stopped status',
    report.renderer.setup.hash !== '#/setup' && `with no profile the window opened on ${report.renderer.setup.hash}, not setup`,
    // "Welcome back" when profiles already exist on this Mac (they are only read).
    !/^Welcome (to Serra|back)$/.test(report.renderer.setup.heading ?? '') && 'setup did not open on its welcome',
    report.renderer.setup.sidebar && 'setup shows the sidebar',
    report.renderer.gated.length !== report.renderer.visited.length - 4 && `with no profile, ${report.renderer.gated.length} of ${report.renderer.visited.length} screens showed the setup state, not all but Updates, Appearance, Voice and Command line`,
    ...['updates', 'settings-appearance', 'settings-voice', 'settings-command-line'].filter((route) => report.renderer.gated.includes(route)).map((route) => `${route} is gated but works without a profile`),
    report.renderer.visited.length < 15 && 'the sidebar does not list every screen',
    ...report.renderer.visited.filter((v) => v.heading !== v.label).map((v) => `sidebar item ${v.route} did not open its screen`),
    ...report.renderer.palette.notOpened.map((route) => `⌘K did not open the command palette on ${route}`),
    ...report.renderer.palette.shutByLateClose.map((route) => `a late close event shut the reopened command palette on ${route}`),
    report.renderer.palette.opened.length < 15 && '⌘K was not tried on every screen',
    report.renderer.palette.options < 18 && 'the command palette does not list every built-in action',
    report.renderer.palette.ranTo !== 'Diagnostics' && 'running a palette search did not open its screen',
    ...missing.map((path) => `runtime file ${path} is missing under ${codeRoot}`),
    ...await runCliChecks(cli.appDir, cli.home),
    ...await runLayoutChecks(window),
    ...await runThemeChecks(window),
    ...await runGraphChecks(window),
    ...await runChatChecks(window),
    ...await runCustomAcpAgentChecks(window),
    ...await runChannelsChecks(window),
    ...await runAppMenuChecks(window, join(cli.home, 'data')),
    ...await runFirstRunChecks(window),
  ].filter((failure): failure is string => typeof failure === 'string');
  for (const failure of failures) console.error(`[serra] smoke failed: ${failure}`);
  if (failures.length === 0) console.log('[serra] smoke passed');
  return failures.length === 0;
};
