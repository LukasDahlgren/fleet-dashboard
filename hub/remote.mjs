// Remote screen links. Fleet only opens them; TailRemote on the machine does the streaming.
import { phoneScreen } from './screen-proxy.mjs';

const RDP_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/i;

/**
 * A machine's `remote` block as { url, appUrl, phoneUrl }: the TailRemote page, a Windows App link when `rdp` is set,
 * the page as shown inside Fleet on a phone when `phone` is set, and `unlock` when Fleet may unlock it.
 * Undefined when it isn't set up. Throws when it is wrong.
 */
export function remoteLinks(machine) {
  const remote = machine?.remote;
  if (!remote) return undefined;
  let url;
  try {
    url = new URL(remote.url);
  } catch {
    throw new Error(`${machine.id}: remote.url must be a web address.`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${machine.id}: remote.url must start with https:// and hold no sign-in.`);
  const phone = phoneScreen(machine);
  const links = { url: url.origin, ...(phone && { phoneUrl: phone.origin }), ...(remote.unlock === true && machine.type === 'remote-win' && { unlock: true }) };
  if (remote.rdp === undefined) return links;
  if (typeof remote.rdp !== 'string' || !RDP_RE.test(remote.rdp)) throw new Error(`${machine.id}: remote.rdp must be a host name, with an optional port.`);
  const [host, port = '3389'] = remote.rdp.split(':');
  // A URL can't have more colons in its host part, so they are escaped.
  return { ...links, appUrl: `rdp://full%20address=s%3A${host}%3A${port}` };
}

/** Machine id -> links. A wrong block is logged and left out, so it can't stop the Hub. */
export function allRemoteLinks(machines) {
  return new Map(machines.flatMap((machine) => {
    try {
      const links = remoteLinks(machine);
      return links ? [[machine.id, links]] : [];
    } catch (err) {
      console.error(`[remote] ${err.message}`);
      return [];
    }
  }));
}
