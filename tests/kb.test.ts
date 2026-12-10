import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { notesServerReply } from '../src/commands/kb.ts';
import { kernelSnippets, readText, searchNotes, searchText } from '../src/kb.ts';

const page = (description: string, body: string, verified = '2026-11-02'): string =>
  `---\ntype: product\ndescription: ${description}\naudience: team\nwritten: 2026-11-01\nverified: ${verified}\nsources:\n  - notes\n---\n${body}\n`;

/** A snapshot like the ones workers read: the owner team's pages beside other teams' look-alikes, and an index. */
const snapshot = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-kb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'index.md': '| When | Page | What |\n|---|---|---|\n| limits | `product/rate-limits.md` | API rate limits |\n| sandbox | `product/sandbox.md` | Sandbox (draft: not confirmed) |\n',
    'product/rate-limits.md': page('Payments API rate limits', '# Payments API rate limits\n\n- 100 requests per second per merchant, burst 200.\n- Increases are approved by Robin after a load test.'),
    'teams/payouts/rate-limits.md': page('Payouts API rate limits', '# Payouts API rate limits\n\n- The Payouts API allows 40 requests per second per merchant, burst 60.'),
    'teams/risk/throttling.md': page('Risk scoring throttles', '# Throttles\n\n- Risk scoring calls are throttled to 10 per second.'),
    'product/sandbox.md': page('The sandbox environment', '# Sandbox\n\n- Sandbox resets every Sunday at 02:00 UTC.', 'no'),
    'workflows/failover.md': page('Ledger database failover', `# Ledger failover\n\n${Array.from({ length: 30 }, (_, i) => `- Step ${i + 1}: check dashboard ${i + 1}.`).join('\n')}\n\n## Before promoting the replica\n\n- Freeze settlement batches with \`ledgerctl batch freeze\`.`),
    'proposals/robin/new.md': page('A proposal', '- Rate limits are 500 per second now.'),
    'archive/product/old-limits.md': page('Retired rate limits', '- Rate limits were 20 per second.'),
    'product/folder.md/inside.txt': 'not a page',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
};

test('search finds the owner team page first, one hit per page, with its dates', (t) => {
  const dir = snapshot(t);
  const hits = searchNotes(dir, 'What is the payments API rate limit per merchant?');
  assert.equal(hits[0]?.page, 'product/rate-limits.md');
  assert.equal(new Set(hits.map((hit) => hit.page)).size, hits.length);
  assert.ok(!hits.some((hit) => hit.page.startsWith('proposals/')), 'proposals are never knowledge');
  assert.match(searchText(dir, 'payments rate limit'), /^\[product\/rate-limits\.md\] Payments API rate limits \(written 2026-11-01; verified 2026-11-02\)\n# Payments API rate limits/);
});

test('search returns the section that matches, not the start of a long page', (t) => {
  const dir = snapshot(t);
  const [hit] = searchNotes(dir, 'promoting the replica settlement');
  assert.equal(hit?.page, 'workflows/failover.md');
  assert.match(hit!.section, /ledgerctl batch freeze/);
});

test('a hit carries the index row marks, so a draft still reads as a draft', (t) => {
  const dir = snapshot(t);
  assert.match(searchText(dir, 'sandbox resets'), /\[product\/sandbox\.md\] The sandbox environment \(written 2026-11-01; verified no; draft: not confirmed\)/);
});

test('a query of only common words asks for words instead of matching every page', (t) => {
  const dir = snapshot(t);
  assert.equal(searchText(dir, 'what is the'), 'Give some words to search for.');
  assert.equal(searchText(dir, 'kubernetes'), 'Nothing matched. Try other words.');
});

test('read opens only pages in the snapshot', (t) => {
  const dir = snapshot(t);
  assert.match(readText(dir, '[product/rate-limits.md]'), /burst 200/);
  for (const outside of ['../secrets.json', '/etc/passwd', 'index.md', 'proposals/robin/new.md']) {
    assert.match(readText(dir, outside), /^No page /, outside);
  }
});

test('the kernel shows the closest hits for the request within its budget', (t) => {
  const dir = snapshot(t);
  const kernel = kernelSnippets(dir, 'who approves a payments rate limit increase?', 400);
  assert.match(kernel, /^\[product\/rate-limits\.md\]/);
  assert.ok(kernel.length <= 400 || !kernel.includes('\n\n['), 'past the budget only the first hit stays');
  assert.equal(kernelSnippets(dir, 'hello there'), '');
});

test('the notes MCP server lists two read-only tools and answers them from the snapshot', (t) => {
  const dir = snapshot(t);
  const listed = notesServerReply(dir, { jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
  assert.deepEqual(listed.result.tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]), [['kb_search', true], ['kb_read', true]]);
  const read = notesServerReply(dir, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'kb_read', arguments: { page: '../../etc/passwd' } } }) as { result: { content: { text: string }[] } };
  assert.match(read.result.content[0]!.text, /^No page /);
  assert.equal(notesServerReply(dir, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  rmSync(dir, { recursive: true });
  const failed = notesServerReply(dir, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'kb_search', arguments: { query: 'limits' } } });
  assert.deepEqual([failed?.id, (failed?.result as { isError?: boolean } | undefined)?.isError], [3, true], 'a call that fails answers that call');
});

test('search and read never see retired pages or a folder named like a page', (t) => {
  const dir = snapshot(t);
  assert.doesNotMatch(searchText(dir, 'rate limits per second'), /archive\//);
  assert.match(readText(dir, 'archive/product/old-limits.md'), /^No page /);
  assert.match(readText(dir, 'product/folder.md'), /^No page /);
});

test('pnpm bot kb mcp speaks JSON-RPC over stdio', async (t) => {
  const dir = snapshot(t);
  const child = spawn(process.execPath, [join(import.meta.dirname, '../src/manage.ts'), 'kb', 'mcp', dir], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk; });
  child.stdin.end([
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    '',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'kb_search', arguments: { query: 'payouts burst' } } }),
    '{not json',
  ].join('\n') + '\n');
  await new Promise((done) => child.on('close', done));
  const replies = out.trim().split('\n').map((line) => JSON.parse(line) as { id: number; result: { serverInfo?: { name: string }; content?: { text: string }[] } });
  assert.equal(replies[0]?.result.serverInfo?.name, 'notes');
  assert.match(replies[1]!.result.content![0]!.text, /^\[teams\/payouts\/rate-limits\.md\]/);
  assert.deepEqual(replies.map((reply) => reply.id), [1, 2], 'a blank or broken line gets no reply');
});
