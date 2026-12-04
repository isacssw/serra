# Plan: the Serra app on Linux, then Windows

Status: proposed, 4 Dec 2026. Nothing here is built yet. Execution starts on Isac's go.

## What changes

Serra's desktop app ships today as one macOS file per release: `Serra-<version>-arm64.dmg` plus `SHA256SUMS` on a
GitHub Release. This plan adds a Linux desktop build to the same release, from the same workflow, with the same
in-app updates. Windows follows with the same pattern once the bot core runs on Windows.

The recommendation, in short:

- **Linux format:** an AppImage per architecture, `Serra-<version>-x86_64.AppImage` and `Serra-<version>-arm64.AppImage`,
  built by the electron-builder the repo already uses, with the static AppImage runtime. A `.deb` comes later, only if
  users ask for it.
- **Linux release:** **Release: publish** builds macOS and Linux in a matrix, smoke-tests each build, and publishes all
  files and one `SHA256SUMS` on the same GitHub Release. No new secrets, no new services.
- **Linux updates:** the app's own updater, extended. It downloads the AppImage for its architecture, checks it against
  `SHA256SUMS`, and swaps the file in place, as it swaps `Serra.app` today. No root is needed.
- **Windows:** first make the bot core run on Windows (paths, status socket, service, shell calls). Then ship an NSIS
  per-user installer, `Serra-<version>-x64-setup.exe`, from the same matrix, updated by the same updater.

PRs in landing order. L1 to L6 ship Linux. W1 to W6 ship Windows and start after L6.

| PR | Title | Depends on | Ships to users |
|---|---|---|---|
| L1 | `build(app): package the app for Linux in CI` | trunk | no (CI artifact only) |
| L2 | `fix(app): run the bot from the app on Linux` | trunk | no (no Linux build published yet) |
| L3 | `fix(app): Linux wording, paths and tool hints in the app` | trunk | no |
| L4 | `feat(app): in-app updates for the Linux AppImage` | L1 | no |
| L5 | `ci(release): publish the Linux AppImages with each release` | L1, L2, L3, L4 | **yes, the first Linux release** |
| L6 | `feat(app): add Serra to the Linux applications menu` | L5 | yes |
| W1 | `fix(core): run the bot core and its tests on Windows` | L5 | no |
| W2 | `feat(core): run the bot as a Windows logon task` | W1 | no |
| W3 | `build(app): package the app for Windows in CI` | W1 | no |
| W4 | `feat(app): in-app updates for the Windows installer` | L4, W3 | no |
| W5 | `ci(release): publish the Windows installer with each release` | W2, W3, W4 | **yes, the first Windows release** |
| W6 | `build(release): sign the Windows installer` | W5, Isac's decision 6 | yes |

Dependency graph. L1, L2 and L3 branch from trunk and are independent of each other. L4 needs L1's Linux build to
test against. L5 waits for all four, because a published Linux build that can't run the bot or update itself would
strand its users.

```text
trunk ─┬─ L1 ── L4 ─┐
       ├─ L2 ───────┼─ L5 ── L6
       └─ L3 ───────┘   │
                        └─ W1 ─┬─ W2 ─────────┐
                               └─ W3 ── W4 ───┴─ W5 ── W6
```

Files each PR may touch:

| PR | Files |
|---|---|
| L1 | `electron-builder.yml`, `package.json` (scripts and `desktopName`), `.github/workflows/ci.yml`, `app/main/smoke.ts`, `tests/app-*.test.ts` (platform fixtures), `docs/app/electron-build.md` |
| L2 | `src/handlers/bot.ts`, `src/handlers/setup.ts`, `src/handlers/profiles.ts`, `src/handlers/secrets.ts`, `app/main/index.ts`, `app/renderer/setup/SlackStep.tsx`, `app/renderer/screens/secrets.logic.ts`, `src/gateway/pairing.ts` (store only), `src/cli/serra.ts`, `src/cli/commands.ts`, `app/main/cli-install.ts`, `app/main/index.ts` (environment clean-up), tests for each |
| L3 | `app/renderer/**` copy and `*.logic.ts`, `src/tool-catalog.ts`, `app/main/tool-path.ts`, `docs/app/install.md` |
| L4 | `src/app-updates.ts`, `app/main/app-updater.ts`, `app/main/index.ts` (bundle path only), `app/renderer/screens/updates.logic.ts`, `tests/app-updates.test.ts` |
| L5 | `.github/workflows/release-publish.yml`, `.github/workflows/ci.yml`, `docs/releasing.md`, `docs/app/install.md`, `docs/linux.md`, `README.md`, `CHANGELOG.md` |
| L6 | `app/main/` (one new module), `app/renderer/screens/settings/`, `docs/app/install.md`, `CHANGELOG.md` |
| W1 | `src/**` (paths, sockets, spawns), `src/config.ts`, `src/status-socket.ts`, `src/releases.ts`, `.github/workflows/ci.yml` |
| W2 | `src/service.ts`, `src/bot-service.ts`, tests |
| W3 | `electron-builder.yml`, `package.json` (scripts only), `.github/workflows/ci.yml`, `app/main/smoke.ts`, `app/main/cli-install.ts` |
| W4 | `src/app-updates.ts`, `app/main/app-updater.ts`, tests |
| W5 | `.github/workflows/release-publish.yml`, docs, `README.md`, `CHANGELOG.md` |
| W6 | `.github/workflows/release-publish.yml`, `docs/releasing.md` |

Sensitive areas, opened as drafts: L2 (where tokens are kept), L4 and W4 (code that replaces the app on disk), L5, W5
and W6 (release infrastructure and signing).

## What exists today

### The Mac app

Facts from the repository at `8077558` (v0.1.0-alpha.12):

- Electron 45.4.1, packaged by electron-builder 26.18.0 (`package.json`, `electron-builder.yml`). No asar archive
  (`asar: false`), because setup copies `templates/` with `cpSync`. No native modules (`npmRebuild: false`). The bot's
  own source travels beside the app as `Contents/Resources/release-source`, and the app builds the bot from it.
- A menubar item (`app/main/tray.ts`) that lists every profile, a window with a hidden title bar on macOS only
  (`app/main/window-options.ts:23`), and a File menu on other platforms already (`app/main/menu.ts:10-20`).
- One target: `dmg`, ad-hoc signed (`identity: "-"`), not notarized. Users open it past Gatekeeper once
  (`docs/app/install.md`).
- Updates are Serra's own code, not `electron-updater`. `src/app-updates.ts` reads the GitHub releases list, picks the
  `.dmg` for `process.arch` (`dmgFor`, line 141), and needs a `SHA256SUMS` line for it. `app/main/app-updater.ts` mounts
  the image with `hdiutil`, checks the bundle ID and version with `PlistBuddy` and the signature with `codesign`, copies
  it with `ditto`, then a detached bash script swaps `Serra.app` and relaunches with `open -n`, keeping
  `Serra.app.previous` until the new version confirms its start.
- Release pipeline (`docs/releasing.md`): **Release: prepare** opens a `chore(release): v<version>` PR. Merging it
  starts **Release: publish**, which on `macos-latest` runs `pnpm check`, `pnpm test`, `electron-builder --mac`, the
  packaged app's `--smoke`, then on `ubuntu-latest` hashes `*.dmg` into `SHA256SUMS` and runs `gh release create`.
  Signing and notarization switch on once the five Apple secrets are in the `release` environment.
- The latest release, v0.1.0-alpha.12, has two assets: `Serra-0.1.0-alpha.12-arm64.dmg` (129,692,874 bytes) and
  `SHA256SUMS`.

### What already runs on Linux: the bot, without the app

This is the server path. It is shipped and tested, and this plan does not change it.

- `scripts/install.sh` installs the bot from a git checkout on a Linux machine. It downloads a pinned Node if needed,
  adds the `serra` command to `~/.local/bin`, and starts setup. It never uses sudo.
- The bot runs as a systemd user service. `src/service.ts:280-298` picks launchd on macOS and systemd on Linux.
  Tokens live in the profile's `.env` (mode 600) or in 1Password (`src/secrets.ts:459`).
- `serra server gateway` and `serra server pair` let the Mac app reach a Linux server's profiles over Tailscale or
  SSH. The Mac app can move a profile to the server and update the server with `serra server update --to <version>`,
  which checks out the release tag from git. It does not use release assets.
- CI tests it: the `linux` job runs every test except `tests/app-*` against a real systemd user manager, and
  `linux-install` runs `install.sh` on a clean Debian 12 container.

What it covers: a headless machine, a homelab or a VPS, run from a terminal. What it does not cover: a person on a
Linux laptop who wants to download an app, open it, set up a bot by clicking, and see it in the tray. That is the
desktop path, and it does not exist yet. `docs/linux.md` says so: "The desktop app is macOS only."

The two paths share the whole bot core. A Linux desktop app installs the same systemd user service and keeps tokens the
same way. It does not need `install.sh`.

## What blocks a Linux desktop build

Each row was checked in the code. The PR column says which slice fixes it.

| Area | Where | What it assumes | PR |
|---|---|---|---|
| Packaging | `electron-builder.yml:37-51`, `package.json` `app:package` | `--mac` and a `dmg` target only | L1 |
| CI and release | `ci.yml` `app` job, `release-publish.yml` `build` job | `macos-latest`, `release/mac*/Serra.app`, `*.dmg` | L1, L5 |
| Package test | `tests/app-package.test.ts:19-25` | reads `electron-builder.yml`'s `extraResources` with `Contents/Resources` in mind | L1 |
| App tests | `ci.yml` `linux` job | leaves out the 30 `tests/app-*` files as macOS only. 15 of them fix `platform: 'darwin'` in their fixtures | L1 |
| Bot start, stop | `src/handlers/bot.ts:23` | refuses anything but `darwin`, although `src/bot-service.ts` already drives systemd | L2 |
| Install service | `src/handlers/setup.ts:269` | refuses anything but `darwin` | L2 |
| Profile removal | `src/handlers/profiles.ts:42` | `~/Library/LaunchAgents` and a `.plist` name | L2 |
| Tray restart, stop | `app/main/index.ts:443,449` | "needs launchd" for a profile not in the window | L2 |
| Slack token in setup | `app/renderer/setup/SlackStep.tsx:59` | saves to `{ kind: 'keychain' }`, which throws off macOS (`src/secrets.ts:31-44`) | L2 |
| Secret source picker | `app/renderer/screens/secrets.logic.ts:20-24`, `src/handlers/secrets.ts:53-56` | offers the Keychain first, on every platform | L2 |
| Server pairing key | `app/main/index.ts:253`, `src/gateway/pairing.ts` | `keychainStore()` for the device key | L2 |
| eve secret | `src/agent/eve-connect.ts:124-130` | `keychainStore()`. Off macOS it already asks for a 1Password `op://` reference instead, so it works, and L3 fixes its wording | L3 |
| Profile moves | `app/main/index.ts:284` | `secretPort({ keychain: true })`, where `src/commands/server.ts:70` already checks the platform | L2 |
| `serra` command | `src/cli/serra.ts:181,189`, `src/cli/commands.ts:165` | "not darwin" means "a server with no app" | L2 |
| `serra` command install | `app/main/index.ts:199`, `app/main/cli-install.ts:31` | the wrapper runs `app.getPath('exe')` on the bundle in the app folder. In an AppImage both are under `/tmp/.mount_Serra*`, which changes on every launch and is gone once the app quits | L2 |
| Update asset | `src/app-updates.ts:138-175` | `.dmg` only. A Linux arm64 build would be offered the Mac arm64 `.dmg` | L4 |
| Process environment | `AppRun` (generated by electron-builder), `src/service.ts:188`, `app/main/index.ts:66` | the app's `PATH` is the user's. Inside an AppImage it starts with `$APPDIR`, and `serviceUnit` copies it into the bot's systemd unit | L2 |
| Smoke test | `app/main/smoke.ts:92` | sends `metaKey` for the palette, which `shortcutPath` (`app/renderer/shell/shortcuts.logic.ts:15`) accepts only on macOS | L1 |
| Self-replace | `app/main/app-updater.ts:56-140`, `app/main/index.ts:124` | `Serra.app` path, `hdiutil`, `PlistBuddy`, `codesign`, `ditto`, `open -n`, `/Applications` | L4 |
| Wording | about 40 places in `app/renderer/**`: Keychain, "this Mac", Finder, "follows macOS", `⌘` literals (`Sidebar.tsx:186`, `Servers.tsx:206`) | Mac words on Linux | L3 |
| Shortcut hints | `app/renderer/shell/keys.ts:2-4` | `⌘` or `Ctrl+` from `navigator.userAgent`. Right on a real Linux, but a mock-bridge screen walk on a Mac still shows `⌘` | L3 |
| Home paths | `app/renderer/screens/updates.logic.ts:285` `homeOf` | only `/Users/<name>` | L3 |
| Tool hints | `src/tool-catalog.ts:40-76` | Homebrew commands | L3 |

Already platform-neutral, checked: the profile root `~/.local/share/serra` (`src/config.ts:10`), the systemd service,
the `.env` and 1Password token stores, `shell.trashItem` and `shell.openPath`, the menu (File menu off macOS),
keyboard shortcuts on a real Linux (`app/renderer/shell/keys.ts` picks Ctrl from the user agent), the status socket (a Unix socket works on
Linux), the release-source lookup (`dirname(root)/release-source` fits any resources folder), and the dependencies
(no native modules; the per-platform Claude and Codex binaries are already left out by `pnpm.ignoredOptionalDependencies`
and the app runs the user's own `claude` and `codex`).

Prototype, run for this plan on 4 Dec 2026 from the macOS checkout:
`pnpm app:build && electron-builder --linux AppImage deb --x64 --publish never`.

- It packaged `linux-unpacked/` with no code change: an x86-64 ELF `serra`, `resources/app` (54 MB of production
  `node_modules`), and `resources/release-source`. 334 MB unpacked.
- The AppImage step failed with `spawn Unknown system error -86` (an x86 tool on an arm64 Mac). Linux builds must run
  on Linux runners. CI has them.
- electron-builder 26.18.0 builds the AppImage with the legacy FUSE2 runtime by default (`buildLegacyFuse2AppImage` in
  `app-builder-lib`). That runtime needs `libfuse.so.2` on the user's machine. Setting `toolsets.appimage: "1.0.3"`
  switches to the static runtime, which needs only `fusermount3`. The schema marks that toolset as beta.
- The generated `AppRun` adds `--no-sandbox` when `unshare -Ur true` fails, which is the case on Ubuntu 24.04 and
  later (AppArmor blocks unprivileged user namespaces). The `.deb` instead installs an AppArmor profile and keeps
  Chromium's sandbox (`templates/linux/after-install.tpl`).
- It warned that `desktopName` is unset, so a desktop shell may not link the window to its menu entry.

Read-only check of the T480 (`ssh homelab`, no change made): Ubuntu 26.04.1 LTS, x86_64, no desktop session
(no `xsessions` or `wayland-sessions`), no `libfuse.so.2`, `fuse3` 3.18.2 installed, and
`kernel.apparmor_restrict_unprivileged_userns = 1` (`unshare -Ur true` fails). No GTK, so the desktop app cannot open
there without installing packages. The T480 is a good model of a current Ubuntu, but it can't host a desktop test
under the rule of no changes.

T3 Code, which Serra drives, ships Linux AppImages and `.deb` files for x64 and arm64, and Windows installers for x64
and arm64 (`gh release view -R pingdotgg/t3code`, v0.1.13). A Serra user on Linux or Windows can get T3 Code.

## Linux format and release path

| Option | Runs on | In-app update | Chromium sandbox on Ubuntu 24.04+ | Root to install | Work |
|---|---|---|---|---|---|
| **AppImage (pick)** | any glibc distro with FUSE | swap one user-owned file, as on macOS | off (AppRun adds `--no-sandbox`) | no | low |
| `.deb` | Debian, Ubuntu, Mint | needs root: hand off to `apt` or `pkexec` | on (AppArmor profile) | yes | low to build, medium to update |
| `.rpm` | Fedora, RHEL, openSUSE | needs root, like `.deb` | depends on the distro | yes | low to build, medium to update |
| `tar.gz` | any | swap a folder | off without setup | no | low, but no menu entry or icon |
| Flatpak, Snap | most | through the store | on | no | high: sandbox blocks `~/.local/share/serra`, systemd user units, `git`, `gh`, `t3` |

Why the AppImage:

1. **It matches the Mac release.** One self-contained file per architecture on the GitHub Release, a line in
   `SHA256SUMS`, downloaded with a browser or `curl`. The release job only adds files.
2. **It updates like the Mac app.** The file lives in a folder the user owns (`~/Applications` or `~/.local/bin`),
   so the updater swaps it without root, keeps the old copy until the new one starts, and rolls back on failure.
   This reuses the swap logic in `app/main/app-updater.ts`. A `.deb` or `.rpm` would need root on every update.
3. **One file covers every distribution.** Serra's users are developers on Ubuntu, Fedora, Arch and others.
4. **Flatpak and Snap don't fit.** Serra installs a systemd user unit, runs `git`, `gh`, `t3` and agents in the user's
   repositories, and reads `~/.local/share/serra`. A store sandbox would block most of it.

The cost of the AppImage: on Ubuntu 24.04 and later, Chromium's sandbox is off. Serra's window loads only its own
files (`isAppUrl` in `app/main/window-options.ts`) and opens web links in the browser (`isExternalUrl`), so it renders
no remote content. The sandbox is still defense in depth, and its loss is an open risk (Risk 1). A `.deb` that keeps
the sandbox is slice L7 if users ask, and costs one more target in the same build.

**Runtime.** Use the static runtime (`toolsets.appimage: "1.0.3"`). The T480 shows that a stock Ubuntu 26.04 has
`fuse3` but no `libfuse2`, so the default FUSE2 runtime would not start there without `sudo apt install libfuse2t64`.
L1 proves the static runtime starts on a stock Ubuntu. If it doesn't, the fallback is the legacy runtime and one line
in the install docs.

**Architectures.** x86_64 for most Linux desktops. arm64 too, built on GitHub's `ubuntu-24.04-arm` runner, because the
only Linux desktop Isac can run without new hardware is an arm64 virtual machine on the Mac (decision 2).

**File names.** Set `linux.artifactName: ${productName}-${version}-${arch}.${ext}`, which gives
`Serra-0.1.0-alpha.13-x86_64.AppImage` and `Serra-0.1.0-alpha.13-arm64.AppImage`. Mac names stay as they are, because
`docs/releasing.md` and the updater depend on them.

**Old Mac apps stay safe.** `dmgFor` in released Mac builds filters assets ending in `.dmg` before it picks one, and
the `SHA256SUMS` file keeps the `.dmg` line in the same `<hash>  <name>` format. A Mac on alpha.12 that reads a release
with Linux files picks the same `.dmg` as before. L5 proves this with alpha.12's own `pickUpdate` against a fixture
release that has the new assets.

**How Linux gets released.** Same trigger, same tag, same release:

1. **Release: prepare** is unchanged.
2. **Release: publish**'s `build` job becomes a matrix: `macos-latest` (`--mac`), `ubuntu-24.04` (`--linux AppImage
   --x64`) and `ubuntu-24.04-arm` (`--linux AppImage --arm64`). Each leg runs `pnpm check` and `pnpm test`
   (all of `tests/*.test.ts`, once L1 makes `tests/app-*` pass on Linux), builds, smoke-tests its own build, and uploads `release-assets-<os>-<arch>`.
3. The `release` job downloads every `release-assets-*` (`actions/download-artifact` with
   `pattern: release-assets-*` and `merge-multiple: true`, so the files land in one folder), writes one `SHA256SUMS` over `*.dmg *.AppImage`, and calls
   `gh release create` as today.
4. Signing: Linux has none, as the Mac has none today. `SHA256SUMS` is the integrity check, with the same limit the
   Mac has: it comes from the same release. Signing `SHA256SUMS` (GPG or minisign) is a follow-up for both platforms.

**How Linux updates work.** Same check, new asset and new swap:

- `src/app-updates.ts`: `dmgFor` becomes `assetFor(assets, platform, arch)`. On `darwin` it keeps today's `.dmg` rules.
  On `linux` it picks `-x86_64.AppImage` for `x64` and `-arm64.AppImage` for `arm64`. A release with no file for this
  platform and architecture is `no-build`, as today.
- `app/main/index.ts:124`: on Linux the running file is `process.env.APPIMAGE`. Without it (the unpacked folder, a
  source run), updates show "can't replace itself" and link the release page.
- `installPlan` on Linux: `replace` when the AppImage's folder and file are writable by the user, else `installer`,
  which shows the downloaded file in the file manager with the steps to replace it.
- Staging on Linux: download, check `SHA256SUMS`, `chmod 755`, then run the new file with
  `--appimage-extract resources/app/package.json` into a temp folder and check its `name` is `serra` and its `version`
  is the release's. This replaces the `PlistBuddy` and `codesign` checks.
- Swap: the same detached script, with a Linux branch: `mv` the old file to `<file>.previous`, `mv` the new one in,
  clear `APPDIR`, `APPIMAGE`, `ARGV0` and `OWD`, and drop the old mount's entries from `PATH`, `LD_LIBRARY_PATH`,
  `XDG_DATA_DIRS` and `GSETTINGS_SCHEMA_DIR` (the same clean-up as L2), start it with `setsid` (instead of `open -n`) and record its process group, wait for the started marker, and if it
  doesn't come, kill that group (the Mac's `pkill -f "$target/Contents/MacOS/"` can't match a process running from
  `/tmp/.mount_*`) and restore `<file>.previous`.
- The bot follows the app's version as on macOS (`src/bot-sync.ts`), from the new app's `release-source`. That needs
  Node and pnpm on the machine, as on the Mac.

## Windows plan

Windows needs more work than Linux, because the bot core does not run there yet. `serviceHost` throws off macOS and
Linux (`src/service.ts:291-296`). The core also assumes:

- a Unix socket for live status (`status.sock`, in about 50 files with tests), where Windows needs a named pipe
  (`\\.\pipe\serra-<id>`);
- POSIX file modes (`0o600`, `0o700`, `chmod`, about 280 places). Windows ignores them, and the profile folder under
  the user's own profile is private by its ACL. This needs a test, not a rewrite.
- a POSIX shell: `$SHELL -ilc` with a `/bin/zsh` fallback (`src/shell-path.ts:24-29`), the `#!/bin/sh` `serra` wrapper
  (`app/main/cli-install.ts:29-30`), and the bash swap script;
- `node`, not `node.exe`, in `findNode` (`src/releases.ts:232-253`), and `pnpm` spawned without a shell, where Windows
  needs `pnpm.cmd`;
- no Keychain. The Windows Credential Manager has no command that prints a stored password, so v1 uses the profile's
  `.env`, as Linux does.

Plan, one PR per row in the table above:

- **W1, core on Windows.** Profile root `%LOCALAPPDATA%\serra` on Windows (keep `~/.local/share/serra` elsewhere).
  A `statusEndpoint(profileDir)` helper that returns the socket path on macOS and Linux and a named pipe on Windows,
  used everywhere `status.sock` is built. `node.exe` and `pnpm.cmd` in tool lookup. Shell lookup from `ComSpec` and
  PowerShell. A `windows` CI job, like `linux`, running the core tests on `windows-latest`.
- **W2, background service.** A `taskSchedulerHost` beside `launchdHost` and `systemdHost`: a per-user logon task,
  registered from XML (`schtasks /Create /XML`) so it can carry restart-on-failure settings, that runs the bot's Node
  hidden. Its check creates the task as a non-admin user on `windows-latest`, because a plain `/SC ONLOGON` task can
  be refused without admin rights. Fallback: an `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` entry that
  starts a small supervisor. No admin
  rights, no Windows service. The `ServiceDriver` interface stays the same.
- **W3, packaging.** electron-builder `win` target `nsis` with `oneClick: true`, `perMachine: false` (installs to
  `%LOCALAPPDATA%\Programs\Serra` without admin), named `Serra-<version>-x64-setup.exe`. A `windows-latest` leg in CI's
  `app` job runs the installed app's `--smoke`. **Settings › Command line** writes a `serra.cmd` wrapper instead of
  the `#!/bin/sh` one (`app/main/cli-install.ts`).
- **W4, updates.** `assetFor` picks `-x64-setup.exe` on `win32`. The updater checks `SHA256SUMS`, runs the installer
  with `/S`, and the installer relaunches the app. NSIS keeps no previous copy, so the old installer stays in the
  updates folder for one version as the rollback.
- **W5, release.** A `windows-latest` leg in **Release: publish**, with its smoke test, and the `.exe` in
  `SHA256SUMS`.
- **W6, signing.** Unsigned, Windows SmartScreen shows "Windows protected your PC" and the user clicks
  **More info › Run anyway**, like Gatekeeper's **Open Anyway** today. Signing removes that once the certificate has a
  reputation. electron-builder supports Azure Artifact Signing (`win.azureSignOptions`) and `signtool`. Which
  certificate to buy is Isac's choice (decision 6).

What Windows reuses from the Linux work:

- the release matrix, the per-OS artifact names and the one `SHA256SUMS` (L5);
- `assetFor` and the per-platform install plan in the updater (L4);
- the removed `darwin` guards, which become "has a service host" checks (L2);
- `.env` as the default token store off macOS, and the source picker that hides the Keychain (L2);
- Mac-neutral wording, home-path handling and tool hints (L3);
- CI smoke tests on a runner without macOS (L1).

A cheaper route was considered: the Windows app as a client of a bot in WSL2, reusing the Linux server path and
gateway pairing. It is rejected for v1. T3 Code and the user's repositories usually live on the Windows side, opening
a server's profile in the app is not built yet (`docs/linux.md`), and the user would set up two systems. It stays a
supported way for people who already work in WSL: the Linux server path works there today without systemd, in the
foreground.

## The PRs

Each PR is verified when its unit, live and perf boxes are checked. Every merge waits for Isac's go. A PR that changes
what the user sees waits for his review.

### L1. `build(app): package the app for Linux in CI`

- [ ] Depends on: trunk.
- [ ] Files: `electron-builder.yml`, `package.json` scripts, `.github/workflows/ci.yml`, `app/main/smoke.ts`,
  `tests/app-package.test.ts`, `docs/app/electron-build.md`.
- [ ] Change: a `linux:` section (`target: AppImage`, `icon: assets/brand/serra-icon.png`, `category: Development`,
  `executableName: serra`, `artifactName`, `syncDesktopName: true`), `"desktopName": "dev.serra.app.desktop"` at the
  top level of `package.json` (electron-builder and Electron read it there, not under `linux:`), `toolsets.appimage: "1.0.3"`,
  scripts `app:package:mac` and `app:package:linux` (`app:package` keeps building for the current OS), and `app`
  matrix legs on `ubuntu-24.04` (x64) and `ubuntu-24.04-arm` (arm64) that build, smoke-test and keep the AppImage for a
  week. The arm64 leg is here, not in L5, because the desktop VM for live checks is arm64 (decision 5). `smoke.ts`
  sends `ctrlKey` instead of `metaKey` off macOS. Smoke and package test
  paths read the layout per platform. `tests/app-*` pass on Linux, so the `linux` job drops its
  `grep -v '^tests/app-'` and the release's Linux legs run the full suite. The Linux leg installs `fuse3` explicitly, so
  the smoke run always goes through the AppImage runtime and never falls back to extracting.
- [ ] Result: every PR shows the app still packages and opens on Linux.
- [ ] Unit: `tests/app-package.test.ts` checks the runtime files for both layouts. All 30 `tests/app-*` files pass
  on the `linux` job.
- [ ] Live: on the Ubuntu runner, `xvfb-run -a ./Serra-*-x86_64.AppImage --smoke` exits 0. That run goes through the
  real AppRun and static runtime. Then once on
  a stock Ubuntu 26.04 desktop (decision 5): download the CI artifact, `chmod +x`, double-click, the window opens and
  the tray icon shows. Pass: window and tray both visible, nothing installed first.
- [ ] Perf: AppImage size against the alpha.12 `.dmg` (129.7 MB), measured from the artifact. Fails above 180 MB.
  Smoke wall time on the runner against the macOS leg. Fails above twice the macOS time.

### L2. `fix(app): run the bot from the app on Linux` (draft: token storage)

- [ ] Depends on: trunk.
- [ ] Files: listed in the table above.
- [ ] Change: remove the `darwin` guards in `src/handlers/bot.ts:23`, `src/handlers/setup.ts:269` and
  `app/main/index.ts:443,449`, replaced by `hasServiceHost`. `src/handlers/profiles.ts` takes the service folder and file
  name from `serviceHost()`. Setup saves the Slack token to `defaultTokenSource` (Keychain on macOS, `.env` elsewhere).
  The secret source picker and `setSource` offer the Keychain on macOS only. The pairing device key and `secretPort`
  use the Keychain on macOS and an owner-only file under `~/.local/share/serra` elsewhere (decision 3).
  `src/cli/serra.ts` tells a Linux desktop (the app's prefs exist) from a server. **Settings › Command line**
  on Linux copies `resources/app` and `resources/release-source` side by side to
  `~/.local/share/serra/cli/<version>/{app,release-source}`, keeps the current and previous copies, refreshes them
  after each update, and writes a wrapper that runs the system Node on `app/app/out/cli/serra.mjs`. Both folders are
  needed: the command reads `templates/` from its `codeRoot`, and `serra prepare` finds the bot's code through
  `releaseSourceRoot` (`src/deploy.ts:145`), which looks for `release-source` beside the app folder. `release-source`
  alone can't run the command: it has no `node_modules`, and `src/cli/main.ts` imports `@slack/bolt` and the ACP SDK. The AppImage's own paths can't be used
  either: they live in a mount that changes on every launch.
  At the start of the main process, when `APPIMAGE` is set, remove the `$APPDIR` entries that `AppRun` put in `PATH`,
  `LD_LIBRARY_PATH`, `XDG_DATA_DIRS` and `GSETTINGS_SCHEMA_DIR`, before any spawn or unit write. Otherwise
  `serviceUnit` (`src/service.ts:188`) writes a `/tmp/.mount_Serra*` path into the bot's systemd unit, and `serra` on
  the bot's `PATH` would be the Electron binary (`$APPDIR/serra`).
- [ ] Result: on Linux, first-run setup goes from the welcome to a running bot, and the tray can restart and stop it.
- [ ] Unit: the installed wrapper runs `serra --help` from a temporary `HOME` with system Node, and
  `releaseSourceRoot` resolves from the copied app folder, so `serra prepare` gets past the source lookup on a fixture
  profile. The environment clean-up
  leaves no `.mount_` path in a generated unit. Handler tests with `platform: 'linux'` for start, stop, install and profile removal (against a fake
  `ServiceDriver`), the Slack save choosing `.env`, and the picker without the Keychain. Each new test fails on trunk.
- [ ] Live: in the Linux CI job, which has a real systemd user manager, drive `setup.installService` and `bot.restart`
  through `createEngine` on a fixture profile and read `systemctl --user is-active`. On the Ubuntu desktop VM, run setup
  with a Telegram test bot (no real workspace), then **Restart** from the tray. Pass: the unit is active, `status.sock`
  answers, and the token is in the profile's `.env` with mode 600. Then quit the app and run `serra status --json`
  in a terminal. Pass: it answers `"ok":true` with no app running.
- [ ] Perf: none. The change adds no work on a hot path. Say so in the PR.

### L3. `fix(app): Linux wording, paths and tool hints in the app`

- [ ] Depends on: trunk.
- [ ] Files: `app/renderer/**` copy and logic, `src/tool-catalog.ts`, `app/main/tool-path.ts`, `docs/app/install.md`.
- [ ] Change: one `platformWords(platform)` in a pure module (Keychain or `.env`, "this Mac" or "this computer",
  Finder or "the file manager", the menu bar or the tray), used by the screens. `homeOf` matches `/home/<name>` too.
  `Sidebar.tsx:186` and `Servers.tsx:206` use `mod`. `keys.ts` takes the platform from the bridge's
  `app.info().platform`, not the user agent, so the screens and the hints agree. Tool hints give `apt`, `dnf` and the vendor install script off
  macOS.
- [ ] Result: no Mac-only words on Linux screens.
- [ ] Unit: `*.logic.ts` tests for `platformWords`, `homeOf` and the tool hints on both platforms.
- [ ] Live: the verify skill's screen walk with the mock bridge reporting `platform: 'linux'`, every screen captured.
  Pass: a whole-word search of the captured pages (`\bKeychain\b`, `\bMac\b`, `\bFinder\b`, `\blaunchd\b`, and `⌘`)
  finds nothing. Screenshots in the
  PR.
- [ ] Perf: none, copy only.

### L4. `feat(app): in-app updates for the Linux AppImage` (draft: replaces the app on disk)

- [ ] Depends on: L1.
- [ ] Files: `src/app-updates.ts`, `app/main/app-updater.ts`, `app/main/index.ts` (bundle path), `app/renderer/screens/updates.logic.ts`, tests.
- [ ] Change: as in "How Linux updates work" above.
- [ ] Result: **Restart to update** on Linux replaces the AppImage and reopens it, and falls back to the old file if
  the new one doesn't start.
- [ ] Unit: `assetFor` for every platform and architecture, including that a Linux arm64 app is never offered the
  Mac arm64 `.dmg` (fails on trunk). `installPlan` for a writable file, a read-only folder and no `APPIMAGE`. The
  version check refuses an AppImage whose `package.json` names another version.
- [ ] Live: on the Ubuntu runner, build version N and N+1, serve both through the updater's local feed, start N under
  `xvfb-run`, trigger download and restart. Pass: the process now running reports N+1, `<file>.previous` is gone.
  Second run with a broken N+1 that exits at start, third with one that hangs at start. Pass both times: N is back in
  place and running, and no N+1 process is left. Then once on the Ubuntu
  desktop VM by hand.
- [ ] Perf: download, check and swap time for a 130 MB AppImage on the runner, baseline the same steps for the `.dmg`
  on `macos-latest`. Fails if more than twice the Mac time.

### L5. `ci(release): publish the Linux AppImages with each release` (draft: release infrastructure)

- [ ] Depends on: L1, L2, L3, L4.
- [ ] Files: `.github/workflows/release-publish.yml`, `.github/workflows/ci.yml`, `docs/releasing.md`,
  `docs/app/install.md`, `docs/linux.md`, `README.md`, `CHANGELOG.md`.
- [ ] Change: the build matrix and the `SHA256SUMS` over every file, as in "How Linux gets released". Docs: Linux install (download, `chmod +x`, run, where to keep the file, the `--no-sandbox` note), the
  desktop path beside the server path in `docs/linux.md`, release notes naming the new files.
- [ ] Result: the next release has `.dmg`, two `.AppImage` files and one `SHA256SUMS`.
- [ ] Unit: a test runs alpha.12's `dmgFor` and `pickUpdate`, copied into a test fixture from the `v0.1.0-alpha.12`
  tag (CI's `check` job doesn't fetch tags), against a fixture release with all the new assets, and gets the same
  `.dmg`. The file list to hash lives in the workflow, so the live check below covers it.
- [ ] Live: a dry run of **Release: publish** by `workflow_dispatch` on a fork, or with `gh release create --draft` on
  a test tag that Isac approves first. Pass: the draft has four files and `sha256sum -c SHA256SUMS` passes on each.
  After the real release: an alpha.12 Mac updates to it, and the Linux AppImage from it opens on the desktop VM.
- [ ] Perf: release wall time, baseline the last three **Release: publish** runs. Fails if it grows by more than 15
  minutes (the legs run in parallel).

### L6. `feat(app): add Serra to the Linux applications menu`

- [ ] Depends on: L5.
- [ ] Files: one new `app/main/desktop-entry.ts` with its `*.logic.ts`, a row in **Settings › App**, docs, changelog.
- [ ] Change: on first run from an AppImage, offer **Add to applications menu**. It writes
  `~/.local/share/applications/dev.serra.app.desktop` and the icon, pointing at `$APPIMAGE`. The updater keeps the
  path, so the entry survives updates. **Remove** deletes both files.
- [ ] Result: Serra shows in the GNOME and KDE app launchers and can be pinned.
- [ ] Unit: the `.desktop` file text from the logic module.
- [ ] Live: on the desktop VM, add, find Serra in the launcher, open it, update, open it again from the launcher.
- [ ] Perf: none.

### L7 (only if users ask). `feat(app): a .deb for Debian and Ubuntu`

One more target in the same build, with Chromium's sandbox kept by electron-builder's AppArmor profile. The updater
downloads the `.deb`, checks it, and opens it with the system installer, since installing needs root.

### W1 to W6

Each has the same boxes. Live checks run on `windows-latest` runners. A real Windows 11 machine or VM for the
SmartScreen and install checks is decision 7. The perf boxes mirror L1, L4 and L5: installer size against the `.dmg`,
update time against the Mac, release wall time.

## Decisions for Isac

1. **Linux formats.** My pick: AppImage now, `.deb` only on demand (L7). Other choice: AppImage and `.deb` from L5.
2. **Linux architectures.** My pick: x86_64 and arm64. arm64 lets an Ubuntu VM on the Mac test real builds. Other
   choice: x86_64 only.
3. **Where Linux keeps tokens.** My pick for v1: the profile's `.env` (mode 600), as the Linux server already does, and
   an owner-only file for the pairing key. Other choice: the desktop keyring through `secret-tool` (libsecret). That
   keeps tokens encrypted at rest, but needs `libsecret-tools` installed and an unlocked keyring when the systemd
   service starts. Electron's `safeStorage` doesn't work here, because the bot runs in plain Node, not Electron.
4. **AppImage runtime.** My pick: the static runtime (beta in electron-builder 26.18), proven in L1, with the legacy
   FUSE2 runtime as the fallback.
5. **A Linux desktop for live checks.** The T480 is headless and off limits. My pick: an Ubuntu 26.04 Desktop arm64 VM
   in UTM on the Mac, created with Isac's go. Other choice: an x86 laptop with a Linux desktop.
6. **Windows signing.** Unsigned with the SmartScreen step, like the Mac today, or a certificate: Azure Artifact
   Signing (monthly fee, identity check, eligibility depends on country and organization) or an OV certificate from a
   CA. This is money and identity, so it is Isac's call. Nothing before W6 depends on it.
7. **A Windows machine for live checks.** A Windows 11 VM (an arm64 one runs in UTM on the Mac) or a spare PC.
8. **What "supported" means on Linux.** My pick: Ubuntu 24.04 and 26.04 on GNOME, tested. Other distributions are
   "should work".

## Risks

1. **No Chromium sandbox in the AppImage on Ubuntu 24.04 and later.** Measured in the generated `AppRun` and on the
   T480. Lower impact because the window loads no remote content. Mitigation: L7's `.deb` keeps the sandbox.
2. **Tray on GNOME.** GNOME shows tray icons only with the AppIndicator extension. Ubuntu enables it, Fedora does not.
   Without it the menu-bar features are hidden, and closing the window leaves Serra running with no icon
   (`app/main/index.ts:500` keeps the app alive while a tray exists). L1's live check covers Ubuntu. If Fedora matters,
   quit on last window close when no tray is visible.
3. **Wayland.** Saved window positions are ignored, and the tray's menu can't show two-line rows (already macOS only,
   `app/main/tray.ts:153`). Cosmetic.
4. **Tokens in plaintext on Linux.** Same as the Linux server today. Decision 3.
5. **Beta AppImage runtime.** Decision 4 has the fallback.
6. **Old Mac apps and new release files.** Checked in code (`dmgFor` filters `.dmg`), proven by L5's unit test.
7. **Release time and cost.** Two more Linux runners per release. They run in parallel with the macOS leg, which is
   the slow one.
8. **Windows core work is wider than it looks.** The status socket alone is about 50 files with tests. W1 should be
   split further if its diff passes a few hundred lines.
9. **Bot updates and the `serra` command need Node and pnpm on the desktop.** Same as macOS for the bot. The Linux server's `install.sh` downloads Node,
   but the desktop app does not. Diagnostics already reports a missing Node or pnpm.

## Not checked

- The AppImage was not built or run on Linux. The prototype stopped at the AppImage step on macOS. L1 is the proof.
- No Linux desktop session was used. The T480 has none, and it was only read.
- Windows claims come from reading the code, not from a Windows run.
- Azure Artifact Signing's price and eligibility rules were not checked for this plan. Check them at decision 6.
