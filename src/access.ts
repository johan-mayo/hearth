// Who may reach Hearth, and where it listens: the settings, checked once at start and all together. One function
// reads them, and changes nothing; it gives back what was asked for, or throws and Hearth doesn't start.
//
// The rule throughout is that a setting that is missing, misspelled, empty or of no use where it is stops the
// start, because each of them can be somebody who believes there is a sign-in when there is none. A refusal says
// which setting, and never what it was set to: that can be a person's login, or where a secret is kept.
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";

export interface Listen { host: string; port: number }
/** The entrance that always asks who it is (src/gate.ts). Behind a proxy of your own it is not built yet: see `refuseUnbuilt`. */
export interface Remote {
  mode: "tailscale" | "proxy";
  listen: Listen;
  /** The one outside address, as a browser writes it: "https://box.example.ts.net". */
  origin: string;
  /** In lower case, each of them whole. */
  logins: ReadonlySet<string>;
  /** Only for a proxy. The secret itself is not here to be logged by mistake: there is only a way to ask about one. */
  proxy: { loginHeader: string; isSecret: (sent: string) => boolean } | null;
}
export interface Access {
  /** The entrance with no sign-in. On this computer only, always. */
  local: Listen;
  remote: Remote | null;
}

/** Why Hearth didn't start. The message is all there is to say, and holds no setting's value. */
export class AccessRefused extends Error {}
const refuse = (why: string): never => { throw new AccessRefused(`Hearth didn't start. ${why}`); };

const FOR_SIGN_IN = ["HEARTH_ORIGIN", "HEARTH_ALLOWED_LOGINS", "HEARTH_REMOTE_LISTEN"] as const;
const FOR_PROXY = ["HEARTH_PROXY_SECRET_FILE", "HEARTH_PROXY_LOGIN_HEADER"] as const;
const KNOWN: readonly string[] = ["HEARTH_AUTH", ...FOR_SIGN_IN, ...FOR_PROXY, "HEARTH_ALLOW_NON_LOOPBACK"];
/** Settings of the tests and of the scripts, which have nothing to do with who gets in. */
const ELSEWHERE = /^HEARTH_(TEST_\w+|EXPORT_\w+|REAL_IDS)$/;

type Env = Record<string, string | undefined>;

// ── Addresses ────────────────────────────────────────────────────────────────

/** Who can reach what listens at an address: only this computer, every network it is on, or one of them. Undefined if it is no address; a name is none, since what it stands for can change. */
export function reachOf(address: string): "here" | "everywhere" | "elsewhere" | undefined {
  if (address === "localhost") return "here";
  if (isIPv4(address)) return address.startsWith("127.") ? "here" : address === "0.0.0.0" ? "everywhere" : "elsewhere";
  if (!isIPv6(address) || address.includes("%")) return undefined;
  // One address can be written many ways, and this is the one way a browser writes it.
  const short = new URL(`http://[${address}]`).hostname.slice(1, -1);
  if (short === "::1") return "here";
  if (short === "::" || short === "::ffff:0:0") return "everywhere";
  return short.startsWith("::ffff:") ? undefined : "elsewhere"; // an IPv4 address in disguise: to be written as one
}

const portOf = (text: string): number | undefined => (/^\d{1,5}$/.test(text) && Number(text) <= 65535 ? Number(text) : undefined);

/** "127.0.0.1:4788", or "[::1]:4788". */
function listenOf(text: string): Listen {
  const [, six, four, port] = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(text) ?? [];
  const host = six ?? four;
  if (host === undefined || reachOf(host) === undefined || (six !== undefined && !isIPv6(six)) || !portOf(port!)) return refuse("HEARTH_REMOTE_LISTEN has to be one address and a port, such as 127.0.0.1:4788.");
  return { host, port: portOf(port!)! };
}

/** An address as a browser sends it in Origin, and not this computer's own: that would let a request from elsewhere pass for a local one. */
function originOf(text: string | undefined): string {
  if (text === undefined) return refuse("HEARTH_ORIGIN is missing. It is the address Hearth is opened at, such as https://box.example.ts.net.");
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (!url || url.origin !== text || url.protocol !== "https:") return refuse("HEARTH_ORIGIN has to be https:// and a name, in lower case, with nothing after it, not even a slash.");
  const name = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!isIPv6(name) && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(name)) return refuse("HEARTH_ORIGIN has to be the name of one computer: letters, digits, dots and hyphens.");
  if (name.endsWith(".localhost") || reachOf(name) === "here" || reachOf(name) === "everywhere" || (isIPv6(name) && reachOf(name) === undefined)) return refuse("HEARTH_ORIGIN can't be this computer's own address. It is the one other devices use.");
  return text;
}

// ── Who, and the proxy's secret ──────────────────────────────────────────────

/** One whole login, in lower case: no "*", and no "@example.com" for everyone there. */
export const isLogin = (login: string): boolean => login.length <= 254 && /^[a-z0-9._%+'-]+@[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(login);

function loginsOf(text: string | undefined): Set<string> {
  if (text === undefined) return refuse("HEARTH_ALLOWED_LOGINS is missing. With a sign-in, name at least one login that may come in.");
  const logins = text.split(",").map((login) => login.trim().toLowerCase());
  // Nothing is left empty between two commas, either.
  if (!logins.every(isLogin)) refuse("HEARTH_ALLOWED_LOGINS has to be whole logins with commas between them, such as alex@example.com. It can't have a wildcard, a whole domain or an empty place.");
  return new Set(logins);
}

/** 32 random bytes in hex. */
const SECRET_CHARS = 64, SECRET_MOST = 1024;

/** Reads the secret once and keeps only a way to compare with it. The file is looked at through the same handle it is read by, so it can't be changed for another in between. */
function secretIn(path: string | undefined, user: number | undefined): (sent: string) => boolean {
  if (path === undefined) return refuse("HEARTH_PROXY_SECRET_FILE is missing. It is the path of the file with the secret that the proxy sends.");
  let fd: number;
  // Not to wait for whoever is at the other end, if it is a pipe.
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch { return refuse("HEARTH_PROXY_SECRET_FILE names a file that can't be opened."); }
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) refuse("HEARTH_PROXY_SECRET_FILE has to name a file.");
    if (user !== undefined && file.uid !== user) refuse("The file in HEARTH_PROXY_SECRET_FILE belongs to another user than the one Hearth runs as, who could change it.");
    if ((file.mode & 0o077) !== 0) refuse("The file in HEARTH_PROXY_SECRET_FILE can be read or changed by others. Run chmod 600 on it.");
    const bytes = Buffer.alloc(SECRET_MOST + 1);
    const secret = bytes.toString("latin1", 0, readSync(fd, bytes, 0, bytes.length, 0)).replace(/\r?\n$/, "");
    if (secret.length < SECRET_CHARS || secret.length > SECRET_MOST || !/^[\x21-\x7e]+$/.test(secret)) refuse("The file in HEARTH_PROXY_SECRET_FILE has to hold at least 64 characters on one line, and nothing else. `openssl rand -hex 32` makes one.");
    const digest = (text: string) => createHash("sha256").update(text, "latin1").digest();
    const kept = digest(secret);
    return (sent) => /^[\x21-\x7e]+$/.test(sent) && timingSafeEqual(digest(sent), kept);
  } finally {
    closeSync(fd);
  }
}

/** Headers that say something else, or that Tailscale or a browser sets, and so can't be the one that names a login. */
const NOT_A_LOGIN = /^(host|origin|referer|cookie|authorization|connection|content-.*|accept.*|sec-.*|tailscale-.*|forwarded|via|user-agent|x-real-ip|x-forwarded-(for|host|proto|port|server|prefix|uri|method))$/;
function headerOf(text: string): string {
  const name = text.toLowerCase();
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || NOT_A_LOGIN.test(name)) refuse("HEARTH_PROXY_LOGIN_HEADER has to be the one header the proxy names the login in, such as x-forwarded-email.");
  return name;
}

// ── All of it together ───────────────────────────────────────────────────────

/**
 * The server's own last look, whoever starts it and with whatever: nothing made by hand gets it to listen beyond this
 * computer where nobody is asked who they are, or where Tailscale's word for it could be anybody's.
 */
export function lastLook(access: Access): void {
  refuseUnbuilt(access);
  if (reachOf(access.local.host) !== "here") refuse("It was asked to listen beyond this computer with no sign-in.");
  if (access.remote && reachOf(access.remote.listen.host) !== "here") refuse("It was asked to take Tailscale's word for who somebody is beyond this computer.");
}

/** For an entrance that can't be opened: Hearth has all of those it was asked for, or doesn't start. */
export const cantListen = (settings: string): AccessRefused => new AccessRefused(`Hearth didn't start. Nothing can be opened at ${settings}. Is it running already, or is something else there?`);

/** What the settings ask for. Throws an AccessRefused if they don't all make sense together. `user` is who Hearth runs as. */
export function readAccess(env: Env, user: number | undefined = process.getuid?.()): Access {
  for (const name of Object.keys(env)) {
    if (env[name] === undefined || !/^hearth_/i.test(name) || ELSEWHERE.test(name)) continue;
    if (!KNOWN.includes(name)) refuse(`${/^\w{1,80}$/.test(name) ? name : "A setting that starts with HEARTH_"} is not a setting Hearth knows. Is it misspelled?`);
    if (env[name] === "") refuse(`${name} is set to nothing. Give it a value, or take it out.`);
  }
  const { HEARTH_AUTH: auth = "none" } = env;
  if (auth !== "none" && auth !== "tailscale" && auth !== "proxy") refuse("HEARTH_AUTH has to be none, tailscale or proxy.");
  // Only the exact value counts, and any other is somebody who meant something by it.
  const on = (name: string) => { if (env[name] !== undefined && env[name] !== "1") refuse(`${name} has to be 1, or not there at all.`); return env[name] === "1"; };
  const beyond = on("HEARTH_ALLOW_NON_LOOPBACK");

  const local = { host: env.HOST || "127.0.0.1", port: portOf(env.PORT || "4780") ?? refuse("PORT has to be a number up to 65535.") };
  const reach = reachOf(local.host) ?? refuse("HOST has to be one address, such as 127.0.0.1, and not a name.");
  if (reach === "everywhere") refuse("HOST is every address this computer has. Hearth only ever listens on one that is named.");

  // Nothing can be set that changes this: nobody is asked to sign in there, so nobody else may reach it.
  if (reach !== "here") refuse(auth === "none"
    ? `HOST is an address other devices can reach, and there is no sign-in. Without one, Hearth only listens on this computer (127.0.0.1), and no setting changes that. README.md has more, under "What the server will and will not answer".`
    : "With HEARTH_AUTH, HOST has to stay on this computer: nobody is asked to sign in there. HEARTH_REMOTE_LISTEN is the one that can be elsewhere.");

  if (auth === "none") {
    for (const name of [...FOR_SIGN_IN, ...FOR_PROXY]) if (env[name] !== undefined) refuse(`${name} is for a sign-in, and HEARTH_AUTH doesn't switch one on.`);
    if (beyond) refuse("HEARTH_ALLOW_NON_LOOPBACK is set, and without a sign-in Hearth only listens on this computer. Take it out.");
    return { local, remote: null };
  }

  const listen = listenOf(env.HEARTH_REMOTE_LISTEN ?? "127.0.0.1:4788");
  const from = reachOf(listen.host);
  if (from === "everywhere") refuse("HEARTH_REMOTE_LISTEN is every address this computer has. Name one.");
  // Which port a request comes in by is what decides whether it has to sign in.
  if (listen.port === local.port) refuse("HEARTH_REMOTE_LISTEN has to be on another port than PORT.");
  if (auth === "tailscale") {
    for (const name of FOR_PROXY) if (env[name] !== undefined) refuse(`${name} is only for HEARTH_AUTH=proxy.`);
    // Anybody who can reach the port could name any login: Tailscale's header is only worth something on this computer.
    if (from !== "here" || beyond) refuse("With HEARTH_AUTH=tailscale, Hearth only listens on this computer, and HEARTH_ALLOW_NON_LOOPBACK can't change that.");
  } else if ((from === "here") === beyond) {
    refuse(beyond ? "HEARTH_ALLOW_NON_LOOPBACK is set, and Hearth is only asked to listen on this computer. Take it out." : "HEARTH_REMOTE_LISTEN is an address other devices can reach. That also takes HEARTH_ALLOW_NON_LOOPBACK=1.");
  }
  return {
    local,
    remote: {
      mode: auth as Remote["mode"], listen, origin: originOf(env.HEARTH_ORIGIN), logins: loginsOf(env.HEARTH_ALLOWED_LOGINS),
      proxy: auth === "proxy" ? { loginHeader: headerOf(env.HEARTH_PROXY_LOGIN_HEADER ?? "x-forwarded-email"), isSecret: secretIn(env.HEARTH_PROXY_SECRET_FILE, user) } : null,
    },
  };
}

/** Until Hearth can ask a proxy of your own who it is, setting that up stops the start: never a Hearth that runs without the sign-in it was told to have. */
export function refuseUnbuilt(access: Access): void {
  if (access.remote && access.remote.mode !== "tailscale") refuse("HEARTH_AUTH=proxy isn't available yet in this version. Take it and the settings for it out to use Hearth on this computer.");
}
