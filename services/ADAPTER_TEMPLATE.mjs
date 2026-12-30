/**
 * Tier 2 Service Adapter Template
 *
 * Copy to `hub/services/adapters/<adapter-name>.mjs` ONLY when a service needs
 * custom telemetry, derived detail cards (`sections`), or custom actions that
 * declarative probes/controls cannot express.
 *
 * Guardrails:
 *  - Zero npm dependencies (Node built-ins only).
 *  - Every network/file/process probe must be timeout-bounded and never throw
 *    unhandled rejections that stall `/api/fleet`.
 *  - Never embed secrets or execute arbitrary shell strings (`execFile` only).
 *  - Return `sections` built exclusively from the 4 safe UI primitives:
 *      status | kv | time | action
 *    Fleet renders the web UI and `Fleet.app` automatically — no UI edits needed.
 */

export default {
  id: 'example-adapter',

  /**
   * @param {object} spec - Validated service config entry from config.json
   * @param {object} ctx  - { machine, machineCfg, transition, wakePhase, busy, fetchJson, run, isTcpPortOpen }
   */
  async probe(spec, ctx) {
    const { machine, transition, busy } = ctx;

    if (!machine?.online) {
      return {
        id: spec.id,
        name: spec.name,
        icon: spec.icon,
        machineId: spec.machineId,
        machineName: machine?.name || spec.machineId,
        description: spec.description,
        running: false,
        degraded: false,
        available: false,
        statusText: 'Offline',
        transition,
        url: spec.url,
        busy: Boolean(busy || transition),
        startAction: null,
        stopAction: null,
        actions: [],
        sections: [
          {
            id: 'status',
            title: 'Status',
            rows: [],
            emptyNote: `${machine?.name || spec.machineId} is offline.`,
          },
        ],
      };
    }

    // Replace with service-specific checks (fast, bounded timeouts).
    const healthy = false;

    return {
      id: spec.id,
      name: spec.name,
      icon: spec.icon,
      machineId: spec.machineId,
      machineName: machine.name,
      description: spec.description,
      running: healthy,
      degraded: false,
      active: false,
      activeReason: null,
      blocksAutoShutdown: spec.blocksAutoShutdown,
      available: true,
      statusText: transition === 'starting' ? 'Starting…' : transition === 'closing' ? 'Stopping…' : healthy ? 'Running' : 'Stopped',
      transition,
      url: spec.url,
      busy: Boolean(busy || transition),
      // Namespaced action strings (`service:<id>:<op>`) work in both the PWA and Fleet.app.
      startAction: !healthy && !transition
        ? { action: `service:${spec.id}:start`, label: 'Start', confirm: false }
        : null,
      stopAction: healthy && !transition
        ? { action: `service:${spec.id}:stop`, label: 'Stop', confirm: true }
        : null,
      actions: [],
      // The most important things at a glance, at most three. Fleet adds the status itself.
      //   { label, value, tone? } or { label, at: '<ISO-8601>' }
      facts: [],
      // A word in the sidebar for a state worth seeing at a glance: { label, live? }
      tag: null,
      // Only when the user asks for an app's own remote panel: { id, label } shows a button that opens
      // hub/public/<id>-panel.js, which talks to this adapter's panel(spec, action, ctx). See adapters/lumex.mjs.
      panel: null,
      // Set when something is wrong: { title, text?, tone?: 'warn', status?, link?: { label, url } }
      alert: null,
      sections: [
        {
          id: 'checks',
          title: 'Checks',
          rows: [
            { kind: 'status', label: 'Service', ok: healthy, value: healthy ? 'Running' : 'Stopped' },
          ],
        },
        // A section with `collapsed: true` starts closed, with `summary` (like '1 of 3 online') next to its title.
        // Add service-specific cards, shown below each other, using:
        //   { kind: 'status', label, ok, tone?, value, sub?, dotOnly? }  (dotOnly shows just the colored dot, with value as its tooltip)
        //   { kind: 'kv', label, value, sub?, tone?, mono? }
        //   { kind: 'time', label, at: '<ISO-8601>', sub? }
        //   { kind: 'action', label, sub?, buttonLabel, action? | url? | copyText?, confirm?, tone? }
        // Rows except actions also take up to three entries for a three-dot menu in `actions`, for harmless things (there is no confirm step):
        //   { icon: 'send' | 'copy' | 'pulse', label, action? | copyText? | dropTo?: '<Drop device id>' }
        // Rows also take `icon` (ROW_ICONS in hub/services/schema.mjs) and, except actions, `url` to make the row a link.
      ],
    };
  },

  /**
   * Optional control handler for `start`, `stop`, `restart`, or custom operations.
   * Omit this method if the service is monitoring-only.
   */
  async action(spec, op, ctx) {
    void spec;
    void ctx;
    return { status: 400, data: { error: `Unsupported action: ${op}` } };
  },
};
