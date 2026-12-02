// The `serra` command beside the open app (docs/cli.md): a knowledge suggestion made in a shell shows in Knowledge ›
// Proposals with no refocus, is not knowledge until the owner approves it there, and is after; `serra profile use`
// switches the open window. The command runs from this checkout, with the drive's scratch HOME.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const serra = (root, args) => {
  const home = dirname(dirname(dirname(root)));
  let out;
  try { out = execFileSync(process.execPath, [join(process.cwd(), 'src/cli/main.ts'), ...args, '--json'], { env: { ...process.env, HOME: home, BOT_PROFILE: '', SERRA_PROFILE: '' }, encoding: 'utf8' }); }
  catch (error) { out = error.stdout; }
  return JSON.parse(out);
};

export default async ({ page, root, shot, assert, need, note, go }) => {
  await page.evaluate(() => { window.__focuses = 0; window.addEventListener('focus', () => { window.__focuses += 1; }); });
  const focuses = () => page.evaluate(() => window.__focuses);
  const until = async (check, ms = 5_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { if (await check()) return true; await page.waitForTimeout(200); }
    return check();
  };

  const chooser = page.getByRole('button', { name: 'Continue with Friday' });
  await chooser.waitFor({ timeout: 15_000 }).catch(() => {});
  need(await chooser.isVisible(), 'the setup chooser with Friday and Scout did not show');
  await chooser.click();
  await page.waitForFunction(() => location.hash.startsWith('#/setup/'), null, { timeout: 10_000 });

  // The app and the command agree on the profile in use.
  const status = serra(root, ['status']);
  assert('serra status names the profile the app picked', status.ok === true && status.profile?.name === 'Friday', JSON.stringify(status.profile));

  await go('/knowledge/proposals');
  await page.waitForTimeout(500);
  const before = await focuses();
  const suggested = serra(root, ['knowledge', 'suggest', '--title', 'Deploy days', '--description', 'When Friday may deploy', '--type', 'rule',
    '--target', 'owner/deploy-days.md', '--text', 'Deploy on weekdays before 4pm, never on Fridays.']);
  need(suggested.ok === true, `serra knowledge suggest failed: ${JSON.stringify(suggested)}`);
  note(`suggested ${suggested.id}`);
  const row = page.getByText('Deploy days').first();
  const shown = await until(() => row.isVisible());
  assert('the suggestion shows in Knowledge › Proposals with no click or refocus', shown && (await focuses()) === before, `visible ${shown}, focus events ${(await focuses()) - before}`);
  await shot('queue-shows-suggestion');

  const unapproved = serra(root, ['knowledge', 'search', 'fridays']);
  assert('before approval it is not knowledge: search finds nothing', unapproved.ok === true && unapproved.hits.length === 0, JSON.stringify(unapproved.hits));
  assert('before approval no page was written', !existsSync(join(root, 'friday', 'knowledge', 'owner', 'deploy-days.md')), 'owner/deploy-days.md');
  const refused = serra(root, ['knowledge', 'approve', suggested.id]);
  assert('serra refuses to approve it (exit 6) and points at the app', refused.ok === false && refused.error.code === 'refused' && /Knowledge › Proposals/.test(refused.error.fix), JSON.stringify(refused.error));

  await row.click();
  const add = page.getByRole('button', { name: /^(Add page|Approve)$/ });
  await add.waitFor({ timeout: 5_000 }).catch(() => {});
  need(await add.isEnabled(), 'no enabled Add page button for the suggestion');
  await shot('review-before-approve');
  await add.click();
  const confirm = page.locator('dialog[open]').getByRole('button', { name: /anyway$/ });
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  const approved = await until(() => existsSync(join(root, 'friday', 'knowledge', 'owner', 'deploy-days.md')));
  assert('Add page in the app writes the page', approved, 'owner/deploy-days.md');
  await shot('after-approve');
  const found = serra(root, ['knowledge', 'search', 'fridays']);
  assert('after approval serra knowledge search finds it', found.ok === true && found.hits.some((hit) => hit.path === 'owner/deploy-days.md'), JSON.stringify(found.hits));
  const waiting = serra(root, ['knowledge', 'list', '--waiting']);
  assert('nothing waits any more', waiting.ok === true && waiting.waiting.length === 0, JSON.stringify(waiting.waiting));

  // serra profile use switches the open window, with no refocus.
  await go('/settings/profiles');
  const switcher = page.locator('[data-serra-sidebar] button[aria-haspopup=menu]');
  await switcher.waitFor({ timeout: 10_000 }).catch(() => {});
  need(await switcher.isVisible(), 'no profiles switcher in the sidebar');
  const beforeSwitch = await focuses();
  const used = serra(root, ['profile', 'use', 'scout']);
  need(used.ok === true, `serra profile use failed: ${JSON.stringify(used)}`);
  const switched = await until(async () => ((await switcher.textContent()) ?? '').includes('Scout'));
  assert('serra profile use scout switches the open window to Scout with no refocus', switched && (await focuses()) === beforeSwitch, `switcher "${await switcher.textContent()}", focus events ${(await focuses()) - beforeSwitch}`);
  await shot('switched-to-scout');
  const after = serra(root, ['status']);
  assert('serra status follows: Scout', after.profile?.name === 'Scout', JSON.stringify(after.profile));
};
