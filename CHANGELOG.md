# Changelog

Serra follows [Semantic Versioning](https://semver.org) once it reaches 1.0. Until then, any alpha may change the profile or state format; such changes are called out here.

## Unreleased

- **Large knowledge bases keep their rules for the whole run:** with `knowledge.pull` on, a job whose brief carries the kernel keeps its standing context (the request, Limits, About you with the off-limits rules, how to search) in the profile's `.standing/` folder. Claude Code over ACP gets it back after every compaction through a hook passed with the session; T3 and other agents get it again with every third follow-up. ACP agents on this computer also get a read-only notes MCP server over the job's own snapshot, named anew for each session, and read-only runs on Claude Code may use only its two tools. See `docs/knowledge-search.md`.
- **Large knowledge bases (off by default):** with `"knowledge": { "pull": true }` in `profile.json`, once the knowledge index a reply's audience may see passes 8,700 characters (about 60 pages), a job's brief carries a small kernel instead of the whole index: About me and the off-limits rules, the notes closest to the request, and any rules that disagree. The worker searches the rest with `pnpm bot kb search`. Smaller knowledge bases keep the whole index. It halves the cost at 520 pages, but the held-out check could not rule out a small drop in answers, so it stays off until you turn it on. See `docs/knowledge-search.md`.
- **Knowledge search for workers:** `pnpm bot kb search|read <snapshot> …` searches a worker's knowledge snapshot with SQLite FTS5 (stemmed words, page names and descriptions weighted, the best section of up to 8 pages, each with its dates and index marks), and `pnpm bot kb mcp <snapshot>` serves the same as a read-only `notes` MCP server with `kb_search` and `kb_read`. Nothing uses it yet; the next change lets large knowledge bases use it instead of sending the whole index.
- Fixed: an Orca thread whose job had already finished said "Orca isn’t running" whenever Orca was closed, for up to two weeks after its last message and again after every restart. Only a job that is still running says so now.

## 0.1.0-alpha.13 (2026-12-09)

- **Serra on Linux:** each release now has the app for Linux desktops as an AppImage, for x64 and arm64, next to the Mac's `.dmg`, with one `SHA256SUMS` for all of them. Download the one for your architecture, check it, `chmod +x` it and run it. It updates itself like the Mac app: it checks the download against `SHA256SUMS`, swaps the file you started, and puts the old one back if the new one doesn't start. **Settings › Appearance › Applications menu** adds it to your desktop's app launcher. See `docs/app/install.md` and `docs/linux.md`. Nothing changes for the Mac app.
- **Orca agent backend:** run jobs on [Orca](https://github.com/stablyai/orca) out-of-process on macOS. Pick **Orca** in **Settings › Worker › Agent** (or `serra agent set orca [--agent <id>] [--model <model>] [--effort <level>]`, stored under `orca` in `agent-backend.json`) with an inner provider, optional model (listed from Orca when running, or typed when closed), and optional reasoning effort. Runs persist across Serra restarts, show their transcript and follow-ups in **Jobs › Chat**, share images and files from `~/orca/workspaces/`, and notify in chat when waiting, blocked, or unreachable in Orca. Meetings and the weekly knowledge review stay on T3, and older bot builds ignore `"orca"` and fall back safely. See `docs/agent-backends.md`.

## 0.1.0-alpha.12 (2026-12-03)

- **The `serra` command:** any agent you use (Claude Code, Codex and others) can set up and manage Serra from a shell: see the bot's status, pick a profile, connect Slack, Telegram, Discord or ClickUp and send a test message, pick the agent, search and suggest knowledge, and read jobs. Every command takes `--json`, never asks a question, has stable exit codes, and says how to fix an error. Tokens come only from stdin or the environment and are never shown. A suggestion waits in **Knowledge › Proposals** for your approval; approvals, the brief and deletions stay in the app. Install it from **Settings › Command line**; on Linux `scripts/install.sh` adds it. The app follows a profile picked with `serra profile use`. On Linux, `serra` was `pnpm bot`: its other commands are still `pnpm bot <command>`. See `docs/cli.md`.
- **App update notifications and persistent sidebar status:** when a newer app release is found, Serra notifies once (a macOS notification when unfocused or closed, or an in-app card with **Download** and **What's new** on any screen), sends a macOS notification if a background download finishes while unfocused, and keeps a persistent row above **Settings** in the sidebar, a badge on **Settings › App › Updates**, a menubar item, and **Check for Updates…** in the app menu even if you dismiss the notification.

## 0.1.0-alpha.11 (2026-11-30)

- **ClickUp Chat:** talk to your bot from ClickUp. ClickUp has no bots, so make a ClickUp member for Serra, then **Settings › Channels** › ClickUp › **Connect** and paste that member's API token (kept in the Keychain, or a 1Password reference); pick the workspace if it is in several. DM the member the code shown to make it yours. DM it for private jobs, or mention it in a channel and it answers in the message's thread; reply there to follow up, and answer questions and approvals by replying with the number. ClickUp's chat API is experimental and has no push, so Serra checks for messages every 10 seconds, within ClickUp's rate limit. No buttons or files there. Owner only for now. See `docs/clickup.md`.
- **Safer note reviews:** the review says each warning in one short sentence, and leads with **Merge into…** when approving would undo a newer change. A brief update folds its unchanged lines under a plain summary. A note from a chat thread that someone besides you wrote in names them and asks you to confirm a second time, since it may hold their words rather than yours.
- **Notes that keep a page whole:** when your bot rewrites a page, the page keeps its own `type` and `description`, and the review shows the words a new rule adds to the page's description and index line, so the bot can find the rule later.
- Your bot also writes a note, for you to approve, when you state a lasting fact about your role, duties or hours without asking it to remember.
- Brief & policy offers a profile with an older brief one added line about writing notes, changing nothing else.
- Fixed: with two notes waiting for the same page, approving the second could silently remove what the first had just added. The second's review now keeps it and says so.
- Fixed: a note naming a page that doesn't exist was quietly added as a second page; the review now says so.
- Fixed: a note your bot wrote without `type`, `description` or `written` in its header could not be approved. Serra now fills those in for review and says which it filled. The brief for new profiles names the header fields; an existing brief keeps its own text.
- Fixed: the profiles menu at the top of the sidebar closed only with Esc or a click on its own button. A click anywhere else in the window now closes it.

**Upgrading from alpha.10**

- Nothing to set up again: your profile, jobs and chats carry on. The bot moves to alpha.11 once no job is running, or with **Update now** in Settings › Updates.
- Until the bot has moved, connecting ClickUp says to update the bot first: alpha.10 can't run it.
- If you roll the bot back to alpha.10 (**Undo last switch**, or `pnpm bot rollback`), ClickUp shows **Paused**. Nothing is disconnected: it comes back with the next update.
- A note that was already waiting from alpha.10 shows no **Merge into…** warning for page changes made before the upgrade; check it against the page before you approve.

## 0.1.0-alpha.10 (2026-11-29)

- **Telegram and Discord:** talk to your bot from either, beside Slack or without it. **Settings › Add… › Chat**, or **Settings › Channels** › **Connect**: paste your bot's token (kept in the Keychain, or a 1Password reference), then tap Start in Telegram, or DM the bot its code in Discord, to make it yours. Jobs, follow-ups, files and approval buttons work as in Slack. No open port, no server. Owner only for now. See `docs/telegram.md` and `docs/discord.md`.
- **Approvals follow you:** when an agent working on your own request asks to run a tool, the approval also reaches you in your private chat with the bot on your other connected chats. The first answer counts, and every copy says it's done. With only Slack connected, nothing changes.
- **A shorter first run:** setup asks where you want to talk to your agent (**Slack**, **Telegram** or **Discord**), connects only that chat and takes you to the first job. T3 Code is no longer required: pick it, or Claude Code, Codex, Gemini CLI or OpenCode.
- **eve on Vercel:** a profile's agent can be an eve agent deployed on Vercel, signed in with your own `vercel login`. Serra says what leaves your Mac and asks before connecting. Approvals and questions wait for you. See `docs/eve-cloud.md`.
- **Profiles:** run more than one bot from one app, each with its own chats, knowledge, agent and settings. **Settings › Add… › Profile**, then switch from the sidebar or with ⌘1…⌘9. Every bot stays live: the menubar shows each one's state, and notifications name their bot. With one bot, the app looks as before.
- **Linux:** the bot runs on a Linux machine without the app, as a systemd user service. `./scripts/install.sh` installs it from a checkout, with no sudo and no open port. See `docs/linux.md`.
- **Servers:** pair the Mac app with a Linux server, by code or over SSH, and see its profiles beside your own. Move a profile there and back, restore a backup, and update the server from the app. If a moved bot doesn't start, the move is undone, including any Keychain items it added on this Mac. Opening a server's profile in the window comes next. See `docs/linux.md`.
- Jobs says **Asked in chat** for a question waiting on you.
- Fixed: rolling the bot back said the previous installation was restored even when that bot couldn't start. It now succeeds only once the earlier bot has connected; if it doesn't, the current one is put back and the reason is shown. A bot you stopped stays stopped.
- Fixed: an ACP agent that never answered its start could keep the bot from stopping and leave its process running.

**Upgrading from alpha.9**

- Nothing to set up again: your profile, jobs and Slack carry on. The bot moves to alpha.10 once no job is running, or with **Update now** in Settings › Updates.
- Until the bot has moved, connecting Telegram, Discord or eve on Vercel says to update the bot first: alpha.9 can't run them.
- If you roll the bot back to alpha.9 (**Undo last switch**, or `pnpm bot rollback`), Telegram and Discord show **Paused** and jobs on eve don't run. Nothing is disconnected: they come back with the next update. An app that follows releases updates the bot again on its own.
- **Profile format:** Telegram and Discord add `channels` to `profile.json` and keep their token sources in a new `chat-secrets.json`. alpha.9 still starts with both.

## 0.1.0-alpha.9 (2026-11-28)

- Fixed: an ACP run whose agent stopped or lost its connection while an approval card waited (eve, which can't reopen a run) stayed **Working** forever. It now ends **Failed** with "… stopped while waiting for your approval", the card closes, and the tool never runs.
- Fixed: an ACP agent with no full-access mode, such as eve by URL without a `cwd`, ran every tool it asked for without a card. Each approval now waits for **Allow** in Slack or Jobs › Chat, whatever the agent's setup.
- **Knowledge conflicts, calmer:** a rule the bot learned again on a later day, with the day written in the line, is no longer a conflict. Dates, `(date, source)` notes, links and meeting tags are left out when lines are compared; real changes (a number, a day, a name, a "never") are still caught. Your pages aren't rewritten: old dated lines simply stop being flagged.
- **Needs you, calmer:** one quiet row per job, and far fewer words. Each pair of rules that disagree leads with what differs ("3 hours" vs "4 hours") and opens to **Compare**: two cards, one **Keep** each. Every repeated rule is in one **Repeated rules** row: **Keep newer for all** handles the safe ones (one backup per page, undoable), and only the rules that need a choice show, each saying why in a few words. **Keep both** stops listing a pair without touching the page. Overview's tiles drop the duplicate **To review** count.
- Fixed: **Keep** on one pair hid every other row for that page until Overview reloaded. The weekly review can now tidy part of a page, and the brief asks the bot to keep the learned date in `sources:` and reword a rule in place instead of adding it again.
- Fixed: **Keep older** (in Review or Compare) dated the newer rule's "Until" line before that rule was learned, such as "Until 2026-11-16" for a rule from 2026-11-17. It now uses today.
- **Knowledge › Graph** now uses the whole window: the map fills the space beside the sidebar, spreads its islands to the window's shape and refits when you resize it, instead of sitting in a box in the middle.

## 0.1.0-alpha.8 (2026-11-27)

- **Images in Jobs › Chat:** pictures a worker saves in its worktree, a QA run or a temp folder now show in the chat, as they do in Slack, even when the path has spaces. Attached images keep their own name.
- **Run an ACP agent in its own folder:** give a custom agent a `cwd` in `agent-backend.json` and it starts there and works there for every job, instead of in a worktree. Each approval waits for a person. Made for app-bound agents such as eve. See `docs/agent-backends.md`.
- Fixed: an ACP run whose turn failed (not signed in, a usage limit, the agent gone) showed as **Done**. It now shows as **Failed** with the reason and waits under **Needs you**. Codex's usage limit says so, instead of "stopped with an error".
- When an agent asks you a question and its answer field repeats the question, the question now shows once.

## 0.1.0-alpha.7 (2026-11-27)

- **Jobs › Chat:** a run opens as a chat, on ACP agents and T3. You see the request, the reply as it streams, tool calls folded into compact rows, permissions and how they were settled, and images in and out. Answer or follow up from the box at the bottom; T3 runs keep **Open in T3**. It replaces the Transcript window.
- **A calmer, high-end look:** new dark and light colours, 32px fields with a soft focus ring, one dropdown style everywhere, and disabled buttons that read as off. **Settings** is one sidebar entry (⌘,) with its own grouped menu (Esc goes back), and each settings page has one **Save** bar (⌘S) that says when changes apply.
- **Knowledge, redesigned:** Overview opens on four numbers and a grouped **Needs you** list; Pages, Proposals and About me are quicker to read. New **Graph** shows what your bot knows as a map.
- **Jobs and settings, redone:** Jobs rows lead with the task, a short status and only the links a job has. Worker picks the agent from cards, Repositories is one table, Secrets has a row per token, and rare settings sit under **Advanced**.
- **Setup, Diagnostics, Tools and ⌘K, tidied:** setup keeps Back and Continue in view and says where each Slack token is. Diagnostics lists failing checks first, each with a button to fix it, and shows home-folder paths as `~`.
- **Contrast and layout:** text reads at 4.5:1 or more on every screen in light and dark, field edges and to-do rings at 3:1, and no screen scrolls sideways at narrow widths.

## 0.1.0-alpha.6 (2026-11-26)

- **Agent backends.** T3 stays the default. Jobs, app tasks, the knowledge interview, meetings and the weekly review can now run on an ACP agent instead: Claude Code, Codex, OpenCode, Gemini CLI or your own. Pick it in Settings › Worker › **Agent backend**. See `docs/agent-backends.md`.
- **Custom ACP agents:** add your own with **Add ACP agent**, or in `agent-backend.json`. Thanks @JonRoosevelt (#40).
- An ACP agent's tool approvals go to the bot's owner only.
- **Knowledge › Overview** shows how your notes help: how many replies used them this week, and a short **To do** when something needs you.
- **Weekly knowledge review:** suggests fixes to your notes. Nothing changes until you approve.
- When two rules disagree, keep one with one click (with Undo). Pages can be retired and restored. Brief & policy moved to Settings.
- Fixed: Meetings **Test** said a source was missing when it was added after T3 started.

**Upgrading from alpha.5**

- Nothing to change: T3 stays the default.
- The first time Serra saves `state.json`, it keeps a copy as `state.json.backup-<time>`.
- Rolling back to alpha.5: T3 jobs carry on. ACP jobs are dropped; they're still in that backup.

## 0.1.0-alpha.5 (2026-11-24)

- Fixed: About me now renders a page's Markdown instead of showing it as raw lines — headings, bullets, tables, quotes, fenced code, bold, italics, `code` and links (only http and https open, outside the app), so a preview reads the way the brief carries it.
- Fixed: Settings › Meetings forgot a source's **Test** result as soon as you left the screen, so a source that passed showed "Not tested" again. Serra now keeps the last answer per source in `meeting-sources.json` in the profile, shows when it ran ("Tested 2 h ago") with a **Test again** button, and shows the source untested again after a week or once the T3 provider or model changes. Opening the screen still makes no model call.
- Settings › People now shows the Slack name of each allowed person, not only the owner's. Names come from the running bot, like in Jobs, so the app still never reads the bot token; until a name is known, the row shows "Name not known yet" beside the member ID.

## 0.1.0-alpha.4 (2026-11-22)

- Meetings (off until you turn it on in Settings › Meetings): send a new DM to the bot starting with "remember this meeting", with a Granola or Google Meet transcript link, a transcript file or pasted text. Serra keeps only the decisions you approve in Proposals, on pages your team may read, never stores the transcript, lists action items in a digest, and Forget meeting removes everything a meeting added. Reading a link and picking out decisions each run as a T3 thread in Serra's own empty folder (a T3 project called "Serra meetings"), on the provider and model you use in T3, so it works with Claude, Codex, Cursor and T3's other providers. These runs aren't sandboxed: they have the same access as any T3 thread, and only Serra's brief asks them to change nothing, which is why capture is off by default. Settings › Meetings shows which T3 provider runs meetings, and **Test** on a source runs one short T3 run only when you press it. See `docs/meetings.md`.
- Meetings are more reliable. A Granola or Meet transcript is now the read tool's own result, taken from T3's record of the run, so quotes are checked against the real text; a transcript that was cut short is refused as too long instead of accepted. Extraction and Test run in T3's approval-required mode, and a run Serra gives up on (a timeout, or a stop for approval) is stopped in T3; for a link run, which T3 doesn't let Serra stop, you get its link. Files a run leaves in Serra's meetings folder are moved aside instead of blocking every later run. A decision that changes a rule already on the page is proposed as a replace, wherever the old line is, and approving it removes that line. Sending the same meeting twice gets a short reply instead of a second set of proposals.
- Settings › Tools now takes its provider list from T3: Cursor, Antigravity and the others appear when they're on, marked "Not supported yet" where Serra can't read their MCP setup.
- **State format:** `state.json` now saves each job's lifecycle as one `phase` (idle, following a run, or waiting in T3), so a job can no longer be saved as "not followed" with a run still counted as going (the SERRA-54 class of stuck "running" job). The first time the bot writes the file it keeps a copy as `state.json.backup-<time>`, and it keeps writing the old fields beside `phase`, so an older bot or app after a rollback reads the same jobs. A job waiting on you in T3 is now checked every poll, so it carries on within seconds of your answer. A run the worker starts on its own (following CI) now makes its job followed until it ends, so it shows as running, including before an update. A job with a question card open shows the question in Jobs, not "waiting in T3". A question card left open after T3 stopped waiting is closed when the bot starts.
- Every message carrying the worker's words (replies, status and progress lines, question cards, uploads, review requests, an error's detail in the owner's DM) is now checked against who can see its thread at the moment it is written, not only earlier in the poll. If that last check fails, the thread gets the usual "made private" or "couldn't confirm" notice instead. A question card closed this way shows the fixed "closed" text.
- When a request fails in your own DM, Serra now says why in one short sentence (for example "T3 Code isn't running. Open it, then try again.") instead of the raw error, which stays in the log and Jobs; elsewhere the thread gets a plain notice. A request held during an update is no longer lost if the bot crashes while starting it, and a crash right after a reply no longer posts it twice.
- The app may ask for a star on GitHub, with a small card that never blocks anything: only after a few finished jobs over two days, when nothing is running and you're idle, at most three times, and never again once you star or pick **Don't ask again**. Settings › Updates and ⌘K have a permanent **Star on GitHub** link.
- Setup is now its own full-window flow: a short welcome, then You & repo, Connect Slack, Confirm you and Install and start, with a step rail, focus on each step's heading and announcements for screen readers. It finds what already exists first: a profile made by `pnpm run setup` or an older app, tokens in `.env` or the Keychain (checked, not asked for again), the owner, and a service installed under launchd. It resumes at the first missing step, and with several profiles it asks which one. The profile form is kept if you quit halfway, and the install step waits until the bot actually answers.
- Until setup is done, the sidebar has a **Finish setup** row with the steps left, and every screen that needs a profile shows the same calm **Finish setup** state instead of an error. Setup is also under **Serra › Set Up Serra…** in the menu bar and in ⌘K.
- Fixed: an update download that stalls now stops after a minute without any data and says so, with **Try again**, instead of staying on "Downloading…" until you cancel. A slow download that keeps receiving data is never cut off.
- ⌘K now opens with a screen selected, not **Restart bot**, so ⌘K then ↩ never restarts the bot; Restart bot is listed last.
- A person card without a `# Name` heading is now named after its file in About me instead of being left out.
- Connect Slack: when Slack refuses the tokens, the Slack-app card says so instead of "Your app's tokens are here." Meetings has its own sidebar icon, the welcome screen names any T3 Code provider, and the worker's brief no longer names one provider's question tool.
- A token check that never reached Slack (offline, a timeout) now says "Couldn't reach Slack" instead of "Slack rejected", on Secrets as well as in setup.
- Fixed: opening Serra with the bot token in 1Password asked for 1Password approval on every launch. The app no longer reads the bot token to show Slack names in Jobs: the running bot names the IDs and the app keeps the names in the profile (`slack-names.json`, names only). New names need the bot running on this version; the bot's own 1Password prompt when it starts is unchanged.
- Fixed: Jobs listed Slack threads as running when T3 wasn't running them. A run that started and finished between two of the bot's checks left a stale "seen run" behind, and state carried over from an older install could keep 👀, loading or a progress line forever. The bot now forgets a seen run once a later reply is posted, checks every job saved as running against T3 when it starts (clearing the 👀, loading status and progress line of threads T3 isn't running, and following the ones it is), and the Jobs list asks T3 before showing a Slack job as running.
- Upgrading from alpha.2: an **Update source** left over that can't work (the folder is gone, or it isn't Serra's code) is cleared shortly after launch, after backing up `profile.json`, so the bot follows the app; Updates says so in one line. Developer mode has **Follow app updates** to leave it the same way.
- Updates no longer says new requests wait while a bot from before alpha.3 (which doesn't hold them) finishes its jobs. GitHub release notes now end with how to upgrade from alpha.2 or older.
- Docs: the README now starts from the released app (download, checksum, install, first run), says how updates work and what a reinstall keeps, and how to migrate from a checkout-run Serra or another self-hosted bot. Running from source moved to CONTRIBUTING.

## 0.1.0-alpha.3 (2026-11-21)

**Upgrading from alpha.2:** install this one by hand, one last time. Download `Serra-0.1.0-alpha.3-arm64.dmg` below, quit Serra, drag the new Serra to Applications and replace the old copy. From alpha.3 on, Serra updates itself: Settings › Updates finds new releases, and **Restart to update** installs them. After you open alpha.3, the bot moves to the new version on its own once no job is running.

- Updates in the app follow GitHub Releases: it checks for a newer version (pre-releases included while you're on an alpha), shows the release notes, downloads and verifies it against the release's `SHA256SUMS`, and **Restart to update** replaces the app and opens it again (or opens the installer when it can't replace itself). The bot then moves to the new version on its own when no job is running. The commit-based flow is now a developer mode, shown only when Settings › Worker › Developer: update from a checkout is set, with clearer names (Build from checkout, Restart bot on it, Undo last switch). Bot builds record the app version, so the screen shows `0.1.0-alpha.3` instead of a timestamp.
- Updating the bot no longer waits indefinitely for a quiet moment: from **Restart to update** (or when the bot is found behind the app), new requests are held with an hourglass until the bot has restarted, while running jobs finish. Held requests start on the restarted bot. The pause lapses on its own after 30 minutes, so the bot never stays deaf.
- Fixed: Roll back on Updates (and `pnpm bot rollback`) right after setup stopped the bot and removed its service, with nothing to go back to. It is now off until there is an earlier bot.
- Old bot builds in the profile's `releases/` folder are removed after each switch, keeping the current one and the one before it.
- The app is still ad-hoc signed and not notarized: macOS asks once (System Settings › Privacy & Security › Open Anyway). Only an Apple silicon build is published; signing and a universal build are planned for the beta.

## 0.1.0-alpha.2 (2026-11-21)

First public alpha, for trying Serra locally on macOS. Serra bridges a chat app to your local coding agents; this alpha supports one chat channel, Slack.

- Slack channel: mentions and DMs become T3 Code threads in fresh Git worktrees; replies, clarifying questions (with buttons), images and files go back to the Slack thread.
- Private per-bot profiles outside the checkout: settings, tokens (`.env`, Keychain or 1Password), brief and policy, knowledge, state and logs.
- `pnpm run setup` and `./scripts/install.sh` for a new bot; `pnpm run doctor` to check the configuration, T3, GitHub and Slack.
- Background service under launchd with prepare, activate, status, restart and rollback.
- Knowledge interview and a proposals queue for teaching the bot how you work.
- Knowledge › About me: every job's brief carries what you've confirmed about yourself (your `owner/` pages and a one-line roster of `people/`), capped at 4,000 characters, for the audience that will see the reply. Pages say who may hear them with `audience: owner | team | external`; **a page without it is now yours only**, so teammates' briefs leave it out until you share it: About me lists such pages and shares the ones you pick in one step, and Pages has a picker on each page. Off-limits pages come first in About me and are never cut for size (1,500 characters for all of them); outsiders' replies carry a fixed rule that names no internal topic, and teammates' replies one too when your off-limits page is yours only. Each worker reads a snapshot of the pages its audience may hear, and Serra checks who can see a thread right before posting anything the worker wrote: a page taken back since, or a thread Slack can't describe, holds the reply. **After upgrading, a thread already running in a channel or a teammate's DM carries on in a fresh session on its next message, and a reply it finishes is held:** Serra doesn't know which pages it read. The interview asks about people, voice (optional samples) and off-limits topics, and records an audience for each page.
- Knowledge approvals are app-only and bound to what you reviewed: `pnpm bot proposals` lists and shows, workers are told never to promote, and a file edited outside Serra isn't used until you review its diff and accept or restore it in Pages. Merge replaces a page instead of appending, and an approval is refused when the proposal or the page changed since you saw it, or when it would write over a file changed outside Serra. The owner's first message in a thread is marked as the owner's. Existing profiles get the updated brief as a proposal in Brief & policy.
- Knowledge evals: deterministic safety tests in CI and a live, graded knows-you eval on an invented owner (`evals/`).
- Automatic investigations of messages in configured alert channels.
- `updates` in profile.json (Settings › Worker › Update source): the Serra checkout and branch that Updates counts new commits in and Prepare copies from, so a packaged app can follow the repository.
- macOS menubar app: the `.dmg` is attached to this GitHub Release (ad-hoc signed, not notarized: allow it once under System Settings › Privacy & Security › Open Anyway), or build it with `pnpm app:package`. It has a first-run wizard, Jobs, Knowledge, Brief and policy, Settings, Secrets, Tools, Updates and Diagnostics.
- Tools (app and `pnpm bot tools`), read-only: each provider's MCP servers from `claude mcp list` and `codex mcp list` (claude.ai connectors and plugins included, with their status), the command-line tools on your Mac (installed, version, signed in), and recommended services with commands to copy. A comment after `enabled = false` in Codex's config no longer reads as on.
- Releases are cut in CI: a release PR raises the version and dates this changelog, and merging it tags the commit and publishes a GitHub Release with the app (docs/releasing.md). CI also builds the app on every PR.
