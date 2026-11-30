# Profiles

The profiles on this Mac, shown in three places that must agree: the switcher at the top of the sidebar, Settings › Profiles, and the menubar (from two profiles). Each row names the profile, its status, and for eve on Vercel a cloud mark ("agent at <host>"); Settings › Profiles also shows the agent's name.

## Sub-features

- `switcher-rows` lists every profile with status and cloud mark.
- `settings-profiles-rows` lists the same, with the agent's name.
- `menubar-rows` lists every profile with status (no agent or cloud mark).
- `follows-agent-change` all three follow a change of agent at once, with no refocus.
- `switcher-click-away` a click anywhere outside the open switcher closes it.

## How to get to it (user POV)

- Click the profile name at the top of the sidebar (any screen but Setup).
- Settings › Profiles (`#/settings/profiles`).
- The menubar icon.

## Driving it with control-serra

- `drive agent-change-refresh`: connects and removes eve in Settings › Worker and reads the switcher row and Settings › Profiles row after each, polling up to 3 s.
- `drive switcher-click-away`: opens the switcher and clicks the screen, the empty sidebar and the title bar with real macOS clicks (`real-click.swift`, built into `~/.cache/serra-verify/` on first use). It moves the pointer on screen and needs Accessibility access for the terminal; without it the drive is INCONCLUSIVE.
- Switcher: click `[data-serra-sidebar] button[aria-haspopup=menu]`, read `[role=menu][aria-label=Profiles] [data-profile-row]` aria-labels, press Escape.
- Settings › Profiles: `ul[aria-label=Profiles] li[data-profile]` aria-labels.
- Menubar: `menus()`.

## Gotchas

- Playwright's clicks reach the page without the window server, so they miss anything a title-bar drag area (`-webkit-app-region: drag`) does to a click. A bug about clicks near the title bar, or in a menu opened from it, needs `switcher-click-away`'s real clicks.

- A window `focus` event rereads the list, which hides a missing live update. Count focus events around the check.
- The menubar shows no agent, so `menus()` can only show that main redrew it, not which agent it knows.
- With one profile the switcher shows "Serra" and no cloud mark: the seed makes two on purpose.
