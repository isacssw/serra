// How the voice bubble knows a job answered what was said, and says it once. Pure.
//
// `jobs.chat` gives snapshots: the run's status now and its latest lines, with no completion marker and no stable
// message ids (T3 and Orca keep the latest 80 messages; run ids may be empty). So each send is anchored to its own user
// line, found after an ordered baseline tail taken before it was sent. A send completes on the first snapshot where its
// turn is visibly over; when the snapshot can't be tied to a send, the job gets one neutral line and every send stays
// pending, so nothing is ever completed on a guess (plan.md, section 3).

type Role = 'user' | 'assistant';
export interface Line { role: Role; text: string }

/** A run as the watcher reads it: `jobs.chat`'s status, lines (tool rows left out) and the first waiting question. */
export interface Snapshot {
  status: 'running' | 'waiting' | 'idle' | 'failed';
  lines: Line[];
  /** The question an ACP run waits on, answerable from the bubble. Absent on T3 and Orca, which answer elsewhere. */
  waiting?: { requestId: string } | null;
}

/** One accepted send, waiting for its answer. `first`: a new job, anchored to its first user line (the brief). */
interface Pending { id: string; text: string; first?: boolean }

export interface Watch {
  /** The last up to `TAIL` lines before the first pending send: where new lines start. Empty for a new job. */
  baseline: Line[];
  pending: Pending[];
  /** The snapshot a neutral line was said for, so a job is told once per change. */
  neutralFor: string | null;
  /** The ACP question last announced, or `elsewhere` while a T3 or Orca wait has been announced. */
  waitingFor: string | null;
}

export type WatchEvent =
  | { kind: 'reply'; id: string; text: string }
  | { kind: 'failed'; id: string }
  | { kind: 'replied'; id: string }
  | { kind: 'neutral'; failed: boolean }
  | { kind: 'waiting'; requestId: string }
  | { kind: 'waiting-elsewhere' };

const TAIL = 10;

const same = (a: Line, b: Line): boolean => a.role === b.role && a.text.trim() === b.text.trim();

/** The baseline for a send to an existing run: its last lines. */
export const baselineOf = (lines: Line[]): Line[] => lines.slice(-TAIL);

export const newWatch = (baseline: Line[]): Watch => ({ baseline, pending: [], neutralFor: null, waitingFor: null });

/** Where new lines start, or null when the baseline tail isn't in the snapshot (the window rolled over). */
const startAfterBaseline = (lines: Line[], baseline: Line[]): number | null => {
  if (!baseline.length) return 0;
  for (let end = lines.length; end >= baseline.length; end -= 1) {
    if (baseline.every((line, index) => { const at = lines[end - baseline.length + index]; return at !== undefined && same(line, at); })) return end;
  }
  return null;
};

/** A user line is this send's when it says what was sent (a backend may wrap it, so a long send may be contained). */
const matches = (line: Line, pending: Pending): boolean => {
  if (line.role !== 'user') return false;
  const said = line.text.trim();
  const sent = pending.text.trim();
  return said === sent || (sent.length >= 12 && said.includes(sent));
};

/**
 * Reads one snapshot. Returns the watch as it stands after it, and what to say. A send leaves `pending` only when its
 * outcome is known; the caller ends the watch when `pending` is empty and nothing is waiting.
 */
export const observe = (watch: Watch, snapshot: Snapshot, backend: 'acp' | 't3' | 'orca'): { watch: Watch; events: WatchEvent[] } => {
  const events: WatchEvent[] = [];
  const lines = snapshot.lines;
  let waitingFor = watch.waitingFor;

  // Waiting on the owner: an ACP card once per question; T3 and Orca once per wait.
  if (snapshot.status === 'waiting') {
    if (backend === 'acp' && snapshot.waiting) {
      if (waitingFor !== snapshot.waiting.requestId) { waitingFor = snapshot.waiting.requestId; events.push({ kind: 'waiting', requestId: snapshot.waiting.requestId }); }
    } else if (waitingFor !== 'elsewhere') { waitingFor = 'elsewhere'; events.push({ kind: 'waiting-elsewhere' }); }
  } else waitingFor = null;

  const start = startAfterBaseline(lines, watch.baseline);
  const settledRun = snapshot.status === 'idle' || snapshot.status === 'failed';
  const remaining: Pending[] = [];
  let ambiguous = start === null;
  let cursor = start ?? 0;

  if (start !== null) {
    const userIndexes = lines.map((line, index) => (line.role === 'user' ? index : -1)).filter((index) => index >= start);
    const lastUser = userIndexes.at(-1) ?? -1;
    for (const pending of watch.pending) {
      // The anchor: the first matching user line after the previous send's.
      let anchor = -1;
      if (pending.first) anchor = userIndexes.find((index) => index >= cursor) ?? -1;
      else {
        const found = userIndexes.filter((index) => { const line = lines[index]; return index >= cursor && line !== undefined && matches(line, pending); });
        // Two identical sends both after the baseline can't be told apart by order alone once a turn is missing.
        if (found.length > 1 && watch.pending.filter((other) => !other.first && other.text.trim() === pending.text.trim()).length < found.length) ambiguous = true;
        anchor = found[0] ?? -1;
      }
      if (anchor < 0) { remaining.push(pending); continue; }
      cursor = anchor + 1;
      const nextUser = userIndexes.find((index) => index > anchor) ?? lines.length;
      const answers = lines.slice(anchor + 1, nextUser).filter((line) => line.role === 'assistant' && line.text.trim());
      // A later user line means this turn ended (a queued turn starts only after the one before it).
      const over = nextUser < lines.length || settledRun;
      if (!over) { remaining.push(pending); continue; }
      const latest = anchor === lastUser;
      const answer = answers[answers.length - 1];
      if (answer) events.push({ kind: 'reply', id: pending.id, text: answer.text });
      else if (snapshot.status === 'failed' && latest) events.push({ kind: 'failed', id: pending.id });
      else if (snapshot.status === 'idle' && latest) events.push({ kind: 'replied', id: pending.id });
      else remaining.push(pending);
    }
  } else remaining.push(...watch.pending);

  // Can't tie the snapshot to a send: one job-level line per change, and the sends stay pending.
  let neutralFor = watch.neutralFor;
  if (ambiguous && settledRun && remaining.length) {
    const signature = `${snapshot.status}:${lines.length}:${lines.at(-1)?.text.length ?? 0}`;
    if (neutralFor !== signature) { neutralFor = signature; events.push({ kind: 'neutral', failed: snapshot.status === 'failed' }); }
  }

  // When two sends finish in one read, only the newest reply is read out; the others are told in a word.
  const replies = events.filter((event) => event.kind === 'reply');
  const spoken = replies.slice(0, -1).map((event): WatchEvent => ({ kind: 'replied', id: event.id }));
  const ordered = [...events.filter((event) => event.kind !== 'reply'), ...spoken, ...replies.slice(-1)];

  return { watch: { ...watch, pending: remaining, neutralFor, waitingFor }, events: ordered };
};
