// Knowledge from outside a chat (docs/cli.md): searching the approved pages, and suggesting a page. A suggestion is a
// proposal under `knowledge/proposals/from-cli/`, written `verified: no`, so it waits in the app's Proposals queue like
// a worker's and only becomes knowledge once the owner approves it there. Nothing here writes outside `proposals/`.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './lib/atomic.ts';
import { PROPOSALS_DIR } from './knowledge-rules.ts';
import type { KnowledgePage } from './contracts.ts';

/** Where suggestions from the `serra` command wait. */
export const CLI_PROPOSALS_FOLDER = 'from-cli';

/** The page types a suggestion may have, as `knowledge/README.md` and the brief name them. */
export const SUGGESTION_TYPES = ['preference', 'rule', 'decision', 'voice', 'person', 'reference'] as const;
export type SuggestionType = typeof SUGGESTION_TYPES[number];

export interface Suggestion {
  /** The page's title, its first `# ` heading. */
  title: string;
  /** The page's words, without a header. */
  body: string;
  /** One sentence saying when the page matters. */
  description: string;
  type: SuggestionType;
  /** An existing page it replaces or extends, relative to `knowledge/`, like `owner/role.md`. */
  target?: string;
}

/** One page that matches a search: its path, what it is about, and up to three matching lines. */
export interface SearchHit { path: string; title: string | null; description: string | null; lines: string[] }

const MAX_TITLE = 120;
const MAX_BODY = 20_000;
const MAX_DESCRIPTION = 300;

const oneLine = (value: unknown, what: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${what} is missing.`);
  const text = value.trim();
  if (/[\r\n]/.test(text)) throw new Error(`${what} must be one line.`);
  if (text.length > max) throw new Error(`${what} is longer than ${max} characters.`);
  return text;
};

/** A checked suggestion from untrusted input, or an error that says what to fix. */
export const parseSuggestion = (value: unknown): Suggestion => {
  if (typeof value !== 'object' || value === null) throw new Error('Give the suggestion a title, a description and its text.');
  const input = value as Record<string, unknown>;
  const title = oneLine(input.title, 'The title', MAX_TITLE);
  const description = oneLine(input.description, 'The description', MAX_DESCRIPTION);
  if (typeof input.body !== 'string' || !input.body.trim()) throw new Error('The suggestion’s text is missing.');
  const body = input.body.trim();
  if (body.length > MAX_BODY) throw new Error(`The suggestion’s text is longer than ${MAX_BODY} characters.`);
  if (/^---\s*$/m.test(body)) throw new Error('Leave the header out of the text: Serra writes it.');
  const type = input.type ?? 'preference';
  if (!SUGGESTION_TYPES.some((each) => each === type)) throw new Error(`The type must be one of: ${SUGGESTION_TYPES.join(', ')}.`);
  let target: string | undefined;
  if (input.target !== undefined && input.target !== null && input.target !== '') {
    target = oneLine(input.target, 'The target page', 200);
    if (!/^[\w-]+(?:\/[\w.-]+)*\.md$/.test(target) || target.split('/').includes('..') || target.startsWith(`${PROPOSALS_DIR}/`)) {
      throw new Error('The target page is a path under knowledge/, like owner/role.md.');
    }
  }
  return { title, body, description, type: type as SuggestionType, ...(target ? { target } : {}) };
};

/** The file name part for a title: lower case words joined by `-`. */
const slug = (title: string): string =>
  title.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 60) || 'suggestion';

/**
 * Writes the suggestion as a proposal and returns its ID (its path under `knowledge/proposals/`). Never replaces a
 * proposal: a second one with the same title on the same day gets `-2`, `-3`, ...
 */
export const writeSuggestion = (knowledgeDir: string, suggestion: Suggestion, now: Date = new Date()): string => {
  const today = now.toISOString().slice(0, 10);
  const folder = join(knowledgeDir, PROPOSALS_DIR, CLI_PROPOSALS_FOLDER);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const base = `${today}-${slug(suggestion.title)}`;
  let name = `${base}.md`;
  for (let n = 2; existsSync(join(folder, name)); n++) name = `${base}-${n}.md`;
  const header = [
    '---',
    `type: ${suggestion.type}`,
    `description: ${suggestion.description}`,
    ...(suggestion.target ? [`target: ${suggestion.target}`] : []),
    `written: ${today}`,
    'verified: no',
    'sources:',
    `  - Suggested with the serra command, ${today}`,
    '---',
  ].join('\n');
  writeFileAtomic(join(folder, name), `${header}\n\n# ${suggestion.title}\n\n${suggestion.body}\n`);
  return `${CLI_PROPOSALS_FOLDER}/${name}`;
};

/**
 * Pages whose path, title, description or text hold every word of `query` (any case), best first: more words in the
 * title or description, then more matching lines. `read` gives a page's text.
 */
export const searchPages = (pages: readonly KnowledgePage[], query: string, read: (path: string) => string, limit = 20): SearchHit[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new Error('Say what to search for.');
  const hits: (SearchHit & { score: number })[] = [];
  for (const page of pages) {
    let text: string;
    try { text = read(page.path); } catch { continue; }
    const haystack = `${page.path}\n${text}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const about = `${page.title ?? ''} ${page.description ?? ''}`.toLowerCase();
    const body = text.split('\n').filter((line) => line.trim() && !/^(---|\w+:|\s+- )/.test(line));
    const lines = body.filter((line) => words.some((word) => line.toLowerCase().includes(word))).map((line) => line.trim().slice(0, 200));
    hits.push({
      path: page.path, title: page.title ?? null, description: page.description ?? null, lines: lines.slice(0, 3),
      score: words.filter((word) => about.includes(word)).length * 10 + lines.length,
    });
  }
  return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit).map(({ score: _score, ...hit }) => hit);
};

