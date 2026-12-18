// Who may reach Hearth and where it listens (src/access.ts): what the settings can ask for, everything that stops the
// start instead. Made-up logins and addresses only; nothing here listens anywhere but on this computer.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { inspect } from "node:util";
import { type Access, AccessRefused, reachOf, readAccess, refuseUnbuilt } from "../src/access.ts";
import { checkOnlyHere, fromFibTrie, fromIfInet6, otherAddresses } from "../src/only-here.ts";
import { serve, startServer } from "../src/server.ts";

const dir = mkdtempSync(join(tmpdir(), "hearth-access-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const SECRET = "c0ffee".repeat(11); // 66 characters, and nobody's
const secretFile = (name: string, text: string, mode = 0o600) => { const path = join(dir, name); writeFileSync(path, text); chmodSync(path, mode); return path; };
const GOOD = secretFile("secret", `${SECRET}\n`);
const ORIGIN = "https://den.example.ts.net";

const TAILSCALE = { HEARTH_AUTH: "tailscale", HEARTH_ORIGIN: ORIGIN, HEARTH_ALLOWED_LOGINS: "robin@example.org" };
const PROXY = { HEARTH_AUTH: "proxy", HEARTH_ORIGIN: ORIGIN, HEARTH_ALLOWED_LOGINS: "robin@example.org", HEARTH_PROXY_SECRET_FILE: GOOD };
type Env = Record<string, string | undefined>;

/** What a message may say whatever was set: the examples in it, and the values there are to choose from. */
const EXAMPLES = "127.0.0.1:4788 none, tailscale or proxy x-forwarded-email";
/** It stops the start, names `setting`, and repeats nothing that was set. */
function refused(env: Env, setting: string): void {
  let said = "";
  assert.throws(() => readAccess(env), (err: unknown) => { assert.ok(err instanceof AccessRefused, String(err)); said = err.message; return true; }, `${setting}: ${JSON.stringify(env)}`);
  assert.match(said, new RegExp(`\\b${setting}\\b`), JSON.stringify(env));
  for (const value of Object.values(env)) if (value && value.length > 5 && !EXAMPLES.includes(value.trim())) assert.ok(!said.includes(value), said);
}

// ── What can be asked for ────────────────────────────────────────────────────

test("with no settings it listens on this computer at the usual port, and other programs' settings are none of its business", () => {
  const usual: Access = { local: { host: "127.0.0.1", port: 4780 }, remote: null };
  for (const env of [{}, { HOST: "", PORT: "" }, { HEARTH_AUTH: "none" }, { HEARTH_TEST_CHROMIUM: "/usr/bin/x", HEARTH_EXPORT_AUTHOR_NAME: "A", HEARTH_REAL_IDS: "/x", PATH: "/bin", AUTH: "x" }, { HEARTH_AUTH: undefined }]) assert.deepEqual(readAccess(env), usual);
  for (const HOST of ["localhost", "127.0.0.1", "127.8.9.10", "::1"]) assert.deepEqual(readAccess({ HOST, PORT: "4781" }), { ...usual, local: { host: HOST, port: 4781 } });
  for (const PORT of ["x", "-1", "65536", "4780 ", "0x10", "1e3"]) refused({ PORT }, "PORT");
  for (const env of [{}, TAILSCALE]) assert.doesNotThrow(() => refuseUnbuilt(readAccess(env)));
});

test("a sign-in is checked whole, and gives back where, what address and who", () => {
  const { local, remote } = readAccess({ ...TAILSCALE, HEARTH_ALLOWED_LOGINS: "Robin@Example.org, sam@github,robin@example.org" });
  assert.deepEqual(local, { host: "127.0.0.1", port: 4780 });
  assert.deepEqual(remote, { mode: "tailscale", listen: { host: "127.0.0.1", port: 4788 }, origin: ORIGIN, logins: new Set(["robin@example.org", "sam@github"]), proxy: null });
  assert.deepEqual(readAccess({ ...TAILSCALE, HEARTH_REMOTE_LISTEN: "[::1]:5000" }).remote!.listen, { host: "::1", port: 5000 });

  const proxy = readAccess(PROXY).remote!;
  assert.deepEqual([proxy.mode, proxy.listen, proxy.proxy!.loginHeader], ["proxy", { host: "127.0.0.1", port: 4788 }, "x-forwarded-email"]);
  assert.equal(readAccess({ ...PROXY, HEARTH_PROXY_LOGIN_HEADER: "Remote-Email" }).remote!.proxy!.loginHeader, "remote-email");
});

test("a proxy of your own stops the start until Hearth can ask it who it is, however well it is set up", () => {
  const saved = { ...process.env };
  const at = join(dir, "unbuilt.db");
  try {
    for (const env of [PROXY, { ...PROXY, HEARTH_REMOTE_LISTEN: "192.168.7.7:4788", HEARTH_ALLOW_NON_LOOPBACK: "1" }]) {
      assert.throws(() => refuseUnbuilt(readAccess(env)), { name: "Error", message: /HEARTH_AUTH=proxy isn't available yet/ });
      Object.assign(process.env, env);
      assert.throws(() => startServer({ port: 0, dbPath: at }), /isn't available yet/);
      for (const name of Object.keys(env)) delete process.env[name];
    }
    assert.ok(!existsSync(at));
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

// ── Where it listens ─────────────────────────────────────────────────────────

const EVERYWHERE = ["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", "0000::", "0::0", "::0.0.0.0", "::ffff:0.0.0.0", "::ffff:0:0", "0:0:0:0:0:ffff:0:0"];
/** More ways of writing it that some programs take, and things that are no one address. */
const NO_ADDRESS = ["0", "0.0", "0x0", "00.0.0.0", "000.000.000.000", "*", "[::]", "::%lo", "0.0.0.0 ", "0.0.0.0:80", "example.com", "box", "localhost.", "::ffff:192.168.7.7", "fe80::1%eth0", "192.168.1", "192.168.1.0/24"];

test("every address at once is refused, with a sign-in or without, in each way of writing it", () => {
  for (const address of EVERYWHERE) assert.equal(reachOf(address), "everywhere", address);
  for (const address of NO_ADDRESS) assert.equal(reachOf(address), undefined, address);
  for (const address of ["192.168.7.7", "100.101.102.103", "8.8.8.8", "fd7a:115c::1", "fe80::1"]) assert.equal(reachOf(address), "elsewhere", address);
  for (const address of ["localhost", "127.0.0.1", "127.255.0.1", "::1", "0:0:0:0:0:0:0:1"]) assert.equal(reachOf(address), "here", address);

  for (const HOST of [...EVERYWHERE, ...NO_ADDRESS]) for (const env of [{}, { HEARTH_ALLOW_NON_LOOPBACK: "1" }, TAILSCALE, PROXY, { ...PROXY, HEARTH_ALLOW_NON_LOOPBACK: "1" }]) refused({ ...env, HOST }, "HOST");
  for (const address of [...EVERYWHERE, ...NO_ADDRESS]) for (const env of [TAILSCALE, PROXY, { ...PROXY, HEARTH_ALLOW_NON_LOOPBACK: "1" }]) {
    refused({ ...env, HEARTH_REMOTE_LISTEN: `${address}:4788` }, "HEARTH_REMOTE_LISTEN");
    refused({ ...env, HEARTH_REMOTE_LISTEN: `[${address}]:4788` }, "HEARTH_REMOTE_LISTEN");
  }
});

test("without a sign-in it listens on this computer, full stop: any other address refuses to start, whatever else is set", () => {
  const extras: Env[] = [
    {}, { HEARTH_ALLOW_NON_LOOPBACK: "1" }, { HEARTH_ORIGIN: "http://192.168.7.7:4780" }, { HEARTH_ALLOW_NON_LOOPBACK: "1", HEARTH_ORIGIN: ORIGIN },
    { HEARTH_ALLOW_NON_LOOPBACK: "1", HEARTH_ORIGIN: ORIGIN, HEARTH_ALLOWED_LOGINS: "robin@example.org" }, { HEARTH_ALLOW_NON_LOOPBACK: "1", HEARTH_REMOTE_LISTEN: "127.0.0.1:4788" },
    { HEARTH_ALLOW_NON_LOOPBACK: "1", HEARTH_ORIGIN: ORIGIN, HEARTH_PROXY_SECRET_FILE: GOOD },
  ];
  for (const HEARTH_AUTH of [undefined, "none"]) for (const HOST of ["192.168.7.7", "10.0.0.5", "172.16.4.4", "100.101.102.103", "169.254.1.1", "8.8.8.8", "fd7a:115c::1", "fe80::1", "2001:db8::1", ...EVERYWHERE, ...NO_ADDRESS]) for (const extra of extras) refused({ ...extra, HEARTH_AUTH, HOST }, "HOST");
  // There used to be one that did. It is now like any other name nobody knows, with the address or without.
  const gone = "HEARTH_NO_AUTH_ANYONE_CAN_READ_AND_CHANGE_EVERYTHING";
  for (const extra of extras) for (const HOST of ["192.168.7.7", undefined]) refused({ ...extra, HOST, [gone]: "1" }, gone);
});

test("this computer's own address written as an IPv4 one inside an IPv6 one is refused, wherever an address is judged", async () => {
  for (const address of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:127.0.0.1", "::ffff:7F00:0001", "0:0:0:0:0:ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "0000:0000:0000:0000:0000:ffff:7f00:0001", "::ffff:127.9.9.9"]) {
    assert.equal(reachOf(address), undefined, address);
    for (const HEARTH_AUTH of [undefined, "none"]) for (const extra of [{}, { HEARTH_ALLOW_NON_LOOPBACK: "1" }]) refused({ ...extra, HEARTH_AUTH, HOST: address }, "HOST");
    for (const env of [TAILSCALE, PROXY, { ...PROXY, HEARTH_ALLOW_NON_LOOPBACK: "1" }]) {
      refused({ ...env, HOST: address }, "HOST");
      refused({ ...env, HEARTH_REMOTE_LISTEN: `[${address}]:4788` }, "HEARTH_REMOTE_LISTEN");
    }
    for (const env of [TAILSCALE, PROXY]) refused({ ...env, HEARTH_ORIGIN: `https://[${address}]` }, "HEARTH_ORIGIN");
    // As a browser writes it, so that it isn't only the spelling that was refused.
    refused({ ...TAILSCALE, HEARTH_ORIGIN: new URL(`https://[${address}]`).origin }, "HEARTH_ORIGIN");
    // And by the server itself, for settings that came from somewhere else.
    const never = join(dir, "mapped.db");
    assert.throws(() => startServer({ port: 0, host: address, dbPath: never }), AccessRefused, address);
    assert.throws(() => serve({ local: { host: address, port: 0 }, remote: null }, { dbPath: never }), AccessRefused, address);
    assert.ok(!existsSync(never));
  }
  // Nor is it one of this computer's names in a request.
  const site = await startServer({ port: 0, dbPath: join(dir, "named.db") });
  try {
    const { port } = new URL(site.url);
    for (const host of ["[::ffff:127.0.0.1]", "[::ffff:7f00:1]", `[::ffff:127.0.0.1]:${port}`, `[::ffff:7f00:1]:${port}`]) {
      const status = await new Promise((done, fail) => { request({ host: "127.0.0.1", port, path: "/api/month", headers: { host } }, (res) => { res.resume(); done(res.statusCode); }).on("error", fail).end(); });
      assert.equal(status, 403, host);
    }
  } finally {
    site.close();
  }
});

test("a sign-in never moves the entrance that has none, and only a proxy with its secret is asked from another address", () => {
  for (const HOST of ["192.168.7.7", "fd7a:115c::1"]) {
    for (const env of [TAILSCALE, PROXY, { ...PROXY, HEARTH_ALLOW_NON_LOOPBACK: "1" }]) refused({ ...env, HOST }, "HOST");
    // Tailscale's header is worth nothing at an address others can reach.
    const HEARTH_REMOTE_LISTEN = `${HOST.includes(":") ? `[${HOST}]` : HOST}:4788`;
    for (const extra of [{}, { HEARTH_ALLOW_NON_LOOPBACK: "1" }]) refused({ ...TAILSCALE, HEARTH_REMOTE_LISTEN, ...extra }, "HEARTH_AUTH");
    // A proxy's secret is, if it was also said that it may be elsewhere.
    refused({ ...PROXY, HEARTH_REMOTE_LISTEN }, "HEARTH_ALLOW_NON_LOOPBACK");
    refused({ ...PROXY, HEARTH_REMOTE_LISTEN, HEARTH_ALLOW_NON_LOOPBACK: "1", HEARTH_PROXY_SECRET_FILE: undefined }, "HEARTH_PROXY_SECRET_FILE");
    assert.deepEqual(readAccess({ ...PROXY, HEARTH_REMOTE_LISTEN, HEARTH_ALLOW_NON_LOOPBACK: "1" }).remote!.listen, { host: HOST, port: 4788 });
  }
  // It does nothing on this computer, so somebody who set one is expecting something else.
  for (const env of [{}, { HOST: "127.0.0.1" }, TAILSCALE, PROXY]) refused({ ...env, HEARTH_ALLOW_NON_LOOPBACK: "1" }, "HEARTH_ALLOW_NON_LOOPBACK");
});

test("the remote entrance is an address and a port of its own", () => {
  for (const HEARTH_REMOTE_LISTEN of ["127.0.0.1", ":4788", "4788", "127.0.0.1:", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:x", "::1:4788", "http://127.0.0.1:4788", "127.0.0.1:4788/", " 127.0.0.1:4788", "[127.0.0.1]:4788"]) refused({ ...TAILSCALE, HEARTH_REMOTE_LISTEN }, "HEARTH_REMOTE_LISTEN");
  refused({ ...TAILSCALE, HEARTH_REMOTE_LISTEN: "127.0.0.1:4780" }, "HEARTH_REMOTE_LISTEN");
  refused({ ...TAILSCALE, PORT: "4788" }, "HEARTH_REMOTE_LISTEN");
});

// ── Each setting ─────────────────────────────────────────────────────────────

test("a setting that is missing, misspelled, empty or of no use stops the start, and never falls back to no sign-in", () => {
  for (const HEARTH_AUTH of ["Tailscale", "tailscale ", "true", "1", "on", "off", "google"]) refused({ ...TAILSCALE, HEARTH_AUTH }, "HEARTH_AUTH");
  for (const name of ["HEARTH_AUHT", "HEARTH_ALLOWED_LOGIN", "HEARTH_", "hearth_auth", "Hearth_Origin", "HEARTH_NO_AUTH", "HEARTH_TEST"]) for (const env of [{}, TAILSCALE]) refused({ ...env, [name]: "tailscale" }, name);
  refused({ "HEARTH_\nodd": "x" }, "HEARTH_");
  for (const env of [TAILSCALE, { ...PROXY, HEARTH_ALLOW_NON_LOOPBACK: "1" }] as Env[]) for (const name of Object.keys(env).filter((n) => n.startsWith("HEARTH_"))) refused({ ...env, [name]: "" }, name);
  for (const [env, names] of [[TAILSCALE, ["HEARTH_ORIGIN", "HEARTH_ALLOWED_LOGINS"]], [PROXY, ["HEARTH_ORIGIN", "HEARTH_ALLOWED_LOGINS", "HEARTH_PROXY_SECRET_FILE"]]] as const) for (const name of names) refused({ ...env, [name]: undefined }, name);
  // Set up for a sign-in that was never switched on.
  for (const env of [TAILSCALE, PROXY] as Env[]) for (const HEARTH_AUTH of [undefined, "none"]) refused({ ...env, HEARTH_AUTH }, "HEARTH_AUTH");
  refused({ ...TAILSCALE, HEARTH_PROXY_SECRET_FILE: GOOD }, "HEARTH_PROXY_SECRET_FILE");
  refused({ ...TAILSCALE, HEARTH_PROXY_LOGIN_HEADER: "x-forwarded-email" }, "HEARTH_PROXY_LOGIN_HEADER");
  refused({ HEARTH_ALLOWED_LOGINS: "robin@example.org" }, "HEARTH_ALLOWED_LOGINS");
});

test("only the exact value 1 counts", () => {
  for (const value of ["true", "yes", "0", "01", " 1", "1 ", "on"]) for (const env of [{}, { ...PROXY, HEARTH_REMOTE_LISTEN: "192.168.7.7:4788" }]) refused({ ...env, HEARTH_ALLOW_NON_LOOPBACK: value }, "HEARTH_ALLOW_NON_LOOPBACK");
});

test("logins are whole ones: no wildcard, no whole domain, nothing empty", () => {
  for (const HEARTH_ALLOWED_LOGINS of [" ", ",", "*", "*@example.org", "@example.org", "alex", "alex@", "alex@*", "robin@example.org,", "robin@example.org,,sam@example.org", "robin@example.org,*", "robin@example.org sam@example.org", "robin@example.org;sam@example.org", "a@b@example.org", "Alex <robin@example.org>", "аlex@example.org", "robin@example.org\n", `${"x".repeat(250)}@example.org`]) {
    if (HEARTH_ALLOWED_LOGINS === "robin@example.org\n") assert.deepEqual([...readAccess({ ...TAILSCALE, HEARTH_ALLOWED_LOGINS }).remote!.logins], ["robin@example.org"]); // the space around one is no part of it
    else refused({ ...TAILSCALE, HEARTH_ALLOWED_LOGINS }, "HEARTH_ALLOWED_LOGINS");
  }
});

test("the outside address is exactly what a browser sends, over https, and never this computer's own", () => {
  for (const bad of ["den.example.ts.net", `${ORIGIN}/`, `${ORIGIN}/app`, `${ORIGIN}:443`, "https://Den.example.ts.net", "https://a@den.example.ts.net", "ftp://den.example.ts.net", "null", "*", "https://*", "https://*.example.ts.net", "https://den_example", `${ORIGIN},https://b.example`, ` ${ORIGIN}`]) {
    refused({ ...TAILSCALE, HEARTH_ORIGIN: bad }, "HEARTH_ORIGIN");
  }
  refused({ ...TAILSCALE, HEARTH_ORIGIN: "http://den.example.ts.net" }, "HEARTH_ORIGIN");
  // With one of these, a request from elsewhere with a false Host would be at home.
  for (const name of ["localhost", "localhost.", "hearth.localhost", "127.0.0.1", "127.9.9.9", "[::1]", "0.0.0.0", "[::]", "[::ffff:7f00:1]"]) for (const env of [TAILSCALE, PROXY]) refused({ ...env, HEARTH_ORIGIN: `https://${name}:8443` }, "HEARTH_ORIGIN");
  assert.equal(readAccess({ ...TAILSCALE, HEARTH_ORIGIN: `${ORIGIN}:8443` }).remote!.origin, `${ORIGIN}:8443`);
});

test("the proxy's secret is in a file only its owner can read, is long enough, and is nowhere in what was read", () => {
  const bad: Record<string, string> = {
    missing: join(dir, "nowhere"), short: secretFile("short", "a".repeat(63)), empty: secretFile("empty", ""), words: secretFile("words", `${"two words ".repeat(8)}\n`), lines: secretFile("lines", `${SECRET}\n${SECRET}\n`),
    long: secretFile("long", "a".repeat(1025)), bytes: secretFile("bytes", "\u0000\u0001".repeat(40)), folder: join(dir, "folder"),
    ...Object.fromEntries([0o640, 0o604, 0o620, 0o602, 0o610, 0o644, 0o666].map((mode) => [mode.toString(8), secretFile(`mode-${mode.toString(8)}`, SECRET, mode)])),
  };
  mkdirSync(bad.folder!, { mode: 0o700 });
  symlinkSync(bad["644"]!, bad.link = join(dir, "link")); // it is the file itself that counts
  // A pipe nobody writes to doesn't keep it waiting.
  try { execFileSync("mkfifo", ["-m", "600", bad.pipe = join(dir, "pipe")]); } catch { delete bad.pipe; }
  for (const HEARTH_PROXY_SECRET_FILE of Object.values(bad)) refused({ ...PROXY, HEARTH_PROXY_SECRET_FILE }, "HEARTH_PROXY_SECRET_FILE");
  assert.doesNotThrow(() => readAccess({ ...PROXY, HEARTH_PROXY_SECRET_FILE: secretFile("just", "a".repeat(64), 0o400) }));

  // Somebody else's, however few can read it.
  assert.throws(() => readAccess(PROXY, process.getuid!() + 1), { message: /HEARTH_PROXY_SECRET_FILE belongs to another user/ });
  assert.doesNotThrow(() => readAccess(PROXY, process.getuid!()));

  const access = readAccess(PROXY);
  const { isSecret } = access.remote!.proxy!;
  assert.deepEqual([SECRET, `${SECRET}\n`, SECRET.slice(1), `${SECRET}0`, "", SECRET.toUpperCase(), `${SECRET}é`].map(isSecret), [true, false, false, false, false, false, false]);
  for (const text of [JSON.stringify(access), inspect(access, { depth: 9, showHidden: true }), isSecret.toString()]) assert.ok(!text.includes(SECRET));

  for (const HEARTH_PROXY_LOGIN_HEADER of ["x forwarded", "x-forwarded-email:", "Host", "Origin", "cookie", "authorization", "x-forwarded-for", "X-Forwarded-Host", "x-real-ip", "sec-fetch-site", "tailscale-user-login", "-x", "é"]) refused({ ...PROXY, HEARTH_PROXY_LOGIN_HEADER }, "HEARTH_PROXY_LOGIN_HEADER");
});

// ── Starting ─────────────────────────────────────────────────────────────────

test("started by hand with settings that don't do, it says which in one line, opens nothing and ends", () => {
  const FIN_DB = join(dir, "never.db");
  const start = (env: Env) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", resolve(import.meta.dirname, "../src/server.ts")], { env: { PATH: process.env.PATH, HOME: dir, FIN_DB, PORT: "0", ...env } as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 });
  for (const env of [{ HOST: "192.0.2.1" }, { HOST: "0.0.0.0", HEARTH_ALLOW_NON_LOOPBACK: "1" }, PROXY, { HEARTH_ALLOWED_LOGINS: "robin@example.org" }] as Env[]) {
    const { status, stdout, stderr } = start(env);
    assert.deepEqual([status, stdout], [1, ""], stderr);
    assert.match(stderr, /^Hearth didn't start\. .*\n$/);
    assert.ok(!stderr.includes("robin@example.org"));
  }
  assert.ok(!existsSync(FIN_DB));
});

test("in src, nothing starts a server but startServer, which checks the settings first", () => {
  const src = resolve(import.meta.dirname, "../src");
  const calls = readdirSync(src).filter((f) => f.endsWith(".ts")).flatMap((f) => readFileSync(join(src, f), "utf8").split("\n").filter((line) => /\bserve\(|\bcreateServer\(/.test(line)).map((line) => `${f}: ${line.trim()}`));
  assert.deepEqual(calls.map((c) => c.replace(/\(.*/, "")).sort(), ["server.ts: const server = createServer", "server.ts: export function serve", "server.ts: return serve"]);
  assert.match(readFileSync(join(src, "server.ts"), "utf8"), /const access = readAccess\([^\n]*\n  refuseUnbuilt\(access\);\n  return serve\(access, opts\);/);
});

test("the server itself won't listen beyond this computer, take Tailscale's word for anybody there, or start with a sign-in it can't ask for, whatever it is handed", () => {
  const dbPath = join(dir, "by-hand.db");
  const usual = { host: "127.0.0.1", port: 0 };
  const byHand: Access[] = [
    ...["192.0.2.1", "0.0.0.0", "::", "example.com", ""].map((host) => ({ local: { host, port: 0 }, remote: null })),
    ...["192.0.2.1", "0.0.0.0", "::", "example.com", ""].map((host) => ({ local: usual, remote: { ...readAccess(TAILSCALE).remote!, listen: { host, port: 0 } } })),
    { local: usual, remote: readAccess(PROXY).remote }, readAccess(PROXY),
  ];
  for (const access of byHand) assert.throws(() => serve(access, { dbPath }), AccessRefused, inspect(access));
  assert.ok(!existsSync(dbPath));
});

// ── Answering nowhere else ───────────────────────────────────────────────────

test("after start, Hearth tries its own ports at this computer's other addresses, and warns if one answers", async () => {
  // Two loopback addresses stand in for this computer and another of its addresses: no test server listens beyond loopback.
  const listening = (host: string) => new Promise<{ port: number; close: () => void }>((done) => {
    const server = createServer((_, res) => res.end()).listen(0, host, () => done({ port: (server.address() as { port: number }).port, close: () => server.close() }));
  });
  const here = await listening("127.0.0.1");
  const there = await listening("127.0.0.2");
  try {
    assert.deepEqual(await checkOnlyHere([here.port], ["127.0.0.2", "127.0.0.3"]), [{ warn: false, text: "Not answering on this computer's other addresses (2 tried)." }]);
    const said = await checkOnlyHere([here.port, there.port], ["127.0.0.2"]);
    assert.deepEqual(said, [{ warn: true, text: `WARNING: port ${there.port} answers on 127.0.0.2, another of this computer's addresses. Hearth only listens on this computer, so something else is passing it on. Stop Hearth and find out what.` }]);
  } finally {
    here.close();
    there.close();
  }
  // In a sandbox that hides /proc/net, the addresses can't be listed: that is said, and nothing fails.
  assert.deepEqual(await checkOnlyHere([here.port], () => otherAddresses(() => { throw new Error("EACCES"); })), [{ warn: true, text: "Couldn't list this computer's other addresses, so couldn't check that Hearth answers on none of them." }]);
});

test("this computer's other addresses are read from /proc, with no netlink socket, and are the ones Node finds over netlink", () => {
  const trie = [
    "Main:", "  +-- 0.0.0.0/0 3 0 5", "     |-- 0.0.0.0", "        /0 universe UNICAST", "     +-- 127.0.0.0/8 2 0 2", "        +-- 127.0.0.0/31 1 0 0",
    "           |-- 127.0.0.0", "              /8 host LOCAL", "           |-- 127.0.0.1", "              /32 host LOCAL", "        |-- 127.255.255.255", "           /32 link BROADCAST",
    "     +-- 192.0.2.0/24 2 1 2", "        |-- 192.0.2.0", "           /24 link UNICAST", "        +-- 192.0.2.192/26 2 0 2", "           |-- 192.0.2.196", "              /32 host LOCAL",
    "           |-- 192.0.2.255", "              /32 link BROADCAST", "     |-- 100.64.0.10", "        /32 host LOCAL",
    "Local:", "  +-- 0.0.0.0/0 3 0 5", "     |-- 192.0.2.196", "        /32 host LOCAL",
  ].join("\n");
  assert.deepEqual(fromFibTrie(trie), ["192.0.2.196", "100.64.0.10"]);
  const six = [
    "20010db8000000000000000000000043 03 80 00 00   wlan0",
    "20010db800000000e9a5cbd42a7890e3 03 40 00 00   wlan0",
    "00000000000000000000000000000001 01 80 10 80       lo",
    "fe80000000000000f4a92c0a8713a138 03 40 20 80   wlan0",
    "fd7a115c000000000000000000000001 05 80 00 00 tailscale0",
  ].join("\n");
  assert.deepEqual(fromIfInet6(six), ["2001:db8::43", "2001:db8::e9a5:cbd4:2a78:90e3", "fd7a:115c::1"]);
  // No IPv6 at all is no IPv6 address; no IPv4 table is no list.
  assert.deepEqual(otherAddresses((path) => { if (path.endsWith("if_inet6")) throw new Error("ENOENT"); return trie; }), ["192.0.2.196", "100.64.0.10"]);
  assert.throws(() => otherAddresses(() => { throw new Error("EACCES"); }));
  // On this computer, the same addresses Node lists by asking the kernel.
  const node = Object.values(os.networkInterfaces()).flat().filter((a) => a && !a.internal && !(a.family === "IPv6" && /^fe[89ab]/i.test(a.address))).map((a) => a!.address);
  assert.deepEqual(otherAddresses().sort(), node.sort());
});

test("the demo, started as `pnpm demo` starts it, says it answers on no other address of this computer", async () => {
  const home = mkdtempSync(join(dir, "demo-"));
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", resolve(import.meta.dirname, "../src/server.ts")], {
    env: { PATH: process.env.PATH, HOME: home, FIN_DB: join(home, "finance.db"), PORT: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const ended = new Promise((done) => child.once("exit", done));
  try {
    const deadline = performance.now() + 10_000;
    while (!/other addresses/.test(out + err) && child.exitCode === null && performance.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.match(out, /^Home finance running at http:\/\/127\.0\.0\.1:\d+\n/);
    assert.match(out, new RegExp(`\\nNot answering on this computer's other addresses \\(${otherAddresses().length} tried\\)\\.\\n`));
    assert.equal(err, "");
  } finally {
    child.kill("SIGTERM");
    await ended;
  }
  // And the page's own servers, for development and to look at a build, keep to this computer and their port.
  const vite = readFileSync(resolve(import.meta.dirname, "../web/vite.config.ts"), "utf8");
  assert.match(vite, /server: \{\n\s+host: "127\.0\.0\.1",\n\s+strictPort: true,/);
  assert.match(vite, /preview: \{ host: "127\.0\.0\.1", strictPort: true \}/);
});
