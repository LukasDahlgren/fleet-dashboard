// Which addresses the Hub answers to, and how it starts listening on Tailscale.
import { ownAddresses } from './terminal-live.mjs';

/**
 * Why a request is refused, or null. A website can point its own name at this Hub (DNS rebinding), and the browser
 * then treats Fleet as part of that site. Such a request carries the site's name as Host. No website can have a name
 * without a dot (MagicDNS, like `m1pro`) or choose where a ts.net name leads. The terminal has a stricter check.
 */
export function addressRefusal(req, { hosts = [], own = ownAddresses() } = {}) {
  if (req.headers['tailscale-funnel-request'] !== undefined) return 'Not open to the internet.';
  let host;
  try { host = new URL(`http://${req.headers.host || ''}`).hostname.replace(/^\[|\]$/g, ''); } catch { return 'Wrong address.'; }
  const known = own.includes(host) || hosts.includes(host) || !/[.:]/.test(host) || host.endsWith('.ts.net');
  return known ? null : 'Wrong address.';
}

/**
 * Listens on the Tailscale address, and keeps trying when it isn't there yet: after a restart the Hub is often up
 * before Tailscale. Resolves after the first try. `stop()` ends the retries.
 */
export async function listenOnTailscale({ getIp, listen, retryMs = 10_000, log = console.log }) {
  let timer = null;
  let stopped = false;
  let lastProblem = null;
  const attempt = async () => {
    let problem = 'Tailscale has no address yet.';
    try {
      const ip = await getIp();
      if (stopped) return;
      if (ip) {
        await listen(ip);
        return;
      }
    } catch (err) {
      problem = err.message;
    }
    if (stopped) return;
    if (problem !== lastProblem) log(`[fleet-dashboard] Only on 127.0.0.1 for now, trying again: ${problem}`);
    lastProblem = problem;
    timer = setTimeout(attempt, retryMs);
    timer.unref?.();
  };
  await attempt();
  return { stop() { stopped = true; clearTimeout(timer); } };
}
