// The Proposals screen's logic: grouping the queue by date, titles, and the side-by-side diff line model.
// Pure data and functions: imported by `node --test` as well as the renderer.
import type { Proposal, ProposalSource } from '../../../src/contracts.ts';
import type { Action } from '../commands/registry.ts';
import { removeHeaderField } from '../../../src/knowledge-rules.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-11-19` → `Nov 19`, read as a calendar date (no time zone shift). Null or malformed → `Undated`. */
export const dateLabel = (date: string | null): string => {
  const match = date ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  return match && month ? `${month} ${Number(match[3])}` : 'Undated';
};

export interface ProposalGroup {
  /** `YYYY-MM-DD`, or null for proposals without a date in their name. */
  date: string | null;
  label: string;
  proposals: Proposal[];
}

/** The queue grouped by date, newest first, undated last. Order inside a group follows the input. */
export const groupByDate = (proposals: readonly Proposal[]): ProposalGroup[] => {
  const groups = new Map<string | null, Proposal[]>();
  for (const proposal of proposals) {
    const list = groups.get(proposal.date);
    if (list) list.push(proposal);
    else groups.set(proposal.date, [proposal]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : b.localeCompare(a)))
    .map(([date, list]) => ({ date, label: dateLabel(date), proposals: list }));
};

/** A proposal's title: its file name without folder, date and `.md`, in words (`2026-11-19-ci-rerun.md` → `Ci rerun`). */
export const proposalTitle = (proposal: Pick<Proposal, 'path'> & { description?: string | null }): string => {
  // The page's own name for itself first; a file name only when it has none.
  if (proposal.description?.trim()) return proposal.description.trim();
  const name = (proposal.path.split('/').pop() ?? proposal.path)
    .replace(/\.md$/, '').replace(/^\d{4}-\d{2}-\d{2}-?/, '').replace(/[-_]+/g, ' ').trim();
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : proposal.path;
};

export const pendingLabel = (count: number): string => (count === 0 ? 'Nothing waiting' : `${count} pending`);

/** The folder a page lives in, or null for a page at the top of `knowledge/`. */
export const folderOf = (page: string): string | null => {
  const slash = page.lastIndexOf('/');
  return slash > 0 ? page.slice(0, slash) : null;
};

/** `runbooks/ci` → `Runbooks / ci`, for the folder picker. */
export const folderLabel = (folder: string): string =>
  folder.split('/').map((part, i) => (i === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part)).join(' / ');

/**
 * The folder the picker starts on: the target page's folder when it has one and it exists, then the folder a new
 * page's `target:` names (APP-26), else the first folder.
 */
export const defaultFolder = (proposal: Pick<Proposal, 'target' | 'folder'>, folders: readonly string[]): string | null => {
  const own = proposal.target ? folderOf(proposal.target) : null;
  if (own && folders.includes(own)) return own;
  if (proposal.folder) return proposal.folder;
  return folders[0] ?? null;
};

/** The picker's folders: the existing ones plus the new folder a proposal names, which promoting creates. */
export const folderChoices = (proposal: Pick<Proposal, 'folder'>, folders: readonly string[]): string[] =>
  proposal.folder && !folders.includes(proposal.folder) ? [...folders, proposal.folder].sort() : [...folders];

/** Which proposal to show after one leaves the queue: the next one in order, else the one before, else none. */
export const nextSelection = (proposals: readonly Proposal[], removed: string): string | null => {
  const index = proposals.findIndex((proposal) => proposal.path === removed);
  const rest = proposals.filter((proposal) => proposal.path !== removed);
  if (rest.length === 0) return null;
  return (rest[Math.min(Math.max(index, 0), rest.length - 1)] ?? rest[0]!).path;
};

// ---------------------------------------------------------------------------------------------------------------
// Diff line model
// ---------------------------------------------------------------------------------------------------------------

/** `moved`: a line that left one place and came back in another, unchanged (a rule kept, only reordered). */
type DiffKind = 'same' | 'removed' | 'added' | 'moved';

/** One side of a diff row: a line number (1-based in its own text), the line and whether it changed. */
export interface DiffCell { number: number; text: string; kind: DiffKind }

/** One row of the side-by-side view. A side is null where the other side has a line with no counterpart. */
export interface DiffRow { current: DiffCell | null; proposed: DiffCell | null }

/** Above this many line pairs the diff gives up on matching and shows every line as changed, to stay fast. */
const MAX_CELLS = 4_000_000;

const splitLines = (text: string | null): string[] => {
  if (text === null) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
};

type Op = { kind: DiffKind; line: string };

/** A line-level diff from the longest common subsequence. Removals come before additions in each changed run. */
const diffOps = (a: string[], b: string[]): Op[] => {
  if (a.length * b.length > MAX_CELLS) {
    return [...a.map((line) => ({ kind: 'removed' as const, line })), ...b.map((line) => ({ kind: 'added' as const, line }))];
  }
  // lcs[i][j]: length of the common subsequence of a[i..] and b[j..].
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { ops.push({ kind: 'same', line: a[i]! }); i += 1; j += 1; }
    else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) { ops.push({ kind: 'removed', line: a[i]! }); i += 1; }
    else { ops.push({ kind: 'added', line: b[j]! }); j += 1; }
  }
  while (i < a.length) ops.push({ kind: 'removed', line: a[i++]! });
  while (j < b.length) ops.push({ kind: 'added', line: b[j++]! });
  return ops;
};

/**
 * The side-by-side rows for the current page (null when the proposal is a new page) and the proposed text.
 * Unchanged lines sit on one row; in a changed run the removed and added lines are paired up row by row, and the
 * longer side continues with the other side empty.
 */
export const diffRows = (current: string | null, proposed: string): DiffRow[] => {
  const ops = diffOps(splitLines(current), splitLines(proposed));
  const rows: DiffRow[] = [];
  let left = 0;
  let right = 0;
  let k = 0;
  while (k < ops.length) {
    const op = ops[k]!;
    if (op.kind === 'same') {
      left += 1; right += 1;
      rows.push({ current: { number: left, text: op.line, kind: 'same' }, proposed: { number: right, text: op.line, kind: 'same' } });
      k += 1;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (k < ops.length && ops[k]!.kind === 'removed') removed.push(ops[k++]!.line);
    while (k < ops.length && ops[k]!.kind === 'added') added.push(ops[k++]!.line);
    for (let n = 0; n < Math.max(removed.length, added.length); n += 1) {
      const was = removed[n];
      const now = added[n];
      rows.push({
        current: was === undefined ? null : { number: ++left, text: was, kind: 'removed' },
        proposed: now === undefined ? null : { number: ++right, text: now, kind: 'added' },
      });
    }
  }
  // A line both removed and added, word for word, only moved: shown as kept, so a reordered rule never looks deleted.
  const key = (text: string): string => text.trim();
  const gone = new Set(rows.flatMap((row) => (row.current?.kind === 'removed' && key(row.current.text) ? [key(row.current.text)] : [])));
  const came = new Set(rows.flatMap((row) => (row.proposed?.kind === 'added' && key(row.proposed.text) ? [key(row.proposed.text)] : [])));
  for (const row of rows) {
    if (row.current?.kind === 'removed' && came.has(key(row.current.text))) row.current = { ...row.current, kind: 'moved' };
    if (row.proposed?.kind === 'added' && gone.has(key(row.proposed.text))) row.proposed = { ...row.proposed, kind: 'moved' };
  }
  return rows;
};

/** The rows with long unchanged stretches folded to their count, keeping `context` rows around each change. */
export const foldRows = (rows: readonly DiffRow[], context: number): (DiffRow | { gap: number; from: number })[] => {
  const changed = rows.map((row) => !row.current || !row.proposed || row.current.kind !== 'same');
  const shown = rows.map((_, at) => changed.slice(Math.max(0, at - context), at + context + 1).some(Boolean));
  return rows.reduce<(DiffRow | { gap: number; from: number })[]>((out, row, at) => {
    const last = out.at(-1);
    if (shown[at]) out.push(row);
    else if (last && 'gap' in last) last.gap += 1;
    else out.push({ gap: 1, from: at });
    return out;
  }, []);
};

/** How many lines each side changed, for the diff header. */
export const diffStats = (rows: readonly DiffRow[]): { removed: number; added: number; moved: number } => ({
  removed: rows.filter((row) => row.current?.kind === 'removed').length,
  added: rows.filter((row) => row.proposed?.kind === 'added').length,
  moved: rows.filter((row) => row.proposed?.kind === 'moved').length,
});

/** The toast once the knowledge interview started (APP-26). */
export const interviewStartedText = (task: { branch: string }): string =>
  `Interview started in T3 on ${task.branch}. What you confirm there shows up here.`;

// ---------------------------------------------------------------------------------------------------------------
// ⌘K (APP-16): the screen's own action, registered by Proposals.tsx
// ---------------------------------------------------------------------------------------------------------------

/** `?proposal=<path>` on the Proposals route selects that proposal. */
export const PROPOSAL_PARAM = 'proposal';
const PROPOSALS_PATH = '/knowledge/proposals';

/**
 * Picks a waiting proposal and opens it on the Proposals screen, where its diff shows next to Promote. The palette
 * is a shortcut to that button, so it never promotes a page the owner hasn't seen.
 */
export const promoteProposalAction: Action = {
  id: 'proposals:promote',
  title: 'Promote proposal…',
  group: 'Actions',
  keywords: ['knowledge', 'proposal', 'review', 'merge', 'discard', 'page'],
  button: 'Knowledge › Proposals › Promote',
  argument: {
    placeholder: 'Proposal to review',
    hint: 'Opens it on Proposals with its changes, ready to promote.',
    choices: async (context) => {
      if (!context.bridge) return [];
      return (await context.bridge.proposals.list()).map((proposal) => ({
        value: proposal.path,
        label: proposalTitle(proposal),
        detail: proposal.target ? `changes ${proposal.target}` : dateLabel(proposal.date),
      }));
    },
  },
  run: (context, value = '') => {
    if (!value.trim()) throw new Error('Pick a proposal.');
    context.navigate(`${PROPOSALS_PATH}?${PROPOSAL_PARAM}=${encodeURIComponent(value)}`);
  },
};

/** A rule as a notice quotes it: no list marker or full stop, and short. */
const quoteRules = (lines: string[]): string => {
  const quoted = lines.slice(0, 2).map((line) => {
    const rule = Array.from(line.trim().replace(/^([-*]|\d+\.)\s+/, '').replace(/\.$/, ''));
    return `“${rule.length > 60 ? `${rule.slice(0, 60).join('').trimEnd()}…` : rule.join('')}”`;
  });
  return `${quoted.join(', ')}${lines.length > 2 ? ` and ${lines.length - 2} more` : ''}`;
};

/**
 * What changed in a note's page since it was written, or null. `warn` when approving as shown would undo some of it;
 * otherwise Serra has already added it, and the line only says so.
 */
export const sinceLine = (since: { added: string[]; removed: string[]; applied: boolean; historyOnly?: boolean } | undefined): { text: string; warn: boolean } | null => {
  if (!since) return null;
  if (since.historyOnly) return { text: `Page changed since. Approving would remove ${quoteRules(since.added)} from the page’s history. Use Merge into… to keep it.`, warn: true };
  if (since.applied) return { text: `Added to the page after this note was written: ${quoteRules(since.added)}. Approving keeps ${since.added.length === 1 ? 'it' : 'them'}.`, warn: false };
  const undoes = [
    since.added.length ? `drop ${quoteRules(since.added)}` : '',
    since.removed.length ? `bring back ${quoteRules(since.removed)}` : '',
  ].filter(Boolean).join(' and ');
  return { text: `Page changed since. Approving would ${undoes}. Use Merge into… to keep the newer page and choose what to add.`, warn: true };
};

/** What the separate yes for a note from a thread others wrote in says. */
export const othersConfirmText = (others: string): string =>
  // `others` is also what the approval sends back, so names are only joined for reading.
  `${others.replace(/, ([^,]+)$/, ' and $1')} wrote in this thread, so this may be their words, not yours.`;

/** What a rewrite leaves as the page has it, and the search words it adds, or null. */
export const pageLine = (kept: readonly { key: string }[] | undefined, also: { topic: string; added: boolean } | undefined): string | null => {
  // The page's description is the title the review shows.
  const title = kept?.some(({ key }) => key === 'description') ?? false;
  const type = kept?.some(({ key }) => key === 'type') ? 'Keeps the page’s own type.' : '';
  const words = !also ? (title ? 'Keeps the page’s title.' : '')
    : !also.added ? `No room for “${also.topic}” in the title, so this rule may be harder to find.`
      : title ? `Keeps the page’s title and adds “${also.topic}” to it, so this rule can be found.` : `Adds “${also.topic}” to the title so this rule can be found.`;
  return [words, type].filter(Boolean).join(' ') || null;
};

/** The warning for a note whose `target:` names no page, or null. `canMerge`: there is a page to merge into. */
export const missingTargetLine = (named: string | undefined, canMerge: boolean): string | null => (named
  ? `There’s no page called “${named}”. Add page makes a new one.${canMerge ? ' To change an existing page, use Merge into…' : ''}`
  : null);

/**
 * What Serra filled in for a note that left it out, or null. `warn` when it chose the kind of page, which decides
 * whether the page is off-limits; `info` for the rest.
 */
export const filledLine = (filled: readonly { key: string; value: string }[] | undefined): { warn?: string; info?: string } | null => {
  if (!filled?.length) return null;
  const type = filled.find(({ key }) => key === 'type')?.value;
  const rest = filled.filter(({ key }) => key !== 'type').map(({ key }) => (key === 'description' ? 'title' : 'date'));
  const warn = type === undefined ? undefined : type === 'offlimits' ? 'This will be an off-limits page.'
    : 'The note didn’t say what kind of page this is, so it will be a normal page. If it must never be shared, discard it and ask your bot for an off-limits note.';
  return { ...(warn ? { warn } : {}), ...(rest.length ? { info: `Serra filled in the ${rest.join(' and ')}.` } : {}) };
};

/**
 * The plain words above an offered brief change: whether anything goes, and, for Serra's own knowledge update, what
 * the bot will do differently.
 */
export const briefSummary = (current: string, proposed: string, knowledgeUpdate: boolean): string[] => {
  const rows = diffRows(current, proposed);
  const stats = diffStats(rows);
  const added = rows.flatMap((row) => (row.proposed?.kind === 'added' ? [row.proposed.text] : [])).join('\n');
  return [
    stats.removed ? 'Removes or rewrites some lines of your brief. Check the red lines.' : stats.added && !stats.moved ? 'Only adds to your brief. Nothing is removed.' : '',
    knowledgeUpdate && added.includes('`also:`') ? 'Your bot will include the details each note needs. When a rule adds a new topic to an existing page, it will suggest words to help find it.' : '',
    knowledgeUpdate && added.includes('lasting fact') ? 'Your bot will also write a note, even if you don’t ask, when you state a lasting fact about your role, duties, ownership or working hours, never anything temporary or private. Every note waits for your approval.' : '',
  ].filter(Boolean);
};

/** A proposal as the page it would become: its `target:` line is for the queue, not the page. */
export const withoutTarget = (text: string): string => removeHeaderField(text, 'target');

/** A proposal's text without its header, to place under a page the owner is merging it into. */
export const proposalBody = (text: string): string => text.replace(/^---\n[\s\S]*?\n---\n/, '').trim();

/**
 * The page with one rule changed as a proposal asks (`clash.page` → `clash.proposal`), and every other line the
 * proposal adds that the page doesn't have yet, below the page's current rules (above any `## Replaced`). Nothing the
 * proposal says is dropped, so merging it unchanged loses nothing. The old rule moves under `## Replaced`, dated `date`.
 */
export const swapRule = (page: string, clash: { page: string; proposal: string }, proposal: string, date: string): string => {
  // The whole line that holds the rule, never a piece of a longer line that happens to contain it.
  const lines = page.split('\n');
  const at = lines.findIndex((line) => line.trim().replace(/^([-*]|\d+\.)\s+/, '').trim() === clash.page.trim());
  if (at !== -1) lines[at] = lines[at]!.replace(clash.page.trim(), () => clash.proposal.trim());
  const swapped = at === -1 ? page.replace(clash.page, () => clash.proposal) : lines.join('\n');
  const bare = (line: string): string => line.trim().replace(/^([-*]|\d+\.)\s+/, '').trim();
  const have = new Set(swapped.split('\n').map(bare));
  const extra = proposal.split('\n').filter((line) => /^\s*([-*]|\d+\.)\s+/.test(line) && !have.has(bare(line)) && bare(line) !== bare(clash.proposal));
  const replaced = /^##\s+Replaced\b[^\n]*\n(?:\n)?/im.exec(swapped);
  const head = (replaced ? swapped.slice(0, replaced.index) : swapped).trimEnd();
  const old = `- Until ${date}: ${clash.page.trim()}`;
  const history = replaced ? `${replaced[0]}${old}\n${swapped.slice(replaced.index + replaced[0].length)}` : `## Replaced\n\n${old}\n`;
  return `${head}${extra.length ? `\n${extra.join('\n')}` : ''}\n\n${history.trimEnd()}\n`;
};

/**
 * What a proposal does, in at most a few lines a person reads at a glance: rules it adds, rules it replaces (moved under
 * "## Replaced"), and rules it drops. Headers, headings and blank lines don't count.
 */
export const changeSummary = (current: string | null, proposed: string): { kind: 'adds' | 'replaces' | 'removes'; text: string }[] => {
  const body = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  const rule = (line: string): string => line.trim().replace(/^([-*]|\d+\.)\s+/, '').trim();
  const split = (text: string): { now: string[]; replaced: string[] } => {
    const [now = '', old = ''] = body(text).split(/^##\s+Replaced\b.*$/im);
    const rules = (part: string): string[] => part.split('\n').filter((line) => /^\s*([-*]|\d+\.)\s+/.test(line)).map(rule).filter(Boolean);
    return { now: rules(now), replaced: rules(old).map((line) => line.replace(/^Until [^:]+:\s*/i, '')) };
  };
  const after = split(proposed);
  const before = current === null ? { now: [], replaced: [] } : split(current);
  return [
    ...after.now.filter((line) => !before.now.includes(line)).map((text) => ({ kind: 'adds' as const, text })),
    ...before.now.filter((line) => !after.now.includes(line)).map((text) => ({ kind: after.replaced.includes(text) ? 'replaces' as const : 'removes' as const, text })),
  ];
};

/**
 * Where a proposal came from, in a few words, or null when it wasn't recorded (the screen then says nothing).
 * `careful` marks someone else's thread: the owner should approve only what they said there.
 */
export const sourceLine = (from: ProposalSource | undefined): { text: string; careful: boolean; warn?: string } | null => {
  if (!from) return null;
  if (from.via === 'review') return { text: 'Weekly review', careful: false };
  const rest = from.others?.filter((name) => name !== from.who) ?? [];
  const also = rest.length ? `${rest.join(', ')} also wrote` : undefined;
  if (from.owner) return { text: from.via === 'app' ? 'From your task' : 'From your Slack thread', careful: false, ...(also ? { warn: also } : {}) };
  return { text: `From ${from.who}\u2019s thread`, careful: true, ...(also ? { warn: also } : {}) };
};

/** The proposal's one meta line, empty parts left out: "From your task · Nov 25". What it changes is on its list row. */
export const proposalMeta = (proposal: Pick<Proposal, 'date' | 'from'>): string[] => [
  sourceLine(proposal.from)?.text ?? null,
  proposal.date ? dateLabel(proposal.date) : null,
].filter((part): part is string => part !== null);
