// Settings › Worker › Agent › Capy: the card is offered, picking it opens Capy's section (key, project, model, Dock),
// Save refuses Capy without a key, a malformed key is refused before anything is sent, and a well-formed key is checked
// with Capy before it's kept. The drive is offline, so that check can't reach Capy: the screen must say so and keep
// nothing (no key in agent-backend.json, no Keychain write, backend unchanged).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Shaped like a Capy key (`capy_` + 43), made here so no key-looking text sits in the repo.
const KEY = `capy_${'v3rify'.repeat(7)}x`;

export default async ({ page, root, run, shot, assert, need, note, go }) => {
  const chooser = page.getByRole('button', { name: 'Continue with Friday' });
  await chooser.waitFor({ timeout: 15_000 }).catch(() => {});
  need(await chooser.isVisible(), 'the setup chooser with Friday and Scout did not show');
  await chooser.click();
  await page.waitForFunction(() => location.hash.startsWith('#/setup/'), null, { timeout: 10_000 });
  await go('/settings/worker');
  const backend = () => { try { return readFileSync(join(root, 'friday', 'agent-backend.json'), 'utf8'); } catch { return ''; } };
  const secretsLog = () => { try { return readFileSync(join(run, 'secrets.log'), 'utf8'); } catch { return ''; } };

  const card = page.locator('#agent-backend [data-value="capy"]');
  await card.waitFor({ timeout: 10_000 }).catch(() => {});
  need(await page.locator('#agent-backend').isVisible(), 'the Agent picker did not show');
  assert('the Agent picker offers a Capy card', await card.isVisible(), await page.locator('#agent-backend').innerText().catch(() => ''));
  const cardText = (await card.innerText()).replaceAll('\n', ' · ');
  assert('the Capy card says it needs an API key', /Capy/.test(cardText) && /Needs an API key/.test(cardText), cardText);
  await shot('worker-agent-cards');

  await card.click();
  const key = page.locator('#worker-capy-key');
  await key.waitFor({ timeout: 5_000 }).catch(() => {});
  assert('picking Capy opens its section with the key field', await key.isVisible(), '');
  for (const [id, what] of [['worker-capy-project', 'Project'], ['worker-capy-model', 'Model'], ['worker-capy-dock', 'Dock']]) {
    assert(`Capy's section has a ${what} field`, await page.locator(`#${id}`).isVisible(), id);
  }
  assert('the key field hides what is typed', (await key.getAttribute('type')) === 'password', String(await key.getAttribute('type')));
  assert('the key line says there is no key yet', await page.getByText('No API key yet. Make one in Capy › Settings › API.').isVisible(), '');
  await shot('capy-section');

  // Save without a key: refused, nothing written.
  const before = backend();
  const save = page.getByRole('button', { name: /^Save/ }).last();
  if (await save.isVisible()) {
    await save.click();
    const refused = page.getByText(/Add a Capy API key first/);
    await refused.waitFor({ timeout: 5_000 }).catch(() => {});
    assert('saving Capy without a key is refused in words', await refused.isVisible(), '');
    await shot('save-without-key');
  } else note('no save-bar button visible after picking Capy');
  assert('agent-backend.json does not pick Capy without a key', !/"backend":\s*"capy"/.test(backend()), backend().slice(0, 200));

  // A key that isn't Capy's shape: refused before anything is sent.
  await key.fill('sk-not-a-capy-key');
  await page.getByRole('button', { name: 'Save key' }).click();
  const shape = page.getByText(/starts with capy_/);
  await shape.waitFor({ timeout: 5_000 }).catch(() => {});
  assert('a key that isn’t Capy’s shape is refused with how to get one', await shape.isVisible(), '');
  await shot('malformed-key');

  // A well-formed key: checked with Capy first. Offline, Capy can't be reached: said plainly, nothing kept.
  await key.fill(KEY);
  await page.getByRole('button', { name: 'Save key' }).click();
  const offline = page.getByText(/Can’t reach Capy \(api\.capy\.ai\)/);
  await offline.waitFor({ timeout: 20_000 }).catch(() => {});
  assert('an unreachable Capy is said plainly, from the check before saving', await offline.isVisible(), (await page.locator('main').innerText().catch(() => '')).slice(0, 400));
  await shot('key-check-offline');
  const after = backend();
  assert('the key is not kept anywhere in agent-backend.json', !after.includes(KEY) && !/"capy"\s*:\s*\{[^}]*"key"/.test(after), after.slice(0, 300));
  assert('nothing was written to the Keychain', !secretsLog().includes('add-generic-password'), secretsLog().slice(0, 300));
  note(`agent-backend.json before: ${before ? before.length : 0} bytes, after: ${after ? after.length : 0} bytes`);
};
