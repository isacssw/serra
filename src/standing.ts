// A kernel thread's standing context: one file per Slack thread in `<profile>/.standing/`, named after the thread's
// job key, which the Claude Code compaction hook prints and Serra repeats to other agents (docs/knowledge-search.md).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './config.ts';
import type { Job } from './types.ts';

const STANDING_DIR = '.standing';
const STANDING_NAME = /^[0-9a-f]{16}\.md$/;

/**
 * A file written this recently is always kept: a thread's file is written before its job is saved, so until then the
 * job may be missing, or still say it is idle with its old snapshot gone.
 */
const KEEP_NEW_MS = 24 * 60 * 60_000;

const nameOf = (key: string): string => `${createHash('sha256').update(key).digest('hex').slice(0, 16)}.md`;

/** Writes the standing context of the thread `key`, private to the owner, and returns its path. */
export const writeStanding = (profileDir: string, key: string, text: string): string => {
  const dir = join(profileDir, STANDING_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, nameOf(key));
  writeFileAtomic(file, `${text}\n`, { mode: 0o600 });
  return file;
};

/**
 * Removes the standing files no thread can use any more, and returns their names. A job's file goes once the job is
 * idle, still names that file, and its knowledge snapshot has been cleaned up: its next message starts a fresh session
 * (`restartIfRevoked`), which writes a new one. A file whose thread has no job goes too. Neither goes within
 * `KEEP_NEW_MS` of being written, by the file's own clock. Only `<16 hex>.md` files directly in a real `.standing`
 * folder are looked at; anything else there, and everything outside it, is left alone.
 */
export const pruneStanding = (profileDir: string, jobs: readonly (readonly [string, Job])[], now = Date.now()): string[] => {
  const dir = join(profileDir, STANDING_DIR);
  let entries;
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    entries = readdirSync(dir, { withFileTypes: true });
  } catch { return []; }
  const owners = new Map(jobs.map(([key, job]) => [nameOf(key), job]));
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !STANDING_NAME.test(entry.name)) continue;
    const file = join(dir, entry.name);
    const job = owners.get(entry.name);
    // A job an older build saved without `standing` keeps its file: nothing here says its session no longer reads it.
    const unused = !job || (job.standing === file && job.phase.state === 'idle' && job.knowledgeDir !== undefined && !existsSync(job.knowledgeDir));
    if (unused && now - statSync(file).mtimeMs > KEEP_NEW_MS) {
      rmSync(file, { force: true });
      removed.push(entry.name);
    }
  }
  return removed;
};
