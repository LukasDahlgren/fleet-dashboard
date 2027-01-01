# Fleet

A Tailscale remote for your machines and the services on them.

Fleet shows whether machines and services are okay, runs the remote actions each app allows, and reaches the machine itself when a service page is not enough: power, apps, files, a terminal, the screen, and PC unlock.

The Hub is a zero-dependency Node.js server with a web UI. It stays on an always-on Mac. A Windows PC is optional: install the agent there if you have one. `Fleet.app` is the Mac client. Other devices, including a Windows PC, use the web UI in a browser.

## What you need

- An always-on Mac with Node.js 20 or later
- [Tailscale](https://tailscale.com/download) on the Hub Mac and on every device that will open Fleet
- Fleet itself
- The Windows agent, if you have a PC

Drop works without extra tools. Shrink can use `ffmpeg`, `sips`, and `cwebp` when those are installed.

Screen uses [TailRemote](https://github.com/LewisOrton/tailremote), which Fleet installs. TailRemote is AGPL-3.0 and stays a separate, unmodified program. Fleet does not include TailRemote's code. The Mac host is currently Apple Silicon.

## Fresh install

1. Install Tailscale on the Hub Mac and sign in. Enable MagicDNS and HTTPS certificates in the Tailscale admin DNS page, so machines have `https://…ts.net` names.
2. Clone this repository onto the Hub Mac, in a folder of your choice.
3. Create the config and edit it:
   ```bash
   ./scripts/setup.sh
   ```
   Set the Mac's Tailscale address and DNS name. Put the Tailscale addresses that may use the terminal and files in `terminal.devices` and `files.devices`. The example starts with only this Mac. Labs stay off until you set `labs.accounts`, `labs.updates`, `labs.t3`, or `labs.cloud` to `true`.
4. Start the Hub:
   ```bash
   node hub/server.mjs
   ```
   The Hub listens on `127.0.0.1` and on the Mac's Tailscale address, port 8788. It does not listen on every interface.
5. Open Fleet from the Mac, or from another device on the same Tailscale network, at `http://<hub-tailscale-ip>:8788` or the Mac's `https://…ts.net` name if you publish that port with Tailscale.
6. To keep the Hub running after login:
   ```bash
   ./scripts/install-mac-launchd.sh --install
   ```
7. Add services through onboarding: [`docs/SERVICE_ONBOARDING.md`](docs/SERVICE_ONBOARDING.md). Validate a definition with `node scripts/validate-service.mjs`.

A Mac with Tailscale is enough for the Hub, Drop, files, and a terminal. The terminal uses that machine's own shell. Accounts, Updates, Ask in T3 Code, and cloud hosts are Labs: extra features for a specific setup, off until you turn them on.

### Windows PC (optional)

1. Install Tailscale on the PC and Node.js 20 or later.
2. Copy `agent-win/` to a folder on the PC.
3. In that folder, copy `files.example.json` to `files.json` and put the Hub Mac's Tailscale address in `devices`.
4. Install the agent as a logon task, from an elevated PowerShell in the agent folder:
   ```powershell
   .\setup-dashboard.ps1 -Install -Elevate
   ```
5. Add the PC to `config.json` as a `remote-win` machine:
   ```json
   {
     "id": "pc",
     "type": "remote-win",
     "name": "Windows PC",
     "role": "Windows PC",
     "hardware": "pc-tower",
     "agentUrl": "http://<pc-tailscale-ip>:8787",
     "macAddress": "XX:XX:XX:XX:XX:XX",
     "dnsName": "pc.your-tailnet.ts.net"
   }
   ```
   Then restart the Hub.

The agent answers only the PC itself and the devices in `files.json`.

### Labs (optional)

Labs stay off on a fresh install. Turn one on in `config.json` when that setup exists:

- `labs.accounts`: the Accounts list
- `labs.updates`: Updates, if `update-app` is installed on the Hub Mac
- `labs.t3`: Ask in T3 Code, and set `t3.repo` to a GitHub repository such as `owner/name`
- `labs.cloud`: Railway, Cloudflare, and Google Drive, and add a `cloud` block

Turning a Lab off hides it and leaves the data alone.

### Screen

On a machine page, choose **Turn Screen on**. Fleet downloads the official TailRemote host, checks its hash and signature, and installs it unmodified:

- Mac: `TailRemote.app` in `/Applications`. Allow Screen Recording and Accessibility if macOS asks.
- Windows: the signed TailRemote setup program.

Fleet then opens TailRemote's page. On a listed phone, Fleet can show that page with its own controls. TailRemote has no password, so add those phones to `remote.phone.devices` after Screen is on. Viewing the Hub Mac from a phone also needs the firewall setup in `scripts/mac-screen.sh`.

Remote unlock of a PC stays behind Face ID or Touch ID. The PIN is never logged.

### Tests

```bash
node --test tests/*.test.mjs
```

The tests start their own Hub on a free port.

## Security

Fleet is for a private Tailscale network, not the public internet.

- The Hub binds only to loopback and its Tailscale IPv4 address, and checks `Host` headers against DNS rebinding.
- The terminal, phone screen proxy, file browser, and PC agent need an explicit device allowlist.
- Drop Secret mode keeps plaintext in Hub memory and asks for biometrics on each device.

## Layout

```
hub/                  Hub server, web UI, services
agent-win/            Windows PC agent
macos-app/            Fleet.app
services/             Service templates
docs/                 Service onboarding
scripts/              Setup, launch, firewall, and validation scripts
tests/                Node.js tests
config.example.json   Example Hub configuration
```

## License

Fleet is MIT. See [LICENSE](LICENSE).

TailRemote is a separate program under AGPL-3.0: [https://github.com/LewisOrton/tailremote](https://github.com/LewisOrton/tailremote).
