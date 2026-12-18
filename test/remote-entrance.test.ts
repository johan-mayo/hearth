// The entrance for other devices (src/gate.ts, src/server.ts): nobody gets anything there without a login that is on
// the list, no other site can use the login a device has, and what was true at the local entrance still is. The proxy in
// front is a stand-in that sends what Tailscale Serve sends. Made-up logins and the demo household only.
//
// "Nothing is answered without a login" goes through the list of routes the server itself uses, so it covers the next
// one too. It is not to be taken out, or narrowed, to make a change pass.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { AccessRefused } from "../src/access.ts";
import { openReadOnly } from "../src/db.ts";
import { NOT_LET_IN } from "../src/gate.ts";
import { ROUTES, type RouteName, type Rule } from "../src/routes.ts";
import { serve, startServer } from "../src/server.ts";
import { findChromium, openPage } from "./helpers/browser.ts";
import { seedDemo } from "./helpers/demo.ts";
import { access, ask, HOST, type Headers, ORIGIN, PAGE, ROBIN, SERVE, standInForServe, without, withoutTls } from "./helpers/remote.ts";
import { buildPage } from "./helpers/site.ts";

const dir = mkdtempSync(join(tmpdir(), "hearth-remote-"));
const web = join(dir, "web");
mkdirSync(join(web, "assets"), { recursive: true });
writeFileSync(join(web, "index.html"), "<!doctype html><title>The page itself</title>");
writeFileSync(join(web, "assets/app.js"), "'the script itself'");
const closing: (() => void)[] = [];
after(() => { for (const close of closing) close(); rmSync(dir, { recursive: true, force: true }); });
const dbPath = seedDemo(after);
const inbox = join(dirname(dbPath), "inbox");
mkdirSync(inbox);
writeFileSync(join(inbox, "waiting.json"), "{ \"format\": \"not a batch\" }");

// What it says in the log is for the tests about the log.
const logged: string[] = [];
const warn = console.warn;
console.warn = (said: string) => { logged.push(said); };
after(() => { console.warn = warn; });

let here = 0, away = 0;
before(async () => {
  const site = await serve(access(), { dbPath, web });
  closing.push(site.close);
  [here, away] = [site.url, site.remoteUrl!].map((url) => Number(new URL(url).port)) as [number, number];
});

const NAMES = Object.keys(ROUTES) as RouteName[];
/** A real address for each route, so that getting past the gate would mean getting an answer. */
const addressOf = (name: RouteName) => name.split(" ")[1]!.replace(":month", "2026-12").replace(":id", "1") + (name === "GET /api/merchant" ? "?key=demo%20grocer&flow=out" : "");
const routes = NAMES.map((name) => ({ name, method: name.split(" ")[0]!, path: addressOf(name), rule: ROUTES[name] as Rule }));
const FILES = ["/", "/index.html", "/assets/app.js"];
const UNKNOWN = ["/nowhere", "/api/nowhere", "/api/", "/api", "/API/month", "//x/api/month", "/a/../api/month", "/%61pi/month", "/%E0%A4%A", "/..%2f..%2fpackage.json", "//", `http://127.0.0.1/api/month`];
const METHODS = ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"];

/** All there is in the database and the inbox, in short. */
function everything(path = dbPath): string {
  const db = openReadOnly(path), inbox = join(dirname(path), "inbox");
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
    const files = readdirSync(inbox, { recursive: true, encoding: "utf8" }).sort().map((file) => [file, statSync(join(inbox, file)).isFile() ? readFileSync(join(inbox, file), "utf8") : null]);
    return createHash("sha256").update(JSON.stringify([tables, files])).digest("hex");
  } finally {
    db.close();
  }
}

// ── Nobody without a login ───────────────────────────────────────────────────

test("every route, every file of the page and every unknown address: nothing is answered at the remote entrance without a login that is on the list", async () => {
  const strangers: Record<string, Headers> = {
    "nothing but the address": { Host: HOST },
    "as a tagged device comes": without(PAGE, "Tailscale-User-Login", "Tailscale-User-Name", "Tailscale-User-Profile-Pic"),
    "a login that isn't on the list": { ...PAGE, "Tailscale-User-Login": "stranger@example.org" },
    "the login in every other place": { ...without(PAGE, "Tailscale-User-Login"), "Tailscale-User-Name": ROBIN, "X-Forwarded-Email": ROBIN, "X-Forwarded-User": ROBIN, "Remote-User": ROBIN, Authorization: `Basic ${Buffer.from(`${ROBIN}:x`).toString("base64")}`, Cookie: `login=${ROBIN}`, Tailscale_User_Login: ROBIN },
    "from the open internet": { ...PAGE, "Tailscale-Funnel-Request": "?1" },
    "as if it were at this computer": { ...PAGE, Host: "127.0.0.1" },
  };
  const before = everything();
  const addresses = [...new Set([...routes.map((r) => r.path), ...FILES, ...UNKNOWN])];
  for (const [who, headers] of Object.entries(strangers)) for (const path of addresses) for (const method of METHODS) {
    const res = await ask(away, method, path, headers, method === "POST" || method === "PATCH" ? "{}" : "");
    assert.deepEqual([res.status, res.body, res.closed], [403, method === "HEAD" ? "" : JSON.stringify({ error: NOT_LET_IN }), true], `${who}: ${method} ${path}`);
  }
  assert.equal(everything(), before);
});

test("the list of routes is the one the server goes by: each is answered to an allowed login, and every other address under /api is not there", async () => {
  assert.ok(routes.length >= 19);
  for (const { name, method, path } of routes) {
    const res = await ask(away, method, path, PAGE, method === "GET" ? "" : "{}");
    if (method === "GET") assert.equal(res.status, 200, name);
    // Let in, and told that an empty request asks for nothing.
    else assert.ok(![403, 404, 405].includes(res.status) && res.status < 500, `${name}: ${res.status}`);
  }
  for (const path of UNKNOWN.filter((p) => p.startsWith("/api/"))) assert.equal((await ask(away, "GET", path, PAGE)).status, 404, path);
  for (const path of FILES) assert.equal((await ask(away, "GET", path, SERVE)).status, 200, path);
  // Every route that takes a file is marked as one, for its limits and its turn (test/remote-uploads.test.ts).
  assert.deepEqual(routes.filter((r) => r.rule.file).map((r) => r.name), ["POST /api/paystub", "POST /api/accounts/:id/import", "POST /api/accounts/:id/positions", "POST /api/accounts/:id/vesting"]);
});

test("an allowed login gets in, in any case it is written, and can make a change", async () => {
  for (const login of [ROBIN, "Robin@Example.org", "sam@github"]) for (const path of ["/", "/api/month"]) assert.equal((await ask(away, "GET", path, { ...SERVE, "Tailscale-User-Login": login })).status, 200, login);
  const set = await ask(away, "POST", "/api/budgets", PAGE, JSON.stringify({ category: "Dining", monthly_cents: 12300 }));
  assert.equal(set.status, 200, set.body);
  const budgets = JSON.parse((await ask(here, "GET", "/api/budgets", { Host: `127.0.0.1:${here}` })).body);
  assert.match(JSON.stringify(budgets), /"Dining"[^}]*12300/);
});

test("whether there is a recent backup: only to a login on the list, and it names no file or folder", async () => {
  for (const [about, headers] of [["no login", without(SERVE, "Tailscale-User-Login")], ["a forged one", { ...SERVE, "Tailscale-User-Login": "stranger@example.org" }], ["the login elsewhere", { ...without(SERVE, "Tailscale-User-Login"), "X-Forwarded-Email": ROBIN }]] as const) {
    const res = await ask(away, "GET", "/api/backup", headers);
    assert.equal(res.status, 403, about);
    assert.doesNotMatch(res.body, /newest_at|old/, about);
  }
  const res = await ask(away, "GET", "/api/backup", SERVE);
  assert.equal(res.status, 200, res.body);
  const said = JSON.parse(res.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(said).sort(), ["newest_at", "old"]);
  assert.ok(said.newest_at === null || typeof said.newest_at === "string");
  assert.equal(typeof said.old, "boolean");
  assert.ok(!res.body.includes(dir) && !res.body.includes("backups") && !res.body.includes(".db"), res.body);
});

test("the login is one header, once, with one whole login in it, and the name and the picture that come with it count for nothing", async () => {
  const bad: (string | string[])[] = [
    "", " ", "stranger@example.org", "robin@example.org.evil.example", "xrobin@example.org", "robin@example.or", "robin", "@example.org", "*", "robin@*", `${ROBIN},`, `${ROBIN}, ${ROBIN}`, `${ROBIN},stranger@example.org`, `"${ROBIN}"`, `<${ROBIN}>`, `${ROBIN} x`, `${ROBIN}é`, "röbin@example.org", "=?utf-8?q?robin=40example.org?=", `${ROBIN}%00`, "robin%40example.org", `${"x".repeat(300)}@example.org`,
    [ROBIN, ROBIN], [ROBIN, "stranger@example.org"], ["stranger@example.org", ROBIN], ["", ROBIN], [ROBIN, ""],
  ];
  for (const login of bad) for (const [method, path] of [["GET", "/"], ["GET", "/assets/app.js"], ["GET", "/api/month"], ["POST", "/api/needs"]] as const) {
    const res = await ask(away, method, path, { ...PAGE, "Tailscale-User-Login": login }, method === "POST" ? "{}" : "");
    assert.equal(res.status, 403, `${JSON.stringify(login)}: ${method} ${path}`);
    for (const value of [login].flat()) if (value.trim().length > 1) assert.ok(!JSON.stringify(res).includes(value), "the refusal repeats what was sent");
  }
  for (const other of [{ "Tailscale-User-Name": "stranger@example.org" }, { "Tailscale-User-Profile-Pic": "x" }, { "X-Forwarded-Email": "stranger@example.org", Cookie: "login=stranger" }] as Headers[]) assert.equal((await ask(away, "GET", "/api/month", { ...SERVE, ...other })).status, 200);
  assert.equal((await ask(away, "GET", "/api/month", without(SERVE, "Tailscale-User-Name", "Tailscale-User-Profile-Pic"))).status, 200);
});

// ── Where it was sent to, and how ────────────────────────────────────────────

test("the remote entrance answers to its one name and over https, whoever asks, and this computer's own names are not it", async () => {
  for (const host of ["127.0.0.1", "127.0.0.1:4780", `127.0.0.1:${away}`, "localhost", `localhost:${away}`, "[::1]", `${HOST}:443`, `${HOST}:${away}`, `${HOST}.`, `${HOST}.evil.example`, "evil.example", "den", HOST.toUpperCase(), "", [HOST, HOST], [HOST, "127.0.0.1"], ["127.0.0.1", HOST]]) for (const path of ["/", "/api/month"]) {
    const res = await ask(away, "GET", path, { ...SERVE, Host: host });
    assert.ok([403, 400].includes(res.status) && !res.body.includes("net_worth") && !res.body.includes("The page"), `${JSON.stringify(host)}: ${res.status}`);
    if (host !== "" && typeof host === "string") assert.equal(res.status, 403, host);
  }
  for (const proto of [undefined, "http", "HTTPS", "https,http", "http, https", "", ["https", "https"], ["http", "https"]]) assert.equal((await ask(away, "GET", "/api/month", proto === undefined ? without(SERVE, "X-Forwarded-Proto") : { ...SERVE, "X-Forwarded-Proto": proto })).status, 403, JSON.stringify(proto));
  for (const funnel of ["?1", "?0", "", "x"]) assert.equal((await ask(away, "GET", "/api/month", { ...SERVE, "Tailscale-Funnel-Request": funnel })).status, 403, funnel);
});

test("the local entrance turns down everything a proxy adds, a login above all, and any name but this computer's own", async () => {
  const own = { Host: `127.0.0.1:${here}` };
  assert.equal((await ask(here, "GET", "/api/month", own)).status, 200);
  const added: Headers[] = [
    ...[ROBIN, "stranger@example.org", ""].map((login) => ({ "Tailscale-User-Login": login })), { Tailscale_User_Login: ROBIN }, { "Tailscale-User-Name": "x" }, { "Tailscale-Funnel-Request": "?1" }, { "tailscale-anything": "x" },
    { Forwarded: "for=192.0.2.1" }, { "X-Forwarded-For": "192.0.2.1" }, { "x-forwarded-host": HOST }, { "X-Forwarded-Proto": "https" }, { "X-FORWARDED-EMAIL": ROBIN }, { Via: "1.1 proxy" }, { "X-Real-IP": "192.0.2.1" }, { X_Real_IP: "192.0.2.1" }, without(SERVE, "Host"),
  ];
  for (const headers of added) for (const { name, method, path } of [...routes, ...FILES.map((path) => ({ name: path, method: "GET", path }))]) {
    const res = await ask(here, method, path, { ...own, "Content-Type": "application/json", ...headers }, method === "GET" ? "" : "{}");
    assert.equal(res.status, 403, `${JSON.stringify(headers)}: ${name}`);
  }
  for (const headers of [{ Host: HOST }, SERVE, PAGE]) for (const path of ["/", "/api/month"]) assert.equal((await ask(here, "GET", path, headers)).status, 403);
});

// ── Other sites ──────────────────────────────────────────────────────────────

const CHANGES = routes.filter((r) => r.method !== "GET"), READS = routes.filter((r) => r.method === "GET");

test("another site's page can use a device's login for nothing: not one change, and not one read of the data", async () => {
  const before = everything();
  // A change says it comes from Hearth's own page, at exactly its address.
  for (const origin of [undefined, "null", "", "https://evil.example", `http://${HOST}`, `${ORIGIN}:443`, `${ORIGIN}:8443`, `${ORIGIN}/`, `${ORIGIN}.evil.example`, "https://example.ts.net", ORIGIN.toUpperCase(), `http://127.0.0.1:${here}`, [ORIGIN, ORIGIN], [ORIGIN, "https://evil.example"]]) for (const { name, method, path } of CHANGES) {
    const res = await ask(away, method, path, origin === undefined ? without(PAGE, "Origin") : { ...PAGE, Origin: origin }, "{}");
    assert.deepEqual([res.status, JSON.parse(res.body).error], [403, NOT_LET_IN], `${name} from ${JSON.stringify(origin)}`);
  }
  // And the browser doesn't say otherwise. It has to for a read of the data as well.
  for (const site of ["cross-site", "same-site", "none", "", "SAME-ORIGIN", ["same-origin", "cross-site"]]) for (const { name, method, path } of routes) {
    const res = await ask(away, method, path, { ...PAGE, "Sec-Fetch-Site": site }, method === "GET" ? "" : "{}");
    assert.deepEqual([res.status, JSON.parse(res.body).error], [403, NOT_LET_IN], `${name}, ${JSON.stringify(site)}`);
  }
  for (const path of ["//x/api/month", "/a/../api/month", `${ORIGIN}/api/month`, "/%2e/api/month"]) assert.equal((await ask(away, "GET", path, { ...SERVE, "Sec-Fetch-Site": "cross-site" })).status, 403, path);
  assert.equal(everything(), before);
  // A link to Hearth works from anywhere, and so does its own page, also in a browser that doesn't say.
  for (const site of ["cross-site", "none", "same-origin"]) assert.equal((await ask(away, "GET", "/", { ...SERVE, "Sec-Fetch-Site": site })).status, 200, site);
  for (const headers of [SERVE, { ...SERVE, "Sec-Fetch-Site": "same-origin" }]) for (const { name, path } of READS) assert.equal((await ask(away, "GET", path, headers)).status, 200, name);
  assert.equal((await ask(away, "POST", "/api/needs", without(PAGE, "Sec-Fetch-Site"), "{}")).status, 400);
});

test("at both entrances: only JSON, only POST and PATCH, OPTIONS gets no permission, and looking never changes anything", async () => {
  // A household nobody has looked at yet: a change that looking makes can be one it only makes once.
  const fresh = seedDemo(after), waits = join(dirname(fresh), "inbox", "waiting.json");
  mkdirSync(dirname(waits));
  writeFileSync(waits, "{ \"format\": \"not a batch\" }");
  const site = await serve(access(), { dbPath: fresh, web });
  closing.push(site.close);
  const [here, away] = [site.url, site.remoteUrl!].map((url) => Number(new URL(url).port)) as [number, number];
  const before = everything(fresh);
  const at: [string, number, Headers, Headers][] = [["remote", away, PAGE, SERVE], ["local", here, { Host: `127.0.0.1:${here}`, Origin: `http://127.0.0.1:${here}`, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" }, { Host: `127.0.0.1:${here}` }]];
  const addresses = [...new Set([...routes.map((r) => r.path), ...FILES, ...UNKNOWN])];
  for (const [entrance, port, page, plain] of at) {
    for (const path of addresses) {
      // What a browser asks on another site's behalf, and what a page of Hearth's own never would.
      for (const headers of [{ ...plain, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }, page]) {
        assert.ok([403, 405].includes((await ask(port, "OPTIONS", path, headers)).status), `${entrance}: OPTIONS ${path}`);
      }
      for (const method of ["PUT", "DELETE", "TRACE", "PROPFIND"]) assert.equal((await ask(port, method, path, page)).status, 405, `${entrance}: ${method} ${path}`);
      for (const method of ["GET", "HEAD"]) for (const query of ["", "?apply=true&auto=true&mode=on_open&commit=true&remove=1"]) {
        const { status } = await ask(port, method, path.includes("?") ? path : path + query, page);
        assert.ok([200, 400, 404, 405].includes(status), `${entrance}: ${method} ${path}: ${status}`);
      }
    }
    for (const { name, method, path } of CHANGES) for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", undefined]) {
      const res = await ask(port, method, path, type === undefined ? without(page, "Content-Type") : { ...page, "Content-Type": type }, "{}");
      assert.equal(res.status, 415, `${entrance}: ${name} as ${type}`);
    }
  }
  assert.equal(everything(fresh), before);
  // After all of the above, bank sync is as it was: only when somebody asks, and what is waiting still waits.
  const sync = JSON.parse((await ask(away, "GET", "/api/sync", PAGE)).body);
  assert.equal(sync.mode, "manual");
  assert.ok(existsSync(waits));
});

// ── What is turned down is not taken in ──────────────────────────────────────

test("an 8 MB upload that is turned down: 403 or 413 from its headers, nothing in Hearth reads it, and the connection is closed", async () => {
  const size = 8 * 1024 * 1024;
  const seen: { request: IncomingMessage; socket: Socket; read: boolean }[] = [];
  const watch = (message: unknown) => {
    const { request, socket } = message as { request: IncomingMessage; socket: Socket };
    const one = { request, socket, read: false };
    // Whoever listens for the body, or asks for it, shows up here.
    request.on("newListener", (event: string) => { if (event === "data" || event === "readable") one.read = true; });
    seen.push(one);
  };
  const started = channel("http.server.request.start");
  started.subscribe(watch);
  try {
    const cases: [string, Headers, string][] = [
      ["no login", without(PAGE, "Tailscale-User-Login"), "/api/paystub"], ["a forged one", { ...PAGE, "Tailscale-User-Login": "stranger@example.org" }, "/api/accounts/1/import"], ["another address", { ...PAGE, Host: "127.0.0.1" }, "/api/accounts/1/positions"],
      ["another site", { ...PAGE, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, "/api/accounts/1/vesting"], ["an allowed login, with more than the route takes", PAGE, "/api/needs"], ["an allowed login, with more than a file may be", PAGE, "/api/paystub"], ["nowhere", PAGE, "/api/nowhere"],
    ];
    // One that is let in is turned down by what it says it will send. (One that doesn't say is counted as it comes: test/remote-uploads.test.ts.)
    const allowed = (about: string) => about.startsWith("an allowed login");
    for (const [about, headers, path] of cases) for (const given of (allowed(about) ? [{ "Content-Length": String(size + 1) }] : [{ "Content-Length": String(size) }, { "Transfer-Encoding": "chunked" }]) as Headers[]) {
      seen.length = 0;
      const answer = await new Promise<string>((done) => {
        let text = "";
        const socket = connect(away, "127.0.0.1", () => {
          socket.write(`POST ${path} HTTP/1.1\r\n${Object.entries({ ...headers, ...given }).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`);
          // It goes on sending, whatever it is told.
          const piece = Buffer.from("Transfer-Encoding" in given ? `10000\r\n${" ".repeat(0x10000)}\r\n` : " ".repeat(0x10000));
          for (let i = 0; i < size / 0x10000; i++) socket.write(piece);
        });
        socket.setEncoding("latin1").on("data", (chunk: string) => { text += chunk; }).on("error", () => {}).on("close", () => done(text));
      });
      const [one] = seen;
      assert.equal(seen.length, 1, about);
      assert.ok(one!.socket.destroyed && !one!.read, `${about}: the body was read`);
      assert.ok(one!.socket.bytesRead < 256 * 1024, `${about}: ${one!.socket.bytesRead} bytes were taken in`);
      if (answer) assert.match(answer, path === "/api/nowhere" ? /^HTTP\/1\.1 404 / : allowed(about) ? /^HTTP\/1\.1 413 / : /^HTTP\/1\.1 403 /, about);
    }
  } finally {
    started.unsubscribe(watch);
  }
  // The same without the flood, so that the answer is sure to arrive.
  const { status, closed, headers } = await ask(away, "POST", "/api/paystub", { ...without(PAGE, "Tailscale-User-Login"), "Content-Length": String(size) });
  assert.deepEqual([status, closed, headers.connection], [403, true, "close"]);
});

test("nobody is told to go on and send the rest", async () => {
  for (const headers of [PAGE, without(PAGE, "Tailscale-User-Login")]) for (const expect of ["100-continue", "something-else"]) {
    const res = await ask(away, "POST", "/api/needs", { ...headers, Expect: expect, "Content-Length": "2" });
    assert.deepEqual([res.status, res.closed, JSON.parse(res.body)], [403, true, { error: NOT_LET_IN }], expect);
  }
});

test("headers that don't all arrive within 10 seconds are not waited for at the remote entrance", async () => {
  const began = Date.now();
  const answer = await new Promise<string>((done) => {
    let text = "";
    const socket = connect(away, "127.0.0.1", () => socket.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n`));
    const more = setInterval(() => socket.write("X-More: x\r\n"), 1000);
    socket.setEncoding("latin1").on("data", (chunk: string) => { text += chunk; }).on("error", () => {}).on("close", () => { clearInterval(more); done(text); });
  });
  const took = Date.now() - began;
  assert.ok(took >= 9_900 && took < 15_000, `${took} ms`);
  assert.match(answer, /^HTTP\/1\.1 408 /);
});

// ── The log ──────────────────────────────────────────────────────────────────

test("the log says why, names only a login that isn't on the list, and says each thing once an hour at most", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-14T12:00:00Z") });
  const site = await serve(access(), { dbPath, web });
  try {
    const port = Number(new URL(site.remoteUrl!).port);
    const said = async (headers: Headers, path = "/api/month?key=sought", method = "GET") => { logged.length = 0; assert.equal((await ask(port, method, path, headers, method === "GET" ? "" : "{\"a\":\"sent\"}")).status, 403); return [...logged]; };
    const stranger = { ...PAGE, "Tailscale-User-Login": "Stranger@Example.org" };
    assert.deepEqual(await said(stranger), ["Not let in at the remote entrance: stranger@example.org isn't in HEARTH_ALLOWED_LOGINS."]);
    for (const [path, method] of [["/api/month?key=sought", "GET"], ["/", "GET"], ["/api/needs", "POST"]] as const) assert.deepEqual(await said(stranger, path, method), []);
    assert.equal((await said({ ...PAGE, "Tailscale-User-Login": "other@example.org" })).length, 1);

    // One of each of the other reasons, and none of them says anything that was sent.
    const reasons = [
      await said({ ...PAGE, Host: "evil.example" }), await said({ ...PAGE, "Tailscale-Funnel-Request": "?1" }), await said({ ...PAGE, "X-Forwarded-Proto": "http" }), await said(without(PAGE, "Tailscale-User-Login")),
      await said({ ...PAGE, "Tailscale-User-Login": [ROBIN, ROBIN] }), await said({ ...PAGE, "Tailscale-User-Login": "odd one@example.org" }), await said({ ...PAGE, Expect: "100-continue" }),
      await said({ ...PAGE, Origin: "https://evil.example" }, "/api/needs", "POST"), await said({ ...PAGE, "Sec-Fetch-Site": "cross-site" }),
    ].flat();
    assert.equal(new Set(reasons).size, 9, reasons.join("\n"));
    for (const line of reasons) {
      assert.match(line, /^Not let in at the remote entrance: [^\n]+\.$/);
      assert.doesNotMatch(line, /@|evil|odd|robin|sought|sent"|127\.0|100\.101|api|needs|month/i);
    }
    assert.deepEqual([await said({ ...PAGE, Host: "another.example" }), await said({ ...PAGE, Origin: "https://third.example" }, "/api/needs", "POST")], [[], []]);

    t.mock.timers.tick(59 * 60 * 1000);
    assert.deepEqual([await said(stranger), await said({ ...PAGE, Host: "evil.example" })], [[], []]);
    t.mock.timers.tick(61 * 1000);
    assert.deepEqual([(await said(stranger)).length, (await said({ ...PAGE, Host: "evil.example" })).length], [1, 1]);

    // Made-up logins by the hundred don't fill the log, and don't hide the other reasons.
    t.mock.timers.tick(2 * 60 * 60 * 1000);
    const many: string[] = [];
    for (let i = 0; i < 200; i++) many.push(...await said({ ...PAGE, "Tailscale-User-Login": `made-up-${i}@example.org` }));
    assert.equal(many.length, 21);
    assert.match(many.at(-1)!, /more logins than can be named here/);
    assert.equal((await said(without(PAGE, "Tailscale-User-Login"))).length, 1);
    // One that is let in is nobody else's business.
    logged.length = 0;
    assert.equal((await ask(port, "GET", "/api/month", PAGE)).status, 200);
    assert.deepEqual(logged, []);
  } finally {
    site.close();
  }
});

// ── Starting ─────────────────────────────────────────────────────────────────

const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => done(port)); }); });

test("both entrances are on this computer only, and none of its other addresses answers at either", async () => {
  const others = Object.values(networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === "IPv4").map((a) => a!.address);
  for (const address of others) for (const port of [here, away]) {
    const answered = await new Promise<boolean>((done) => { const socket = connect({ host: address, port, timeout: 2000 }, () => { socket.destroy(); done(true); }); for (const no of ["error", "timeout"]) socket.on(no, () => { socket.destroy(); done(false); }); });
    assert.ok(!answered, `port ${port} answers beyond this computer`);
  }
});

test("from the settings: both entrances open or neither does, and without a sign-in there is only the local one", async () => {
  const saved = { ...process.env };
  const at = join(dir, "settings.db");
  const taken = createServer();
  await new Promise<void>((done) => taken.listen(0, "127.0.0.1", done));
  const busy = (taken.address() as AddressInfo).port;
  const answers = (port: number) => new Promise<boolean>((done) => { const socket = connect(port, "127.0.0.1", () => { socket.destroy(); done(true); }); socket.on("error", () => done(false)); });
  try {
    const plain = await startServer({ port: 0, dbPath: at });
    assert.equal(plain.remoteUrl, null);
    plain.close();

    Object.assign(process.env, { HEARTH_AUTH: "tailscale", HEARTH_ORIGIN: ORIGIN, HEARTH_ALLOWED_LOGINS: ROBIN });
    const [local, other] = [await freePort(), await freePort()];
    process.env.HEARTH_REMOTE_LISTEN = `127.0.0.1:${busy}`;
    await assert.rejects(startServer({ port: local, dbPath: at }), (err: Error) => err instanceof AccessRefused && /HEARTH_REMOTE_LISTEN/.test(err.message) && !err.message.includes(String(busy)));
    assert.equal(await answers(local), false, "the entrance with no sign-in stayed open by itself");
    process.env.HEARTH_REMOTE_LISTEN = `127.0.0.1:${other}`;
    await assert.rejects(startServer({ port: busy, dbPath: at }), AccessRefused);
    assert.equal(await answers(other), false);

    const site = await startServer({ port: local, dbPath: at });
    try {
      assert.deepEqual([site.url, site.remoteUrl], [`http://127.0.0.1:${local}`, `http://127.0.0.1:${other}`]);
      assert.deepEqual([(await ask(other, "GET", "/api/month", SERVE)).status, (await ask(other, "GET", "/api/month", without(SERVE, "Tailscale-User-Login"))).status], [200, 403]);
      // A connection Serve isn't using is kept for longer than Serve keeps it, which is 90 seconds.
      assert.deepEqual([(await ask(other, "GET", "/api/month", SERVE)).headers["keep-alive"], (await ask(local, "GET", "/api/month", { Host: "127.0.0.1" })).headers["keep-alive"]], ["timeout=120", "timeout=5"]);
    } finally {
      site.close();
    }
    assert.deepEqual([await answers(local), await answers(other)], [false, false]);
  } finally {
    taken.close();
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

// ── In a browser ─────────────────────────────────────────────────────────────

const chromium = findChromium();
const skip = !chromium ? "no Chromium on this machine (HEARTH_TEST_CHROMIUM can name one)" : withoutTls();

test("through a proxy, in a real browser: the page works, a change is made, and another site open on the same device gets nothing", { skip }, async () => {
  const built = join(dir, "built");
  buildPage(built);
  const proxy = await standInForServe(dir);
  const { origin, passed } = proxy;
  const site = await serve(access({ origin }), { dbPath, web: built });
  proxy.passTo(Number(new URL(site.remoteUrl!).port));
  const page = await openPage(chromium!, [HOST, "evil.example"]);
  try {
    for (const topic of ["overview", "spending", "budgets", "transactions", "income", "accounts"]) {
      await page.cdp("Page.navigate", { url: "about:blank" });
      await page.cdp("Page.navigate", { url: `${origin}/#${topic}` });
      await page.until("!!document.querySelector('main h1, main h2')", topic);
    }
    assert.ok(passed.length > 8);
    assert.deepEqual(passed.filter((p) => p.status !== 200), []);
    // With the headers the browser itself puts on it.
    const post = (path: string, body: unknown) => page.run<[number, string]>(`fetch(${JSON.stringify(path)}, { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} }).then(async (r) => [r.status, await r.text()])`);
    assert.equal((await post("api/budgets", { category: "Groceries", monthly_cents: 45600 }))[0], 200);
    assert.equal((await post("api/sync", { apply: true }))[0], 200);

    // The same browser, so the same device and login, on a page of somebody else's.
    const before = everything();
    await page.cdp("Page.navigate", { url: `https://evil.example:${proxy.port}/` });
    await page.until("document.title === 'Another site'", "the other site");
    passed.length = 0;
    const got = await page.run<string[]>(`(async () => {
      const at = ${JSON.stringify(origin)}, body = '{"category":"Groceries","monthly_cents":100}', got = [];
      const ask = async (path, how) => { try { const r = await fetch(at + path, how); got.push(r.type + " " + (await r.text())); } catch { got.push("nothing"); } };
      await ask("/api/month", {});
      await ask("/api/month", { mode: "no-cors", credentials: "include" });
      await ask("/api/budgets", { method: "POST", headers: { "content-type": "application/json" }, body });
      await ask("/api/budgets", { method: "POST", mode: "no-cors", body });
      await ask("/api/month", { headers: { "tailscale-user-login": ${JSON.stringify(ROBIN)} } });
      return got;
    })()`);
    for (const answer of got) assert.ok(answer === "nothing" || answer === "opaque ", answer);
    await page.run(`(() => { const form = document.createElement("form"); form.method = "POST"; form.enctype = "text/plain"; form.action = ${JSON.stringify(`${origin}/api/budgets`)}; const input = document.createElement("input"); input.name = '{"category":"Groceries","monthly_cents":100,"x":"'; input.value = '"}'; form.append(input); document.body.append(form); form.submit(); })()`);
    // What the form opens is Hearth's refusal, for which the browser looks for an icon. That one is at Hearth's own address, and is let in.
    const theirs = () => passed.filter((one) => one.path !== "/favicon.ico");
    for (let i = 0; i < 100 && theirs().length < 6; i++) await new Promise((done) => setTimeout(done, 50));
    assert.deepEqual(theirs().map((one) => `${one.method} ${one.path}`), ["GET /api/month", "GET /api/month", "OPTIONS /api/budgets", "POST /api/budgets", "OPTIONS /api/month", "POST /api/budgets"]);
    for (const one of theirs()) assert.deepEqual([one.status, one.from], [403, "cross-site"], JSON.stringify(one));
    assert.equal(everything(), before);
  } finally {
    await page.close();
    site.close();
    proxy.close();
  }
});
