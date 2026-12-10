<p align="center"><img src="assets/brand/serra-lockup.png" alt="Serra" width="360"></p>

<h1 align="center">Your coding agents, in the chats you use</h1>

<p align="center">Message your bot in Slack, Telegram, Discord or ClickUp. A coding agent on your Mac works on it in its own
Git worktree, and the answer, or a draft PR, comes back to the chat.</p>

<p align="center"><a href="https://serraagents.com">Website</a></p>

<p align="center">
  <a href="https://github.com/isacssw/serra/releases"><img alt="Release" src="https://img.shields.io/github/v/release/isacssw/serra?include_prereleases&label=release&color=1a1a1c"></a>
  <a href="https://github.com/isacssw/serra/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/isacssw/serra/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/github/license/isacssw/serra?color=1a1a1c"></a>
</p>

<p align="center"><img src="assets/readme/demo.gif" alt="Requests arrive in Slack, Telegram, Discord and ClickUp, run as jobs in the Serra app, and each answer or draft PR comes back to its chat" width="800"><br><sub>Demo workspace and data</sub></p>

> **Alpha** (latest: [`0.1.0-alpha.11`](https://github.com/isacssw/serra/releases/tag/v0.1.0-alpha.11)). The app is for Macs with Apple silicon and
> isn't notarized: open it once with **Open Anyway** ([how](#2-install-it)). Expect rough edges, and read
> [Alpha limits](#alpha-limits) before you point it at a repository that matters.

- [What it does](#what-it-does) · [Quick start](#quick-start) · [Agent backends](#agent-backends) · [Privacy and security](#privacy-and-security) · [Knowledge](#knowledge)
- [Configuration](#configuration) · [Updating](#updating) · [Alpha limits](#alpha-limits) · [Troubleshooting](#troubleshooting) · [Uninstall](#uninstall) · [Development](#development)

## What it does

- **Any chat.** Mention or DM your bot in Slack, [Telegram](docs/telegram.md), [Discord](docs/discord.md) or
  [ClickUp Chat](docs/clickup.md).
- **Any agent.** T3 Code, Orca, Capy, Claude Code, Codex, OpenCode, Gemini CLI, any ACP agent, or eve on Vercel.
- **Your machine, your logins.** Each job on your machine runs in a fresh Git worktree with your own GitHub and agent
  sign-in. No model API keys to hand over.
- **Careful by default.** The default brief asks for draft PRs and never to merge, force-push or touch production.
  Change it in **Settings › Brief & policy**.
- **Approve from anywhere.** Questions and approvals come as buttons in the chat (numbered replies in ClickUp). Tool
  approvals for your own requests also reach your other chats.
- **A menubar app.** Its Jobs screen shows what needs you, what's running and what finished today.
- **It learns how you work.** A knowledge base every job reads. Nothing is added without your approval.
- **Many bots, one app.** Each profile has its own chats, agent and knowledge, on your Mac, or bot-only on a Linux server.
- **Set up by your agent.** The `serra` command lets Claude Code, Codex or any agent you use set up and manage Serra
  for you: [docs/cli.md](docs/cli.md).

Each engineer runs their own bot, on their own Mac, with their own GitHub login.

## Quick start

This is the Mac app. The app also runs on a Linux desktop, as an AppImage ([install](docs/app/install.md#install-on-linux)).
To run only the bot on a Linux machine or server, without the app, see [Linux](#linux-bot-only).

### What you need

| What | Why | Check |
|---|---|---|
| A Mac with Apple silicon | Only an `arm64` build is published. On Intel, [build it yourself](CONTRIBUTING.md#build-the-app). | Apple menu › About This Mac |
| A coding agent, installed and signed in | One of the [agent backends](#agent-backends). Setup lists the ones it finds on this Mac. | `claude --version`, `codex --version`, `~/.t3/bin/t3 --help` |
| Node.js 24+, or 22.18+ on the 22 line, with pnpm | The app builds and runs the background bot with your Node. | `node -v`, `pnpm -v` (`corepack enable pnpm` if missing) |
| Git and the GitHub CLI, signed in | The agent commits, pushes and opens PRs as you. | `gh auth status` |
| A chat for the bot | A Slack app you may create, a Telegram bot (@BotFather), a Discord bot, or a ClickUp member for Serra. | — |

Your repository must be a Git checkout with a remote (normally `origin` on GitHub), with Git `user.name` and
`user.email` set. With T3 Code, add it as a T3 project too.

### 1. Get the app

Download the [latest release](https://github.com/isacssw/serra/releases/tag/v0.1.0-alpha.11) and check it:

```sh
cd ~/Downloads
curl -fLO https://github.com/isacssw/serra/releases/download/v0.1.0-alpha.11/Serra-0.1.0-alpha.11-arm64.dmg
curl -fLO https://github.com/isacssw/serra/releases/download/v0.1.0-alpha.11/SHA256SUMS
shasum -a 256 -c SHA256SUMS --ignore-missing
```

You want `Serra-0.1.0-alpha.11-arm64.dmg: OK`. Anything else: delete it and download again. Every alpha is a GitHub
**pre-release**, so the [Releases](https://github.com/isacssw/serra/releases) page may label an older one "Latest".

### 2. Install it

1. Open the `.dmg`, drag **Serra** to **Applications**, eject the disk image.
2. Open Serra. It isn't notarized, so macOS blocks the first launch. Allow it once:
   - **macOS 15 or later:** **Done** on the warning, then **System Settings › Privacy & Security** › **Open Anyway**.
   - **macOS 14 or earlier:** Control-click Serra in Applications › **Open** › **Open**.

Serra lives in the menubar. If macOS says the app "is damaged", see
[docs/app/install.md](docs/app/install.md#first-launch-past-gatekeeper).

### 3. First run

Serra opens on setup until it's done. Its one question is where you want to talk to your agent: **Slack**,
**Telegram** or **Discord**. Setup connects only that chat; add another, ClickUp included, later from **Settings › Channels**. It also finds
any existing profile (from `pnpm run setup`, an older app, or a setup left halfway) and resumes at the first missing step.

| Step | Slack | Telegram or Discord |
|---|---|---|
| **You & repo** | Your name, Slack member ID (Slack › your picture › **Profile** › **⋮** › **Copy member ID**), the repository folder and the bot's name. | Your name, the repository folder and the bot's name. |
| **Coding agent** (same step) | Shown when there's a choice: T3 Code (picked when found), or an ACP agent installed here (Claude Code, Codex, Gemini CLI, OpenCode). | The same. |
| **Connect** | **Create in Slack** opens Slack's "create from manifest" page with your manifest filled in. Install it, then paste the bot token (`xoxb-…`) and the app-level token (`xapp-…`, scope `connections:write`). | Paste the bot's token: from @BotFather, or from the Discord Developer Portal with Message Content Intent on. |
| **Confirm you / Make it yours** | Nothing to type: Slack checks your member ID. | After the install: open the bot in Telegram and tap **Start**, or add it to your Discord and DM it the code shown. |
| **Install and start** | Runs every check for the agent you picked (T3's for T3, the agent's own for an ACP agent), installs the bot as a launchd service, and waits until it answers. If a check fails, nothing is installed. | The same. |

Tokens go to the Keychain (1Password or `.env` if you choose). Your GitHub login comes from `gh`. The end of setup
says what to try first, such as `@friday what does this repository do?` in a Slack channel you invited it to.

If something fails, **Settings › Diagnostics** lists failing checks first, each with a button to the fix. Setup stays
under **Serra › Set Up Serra…** and ⌘K. Full setup details: [docs/app/install.md](docs/app/install.md#setup).

### Linux (bot only)

The bot also runs on a Linux machine or server, without the app, as a systemd user service. You set it up from a
checkout on the command line, with any of the chats and either T3 Code or an ACP agent such as Claude Code. The Mac
app can pair with it: [docs/linux.md](docs/linux.md).

### From the command line

Install `serra` from **Settings › Command line**, then let your agent run `serra --help`. It can connect chats, pick
the agent, search and suggest knowledge, and read jobs. Approvals, the brief and deletions stay in the app.
[docs/cli.md](docs/cli.md)

## Agent backends

Pick one in **Settings › Worker › Agent**; it applies to the next job, and a running job keeps the one it started on.

| Backend | What you need |
|---|---|
| **T3 Code** (default) | [T3 Code](https://github.com/pingdotgg/t3code) running with a provider signed in. Provider and model under **Settings › Worker**. |
| **Orca** | [Orca](https://github.com/stablyai/orca) installed and running with an agent enabled (`claude`, `codex`, `cursor`, `opencode`, etc.). |
| **Capy** | A [Capy](https://capy.ai) API key, and the job's GitHub repo in a Capy project. Runs in Capy's cloud (or your Capy Dock). |
| Claude Code | `claude` installed and signed in. Serra ships the ACP adapter. |
| Codex | `codex` installed and signed in. Serra ships the ACP adapter. |
| OpenCode | `opencode` on your `PATH`. |
| Gemini CLI | `gemini` on your `PATH`. |
| Your own | Any command that speaks the [Agent Client Protocol](https://agentclientprotocol.com) over stdio. |
| eve on Vercel | An [eve](https://eve.dev) agent deployed on Vercel, its URL, and `vercel login` on this Mac. **Connect eve agent**, or pick **eve** in **Add…** › **Profile**. See [docs/eve-cloud.md](docs/eve-cloud.md). |

Add your own with **Add ACP agent** on the same screen, or in the profile's `agent-backend.json`:

```json
{ "agents": [{ "id": "my-agent", "name": "My agent", "command": "my-agent", "args": ["acp"], "env": {} }] }
```

An agent bound to one app, such as [eve](https://eve.dev), takes a `cwd` (an absolute path). Serra then starts it in
that folder and runs every job there instead of a worktree, and every approval waits for a person.

How Orca, Capy and ACP runs differ from T3 (restarts, steering, permissions, images): [docs/agent-backends.md](docs/agent-backends.md).

## Privacy and security

- **Runs on your machine.** The bot, its worktrees, the knowledge base, job state and logs stay in the profile folder
  on your Mac. Serra has no server of its own and, on your Mac, listens on no port other machines can reach: each chat is an outgoing connection.
- **What leaves it:** messages, replies, images and cards go through the chats you connect (Slack, Telegram, Discord,
  ClickUp). Each job goes to the agent you picked, which reads your repository and knowledge and sends what it needs to
  its model provider under your own sign-in. With eve on Vercel, each request and the profile's knowledge index go to
  your deployment ([what leaves](docs/eve-cloud.md#what-leaves-this-mac)). Branches and PRs go to GitHub as you.
- **No telemetry.** No analytics, crash reports or usage data. The one call home is the app's update check, a read of
  this repository's [releases list](https://api.github.com/repos/isacssw/serra/releases) on GitHub 15 seconds after
  launch and every 6 hours. Nothing downloads without your click.
- **Secrets** go to the macOS Keychain (service `dev.serra.<bot-id>`), or stay a 1Password reference, or sit in the
  profile's `.env` (mode 600) if you choose.
- **Nothing joins the knowledge base without your approval**, and only you and the people you allow can ask the bot.

Report a vulnerability privately: [SECURITY.md](SECURITY.md).

## More than one bot

Each bot is a **profile**: its own chats, knowledge, agent, settings and service. To add one, click the name at the
top of the sidebar, or press ⌘⇧N, and pick **Add…**: a name, a colour and an agent, then the usual setup.

With two or more, the top row shows the bot you're looking at. Its menu, ⌘1…⌘9 and ⌘K switch; every screen then
shows only that bot. Each bot keeps running in the background whichever one you look at, and the app follows all of
them live: the switcher shows each one's state, the menubar lists every bot (open it, start a task, restart or stop it)
with its icon showing the worst state, notifications say which bot they're from, and Jobs shows a quiet line when
another bot needs you. Each bot also follows the app's updates on its own. **Settings › Profiles**
sets the order (which is ⌘1…⌘9) and colours, and **Remove** stops a bot, saves a checked backup in
`~/.local/share/serra/backups/` (tokens are left out) and moves its folder to the Trash. Its Slack app and chat bots stay where they are.

## Knowledge

The bot keeps a small knowledge base in the profile's `knowledge/`. Every job's brief carries what its audience may
hear (`audience: owner | team | external`).

- **Knowledge › Proposals › Start interview**: the agent interviews you about your role, workflows and limits. Each
  summary you confirm becomes a proposal; approved, it becomes a page. [docs/knowledge-interview.md](docs/knowledge-interview.md)
- **Overview**: how many pages you have, how many replies they shaped, their health, and a **Needs you** list.
- **Graph**: your pages as a map, an island per area.
- **About me** and **Pages**: what jobs know about you, and every page with who may hear it.
- A **weekly review** suggests fixes; nothing changes until you approve. [docs/knowledge-health.md](docs/knowledge-health.md)

## Configuration

Most settings are in the app. Each bot has one private profile folder, `~/.local/share/serra/<bot-id>/`:

| File | What it holds |
|---|---|
| `profile.json` | Bot name and ID, owner, repositories, allowed people, worker, alert triggers |
| `secrets.json`, `chat-secrets.json`, `.env` | Where each Slack (and Telegram, Discord, ClickUp) token comes from (Keychain, 1Password), or the tokens themselves in `.env` |
| `brief.md`, `policy.md` | The instructions every job gets, and your own rules |
| `knowledge/` | Knowledge pages and pending proposals |
| `agent-backend.json`, `agent-runs/` | The backend you picked, models, custom agents, and each ACP run's transcript |
| `attachments/` | Images and files sent to the bot |
| `state.json`, `logs/` | Job state and logs (`logs/bot.log`) |
| `telegram/`, `discord/`, `clickup/` | Telegram's and Discord's threads as Serra saw them, ClickUp's read position, and a pairing code while one waits |
| `slack-owner-dm.json` | Which Slack DM is yours, learned from a message you wrote to the bot there, so approvals can follow you |

| Settings screen | What it changes |
|---|---|
| Bot & Slack, Channels, People, Repositories | The bot's name, Telegram, Discord and ClickUp, who may ask it, and the repositories it works in |
| Worker | The agent backend, model, branch names, and developer updates |
| Alerts | Channels whose messages it investigates without a mention (`messageTriggers`) |
| Brief & policy, Meetings | Its instructions, and meeting capture (off by default) |
| Secrets, Tools | Where the chat tokens are, and the MCP servers and CLIs jobs will have |
| Profiles, Appearance, Updates, Diagnostics | The app itself: your bots' order and colours, and more |

Other places: chat tokens in the Keychain (service `dev.serra.<bot-id>`), the service at
`~/Library/LaunchAgents/dev.serra.<bot-id>.plist`, the app's preferences in
`~/Library/Application Support/serra/prefs.json`, and the order and colours of your bots in
`~/.local/share/serra/profiles.json` (written only once you change one). Every field and file: [docs/configuration.md](docs/configuration.md).
Include the profile in your private backups.

## Updating

**On alpha.3 or later**, Serra updates itself from GitHub Releases: **Settings › Updates** › **Download**, checked
against `SHA256SUMS`, then **Restart to update**. The background bot moves to the new version once no job is running;
new requests wait (⌛) until it's back.

**On alpha.2 or older**, install the latest release by hand once: quit Serra (⌘Q in its window), then
[get](#1-get-the-app) and [install](#2-install-it) it, choosing **Replace**. Updates are automatic from then on.

Replacing the app keeps your profile, tokens and service. Running Serra from a checkout (`pnpm run setup`,
`pnpm bot activate`)? Open the app: setup finds your profile and the bot moves onto the app's version. More:
[docs/app/install.md](docs/app/install.md#updates).

## Alpha limits

- The Mac app is published for Apple silicon only. On Linux the app is an AppImage, or the bot runs from a checkout
  without the app ([docs/linux.md](docs/linux.md)).
- One bot per Slack app. Telegram, Discord and ClickUp take requests from the owner only.
- The bot acts with **your** GitHub login and your agent's sign-in. Anyone on the allowed list can have it read your
  repository and open PRs as you. Keep the list short.
- Your Mac (and T3 Code, if you use it) must stay on. Messages sent while the bot is down aren't replayed.
- The app is ad-hoc signed and not notarized.
- The profile and state formats may change between alphas; the [CHANGELOG](CHANGELOG.md) says when.

## Troubleshooting

Start with **Settings › Diagnostics**.

- **"Serra can't be opened" or "is damaged":** allow it as in [Install it](#2-install-it). If it says damaged, download
  again and check `SHA256SUMS`; `xattr -dr com.apple.quarantine /Applications/Serra.app` clears the download flag.
- **Tokens FAIL / `invalid_auth`:** both tokens must come from the same Slack app; `xoxb-` for the bot, `xapp-` with
  `connections:write` for the app. Reinstall the Slack app after changing scopes.
- **No reply in Slack:** is the bot in the channel? Are you the owner or in **Settings › People**? See `logs/bot.log`.
- **T3 checks FAIL:** start T3 and add the exact repository folder as a T3 project. Set `t3Bin` in `profile.json` if
  `t3` lives elsewhere.
- **An ACP job shows Failed:** Jobs › Chat says why (a sign-in, a usage limit). Fix it, then follow up in the thread.
- **"No supported Node" or "neither pnpm nor corepack":** install Node 24+ (or 22.18+), then `corepack enable pnpm`.
- **Service stops naming `~/Documents`, `~/Desktop` or `~/Downloads`:** allow `node` under Privacy & Security › Files
  and Folders, or keep the repository elsewhere.
- **Wrong profile, or none:** `open -a Serra --args --profile "$HOME/.local/share/serra/<bot-id>"`.

## Uninstall

```sh
BOT=friday                                                  # your bot ID (the profile's folder name)
launchctl bootout "gui/$(id -u)/dev.serra.$BOT"             # stop the background service
rm -f "$HOME/Library/LaunchAgents/dev.serra.$BOT.plist"
for TOKEN in SLACK_BOT_TOKEN SLACK_APP_TOKEN TELEGRAM_BOT_TOKEN DISCORD_BOT_TOKEN CLICKUP_API_TOKEN; do
  security delete-generic-password -s "dev.serra.$BOT" -a "$TOKEN"         # tokens kept in the Keychain
done
rm -rf "$HOME/.local/share/serra/$BOT"                      # the profile: settings, knowledge, state
```

Then quit Serra (⌘Q), move it to the Trash, remove `~/Library/Application Support/serra/`, and delete the Slack app
([api.slack.com/apps](https://api.slack.com/apps)) or the chat bots you made for it. If you set `serviceLabel` in `profile.json`, use it instead of
`dev.serra.$BOT`. Worktrees stay behind: `git worktree list`, then `git worktree remove <path>` (ACP jobs make theirs
under `~/.serra/worktrees/`).

## Development

```sh
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm check      # types, then lint
pnpm test       # no Slack, T3 or network needed
pnpm app:dev    # build and run the app
```

Running a bot from the checkout, building the `.dmg` and developer-mode updates: [CONTRIBUTING.md](CONTRIBUTING.md#development-setup).
Releases: [docs/releasing.md](docs/releasing.md). Security issues: [SECURITY.md](SECURITY.md).

Serra is released under the [MIT License](LICENSE). It isn't affiliated with Slack, Telegram, Discord, ClickUp, T3 Code or any agent vendor.
