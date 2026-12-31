# Fleet

A zero-dependency home-lab dashboard, control plane, and cross-device utility suite for managing a Mac and a Windows PC over Tailscale.

It consists of three parts:
- **Hub (`hub/`)** — A zero-dependency Node.js server and single-file PWA designed to run on an always-on Mac (binds strictly to `127.0.0.1` + Tailscale IPv4).
- **Windows Agent (`agent-win/`)** — A lightweight Node.js agent for a Windows PC (metrics, WSL2 status, power/energy modes, remote file access, screen lock/unlock, local AI & media service hooks).
- **macOS App (`macos-app/`)** — A native SwiftUI / AppKit menu-bar and desktop app (`Fleet.app`) with Touch ID secret reveal, native Drop receiver, and per-machine remote screen windows.

---

## Highlights

- **Zero npm runtime dependencies** — Built directly on Node.js built-ins (`http`, `crypto`, `dgram`, `child_process`, etc.) and vanilla HTML/CSS/JS for the PWA.
- **Machine monitoring & power control** — Live Apple Silicon metrics (CPU, load, memory pressure, swap, APFS free space, battery/AC, thermal state, network, Keep Awake via `caffeinate`), Windows + WSL2 metrics, pinned processes, app launchers, and pure-Node UDP Wake-on-LAN (`hub/wol.mjs`).
- **Guardrailed service registry (`hub/services/`)** — Declarative probe and control drivers (`http`, `tcp`, `process`, `launchd`, `docker`, `file`) with a schema validator (`scripts/validate-service.mjs`), plus pluggable adapters (Tailscale peers & ping diagnostics, local LLM status, media server remote control) and cloud status monitors (`hub/cloud/` for Railway, Cloudflare, and Google Drive).
- **Drop (cross-device sharing)** — Send links, notes, and files between registered Tailscale devices, with:
  - **Drop Shrink (`hub/shrink.mjs`)** — On-the-fly video (HEVC / H.264 / target file size) and photo (JPG / WebP) transcoding with `ffmpeg`, `sips`, and `cwebp`, stripping GPS metadata by default.
  - **Secret mode (`hub/webauthn.mjs`)** — Memory-only, one-time-reveal secret sharing with 10-minute TTL and per-device biometric gating (Touch ID in `Fleet.app`, WebAuthn Face ID / Touch ID / Windows Hello in browsers over `https://*.ts.net`).
- **Remote Screen & Unlock** — Integrates with [TailRemote](https://github.com/tailremote/tailremote) (AGPL-3.0, used unmodified via external links/proxy) with a device-allowlisted phone proxy (`hub/screen-proxy.mjs`), touch/trackpad & shortcut controls, macOS firewall toggling (`hub/screen-firewall.mjs`), and biometric-gated PC PIN unlock (`hub/unlock.mjs`).
- **Live Terminal (`hub/terminal-live.mjs`)** — Device-allowlisted browser terminal backed by [Rex](https://www.superlogical.com/rex) sessions.
- **Remote File Browser (`hub/files.mjs`, `agent-win/files.js`)** — Root-jailed file browsing, upload/download, and safe client-side previews (Markdown, code, CSV, ZIP).
- **Accounts (`hub/accounts.mjs`)** — Personal service/subscription tracker with renewal reminders and SSRF-guarded logo fetching (`hub/logos.mjs`).

---

## Security Model

Fleet is built for a private Tailscale network (not the public internet):
- The Hub binds only to loopback and its Tailscale IPv4 address, validates `Host` headers against DNS rebinding (`hub/address.mjs`), and rejects Tailscale Funnel traffic on sensitive endpoints.
- High-privilege features (remote terminal, phone screen proxy, remote file browser, PC agent) require explicit device IP allowlists.
- Drop Secret mode keeps plaintext strictly in Hub memory (never written to disk, logs, or push payloads) and enforces WebAuthn / Touch ID per device.

---

## Repository Layout

```
hub/                  Node.js Hub server, PWA (hub/public/), service registry & cloud monitors
agent-win/            Windows PC agent (Node.js + PowerShell helpers)
macos-app/            Native macOS SwiftUI/AppKit app (Fleet.app)
services/             Service definition templates and adapter starter
docs/                 Service onboarding guide
scripts/              Build, launchd, firewall, agent deploy, and validation scripts
tests/                Node.js built-in test runner suite (node --test)
config.example.json   Annotated example Hub configuration
```

---

## Running Locally

Fleet expects macOS for the Hub (Node.js 20+) and optionally a Windows PC for `agent-win/`.

1. Copy `config.example.json` to `config.json` and fill in your machines, Tailscale IPs/hostnames, and optional feature blocks (`drop`, `terminal`, `files`, `remote`, `t3`).
2. Start the Hub:
   ```bash
   node hub/server.mjs
   ```
3. Run the test suite:
   ```bash
   node --test tests/*.test.mjs
   ```
4. To add custom services, see [`docs/SERVICE_ONBOARDING.md`](docs/SERVICE_ONBOARDING.md) and validate definitions with `node scripts/validate-service.mjs`.
