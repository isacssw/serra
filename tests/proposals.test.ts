import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createKnowledge } from '../src/knowledge.ts';
import { runCli } from '../src/manage.ts';
import { completeHeader, frontmatter, widenIndexRow } from '../src/knowledge-rules.ts';
import { createProposals } from '../src/proposals.ts';

/** What the app shows the owner before an approval: the proposal and the page it would change. */
const shown = (service: { readProposal: (id: string) => { proposed: string; current: string | null; proposal: { target: string | null } } }, id: string) => {
  try {
    const { proposed, current, proposal } = service.readProposal(id);
    return { proposal: proposed, path: proposal.target, page: current };
  } catch {
    return { proposal: '', path: null, page: null };
  }
};

const NOW = new Date('2026-11-19T12:00:00Z');

const page = (fields: { description: string; verified?: string; sources?: string[]; target?: string }, text: string): string => [
  '---', 'type: preference', `description: ${fields.description}`, 'written: 2026-11-16', `verified: ${fields.verified ?? 'no'}`,
  ...(fields.target ? [`target: ${fields.target}`] : []),
  'sources:', ...(fields.sources ?? ['Owner interview, 2026-11-16']).map((source) => `  - ${source}`), '---', '', text, '',
].join('\n');

const INDEX = '# Knowledge index\n\n| When the request | Open | What it gives you |\n|---|---|---|\n| who owns what | `owner/role.md` | The owner\'s role |\n';
const ROLE = page({ description: 'The owner\'s role', verified: '2026-11-10' }, 'Owns the API.');

/** A profile with one indexed page and three proposals: two new pages and one that names its target. */
const profile = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-proposals-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const knowledge = join(dir, 'knowledge');
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(knowledge, path)), { recursive: true });
    writeFileSync(join(knowledge, path), text);
  };
  write('index.md', INDEX);
  write('log.md', '# Knowledge changes\n');
  write('README.md', '# Owner knowledge\n');
  write('owner/role.md', ROLE);
  write('proposals/README.md', '# Knowledge proposals\n');
  write('proposals/onboarding-progress.md', 'Topics done: none\n');
  write('proposals/2026-11-16-deploys.md', page({ description: 'How deploys work', sources: ['https://slack.test/archives/C1/p1'] }, 'Deploys go out on Tuesdays.'));
  write('proposals/2026-11-18-reviews.md', page({ description: 'Review style', target: 'owner/role.md', sources: ['https://slack.test/archives/C1/p2'] }, 'Also reviews every PR.'));
  write('proposals/notes.md', page({ description: 'Undated' }, 'Some note.'));
  const read = (path: string): string | null => existsSync(join(knowledge, path)) ? readFileSync(join(knowledge, path), 'utf8') : null;
  const snapshot = () => Object.fromEntries(['index.md', 'log.md', 'owner/role.md', 'proposals/2026-11-16-deploys.md', 'proposals/2026-11-18-reviews.md', 'ops/deploys.md'].map((path) => [path, read(path)]));
  return { dir, knowledge, write, read, snapshot, service: createProposals({ knowledgeDir: knowledge, now: () => NOW }) };
};

test('lists proposals newest first, skipping the README and onboarding progress, with dates and targets', (t) => {
  const { service } = profile(t);
  assert.deepEqual(service.listProposals(), [
    { path: '2026-11-18-reviews.md', date: '2026-11-18', description: 'The owner\'s role', target: 'owner/role.md' },
    { path: '2026-11-16-deploys.md', date: '2026-11-16', description: 'How deploys work', target: null },
    { path: 'notes.md', date: null, description: 'Undated', target: null },
  ]);
});

test('reads a proposal next to the page it changes, or null for a new page', (t) => {
  const { service } = profile(t);
  const diff = service.readProposal('2026-11-18-reviews.md');
  assert.equal(diff.current, ROLE);
  assert.match(diff.proposed, /Also reviews every PR\./);
  assert.equal(service.readProposal('2026-11-16-deploys.md').current, null);
  assert.throws(() => service.readProposal('missing.md'), /No proposal missing\.md/);
  assert.throws(() => service.readProposal('README.md'), /not a proposal/);
});

test('promote moves the page, adds its index row and a log line, verifies it, and writes a backup', (t) => {
  const { dir, knowledge, read, service } = profile(t);
  const change = service.promoteProposal('2026-11-16-deploys.md', { reviewed: shown(service, '2026-11-16-deploys.md'), folder: 'ops', when: 'a deploy question' });

  assert.equal(change.page, 'ops/deploys.md');
  assert.equal(read('proposals/2026-11-16-deploys.md'), null, 'gone from proposals/');
  assert.match(read('ops/deploys.md')!, /^verified: 2026-11-19$/m);
  assert.match(read('ops/deploys.md')!, /Deploys go out on Tuesdays\./);
  assert.ok(read('index.md')!.endsWith('| a deploy question | `ops/deploys.md` | How deploys work |\n'));
  assert.match(read('log.md')!, /^- 2026-11-19: promoted `proposals\/2026-11-16-deploys\.md` to `ops\/deploys\.md`/m);

  const backup = JSON.parse(readFileSync(join(dir, 'backups', 'knowledge', change.id, 'change.json'), 'utf8'));
  assert.equal(backup.action, 'promote');
  assert.equal(backup.files.find((file: { path: string }) => file.path === 'proposals/2026-11-16-deploys.md').after, null);
  assert.match(backup.files.find((file: { path: string }) => file.path === 'proposals/2026-11-16-deploys.md').before, /Tuesdays/);

  // The result passes the knowledge check, and the proposal no longer counts as waiting.
  const report = createKnowledge(knowledge).checkKnowledge({ now: NOW });
  assert.deepEqual(report.problems, []);
  assert.ok(!report.proposals.includes('proposals/2026-11-16-deploys.md'));
  assert.ok(!report.pages.some((path) => path.includes('backups')), 'backups live outside knowledge/');
});

test('promote replaces the page a proposal targets and keeps its index row; undo brings the old page back', (t) => {
  // QA: the interview writes a page update as the whole page with `target:` naming it, but Promote put it next to
  // that page as owner/reviews.md, a duplicate, and Merge appended the whole page to the old one.
  const { read, snapshot, service } = profile(t);
  const before = snapshot();
  const change = service.promoteProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), folder: 'owner' });

  assert.equal(change.page, 'owner/role.md');
  const page = read('owner/role.md')!;
  assert.match(page, /^verified: 2026-11-19$/m);
  assert.match(page, /^description: The owner's role$/m, 'a rewrite keeps the page\'s own description');
  assert.match(page, /Also reviews every PR\.\n$/);
  assert.doesNotMatch(page, /Owns the API/, 'the proposal is the whole page, not an addition');
  assert.doesNotMatch(page, /^target:/m, 'a confirmed page no longer names a target');
  assert.equal(read('owner/reviews.md'), null, 'no duplicate page');
  assert.equal(read('index.md'), before['index.md'], 'the page keeps its one index row');
  assert.match(read('log.md')!, /^- 2026-11-19: replaced `owner\/role\.md` with `proposals\/2026-11-18-reviews\.md`/m);
  assert.equal(read('proposals/2026-11-18-reviews.md'), null);

  service.undoProposalChange(change.id);
  assert.deepEqual(snapshot(), before);
});

test('a targeted proposal promoted into another folder becomes a new page there', (t) => {
  const { read, service } = profile(t);
  const role = read('owner/role.md');
  const change = service.promoteProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), folder: 'ops' });
  assert.equal(change.page, 'ops/reviews.md');
  assert.doesNotMatch(read('ops/reviews.md')!, /^target:/m);
  assert.equal(read('owner/role.md'), role);
  assert.match(read('index.md')!, /`ops\/reviews\.md`/);
});

test('undo restores every file a promotion touched, once', (t) => {
  const { snapshot, service } = profile(t);
  const before = snapshot();
  const change = service.promoteProposal('2026-11-16-deploys.md', { reviewed: shown(service, '2026-11-16-deploys.md'), folder: 'ops' });
  assert.notDeepEqual(snapshot(), before);
  service.undoPromotion(change.id);
  assert.deepEqual(snapshot(), before);
  assert.throws(() => service.undoPromotion(change.id), /already undone/);
});

test('undo refuses when a file changed after the promotion, and changes nothing', (t) => {
  const { write, snapshot, service } = profile(t);
  const change = service.promoteProposal('2026-11-16-deploys.md', { reviewed: shown(service, '2026-11-16-deploys.md'), folder: 'ops' });
  write('ops/deploys.md', 'Edited by hand after promoting.\n');
  const edited = snapshot();
  assert.throws(() => service.undoProposalChange(change.id), /ops\/deploys\.md changed outside Serra/, "a hand edit is reviewed in Pages before anything is undone over it");
  assert.deepEqual(snapshot(), edited);
  assert.throws(() => service.undoProposalChange('../../etc'), /Not a backup ID/);
  assert.throws(() => service.undoProposalChange('nope'), /No backup nope/);
});

test('promote refuses targets outside knowledge/, inside proposals/, onto special files or existing pages', (t) => {
  const { dir, snapshot, service } = profile(t);
  const before = snapshot();
  const promote = (folder: string, name?: string) => () => service.promoteProposal('2026-11-16-deploys.md', { reviewed: shown(service, '2026-11-16-deploys.md'), folder, ...(name ? { name } : {}) });
  assert.throws(promote('../outside'), /inside knowledge\//);
  assert.throws(promote('/tmp'), /inside knowledge\//);
  assert.throws(promote('ops/../../outside'), /inside knowledge\//);
  assert.throws(promote('proposals'), /can't be inside proposals\//);
  assert.throws(promote('ops', '../x.md'), /file name, not a path/);
  assert.throws(promote('ops', 'deploys.txt'), /must be a \.md file/);
  assert.throws(promote('owner', 'role.md'), /already exists\. Merge/);
  assert.throws(promote(''), /Pick a folder/);
  mkdirSync(join(dir, 'elsewhere'));
  symlinkSync(join(dir, 'elsewhere'), join(dir, 'knowledge', 'linked'));
  assert.throws(promote('linked'), /outside knowledge\//, 'a symlinked folder cannot lead out');
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(readdirSync(join(dir, 'elsewhere')), []);
  assert.ok(!existsSync(join(dir, 'backups')), 'a refused promotion writes no backup');
});

test('promote refuses a proposal that would fail the knowledge check or overflow the index', (t) => {
  const { write, read, service } = profile(t);
  write('proposals/2026-11-17-bare.md', 'No header at all.\n');
  assert.throws(() => service.promoteProposal('2026-11-17-bare.md', { reviewed: shown(service, '2026-11-17-bare.md'), folder: 'ops' }), /no header/);
  write('index.md', INDEX + '| row |\n'.repeat(60));
  assert.throws(() => service.promoteProposal('2026-11-16-deploys.md', { reviewed: shown(service, '2026-11-16-deploys.md'), folder: 'ops' }), /cap is 60/);
  assert.notEqual(read('proposals/2026-11-16-deploys.md'), null);
  assert.throws(() => service.promoteProposal('../index.md', { reviewed: shown(service, '../index.md'), folder: 'ops' }), /inside knowledge\//);
});

test('merge replaces the page with the proposal, adds the sources, verifies the page and can be undone', (t) => {
  const { read, snapshot, service } = profile(t);
  const before = snapshot();
  const change = service.mergeProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), into: 'owner/role.md' });
  const merged = read('owner/role.md')!;
  assert.match(merged, /\nAlso reviews every PR\.\n$/);
  assert.doesNotMatch(merged, /Owns the API/, 'the proposal is the whole page: nothing is appended beside the old text');
  assert.doesNotMatch(merged, /^target:/m);
  assert.match(merged, /^verified: 2026-11-19$/m);
  assert.match(merged, /sources:\n {2}- Owner interview, 2026-11-16\n {2}- https:\/\/slack\.test\/archives\/C1\/p2\n---/);
  assert.equal(merged.match(/^---$/gm)?.length, 2, 'one header only');
  assert.equal(read('proposals/2026-11-18-reviews.md'), null);
  assert.equal(read('index.md'), INDEX, 'no new index row');
  assert.match(read('log.md')!, /merged `proposals\/2026-11-18-reviews\.md` into `owner\/role\.md`/);
  service.undoProposalChange(change.id);
  assert.deepEqual(snapshot(), before);
});

test('merge takes the owner\'s edited text, and refuses missing, outside or invalid targets', (t) => {
  const { read, service } = profile(t);
  assert.throws(() => service.mergeProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), into: 'owner/nobody.md' }), /doesn't exist\. Promote/);
  assert.throws(() => service.mergeProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), into: '../profile.json' }), /inside knowledge\//);
  assert.throws(() => service.mergeProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), into: 'index.md' }), /not a page/);
  assert.throws(() => service.mergeProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), into: 'owner/role.md', text: 'no header' }), /no header/);
  const edited = page({ description: 'The owner\'s role', verified: '2026-11-19' }, 'Owns the API and reviews every PR.');
  service.mergeProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), into: 'owner/role.md', text: edited });
  assert.match(read('owner/role.md')!, /\nOwns the API and reviews every PR\.\n$/);
  assert.match(read('owner/role.md')!, /https:\/\/slack\.test\/archives\/C1\/p2/, 'the proposal\'s sources are kept');
});

test('merging a proposal that is not a whole page for the target needs the owner\'s edited page', (t) => {
  const { service } = profile(t);
  assert.throws(() => service.mergeProposal('2026-11-16-deploys.md', { reviewed: shown(service, '2026-11-16-deploys.md'), into: 'owner/role.md' }), /isn't a whole page for owner\/role\.md/);
});

test('discard removes the proposal and undo brings it back', (t) => {
  const { read, service } = profile(t);
  const text = read('proposals/notes.md');
  const change = service.discardProposal('notes.md');
  assert.equal(read('proposals/notes.md'), null);
  assert.equal(read('log.md'), '# Knowledge changes\n', 'a discard is not a knowledge change');
  service.undoProposalChange(change.id);
  assert.equal(read('proposals/notes.md'), text);
});

test('pnpm bot proposals lists and shows, and refuses to approve: that is the owner\'s, in the app', async (t) => {
  const { dir, read } = profile(t);
  const run = async (...args: string[]) => {
    const out: string[] = []; const err: string[] = [];
    const code = await runCli(['proposals', ...args, '--profile', dir], { log: (line) => out.push(line), error: (line) => err.push(line) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const list = await run();
  assert.equal(list.code, 0);
  assert.match(list.out, /^3 proposals waiting:\n {2}2026-11-18-reviews\.md \(changes owner\/role\.md\) - The owner's role/);
  assert.match((await run('show', '2026-11-18-reviews.md')).out, /--- current: knowledge\/owner\/role\.md/);
  for (const action of [['promote', '2026-11-16-deploys.md', '--folder', 'ops'], ['merge', '2026-11-16-deploys.md', '--into', 'owner/role.md'], ['discard', '2026-11-16-deploys.md'], ['undo', 'x']]) {
    const refused = await run(...action);
    assert.equal(refused.code, 1, action[0]);
    assert.match(refused.err, /approved in the Serra app/);
  }
  assert.equal(read('ops/deploys.md'), null);
  assert.notEqual(read('proposals/2026-11-16-deploys.md'), null);
});

// SERRA-61: backup and stamp files are read through a guard.
test('undo of a backup whose change.json is broken says so, and changes no file', (t) => {
  const { dir, service, snapshot } = profile(t);
  const change = service.discardProposal('notes.md');
  const file = join(dir, 'backups', 'knowledge', change.id, 'change.json');
  const before = snapshot();
  for (const text of ['{"id":', JSON.stringify({ ...change, files: undefined }), JSON.stringify({ ...change, files: [{ path: 'proposals/notes.md', before: 7, after: null }] })]) {
    writeFileSync(file, text);
    assert.throws(() => service.undoProposalChange(change.id), new RegExp(`Backup ${change.id} can't be read`));
    assert.deepEqual(snapshot(), before);
  }
});

test('a proposals folder whose .from.json is broken lists its proposals without a source', (t) => {
  const { write, service } = profile(t);
  write('proposals/from-app/2026-11-19-tasks.md', page({ description: 'Tasks' }, 'Tasks run in T3.'));
  write('proposals/from-app/.from.json', JSON.stringify({ who: 'Alex', owner: true, via: 'app' }));
  assert.deepEqual(service.listProposals().find((p) => p.path === 'from-app/2026-11-19-tasks.md')?.from, { who: 'Alex', owner: true, via: 'app' });
  for (const text of ['{', 'null', JSON.stringify({ who: 'Alex', owner: 'yes', via: 'app' }), JSON.stringify({ who: 'Alex', owner: true, via: 'email' })]) {
    write('proposals/from-app/.from.json', text);
    const listed = service.listProposals().find((p) => p.path === 'from-app/2026-11-19-tasks.md');
    assert.ok(listed);
    assert.equal(listed.from, undefined);
  }
});

test('retire moves a page to archive/ without its index row, Undo puts it back, and Restore brings it back later', (t) => {
  const { knowledge, read, service } = profile(t);
  assert.throws(() => service.retirePage('owner/role.md', { reviewed: `${ROLE}edited\n` }), /changed since you looked/);
  assert.equal(read('owner/role.md'), ROLE, 'a refused retire changes nothing');

  const change = service.retirePage('owner/role.md', { reviewed: ROLE });
  assert.equal(read('owner/role.md'), null);
  assert.equal(read('archive/owner/role.md'), ROLE, 'kept word for word');
  assert.doesNotMatch(read('index.md')!, /owner\/role\.md/);
  assert.match(read('log.md')!, /retired `owner\/role\.md` to `archive\/owner\/role\.md`/);
  assert.deepEqual(service.listArchived(), [{ path: 'owner/role.md', description: 'The owner\'s role' }]);
  // An archived page is no page: the bot never lists or reads it, and nothing can be saved or promoted into archive/.
  assert.ok(!createKnowledge(knowledge).listPages({ now: NOW }).some((page) => page.path.startsWith('archive/')));
  assert.throws(() => service.promoteProposal('2026-11-16-deploys.md', { reviewed: shown(service, '2026-11-16-deploys.md'), folder: 'archive' }), /archive/);

  service.undoProposalChange(change.id);
  assert.equal(read('owner/role.md'), ROLE);
  assert.equal(read('archive/owner/role.md'), null);
  assert.equal(read('index.md'), INDEX);

  service.retirePage('owner/role.md', { reviewed: ROLE });
  service.restorePage('owner/role.md');
  assert.equal(read('owner/role.md'), ROLE);
  assert.equal(read('archive/owner/role.md'), null);
  assert.match(read('index.md')!, /\| The owner's role \| `owner\/role\.md` \| The owner's role \|/);
  assert.throws(() => service.restorePage('owner/role.md'), /isn't in the archive/);
});

test('approving a weekly-review rewrite keeps the page\'s own confirmed date; any other approval dates it today', (t) => {
  const { write, read, service } = profile(t);
  write('proposals/from-review/2026-11-19/.from.json', JSON.stringify({ who: 'Weekly review', owner: false, via: 'review' }));
  write('proposals/from-review/2026-11-19/2026-11-19-owner-role.md', page({ description: 'The owner\'s role', target: 'owner/role.md' }, 'Owns the API and the SDKs.'));
  service.promoteProposal('from-review/2026-11-19/2026-11-19-owner-role.md', { reviewed: shown(service, 'from-review/2026-11-19/2026-11-19-owner-role.md'), folder: 'owner' });
  assert.match(read('owner/role.md')!, /^verified: 2026-11-10$/m);
  assert.match(read('owner/role.md')!, /Owns the API and the SDKs\./);

  service.promoteProposal('2026-11-18-reviews.md', { reviewed: shown(service, '2026-11-18-reviews.md'), folder: 'owner' });
  assert.match(read('owner/role.md')!, /^verified: 2026-11-19$/m);
});

const BARE = '---\nverified: no\nsources:\n  - Owner, 2026-11-18\n---\n# Release notes\n\n- One line per change.\n';

test('a note that left out header fields is shown and approved with them filled in, and nothing else added', (t) => {
  const { write, read, service } = profile(t);
  write('proposals/2026-11-18-release-notes.md', BARE);
  const diff = service.readProposal('2026-11-18-release-notes.md');
  assert.deepEqual(diff.filled, [{ key: 'type', value: 'note' }, { key: 'description', value: 'Release notes' }, { key: 'written', value: '2026-11-18' }]);
  assert.equal(diff.proposal.description, 'Release notes');
  assert.equal(read('proposals/2026-11-18-release-notes.md'), BARE, 'reading never rewrites the note');
  const change = service.promoteProposal('2026-11-18-release-notes.md', { reviewed: shown(service, '2026-11-18-release-notes.md'), folder: 'ops' });
  const made = read('ops/release-notes.md')!;
  assert.match(made, /^---\ntype: note\ndescription: Release notes\naudience: owner\nwritten: 2026-11-18\nverified: 2026-11-19\nsources:/, 'a new page stays the owner\'s only');
  assert.match(read('index.md')!, /\| Release notes \| `ops\/release-notes\.md` \| Release notes \|/);
  service.undoProposalChange(change.id);
  assert.equal(read('proposals/2026-11-18-release-notes.md'), BARE, 'undo brings back the note as written');
});

test('a rewrite that left out header fields keeps the page\'s own, and reports none as made up', (t) => {
  const { write, read, service } = profile(t);
  write('proposals/2026-11-18-role.md', '---\nverified: no\ntarget: owner/role.md\nsources:\n  - Owner, 2026-11-18\n---\nOwns the app.\n');
  assert.equal(service.readProposal('2026-11-18-role.md').filled, undefined);
  service.promoteProposal('2026-11-18-role.md', { reviewed: shown(service, '2026-11-18-role.md'), folder: 'owner' });
  assert.match(read('owner/role.md')!, /^type: preference\ndescription: The owner's role\nwritten: 2026-11-16$/m);
});

test('a rewrite keeps the page\'s type and description, and says what the note had instead', (t) => {
  const { write, read, service } = profile(t);
  write('proposals/2026-11-18-role.md', '---\ntype: rule\ndescription: Releases only\nwritten: 2026-11-18\nverified: no\ntarget: owner/role.md\nsources:\n  - Owner, 2026-11-18\n---\nOwns the app.\n');
  const diff = service.readProposal('2026-11-18-role.md');
  assert.deepEqual(diff.kept, [{ key: 'type', value: 'rule' }, { key: 'description', value: 'Releases only' }]);
  assert.equal(diff.proposal.description, "The owner's role");
  service.promoteProposal('2026-11-18-role.md', { reviewed: shown(service, '2026-11-18-role.md'), folder: 'owner' });
  assert.match(read('owner/role.md')!, /^type: preference\ndescription: The owner's role\n/m);
  assert.match(read('owner/role.md')!, /Owns the app\./);
});

test('a rewrite may still make a page off-limits, and the weekly review may rename it', () => {
  const current = '---\ntype: preference\ndescription: Releases\n---\nOld.\n';
  const rewrite = noted('New.', ['type: offlimits', 'description: Everything', 'written: 2026-11-18', 'verified: no']);
  const limit = completeHeader(rewrite, { path: '2026-11-18-rule.md', written: '2026-11-18', current });
  assert.equal(frontmatter(limit.text)!.get('type'), 'offlimits');
  assert.equal(frontmatter(limit.text)!.get('description'), 'Releases');
  const review = completeHeader(rewrite, { path: '2026-11-18-rule.md', written: '2026-11-18', current, rewritesFields: true });
  assert.deepEqual([review.text, review.kept], [rewrite, []]);
});

test('a merge into a page at the top of knowledge/ keeps that page\'s fields too', (t) => {
  const { write, read, service } = profile(t);
  write('style.md', '---\ntype: voice\ndescription: How replies read\nwritten: 2026-11-16\nverified: no\nsources:\n  - Owner, 2026-11-16\n---\nShort.\n');
  write('proposals/2026-11-18-style.md', '---\ntype: rule\ndescription: Greetings\nwritten: 2026-11-18\nverified: no\ntarget: style.md\nsources:\n  - Owner, 2026-11-18\n---\nShort, no greeting.\n');
  service.mergeProposal('2026-11-18-style.md', { into: 'style.md', reviewed: { ...shown(service, '2026-11-18-style.md'), path: 'style.md' } });
  assert.match(read('style.md')!, /^type: voice\ndescription: How replies read\n/m);
});

test('filling never invents a source or a header, and a changed note is still refused', (t) => {
  const { write, service } = profile(t);
  write('proposals/2026-11-18-unsourced.md', '---\nverified: no\n---\nA rule.\n');
  assert.throws(() => service.promoteProposal('2026-11-18-unsourced.md', { reviewed: shown(service, '2026-11-18-unsourced.md'), folder: 'ops' }), /missing `sources`/);
  write('proposals/2026-11-18-release-notes.md', BARE);
  const reviewed = shown(service, '2026-11-18-release-notes.md');
  write('proposals/2026-11-18-release-notes.md', BARE.replace('One line', 'Two lines'));
  assert.throws(() => service.promoteProposal('2026-11-18-release-notes.md', { reviewed, folder: 'ops' }), /changed since you reviewed/);
});

const noted = (body: string, header: string[] = []): string => ['---', ...header, 'sources:', '  - Owner, 2026-11-18', '---', body, ''].join('\n');
const fill = (text: string, path = '2026-11-18-rule.md') => completeHeader(text, { path, written: '2026-11-18', current: null });
const description = (body: string): string => frontmatter(fill(noted(body)).text)!.get('description')!;

test('a made-up description is the note\'s first line, not a later heading or code', () => {
  assert.equal(description('Never deploy on Fridays.\n\n## Why\n\nBecause.'), 'Never deploy on Fridays.');
  assert.equal(description('```sh\n# install deps\n```\nDelete build/*.log only.'), 'Delete build/*.log only.');
  assert.equal(description(`Runbook: https://example.test/${'a'.repeat(120)}`), `Runbook: https://example.test/${'a'.repeat(70)}…`);
  assert.equal(description(`${'a'.repeat(99)}😀 more`), `${'a'.repeat(99)}😀…`);
  assert.equal(frontmatter(fill(noted('Rule.', ['description:', 'written:'])).text)!.get('written'), '2026-11-18', 'a blank field is a missing one');
});

test('a note that reads like an off-limits rule is not filed as an ordinary page, and its rules stay out of the index', () => {
  const limit = fill(noted('Never discuss the Acme layoffs.'));
  assert.equal(frontmatter(limit.text)!.get('type'), undefined, 'refused until someone picks a type');
  assert.equal(frontmatter(limit.text)!.get('description'), 'Off-limits rules');
  const typed = fill(noted('Anything about Falcon.', ['type: offlimits', 'audience: team']));
  assert.equal(frontmatter(typed.text)!.get('description'), 'Off-limits rules');
});

const addition = (header: string[]): string => ['---', 'type: preference', 'description: The owner\'s role', 'written: 2026-11-18', 'verified: no', ...header, 'sources:', '  - Owner, 2026-11-18', '---', 'Owns the API. No releases on Friday.', ''].join('\n');

test('a rule about something new widens the page\'s description and index row once approved, and undo takes it back', (t) => {
  const { write, read, snapshot, service } = profile(t);
  write('proposals/2026-11-18-friday.md', addition(['target: owner/role.md', 'also: release days.']));
  const before = { index: read('index.md'), page: read('owner/role.md') };
  const diff = service.readProposal('2026-11-18-friday.md');
  assert.deepEqual(diff.also, { topic: 'release days', added: true });
  assert.match(diff.proposed, /^description: The owner's role; release days$/m);
  assert.doesNotMatch(diff.proposed, /^also:/m);
  const change = service.promoteProposal('2026-11-18-friday.md', { reviewed: shown(service, '2026-11-18-friday.md'), folder: 'owner' });
  assert.match(read('owner/role.md')!, /^description: The owner's role; release days$/m);
  assert.match(read('index.md')!, /\| who owns what; release days \| `owner\/role\.md` \| The owner's role \|/);
  service.undoProposalChange(change.id);
  assert.deepEqual({ index: read('index.md'), page: read('owner/role.md') }, before);
  assert.ok(snapshot());
});

test('a description too long to widen is left alone and said so, and off-limits words never reach the index', () => {
  const current = `---\ntype: preference\ndescription: ${'a'.repeat(190)}\n---\nOld.\n`;
  const full = completeHeader(addition(['also: release days']), { path: 'n.md', written: '2026-11-18', current });
  assert.deepEqual(full.also, { topic: 'release days', added: false });
  assert.doesNotMatch(full.text, /release days$/m);
  const limit = completeHeader(addition(['also: never discuss the layoffs']), { path: 'n.md', written: '2026-11-18', current: '---\ndescription: Role\n---\nOld.\n' });
  assert.equal(limit.also, undefined);
  assert.doesNotMatch(limit.text, /layoffs/);
});

test('a target dressed up with folders or quotes finds its page; one that names no page is said so', (t) => {
  const { write, knowledge, service } = profile(t);
  for (const [name, target] of [['a', 'knowledge/owner/role.md'], ['b', '`owner/role.md`'], ['c', join(knowledge, 'owner/role.md')]]) {
    write(`proposals/2026-11-18-${name}.md`, addition([`target: ${target}`]));
    assert.equal(service.readProposal(`2026-11-18-${name}.md`).proposal.target, 'owner/role.md', target);
  }
  for (const target of ['role', 'ops/role.md', '../role.md']) {
    write('proposals/2026-11-18-lost.md', addition([`target: ${target}`]));
    const { proposal } = service.readProposal('2026-11-18-lost.md');
    assert.deepEqual([proposal.target, proposal.missingTarget], [null, target]);
  }
  write('proposals/2026-11-18-new.md', addition(['target: ops/releases.md']));
  assert.equal(service.readProposal('2026-11-18-new.md').proposal.missingTarget, undefined, 'a new page may name where it goes');
});

test('only the page\'s own index row is widened, and an off-limits page known by its name never is', () => {
  const index = '| `w/rel.md` | releases |\n| hotfix \\| patch | `w/hot.md` | see `w/rel.md` too |\n| releases | `w/rel.md` | the steps |';
  assert.equal(widenIndexRow(index, 'w/rel.md', 'freezes'), index.replace('| releases | `', '| releases; freezes | `').replace('| `w/rel.md` | releases |', '| `w/rel.md` | releases; freezes |'));
  assert.equal(widenIndexRow('| `w/rel.md` | releases |', 'w/rel.md', 'freezes'), '| `w/rel.md` | releases; freezes |');
  const secret = completeHeader(addition(['also: the `ops/pay.md` days']), { path: 'n.md', page: 'owner/off-limits.md', written: '2026-11-18', current: '---\ntype: rule\ndescription: Role\n---\nOld.\n' });
  assert.equal(secret.also, undefined);
  const plain = completeHeader(addition(['also: the `ops/pay.md` days']), { path: 'n.md', written: '2026-11-18', current: '---\ndescription: Role\n---\nOld.\n' });
  assert.equal(plain.also?.topic, 'the ops/pay.md days');
});

test('a merge the owner turns off-limits adds nothing to the index', (t) => {
  const { write, read, service } = profile(t);
  write('proposals/2026-11-18-friday.md', addition(['target: owner/role.md', 'also: release days']));
  const index = read('index.md');
  const reviewed = shown(service, '2026-11-18-friday.md');
  service.mergeProposal('2026-11-18-friday.md', { into: 'owner/role.md', reviewed, text: reviewed.proposal.replace('type: preference', 'type: offlimits') });
  assert.equal(read('index.md'), index);
});

test('approving one of two notes for a page keeps its added bullet in the other', (t) => {
  const { write, read, service } = profile(t);
  const rewrite = (body: string) => page({ description: 'The owner\'s role', target: 'owner/role.md' }, body);
  write('owner/role.md', page({ description: 'The owner\'s role', verified: '2026-11-10' }, '- Owns the API.'));
  write('proposals/2026-11-18-a.md', rewrite('- Owns the API.\n- Ships on Tuesday.'));
  write('proposals/2026-11-18-b.md', rewrite('- Owns the API.\n- Reviews every PR.'));
  assert.equal(service.readProposal('2026-11-18-b.md').since, undefined);
  service.promoteProposal('2026-11-18-a.md', { reviewed: shown(service, '2026-11-18-a.md'), folder: 'owner' });
  assert.deepEqual(service.readProposal('2026-11-18-b.md').since, { added: ['- Ships on Tuesday.'], removed: [], applied: true });
  service.promoteProposal('2026-11-18-b.md', { reviewed: shown(service, '2026-11-18-b.md'), folder: 'owner' });
  assert.match(read('owner/role.md')!, /- Owns the API\.\n- Reviews every PR\.\n- Ships on Tuesday\.\n$/);
});

test('a rule replaced since is never merged by itself: the note stays as written and says what it would undo', (t) => {
  const { write, service } = profile(t);
  const rewrite = (body: string) => page({ description: 'x', target: 'owner/role.md' }, body);
  write('owner/role.md', page({ description: 'x' }, '- Ships on Monday.'));
  write('proposals/2026-11-18-a.md', rewrite('- Ships on Tuesday.\n\n## Replaced\n\n- Ships on Monday. (until 2026-11-18)'));
  write('proposals/2026-11-18-b.md', rewrite('- Ships on Monday.\n- Reviews every PR.'));
  const before = service.readProposal('2026-11-18-b.md').proposed;
  service.promoteProposal('2026-11-18-a.md', { reviewed: shown(service, '2026-11-18-a.md'), folder: 'owner' });
  const diff = service.readProposal('2026-11-18-b.md');
  assert.equal(diff.proposed, before);
  assert.deepEqual(diff.since, { added: ['- Ships on Tuesday.', '- Ships on Monday. (until 2026-11-18)'], removed: ['- Ships on Monday.'], applied: false });
});

test('an approval that was undone carries nothing into the note still waiting', (t) => {
  const { write, service } = profile(t);
  write('owner/role.md', page({ description: 'x' }, '- Owns the API.'));
  write('proposals/2026-11-18-a.md', page({ description: 'x', target: 'owner/role.md' }, '- Owns the API.\n- Also the SDKs.'));
  write('proposals/2026-11-18-b.md', page({ description: 'x', target: 'owner/role.md' }, '- Owns the API.\n- Also the docs.'));
  const before = service.readProposal('2026-11-18-b.md').proposed;
  const change = service.promoteProposal('2026-11-18-a.md', { reviewed: shown(service, '2026-11-18-a.md'), folder: 'owner' });
  assert.match(service.readProposal('2026-11-18-b.md').proposed, /Also the SDKs\./);
  service.undoProposalChange(change.id);
  assert.equal(service.readProposal('2026-11-18-b.md').proposed, before);
});

test('a newer rule goes under its heading; a rewritten or later note is left as written', (t) => {
  const { write, service } = profile(t);
  const rewrite = (body: string) => page({ description: 'The owner\'s role', target: 'owner/role.md' }, body);
  write('owner/role.md', page({ description: 'The owner\'s role' }, '## Deploys\n\n- Monday.\n\n## Reviews\n\n- One.'));
  write('proposals/2026-11-18-a.md', rewrite('## Deploys\n\n- Monday.\n- Freeze in December.\n\n## Reviews\n\n- One.'));
  write('proposals/2026-11-18-b.md', rewrite('## Deploys\n\n- Monday.\n\n## Reviews\n\n- One.\n- Two.'));
  service.promoteProposal('2026-11-18-a.md', { reviewed: shown(service, '2026-11-18-a.md'), folder: 'owner' });
  assert.match(service.readProposal('2026-11-18-b.md').proposed, /- Monday\.\n- Freeze in December\.\n\n## Reviews\n\n- One\.\n- Two\./);
  // The worker writes the note again: it is the worker's text now, and nothing is added to it.
  write('proposals/2026-11-18-b.md', rewrite('## Deploys\n\n- Monday.\n\n## Reviews\n\n- Two.'));
  assert.equal(service.readProposal('2026-11-18-b.md').since, undefined);
});

test('a page with code or tables is never merged line by line, only warned about', (t) => {
  const { write, service } = profile(t);
  const rewrite = (body: string) => page({ description: 'The owner\'s role', target: 'owner/role.md' }, body);
  write('owner/role.md', page({ description: 'The owner\'s role' }, 'Run:\n\n```\nfoo\n```'));
  write('proposals/2026-11-18-a.md', rewrite('Run:\n\n```\nfoo\n```\n\n- Ask first.'));
  write('proposals/2026-11-18-b.md', rewrite('Run:\n\n```\nfoo --fast\n```'));
  const before = service.readProposal('2026-11-18-b.md').proposed;
  service.promoteProposal('2026-11-18-a.md', { reviewed: shown(service, '2026-11-18-a.md'), folder: 'owner' });
  const diff = service.readProposal('2026-11-18-b.md');
  assert.equal(diff.proposed, before);
  assert.deepEqual([diff.since?.applied, diff.since?.added], [false, ['- Ask first.']]);
});
