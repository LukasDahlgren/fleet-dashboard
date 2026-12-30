# Fleet Dashboard (v1)

Zero-dependency Node.js home-lab dashboard PWA built to run on your always-on Mac (testing on MacBook Air now, ready to move straight onto the M1 Pro).

## Layout

- `hub/` — Always-on macOS hub & PWA UI (binds strictly to `127.0.0.1` + Tailscale IPv4, port `8788`)
  - `hub/mac-metrics.mjs` — Apple Silicon CPU, load, memory pressure, swap, APFS SSD free, battery/AC state, thermal state, net RX/TX, Keep Awake (`caffeinate`)
  - `hub/wol.mjs` — Pure Node.js UDP Wake-on-LAN magic packet broadcaster (no `wakeonlan` binary needed)
  - `hub/processes.mjs` — Process aggregation and pinned-process matching (whole name, ignoring case and `.exe`)
  - `hub/apps.mjs` — App shortcuts on the machine pages: lists installed Mac apps, opens and quits them, and reads their icons. PC apps use the icon of the same-named app on the Hub's Mac, or a letter. Only apps from a machine's own list can be added or opened
  - `hub/terminals.mjs` — Terminal button: lists each machine's [Rex](https://www.superlogical.com/rex) sessions and creates the `fleet` one
  - `hub/terminal-live.mjs` — the terminal inside Fleet: who may use it, the live screen and typing
  - `hub/rex-connection.mjs` — the open connection it uses to another machine's Rex server, which keeps typing fast
  - `hub/t3.mjs` — the link that asks about a machine in the T3 Code app
  - `hub/shrink.mjs` — Shrinks photos and videos sent through Drop, with `ffmpeg`, `sips` and `cwebp`
  - `hub/accounts.mjs` — Accounts: the services you use and pay for, with costs, renewal dates and reminders
  - `hub/logos.mjs` — Finds and saves the logos shown in Accounts
  - `hub/layouts.mjs` — What each page, the sidebar and the menu bar show, and in what order
  - `hub/prefs.mjs` — Layouts, app shortcuts and pinned processes per machine, saved to the gitignored `prefs.json` so every browser shares them
  - `hub/services/` — Guardrailed service registry, declarative probe/control drivers (`http`, `tcp`, `process`, `launchd`, `docker`, `file`), and pluggable adapters (`adapters/lumex.mjs`, and `adapters/tailscale.mjs` for the Hub Mac's connection and the devices on your tailnet, and `adapters/local-ai.mjs` for the local LLM on the PC)
  - `hub/cloud/` — Railway and Cloudflare apps and Google Drive storage shown as services, with alerts
  - `hub/public/` — The PWA in one static file, styled after Lumex (`design.md` in the Lumex repo): Overview plus a page per machine and per service. Each machine and service has its own color, picked automatically; green, yellow and red only show status
- `services/` & `docs/SERVICE_ONBOARDING.md` — Baseline service templates, onboarding guide, and `scripts/validate-service.mjs` guardrail validator
- `agent-win/` — Drop-in upgraded Windows PC agent (`C:\Users\lukas\Scripts\pc-dashboard`) supporting:
  - `Remote -Low`, `Remote -High`, and `Normal` modes (`energy-mode.ps1`)
  - Lumex Browser Access status (`LumexWebShareCaddy`, `LumexWebShareGateway`, `:47102`) + start/stop controls
  - Remote for Lumex (agent v8): the **Remote** button on Lumex's page opens a panel like Lumex's own menu bar panel, with browser access, TV access and DLNA, TVs asking to connect, what is playing, and the bitrate limit for TVs. The agent asks the running Lumex over loopback with a key Lumex makes at every start (`lumex-control.js`). Lumex decides what can be changed and keeps the settings
  - Who can connect to Lumex Browser Access (agent v6): Tailscale only, or public with the password. The switch is in the remote panel, or on Lumex's page while Lumex is too old for the panel. The sidebar shows an icon for the current choice, and Lumex must be running (`lumex-access.js`)
  - Confirmed PC Shutdown (`shutdown /s /t 5`)
  - App shortcuts (agent v4): lists Start menu desktop apps (`apps.ps1`), opens them, and closes their windows politely
  - Every running process with its CPU share (agent v3), so pinned processes resolve to running or stopped
  - WSL (agent v5): the default distro's CPU, memory and disk, listening servers, Docker containers and images, and failed systemd units (`wsl.js`, `wsl-status.sh`). Can start, stop and restart containers, and start WSL, which then stays on until it's shut down. Checking on it never starts it. Servers that listen on more than localhost open over Tailscale
  - Local AI (agent v10): whether the LLM in `media-ai` (WSL) is idle, loaded or working, which apps use it, and the GPU's memory (`local-ai.js`). Only the app's name, the task and the time are read, and checking never loads the model. **Free GPU memory** (agent v11) unloads it early, unless it's working. Add it to `services` as in `config.example.json`
  - Background status cache so `/api/status` responds immediately
  - Answers only the PC itself and the devices in `files.json` next to it (agent v7), so the Hub's Tailscale address must be there: `{ "devices": ["100.64.0.1"] }`. Update it with `./scripts/deploy-agent.sh`, run in WSL on the PC; `--check` only shows what differs
- `macos-app/` — `Fleet.app`, the unified native macOS desktop app (Lumex-style main window + menu bar popover + `⌘Ö` Drop)
- `scripts/install-mac-launchd.sh` — Install/uninstall the hub as a macOS `LaunchAgent` on the M1 Pro
- `scripts/install-fleet-launchd.sh` — Install/uninstall `Fleet.app` as a macOS login item (starts in menu bar on login)

## Run locally on Mac

```bash
node hub/server.mjs
```

- Local browser: `http://127.0.0.1:8788`
- Over Tailscale (phone / other devices): `http://<mac-tailscale-ip>:8788`

## macOS app (`Fleet.app`)

Unified native macOS app combining the full Lumex-style desktop window (Dock, Spotlight, dark under-window vibrancy, traffic lights, keyboard shortcuts) with the menu bar popover, drag-and-drop Drop tray, and global `⌘Ö` Drop shortcut. Needs only the Xcode Command Line Tools.

```bash
./macos-app/build.sh            # builds macos-app/build/Fleet.app
./macos-app/build.sh --install  # also copies it to /Applications/Fleet.app
open /Applications/Fleet.app
```

To install the latest version and restart it, run `update-app fleet` on any machine, or **Update Fleet** in Raycast. It comes from the `root` repo, finds the latest version among the checkouts on the PC and the Mac (uncommitted work included), and updates both Fleet.app and the Hub. If the new Hub doesn't answer, the previous one is started again. **Updates** in the sidebar, or at the bottom of Services on a phone, does the same for Fleet, its agent and every other app `update-app` knows, on devices that may use the terminal. An app's own page has an **Update** button at the top. For Lumex it also has a choice of version: the PC's main checkout, uncommitted work included, any worktree there, or GitHub. Fleet has the same choice on the Updates page, with worktrees on either machine; a worktree is installed exactly as it is, without the other work. **Update both** updates Lumex on the Mac and the PC at the same time. An app without an update script gets a T3 Code draft there that makes one, and work that isn't committed yet has a draft that suggests commit messages. If the PC and the Mac changed the same lines, it links to a T3 Code draft that combines them. The Hub's code is in `~/.local/share/fleet/app`; its `config.json`, `prefs.json` and `data/` stay in `~/code/fleet-dashboard`.

- Closing the main window (`⌘W`) keeps `Fleet.app` running in the menu bar and Dock; clicking the Dock icon or **Open Fleet** in the menu bar reopens the window.
- Pass `--background` (used by `./scripts/install-fleet-launchd.sh --install`) to start silently in the menu bar at login.
- Uses `http://127.0.0.1:8788` until changed via Settings (`⌘,` or the gear icon in the popover), e.g. to `http://m1pro:8788`.
- Menu bar polls every 3 s while open and every 30 s while closed.
- Headless checks (read-only, no windows), with an optional Hub address: `macos-app/build/Fleet.app/Contents/MacOS/Fleet --self-test [address]`. `--render <folder>` draws the popover and offline fallback states to PNGs.

## Move to the M1 Pro later

1. Clone this repo to `~/code/fleet-dashboard` on the M1 Pro.
2. Stop the Hub on the old Mac with `./scripts/install-mac-launchd.sh --uninstall`, so reminders and alerts aren't sent twice.
3. Copy `config.json`, `prefs.json` and `data/` from the old Mac. They aren't in Git. `data/` holds Accounts, logos, notification keys and biometric unlock.
4. In `config.json`, change the Hub Mac's `name`, `tailscaleIp` and `dnsName`, and every `remote` address that names the old Mac. Check the PC's `macAddress`.
5. On the PC, add the M1 Pro's Tailscale address to `devices` in `C:\Users\lukas\Scripts\pc-dashboard\files.json`. The agent refuses the new Hub until then.
6. Set up again what isn't in those files: the Keychain tokens (*Cloud apps*), `gh auth login`, `rclone config`, `brew install ffmpeg webp`, Rex, and TailRemote with its `tailscale serve` ports (*Screen*).
7. Run `./scripts/install-mac-launchd.sh --install`, then `tailscale serve --bg --https=8443 http://127.0.0.1:8788` for HTTPS on your tailnet.
8. On each phone and browser, open Fleet at its new address, add it to the Home Screen, and turn on notifications and biometric unlock again. Browsers tie both to the address.

The Hub and Tailscale start when you log in. With FileVault on, a Mac without a screen waits at the login window after every restart, so nothing on it is reachable over Tailscale until someone unlocks it. Try a restart before you rely on it.

The Hub answers only to `localhost`, its own addresses, the `dnsName` in `config.json`, `.ts.net` names, and names without a dot such as `m1pro`. This stops websites from reaching it through your browser.

## Customize

Press the sliders button on a page to choose what it shows. Drag a row by its handle to move it, or select the handle and use the arrow keys. Changes are saved on the Hub, so all your devices match. **Reset** goes back to the default.

- **Sidebar, phone tabs and menu bar**: the sliders button at the bottom of the sidebar, or **Sidebar and menu bar** in the Overview's panel.
- **Overview, Machines, Services, Projects and Drop**: sections, items and options such as picture size or hiding services that are off.
- **Machine pages**: sections, tiles, stats, services, apps, controls and options. Each machine has its own.
- **Service pages**: sections and key facts. Each service has its own.

Hiding something only changes that page. Warnings and alerts always show, and new machines and services show up by themselves.

## Files

The folder button on a machine opens its shared folders. Which devices may use it, and which folders they see, is the `files` block in `config.json`; on the PC it is `files.json` next to the agent. Files that usually hold keys or passwords stay closed.

- **Markdown** is shown as a page with contents, colored code, tables, tasks and callouts. Links to other files in the folder open inside Fleet. Pictures from other sites load only when you press **Web images**, since those sites would see it.
- **Code and logs** have colors, line numbers and line wrapping. Files over 512 KB show their start or end; logs open at the end.
- **CSV** is a table that sorts when you press a column, and **JSON** a tree that folds. **ZIP** lists what is inside without downloading it.
- **Pictures** zoom with a pinch, double tap or `ctrl`-scroll. **Video and sound** play and seek right away. **PDF** opens in the browser's own viewer, on phones in a new tab.
- **HTML** is shown without scripts or anything from the web. Markdown, CSV, JSON, SVG and HTML also have **Source**.
- `←` and `→` go to the previous and next file. On a phone, swipe a picture.

PDF, video, sound and ZIP from the PC need the current `agent-win/files.js` there. With an older one they can be downloaded.

## Accounts

The Overview lists the services you use and pay for, with a link to each, its billing page, cost and next renewal. **Import** takes a JSON list and skips names you already have.

- Monthly and yearly renewal dates move forward by themselves. The monthly total counts a twelfth of yearly plans and the latest bill of pay-as-you-go ones, without converting currencies.
- Reminders go to devices with Drop notifications on, between 9 and 21: 7 days before yearly renewals, 3 days before other renewals and trial ends. Missed ones are sent when the Hub is back.
- Logos come from each service's own website, fetched by the Hub and kept in `data/drop/logos/`. Without one, the first letter is shown.
- Only devices authorized for Drop can see or change the list. It is saved in the gitignored `data/drop/accounts.json`. Keep passwords and keys in Bitwarden, not here.

## Cloud apps

Railway apps and Cloudflare Workers show up under Services by themselves, checked once a minute. Fleet only reads them, except when you press **Launch** or **Take offline**.

1. Create the tokens: a [Railway](https://railway.com/account/tokens) account or workspace token, and a [Cloudflare](https://dash.cloudflare.com/profile/api-tokens) token with the account permission *Workers Scripts: Read*. Railway has no read-only tokens, so treat that one like a password.
2. Save each in the Hub Mac's Keychain. The command asks for the token: `security add-generic-password -U -a fleet-dashboard -s fleet-railway -w` (or `fleet-cloudflare`).
3. Add `cloud` to `config.json` as in `config.example.json`, leaving out providers you don't use, and restart the Hub.

- Only a Railway project's main environment is shown. Its databases, disks and buckets are listed under *Runs on* on the project's app pages, with how much space they use.
- Cloudflare doesn't know about failed deploys. For Workers deployed by GitHub Actions, list the repo and workflow under `cloudflare.workers`, and the Hub reads the result with the GitHub CLI (`gh`).
- To keep an app out of Services and get no alerts about it, add its id (the last part of its page's address, like `railway-my-app`) to `hidden`. It's still listed under Projects. To give one a logo, list its id under `icons` with an icon name from `ALLOWED_ICONS` in `hub/services/schema.mjs`. To show a companion app attached under another service (like Lumex Sync under Lumex), right-click it in Fleet (or open **Customize** on either service's page), or set a default under `parents`.
- Devices with Drop notifications on are told when a deploy fails, when an app goes down for two checks in a row, and when it's back. Apps that sleep when idle are never contacted, since that would wake them.

### Projects and quick access

**Projects** lists everything that runs on your machines and cloud hosts, grouped by host. Pin the ones you use to show them in **Quick access** at the top of the Overview.

- **Launch** opens a tab that starts the app and goes to it once it answers. A sleeping Railway app is woken. One with nothing running is deployed, which can cost money. Opening the progress page's address yourself asks first.
- **Take offline**, on a Railway app's page, removes its deployment after asking. Its disk, settings and address stay, so you can launch it again. Apps that aren't in `hidden` don't have the button, since those are meant to stay up.
- Both use the same Railway token as above. Fleet has no way to delete apps or disks, or to change settings on Railway.
- For apps you only use now and then, turn on *Serverless* in the Railway service's settings. It then sleeps when idle and starts faster than a new deploy.

### Google Drive

Shows how much of your Google storage is used, free and in total. Google counts Drive, Gmail and Photos together.

1. On the Hub Mac, install [rclone](https://rclone.org/drive/) and log in to Google with `rclone config`. Fleet needs no token of its own.
2. Add `"gdrive": { "remote": "gdrive" }` under `cloud` in `config.json`, with the name you gave the remote, and restart the Hub.

## Tailscale

Shows whether the Hub Mac is connected and every device on your tailnet. Add the `tailscale` service from `config.example.json` to `config.json` to turn it on. Fleet never changes Tailscale settings.

- Each device has a menu to send to it with Drop (if it is set up there), copy its address, and test the connection. The test shows the response time and whether traffic goes directly or through a slower relay.
- Devices named `…-rex`, which the Rex app adds, are in a **Rex** group that starts closed. They don't count in the Online number.
- Devices with Drop notifications on are told once, 14 days before a device's Tailscale login expires, between 9 and 21.

## Screen

A machine's page has a **Screen** group, and the menu bar a screen button, that open its live desktop. [TailRemote](https://github.com/LewisOrton/tailremote), a separate app installed on the machine, does the streaming; Fleet only opens its page.

- Set `remote` per machine in `config.json`. `url` is the address TailRemote shows, such as `https://pc.your-tailnet.ts.net:7443`. On a PC, the optional `rdp` host name adds a Windows App button. Leave `remote` out to hide the group. A machine never shows its own screen.
- `Fleet.app` gives each machine its own window, and closing it ends the session. It remembers its size and full screen. Shortcuts go to the machine, except ⌃⌘F for full screen.
- On a PC, ⌘ works as Ctrl, so ⌘C and ⌘V copy and paste, also between the PC and the Mac. ⌃ is then the Windows key. Turn it off with **Use ⌘ as Ctrl** in the Screen menu.
- That window has no title bar: rest the pointer at its top edge to get it back, then drag it to move the window. TailRemote's floating toolbar is replaced by a **Screen** menu in the menu bar, there while a screen is in front, with sound, Data Saver, size, stats, codec, displays, ⌘ as Ctrl, Ctrl+Alt+Del and Reconnect.
- On a phone it opens on top of Fleet; close it to get back. Other browsers open a new tab.
- To show it full screen inside Fleet on a phone, without Safari's buttons and with the mouse, Esc, Back and Forward buttons beside the picture in landscape, set `remote.phone`: `url` is an address on the Hub Mac, `port` a free local port, and `devices` the Tailscale addresses (IPv4 and IPv6) of the phones allowed in. Then run `tailscale serve --bg --https=7444 http://127.0.0.1:8789`. Only the page goes through the Hub; video goes straight to the phone, in HD (1920×1080) at 30 fps at most. Each machine needs its own pair of ports, such as 7445 and 8790 for the next one. For the Hub's own Mac, also set the machine's `tailscaleIp` and run `./scripts/mac-screen.sh setup` once. Then turn on **View on phone** under Controls on the Mac's page, or tap **Turn on & open** on the phone, when you want to view it. It is a switch because TailRemote refuses to show a Mac to itself. Fleet reads its passcode from TailRemote's settings. That turns on TailRemote's Direct Network, which opens port 7446 to every network the Mac is on, so the script first adds a firewall rule that lets only the Mac itself use it. iCloud Private Relay doesn't work on the Mac while the rule is there, so turn it off when you are done. The Hub also turns it off once nobody has viewed the Mac for 2 minutes. `./scripts/mac-screen.sh on` and `off` do the same. The setup asks for your password and lets the Hub add and remove that one rule without it; `setup --remove` undoes that. Run the setup again after changing `scripts/install-screen-firewall.sh`. The rule is checked every 5 minutes, and Fleet shows a warning and sends a notification when it is missing while Direct Network is on.
- The keyboard button there opens Fleet's own keys. In landscape that is a row of shortcuts, with **ABC** for see-through letters; upright, the same shortcuts sit above the iPhone's keyboard. **More** has further shortcuts, and Ctrl, Alt and Win stay on for the next key.
- A line above the keys shows what you typed. Tap it to show dots instead, for passwords. **Type** opens a box for longer text, with autocorrect and dictation, and sends it when you are done.
- If a PC is asleep, **Wake & open** wakes it first.
- On a Mac, install `TailRemote.app` in `/Applications`, run `/Applications/TailRemote.app/Contents/MacOS/TailRemote start --headless`, and allow it under Screen Recording and Accessibility in System Settings. Run it with `status` to see its address and what is missing. For a Mac without a display, add one with `display add --width 1920 --height 1080 --hidpi`.
- TailRemote asks for no password: every device your Tailscale rules let reach port 7443 can control the machine.
- Without TailRemote's Remote Unlock, a machine can't be used while it is locked or signed out.
- **Unlocking a PC:** set `remote.unlock` to `true` for it, and save its Windows PIN with `security add-generic-password -U -a fleet-dashboard -s fleet-unlock-pc -w` (`pc` is the machine's id) on the Hub's Mac, and on each Mac where you want it in `Fleet.app`. When its screen opens locked, a phone asks for Face ID or its passcode, and `Fleet.app` for Touch ID or the Mac's password. Fleet then types the PIN. Phones need biometric unlock turned on, as for Drop's secrets, and `remote.phone`.
  - The PC locks again about 90 seconds after you close its screen, unless someone has used it since. The agent on the PC does that (`agent-win/lock.js`), so it also works when the Hub goes to sleep.
  - Fleet stops after two tries that didn't unlock it, because Windows blocks the PIN after a few wrong ones.
  - The PIN passes through the page that shows the screen, since TailRemote takes typing from there. Use a PIN and not your password, because a PIN only works on that PC.

## Terminal

Each machine has a **Terminal** button that opens a session named `fleet` in the Rex app, on the Mac or your phone, creating the session if needed. Its page also lists the other open sessions. If a PC is asleep, **Wake & open** wakes it first; on a phone, tap **Open** again if iOS blocks the switch.

- Set `rex` per machine in `config.json`: `true` for the Hub's own Rex server, or another server's address, such as `pc-rex.your-tailnet.ts.net`. Leave it out to hide the button.
- The device you open it from needs Rex, with that machine saved as a host.
- To use the terminal inside Fleet, add `"terminal": { "devices": [] }` to `config.json`. That allows the Hub Mac; list the Tailscale addresses (IPv4 and IPv6) of other devices that may use it, such as your phone. Restart the Hub afterwards.
- **An allowed device can run any command on every machine that has `rex` set.** Without the `terminal` block the Hub never types or reads the screen. Other devices, other websites and Tailscale Funnel are refused.
- Click the terminal to type, or expand it. On a phone it opens full screen, with Esc, Tab, Ctrl+C and arrow keys below. Type `exit` to end the session.
- It is the same session as in Rex, so you can switch between them. While it is open in the Rex app, Rex decides its size.
- Fleet shows the last 600 to 1,200 lines and has no mouse support. Use Rex for full-screen programs.
- The Hub finds `rex` inside `Rex.app` or Homebrew. Set `rexPath` in `config.json` if it is somewhere else.

## Ask in T3 Code

Each machine has a chat button that opens the T3 Code app on the device you are using, with a new draft that starts with "About" and the machine's name. Nothing runs until you press Send.

- Set `"t3": { "repo": "owner/root" }` in `config.json` to the GitHub repository of the T3 Code project the drafts belong to, and restart the Hub. Leave it out to hide the button.
- The device needs the T3 Code app with that project. T3 Code decides which machine the chat runs on, so check it before you send.

## Drop Shrink

Choose photos or videos in Drop, then **Shrink** instead of **Original**. The Hub converts them and puts the smaller copy in Drop, by default back on the device you sent from. You get one notification per batch.

- **Video**: Smaller (1080p HEVC), Smallest (720p HEVC), Plays anywhere (1080p H.264) or Fit under 10, 25, 50 or 100 MB (H.264, 1 MB = 1,000,000 bytes). HDR stays HDR in HEVC and is converted to normal range in H.264.
- **Photo**: Share (2048 px JPG), Web (1600 px WebP), Small (1280 px JPG) or Same size (full resolution, more compression). HEIC works; GIF doesn't.
- Location data is removed unless you tick **Keep location data**. WebP copies carry no metadata at all.
- Nothing is made larger than the original. If a file is already small, Drop says so and doesn't add a copy.
- Uploads are converted in `data/drop/shrink/`, deleted right after, and count toward the Drop storage limit while they wait. Restarting the Hub cancels running jobs.
- Runs on the Hub Mac only, one video and one photo at a time. Needs `brew install ffmpeg webp`; without them Drop hides the options it can't do. The code is `hub/shrink.mjs`.

## Drop Secret mode

Drop includes a **Secret** toggle for sending one-off passwords or tokens (text only, up to 16 KB) to a single registered device:

- **Memory-only on the Hub**: secret text lives only in Hub process memory for 10 minutes, never in `data/drop/items.json`, logs, or push payloads (`New secret` only). Restarting the Hub clears pending secrets.
- **One-time reveal**: the sender can see metadata in Sent and revoke it, but cannot read it back. The recipient reveals the secret (masked by default, auto-hides after 30 s, tab hide, or navigation) and acknowledges receipt so the Hub deletes it. Secrets cannot be pinned or extended.
- **Per-device biometrics**:
  - **macOS (`Fleet.app`)**: *Require Touch ID to reveal secrets* is on by default (with Mac password fallback) and covers both the popover and main window. Copying a secret marks the pasteboard as concealed, transient, and host-local (off Universal Clipboard), and clears it after 60 s or on quit if unchanged.
  - **Browsers**: the page asks you to set up biometric unlock before opening the first secret, wherever the browser supports it; after that the Hub enforces it. Over plain HTTP, or without a platform authenticator, secrets open without it until then. Uses a WebAuthn platform authenticator (Face ID, Touch ID, Windows Hello; ES256 & RS256) when opened over HTTPS on a Tailscale DNS hostname (e.g. `https://<name>.ts.net`). Public credentials are stored in `data/drop/webauthn.json` (`0600`). Removing enrollment requires a successful WebAuthn assertion.
  - **Renaming the Hub in Tailscale**: browsers tie biometric credentials to the hostname, so each device is asked to set up biometric unlock again. The Hub allows this only on its current Tailscale name, and keeps secrets locked until it is done.
  - **Manual WebAuthn recovery**: if a device loses its authenticator, delete `data/drop/webauthn.json` on the Hub Mac (or remove that device's entry) and restart the Hub.
- **Honest limits**:
  - Not end-to-end encrypted: the Hub holds the plaintext in memory until it is revealed/acknowledged or expires.
  - Any program running on the Hub Mac can impersonate a device through loopback (`127.0.0.1`).
  - Browsers use the ordinary clipboard and cannot clear copied secrets automatically. On iPhone, Drop shows a **Clear clipboard** button after you copy one.
