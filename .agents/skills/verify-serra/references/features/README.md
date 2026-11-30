# Serra verification map

The maintained recipes for proving Serra's user-facing behavior. `control-serra` is short for `node .agents/skills/verify-serra/control-serra.mjs`, run from the repo root.

## Baseline

- Every drive starts from the same seeded world: two profiles, Friday and Scout, setup unfinished, Friday picked from Setup's chooser.
- Offline under `offline.sb`. eve on Vercel is the scripted fake agent.
- `control-serra doctor` must be all `ok` first.

## Conventions

- ARIA roles and names, and the `data-*` handles in the feature files, over CSS position.
- One journey per proven flow in `journeys/`. One-offs live in the run folder.
- Report a path you could not reach with the unmet precondition. Never report it verified through another path.

## Features

| Area | File | Journey |
| --- | --- | --- |
| Profiles: switcher, Settings › Profiles, menubar | [profiles.md](profiles.md) | `agent-change-refresh`, `switcher-click-away` |
| Settings › Worker: agent, eve on Vercel | [settings-worker.md](settings-worker.md) | `agent-change-refresh` |
