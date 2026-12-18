// After start, a check from the outside of what the settings already make sure of: that Hearth's ports don't answer on
// any of this computer's other addresses, such as its home network or tailnet address. Something else (a forward, a
// proxy, a container) could still put them there. It never holds up the start, and it warns rather than stops.
import { readFileSync } from "node:fs";
import { connect, isIPv6 } from "node:net";

/** How long one address may take to answer or refuse. This computer's own addresses answer at once. */
export const ONLY_HERE_MS = 1_000;

/** This computer's own IPv4 addresses, from the kernel's routing table as /proc shows it: each "/32 host LOCAL" one. Loopback left out. */
export function fromFibTrie(text: string): string[] {
  const found = new Set<string>();
  let last: string | undefined;
  for (const line of text.split("\n")) {
    const at = /^\s*\|-- (\d{1,3}(?:\.\d{1,3}){3})$/.exec(line);
    if (at) last = at[1];
    else if (last && /^\s*\/32 host LOCAL$/.test(line) && !last.startsWith("127.")) found.add(last);
  }
  return [...found];
}

/** This computer's global IPv6 addresses, from /proc. Loopback and link-local ones (which need a zone to be tried) are left out. */
export function fromIfInet6(text: string): string[] {
  const found = new Set<string>();
  for (const line of text.split("\n")) {
    const [hex, , , scope] = line.trim().split(/\s+/);
    if (!hex || !/^[0-9a-f]{32}$/i.test(hex) || scope !== "00") continue;
    const address = new URL(`http://[${hex.match(/.{4}/g)!.join(":")}]`).hostname.slice(1, -1);
    if (isIPv6(address) && address !== "::1") found.add(address);
  }
  return [...found];
}

/**
 * This computer's addresses that are not loopback. Read from /proc rather than asked of the kernel over netlink, which
 * the service's sandbox doesn't allow. Throws if the IPv4 ones can't be read; no IPv6 file means no IPv6.
 */
export function otherAddresses(read = (path: string) => readFileSync(path, "utf8")): string[] {
  const four = fromFibTrie(read("/proc/net/fib_trie"));
  let six: string[] = [];
  try {
    six = fromIfInet6(read("/proc/net/if_inet6"));
  } catch {
    // IPv6 is off
  }
  return [...four, ...six];
}

const answers = (address: string, port: number) => new Promise<boolean>((done) => {
  const socket = connect({ host: address, port });
  const end = (yes: boolean) => { socket.destroy(); done(yes); };
  socket.setTimeout(ONLY_HERE_MS, () => end(false));
  socket.once("connect", () => end(true));
  socket.once("error", () => end(false));
});

/** Each port tried at each address, all at once. What it says names the address and port that answered, nothing else. */
export async function checkOnlyHere(ports: number[], given: string[] | (() => string[]) = otherAddresses): Promise<{ warn: boolean; text: string }[]> {
  let addresses: string[];
  try {
    addresses = typeof given === "function" ? given() : given;
  } catch {
    // A sandbox that hides /proc/net. Hearth carries on either way; `ss -ltn` shows the same from outside.
    return [{ warn: true, text: "Couldn't list this computer's other addresses, so couldn't check that Hearth answers on none of them." }];
  }
  const tried = addresses.flatMap((address) => ports.map((port) => ({ address, port })));
  const open = (await Promise.all(tried.map(async (t) => ((await answers(t.address, t.port)) ? t : null)))).filter((t) => t !== null);
  if (!open.length) return [{ warn: false, text: `Not answering on this computer's other addresses (${addresses.length} tried).` }];
  return open.map(({ address, port }) => ({ warn: true, text: `WARNING: port ${port} answers on ${address.includes(":") ? `[${address}]` : address}, another of this computer's addresses. Hearth only listens on this computer, so something else is passing it on. Stop Hearth and find out what.` }));
}
