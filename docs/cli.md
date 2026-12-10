# The `serra` command

`serra` sets up and manages your Serra bot from a shell. It is built for agents: Claude Code, Codex or any agent you
already use can run it for you, so you don't do every step by hand.

- Every command takes `--json` and prints one JSON object.
- Nothing is interactive. A step only a person can do ends the command with exit code 3 and the step in `next`.
- Exit codes are stable (below).
- Every error says how to fix it, in `error.fix`.
- `serra --help` and `serra <command> --help` are enough to find your way.

## Install

- **Mac:** in the Serra app, **Settings › Command line › Install command line tool**. It puts `serra` in
  `~/.local/bin`. If that folder isn't on your `PATH`, the page gives the line to add.
- **Linux:** `./scripts/install.sh` puts `serra` in `~/.local/bin` ([linux.md](linux.md)).

`serra` works on the profiles on this computer only. It opens no port and starts no server: it runs the same code the
app runs, in its own process, and the app shows each change as it happens.

## Commands

| Command | What it does |
|---|---|
| `serra status` | Whether the bot is running, the profile in use, its channels and its agent. |
| `serra profile list` | The bot profiles on this computer, and which one is in use. |
| `serra profile use <name>` | Use this profile from now on, here and in the Serra app. |
| `serra channel list` | Slack, Telegram, Discord and ClickUp: not set up, waiting to pair, or ready. |
| `serra channel add <slack\|telegram\|discord\|clickup>` | Checks a chat's token, keeps it and restarts the bot. Says what a person must do. |
| `serra channel test <slack\|telegram\|discord\|clickup>` | The running bot sends the owner a test message in that chat. |
| `serra agent list` | The coding agent new work uses, and the others this computer has (`t3`, `orca`, `capy`, and ACP agents). |
| `serra agent set <backend>` | Pick the agent new work uses: `t3`, `orca`, `capy`, or an agent ID from `agent list`. |
| `serra knowledge list` | The bot's knowledge pages. `--waiting` lists suggestions waiting for approval. |
| `serra knowledge search <query>` | Pages that hold every word of the query, with the lines that match. |
| `serra knowledge suggest` | Suggest a page. It waits in the app's approval queue until the owner approves it. |
| `serra jobs list` | Jobs that need the owner, are running, or finished today. |
| `serra jobs show <id>` | One job: who asked, where, what it waits on, its links. |

Every command takes `--profile <name>` (a profile's folder or bot name, or a path) to act on another profile once.
Without it, a command uses the profile in use, or the only one there is.

`serra start`, `stop`, `restart`, `prepare`, `activate`, `rollback`, `releases`, `secrets` and `tools` run the
[service commands](linux.md) on the profile in use. They print their own text; with `--json` that text comes back as
`output` in one JSON object, and a failure exits 1. `serra start` returns at once: `serra status` says when the bot is
running. `serra server` is the Linux server's own command, so the Mac's `serra` refuses it.

On Linux, `serra` used to be `pnpm bot`. Its other commands (`proposals`, `people`, `settings`, `cleanup`, `task`,
`interview`, the old `jobs`) are still `pnpm bot <command>` in Serra's folder.

## Switching agents

```sh
serra agent list --json
serra agent set t3
serra agent set claude --model sonnet
serra agent set orca [--agent <id>] [--model <model>] [--effort <level>]
```

`--agent` and `--effort` apply only to `orca`, and `--effort` requires `--model`.

```sh
pbpaste | serra agent set capy --key-stdin [--project <id>] [--model <id>] [--dock <id>]
```

`--project`, `--dock` and `--key-stdin` apply only to `capy`. The key comes from stdin (an `op://` reference works too)
or, when none is saved yet, from `CAPY_API_KEY`; Serra checks it with Capy before keeping it.

## Example: connect Telegram and send a test message

```sh
serra status --json                                   # the bot, its profile, channels and agent
serra channel add telegram --json                     # exit 3: `next` says to make a bot with @BotFather
pbpaste | serra channel add telegram --token-stdin --json
serra start --json                                    # if `status` says it isn't running; it takes a few seconds
# `next` holds a t.me link with a one-time code: the owner opens it in Telegram and presses Start
# (quote the link in a shell: it holds a `?`)
serra channel test telegram --json                    # exit 0: the owner gets "Test message from Serra"
```

On Linux, or without a clipboard, put the token in a file only you can read and run
`serra channel add telegram --token-stdin < that-file`, or set `TELEGRAM_BOT_TOKEN` in the environment.

`channel test` exits 5 while the bot isn't running, and 3 until the owner has paired (with the pairing step in
`next`).

## Tokens

- A token never goes in a command's arguments, where shell history and other programs can read it. `serra` refuses
  `--token`, `--bot-token` and anything else that looks like a token in its arguments, and says to make a new one.
- Pipe it on stdin with `--token-stdin`, or set the variable the command names: `TELEGRAM_BOT_TOKEN`,
  `DISCORD_BOT_TOKEN`, `CLICKUP_API_TOKEN`, or `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`. For Slack on stdin, send
  `SLACK_BOT_TOKEN=…` and `SLACK_APP_TOKEN=…` on two lines.
- A 1Password reference (`op://vault/item/field`) on stdin works too.
- Serra keeps a token in the Keychain on a Mac and in the profile's `.env` (mode 600) on Linux. It never prints one,
  logs one or puts one in JSON.

## Knowledge suggestions

```sh
serra knowledge suggest --title "Deploy days" --description "When the bot may deploy" --type rule \
  --text "Deploy on weekdays before 4pm, never on Fridays." --json
serra knowledge list --waiting --json                 # it waits for the owner
```

A suggestion goes to the app's approval queue (**Knowledge › Proposals**), never straight into the knowledge. It
becomes knowledge only when the owner approves it in the app. `knowledge search` reads approved pages only.

## What it won't do

These stay with the owner, in the Serra app. `serra` refuses them with exit code 6 and says where to go:

- approving or discarding knowledge, and answering a job's approvals or questions
- editing the brief or policy
- removing a profile or a channel
- starting or answering jobs

## JSON

A command that works prints `{"ok": true, "command": "...", ...}`, with `next` when there is something left to do.
One that doesn't prints:

```json
{"ok": false, "command": "channel test", "error": {"code": "not_running", "message": "…", "fix": "…"}}
```

## Exit codes

| Code | `error.code` | Meaning |
|---|---|---|
| 0 | | Done. |
| 1 | `failed` | Serra or the chat refused it. The message says why. |
| 2 | `usage` | An unknown command or flag, or a bad value. |
| 3 | `needs_user` | A step only a person can do. `next` lists it. |
| 4 | `no_profile` | No profile in use. Set one up in the app, or `serra profile use <name>`. |
| 5 | `not_running` | The bot isn't running. |
| 6 | `refused` | The `serra` command doesn't do that. The fix says where to. |
