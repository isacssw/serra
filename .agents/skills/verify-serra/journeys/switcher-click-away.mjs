// Open the profiles switcher and click away from it with a real macOS mouse click: each click must close the menu.
// Playwright's clicks skip the window server, so they never see a title-bar drag area eat a click; this journey posts
// CGEvents through real-click.swift instead. It moves the pointer on screen and needs Accessibility access.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', 'real-click.swift');
const BINARY = join(homedir(), '.cache/serra-verify/real-click');

const clicker = () => {
  if (!existsSync(BINARY) || statSync(BINARY).mtimeMs < statSync(SOURCE).mtimeMs) {
    mkdirSync(dirname(BINARY), { recursive: true });
    execFileSync('swiftc', ['-O', SOURCE, '-o', BINARY], { stdio: 'inherit' });
  }
  return BINARY;
};

export default async ({ app, page, assert, need, note, shot, go }) => {
  const click = clicker();
  const chooser = page.getByRole('button', { name: 'Continue with Friday' });
  await chooser.waitFor({ timeout: 15_000 }).catch(() => {});
  need(await chooser.isVisible(), 'the setup chooser with Friday and Scout did not show');
  await chooser.click();
  await page.waitForFunction(() => location.hash.startsWith('#/setup/'), null, { timeout: 10_000 });
  await go('/settings/worker');
  const switcher = page.locator('[data-serra-sidebar] button[aria-haspopup=menu]');
  await switcher.waitFor({ timeout: 10_000 }).catch(() => {});
  need(await switcher.isVisible(), 'no profiles switcher in the sidebar');

  // Ask for the window on the main screen and in front. A window manager may refuse; the points below come from
  // window.screenX, so they follow the window wherever it is, but a window over it would take the clicks.
  const area = await app.evaluate(({ app: electron, BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows().find((each) => each.isVisible());
    const area = screen.getPrimaryDisplay().workArea;
    window.setBounds({ x: area.x + 20, y: area.y + 20, width: Math.min(1100, area.width - 40), height: Math.min(760, area.height - 40) });
    window.setAlwaysOnTop(true);
    electron.focus({ steal: true });
    window.focus();
    return area;
  });
  await page.waitForTimeout(500);

  // The Dock and the menu bar sit outside the work area and would take a click meant for the window.
  const real = async ({ x, y }, what) => {
    const [sx, sy] = await page.evaluate(([cx, cy]) => [Math.round(window.screenX + cx), Math.round(window.screenY + cy)], [x, y]);
    note(`${what} at screen ${sx},${sy}`);
    need(sx > area.x && sx < area.x + area.width && sy > area.y && sy < area.y + area.height, `${what} at ${sx},${sy} is outside the screen's work area`);
    const out = execFileSync(click, [String(sx), String(sy)]).toString().trim();
    need(out === 'trusted=true', 'this process has no Accessibility access, so macOS drops its clicks');
  };
  // Whether a click reached the page tells a click macOS dropped from one the page got and ignored.
  await page.evaluate(() => { window.__downs = []; document.addEventListener('pointerdown', (event) => window.__downs.push(event.target.tagName), true); });
  const downs = () => page.evaluate(() => window.__downs.splice(0).join(' ') || 'none');
  const isOpen = () => page.evaluate(() => document.querySelector('[role=menu][aria-label=Profiles]')?.matches(':popover-open') ?? false);
  const until = async (want) => {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && (await isOpen()) !== want) await page.waitForTimeout(50);
    return isOpen();
  };
  const middle = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

  const main = await page.locator('[data-serra-main]').boundingBox();
  const sidebar = await page.locator('[data-serra-sidebar]').boundingBox();
  const away = {
    'the screen beside the sidebar': { x: main.x + 160, y: main.y + main.height / 2 },
    'the empty sidebar below the nav': { x: sidebar.x + 40, y: sidebar.y + sidebar.height - 60 },
    'the title bar over the screen': { x: main.x + 200, y: main.y - 20 },
  };
  for (const [where, point] of Object.entries(away)) {
    await real(middle(await switcher.boundingBox()), 'the switcher');
    need(await until(true), `a real click on the switcher did not open it (before ${where})`);
    await downs();
    await page.waitForTimeout(300);
    await real(point, where);
    const open = await until(false);
    note(`pointerdown on the page: ${await downs()}`);
    await shot(where.replace(/\W+/g, '-'));
    assert(`a click on ${where} closes the switcher`, !open, open ? 'still open' : 'closed');
    if (open) await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }
};
