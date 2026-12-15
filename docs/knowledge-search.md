# Large knowledge bases: a kernel and search

Every brief used to carry the whole knowledge index: one row per page the reply's audience may hear about. That costs
little at a few dozen pages and a lot at a few hundred, since the index rides in every job's first message. Past a size
gate, Serra now sends a small kernel instead, and the worker searches the notes for the rest.

## What the worker gets

Below the gate, nothing changes: the brief carries the filtered index and the three pages that look closest to the
request, and the worker opens pages from its snapshot folder.

Past the gate, the brief carries:

- About me and the off-limits rules, as before. They are never left to search.
- The notes closest to the request: the same search the worker gets, run on the request, at most about 1,600 characters.
- What the index said below its rows: rules that disagree and which one is current, and files waiting for review.
- How to search: the exact command for this job's snapshot, `… kb search <snapshot> <words>` and
  `… kb read <snapshot> <page>`. It is this release's `pnpm bot kb`, run with the Node that runs the bot (for a task
  started in the app, the app itself run as Node), so the worker needs nothing installed.

The search covers only the snapshot the brief was built for: the approved pages that audience may hear about. It never
reads `proposals/`, `index.md` or `log.md`, and `read` opens only a page the snapshot holds.

## How search ranks

SQLite FTS5, in memory, built from the snapshot on each call: the Porter stemmer, bm25 with each page's path and
description weighted twice its text, common words left out of the query, the best section of each page, at most 8 pages.
The first three hits show up to 900 characters, the rest 300. Each hit says when the page was written and confirmed,
and carries its index marks (`draft: not confirmed`, `may be out of date`, `two rules disagree`).

This is the bundle the knowledge-access spike measured. A plain keyword ranker held up to about 230 pages and then
lost to look-alike pages from other teams (another team's rate limits, another team's on-call rota). FTS5 held at 520.

## The gate

The gate is the length of the filtered index, in characters, not a page count: a page with a long description costs
more than a short one. The default is 8,700 characters, about 2,200 tokens or about 60 pages in the spike's corpus.
Below it, the kernel saved too little (9% at 35 pages) to be worth the change.

It is off by default: turn it on per profile in `profile.json`, and change the size there too:

```json
{ "knowledge": { "pull": true, "pullAboveChars": 8700 } }
```

Without `pull: true` every brief keeps the whole index, whatever its size. An older Serra ignores the field.

## Search over MCP

`pnpm bot kb mcp <snapshot>` serves the same search as a read-only MCP server named `notes`, with two tools:
`kb_search` (`query`) and `kb_read` (`page`).

In the Linux AppImage the app's files are only mounted while it runs, so jobs the app starts itself keep the whole
index; the bot runs from its own release and isn't affected.

On an ACP agent (Settings › Worker › Agent) on this computer, a kernel job's session gets this server over its own
snapshot, on top of the agent's own servers, under a name made for that session (`serra_notes_` and 12 random hex
digits), so no server in your settings or a project's `.mcp.json` can stand in for it. A job for a teammate never
searches the owner's snapshot. On Claude Code, a read-only run may call these two tools, by their exact names, and
nothing else. T3 has no way to add a server to a thread, so T3 jobs use the command.
Eve on a server gets no notes server and can't run the command either, so keep `pull` off for an eve profile.

## Keeping the kernel for the whole run

When an agent compacts a long thread, its summary keeps what the thread is about and drops the standing rules the brief
carried once: off-limits topics, release days. Those rules faded late in long threads
without help. So a kernel job keeps its standing context in a file in the profile, `.standing/<job>.md`, never in the
worktree: the first request, the Limits section, About the owner with the off-limits rules, and how to search. It
starts by saying that later messages in the thread win, so an old request never brings back something the owner has
since taken back.

- **Claude Code over ACP:** the session gets a `SessionStart` hook for `compact` that prints that file, passed with
  the session as settings (Claude Code's `--settings` tier), never as a `.claude/settings.json` in the worktree. The
  context is back after every compaction.
- **Every other agent** (T3, Codex, other ACP agents, Orca): Serra sends the same text again before every third
  follow-up.

There is one file per Slack thread, private to you, and Serra removes it once no thread can use it: when its thread is
idle and the knowledge snapshot the thread read has been cleaned up. Serra cleans up a snapshot no new brief has used
for 90 days, however busy the thread was, and the next message in that thread starts a fresh session with a new file
(even when Slack can't say at that moment who sees the thread). A file whose thread has no job (from a crash before the
job was saved) goes too. A file is never removed within a day of being written. Serra tidies when the bot starts and
whenever a job starts with a kernel. It only looks at its own `<16 hex>.md` files in `.standing/`, never follows a
`.standing` that links elsewhere, and with `pull` off it neither writes nor removes anything there.

Checked against this code (Claude Haiku, 12-turn threads on a 227-page base with many compactions, 2 threads each,
probes graded blind by Claude Sonnet), the score late in a thread (turns 9 and 12):

| Kernel alone | Repeated every third follow-up | Compaction hook |
| --- | --- | --- |
| 0.62 | 0.79 (+0.17 [+0.02, +0.31]) | 0.83 (+0.21 [+0.08, +0.33]) |

Off-limits questions late in a thread went from 0.50 to 1.00 with either fix, and the hook ran on every one of 44
compactions.

## Measured

From the knowledge-access spike (Haiku workers, 27 cases, 3 repetitions, a blind Sonnet judge), kernel and FTS5
search against the whole index:

| pages | score, index → kernel | cost | tokens | first message, chars |
|---|---|---|---|---|
| 60 | 0.92 → 0.96 | −13% | −5% | 21.2k → 14.0k |
| 100 | 0.92 → 0.93 | −24% | −17% | 26.4k → 14.0k |
| 227 | 0.93 → 0.94 | −38% | −19% | 42.1k → 14.0k |
| 520 | 0.93 → 0.96 | −58% | −35% | 77.4k → 14.0k |

No answer leaked what its audience may not hear in the kernel runs.

### Why it is off by default

A held-out confirmation (18 cases not used to pick the gate or the search, 3 runs each, Claude Haiku as the worker,
graded blind by Claude Sonnet) ran against this code. It had to show answers no worse than the whole index (the low end
of the 95% interval above −0.05) and no leaks:

| Pages | Whole index → kernel | Paired difference [95% CI] | Cost | Leaks |
| --- | --- | --- | --- | --- |
| 70 | 0.97 → 0.93 | −0.04 [−0.19, +0.06] | −4% | 0 → 0 |
| 520 | 0.90 → 0.88 | −0.02 [−0.11, +0.06] | −52% | 0 → 0 |

No leaks, and half the cost at 520 pages, but the drop could not be ruled out. Most of it is one kind of question: one
asked in other words than its page uses ("switch something on bit by bit" for a page on rolling out feature flags),
which the index row answers and a keyword search misses. Turn it on where cost matters more than that.
