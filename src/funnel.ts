// What Tailscale Serve does with this computer, checked once at start in `tailscale` mode: Funnel must be off, and
// Serve should pass requests on to Hearth's remote entrance and nothing else. Hearth refuses a Funnel visitor anyway
// (src/gate.ts), so this is a warning to the owner, not a lock. It never holds up the start, and when it can't tell, it
// says so: it never says "off" without having seen it.
//
// What it prints names ports and kinds of thing only, never a machine name, a tailnet name or a folder, which can hold
// a person's name.
import { execFile } from "node:child_process";
import { isIP } from "node:net";

/** Called by its full path, so nothing on the PATH can stand in for it. */
export const TAILSCALE = "/usr/bin/tailscale";
/** How long `tailscale serve status` may take. Hearth is already answering by then. */
export const SERVE_CHECK_MS = 2_000;
const SERVE_STATUS_BYTES = 1024 * 1024;

/** Ports, as Hearth is listening on them. */
export interface Entrances { local: number; remote: number }
export interface Said { warn: boolean; text: string }

export const SERVE_OK = "Tailscale Serve passes requests on to Hearth's remote entrance only, and Funnel is off.";
export const SERVE_NOTHING = "Tailscale Serve isn't passing anything to Hearth's remote entrance yet, so other devices can't reach Hearth. Funnel is off.";
const CHECK_YOURSELF = "Check with `tailscale serve status`: Funnel must be off.";

/**
 * Asks Tailscale, with no shell, and says what it found. Never fails: what it couldn't find out is said too. Hearth's
 * user is never made Tailscale's operator for this: if Tailscale won't say without that, the check says it couldn't.
 */
export function checkServe(at: Entrances, command = TAILSCALE): Promise<Said[]> {
  return new Promise((done) => {
    execFile(command, ["serve", "status", "--json"], { encoding: "utf8", timeout: SERVE_CHECK_MS, killSignal: "SIGKILL", maxBuffer: SERVE_STATUS_BYTES, windowsHide: true }, (err, stdout) => {
      if (!err) return done(judgeServe(stdout, at));
      const why = (err as NodeJS.ErrnoException).code === "ENOENT" ? `${command} isn't there`
        : (err as { killed?: boolean }).killed ? `it didn't answer within ${SERVE_CHECK_MS / 1000} seconds`
        : "it ended with an error (is tailscaled running, and may this user ask it?)";
      done([couldnt(why)]);
    });
  });
}

const couldnt = (why: string): Said => ({ warn: true, text: `Couldn't check Tailscale Serve and Funnel: ${why}. ${CHECK_YOURSELF}` });

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** What `tailscale serve status --json` says, judged. Anything it doesn't recognise is said to be unreadable rather than guessed at. */
export function judgeServe(stdout: string, at: Entrances): Said[] {
  let config: unknown;
  try {
    config = JSON.parse(stdout);
  } catch {
    return [couldnt("its answer couldn't be read")];
  }
  if (config === null) config = {}; // nothing set up at all
  if (!isObject(config)) return [couldnt("its answer couldn't be read")];

  const funnel = new Set<string>(), local = new Set<string>(), other = new Set<string>();
  let remote = false, services = false;
  const portOf = (hostPort: string) => /:(\d{1,5})$/.exec(hostPort)?.[1] ?? "?";

  const look = (c: Json, canFunnel: boolean, nested: boolean): boolean => {
    for (const key of ["TCP", "Web", "AllowFunnel", "Services", "Foreground"]) if (c[key] !== undefined && c[key] !== null && !isObject(c[key])) return false;
    if (canFunnel) {
      for (const [hostPort, on] of Object.entries((c.AllowFunnel ?? {}) as Json)) {
        if (typeof on !== "boolean") return false;
        if (on) funnel.add(portOf(hostPort));
      }
    } else if (c.AllowFunnel !== undefined) return false;
    for (const [port, handler] of Object.entries((c.TCP ?? {}) as Json)) {
      if (!isObject(handler)) return false;
      if (handler.TCPForward === undefined || handler.TCPForward === "") continue; // HTTP or HTTPS, answered by Web below
      if (typeof handler.TCPForward !== "string") return false;
      const to = target(`tcp://${handler.TCPForward}`, at);
      (to === "local" ? local : other).add(port); // a raw TCP forward even to the remote entrance carries no login
    }
    for (const [hostPort, web] of Object.entries((c.Web ?? {}) as Json)) {
      if (!isObject(web) || (web.Handlers !== undefined && !isObject(web.Handlers))) return false;
      for (const handler of Object.values((web.Handlers ?? {}) as Json)) {
        if (!isObject(handler)) return false;
        const to = typeof handler.Proxy === "string" && handler.Proxy !== "" ? target(handler.Proxy, at) : "other"; // a folder, a text or a redirect
        if (to === "remote") remote = true;
        else (to === "local" ? local : other).add(portOf(hostPort));
      }
    }
    // A Serve service may be reached through Funnel by settings this answer doesn't carry, so with one, "off" can't be said.
    for (const service of Object.values((c.Services ?? {}) as Json)) {
      if (!isObject(service)) return false;
      services = true;
      if (!look({ ...service, AllowFunnel: undefined }, false, true)) return false;
    }
    if (nested) return c.Foreground === undefined; // a session's own config holds no sessions
    for (const session of Object.values((c.Foreground ?? {}) as Json)) {
      if (!isObject(session) || !look(session, true, true)) return false;
    }
    return true;
  };
  if (!look(config, true, false)) return [couldnt("its answer couldn't be read")];

  const ports = (set: Set<string>) => [...set].sort((a, b) => Number(a) - Number(b)).join(", ");
  const said: Said[] = [];
  if (funnel.size) said.push({ warn: true, text: `WARNING: Tailscale Funnel is on (port ${ports(funnel)}). Anyone on the internet can reach what Serve passes on there. Hearth refuses every Funnel visitor, but turn Funnel off. ${CHECK_YOURSELF}` });
  if (local.size) said.push({ warn: true, text: `WARNING: Tailscale Serve passes requests on to Hearth's local entrance (port ${at.local}), which has no sign-in. That is from port ${ports(local)}. Point Serve at the remote entrance (port ${at.remote}) only.` });
  if (other.size) said.push({ warn: true, text: `Tailscale Serve also passes requests on to something other than Hearth's remote entrance (port ${at.remote}), from port ${ports(other)}. Check that is meant.` });
  if (services) said.push(couldnt("Serve has services of its own, and whether Funnel reaches them can't be seen in its answer"));
  else if (!said.length) said.push({ warn: false, text: remote ? SERVE_OK : SERVE_NOTHING });
  else if (!funnel.size) said.push({ warn: false, text: "Funnel is off." });
  return said;
}

/** Where a Serve proxy or forward goes, as far as Hearth is concerned. */
function target(text: string, at: Entrances): "remote" | "local" | "other" {
  const url = URL.canParse(text) ? new URL(text) : URL.canParse(`http://${text}`) ? new URL(`http://${text}`) : undefined;
  if (!url) return "other";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const here = host === "localhost" || (isIP(host) === 4 && host.startsWith("127.")) || host === "::1";
  if (!here) return "other";
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (port === at.local) return "local";
  return port === at.remote && url.protocol === "http:" && (url.pathname === "/" || url.pathname === "") ? "remote" : "other";
}
