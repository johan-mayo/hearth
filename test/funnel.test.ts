// The Funnel check at start: what `tailscale serve status --json` says, judged, and the checks Hearth makes once it is
// answering, with a stand-in `tailscale` handed over by its path. Nothing here runs the real tailscale or changes
// anything of Tailscale's. Made-up names only.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { SERVE_NOTHING, SERVE_OK, TAILSCALE, judgeServe } from "../src/funnel.ts";
import { afterStart, serve } from "../src/server.ts";
import { access } from "./helpers/remote.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-funnel-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const AT = { local: 4780, remote: 4788 };
const NAME = "box.example.ts.net";
const web = (port: number, handlers: Record<string, unknown>) => ({ [`${NAME}:${port}`]: { Handlers: handlers } });
const TO_HEARTH = { TCP: { "443": { HTTPS: true } }, Web: web(443, { "/": { Proxy: "http://127.0.0.1:4788" } }) };
const judged = (config: unknown) => judgeServe(typeof config === "string" ? config : JSON.stringify(config), AT);
const texts = (config: unknown) => judged(config).map((s) => s.text);

const FUNNEL = /^WARNING: Tailscale Funnel is on \(port (\d+(, \d+)*)\)\. Anyone on the internet/;
const LOCAL = /^WARNING: Tailscale Serve passes requests on to Hearth's local entrance \(port 4780\), which has no sign-in\. That is from port (\d+(, \d+)*)\./;
const OTHER = /^Tailscale Serve also passes requests on to something other than Hearth's remote entrance \(port 4788\), from port (\d+(, \d+)*)\./;
const COULDNT = /^Couldn't check Tailscale Serve and Funnel: (.*)\. Check with `tailscale serve status`: Funnel must be off\.$/;

test("Serve to the remote entrance only, with Funnel off, is said to be so, and quietly", () => {
  for (const proxy of ["http://127.0.0.1:4788", "http://localhost:4788", "http://[::1]:4788", "http://127.0.0.1:4788/", "127.0.0.1:4788"]) {
    assert.deepEqual(judged({ ...TO_HEARTH, Web: web(443, { "/": { Proxy: proxy } }) }), [{ warn: false, text: SERVE_OK }], proxy);
  }
  // Funnel switched off for an address is still off.
  assert.deepEqual(texts({ ...TO_HEARTH, AllowFunnel: { [`${NAME}:443`]: false } }), [SERVE_OK]);
  // Nothing set up yet, however Tailscale says so.
  for (const nothing of ["{}", "null", "{}\n", { TCP: {}, Web: {} }]) assert.deepEqual(judged(nothing), [{ warn: false, text: SERVE_NOTHING }]);
});

test("Funnel on, for any address, in the background or in a session of its own, is a loud warning that names the port only", () => {
  const on = judged({ ...TO_HEARTH, AllowFunnel: { [`${NAME}:443`]: true } });
  assert.equal(on.length, 1);
  assert.equal(on[0]!.warn, true);
  assert.equal(FUNNEL.exec(on[0]!.text)?.[1], "443");
  // On for another port, which passes on to something else as well.
  const elsewhere = judged({ ...TO_HEARTH, Web: { ...TO_HEARTH.Web, ...web(8443, { "/": { Proxy: "http://127.0.0.1:3000" } }) }, AllowFunnel: { [`${NAME}:8443`]: true, [`${NAME}:443`]: false } });
  assert.deepEqual(elsewhere.map((s) => [s.warn, FUNNEL.exec(s.text)?.[1] ?? OTHER.exec(s.text)?.[1]]), [[true, "8443"], [true, "8443"]]);
  // In a foreground session (`tailscale funnel 4788` left running in a terminal).
  const session = judged({ Foreground: { "abc123": { ...TO_HEARTH, AllowFunnel: { [`${NAME}:443`]: true } } } });
  assert.equal(FUNNEL.exec(session[0]!.text)?.[1], "443");
  // Two ports at once.
  assert.equal(FUNNEL.exec(texts({ AllowFunnel: { [`${NAME}:10000`]: true, [`${NAME}:443`]: true } })[0]!)?.[1], "443, 10000");
  // Never the machine's name: it is in a public log, and can hold a person's name.
  for (const s of [...on, ...elsewhere, ...session]) assert.ok(!s.text.includes("example"), s.text);
});

test("Serve pointed anywhere but the remote entrance is a warning, and at the local entrance a loud one", () => {
  // The local entrance has no sign-in: through Serve, the whole tailnet would be in without one.
  for (const config of [
    { Web: web(443, { "/": { Proxy: "http://127.0.0.1:4780" } }) },
    { Web: web(443, { "/": { Proxy: "http://localhost:4780/" } }) },
    { TCP: { "443": { TCPForward: "127.0.0.1:4780" } } },
  ]) {
    const said = judged(config);
    assert.deepEqual([said[0]!.warn, LOCAL.exec(said[0]!.text)?.[1], said.at(-1)!.text], [true, "443", "Funnel is off."], JSON.stringify(config));
  }
  // Through a Serve service as well. Whether Funnel reaches a service can't be seen in the answer, so it is never said to be off.
  const service = judged({ Services: { "svc:hearth": { Web: web(443, { "/": { Proxy: "http://127.0.0.1:4780" } }) } } });
  assert.deepEqual([LOCAL.exec(service[0]!.text)?.[1], COULDNT.exec(service[1]!.text)?.[1], service.length], ["443", "Serve has services of its own, and whether Funnel reaches them can't be seen in its answer", 2]);
  // Something else: another program, a folder, a text, a redirect, another machine, HTTPS, a raw forward even to 4788 (it carries no login).
  for (const handler of [{ Proxy: "http://127.0.0.1:3000" }, { Path: "/srv/files" }, { Text: "hello" }, { Redirect: "https://example.org" }, { Proxy: "http://192.0.2.7:4788" }, { Proxy: "https+insecure://127.0.0.1:4788" }, { Proxy: "http://127.0.0.1:4788/hearth" }]) {
    const said = judged({ ...TO_HEARTH, Web: { ...TO_HEARTH.Web, ...web(8443, { "/": handler }) } });
    assert.deepEqual([said[0]!.warn, OTHER.exec(said[0]!.text)?.[1], said.length], [true, "8443", 2], JSON.stringify(handler));
    assert.ok(!said[0]!.text.includes("srv") && !said[0]!.text.includes("example"));
  }
  assert.equal(OTHER.exec(texts({ TCP: { "5432": { TCPForward: "127.0.0.1:4788" } } })[0]!)?.[1], "5432");
});

test("an answer that can't be read is said to be unreadable, never taken for Funnel being off", () => {
  for (const out of ["", "not json", "[]", "\"{}\"", "1", JSON.stringify({ AllowFunnel: { [`${NAME}:443`]: "yes" } }), JSON.stringify({ AllowFunnel: [] }), JSON.stringify({ Web: [] }),
    JSON.stringify({ Web: { [`${NAME}:443`]: { Handlers: [] } } }), JSON.stringify({ TCP: { "443": { TCPForward: 4780 } } }), JSON.stringify({ Foreground: { a: "x" } }),
    JSON.stringify({ Foreground: { a: { Foreground: { b: { AllowFunnel: { [`${NAME}:443`]: true } } } } } })]) {
    const said = judged(out);
    assert.deepEqual([said.length, said[0]!.warn, COULDNT.exec(said[0]!.text)?.[1]], [1, true, "its answer couldn't be read"], out);
  }
});

// ── Once Hearth is answering ─────────────────────────────────────────────────

const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => done(port)); });
});

/** A stand-in for tailscale at a path of its own, which writes down each time it is run, and with what. */
function standIn(script: string) {
  const bin = mkdtempSync(join(dir, "bin-"));
  const ran = join(bin, "ran");
  writeFileSync(join(bin, "tailscale"), `#!/bin/sh\necho "$$ $*" >> '${ran}'\n${script}\n`);
  chmodSync(join(bin, "tailscale"), 0o700);
  return { path: join(bin, "tailscale"), calls: () => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []) };
}

/** Hearth's two entrances, answering, then the checks it makes after start, with what they said and when. */
async function checked(script: ((remote: number) => string) | null, tailscale = true) {
  const server = await serve(access(), { dbPath: join(mkdtempSync(join(dir, "db-")), "fin.db") });
  const fake = script === null ? { path: join(dir, "no-such-tailscale"), calls: () => [] } : standIn(script(Number(new URL(server.remoteUrl!).port)));
  const lines: { warn: boolean; text: string; ms: number }[] = [];
  const at = performance.now();
  const note = (warn: boolean) => (text: string) => lines.push({ warn, text, ms: performance.now() - at });
  try {
    await afterStart({ url: server.url, remoteUrl: server.remoteUrl, tailscale }, { say: { log: note(false), error: note(true) }, onlyHere: async () => [], tailscale: fake.path });
  } finally {
    server.close();
  }
  return { lines, calls: fake.calls(), took: performance.now() - at };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("in tailscale mode, Hearth asks Tailscale once, by its full path, and says what it found within 3 seconds, whatever Tailscale does", async () => {
  assert.equal(TAILSCALE, "/usr/bin/tailscale");
  const config = (extra: object) => (remote: number) => `printf '%s' '${JSON.stringify({ TCP: { "443": { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${remote}` } } } }, ...extra })}'`;
  const plain = (script: string) => () => script;
  const cases: [string, ((remote: number) => string) | null, boolean, RegExp][] = [
    ["off", config({}), false, new RegExp(`^${SERVE_OK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)],
    ["on", config({ AllowFunnel: { [`${NAME}:443`]: true } }), true, /^WARNING: Tailscale Funnel is on \(port 443\)\./],
    ["nothing yet", plain("printf '{}\\n'"), false, /^Tailscale Serve isn't passing anything to Hearth's remote entrance yet/],
    ["unreadable", plain("printf 'Serve is on\\n'"), true, /^Couldn't check Tailscale Serve and Funnel: its answer couldn't be read\./],
    // As Hearth's own user, which is never made Tailscale's operator, Tailscale may refuse to say.
    ["not allowed", plain("echo 'Access denied: serve config denied' >&2; exit 1"), true, /^Couldn't check Tailscale Serve and Funnel: it ended with an error/],
    ["missing", null, true, /^Couldn't check Tailscale Serve and Funnel: \/.*no-such-tailscale isn't there\./],
    ["slow", plain("trap '' TERM\nexec sleep 30"), true, /^Couldn't check Tailscale Serve and Funnel: it didn't answer within 2 seconds\./],
  ];
  for (const [name, script, warn, expected] of cases) {
    const run = await checked(script);
    assert.equal(run.lines.length, 1, `${name}: ${JSON.stringify(run.lines)}`);
    const [line] = run.lines;
    assert.match(line!.text, expected, name);
    assert.equal(line!.warn, warn, name);
    assert.ok(line!.ms < 3_000, `${name}: said after ${line!.ms} ms`);
    if (script !== null) assert.deepEqual(run.calls.map((c) => c.replace(/^\d+ /, "")), ["serve status --json"], name);
    // What Tailscale wrote to its error output isn't repeated, and no names are.
    assert.ok(!line!.text.includes("denied") && !line!.text.includes("example"), name);
    if (name === "slow") {
      assert.ok(line!.ms >= 1_900, `slow: said after ${line!.ms} ms`);
      assert.ok(!alive(Number(run.calls[0]!.split(" ")[0])), "the slow tailscale is still running");
    }
  }
});

test("without a sign-in, Hearth doesn't ask Tailscale anything", async () => {
  const run = await checked(() => "printf '{}'", false);
  assert.deepEqual([run.calls, run.lines], [[], []]);
});

test("a check that fails outright is said to have failed, and takes nothing down", async () => {
  const lines: string[] = [];
  const say = { log: (t: string) => lines.push(t), error: (t: string) => lines.push(t) };
  await afterStart({ url: "http://127.0.0.1:4780", remoteUrl: "http://127.0.0.1:4788", tailscale: true }, {
    say, onlyHere: () => Promise.reject(new Error("boom")), serve: () => Promise.reject(new Error("boom")),
  });
  assert.deepEqual(lines.sort(), [
    "Couldn't finish checking Tailscale Serve and Funnel. Check with `tailscale serve status`: Funnel must be off.",
    "Couldn't finish checking that Hearth answers on no other address of this computer.",
  ]);
});

test("started for real, Hearth says it is running before either check, and the checks say what they found", async () => {
  const home = mkdtempSync(join(dir, "home-"));
  mkdirSync(join(home, "data"));
  const remote = await freePort();
  const child: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", resolve(import.meta.dirname, "../src/server.ts")], {
    env: {
      PATH: "/usr/bin:/bin", HOME: home, FIN_DB: join(home, "data", "fin.db"), PORT: "0", HOST: "127.0.0.1",
      HEARTH_AUTH: "tailscale", HEARTH_ORIGIN: "https://box.example.ts.net", HEARTH_ALLOWED_LOGINS: "robin@example.org", HEARTH_REMOTE_LISTEN: `127.0.0.1:${remote}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout!.on("data", (d) => { out += d; });
  child.stderr!.on("data", (d) => { err += d; });
  const ended = new Promise((done) => child.once("exit", done));
  try {
    const deadline = performance.now() + 8_000;
    // With no /usr/bin/tailscale here, the Funnel check says it couldn't. Where there is one, it isn't run by this test.
    const real = existsSync(TAILSCALE);
    while (!(/other addresses/.test(out + err) && (real || /Tailscale Serve and Funnel/.test(err))) && child.exitCode === null && performance.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.match(out, /^Home finance running at http:\/\/127\.0\.0\.1:\d+\nOther devices sign in through Tailscale Serve/);
    assert.match(out + err, /(Not answering on|answers on) .*other address/);
    if (!real) assert.match(err, /^Couldn't check Tailscale Serve and Funnel: \/usr\/bin\/tailscale isn't there\./m);
  } finally {
    child.kill("SIGTERM");
    await ended;
  }
});
