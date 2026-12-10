# Agent backends

Serra runs its work on an agent backend. **T3 Code is the default.** You can switch to **Orca**, **Capy** or an agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP) in Settings › Worker › **Agent**: pick its card, then **Save**.
Without the app, as on a Linux server, run `serra agent set <id>`; `serra agent list` shows the IDs
([linux.md](linux.md#run-jobs-on-claude-code-without-t3-code)).

| Agent | What you need |
|---|---|
| Claude Code | `claude` installed and signed in. Serra ships the ACP adapter and runs your `claude`. |
| Codex | `codex` installed and signed in. Serra ships the ACP adapter and runs your `codex`. |
| OpenCode | `opencode` on your PATH (`opencode acp`). |
| Gemini CLI | `gemini` on your PATH (`gemini --acp`). |

Serra installs nothing. Each agent keeps its own login; Serra never reads it. Pick a model per agent under **Model**,
or leave it empty for the agent's own default. The choice applies to the next job.

## Orca

[Orca](https://github.com/stablyai/orca) manages workspaces, worktrees (`~/orca/workspaces/`), and your enabled coding agents (`cursor`, `claude`, `codex`, `opencode`, etc.) out-of-process on macOS.

- **Binary discovery (macOS only):** Serra checks `ORCA_BIN`, then `/Applications/Orca.app/Contents/Resources/bin/orca`, then `orca` on `PATH`, and verifies each candidate with `orca status --json` so unrelated `orca` binaries are ignored. On non-macOS systems, Orca is hidden.
- **Setup:** pick **Orca** in **Settings › Worker › Agent**, with an inner **Agent** (live installed agents populate when Orca is running), optional **Model**, and optional **Effort** (`--effort` requires a model). When Orca is running, **Model** lists the models Orca reports for the chosen inner agent; **Default** leaves it to Orca, and the field takes a typed model ID while Orca is closed. In `agent-backend.json`, set `"backend": "orca"` and `"orca": { "agent", "model", "effort", "bin", "environment" }` (all `orca` fields are optional; `bin` and `environment` are file-only).
- **Cursor:** Orca's structured chat needs Cursor CLI 2026.10.21 or later. Update it with `cursor-agent update`, or `brew upgrade --cask cursor-cli` for the Homebrew cask.
- **Branches:** Orca adds its own prefix to branch names (for example `bot/<slug>-<suffix>`), so the branch in Orca can differ from the one Serra asked for.
- **Platform:** macOS today. Serra's Orca backend is verified on macOS only and doesn't claim Linux or Windows.
- **Persistence:** runs live out-of-process in Orca and persist across Serra restarts.
- **Worktrees and files:** worktrees live in `~/orca/workspaces/`. **Jobs › Clean up** only removes T3's; Orca manages its own. For Orca runs, images and files saved in `~/orca/workspaces/` can be shared back to Slack and **Jobs › Chat**.
- **Transcripts and follow-ups:** Orca runs have no web link; **Jobs › Chat** shows the transcript. Follow-ups queue via `orca agent send` (falling back to `orca orchestration send` on older Orca builds) while a turn runs, and waiting or blocked prompts notify in chat so you can answer in Orca.
- **Meetings and weekly review:** these still run on T3, since Orca's CLI doesn't expose read-only mode or raw tool results yet.
- **Rollback safety:** an older bot build ignores `"orca"` in `agent-backend.json` and falls back to T3 safely.

## Capy

[Capy](https://capy.ai) runs each job as a **thread on Capy's servers**: its agent checks the repository out in its own
cloud machine (or on your own machine through a [Capy Dock](https://docs.capy.ai/dock)), works there, and opens the pull
request itself. Serra drives it over [Capy's REST API](https://docs.capy.ai/api-reference/overview)
(`https://api.capy.ai/api/v1`) with your API key. Nothing runs on this computer.

- **What you need:** a Capy account whose organization has the job's GitHub repository in a **project**, and an API key
  (Capy › **Settings › API**, it starts with `capy_`). The API can't run Capy's free models, so threads need a connected
  subscription, your own model keys, or Capy credits; a thread on a Dock needs no machine time.
- **Setup:** pick **Capy** in **Settings › Worker › Agent**, paste the key and press **Save key**. Serra checks it with
  Capy (it must list your projects) before keeping it. Then optionally pick a **Project** (empty: the one project that
  holds the job's repository, matched from its `origin` remote), a **Model** (empty: Capy's default) and a **Dock** id
  (empty: Capy's cloud), and **Save**. Without the app: `pbpaste | serra agent set capy --key-stdin [--project <id>]
  [--model <id>] [--dock <id>]`, or set `CAPY_API_KEY` for the first run.
- **The key:** kept in the Keychain on macOS (the profile's item, account `capy-api-key`), in the profile's `.env` as
  `CAPY_API_KEY` (mode 600) elsewhere, or as the `op://` reference you paste. `agent-backend.json` only says which, under
  `capy.key`. It's read before each request, sent only as `Authorization: Bearer` to `api.capy.ai`, and never shown or
  logged. **Remove** deletes it (a 1Password item stays yours) and moves new work back to T3.
- **Branches:** Capy's API takes no branch, so the brief ends with one line asking it to start from the profile's base
  branch and use Serra's branch name; Capy may still pick its own (`capy/<title>`).
- **Transcripts and follow-ups:** **Jobs › Chat** shows the thread's messages; Capy's one-line tool steps aren't shown.
  Follow-ups queue for the next turn (`delivery: "queue"`). A question Capy asks in the conversation is posted as its
  reply, and your answer in the chat is the follow-up. A thread that waits on something only Capy can take (an
  approval, a credential, credits: Capy's `needsYou`) shows as **Waiting in Capy**, and the chat says to answer in
  Capy. Capy's own `waiting` (CI, a timer, a subagent) counts as still running, and a reply Capy writes after waking by
  itself (CI, a review) or after Serra gave up on a turn is posted as a new reply. A wake Serra never saw (Capy
  finished and woke again while Serra was stopped) reads as part of the reply already posted.
- **Restarts:** threads live on Capy, so they carry on while Serra is stopped and Serra follows them again when it starts.
  A start retried after a crash returns the thread Capy already made. A long thread is read to its end before Serra
  answers from it, over a few checks if need be.
- **Unreachable:** when Capy can't be reached, refuses the key, or wants billing, the job's thread is told once, with what
  fixes it, and the job carries on once it's fixed.
- **Done:** Serra leaves finished threads in Capy as they are (an archived thread no longer wakes for its PR), so archive
  them in Capy when you're done. **Jobs › Clean up** never touches Capy threads.
- **Meetings and the weekly review** stay on T3: Capy's API has no read-only runs and no raw tool results.
- **Rollback safety:** an older bot build ignores `"capy"` in `agent-backend.json` and runs new work on T3; a rollback
  warns that saved Capy threads aren't followed until the bot is updated again.

What Capy can't do that Orca can: run on this computer's own checkout and worktree (`~/orca/workspaces/`) with your
locally installed agents; share images and files the agent saved back to Slack and Jobs › Chat (a Capy machine's files
aren't on this computer, and an image sent in arrives as its path only); use a Serra-chosen branch name; open the run
from a web link in Serra (Capy's thread URL isn't in its API). Capy's backend can stop a running turn (`/interrupt`)
and steer one that's going, which Orca's can't, but Serra has no control that uses either for jobs yet.

## Adding your own ACP agent

Any command that speaks ACP over stdio can be added:

- **In the app:** Settings › Worker › **Agent** › the **Add ACP agent** card: a name and the command with its
  arguments. Serra shows the exact command in a system dialog and saves it only when you confirm.
- **In the file:** **Open agent-backend.json** opens `agent-backend.json` in the profile (`~/.local/share/serra/<bot-id>/`):

```json
{ "agents": [{ "id": "my-agent", "name": "My agent", "command": "my-agent", "args": ["acp"], "env": {} }] }
```

### An agent bound to one app (eve)

Some agents run one app and refuse any other folder: [eve](https://eve.dev)'s `eve acp` must start in the eve app's
folder and opens sessions only there. Give such an agent a `cwd`, an absolute path:

```json
{ "agents": [{ "id": "eve", "name": "eve", "command": "/Users/you/my-agent/node_modules/.bin/eve", "args": ["acp"], "cwd": "/Users/you/my-agent" }] }
```

Serra then starts the agent in that folder and opens every job there instead of a worktree. eve has no
model choice, image input or restart resume over ACP. It also runs one local server per app, and a meeting run or
**Test** starts its own copy of the agent, so those can't run on eve while a job does.

An eve agent deployed on Vercel needs no folder and no file editing: **Connect eve agent** in Settings › Worker (or
**eve** in **Add…** › **Profile**). What it needs, what leaves this Mac and how secrets are kept:
[eve-cloud.md](eve-cloud.md).

The agent cards update as soon as the file is saved, and an edit to an agent, or its model, applies to the next job
without a restart; a turn already going finishes on the setup it started with. `env` values stay in your file and are
never shown or logged. An agent can't be removed while it has a run going, since the run needs its command to carry on.

## What runs on it

Everything new: Slack jobs (replies, follow-ups, question cards), app tasks, the knowledge interview, meeting runs and
the weekly review. A job keeps the backend it started on, so switching never moves a job that's going.

## How it differs from T3

- **Where you see a run.** An ACP run has no web link. Jobs › **Chat** shows its messages as they stream, its tool calls
  and permissions, its images, a question it waits on with its choices, and a box to reply or answer. A T3 run opens
  there too, with its messages and an **Open in T3** link for the rest.
- **Restarts.** The agent runs inside Serra. When Serra restarts, it reopens the run (`session/load`) and the agent
  carries on the turn that was cut off. A question that was waiting is closed; the agent asks again if it still needs to.
  An agent that can't reopen a run (eve) ends it as **Failed** instead, and so does one that stops while a card waits.
- **Steering.** ACP has no way to add to a turn that's going, so a message waits for the turn to end.
- **Failures.** A turn that fails (the agent needs a sign-in, hit its usage limit, or stopped) shows as **Failed** in
  Jobs › Chat with the reason, and the job waits under **Needs you** until a follow-up runs.
- **Worktrees.** Serra makes them itself, in `~/.serra/worktrees/`. Jobs › Clean up only removes T3's for now.

## Images

- **In:** a screenshot sent in Slack is saved in the profile's `attachments/` and its path given to the agent, as on
  T3. An ACP agent that takes images also gets the image itself. One that doesn't gets the path only, and Serra says
  so in the thread.
- **Out:** an image the agent saves and names in its reply is uploaded to the thread, as on T3. An image an ACP agent
  sends inline is saved and uploaded the same way.
- **Jobs › Chat** shows the same images: from `attachments/`, and from the folders a reply may share images from
  (worktrees, QA runs, temp files). An image elsewhere, such as on the Desktop, shows as its name only.

## Permissions

Never wider than T3 gives the same kind of run:

- **Jobs, tasks, the interview:** the agent's full-access mode, as a T3 job runs. What it still asks for, and every
  question it asks, waits as a question card in Slack (or in Jobs › Chat for an app task). Serra never allows a tool on
  its own, also for an agent with no full-access mode, such as eve, with or without a `cwd`. A request the card can't
  show, a stop, or the agent going away is a Deny.
- **Meeting extraction, Test, the weekly review:** read-only. The agent is put in a mode that asks before any tool,
  Serra refuses every request, and stops the run, as in T3's approval-required mode.
- **A meeting link read:** may use a read, search or fetch tool once per request; anything else is refused.

Serra talks to the agent over stdio and opens no server.

## Files

- `agent-backend.json`: the backend you picked (`t3`, `acp`, `orca` or `capy`), the model per agent, `orca` and `capy`
  settings (for Capy, where its key is, never the key), and agents you added.
- `agent-runs/<session>.json`: each ACP run's transcript, and what a restart needs to carry it on.
- `capy-runs.json`: where Serra saw each Capy thread settle (message ids only), so a reply Capy writes after waking by
  itself is posted once, by the bot and the app alike, across restarts.
