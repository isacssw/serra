// Search over a worker's knowledge snapshot, for briefs that carry a small kernel instead of the whole index
// (docs/knowledge-search.md): one SQLite FTS5 table in memory per call.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rowMarks, rowPage } from './knowledge-health.ts';
import { ARCHIVE_DIR, frontmatter, NOT_PAGES, PROPOSALS_DIR } from './knowledge-rules.ts';

/** One page a search found: its best section and what the worker needs to weigh it. */
export interface NoteHit {
  page: string;
  description: string;
  written: string;
  verified: string;
  /** The index row's marks for this page, like `draft: not confirmed`. Empty when it has none. */
  marks: string;
  section: string;
}

/** Pages a search returns, best first. */
const MAX_PAGES = 8;
/** How much of each hit's section is shown: the first three get more room. */
const LONG_HIT = 900;
const SHORT_HIT = 300;
const LONG_HITS = 3;

/** Words that match nearly every page: left out of the query, since a whole chat message is often the query. */
const STOP_WORDS = new Set(('a about after all also an and any are as at be been but by can could did do does for from get got had has have '
  + 'he her him his how i if in into is it its just me my no not now of on or our out please she so some than that the their them '
  + 'then there these they this to up us was we were what when where which who why will with would you your').split(' '));

/** The pages in a snapshot folder: markdown files outside `proposals/` and `archive/`, never the index or log. */
const notePages = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((path) => path.endsWith('.md') && !NOT_PAGES.has(path) && !path.startsWith(`${PROPOSALS_DIR}/`) && !path.startsWith(`${ARCHIVE_DIR}/`)
      && !path.split('/').some((part) => part.startsWith('.')))
    .sort();

/** Each page's marks from the snapshot's own index rows. */
const indexMarks = (dir: string): Map<string, string> => {
  let index = '';
  try { index = readFileSync(join(dir, 'index.md'), 'utf8'); } catch { return new Map(); }
  return new Map(index.split('\n').flatMap((line) => {
    const page = rowPage(line);
    const marks = rowMarks(line);
    return page && marks ? [[page, marks] as const] : [];
  }));
};

/** The words a query is made of, without stop words. */
const queryWords = (query: string): string[] =>
  [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter((word) => word.length > 1 && !STOP_WORDS.has(word));

const sections = (body: string): string[] => body.split(/\n(?=#{1,3} )/).map((part) => part.trim()).filter(Boolean);

/** The pages under `dir` that best match `query`, one hit per page with its best section. */
export const searchNotes = (dir: string, query: string, limit = MAX_PAGES): NoteHit[] => {
  const words = queryWords(query);
  if (!words.length) return [];
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE VIRTUAL TABLE notes USING fts5(page UNINDEXED, head, body, tokenize='porter unicode61')");
    const insert = db.prepare('INSERT INTO notes (page, head, body) VALUES (?, ?, ?)');
    const pages = new Map<string, Omit<NoteHit, 'section' | 'marks'>>();
    for (const page of notePages(dir)) {
      const text = readFileSync(join(dir, page), 'utf8');
      const fields = frontmatter(text);
      const description = fields?.get('description')?.trim() ?? '';
      pages.set(page, { page, description, written: fields?.get('written')?.trim() ?? '', verified: fields?.get('verified')?.trim() ?? '' });
      const head = `${page.replace(/[/_.-]/g, ' ')} ${description}`;
      for (const section of sections(text.replace(/^---\n[\s\S]*?\n---\n/, ''))) insert.run(page, head, section);
    }
    const match = words.map((word) => `"${word.replaceAll('"', '')}"`).join(' OR ');
    // bm25 weights: page (unindexed) 0, the path and description 2, the section's text 1. Lower is better.
    const rows = db.prepare('SELECT page, body FROM notes WHERE notes MATCH ? ORDER BY bm25(notes, 0.0, 2.0, 1.0) LIMIT 400').all(match)
      .flatMap(({ page, body }) => (typeof page === 'string' && typeof body === 'string' ? [{ page, body }] : []));
    const marks = indexMarks(dir);
    const hits: NoteHit[] = [];
    for (const row of rows) {
      if (hits.some((hit) => hit.page === row.page)) continue;
      hits.push({ ...pages.get(row.page)!, marks: marks.get(row.page) ?? '', section: row.body });
      if (hits.length === limit) break;
    }
    return hits;
  } finally {
    db.close();
  }
};

/** A hit's first line: the page, what it is for, its dates and marks. */
const hitHeader = (hit: NoteHit): string => {
  const about = [hit.written && `written ${hit.written}`, hit.verified && `verified ${hit.verified}`, hit.marks].filter(Boolean).join('; ');
  return `[${hit.page}]${hit.description ? ` ${hit.description}` : ''}${about ? ` (${about})` : ''}`;
};

const clip = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars).trimEnd()} …` : text);

/** Hits as the worker reads them: the first three with more of their section, the rest shorter. */
const formatHits = (hits: NoteHit[]): string =>
  hits.map((hit, index) => `${hitHeader(hit)}\n${clip(hit.section, index < LONG_HITS ? LONG_HIT : SHORT_HIT)}`).join('\n\n');

/** `search` as the worker's command prints it. */
export const searchText = (dir: string, query: string): string => {
  if (!queryWords(query).length) return 'Give some words to search for.';
  const hits = searchNotes(dir, query);
  return hits.length ? formatHits(hits) : 'Nothing matched. Try other words.';
};

/** One whole page, by the name a search printed. Only pages in the snapshot: never a path that leaves it. */
export const readText = (dir: string, page: string): string => {
  const wanted = page.trim().replace(/^\[|\]$/g, '');
  return notePages(dir).includes(wanted) ? readFileSync(join(dir, wanted), 'utf8') : `No page ${wanted}. Search first, and use a page name it printed.`;
};

/**
 * What a kernel brief shows up front: the hits for the request itself, the same search the worker gets, cut to
 * `budget` characters at whole hits (the first one always).
 */
export const kernelSnippets = (dir: string, request: string, budget = 1600): string => {
  const hits = searchNotes(dir, request, LONG_HITS).map((hit) => `${hitHeader(hit)}\n${clip(hit.section, LONG_HIT)}`);
  const kept: string[] = [];
  let used = 0;
  for (const hit of hits) {
    if (kept.length && used + hit.length > budget) break;
    kept.push(hit);
    used += hit.length;
  }
  return kept.join('\n\n');
};
