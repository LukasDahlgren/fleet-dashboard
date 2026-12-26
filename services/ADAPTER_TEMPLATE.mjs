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
            column: 1,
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
      sections: [
        {
          id: 'checks',
          title: 'Checks',
          column: 1,
          rows: [
            { kind: 'status', label: 'Service', ok: healthy, value: healthy ? 'Running' : 'Stopped' },
          ],
        },
        // Add service-specific cards in column 1 or 2 using:
        //   { kind: 'status', label, ok, tone?, value, sub? }
        //   { kind: 'kv', label, value, sub?, tone?, mono? }
        //   { kind: 'time', label, at: '<ISO-8601>', sub? }
        //   { kind: 'action', label, sub?, buttonLabel, action? | url? | copyText?, confirm?, tone? }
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
