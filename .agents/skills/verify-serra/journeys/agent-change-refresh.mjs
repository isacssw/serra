// Settings › Worker › Connect eve agent, then Remove: the profiles switcher and Settings › Profiles follow each change
// at once, with no refocus. The menubar's redraws are recorded too (its rows show no agent; see features/profiles.md).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const URL_ = 'https://researcher.vercel.app';
const HOST = 'researcher.vercel.app';
const MARK = `agent at ${HOST}`;

export default async ({ page, root, shot, assert, need, note, menus, go }) => {
  // Any window focus would reread the profiles and hide the bug: count them, and refuse a verdict that rests on one.
  await page.evaluate(() => { window.__focuses = 0; window.addEventListener('focus', () => { window.__focuses += 1; }); });
  const focuses = () => page.evaluate(() => window.__focuses);

  const chooser = page.getByRole('button', { name: 'Continue with Friday' });
  await chooser.waitFor({ timeout: 15_000 }).catch(() => {});
  need(await chooser.isVisible(), 'the setup chooser with Friday and Scout did not show');
  await chooser.click();
  await page.waitForFunction(() => location.hash.startsWith('#/setup/'), null, { timeout: 10_000 });
  // Setup has no sidebar; Settings does, with the switcher at its top.
  await go('/settings/worker');
  const switcherButton = page.locator('[data-serra-sidebar] button[aria-haspopup=menu]', { hasText: 'Friday' });
  await switcherButton.waitFor({ timeout: 10_000 }).catch(() => {});
  need(await switcherButton.isVisible(), 'no profiles switcher in the sidebar');
  /** The switcher's rows as a screen reader hears them, read with the menu open, then closed again. */
  const switcherRow = async (name) => {
    await switcherButton.click();
    const row = page.locator('[role=menu][aria-label=Profiles] [data-profile-row]', { hasText: name });
    await row.waitFor({ timeout: 5_000 });
    const label = await row.getAttribute('aria-label');
    await page.keyboard.press('Escape');
    return label ?? '';
  };
  /** The Settings › Profiles row for the profile. */
  const profilesRow = async (name) => {
    await go('/settings/profiles');
    const row = page.locator('ul[aria-label=Profiles] li[data-profile]', { hasText: name });
    await row.waitFor({ timeout: 5_000 });
    return (await row.getAttribute('aria-label')) ?? '';
  };
  /** Polls until both places show the expected state, or 3 s pass: an end state, never a fixed sleep. */
  const settle = async (want) => {
    const deadline = Date.now() + 3_000;
    let seen;
    do {
      seen = { switcher: await switcherRow('Friday'), profiles: await profilesRow('Friday') };
      if (seen.switcher.includes(MARK) === want && seen.profiles.includes(MARK) === want) break;
      await page.waitForTimeout(250);
    } while (Date.now() < deadline);
    return seen;
  };
  const backend = () => { try { return JSON.parse(readFileSync(join(root, 'friday', 'agent-backend.json'), 'utf8')); } catch { return null; } };

  // Start: Friday runs on T3, nothing shows an agent on Vercel.
  const start = await settle(false);
  need(!start.switcher.includes(MARK) && !start.profiles.includes(MARK), `Friday already shows ${MARK}`);
  note(`start: switcher "${start.switcher}", Settings › Profiles "${start.profiles}"`);
  await shot('start-settings-profiles');

  // Connect eve on Vercel from Settings › Worker.
  await go('/settings/worker');
  await page.getByRole('button', { name: 'Connect eve agent' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.getByLabel('Agent URL').fill(URL_);
  await shot('connect-form');
  const focusBefore = await focuses();
  const menusBefore = (await menus()).length;
  await dialog.getByRole('button', { name: `Connect ${HOST}` }).click();
  await page.locator('[data-eve-status]').waitFor({ timeout: 30_000 }).catch(() => {});
  const connected = await page.locator('[data-eve-status]').isVisible();
  need(connected, `Connect did not finish: ${(await dialog.innerText().catch(() => '')).replaceAll('\n', ' | ').slice(0, 300)}`);
  need(backend()?.agent === 'eve-cloud' && backend()?.eve?.host === HOST, 'agent-backend.json does not name eve on Vercel after Connect');
  await shot('connected-worker');
  const afterConnect = await settle(true);
  await shot('connected-settings-profiles');
  need(await focuses() === focusBefore, 'the window was focused during the check, which rereads the profiles by itself');
  assert('after Connect, the switcher row says ' + MARK, afterConnect.switcher.includes(MARK), afterConnect.switcher);
  assert('after Connect, Settings › Profiles says ' + MARK, afterConnect.profiles.includes(MARK), afterConnect.profiles);
  note(`menubar redraws during Connect: ${(await menus()).length - menusBefore}`);

  // Remove starts from a view that shows eve, so its check means something: when Connect left it stale, refocus as
  // the user does (the window's focus event) and wait for the mark.
  if (!afterConnect.switcher.includes(MARK) || !afterConnect.profiles.includes(MARK)) {
    note('Connect left the view stale: refocusing the window before Remove');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const synced = await settle(true);
    need(synced.switcher.includes(MARK) && synced.profiles.includes(MARK), 'even a refocus did not show eve on Vercel');
  }
  const focusBeforeRemove = await focuses();

  // Remove it again.
  await go('/settings/worker');
  await page.getByRole('button', { name: `Remove ${HOST}` }).click();
  const menusBeforeRemove = (await menus()).length;
  await page.locator('dialog[open]').getByRole('button', { name: `Remove ${HOST}` }).click();
  await page.locator('[data-eve-status]').waitFor({ state: 'detached', timeout: 15_000 }).catch(() => {});
  need(!(await page.locator('[data-eve-status]').isVisible()), 'Remove did not finish');
  need(!backend()?.eve, 'agent-backend.json still holds eve after Remove');
  await shot('removed-worker');
  const afterRemove = await settle(false);
  await shot('removed-settings-profiles');
  need(await focuses() === focusBeforeRemove, 'the window was focused during the check, which rereads the profiles by itself');
  assert('after Remove, the switcher row drops ' + MARK, !afterRemove.switcher.includes(MARK), afterRemove.switcher);
  assert('after Remove, Settings › Profiles drops ' + MARK, !afterRemove.profiles.includes(MARK), afterRemove.profiles);
  note(`menubar redraws during Remove: ${(await menus()).length - menusBeforeRemove}`);
};
