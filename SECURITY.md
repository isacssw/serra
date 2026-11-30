# Security policy

Serra runs a coding agent on your machine, with your GitHub credentials, on requests that arrive from a chat: Slack, Telegram, Discord or ClickUp. Please report anything that lets someone get more out of it than the README promises.

## Reporting a vulnerability

Report privately through GitHub: [**Security › Report a vulnerability**](https://github.com/isacssw/serra/security/advisories/new) on this repository (a private security advisory). Please don't open a public issue. Include what you did, what happened, and the version or commit. Never include real tokens.

You should get an answer within a week. Serra is an alpha maintained in spare time, so there is no bounty and no SLA.

## In scope

- Someone who isn't the owner or on `allowedUsers` getting the bot to act, in any chat. Telegram, Discord and ClickUp take requests from the owner only.
- A teammate's message, or text quoted into a thread, changing the bot's rules or getting it to reveal tokens.
- Tokens or profile contents ending up in logs, chat messages, agent runs, the app's renderer, or files readable by other users.
- More leaving the machine than the README's [Privacy and security](README.md#privacy-and-security) says, such as knowledge pages sent to eve on Vercel.
- The Linux gateway (`src/gateway/`) accepting a device that wasn't paired, or listening beyond `127.0.0.1` and Tailscale.
- The app's bridge (`app/preload.ts`, `app/main/`) exposing more than the screens need.
- Anything in `install.sh`, setup or the launchd service that runs code or changes files it shouldn't.

## Out of scope

- What the coding agent does inside a task it was legitimately given. Limit it with `brief.md`, `policy.md`, your agent's own permissions and a short `allowedUsers` list.
- Vulnerabilities in Slack, Telegram, Discord, ClickUp, T3 Code, the coding agents and their providers, Vercel or GitHub; report those to them.

## Handling tokens

Keep chat tokens in the Keychain (the app's default), as a 1Password reference, or in the profile's `.env` (created with mode 600); `pnpm bot secrets` moves them. If a token leaks, rotate it where it was made (the Slack app's **OAuth & Permissions › Rotate** or a new app-level token, @BotFather's `/revoke` for Telegram, **Reset Token** in the Discord Developer Portal, a new API token for the ClickUp member) and paste the new one in **Settings › Channels** or **Settings › Secrets**.
