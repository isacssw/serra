// Settings › Brief & policy › Preview with a knowledge base past the size gate, pull turned on (docs/knowledge-search.md): the brief a
// worker gets carries the kernel (About me, Limits, the closest notes, how to search) instead of 120 index rows, and the
// search command it names finds the page. Seeds Friday's knowledge folder with 120 team pages and a release page.
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PAGES = 120;
const REQUEST = 'When do release trains leave?';

const seed = (knowledge) => {
  const today = new Date().toISOString().slice(0, 10);
  const header = (description) => `---\ntype: workflow\ndescription: ${description}\naudience: team\nwritten: ${today}\nverified: ${today}\nsources:\n  - notes\n---\n`;
  const rows = [];
  mkdirSync(join(knowledge, 'teams'), { recursive: true });
  mkdirSync(join(knowledge, 'workflows'), { recursive: true });
  for (let i = 0; i < PAGES; i += 1) {
    writeFileSync(join(knowledge, `teams/area-${i}.md`), `${header(`How area ${i} ships changes`)}# Area ${i}\n\n- Area ${i} deploys on weekdays after review ${i}.\n`);
    rows.push(`| Work on area ${i} or its deploys and reviews | \`teams/area-${i}.md\` | How area ${i} ships changes |`);
  }
  writeFileSync(join(knowledge, 'workflows/release.md'), `${header('How releases go out')}# Releases\n\n- Release trains leave on Tuesday, never Thursday.\n`);
  rows.push('| Releasing | `workflows/release.md` | How releases go out |');
  const index = join(knowledge, 'index.md');
  writeFileSync(index, `${readFileSync(index, 'utf8').trimEnd()}\n${rows.join('\n')}\n`);
};

export default async ({ page, root, shot, assert, need, note, go }) => {
  seed(join(root, 'friday', 'knowledge'));
  // Kernel and search are off until a profile turns them on.
  const profile = join(root, 'friday', 'profile.json');
  writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, 'utf8')), knowledge: { pull: true } }, null, 2));
  const chooser = page.getByRole('button', { name: 'Continue with Friday' });
  await chooser.waitFor({ timeout: 15_000 }).catch(() => {});
  need(await chooser.isVisible(), 'the setup chooser with Friday and Scout did not show');
  await chooser.click();
  await page.waitForFunction(() => location.hash.startsWith('#/setup/'), null, { timeout: 10_000 });
  await go('/settings/brief');
  const request = page.getByRole('textbox', { name: 'Sample request' });
  await request.waitFor({ timeout: 10_000 }).catch(() => {});
  need(await request.isVisible(), 'Brief & policy has no preview');
  await request.fill(REQUEST);
  await page.getByRole('button', { name: 'Preview' }).click();
  const preview = page.locator('section[aria-labelledby=brief-preview] pre');
  await preview.waitFor({ timeout: 20_000 }).catch(() => {});
  need(await preview.isVisible(), 'the preview did not render');
  const text = await preview.innerText();
  note(`preview: ${text.length} characters, ${text.split('\n').length} lines`);
  await preview.evaluate((node) => { node.scrollTop = node.scrollHeight * 0.55; });
  await shot('preview');

  assert('the index rows stay out of the brief', !/`teams\/area-3\.md`/.test(text), text.match(/.*teams\/area-3\.md.*/)?.[0] ?? 'no row');
  assert('the closest note comes with the brief', /These notes look closest to this request[^]*\[workflows\/release\.md\][^]*Tuesday, never Thursday/.test(text), 'kernel snippet');
  assert('About me and the limits stay', text.includes('<about-owner>') && text.includes('## Limits'), 'standing sections');
  const search = /run `([^`]+) <words>`/.exec(text)?.[1];
  assert('the brief names the search command', Boolean(search?.includes(' kb search ')), search ?? 'no command');
  if (search) {
    // The preview runs inside Electron, so the command runs the app's own executable as Node.
    const found = execSync(`${search} area 17 deploys`, { encoding: 'utf8' });
    assert('the named command finds the page', found.startsWith('[teams/area-17.md]'), found.split('\n')[0]);
  }
  // The kernel: about 1,600 characters of notes, the rules that disagree (these look-alike pages trip that check) and the
  // note on naming pages used. The 120 rows alone are about 15k characters.
  const rows = PAGES * 125;
  const block = /<knowledge-index>\n([^]*?)\n<\/knowledge-index>/.exec(text)?.[1] ?? '';
  assert('the knowledge part is under a third of the index rows', block.length > 0 && block.length < rows / 3, `${block.length} chars inside <knowledge-index>, rows ~${rows}`);
};
