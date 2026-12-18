// fin and the MCP server refuse to run with Node options they weren't meant to have (src/guard.ts), and say so
// before anything is opened or made.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { refusal } from "../src/guard.ts";

const ROOT = resolve(import.meta.dirname, "..");
const QUIET = "--disable-warning=ExperimentalWarning";
const dir = mkdtempSync(join(tmpdir(), "hearth-guard-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const plain = { execArgv: [QUIET], env: {}, args: [] as string[], anyArgs: true };

test("fin runs as the wrapper starts it, and with its own options", () => {
  assert.equal(refusal("fin", { ...plain, execArgv: [] }), null);
  assert.equal(refusal("fin", plain), null);
  assert.equal(refusal("fin", { ...plain, env: { NODE_OPTIONS: "" } }), null);
  for (const args of [
    ["help"], ["-h"], ["--help"], ["init", "--fresh", "--force-new", "--dry-run", "--owner", "Sam"], ["backup", "--before"],
    ["sync", "--bootstrap", "--owner", "Sam", "--dry-run"], ["sync", "prune", "--older-than", "30", "--apply"], ["networth", "--as-of", "2026-01-31"],
    ["tax", "add", "--amount", "-50", "--notes", "-rent", "--notes=-ice-cream"], ["account", "add", "Checking", "--type", "checking"], ["income", "--gross=1000"],
    ["sync", "status", "--details"], ["recurring", "--invert"], ["-"],
  ]) assert.equal(refusal("fin", { ...plain, args }), null, args.join(" "));
});

test("fin refuses Node's options, wherever they are and however they are written", () => {
  for (const option of [
    "--eval", "--eval=process.exit()", "-e", "-p", "-pe", "-ep", "--print", "-r", "--require=x", "--import", "--import=data:text/javascript,1", "--loader", "--experimental-loader=x",
    "-i", "--interactive", "-c", "--check", "-C", "--conditions=x", "--input-type=module", "--inspect", "--inspect-brk=0", "--inspect-wait", "--debug-port=1",
    "--env-file=.env", "--env-file-if-exists=.env", "--watch", "--watch-path=x", "--run", "--test", "--test-only", "--allow-fs-read=*", "--permission",
    "--no-warnings", "--no-deprecation", "--max-old-space-size=1", "--v8-options", "--stack-size=1", "--title=x", "--snapshot-blob=x", "--build-snapshot",
    "--cpu-prof", "--heap-prof", "--heapsnapshot-signal=SIGUSR2", "--trace-warnings", "--preserve-symlinks", "--expose-gc", "--jitless", "--use-openssl-ca",
    "--tls-keylog=x", "--report-on-signal", "--report-uncaught-exception", "--redirect-warnings=x", "--unhandled-rejections=none", "--disable-warning=X",
    "--experimental-vm-modules", "--frozen-intrinsics", "--icu-data-dir=x", "--openssl-config=x", "--secure-heap=1", "--zero-fill-buffers",
    "--localstorage-file=x", "--network-family-autoselection", "--diagnostic-dir=x", "--enable-source-maps", "--abort-on-uncaught-exception",
  ]) {
    for (const args of [[option], ["help", option], ["account", "add", "x", "--type", "checking", option, "code"]]) {
      const why = refusal("fin", { ...plain, args });
      assert.ok(why?.startsWith("fin doesn't take Node's options, such as "), `${args.join(" ")}: ${why}`);
      assert.ok(why!.includes(option.split("=")[0]!) && !why!.includes("process.exit") && !why!.includes("data:"), why!);
    }
  }
});

test("fin refuses any Node option it was started with but the one, and NODE_OPTIONS", () => {
  for (const execArgv of [["--no-warnings"], [QUIET, "--import", "x"], ["--import=x", QUIET], [QUIET, QUIET.replace("Experimental", "Deprecation")], ["--inspect"], ["--disable-warning=ExperimentalWarning "]]) {
    assert.match(refusal("fin", { ...plain, execArgv }) ?? "", /^fin was started with Node options it doesn't take/);
  }
  for (const NODE_OPTIONS of ["--require x", " ", "--disable-warning=ExperimentalWarning"]) {
    assert.match(refusal("fin", { ...plain, env: { NODE_OPTIONS } }) ?? "", /^NODE_OPTIONS is set/);
  }
});

test("the MCP server takes no arguments at all", () => {
  assert.equal(refusal("the MCP server", { ...plain, anyArgs: false }), null);
  for (const args of [["x"], ["--help"], ["-e"], [""]]) assert.match(refusal("the MCP server", { ...plain, anyArgs: false, args }) ?? "", /^the MCP server takes no arguments/);
  assert.match(refusal("the MCP server", { ...plain, anyArgs: false, execArgv: ["--require=x"] }) ?? "", /^the MCP server was started with Node options/);
  assert.match(refusal("the MCP server", { ...plain, anyArgs: false, env: { NODE_OPTIONS: "--import=x" } }) ?? "", /^NODE_OPTIONS is set/);
});

/** Runs fin or the MCP server for real, with a database path that nothing should create. */
function started(file: "cli.ts" | "mcp.ts", node: string[], args: string[], env: Record<string, string> = {}) {
  const db = join(dir, `${file}-${Math.random().toString(36).slice(2)}`, "finance.db");
  const r = spawnSync(process.execPath, [...node, join(ROOT, "src", file), ...args], {
    cwd: dir, encoding: "utf8", timeout: 20_000, input: "",
    env: { PATH: process.env.PATH, HOME: dir, FIN_DB: db, ...env },
  });
  return { ...r, made: existsSync(join(db, "..")) };
}

test("a refused fin stops before it opens or makes anything, and says why on standard error", () => {
  const cases: [string[], string[], Record<string, string>, RegExp][] = [
    [[QUIET], ["path", "--eval", "1"], {}, /--eval/],
    [[QUIET], ["init", "-pe"], {}, /-pe/],
    [[QUIET], ["--import=x"], {}, /--import/],
    [[QUIET, "--no-warnings"], ["init"], {}, /started with Node options/],
    [[], ["init"], { NODE_OPTIONS: "--no-warnings" }, /NODE_OPTIONS is set/],
  ];
  for (const [node, args, env, says] of cases) {
    const r = started("cli.ts", node, args, env);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^Error: .*Nothing was done\.\n$/);
    assert.match(r.stderr, says);
    assert.equal(r.made, false, "nothing made");
  }
  const ok = started("cli.ts", [QUIET], ["init"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.made, true);
  const bare = started("cli.ts", [], ["help"]);
  assert.equal(bare.status, 0, bare.stderr);
});

test("a refused MCP server stops before it answers anything", () => {
  for (const [node, args, env] of [[[QUIET], ["x"], {}], [[QUIET, "--expose-gc"], [], {}], [[QUIET], [], { NODE_OPTIONS: "--no-warnings" }]] as [string[], string[], Record<string, string>][]) {
    const r = started("mcp.ts", node, args, env);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^Error: .*Nothing was done\.\n$/);
    assert.equal(r.made, false);
  }
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("mcp.ts")), []);
});
