// What the scan of the public repository stops. Every file here is invented, and so are gitleaks and trufflehog.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const SCAN = join(import.meta.dirname, "../scripts/public-scan.ts");
const ALLOW = "--allow-missing-secret-scanner";
const INSIDE = "only-the-file-says-this";

/** A folder with these files, and a PATH with git on it and no secret scanner but the ones given, as shell scripts. */
function setup(files: Record<string, string | Buffer>, tools: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "hearth-public-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const [dir, bin] = [join(root, "tree"), join(root, "bin")];
  mkdirSync(dir);
  mkdirSync(bin);
  const where = (process.env.PATH ?? "").split(delimiter).map((at) => join(at, "git"));
  symlinkSync(where.find((at) => spawnSync(at, ["--version"]).status === 0)!, join(bin, "git"));
  for (const [name, script] of Object.entries(tools)) writeFileSync(join(bin, name), `#!/bin/sh\n${script}`, { mode: 0o755 });
  const write = (more: Record<string, string | Buffer>) => {
    for (const [path, body] of Object.entries(more)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body);
    }
  };
  write(files);
  const scan = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCAN, ...args], { env: { ...process.env, PATH: bin }, encoding: "utf8" });
    const said = stdout + stderr;
    assert.ok(!said.includes(INSIDE), "it never says what is in a file");
    return { status, said, findings: said.match(/^ {2}.*$/gm) ?? [] };
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", ...args], { cwd: dir, stdio: "pipe", encoding: "utf8" });
  const commit = () => { git("add", "-A", "-f"); git("commit", "-q", "--allow-empty", "-m", "Invented"); };
  return { dir, write, scan, git, commit };
}

const GOOD = {
  "src/a.ts": INSIDE,
  "package.json": "{}",
  "web/package.json": "{}",
  "tsconfig.json": "{}",
  "tsconfig.build.json": "{}",
  "web/tsconfig.json": "{}",
  ".github/workflows/ci.yml": "on: push\n",
  ".github/dependabot.yml": "version: 2\n",
  "docs/assets/overview.png": "\x89PNG",
  "docs/assets/icon.svg": "<svg/>",
  "test/fixtures/a.json": JSON.stringify({ demo_household: "synthetic", rows: [] }),
  "test/fixtures/stub.txt": "# demo_household=synthetic\nAcme Test Bank 0000\n",
};

test("a tree with only what belongs in it passes", () => {
  const { scan, dir } = setup(GOOD);
  const { status, said } = scan("tree", dir, ALLOW);
  assert.equal(status, 0, said);
  assert.match(said, /PASS: looked at 12 files, 0 findings/);
});

const DATABASE = "a database file";
const EXPORT = "a bank export or PDF";
const IMAGE = "an image outside docs/assets/";
const JSON_RULE = "JSON outside fixtures/ and the build config";
const KEPT_OUT = "a file this project keeps out of git (.env, spreadsheet, backup or bundle)";
const BAD: Record<string, string> = {
  "x.db": DATABASE, "x.DB": DATABASE, "deep/er/x.sqlite": DATABASE, "x.sqlite3": DATABASE, "x.sqlite-journal": DATABASE, "x.db-wal": DATABASE, "x-wal": DATABASE, "x.db-shm": DATABASE, "x.db-journal": DATABASE,
  "x.csv": EXPORT, "x.ofx": EXPORT, "x.QFX": EXPORT, "x.qbo": EXPORT, "x.pdf": EXPORT, "docs/assets/x.pdf": EXPORT,
  ...Object.fromEntries(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "heic", "heif", "avif", "tiff", "tif", "PNG"].map((as) => [`web/y.${as}`, IMAGE])),
  "web/docs/assets/x.png": IMAGE, "docs/assets.png": IMAGE,
  "x.json": JSON_RULE, "src/package.json": JSON_RULE, "web/src/tsconfig.json": JSON_RULE, "tsconfig-household.json": JSON_RULE, "fixtures.json": JSON_RULE, "docs/assets/x.json": JSON_RULE,
  ".env": KEPT_OUT, "web/.env.local": KEPT_OUT, "x.xlsx": KEPT_OUT, "x.age": KEPT_OUT, "x.bundle": KEPT_OUT,
};

test("what doesn't belong is named with the rule it breaks, in a tree and in a history", () => {
  const { scan, dir, git, commit } = setup({ ...GOOD, ...Object.fromEntries(Object.keys(BAD).map((path) => [path, INSIDE])) });
  const expected = Object.entries(BAD).map(([path, rule]) => `  ${path}: ${rule}`).sort();
  const tree = scan("tree", dir, ALLOW);
  assert.equal(tree.status, 1);
  assert.deepEqual(tree.findings.sort(), expected);

  git("init", "-q");
  commit();
  const commitId = git("rev-parse", "HEAD").slice(0, 12);
  const history = scan("history", dir, ALLOW);
  assert.equal(history.status, 1);
  assert.deepEqual(history.findings.sort(), expected.map((line) => `${line} (in commit ${commitId})`).sort());
});

test("a file under another name is known by how it begins", () => {
  const { scan, dir } = setup({
    "a.txt": `SQLite format 3\0${INSIDE}`, "b": `%PDF-1.7 ${INSIDE}`, "c.txt": "OFXHEADER:100\n", "d.dat": Buffer.from("\x89PNG\r\n", "latin1"), "e.ts": Buffer.from("PK\x03\x04", "latin1"),
  });
  assert.deepEqual(scan("tree", dir, ALLOW).findings, [
    "  a.txt: a database, going by what is in it", "  b: a PDF, going by what is in it", "  c.txt: a bank export, going by what is in it",
    "  d.dat: an image, going by what is in it, outside docs/assets/", "  e.ts: a zip or spreadsheet, going by what is in it",
  ]);
});

test("a file over 1 MB is stopped, and one of 1 MB is not", () => {
  const { scan, dir } = setup({ "a.ts": "x".repeat(1_000_001), "b.ts": "x".repeat(1_000_000) });
  assert.deepEqual(scan("tree", dir, ALLOW).findings, ["  a.ts: larger than 1 MB"]);
});

test("a link is stopped, wherever it leads", () => {
  const { scan, dir, git, commit } = setup({ "a.ts": "fine" });
  symlinkSync("a.ts", join(dir, "b.ts"));
  assert.deepEqual(scan("tree", dir, ALLOW).findings, ["  b.ts: a link or a submodule, not a file"]);
  git("init", "-q");
  commit();
  assert.match(scan("history", dir, ALLOW).said, /b\.ts: a link or a submodule/);
});

test("a fixture has to say it is made up, in the way its kind can", () => {
  const { scan, dir } = setup({
    ...GOOD,
    "test/fixtures/bare.json": "{}",
    "test/fixtures/broken.json": "{ demo_household=synthetic",
    "test/fixtures/deeper.json": JSON.stringify({ about: { demo_household: "synthetic" } }),
    "test/fixtures/list.json": JSON.stringify([{ demo_household: "synthetic" }]),
    "test/fixtures/other.json": JSON.stringify({ demo_household: "real" }),
    "test/fixtures/null.json": "null",
    "web/fixtures/sub/plain.txt": "SYNTHETIC, honest",
  });
  const { status, findings } = scan("tree", dir, ALLOW);
  assert.equal(status, 1);
  assert.deepEqual(findings.map((l) => l.trim()).sort(), ["bare", "broken", "deeper", "list", "null", "other"].map((n) => `test/fixtures/${n}.json: a fixture without the marker demo_household=synthetic`).concat("web/fixtures/sub/plain.txt: a fixture without the marker demo_household=synthetic"));
});

test("at the top of a repository, what git ignores is passed over and what it tracks is not", () => {
  const { scan, dir, git, write } = setup({ ".gitignore": "node_modules/\n*.csv\n", "a.ts": "fine", "kept.csv": INSIDE });
  git("init", "-q");
  git("add", "-f", "kept.csv");
  write({ "node_modules/x/y.json": "{}", "stray.csv": INSIDE, "new.json": "{}" });
  assert.deepEqual(scan("tree", dir, ALLOW).findings.sort(), ["  kept.csv: a bank export or PDF", `  new.json: ${JSON_RULE}`]);
});

test("a file that was taken away again is still found in the history, on any branch", () => {
  const { scan, dir, git, write, commit } = setup({ "a.ts": "fine" });
  git("init", "-q");
  commit();
  git("checkout", "-q", "-b", "side");
  write({ "x.csv": INSIDE });
  commit();
  const brought = git("rev-parse", "HEAD").slice(0, 12);
  rmSync(join(dir, "x.csv"));
  commit();
  git("checkout", "-q", "main");
  assert.equal(scan("tree", dir, ALLOW).status, 0);
  const { status, findings, said } = scan("history", dir, ALLOW);
  assert.equal(status, 1);
  assert.deepEqual(findings, [`  x.csv: a bank export or PDF (in commit ${brought})`]);
  assert.match(said, /in 3 commits/);
  git("clone", "-q", "--depth=1", `file://${dir}`, `${dir}-shallow`);
  assert.equal(scan("history", `${dir}-shallow`, ALLOW).status, 2, "part of a history is not a history");
});

test("with nothing to look at, or a wrong command, the answer is no", () => {
  const { scan, dir, git } = setup({});
  for (const args of [["tree", dir], ["tree", `${dir}/none`], ["history", dir], [], ["tree"], ["look", dir], ["tree", dir, "more"]]) assert.equal(scan(...args, ALLOW).status, 2, args.join(" "));
  git("init", "-q");
  assert.equal(scan("history", dir, ALLOW).status, 2);
});

test("with no secret scanner installed it says so and fails, unless told to go on without", () => {
  const { scan, dir } = setup(GOOD);
  const { status, said } = scan("tree", dir);
  assert.equal(status, 1);
  assert.match(said, /SECRET SCAN: gitleaks\/trufflehog NOT INSTALLED – secret scan skipped/);
  const allowed = scan("tree", dir, ALLOW);
  assert.equal(allowed.status, 0);
  assert.match(allowed.said, /NOT INSTALLED – secret scan skipped \(allowed for this run\)/);
});

/** Stands in for gitleaks: writes this report where it is told to, and prints what must not be passed on. */
const gitleaks = (findings: object[], status = 42) => `echo ${INSIDE}\nwhile [ "$1" != --report-path ]; do shift; done\ncat > "$2" <<'E'\n${JSON.stringify(findings)}\nE\nexit ${status}\n`;

test("what gitleaks and trufflehog find counts, without what they quote", () => {
  const withPath = (script: string) => `PATH=/usr/bin:/bin\n${script}`;
  const hog = JSON.stringify({ DetectorName: "Invented", Raw: INSIDE, SourceMetadata: { Data: { Git: { commit: "b".repeat(40), file: "src/b.ts" } } } });
  const both = setup(GOOD, {
    gitleaks: withPath(gitleaks([{ RuleID: "made-up-key", File: "src/a.ts", Commit: "a".repeat(40), Secret: INSIDE, Match: INSIDE }])),
    trufflehog: withPath(`echo '${hog}'\nexit 183\n`),
  });
  const { status, findings, said } = both.scan("tree", both.dir);
  assert.equal(status, 1);
  assert.deepEqual(findings, [`  src/a.ts: gitleaks: made-up-key (in commit ${"a".repeat(12)})`, `  src/b.ts: trufflehog: Invented (in commit ${"b".repeat(12)})`]);
  assert.match(said, /SECRET SCAN: done with gitleaks and trufflehog/);

  const clean = setup(GOOD, { gitleaks: "exit 0\n" });
  assert.equal(clean.scan("tree", clean.dir).status, 0);
  for (const script of ["exit 1\n", "exit 42\n", withPath(gitleaks([], 42))]) {
    const failing = setup(GOOD, { gitleaks: script });
    assert.equal(failing.scan("tree", failing.dir, ALLOW).status, 1, "one that did not finish, or whose report can't be read, is not a pass");
  }
});
