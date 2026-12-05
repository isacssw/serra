# Run Serra on Linux

Two ways, both running the bot as a systemd user service:

- **The desktop app**, on a Linux desktop: download the AppImage for your architecture from each release and run it
  ([Install on Linux](app/install.md#install-on-linux)). It sets up, starts and stops the bot as the Mac app does.
- **The server path**, on a server or any machine without a desktop: the bot alone, installed from a checkout and run
  from the command line, as below. The Mac app can pair with it.

## Install

You need Git, the GitHub CLI signed in (`gh auth login`), a coding agent, and the repository the bot works in. The
agent is [T3 Code](https://github.com/pingdotgg/t3code) with its `t3` command, or an [ACP agent](agent-backends.md)
such as Claude Code. For an ACP agent, see [Run jobs on Claude Code](#run-jobs-on-claude-code-without-t3-code). Node
isn't needed: the installer adds it for you if it's missing.

```sh
git clone https://github.com/isacssw/serra.git ~/serra
cd ~/serra
./scripts/install.sh
```

The installer:

- uses your Node 24 (or 22.18+) if you have one. Otherwise it downloads Node 24.22.3 from nodejs.org into
  `~/.local/share/serra/runtime`, for you only, and refuses it unless it matches the SHA-256 pinned in the script.
- installs the bot's dependencies (not the app's), adds a `serra` command to `~/.local/bin` ([cli.md](cli.md)), and
  starts setup.
- never uses sudo, never runs as root, and opens no port. Chats are reached over outgoing connections only.

`./scripts/install.sh --no-setup` installs without setup; `--check` only checks. Both the full install and `--check`
stop when T3 Code is missing.

If the installer added Node for you, `pnpm` isn't on your `PATH`. Add Serra's Node before you run a `pnpm` command:

```sh
export PATH="$(dirname "$(ls ~/.local/share/serra/runtime/node-*/bin/node | tail -n 1)"):$PATH"
```

## Run jobs on Claude Code without T3 Code

The bot can run every job on Claude Code over ACP, with no T3 Code on the server. Codex, OpenCode, Gemini CLI and
your own ACP agents work the same way ([agent-backends.md](agent-backends.md)). The steps below set up a bot on
Telegram only. Run the commands in Serra's folder (`~/serra` above).

1. Install the `claude` command on the server and sign in to it as the user the bot runs as. The agent starts in your
   login shell's environment, so a key you export in `~/.profile` (such as `ANTHROPIC_API_KEY`) reaches it.
2. Install Serra without setup, since the full install stops when T3 Code is missing:

   ```sh
   ./scripts/install.sh --no-setup
   ```

3. Create the bot's profile with `pnpm run setup`. If the installer added Node, run the `export PATH=…` line above
   first, in each new shell. Leave **Your Slack member ID** empty: the bot then runs without Slack. Setup then prints
   the steps to connect Slack; skip them.
4. Pick the profile and the agent. A new profile uses T3 Code until you change it:

   ```sh
   serra profile use <bot-id>
   serra agent set claude          # serra agent list shows the agents this computer has
   ```

5. Connect Telegram ([telegram.md](telegram.md)) with the token from @BotFather:

   ```sh
   serra channel add telegram --token-stdin < bot-token.txt
   rm bot-token.txt
   ```

6. Check the profile, then start the service:

   ```sh
   pnpm run doctor --profile ~/.local/share/serra/<bot-id>   # checks Claude Code, not T3
   serra prepare
   serra activate
   ```

7. Keep the bot running after you log out: `sudo loginctl enable-linger $USER`.
8. Open the `t.me` link that `serra channel list` shows, in Telegram, and press **Start**. Then send the bot a job.

`serra server doctor` still marks T3 Code as `FAIL` when it's missing. On a bot that runs on an ACP agent, you can
ignore that line: the profile doctor checks the agent the bot uses.

## Check, start and stop

`serra` is the command agents use too ([cli.md](cli.md)). It used to be `pnpm bot`; the commands it doesn't take
(`proposals`, `people`, `settings`, `cleanup`, `task`, `interview`) are still `pnpm bot <command>` in Serra's folder.

```sh
serra server doctor                                    # this computer: Node, git, gh, T3, agents, disk, systemd
serra profile use <bot-id>     # the profile the commands below act on (or add --profile <bot-id> to each)
serra secrets                  # where the tokens come from
serra prepare                  # build and check a release
serra activate                 # install and start the service
serra status                   # the bot, its channels and agent; also stop, start, restart, rollback
```

The service is `~/.config/systemd/user/dev.serra.<bot-id>.service`. It restarts after a crash and logs to the
profile's `logs/bot.log`.

A user service stops when you log out unless lingering is on. `loginctl show-user $USER --property=Linger` says
`Linger=yes` when it's on; turning it on is one command you run yourself: `sudo loginctl enable-linger $USER`.

Without systemd (WSL, a container), run the bot in the foreground: `pnpm start --profile …`.

## Tokens

`serra channel add slack --token-stdin` keeps the Slack tokens in the profile's `.env` (created private, mode 600),
and `serra channel add telegram`, `discord` or `clickup` does the same for theirs ([cli.md](cli.md)). You can also put
the Slack tokens in `.env` yourself, or point them at 1Password
(`serra secrets set SLACK_BOT_TOKEN --1password op://vault/item/field --profile …`). The Keychain is macOS only.

## Pair the Mac app

The Mac app can reach the server's profiles through Serra's gateway. It listens only on the server's own
`127.0.0.1` and its [Tailscale](https://tailscale.com) address, over TLS with the server's own certificate. It never
listens on your LAN or the internet, and it needs no root and no firewall change.

```sh
serra server gateway --install   # a systemd user service, dev.serra.gateway (or: serra server gateway, in the foreground)
serra server pair                # a code, three words and the address to type on the Mac
```

On the Mac: **Add… › Server**, type the address and the code, check the three words match what the server shows,
then **They match**. Without Tailscale, pick **Pair over SSH instead** and type the SSH address you already use
(`you@t480`): the app uses your own keys and SSH agent and never asks for a password, then reaches the gateway
through an SSH tunnel.

- A code works once, for 10 minutes, and five wrong tries end it. Nothing secret leaves the Mac before you say the
  words match.
- The Mac keeps its key in the Keychain; the server keeps only a hash of it. `serra server devices` lists the paired
  Macs, and `serra server devices revoke <id or name>` cuts one off on its next call.
- The gateway's files are in `~/.local/share/serra` (`server.json`, `devices.json`, `gateway/`), readable by you only.
  Its log is `gateway/gateway.log`. Neither the code nor a key is ever written there.

Once paired, the server's profiles show in the app's switcher, menubar and **Settings › Profiles**, each ending
`· t480`. **Settings › Servers** shows whether each server is `up` or `offline` (after 15 seconds without an answer,
with **Retry**), the Macs that can reach it (**Revoke** for the others), and **Forget**, which unpairs this Mac and
revokes its key on the server when it can reach it, without deleting anything there. If it couldn't reach the
server, run `serra server devices revoke <name>` there. To add a profile on the server, run `pnpm setup` in Serra's
folder there, or move one from the Mac. Opening a server's profile in the app comes next.

## Move a profile, restore one, and update the server

In the Mac app, a profile's page in **Settings › Profiles** has **Move to t480…**, and a server's profile has
**Move back to this Mac…**. A move:

1. lets running jobs finish (no new one starts; a job waiting for you blocks the move),
2. pauses the bot where it is (its service stops and is set aside, so a reboot doesn't start it),
3. makes a checked backup there,
4. copies every file and checks its SHA-256 on the other side,
5. starts it on the other computer, with its tokens sent over the paired link into that computer's own store,
6. and only then moves the old copy to the Trash (on a server, `backups/.trash`). The backup stays in `backups/`.

The folders the bot works in (its project and repositories) must be on the server too, at the same path or the same
place under your home folder. Locks, the bot's code (`releases/`) and `.env` never travel; the server builds the bot
again from its own checkout. If anything fails before step 5 the bot runs again where it was, unchanged. A bot that
doesn't start in step 5 is set aside and the source runs again; on a Mac, the Keychain items the move added are
deleted, and items that were there before it stay. While a
move is paused, `moves/hold-<profile>.json` beside the profiles keeps the bot from starting; if the Mac goes away
for 10 minutes before step 5, the server starts it again by itself.

The same page lists the profile's backups with **Restore…**: today's copy is backed up first, the backup is checked
against its `manifest.sha256`, and the bot's code and tokens stay as they are.

The server's page shows its Serra version in Diagnostics. When it is older than the app, **Update t480** runs
`serra server update --to <the app's version>` there: it checks out that release's tag from origin (a checkout with
local changes is left alone), installs, restarts the gateway, and goes back to the commit it was on if the new
version doesn't answer. Bots keep running their own release meanwhile. It needs the gateway as a systemd service
(`serra server gateway --install`); otherwise run the same command on the server yourself.

## The app's applications menu entry

Run from its AppImage, the app offers once to add Serra to your desktop's applications menu. **Settings ›
Appearance › Applications menu** adds or removes it any time: `dev.serra.app.desktop` in
`~/.local/share/applications` (or `$XDG_DATA_HOME/applications`), with its icon. It opens the AppImage where it is
now, so an update keeps it working; after moving the AppImage, use **Add again**.
