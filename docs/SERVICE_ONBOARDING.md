# Onboarding a New Service

This guide defines how to onboard **any** service into Fleet Dashboard — with clear guardrails, zero UI boilerplate, and room for service-specific details.

Every service is different. Do **not** follow a rigid per-category checklist. Instead, inspect the actual service at hand, evaluate what is genuinely useful to see or control, and ask the user before making choices that depend on how they plan to use it.

Apps on Railway and Cloudflare need none of this: they are found automatically (see *Cloud apps* in the README).

---

## What Belongs in Fleet

**Each app decides what can be controlled remotely. Fleet is a remote for that list, and everything else stays in the app.**

- **Deciding what goes on the list:** would the user be stuck without it, away from that machine with only a phone? Starting DLNA, approving a TV and lowering the bitrate on poor wifi pass. Choosing which movies are shared, or managing remembered devices, stays in the app.
- **The app owns it:** the app stores the setting and does the work. Fleet sends the request, shows the result, and never keeps its own copy.
- **The service page stays simple:** status, Start / Stop, and at most a few key details. If an app has more remote controls, put them in a separate remote panel opened from its page.
- **Example:** Lumex's list is `HostAction` in `app/src/shared/sharing-panel.ts` in the Lumex repo. Its remote panel follows Lumex's macOS menu bar panel, without what doesn't matter on a phone.

---

## Core Baseline (What Every Service Has)

Start from [services/TEMPLATE.service.json](../services/TEMPLATE.service.json). Every service entry in `config.json` (`services: [...]`) shares the same baseline identity and contract:

- `id` — unique lowercase slug (`^[a-z0-9][a-z0-9_-]{0,47}$`)
- `name` — display name in the sidebar, overview, and `Fleet.app`
- `machineId` — host machine ID from `config.machines`
- `icon` — built-in icon (`server`, `globe`, `terminal`, `database`, `cpu`, `sparkles`, `file`, `play`, `mac`, `pc`, `lumex`, `gdrive`, `tailscale`) or a custom image at `/icons/<name>.png` / `.svg` (stored in `hub/public/icons/`)
- `category` *(optional)* — `service` (default), or `network` to list it under **Network**, apart from the other services
- `url` *(optional)* — `http://` or `https://` web UI link shown as the **Open** button and **Access** card
- `port` *(optional)* — host port, used by the validator to catch collisions on the same machine
- `description` *(optional)* — short one-liner for the service page header
- `probes` (or `adapter`) — how Fleet determines `Running`, `Degraded`, or `Stopped`
- `control` *(optional, defaults to `null` / read-only)* — how Fleet starts, stops, or restarts it
- `updateApp` *(optional)* — the app's name in `update-app --list`, which puts its update buttons on its page. Add the app to `APPS` in `scripts/update-app` in the `root` repo first; `steps`, `sources` and `parallel` there are optional and give it named steps, a choice of version and **Update both**. A Railway or Cloudflare app gets it from `cloud.updateApps` instead, as in `config.example.json`. Without either, its **Update** button opens a T3 Code draft that sets it up
- `parent` *(optional)* — another service's id (e.g. `pc:lumex-browser`) to show this service as an attached sub-row under it while keeping it a separate service with its own page and controls. For Railway or Cloudflare apps, map `<cloud-id>: <parent-id>` under `cloud.parents` in `config.json`. This can also be changed anytime directly in the UI (right-click a service in the sidebar/list/menu bar, or use **Customize** on its page), saved in `prefs.json`
- `blocksAutoShutdown` *(optional)* — if `true` and the service reports active work, pauses PC idle auto-shutdown

---

## Onboarding Workflow (For AI Agents)

### 1. Inspect the Service First (Read-Only)

Look directly at the service's repository, config, and/or target host before proposing anything:

- **How does it run?** (native daemon / `launchd`, Docker container, Windows app/service, remote web service, etc.)
- **How do you know it's healthy vs degraded?** (HTTP health endpoint, listening port, process name, `launchd` job, Docker healthcheck, file/socket)
- **What interesting live signals exist?** (status JSON fields, queue depth, active sessions, database/storage size, last run/backup time, loaded models, logs, version)
- **Does it have persistent state or secrets?** (SQLite/DB path, uploads, Bitwarden `bws` / Keychain tokens — flag backup & secret handling explicitly)
- **How will it be accessed?** (loopback + `tailscale serve`, Tailscale IP, LAN, or public domain)

### 2. Evaluate & Ask the User

Do not guess what the user wants on the dashboard or silently enable lifecycle controls. Share a brief summary of what you discovered and ask concise, concrete questions tailored to **this specific service**:

1. **Hosting / runtime** *(if the service is being moved or set up fresh)*: confirm target host, runtime (`launchd` vs Docker vs Windows), port, data directory, and exposure (Tailscale-only vs public).
2. **Placement** *(if it's a companion to an existing service, like a sync server or worker)*: ask whether it should sit under that parent service (`parent` / `cloud.parents`) or stand on its own.
3. **Custom details for its Fleet page**: propose 2–4 high-signal details you actually found in the service (and ask if there is anything else they want surfaced — or if they prefer a minimal status-only page).
4. **Controls**: ask whether Fleet should be **monitor-only**, **Start / Stop**, **Restart**, **Wake & Start** (for sleeping hosts), or include any service-specific action (e.g., backup, reload, clear cache).

### 3. Pick the Simplest Tier That Fits

- **Tier 1 — Declarative JSON (preferred whenever possible):**
  Add an entry to `config.json` → `services[]` using built-in probes and drivers:
  - **Probes:** `http` (supports `extract` to pull JSON fields straight into detail rows!), `tcp`, `process`, `launchd`, `docker`, `file` (size & mtime without reading contents).
  - **Controls:** `launchd` or `docker` (with `confirmStop: true` by default and optional `allowRestart` / `wakeOnStart`).
- **Tier 2 — Service Adapter (only when bespoke logic is needed):**
  If the user asked for custom telemetry (e.g., parsing logs, combining multi-endpoint stats, detecting active work) or custom actions, copy [services/ADAPTER_TEMPLATE.mjs](../services/ADAPTER_TEMPLATE.mjs) to `hub/services/adapters/<name>.mjs` and reference `"adapter": "<name>"` in `config.json`.
  - Use [hub/services/adapters/lumex.mjs](../hub/services/adapters/lumex.mjs) as a real-world reference.
  - Return custom detail cards via `sections` using only the 4 safe UI primitives: `status`, `kv`, `time`, and `action`. Give rows an `icon` where one fits.
  - Put the two or three most important signals in `facts`, which sit next to the status at the top of the page, and set `alert` when something is wrong. For something that fills up, like storage, use `usage` instead (`{ label, value, note, pct, tone }`), which shows a bar, as in `hub/cloud/gdrive.mjs`. Don't repeat any of them in `sections`.
  - Set `tag` (`{ label, live? }`, at most 12 characters) only when a running service has a state worth seeing in the sidebar, as in `adapters/local-ai.mjs`.

### 4. Validate Before Going Live

Always run the guardrails before touching a running Hub:

```bash
# Validate a candidate JSON file (or config.json) + run live read-only probes
node scripts/validate-service.mjs --file /path/to/candidate.json --probe
node scripts/validate-service.mjs --probe

# Run the full Hub test suite
node --test tests/fleet.test.mjs
```

If any Swift/macOS code was touched (normally not needed for new services):

```bash
./macos-app/build.sh && macos-app/build/Fleet.app/Contents/MacOS/Fleet --self-test
```

Show the user the validated service summary (and dry-run probe output), and only restart the live Hub (`update-app fleet`) when explicitly asked.

---

## Hard Guardrails (Non-Negotiable)

These are enforced in [hub/services/schema.mjs](../hub/services/schema.mjs) and [scripts/validate-service.mjs](../scripts/validate-service.mjs):

1. **No per-service UI code:** Never add `if (svc.id === ...)` branches to `hub/public/index.html` or `macos-app/`. All custom details flow through `facts`, `usage`, `alert`, `choice` (one setting with two or three options, as in `adapters/lumex.mjs`), and `sections` (`status`, `kv`, `time`, `action`). The one exception is an app's remote panel (see *What Belongs in Fleet*): it lives in its own files, only when the user asks for one.
2. **No arbitrary shell commands:** Config entries cannot contain raw shell strings (`command`, `exec`, `shell`, `startCmd`, `stopCmd`). Controls use whitelisted drivers or reviewed `execFile` calls inside a checked-in adapter.
3. **No npm dependencies:** Adapters and Hub code use Node.js built-ins only.
4. **Network safety:** Local services bind to `127.0.0.1` or the Tailscale IP (never `0.0.0.0` on the LAN). Service `url` fields only allow `http://` and `https://` with no embedded credentials.
5. **Secrets stay out of Fleet:** Never place API keys, passwords, or `BWS_ACCESS_TOKEN` in `config.json`, adapters, or launchd plists. Keep secrets in Bitwarden Secrets Manager (`bws`) / macOS Keychain.
6. **Fault isolation:** Every probe must have a bounded timeout (default `1500 ms`, max `5000 ms`) and fail gracefully so one broken service can never slow down `/api/fleet` or blank `Fleet.app`.
7. **Safe defaults for controls:** Start with monitoring first; destructive actions (`stop`, etc.) require `confirm: true` unless the user explicitly asks otherwise.
