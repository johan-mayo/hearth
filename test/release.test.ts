// A release (scripts/release.ts) and the samples for running it (deploy/): what the service runs can't be changed
// from the development folder, an upgrade and a roll back each take one switch, and fin and the MCP server reach
// the release only as the samples say. Everything happens in temporary folders, from a temporary git repository
// made of this one's files; every server is on 127.0.0.1 and is stopped.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DatabaseSync } from "node:sqlite";
import { build, current, install, list, switchTo } from "../scripts/release.ts";
import { SCHEMA_VERSION, SchemaNewer, openCurrent, openDb } from "../src/db.ts";

const ROOT = resolve(import.meta.dirname, "..");
const QUIET = "--disable-warning=ExperimentalWarning";
const dir = mkdtempSync(join(tmpdir(), "hearth-release-"));
const repo = join(dir, "repo");
const prefix = join(dir, "opt");
const data = join(dir, "data");
const running: ChildProcess[] = [];
after(() => {
  for (const child of running) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Release Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const edit = (file: string, from: string, to: string) => {
  const text = readFileSync(join(repo, file), "utf8");
  assert.ok(text.includes(from), `${file} has ${from}`);
  writeFileSync(join(repo, file), text.replace(from, to));
};

/** Every path under `root`, as `walk` in the script has them. */
function every(root: string, at = ""): string[] {
  return readdirSync(join(root, at)).sort().flatMap((name) => {
    const rel = at ? `${at}/${name}` : name;
    return lstatSync(join(root, rel)).isDirectory() ? [rel, ...every(root, rel)] : [rel];
  });
}

/** Starts the server of the release `current` points at, as the service would, and gives its address and first line. */
async function started(): Promise<{ url: string; line: string; stop: () => void }> {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [QUIET, join(prefix, "current", "src", "server.ts")], {
    cwd: "/", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: dir, FIN_DB: join(data, "finance.db"), PORT: "0" },
  });
  running.push(child);
  let out = "", err = "";
  child.stderr!.on("data", (chunk) => { err += chunk; });
  const line = await new Promise<string>((done, fail) => {
    child.stdout!.on("data", (chunk) => {
      out += chunk;
      const first = out.split("\n");
      if (first.length > 1) done(first[0]!);
    });
    child.on("exit", (code) => fail(new Error(`the server stopped (${code}): ${err}`)));
  });
  const url = /(http:\/\/127\.0\.0\.1:\d+)/.exec(line)![1]!;
  return { url, line, stop: () => child.kill("SIGKILL") };
}

/** Starts the current release's server where it should refuse to start: what it says, and how it ends. */
function refusedStart(): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [QUIET, join(prefix, "current", "src", "server.ts")], {
    cwd: "/", encoding: "utf8", timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: dir, FIN_DB: join(data, "finance.db"), PORT: "0" },
  });
}

/** The current release's fin, on this test's database. */
const fin = (...args: string[]) => spawnSync(process.execPath, [QUIET, join(prefix, "current", "src", "cli.ts"), ...args], {
  cwd: "/", encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, HOME: dir, FIN_DB: join(data, "finance.db") },
});

/** What the running release answers: the marker in its page, and whether its API works. */
async function serving(): Promise<{ marker: string; line: string }> {
  const server = await started();
  try {
    const page = await (await fetch(server.url + "/")).text();
    const month = await fetch(server.url + "/api/month");
    assert.equal(month.status, 200);
    const marker = /<meta name="release-test" content="(\w+)"/.exec(page)?.[1] ?? "none";
    return { marker, line: server.line };
  } finally {
    server.stop();
  }
}

let commitA = "", commitB = "";
before(() => {
  mkdirSync(repo);
  // This repository's files as they are, committed or not, so that what is tested is what is here.
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const file of files) {
    if (!existsSync(join(ROOT, file))) continue;
    mkdirSync(join(repo, file, ".."), { recursive: true });
    cpSync(join(ROOT, file), join(repo, file));
  }
  edit("web/index.html", "<title>Hearth</title>", `<title>Hearth</title>\n    <meta name="release-test" content="A" />`);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "A");
  git("tag", "v9.0.0");
  commitA = git("rev-parse", "HEAD");
  mkdirSync(prefix, { mode: 0o755 });
  chmodSync(prefix, 0o755);
});

test("a release has what the app runs and nothing else: no links, no development tools, nothing naming where it was built", () => {
  const out = join(dir, "built-a");
  // Under a tight umask, so that the modes below are the release's own doing.
  const umask = process.umask(0o077);
  let info;
  try {
    info = build({ ref: "v9.0.0", out, repo, now: new Date("2026-12-17T08:00:00Z") });
  } finally {
    process.umask(umask);
  }
  assert.deepEqual(info, { version: "v9.0.0", commit: commitA, tagged: true, built_at: "2026-12-17T08:00:00.000Z" });
  assert.deepEqual(JSON.parse(readFileSync(join(out, "RELEASE.json"), "utf8")), info);
  assert.deepEqual(readdirSync(out).sort(), ["LICENSE", "README.md", "RELEASE.json", "node_modules", "package.json", "src", "web"]);
  assert.deepEqual(readdirSync(join(out, "web")), ["dist"]);
  assert.ok(existsSync(join(out, "web/dist/index.html")) && existsSync(join(out, "src/server.ts")) && existsSync(join(out, "node_modules/@modelcontextprotocol/sdk/package.json")));
  const paths = every(out);
  for (const rel of paths) {
    const stat = lstatSync(join(out, rel));
    assert.ok(stat.isFile() || stat.isDirectory(), `${rel} is a plain file or folder`);
    assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o755 : 0o644, rel);
    assert.ok(!/(^|\/)(\.bin|\.pnpm|\.modules\.yaml)$/.test(rel), rel);
  }
  for (const gone of ["typescript", "vite", "@types/node", "react"]) assert.equal(existsSync(join(out, "node_modules", gone)), false, `${gone} is a development tool`);
  for (const rel of paths.filter((p) => lstatSync(join(out, p)).isFile())) {
    const bytes = readFileSync(join(out, rel));
    for (const where of [dir, repo, ".hearth-build-", ROOT]) assert.equal(bytes.includes(where), false, `${rel} names ${where}`);
  }
  // Built beside where it went, and nothing left there but the release.
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".hearth-build-")), []);
});

test("it is built from the commit, not the folder: what isn't committed doesn't go in, and a commit without a tag needs saying so", () => {
  writeFileSync(join(repo, "src", "uncommitted.ts"), "export {};\n");
  edit("src/server.ts", "Home finance running at", "Home finance (uncommitted) running at");
  try {
    git("commit", "-q", "--allow-empty", "-m", "untagged");
    assert.throws(() => build({ ref: "HEAD", out: join(dir, "untagged"), repo }), /HEAD has no tag. Tag the commit to release, or give --untagged/);
    const untagged = build({ ref: "HEAD", out: join(dir, "untagged"), repo, untagged: true });
    assert.equal(untagged.version, `0.1.0-${git("rev-parse", "HEAD").slice(0, 12)}`);
    assert.equal(untagged.tagged, false);
    assert.equal(existsSync(join(dir, "untagged", "src", "uncommitted.ts")), false);
    assert.equal(readFileSync(join(dir, "untagged", "src", "server.ts"), "utf8").includes("(uncommitted)"), false);
    assert.throws(() => build({ ref: "v9.0.0", out: join(dir, "untagged"), repo }), /is already there/);
    assert.throws(() => build({ ref: "no-such-thing", out: join(dir, "y"), repo }));
    assert.throws(() => build({ ref: "v9.0.0", out: join(dir, "z"), repo, uid: 0 }), /^Error: Build as yourself, not as root or under sudo/);
    assert.throws(() => build({ ref: "v9.0.0", out: join(dir, "nowhere", "z"), repo }), /nowhere isn't there/);
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".hearth-build-")), [], "a failed build leaves nothing");
    assert.equal(existsSync(join(dir, "y")), false);
  } finally {
    rmSync(join(repo, "src", "uncommitted.ts"));
    git("checkout", "-q", "--", "src/server.ts");
    git("reset", "-q", "--hard", "v9.0.0");
  }
});

test("installed, switched to and served; then nothing done in the development folder changes what is served", async () => {
  assert.equal(install({ built: join(dir, "built-a"), prefix }).version, "v9.0.0");
  assert.equal(current(prefix), undefined);
  assert.deepEqual(switchTo({ version: "v9.0.0", prefix }), { from: undefined, to: "v9.0.0" });
  assert.equal(lstatSync(join(prefix, "current")).isSymbolicLink(), true);
  const a = await serving();
  assert.equal(a.marker, "A");
  assert.match(a.line, /^Home finance running at http:\/\/127\.0\.0\.1:\d+$/);

  // Development carries on: another branch, edited code, a new commit and tag, a build of the page in the folder.
  git("checkout", "-q", "-b", "next");
  edit("web/index.html", `content="A"`, `content="B"`);
  edit("src/server.ts", "Home finance running at", "Home finance (B) running at");
  // B changes the database too, as an upgrade can: one migration more than A knows.
  edit("src/db.ts", "  `,\n];\n", "  `,\n  `CREATE TABLE release_test (id INTEGER PRIMARY KEY)`,\n];\n");
  git("commit", "-q", "-am", "B");
  git("tag", "v9.1.0");
  commitB = git("rev-parse", "HEAD");
  mkdirSync(join(repo, "web", "dist"), { recursive: true });
  writeFileSync(join(repo, "web", "dist", "index.html"), `<meta name="release-test" content="DEV">`);
  edit("src/server.ts", "Home finance (B) running at", "Home finance (DEV) running at");

  const still = await serving();
  assert.deepEqual([still.marker, still.line.startsWith("Home finance running at")], ["A", true]);
  // The release is the one that was installed, file for file.
  assert.equal(readFileSync(join(prefix, "v9.0.0", "web/dist/index.html"), "utf8"), readFileSync(join(dir, "built-a", "web/dist/index.html"), "utf8"));
});

test("an upgrade is back up, install, switch, restart; a roll back over a new schema won't run until the backup is put back", async () => {
  const built = join(dir, "built-b");
  assert.equal(build({ ref: "v9.1.0", out: built, repo }).commit, commitB);
  install({ built, prefix });
  assert.equal((await serving()).marker, "A", "installing alone changes nothing");
  const before = fin("backup", "--before");
  assert.equal(before.status, 0, before.stderr);
  const kept = readdirSync(join(data, "backups")).find((name) => name.endsWith("-before.db"))!;
  const versionOf = (file: string) => Number(/Schema version (\d+)/.exec(fin("backup", "drill", file).stdout)?.[1]);
  const a = versionOf(join(data, "backups", kept));
  assert.deepEqual(switchTo({ version: "v9.1.0", prefix }), { from: "v9.0.0", to: "v9.1.0" });
  const b = await serving();
  assert.deepEqual([b.marker, b.line.startsWith("Home finance (B) running at")], ["B", true]);
  assert.deepEqual(list(prefix).map((r) => [r.version, r.current]), [["v9.0.0", false], ["v9.1.0", true]]);

  assert.throws(() => install({ built, prefix }), /v9\.1\.0 is already installed .* never changed/);
  assert.throws(() => install({ built: join(dir, "built-a"), prefix }), /v9\.0\.0 is already installed/);

  // B brought the database up to its schema: one more than A's.
  assert.equal(versionOf(join(data, "finance.db")), a + 1);

  assert.deepEqual(switchTo({ version: "v9.0.0", prefix }), { from: "v9.1.0", to: "v9.0.0" });
  const bytes = readFileSync(join(data, "finance.db"));
  const refused = refusedStart();
  assert.equal(refused.status, 3, refused.stderr);
  assert.equal(refused.stdout, "");
  assert.equal(refused.stderr, `This database has schema version ${a + 1}, and this Hearth knows only up to ${a}: a later release changed it. Nothing was changed. Run that release, or put back the backup made before it (docs/self-hosting.md, "Upgrading, and going back").\n`);
  const used = fin("networth");
  assert.equal(used.status, 1);
  assert.match(used.stderr, /^Error: This database has schema version \d+, and this Hearth knows only up to \d+/);
  assert.match(fin("backup", "drill", join(data, "finance.db")).stderr, /made by a later release of Hearth .* Nothing was restored/);
  assert.equal(fin("backup").status, 0, "A can still back it up");
  assert.deepEqual(readFileSync(join(data, "finance.db")), bytes, "and nothing changed it");

  // Put back as the README says: the --before backup, 0600, with nothing beside it.
  assert.equal(existsSync(join(data, "finance.db-journal")), false);
  cpSync(join(data, "backups", kept), join(data, "finance.db"));
  chmodSync(join(data, "finance.db"), 0o600);
  const back = await serving();
  assert.deepEqual([back.marker, back.line.startsWith("Home finance running at")], ["A", true]);
  assert.equal(versionOf(join(data, "finance.db")), a);
  assert.deepEqual(readdirSync(prefix).sort(), ["current", "v9.0.0", "v9.1.0"]);
});

test("install and switch refuse a prefix others could change, a release with a link in it, and anything not installed", () => {
  const built = join(dir, "built-a");
  const loose = join(dir, "loose");
  mkdirSync(loose);
  chmodSync(loose, 0o775);
  assert.throws(() => install({ built, prefix: loose }), /Others can write to .*loose. Make it 0755/);
  chmodSync(loose, 0o755);
  const linked = join(dir, "linked");
  symlinkSync(loose, linked);
  assert.throws(() => install({ built, prefix: linked }), /linked is not a plain folder/);
  assert.throws(() => install({ built, prefix: join(dir, "nowhere") }), /isn't there/);
  const open = join(dir, "open");
  mkdirSync(join(open, "inside"), { recursive: true });
  chmodSync(join(open, "inside"), 0o755);
  chmodSync(open, 0o777);
  assert.throws(() => install({ built, prefix: join(open, "inside") }), /Others can write to .*open, above/);
  chmodSync(open, 0o1777);
  assert.equal(install({ built, prefix: join(open, "inside") }).version, "v9.0.0", "a folder like /tmp above is fine");
  chmodSync(open, 0o755);

  // Installed, it is 0755 and 0644 whatever the built copy was.
  const lax = join(dir, "lax");
  cpSync(built, lax, { recursive: true });
  chmodSync(join(lax, "src", "server.ts"), 0o666);
  chmodSync(join(lax, "src"), 0o777);
  chmodSync(join(lax, "RELEASE.json"), 0o600);
  const strict = join(dir, "strict");
  mkdirSync(strict, { mode: 0o755 });
  chmodSync(strict, 0o755);
  install({ built: lax, prefix: strict });
  for (const rel of every(join(strict, "v9.0.0"))) assert.equal(lstatSync(join(strict, "v9.0.0", rel)).mode & 0o777, lstatSync(join(strict, "v9.0.0", rel)).isDirectory() ? 0o755 : 0o644, rel);
  assert.equal(lstatSync(join(strict, "v9.0.0")).mode & 0o777, 0o755);

  // A release with a link in it is refused whole, and leaves nothing behind.
  const tampered = join(dir, "tampered");
  cpSync(built, tampered, { recursive: true });
  renameSync(join(tampered, "RELEASE.json"), join(tampered, "info.json"));
  writeFileSync(join(tampered, "RELEASE.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(tampered, "info.json"), "utf8")), version: "v9.9.9" }));
  symlinkSync("/etc/passwd", join(tampered, "src", "link.ts"));
  assert.throws(() => install({ built: tampered, prefix: loose }), /src\/link\.ts, which is not a plain file or folder/);
  assert.deepEqual(readdirSync(loose), []);
  writeFileSync(join(tampered, "RELEASE.json"), JSON.stringify({ version: "../x" }));
  assert.throws(() => install({ built: tampered, prefix: loose }), /without a usable version/);
  assert.throws(() => install({ built: join(dir, "repo"), prefix: loose }), /is not a release/);

  for (const version of ["v1.0.0", "../v9.0.0", "current", ".", ""]) assert.throws(() => switchTo({ version, prefix }), /isn't installed|not a release's name/, version);
  assert.equal(current(prefix), "v9.0.0");
  const real = join(dir, "real-current");
  mkdirSync(join(real, "v9.0.0"), { recursive: true });
  chmodSync(real, 0o755);
  cpSync(join(built, "RELEASE.json"), join(real, "v9.0.0", "RELEASE.json"));
  mkdirSync(join(real, "current"));
  assert.throws(() => switchTo({ version: "v9.0.0", prefix: real }), /current is not a link/);
  assert.deepEqual(readdirSync(real).sort(), ["current", "v9.0.0"]);
});

/** A sample from deploy/, with its fixed paths moved into this test's folders. */
function sample(name: string, db: string): string {
  const text = readFileSync(join(ROOT, "deploy", name), "utf8");
  const absolute = new Set(text.split("\n").filter((l) => !l.startsWith("#")).join("\n").match(/\/[\w./-]*/g));
  assert.deepEqual([...absolute].sort(), ["/", "/bin", "/opt/hearth/current/src/" + (name.startsWith("fin") ? "cli.ts" : "mcp.ts"), "/usr/bin", "/usr/bin/env", "/usr/bin/node", "/var/lib/hearth/finance.db"].sort(), name);
  const moved = text.replaceAll("/opt/hearth/current", join(prefix, "current")).replaceAll("/var/lib/hearth/finance.db", db).replaceAll("/usr/bin/node", process.execPath);
  const file = join(dir, name);
  writeFileSync(file, moved);
  return file;
}

test("what sudo runs for fin hands every argument to fin, none to Node, and nothing of the caller's environment", () => {
  const db = join(data, "finance.db");
  const script = sample("fin-as-hearth", db);
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync("/bin/sh", [script, ...args], { cwd: dir, encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, ...env } });
  const path = run(["path"], { NODE_OPTIONS: "--require /nonexistent.js", FIN_DB: "/elsewhere.db", HEARTH_AUTH: "x" });
  assert.deepEqual([path.status, path.stdout, path.stderr], [0, `${db}\n`, ""]);
  for (const args of [["-e", "console.log('ran')"], ["--import=data:text/javascript,console.log('ran')"], ["help", "-p", "1"], ["--require", "/nonexistent.js"]]) {
    const r = run(args);
    assert.equal(r.status, 1, args.join(" "));
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^Error: fin doesn't take Node's options/);
  }
  const help = run([]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^fin — /);
});

test("what sudo runs for MCP is the release's MCP server, with no arguments", async () => {
  const script = sample("mcp-as-hearth", join(data, "finance.db"));
  const client = new Client({ name: "release-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: "/bin/sh", args: [script], env: { PATH: process.env.PATH!, NODE_OPTIONS: "--require /nonexistent.js" }, stderr: "pipe" }));
  try {
    assert.ok((await client.listTools()).tools.some((t) => t.name === "query"));
  } finally {
    await client.close();
  }
  const r = spawnSync("/bin/sh", [script, "--inspect"], { encoding: "utf8", input: "", timeout: 20_000 });
  assert.equal(r.status, 0, "the script takes no arguments: what it is given goes nowhere");
});

test("the samples agree: sudo allows the two fixed scripts and nothing else, and the units run the release as Hearth's user, limited", () => {
  const read = (name: string) => readFileSync(join(ROOT, "deploy", name), "utf8");
  const lines = (name: string) => read(name).split("\n").filter((l) => l.trim() && !l.startsWith("#"));
  assert.deepEqual(lines("fin"), ["exec /usr/bin/sudo -n -u hearth -- /usr/local/libexec/hearth/fin-as-hearth \"$@\""]);
  assert.deepEqual(lines("hearth-mcp"), ["exec /usr/bin/sudo -n -u hearth -- /usr/local/libexec/hearth/mcp-as-hearth"]);
  for (const name of ["fin", "hearth-mcp", "fin-as-hearth", "mcp-as-hearth"]) {
    assert.ok(read(name).startsWith("#!/bin/sh\n"), name);
    assert.equal(lstatSync(join(ROOT, "deploy", name)).mode & 0o111, 0o111, `${name} can be run`);
  }
  for (const name of ["fin-as-hearth", "mcp-as-hearth"]) {
    assert.deepEqual(lines(name).slice(0, 4), ["set -eu", "umask 077", "cd / || exit 1", "exec /usr/bin/env -i FIN_DB=/var/lib/hearth/finance.db PATH=/usr/bin:/bin LANG=C.UTF-8 \\"], name);
    assert.equal(lines(name)[4]!.trim(), `/usr/bin/node ${QUIET} /opt/hearth/current/src/${name.startsWith("fin") ? "cli.ts \"$@\"" : "mcp.ts"}`);
    assert.equal(lines(name).length, 5);
  }

  const sudoers = lines("hearth.sudoers");
  assert.deepEqual(sudoers, [
    `Cmnd_Alias HEARTH_CMDS = /usr/local/libexec/hearth/fin-as-hearth, /usr/local/libexec/hearth/mcp-as-hearth ""`,
    `Defaults!HEARTH_CMDS env_reset, !setenv, secure_path="/usr/bin:/bin", umask=0077, runcwd=/`,
    `OWNER ALL = (hearth : hearth) NOPASSWD: HEARTH_CMDS`,
  ]);
  assert.doesNotMatch(sudoers.join("\n"), /\*|SETENV:|node|env_keep|ALL\s*$/);

  const unit = (name: string) => Object.fromEntries(lines(name).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const hardening = {
    NoNewPrivileges: "yes", CapabilityBoundingSet: "", ProtectSystem: "strict", ProtectHome: "yes", ReadWritePaths: "/var/lib/hearth", PrivateTmp: "yes", PrivateDevices: "yes",
    ProtectKernelTunables: "yes", ProtectKernelModules: "yes", ProtectKernelLogs: "yes", ProtectControlGroups: "yes", RestrictNamespaces: "yes", LockPersonality: "yes",
    RestrictSUIDSGID: "yes", RestrictRealtime: "yes", SystemCallFilter: "@system-service", MemoryMax: "1G", UMask: "0077", User: "hearth", Group: "hearth",
    Environment: "FIN_DB=/var/lib/hearth/finance.db PATH=/usr/bin:/bin", WorkingDirectory: "/",
  };
  const service = unit("hearth.service"), backup = unit("hearth-backup.service");
  for (const [name, u] of [["hearth.service", service], ["hearth-backup.service", backup]] as const) {
    for (const [key, value] of Object.entries(hardening)) assert.equal(u[key], value, `${name} ${key}`);
    for (const never of ["MemoryDenyWriteExecute", "ProcSubset", "AmbientCapabilities", "DynamicUser", "SupplementaryGroups"]) assert.equal(u[never], undefined, `${name} has no ${never}`);
  }
  assert.equal(service.ExecStart, `/usr/bin/node ${QUIET} /opt/hearth/current/src/server.ts`);
  assert.equal(backup.ExecStart, `/usr/bin/node ${QUIET} /opt/hearth/current/src/cli.ts backup`);
  assert.equal(service.RestrictAddressFamilies, "AF_INET AF_INET6 AF_UNIX");
  assert.equal(backup.RestrictAddressFamilies, "AF_UNIX");
  assert.deepEqual([service.StateDirectory, service.StateDirectoryMode, service.EnvironmentFile], ["hearth", "0700", "/etc/hearth/hearth.env"]);
});

test("a database with a newer schema than this Hearth knows is opened for nothing: not to change, not to read, not by MCP", async () => {
  const path = join(dir, "newer", "finance.db");
  openDb(path).close();
  // Its own version opens as always.
  openDb(path).close();
  openCurrent(path).close();
  const raw = new DatabaseSync(path);
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  raw.close();
  // Not even its mode is changed: a mode other than Hearth's 0600 is left as it was found.
  chmodSync(path, 0o640);
  const bytes = readFileSync(path);
  for (const open of [openDb, openCurrent]) {
    assert.throws(() => open(path), (err: unknown) => err instanceof SchemaNewer && err.version === SCHEMA_VERSION + 1 && /Nothing was changed/.test(err.message), open.name);
  }
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(lstatSync(path).mode & 0o777, 0o640);

  const client = new Client({ name: "release-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [QUIET, join(ROOT, "src", "mcp.ts")], env: { PATH: process.env.PATH!, FIN_DB: path }, stderr: "pipe" }));
  try {
    const answer = await client.callTool({ name: "list_accounts", arguments: {} });
    assert.equal(answer.isError, true);
    assert.match(JSON.stringify(answer.content), /schema version \d+, and this Hearth knows only up to \d+/);
  } finally {
    await client.close();
  }
  assert.deepEqual(readFileSync(path), bytes);
});
