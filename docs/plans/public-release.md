# Public release

Fleet is already public on GitHub. This list is the work to make it usable on someone else's machines, not only this Mac, this PC, and this set of apps.

Send new ideas in any order. They go under **Ideas to sort** first.

## Ideas to sort

- 

## What Fleet is

A Tailscale remote for your machines and the services on them.

1. See whether machines and services are okay.
2. Use the remote actions the app allows.
3. If a service page is not enough, reach the machine itself from any of your devices.

Each app decides what can be controlled remotely. Fleet is a remote for that list. Everything else stays in the app. See *What Belongs in Fleet* in [`docs/SERVICE_ONBOARDING.md`](../SERVICE_ONBOARDING.md).

Onboarding is how a new service gets a Fleet page: inspect it, pick the few facts and actions that keep you from being stuck with only a phone, and stay inside the schema. Fleet does not need to know every service in advance.

## Decided

- **Core:** machines, services, onboarding, reaching the machine, and Drop.
- **Reach the machine:** power, apps, files, terminal, screen, and unlock. The web UI has to work from any Tailscale device with a browser. `Fleet.app` can stay the nicer Mac client.
- **Drop stays in the product**, including Shrink and Secret mode. Basic Drop must work without extra tools. Shrink can stay optional.
- **Labs:** extra features for a specific setup. Turning one off hides it and leaves the data alone. Labs holds Accounts, Updates, Ask in T3 Code, and cloud hosts (Railway, Cloudflare, Google Drive).
- **Services, not Labs:** Lumex, Local AI, Tailscale, and anything else that runs on a machine. Onboarding adds them.
- **WSL, energy modes, and PC unlock** belong on the Windows machine page when that machine has them.
- **Required downloads:** Tailscale, and Fleet, including the Windows agent if there is a PC.
- **Screen:** keep TailRemote as the host, unmodified. Do not copy its code into this repo, and do not rebuild remote desktop inside Fleet. Fleet should install or update TailRemote when Screen is turned on, so it is not a separate hunt.
- **Terminal:** keep the terminal on the machine page. It uses that machine's own shell: the login shell on the Mac, usually `zsh`; PowerShell on the PC. Rex is not required for core. An optional "Open in Rex" can come later.
- **Hub:** stays on an always-on Mac. A Linux or Windows hub can wait. Say that in the README.
- **This install keeps working** from `config.json` and `prefs.json`. Personal services stay in this setup; they stop being assumed for everyone else.

## Must do

### Product split

- [x] Stop auto-attaching Lumex to every Windows machine (`hub/services/registry.mjs`). Lumex appears only when it is in `config.json`.
- [x] Make Local AI, WSL, and energy modes appear only when that machine has them.
- [x] Hide Labs features until they are turned on. A fresh install shows machines, services, Drop, and reaching the machine.
- [x] Keep this Mac and PC working after the split, with Lumex, Local AI, Updates, T3, and cloud hosts still available here.

### Terminal without Rex

- [x] Hub starts the Mac login shell for the machine-page terminal.
- [x] Windows agent starts PowerShell for the PC terminal.
- [x] Same allowlist as today: off until `terminal` is set, then only the Hub Mac and `terminal.devices`.
- [x] Phone, Mac, and PC browsers can type in that terminal. No Rex install.

### Screen without a separate hunt

- [x] Turning Screen on installs or updates the unmodified TailRemote host on that machine.
- [x] Fleet still opens the screen, with the phone proxy, controls, and unlock on top.
- [x] README says TailRemote is installed by Fleet, and that TailRemote is AGPL-3.0.

### Personal leftovers

- [x] Remove the default `https://lumex.lukasdahlgren.com` in `agent-win/server.js`.
- [x] Stop requiring `~/Scripts/energy-mode.ps1`. Energy modes need a Fleet-owned path, or they stay off until configured.
- [x] Neutral example names in `config.example.json`. No M1 Pro, RTX 3070, or Lumex unless that block is clearly optional.
- [x] Install docs that do not assume `~/code/fleet-dashboard`, `C:\Users\<user>\Scripts\pc-dashboard`, or the `root` repo.
- [x] Tests and fixtures use example names.

### Repo

- [x] Add a `LICENSE`.
- [x] README describes a fresh install: Mac hub, Tailscale, optional Windows PC, then services through onboarding. It must not promise Rex, Lumex, or `update-app`.
- [x] Secret scan of git history, plus a search for Tailscale addresses, home addresses, and personal hostnames.
- [x] Fresh-install test: clone, copy the example config, start the Hub, add one generic service, open Fleet from another device.

## Proposed

- [ ] Labs page in Fleet, same idea as Lumex: extra features for a specific setup, off hides them without deleting data.
- [ ] Optional "Open in Rex" for people who already use Rex.
- [ ] Bundle Node with the Hub and the agent later, so those installs need fewer extra downloads.

## After the release

- Linux hub, Windows hub, or a generic agent for every OS.
- AMD / Intel notes do not apply here; Fleet is not a video converter.
- In-app TailRemote updates beyond the first install, if the first version only installs once.

## Different computers

Fleet currently expects:

| Need | Now | Release |
| --- | --- | --- |
| Hub | Always-on Mac, Node.js 20+ | Same, stated clearly |
| Other machines | Windows PC with the agent | Optional. Mac-only must work |
| Network | Tailscale | Required |
| Terminal | Rex on each machine | Machine's own shell |
| Screen | TailRemote installed by hand | Fleet installs TailRemote |
| Drop Shrink | `ffmpeg`, `sips`, `cwebp` | Optional. Drop works without them |
| Updates | `update-app` from the `root` repo | Labs |
| Services | Lumex auto-added on every PC | Only services in config |

A Mac with Tailscale should get a working Hub, Drop, files, and a terminal. A Windows PC adds the agent. Screen appears after TailRemote is installed. Everything else is a service or a Lab.
