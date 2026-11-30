// The rules a knowledge page must follow, as pure functions with no Node imports. The service (`knowledge.ts`), the
// proposals queue, `pnpm knowledge` and the app's page editor all use these, so the editor blocks a save with exactly
// the message the service would refuse it with.
import type { PageBadge, ProposalSource } from './contracts.ts';

/** The index rides in every brief, so its size is a cost every job pays. */
export const INDEX_MAX_LINES = 60;
export const PAGE_MAX_LINES = 120;
export const PROPOSALS_DIR = 'proposals';
/** Where retired pages go: kept for history and undo, never indexed, checked or read by a worker. */
export const ARCHIVE_DIR = 'archive';
/** An off-limits page rides in every brief whole, so it has its own cap. */
export const OFFLIMITS_MAX_CHARS = 1500;
/** Files in `knowledge/` that are not pages. */
export const NOT_PAGES = new Set(['README.md', 'index.md', 'log.md']);
const REQUIRED_KEYS = ['type', 'description', 'written', 'verified', 'sources'];
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The owner should look at a page again after this long, since the code it describes moves. */
export const STALE_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export const lineCount = (text: string): number => text.trimEnd().split('\n').length;

/** The `key: value` lines of a page's header, or null when the page has no header. */
export const frontmatter = (text: string): Map<string, string> | null => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match?.[1]) return null;
  const fields = new Map<string, string>();
  for (const line of match[1].split('\n')) {
    const field = /^([a-z]+):\s*(.*)$/.exec(line);
    if (field?.[1]) fields.set(field[1], field[2] ?? '');
  }
  return fields;
};

/** Whether a page holds off-limits rules: its `type`, or its file name. */
export const isOfflimits = (page: string, fields: Map<string, string> | null): boolean =>
  fields?.get('type')?.trim() === 'offlimits' || /off-?limits/.test(page.split('/').pop() ?? '');

/** The text of a page without its header, as About me uses it. */
export const pageBody = (text: string): string => text.replace(/^---\n[\s\S]*?\n---\n/, '').trim();

/**
 * Why a change would take all off-limits pages together over their budget, or null. `pages` is every page's text
 * after the change. They ride in every brief, first and never cut, so the budget is for all of them, not each.
 */
export const offlimitsBudgetProblem = (pages: { path: string; text: string }[]): string | null => {
  const total = pages.filter(({ path, text }) => isOfflimits(path, frontmatter(text))).reduce((sum, { text }) => sum + pageBody(text).length, 0);
  return total > OFFLIMITS_MAX_CHARS
    ? `Off-limits pages come to ${total} characters together. They go into every brief, so keep them under ${OFFLIMITS_MAX_CHARS} in all.`
    : null;
};

/** Header and line-cap problems of one page, the rules `pnpm knowledge` fails on. */
export const pageProblems = (page: string, text: string, fields: Map<string, string> | null): string[] => {
  if (!fields) return [`${page}: no header. See README.md for the page format.`];
  const header = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  const keys = header.split('\n').flatMap((line) => /^([a-z]+):/.exec(line)?.[1] ?? []);
  const repeated = [...new Set(keys.filter((key, at) => keys.indexOf(key) !== at))];
  const duplicates = repeated.map((key) => `${page}: the header has \`${key}\` more than once; keep one.`);
  const problems = [...duplicates, ...REQUIRED_KEYS.filter((key) => !fields.has(key)).map((key) => `${page}: header is missing \`${key}\`.`)];
  const written = fields.get('written');
  if (written !== undefined && !DATE.test(written)) problems.push(`${page}: \`written\` must be a date like 2026-11-16.`);
  const verified = fields.get('verified');
  if (verified !== undefined && verified !== 'no' && !DATE.test(verified)) {
    problems.push(`${page}: \`verified\` must be \`no\` or the date the owner checked it.`);
  }
  const lines = lineCount(text);
  if (lines > PAGE_MAX_LINES) problems.push(`${page}: ${lines} lines. The cap is ${PAGE_MAX_LINES}; split the page.`);
  // Off-limits rules ride in every brief, so they're never cut for size: a page of them has its own, smaller cap.
  if (isOfflimits(page, fields)) {
    const body = text.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
    if (body.length > OFFLIMITS_MAX_CHARS) problems.push(`${page}: ${body.length} characters. Off-limits rules go into every brief, so keep them under ${OFFLIMITS_MAX_CHARS}.`);
  }
  return problems;
};

/** Line endings as the editor or a pasted file may send them, made `\n`, with one trailing newline. */
export const normalizePageText = (text: string): string => `${text.replace(/\r\n?/g, '\n').trimEnd()}\n`;

/** Why a page's new text can't be saved, or an empty list when it can. The service refuses with this list. */
export const saveProblems = (page: string, text: string): string[] => {
  const normalized = normalizePageText(text);
  return pageProblems(page, normalized, frontmatter(normalized));
};

/** The error message for a refused save: the same text whether the editor or the service says it. */
export const saveRefusal = (problems: string[]): string => `Not saved. Fix the page first:\n${problems.join('\n')}`;

/** Whole days from a `YYYY-MM-DD` date to `now`. */
export const daysSince = (date: string, now: Date): number => Math.floor((now.getTime() - Date.parse(`${date}T00:00:00Z`)) / DAY_MS);

/** Verified (a date in the last 60 days), stale (an older date) or unverified (`no`, missing or not a date). */
export const pageBadge = (verified: string | undefined, now: Date): PageBadge => {
  if (!verified || !DATE.test(verified)) return 'unverified';
  return daysSince(verified, now) > STALE_DAYS ? 'stale' : 'verified';
};

/** Set a header field's value, keeping every other line. Adds the field when the header lacks it. */
/** The page with `key:` taken out of its header, or unchanged when the header has no such field. */
export const removeHeaderField = (text: string, key: string): string => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match?.[1]) return text;
  const lines = match[1].split('\n').filter((line) => !line.startsWith(`${key}:`));
  return `---\n${lines.join('\n')}\n---\n${text.slice(match[0].length)}`;
};

/** A header's fields, each with its continuation lines (a `sources:` list), in order. */
const headerEntries = (header: string): { key: string; lines: string[] }[] => header.split('\n').reduce<{ key: string; lines: string[] }[]>((entries, line) => {
  const key = /^([\w-]+):/.exec(line)?.[1];
  if (key || entries.length === 0) entries.push({ key: key ?? '', lines: [line] });
  else entries.at(-1)!.lines.push(line);
  return entries;
}, []);

/**
 * `text` with its header fields in the order `like` has them; fields `like` lacks keep their order after those. The
 * same text otherwise, so a diff against `like` shows only real changes, not moved lines.
 */
export const alignHeader = (text: string, like: string | null): string => {
  const mine = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const theirs = like ? /^---\n([\s\S]*?)\n---\n/.exec(like) : null;
  if (!mine?.[1] || !theirs?.[1]) return text;
  const order = headerEntries(theirs[1]).map((entry) => entry.key);
  const rank = (key: string): number => (order.includes(key) ? order.indexOf(key) : order.length);
  const sorted = headerEntries(mine[1]).map((entry, at) => ({ entry, at })).sort((a, b) => rank(a.entry.key) - rank(b.entry.key) || a.at - b.at);
  return `---\n${sorted.flatMap(({ entry }) => entry.lines).join('\n')}\n---\n${text.slice(mine[0].length)}`;
};

/** The page template's header order. */
const HEADER_ORDER = ['type', 'description', 'audience', 'written', 'verified', 'expires'];

export const setHeaderField = (text: string, key: string, value: string): string => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match?.[1]) return text;
  // One line per key: every other copy goes, so what is saved is what the parser reads.
  const lines = match[1].split('\n');
  const index = lines.findIndex((line) => line.startsWith(`${key}:`));
  const kept = lines.filter((line, at) => at === index || !line.startsWith(`${key}:`));
  if (index === -1) {
    // A new key goes where the page template has it, so a diff against a page that has it shows no moved line.
    const before = HEADER_ORDER.slice(0, Math.max(0, HEADER_ORDER.indexOf(key)));
    const after = kept.reduce((last, line, at) => (before.some((field) => line.startsWith(`${field}:`)) ? at : last), -1);
    kept.splice(HEADER_ORDER.includes(key) && after !== -1 ? after + 1 : kept.length, 0, `${key}: ${value}`);
  } else kept[kept.indexOf(lines[index]!)] = `${key}: ${value}`;
  return `---\n${kept.join('\n')}\n---\n${text.slice(match[0].length)}`;
};

const DESCRIPTION_MAX_CHARS = 100;
/** Wording that says what must not be repeated. Such a note may need `type: offlimits`, which is no one's to guess. */
const READS_AS_LIMIT = /\b(never|don['’]?t|do not|must not)\b[^.\n]{0,40}\b(discuss|mention|share|tell|disclose|reveal|talk about|bring up)\b|\bconfidential\b|\boff[- ]limits\b/i;

/** What a note is about, in its own words: its first line (a heading or a rule), else its file name. */
const describeNote = (text: string, path: string): string => {
  const prose = pageBody(text).split(/^##\s+Replaced\b/im)[0]!.replace(/^(```|~~~)[\s\S]*?^\1.*$/gm, '');
  const line = prose.split('\n').map((each) => each.trim()).find(Boolean) ?? '';
  const first = line.replace(/^(#+|[-*]|\d+\.)\s+/, '').replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();
  if (!first) return (path.split('/').pop() ?? path).replace(/\.md$/, '').replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/[-_]+/g, ' ');
  // By code point, so a cut never splits a character.
  const points = Array.from(first);
  if (points.length <= DESCRIPTION_MAX_CHARS) return first;
  const cut = points.slice(0, DESCRIPTION_MAX_CHARS).join('');
  const words = cut.replace(/\s+\S*$/, '');
  // A long link would leave next to nothing if the cut went back to a space.
  return `${words.length > DESCRIPTION_MAX_CHARS / 2 ? words : cut}…`;
};

/** A rewrite keeps these from its page: they say what the whole page is, and a worker adding one rule narrows them. */
const PAGE_OWN_KEYS = ['type', 'description'];

/**
 * `text` with the page's own `type` and `description` wherever the note changed them, and what the note had there.
 * A note that makes a page off-limits keeps that type: it only ever shares less.
 */
const keepPageFields = (text: string, current: string): { text: string; kept: { key: string; value: string }[] } => {
  const fields = frontmatter(text)!;
  const page = frontmatter(current);
  const kept: { key: string; value: string }[] = [];
  let mine = text;
  for (const key of PAGE_OWN_KEYS) {
    const value = fields.get(key)?.trim();
    const own = page?.get(key)?.trim();
    if (!value || !own || value === own || (key === 'type' && value === 'offlimits')) continue;
    kept.push({ key, value });
    mine = setHeaderField(mine, key, own);
  }
  return { text: mine, kept };
};

/** Index rows ride in every brief, so a description grows by a few words at a time and only so far. */
const ALSO_MAX_CHARS = 60;
const WIDENED_MAX_CHARS = 200;

/** What a rewrite's `also:` asks to add to its page's description, and whether there is room for it. */
export interface Also { topic: string; added: boolean }

/**
 * The note with its `also:` line taken out and, for a rewrite, those words added after the page's description: a
 * description that covers more, never less, so a later request about the new rule finds the page. Nothing is added to
 * an off-limits page, or in wording that says what must not be shared, since the index shows it.
 */
const widenDescription = (text: string, { path, page, current }: { path: string; page: string; current: string | null }): { text: string; also?: Also } => {
  const fields = frontmatter(text)!;
  if (!fields.has('also')) return { text };
  const bare = removeHeaderField(text, 'also');
  // No backticks: in an index row they name a page.
  const topic = fields.get('also')!.replace(/`/g, '').trim().replace(/[.;]+$/, '');
  const description = fields.get('description')?.trim();
  if (current === null || !topic || !description || description.toLowerCase().includes(topic.toLowerCase())) return { text: bare };
  if (isOfflimits(path, fields) || isOfflimits(page, frontmatter(current)) || READS_AS_LIMIT.test(topic)) return { text: bare };
  const widened = `${description}; ${topic}`;
  if (topic.length > ALSO_MAX_CHARS || widened.length > WIDENED_MAX_CHARS) return { text: bare, also: { topic, added: false } };
  return { text: setHeaderField(bare, 'description', widened), also: { topic, added: true } };
};

/**
 * `index` with `topic` added to the "When the request" cell of `page`'s row (the one before the page, or after it in a
 * row that starts with the page), which otherwise stays as the owner has it. Only the page's own row: one whose sole
 * page cell is this page. Unchanged when there is none or the cell already says it.
 */
export const widenIndexRow = (index: string, page: string, topic: string): string => {
  const words = topic.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
  return index.split('\n').map((line) => {
    const cells = line.split(/(?<!\\)\|/);
    const pages = cells.flatMap((cell, at) => (/^\s*`[^`\s]+\.md`\s*$/.test(cell) ? [at] : []));
    if (cells.length < 4 || cells[0]!.trim() || pages.length !== 1 || cells[pages[0]!]!.trim() !== `\`${page}\``) return line;
    const at = pages[0]! > 1 ? pages[0]! - 1 : pages[0]! + 1;
    if (cells[at]!.toLowerCase().includes(words.toLowerCase())) return line;
    return cells.map((cell, column) => (column === at ? `${cell.trimEnd()}; ${words} ` : cell)).join('|');
  }).join('\n');
};

/**
 * A proposed note with the header fields it left out (or left blank) that say nothing about who may hear it or where it
 * came from: `type`, `description`, `written` and `verified: no`. A note that rewrites a page takes that page's values.
 * Never adds `audience` or `sources`, and leaves a note with no header alone. The one value it changes: a rewrite
 * keeps its page's `type` and `description` (`kept` says what the note had), unless `rewritesFields` (the weekly
 * review, which may rename a page it reorganised).
 * A note that reads like an off-limits rule gets no made-up `type`, so it is refused until someone picks one, and an
 * off-limits note's description never repeats its rules, since the index shows it.
 * `filled` lists the values Serra made up, for the owner to see; ones taken from the page for a missing field aren't news.
 */
export const completeHeader = (text: string, { path, written, current, page: target = path, rewritesFields = false }: { path: string; written: string; current: string | null; page?: string; rewritesFields?: boolean }): { text: string; filled: { key: string; value: string }[]; kept: { key: string; value: string }[]; also?: Also } => {
  const fields = frontmatter(text);
  if (!fields) return { text, filled: [], kept: [] };
  const page = current === null ? null : frontmatter(current);
  const filled: { key: string; value: string }[] = [];
  let completed = text;
  const add = (key: string, made: () => string | null): void => {
    if (fields.get(key)?.trim()) return;
    const kept = page?.get(key)?.trim();
    const value = kept || made();
    if (value === null) return;
    if (!kept) filled.push({ key, value });
    completed = setHeaderField(completed, key, value);
  };
  add('type', () => (isOfflimits(path, fields) ? 'offlimits' : READS_AS_LIMIT.test(pageBody(text)) ? null : 'note'));
  add('description', () => (isOfflimits(path, frontmatter(completed)) || READS_AS_LIMIT.test(pageBody(text)) ? 'Off-limits rules' : describeNote(text, path)));
  add('written', () => written);
  if (!fields.has('verified')) completed = setHeaderField(completed, 'verified', 'no');
  const own = current === null || rewritesFields ? { text: completed, kept: [] } : keepPageFields(completed, current);
  const wide = widenDescription(own.text, { path, page: target, current: rewritesFields ? null : current });
  // In the page template's order, so a filled header reads like any other page's.
  return { text: wide.text === text ? text : alignHeader(wide.text, `---\n${HEADER_ORDER.map((key) => `${key}:`).join('\n')}\n---\n`), filled, kept: own.kept, ...(wide.also ? { also: wide.also } : {}) };
};

/**
 * Who besides the owner wrote in the chat thread a note came from, as one phrase, or null. Serra can't tell whose
 * words the worker wrote down, so approving such a note takes the owner's separate yes.
 */
export const othersIn = (from: ProposalSource | undefined): string | null => {
  if (from?.via !== 'slack') return null;
  const names = [...new Set([...(from.owner ? [] : [from.who]), ...(from.others ?? [])])];
  return names.length ? names.join(', ') : null;
};

/** What an approval changed in a page, line by line, for the other notes still waiting to rewrite it. */
export interface PageChange {
  /** New current rules, each with the heading it is under (null: before the first). */
  added: { line: string; under: string | null }[];
  /** Rules no longer current, as `ruleKey` reads them. */
  gone: string[];
  /** Lines new under `## Replaced`. */
  history: string[];
}

/** What a note is shown with because its page changed since; `applied` false when Serra only says it. */
export interface Since { added: string[]; removed: string[]; applied: boolean; historyOnly?: boolean }

/** A line as a rule, whatever its list marker, spacing or case. */
const ruleKey = (line: string): string => line.trim().replace(/^([-*]|\d+\.)\s+/, '').replace(/\s+/g, ' ').toLowerCase();
const isHeading = (line: string): boolean => /^#{1,6}\s/.test(line);
const isRule = (line: string): boolean => line.trim() !== '' && !isHeading(line);
const ruleKeys = (lines: string[]): Set<string> => new Set(lines.filter(isRule).map(ruleKey));

/** A page's current lines and the lines from its `## Replaced` heading on, without the header. */
const sections = (text: string): { now: string[]; old: string[] } => {
  const lines = text.replace(/^---\n[\s\S]*?\n---\n/, '').trimEnd().split('\n');
  const at = lines.findIndex((line) => /^##\s+Replaced\b/i.test(line));
  return at === -1 ? { now: lines, old: [] } : { now: lines.slice(0, at), old: lines.slice(at) };
};

/**
 * `change` (or none yet) with what one more approval did, `before` to `after`. Nothing is forgotten when a later
 * approval takes a line back out: undoing that one puts it back, so the page decides what still counts (`carryNewer`).
 */
export const addChange = (change: PageChange | undefined, before: string, after: string): PageChange => {
  const [was, is] = [sections(before), sections(after)];
  const [knew, has] = [ruleKeys(was.now), ruleKeys(is.now)];
  let under: string | null = null;
  const added = is.now.flatMap((line) => {
    if (isHeading(line)) under = line.trim();
    return isRule(line) && !knew.has(ruleKey(line)) ? [{ line, under }] : [];
  });
  const gone = was.now.filter((line) => isRule(line) && !has.has(ruleKey(line))).map(ruleKey);
  const history = is.old.filter((line) => isRule(line) && !ruleKeys(was.old).has(ruleKey(line)));
  const known = new Set((change?.added ?? []).map((each) => ruleKey(each.line)));
  return {
    added: [...(change?.added ?? []), ...added.filter((each) => !known.has(ruleKey(each.line)))],
    gone: [...new Set([...(change?.gone ?? []), ...gone])],
    history: [...new Set([...(change?.history ?? []), ...history])],
  };
};

/** Markdown where a line means something only with its neighbours: code, tables, numbered or continued items. */
const NOT_PLAIN = /^(\s*(```|~~~|\||\d+\.\s)|\s+\S)/;

/**
 * A rewrite waiting since before `change`, against its page as it is now (`current`). Serra adds to the note only in
 * the one case it can do safely: bullets added since, under headings both have once each. Everything else (a rule
 * replaced, history, other kinds of line, changed headings) leaves the note as written, and `since` says what
 * approving it would drop or bring back, so the owner merges it.
 */
export const carryNewer = (text: string, change: PageChange, current: string): { text: string; since?: Since } => {
  const [mine, is] = [sections(text), sections(current)];
  // Only what the page says now, so an undone approval counts for nothing.
  const [has, said] = [ruleKeys(is.now), ruleKeys([...mine.now, ...mine.old])];
  const added = change.added.filter(({ line }) => has.has(ruleKey(line)) && !said.has(ruleKey(line)));
  const removed = mine.now.filter((line) => isRule(line) && change.gone.includes(ruleKey(line)) && !has.has(ruleKey(line)));
  const history = change.history.filter((line) => ruleKeys(is.old).has(ruleKey(line)) && !ruleKeys(mine.old).has(ruleKey(line)));
  if (!added.length && !removed.length && !history.length) return { text };
  // History alone is named only when no rule changed: listed beside one, the same words read as both dropped and back.
  const historyOnly = !added.length && !removed.length;
  const shown = { added: historyOnly ? history : added.map(({ line }) => line), removed, ...(historyOnly ? { historyOnly } : {}) };

  const headings = (lines: string[]): string[] => lines.filter(isHeading).map((line) => line.trim());
  const [ours, theirs] = [headings(mine.now), headings(is.now)];
  const safe = !removed.length && !history.length
    && added.every(({ line }) => /^[-*]\s/.test(line))
    && new Set(ours).size === ours.length && ours.join('\n') === theirs.join('\n')
    && ![...mine.now, ...is.now].some((line) => NOT_PLAIN.test(line));
  if (!safe) return { text, since: { ...shown, applied: false } };

  const now = [...mine.now];
  for (const { line, under } of added) {
    const start = under === null ? 0 : now.findIndex((each) => each.trim() === under) + 1;
    const next = now.findIndex((each, at) => at >= start && isHeading(each));
    let end = next === -1 ? now.length : next;
    while (end > start && now[end - 1]!.trim() === '') end -= 1;
    now.splice(end, 0, line);
  }
  while (now.at(-1)?.trim() === '') now.pop();
  const header = /^---\n[\s\S]*?\n---\n/.exec(text)?.[0] ?? '';
  return { text: `${header}${[...now, ...(mine.old.length ? ['', ...mine.old] : [])].join('\n')}\n`, since: { ...shown, applied: true } };
};
