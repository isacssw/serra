---
name: verify-serra
description: "Launch and drive the Serra Electron app (built from this checkout, Playwright _electron, offline under sandbox-exec) to prove a change in the real app: doctor, before and after drives with video, PASS / FAIL / INCONCLUSIVE. Use when a task needs proof that the Serra window, its Settings, the profiles switcher or the menubar behave as a user expects."
---

# Verify Serra

Drive the real Serra app the way a user does and prove behavior with assertions and video. Every command runs from the repo root:

```bash
node .agents/skills/verify-serra/control-serra.mjs              # usage
```

`--run <id>` (or `SERRA_VERIFY_RUN`) picks the run folder `/tmp/serra-<id>/` (default `verify`). Keep the id short: a profile's status socket path must fit in 104 bytes. Evidence lands in `/tmp/serra-<id>/evidence/<label>/` and is never committed.

## Launch

There is no long-lived instance. Each `drive` builds a fresh world, launches its own app, runs one journey and closes the app:

```bash
corepack pnpm install --frozen-lockfile && node node_modules/electron/install.js   # once per checkout
corepack pnpm app:build                                                            # after every source change
node .agents/skills/verify-serra/control-serra.mjs doctor --pre --run <id>         # installs playwright-core once if missing
node .agents/skills/verify-serra/control-serra.mjs drive <journey> --label before --run <id>
```

- **World per drive:** a scratch `HOME` at `/tmp/serra-<id>/home` with two profiles, Friday and Scout, made by the repo's own `createProfile` in `~/.local/share/serra` (setup not finished: their rows say "Finish setup"). Its own `--user-data-dir`. The app never sees your real profiles, prefs or T3 settings.
- **Offline:** the drive re-runs itself inside `sandbox-exec -f offline.sb` (loopback and Unix sockets only), so the app and everything it starts are refused the network. Each drive probes it from the app's main process and prints `network from the app: refused (EPERM)`. A drive whose probe gets through is INCONCLUSIVE. Chromium's own sandbox can't nest, so the app runs with `--no-sandbox`.
- **Fakes:** eve on Vercel starts as `npx … acp --url …`; `SERRA_TOOLS_PATH` puts `/tmp/serra-<id>/bin` first, where `npx` is the repo's scripted ACP agent (`tests/fakes/acp-agent.ts`). Its Check answers "Connected · eve 0.0.0-verify" and each start is logged in `/tmp/serra-<id>/eve/`. `security` and `op` in the same folder refuse every call and log it in `/tmp/serra-<id>/secrets.log`, so the login Keychain and 1Password stay untouched: saving a secret fails as it would with no Keychain. No T3, Slack, daemon or launchd: a journey that needs one must add a fake and say so.
- **Side by side:** yes, with different `--run` ids. Never drive an app this run did not start.
- **Ready when:** a window has loaded `app/out/renderer/index.html` (the first window can be a placeholder that closes; the CLI waits for the real one). It opens on Setup's chooser: "Continue with Friday" picks the profile.

## Doctor

```bash
node .agents/skills/verify-serra/control-serra.mjs doctor [--pre] --run <id>
```

Run first (`--pre` also installs playwright-core when it is missing), and again whenever anything looks off. `drive` runs it too and stops INCONCLUSIVE on a failure. Each line must say `ok`:

- **Build matches checkout:** `app/out/main/index.mjs` and `app/out/renderer/index.html` are newer than every `.ts`, `.tsx`, `.css` and `.html` under `src/` and `app/`. Otherwise `corepack pnpm app:build`.
- **Electron and playwright-core present:** playwright-core comes from `PLAYWRIGHT_CORE_FROM`, `/tmp/serra-qa/pw` or `~/.cache/serra-verify/pw`.
- **Nothing left running** from this run (pids in `/tmp/serra-<id>/pids`).
- **Env files:** `.env` or `secrets.json` in the checkout, if any, are git-ignored. Values are never read.

## Drive

```bash
node .agents/skills/verify-serra/control-serra.mjs drive agent-change-refresh --label before --run <id>
node .agents/skills/verify-serra/control-serra.mjs drive agent-change-refresh --label after --run <id>
node .agents/skills/verify-serra/control-serra.mjs drive /tmp/serra-<id>/one-off.mjs --label probe --run <id>
```

A journey is an ES module in `journeys/` (or a path) with a default export that gets:

```js
export default async ({ app, page, root, eveDir, assert, need, note, shot, menus, go }) => {
  await go('/settings/worker');                                   // hash route
  await page.getByRole('button', { name: 'Connect eve agent' }).click();
  need(await page.locator('[data-eve-status]').isVisible(), 'Connect did not finish');   // precondition: INCONCLUSIVE
  assert('the switcher says agent at …', label.includes('agent at …'), label);           // PASS or FAIL
  note(`menubar redraws: ${(await menus()).length}`);            // recorded, decides nothing
  await shot('connected');
};
```

- `assert(name, ok, detail)` decides. `need(ok, why)` stops the drive INCONCLUSIVE. A thrown error is INCONCLUSIVE unless an assertion already failed.
- `menus()` lists every menu main handed to Electron's `Tray` (label and sublabel per item), recorded in the main process.
- `root` is the profiles folder: read `friday/agent-backend.json` and the like there to check side effects.
- Handles: the switcher is `[data-serra-sidebar] button[aria-haspopup=menu]`, its rows `[role=menu][aria-label=Profiles] [data-profile-row]` (aria-label as a screen reader hears it). Settings › Profiles rows are `ul[aria-label=Profiles] li[data-profile]`. Dialogs are `dialog[open]`. Setup has no sidebar: go to a Settings route first.
- Waits: poll for the end state with a deadline, never a fixed sleep alone. A window `focus` event rereads the profiles list, so a journey about live updates counts focus events and refuses a verdict that rests on one.
- Feature recipes: [`references/features/`](references/features/README.md).

## Evidence

Each drive writes `/tmp/serra-<id>/evidence/<label>/`: `drive.mp4` (a screenshot every 250 ms; Playwright's `recordVideo` leaves Electron 45's window blank), numbered screenshots, `app.log` (main, renderer console, page errors) and `report.json` (commit, each assertion, notes, network probe, verdict).

- Assertions decide, video shows. PASS needs at least one assertion and no FAIL. INCONCLUSIVE is not a pass.
- Before and after: the same journey, the same seeded world. For a bug, a before run that passes means no reproduction, so no fix.
- Exercise the real user path, capture the trigger and the end state, and check the files the action writes.
- A new commit needs the after run again.

## Cleanup

```bash
node .agents/skills/verify-serra/control-serra.mjs cleanup --run <id>
```

Stops any app this run started (by pid, never by name) and removes the scratch home, user data, fakes and pids. Evidence stays in `/tmp/serra-<id>/evidence/`.

## Not covered yet

- The packaged `Serra.app`, signed-in Slack, a running bot, T3 and launchd. `scripts/qa/` drives more areas (wizard, Jobs, Knowledge) against `/tmp/serra-qa`, without the network block.
- Whether macOS actually shows the menubar menu: `menus()` sees what main hands to Electron.
- DNS: lookups still reach the resolver; only connections are refused.
