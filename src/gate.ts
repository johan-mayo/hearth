// The one gate every request passes, before anything is routed or read (`admit`). Hearth has two entrances, each a
// port of its own: the local one, where nobody is asked who they are because only this computer can reach it, and the
// remote one, there only if a sign-in is set up, where everybody is. Which of the two a request came in by is the port
// it arrived at and never something it says: a proxy passes on the Host it was sent, whatever that is.
//
// Whose view is asked for (`owner`, `who`) has no part in it: it says what to show, not who is asking.
import type { IncomingMessage } from "node:http";
import { isLogin, type Remote } from "./access.ts";
import { RequestError } from "./setup.ts";

/** All that anybody refused at the remote entrance is told, whatever the reason. The log has the reason. */
export const NOT_LET_IN = "Hearth didn't let this in. The log on the computer it runs on says why.";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** What a proxy adds. Nothing on this computer sends it by itself. */
const FROM_A_PROXY = /^(tailscale[-_].*|forwarded|via|x[-_]real[-_]ip|x[-_]forwarded[-_].*)$/;
const reads = (req: IncomingMessage) => req.method === "GET" || req.method === "HEAD";

/** Lets a request through, or throws the 403 it gets. `remote` is the entrance it came in by, null for the local one; `pathname` is the one it is routed by, undefined if it has none that can be read. */
export function admit(req: IncomingMessage, pathname: string | undefined, remote: Remote | null, note: Note): void {
  if (remote === null) return admitLocal(req);
  const why = whyNot(req, pathname, remote);
  if (why === null) return;
  note(why);
  throw new RequestError(403, NOT_LET_IN);
}

/**
 * The entrance with no sign-in. A page on some other site can make your browser send requests here, so:
 *
 *   - The address asked for must be this machine's own. A look-alike domain pointed at
 *     127.0.0.1 (DNS rebinding) arrives with its own name in Host, and is refused for reads as
 *     well as writes: otherwise that site's script could read everything this server shows.
 *   - A request that changes something, if it comes from a browser, must come from the UI this
 *     server served: by its Origin, and by what the browser itself reports in Sec-Fetch-Site.
 *   - It can't have come through a proxy. One that was pointed at this port by mistake would
 *     otherwise bring in anybody it lets in, with nobody asking who they are.
 */
function admitLocal(req: IncomingMessage): void {
  const host = (req.headers.host ?? "").toLowerCase();
  if (!LOOPBACK.has(host.replace(/:\d+$/, ""))) throw new RequestError(403, "This app only answers at this machine's own address.");
  if (Object.keys(req.headers).some((name) => FROM_A_PROXY.test(name))) throw new RequestError(403, "This address is only for this machine, and this came through a proxy.");
  if (reads(req)) return;
  const refuse = () => { throw new RequestError(403, "Changes are only accepted from the app running on this machine."); };
  const origin = req.headers.origin;
  if (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== host)) refuse();
  // A browser also says where a request was made from, and a page cannot forge it. It covers a
  // write that arrives with no Origin. Only this app's own pages ("same-origin") and requests no
  // page made ("none") may change anything: another site is out, and so is another program's
  // page on a different port of this machine ("same-site"). Tools that are not browsers send
  // nothing here, and are held to the checks above.
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") refuse();
}

/** Every value a header was sent with. Node joins some that are repeated and drops others, and here either is a no. */
function sent(req: IncomingMessage, name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]!.toLowerCase() === name) values.push(req.rawHeaders[i + 1]!);
  return values;
}
const only = (values: string[], value: string) => values.length === 1 && values[0] === value;

/**
 * The entrance that always asks who it is, behind Tailscale Serve: the reason a request isn't let in, or null if it is.
 * Serve takes out whatever login the other end claimed and puts in the one its device belongs to, which is worth
 * something only because nothing but this computer can reach the port (src/access.ts sees to that).
 *
 * The login comes from the device, so every site open on it can send requests that carry one, as with a cookie. That is
 * what the last part is for, and it is stricter than at the local entrance: a change has to say it comes from Hearth's
 * own page, and reading the data is for that page as well.
 */
function whyNot(req: IncomingMessage, pathname: string | undefined, remote: Remote): Refusal | null {
  if (remote.mode !== "tailscale") return { why: "there is no way yet to ask who it is" };
  if (!only(sent(req, "host"), new URL(remote.origin).host)) return { why: "it asked for another address than the one in HEARTH_ORIGIN" };
  if (sent(req, "tailscale-funnel-request").length > 0) return { why: "it came through Tailscale Funnel, from the open internet" };
  if (!only(sent(req, "x-forwarded-proto"), "https")) return { why: "it didn't come over https through Tailscale Serve" };

  // This header alone says who it is. The name and the picture that come with it can be anything their owner likes.
  const logins = sent(req, "tailscale-user-login");
  if (logins.length === 0) return { why: "it had no login, as from a tagged device" };
  if (logins.length > 1) return { why: "it had more than one login" };
  const login = logins[0]!.toLowerCase();
  if (!isLogin(login)) return { why: "what it had for a login can't be one" };
  if (!remote.logins.has(login)) return { why: "isn't in HEARTH_ALLOWED_LOGINS", login };

  // Answering that one would be asking for the body.
  if (req.headers.expect !== undefined) return { why: "it asked whether to go on before sending the rest (Expect)" };
  if (!reads(req) && !only(sent(req, "origin"), remote.origin)) return { why: "it was a change, and didn't say it came from Hearth's own page (Origin)" };
  const site = sent(req, "sec-fetch-site");
  if ((!reads(req) || pathname === undefined || pathname.startsWith("/api/")) && site.length > 0 && !only(site, "same-origin")) return { why: "it didn't come from Hearth's own page (Sec-Fetch-Site)" };
  return null;
}

// ── The log ──────────────────────────────────────────────────────────────────

/** `why` is one of the sentences above. `login` is there only for one that isn't on the list, so that its owner can be told from a stranger. */
interface Refusal { why: string; login?: string }
export type Note = (refusal: Refusal) => void;

const HOUR_MS = 60 * 60 * 1000;
/** How many logins are named in an hour. Through Tailscale there are only as many as have a device there; more are made up. */
const NAMED = 20;

/** Says in the log why requests were refused: each reason, and each login, once an hour at most. Nothing else about a request is in it: no path, no query, no address. */
export function refusalLog(): Note {
  const said = new Map<string, number>();
  return ({ why, login }) => {
    const now = Date.now();
    for (const [what, at] of said) if (Math.abs(now - at) >= HOUR_MS) said.delete(what);
    const named = [...said.keys()].filter((what) => what.includes("@")).length;
    let what = login === undefined ? why : `${login} ${why}`;
    if (!said.has(what) && login !== undefined && named >= NAMED) what = "more logins than can be named here aren't in HEARTH_ALLOWED_LOGINS";
    if (said.has(what)) return;
    said.set(what, now);
    console.warn(`Not let in at the remote entrance: ${what}.`);
  };
}
