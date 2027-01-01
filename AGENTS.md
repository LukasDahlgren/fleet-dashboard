# Fleet Dashboard

Home-lab dashboard for a Mac and a Windows PC: a Node.js Hub with a PWA, a Windows agent, and a native macOS app. See `README.md` for features and setup.

## Shorthand

When the user says one of these names (with or without the `@`), they mean that part of the project:

| Say | Means |
| --- | --- |
| @hub | `hub/`: the Hub server, excluding the web UI |
| @web | `hub/public/`: the web UI / PWA, including on the phone |
| @mac | `macos-app/`: `Fleet.app`, including the menu bar popover |
| @agent | `agent-win/`: the PC agent |
| @mac-agent | `agent-mac/`: the agent on another Mac |
| @cloud | `hub/cloud/`: Railway and Cloudflare apps |
| @services | `hub/services/` and `services/`: service adapters, schema and templates |

## Parts

- `hub/`: the Hub, port 8788, run by launchd as `com.lukasdahlgren.fleet-dashboard`. The web UI is `hub/public/index.html`. Labs toggles live on `#/labs` and are saved in `prefs.json`.
- `hub/address.mjs`: which hostnames the Hub answers to, checked before every route, and the retry until Tailscale is up.
- `hub/services/`: generic service schema, probe/control drivers, registry, and adapters (see `docs/SERVICE_ONBOARDING.md`).
- `hub/cloud/`: Railway and Cloudflare apps shown as services. Read-only except Launch (wake or deploy) and Take offline (remove the deployment); tokens live in Keychain.
- `hub/remote.mjs`: links to each machine's live screen, streamed by TailRemote on that machine. See *Screen* in the README.
- `hub/screen-firewall.mjs`: warns when the firewall rule from `scripts/install-screen-firewall.sh` is missing, which leaves TailRemote's Direct Network port open.
- `scripts/mac-screen.sh`: turns viewing the Hub's own Mac on a phone `on` or `off`, with that rule. The **View on phone** switch runs it, and the Hub turns it off after 2 minutes without a viewer (`createScreenShare()` in `hub/screen-firewall.mjs`). `setup` installs a root-owned copy of the firewall script and a sudo rule for it, so rerun it after editing that script. Off by default, because the rule stops iCloud Private Relay.
- `hub/screen-proxy.mjs`: shows that page inside Fleet on listed phones. TailRemote has no password, so its `refusal()` check is what keeps other devices out. `hub/screen-phone.css`, `.js` and `hub/screen-trackpad.js` move the controls, add Esc, Back, Forward and Trackpad Only mode, and `hub/screen-keys.js` is the phone's keyboard and shortcuts. `hub/screen-connect.css` and `.js` restyle the connecting screen, there and in `Fleet.app` (`build.sh` bundles them).
- `hub/unlock.mjs`: unlocks a PC from its screen. `/api/machines/:id/unlock` checks Face ID and gives a one-time ticket, and the screen page trades it for the PIN (`/__fleet/unlock`) and types it with `hub/screen-unlock.js`, which `build.sh` also bundles for `Fleet.app` (`ScreenUnlock.swift`). `agent-win/lock.js` locks the PC again when the hold isn't renewed. Never log the PIN or send it anywhere else.
- `hub/layouts.mjs`: what each part of the UI shows and in what order, saved in `prefs.json` through `POST /api/layout`. It only stores ids and simple options per `surface` (such as `sidebar` or `machine:pc`). The pages use `arranged()` and `layoutEditor()` in `hub/public/index.html`, so add new sections, rows and options there instead of hard-coding them. `Fleet.app` gets its part as `menuBar` in the compact view.
- `hub/machine-icons.mjs`: resolves each machine's hardware type (auto-detecting Macs via `hw.model` and rendering Apple icons from `CoreTypes.bundle` on macOS, with built-in SVGs for PC/fallbacks).
- `hub/files.mjs`: allowlist-guarded remote file browser and upload/download handler (shares root-jail logic with `agent-win/files.js`). The window is `hub/public/files-ui.*`, the preview pages are `files-preview.js`, and `files-formats.js` parses Markdown, code, CSV and ZIP without touching the page. Files are untrusted: add their content as text, never as markup.
- `hub/terminal-live.mjs`: the terminal inside Fleet, typed into and read over an open connection to the Rex server (`hub/rex-connection.mjs`), or the Rex CLI for this Mac and when connecting fails. It gives a shell, so `terminalRefusal()` must guard every route that reaches it.
- `hub/updates.mjs`: the Updates page and the update buttons on services with `updateApp`. It runs `update-app` from the `root` repo, which keeps the list of apps, and only starts what is on that list, in a version from that app's `--sources`. One update runs at a time, except on the machines of an app marked `parallel` there. It installs software, so `terminalRefusal()` guards its routes. An update can restart the Hub, so its state is in `data/updates/`.
- `hub/t3.mjs`: the `t3code://new` link behind each machine's chat button. `Fleet.app` opens only that shape (`T3Link.swift`), so change both together.
- `hub/public/lumex-panel.js` and `.css`: Lumex's remote panel, opened from its service page. It follows Lumex's menu bar panel. The adapter's `panel()` and `agent-win/lumex-control.js` only carry its requests: Lumex checks every action and keeps the settings.
- `services/`: baseline service manifest (`TEMPLATE.service.json`) and adapter (`ADAPTER_TEMPLATE.mjs`) templates.
- `macos-app/`: `Fleet.app`, Swift 6 built with `swiftc` (no Xcode project). It talks to the Hub over HTTP.
- `agent-win/`: the PC agent, port 8787. It runs from `C:\Users\<user>\Scripts\pc-dashboard` on the PC, so edits here do nothing until installed with `update-app agent`. It answers only the PC itself and the devices in its `files.json`.
- `agent-mac/`: the Mac agent, port 8787, on another Mac. Copy the folder there. It answers only that Mac and the devices in its `files.json`.
- `tests/`: Hub tests. They start their own Hub on a free port.

## Commands

```bash
update-app fleet           # install the latest Fleet.app and Hub on the Hub's Mac, and restart both
update-app agent           # install the latest agent on the PC
update-app fleet --check   # only show which version is the latest
node --test tests/fleet.test.mjs
node scripts/validate-service.mjs --probe
```

| Changed | To see it live |
| --- | --- |
| `macos-app/` or `hub/`, including `hub/public/` | `update-app fleet`, then reload the page |
| `config.json` on the Hub's Mac | `launchctl kickstart -k gui/$(id -u)/com.lukasdahlgren.fleet-dashboard` there |
| `agent-win/` | `update-app agent` |
| `agent-mac/` | copy the folder to the other Mac and restart `node server.mjs` |

The Hub runs from its own copy in `~/.local/share/fleet/app`, not from a checkout, and reads `config.json`, `prefs.json` and `data/` in `~/code/fleet-dashboard` on that Mac. `update-app` (in the `root` repo) compares the checkouts on the PC and the Mac, uncommitted work included, and installs the latest. Inside a worktree it installs that worktree. It replaces and restarts what is running, so agents should only run it when asked, except with `--check`. To check a Swift change without touching the installed app:

```bash
./macos-app/build.sh && macos-app/build/Fleet.app/Contents/MacOS/Fleet --self-test
```

## Rules

- No npm dependencies. Use Node built-ins only.
- The Hub binds to `127.0.0.1` and the Tailscale IP only. Never bind it to `0.0.0.0`.
- `config.json`, `prefs.json` and `data/` are gitignored local state. Put new config keys in `config.example.json` too.
- Each app decides what can be controlled remotely, and Fleet is a remote for that list. Before adding a control for a service, read *What Belongs in Fleet* in `docs/SERVICE_ONBOARDING.md`.
- To onboard a new service, follow `docs/SERVICE_ONBOARDING.md` (inspect the service, ask the user what details/controls they want, stay inside the manifest/adapter guardrails, and validate with `scripts/validate-service.mjs`).
