# Remote Screen Plan

Use the Windows PC, and later the M1 Pro, from inside Fleet. Setup and use are described under *Screen* in the README.

## Decision (2026-12-27)

[TailRemote](https://github.com/LewisOrton/tailremote) does the streaming, and Fleet only opens its page. It already has hardware video, sound, phone controls and a Mac host, and others maintain it.

We first built a Remote Desktop client into Fleet with IronRDP. It reached Windows' sign-in, but was dropped before a full session was tried: sound, phone controls and the Mac would all have been ours to build.

TailRemote is AGPL-3.0. Use it unmodified and don't copy its code into this repo.

## Status

- [x] TailRemote 2.5.1 installed on the PC, with its hash and signature checked. It answers over Tailscale.
- [x] Fleet: Screen group on the PC page, menu bar button, wake first, and a window per machine in `Fleet.app`.
- [x] Remote Unlock on the PC, a Windows service with full system rights. It shows the lock screen in WebKit and Chrome on the MacBook Air. Without it, there is no picture while the PC is locked or signed out.
- [x] Windows firewall: two block rules, named `Fleet: TailRemote only over Tailscale`, stop anything outside Tailscale from reaching TailRemote. They are separate because TailRemote recreates its own allow rule. Remove them only if you want its Direct Mode.
- [x] Tailscale rules: only the MacBook Air and iPhone can open port 7443 on the PC. The rules list devices one by one, so add each new device (such as the M1 Pro) before others can reach it.
- [x] Tailnet Lock, so a stolen Tailscale login can't add a device. New devices must be signed from the MacBook Air or the PC.
- [ ] Try a real session: picture, sound, Swedish keyboard, wake from sleep, iPhone, and Lumex at the same time.
- [x] iPhone: the page opens inside Fleet through the Hub, for listed devices only.
- [ ] M1 Pro, once it is online: install TailRemote, allow Screen Recording and Accessibility, and add `remote.url` to its entry in `config.json`.

## Keep in mind

- **Access:** TailRemote asks for no password, so the Tailscale rules decide who gets in. Don't use `autogroup:self` as a grant destination there: it would reopen port 7443 to every device.
- **Access through the Hub:** the PC sees the phone's page requests as coming from the Hub Mac, so its Tailscale rule can't tell devices apart there. The device list in `remote.phone` does. If the Hub moves to the M1 Pro, allow that machine in the PC's rule.
- **Physical screen:** TailRemote shows the PC's own screen, so anyone next to it can see what you do.
- **Remote Desktop:** signing in with Windows App takes the desktop away from the PC's own screen, and leaves it locked afterwards.
- **Maturity:** TailRemote was first published on 2026-12-02 and changes almost daily.
