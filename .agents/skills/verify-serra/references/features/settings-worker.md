# Settings › Worker

Picks what runs the profile's new jobs: T3, an ACP agent, or eve on Vercel. Connect eve agent opens a form, checks the agent, then saves it to `agent-backend.json` and makes it the agent. The connected eve shows as a row with Check and Remove.

## Sub-features

- `agent-pick` picks T3 or an installed ACP agent.
- `eve-connect` Connect eve agent: URL, team, bypass secret; Connect <host> checks, then saves.
- `eve-check` Check on the connected row.
- `eve-remove` Remove <host>, confirmed in a dialog; new work goes back to T3.

## How to get to it (user POV)

- Settings › Worker (`#/settings/worker`), Agent section.

## Driving it with control-serra

- Connect: button "Connect eve agent", `dialog[open]` field "Agent URL" = `https://researcher.vercel.app`, button "Connect researcher.vercel.app". Done when `[data-eve-status]` shows.
- Remove: button "Remove researcher.vercel.app", then the same name in `dialog[open]`. Done when `[data-eve-status]` is gone.
- Side effect: `friday/agent-backend.json` under `root` holds `agent: "eve-cloud"` and `eve.host` after Connect, no `eve` after Remove.

## Gotchas

- Every ACP agent shows "Not installed" in the sandbox (the tool PATH holds only the fake `npx`), so `agent-pick` has no journey yet.
- A typed bypass secret reaches the stub `security`, so Connect fails with "Serra couldn’t save the bypass secret in the Keychain" and the call is in `secrets.log`. Leave it blank to connect.
