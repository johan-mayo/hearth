// The check for real identifiers: the lists it refuses, what it finds, and that it never says what it found.
// The list here is invented, and so is everything it is looked for in.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const HOOKS = join(import.meta.dirname, "../scripts/hooks");
const LIST = "# invented\n\nAcme Test Bank\n  Quibbleton  \nWolpertinger Café\n00001111\n";

function setup(files: Record<string, string | Buffer> = {}, list: string | null = LIST) {
  const root = mkdtempSync(join(tmpdir(), "hearth-real-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const [dir, terms] = [join(root, "public"), join(root, "terms.txt")];
  mkdirSync(dir);
  if (list !== null) writeFileSync(terms, list, { mode: 0o600 });
  const write = (more: Record<string, string | Buffer>) => {
    for (const [path, body] of Object.entries(more)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body);
    }
  };
  write(files);
  const env = { ...process.env, HOME: root, HEARTH_REAL_IDS: terms };
  const heard = ({ status, stdout, stderr }: { status: number | null; stdout: string; stderr: string }) => {
    const said = stdout + stderr;
    assert.doesNotMatch(said, /acme|quibbleton|wolpertinger|00001111/i, "it never says a term");
    return { status, said };
  };
  const check = () => heard(spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(HOOKS, "real-identifiers.mts"), "check", dir], { env, encoding: "utf8" }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", ...args], { cwd: dir, stdio: "pipe", encoding: "utf8" });
  /** A real push, with the hook installed, to an empty repository beside this one. */
  const startPushing = () => {
    git("init", "-q");
    git("init", "-q", "--bare", join(root, "there"));
    git("remote", "add", "origin", join(root, "there"));
    copyFileSync(join(HOOKS, "real-identifiers-pre-push"), join(dir, ".git/hooks/pre-push"));
    copyFileSync(join(HOOKS, "real-identifiers.mts"), join(dir, ".git/hooks/real-identifiers.mts"));
  };
  const commit = (message = "Invented") => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", message); };
  const push = (...refs: string[]) => heard(spawnSync("git", ["push", "origin", ...refs], { cwd: dir, env, encoding: "utf8" }));
  return { root, dir, terms, env, write, check, git, startPushing, commit, push };
}

test("with nothing of the list's in the files, it passes", () => {
  const { status, said } = setup({ "a.ts": "const bank = 'Example Credit Union';" }).check();
  assert.equal(status, 0, said);
  assert.match(said, /none found/);
});

test("a match is told as file and line, whatever its capitals or what is between its words", () => {
  const { status, said } = setup({
    "a.ts": "one\nACME test BANK\nfine\nconst acmeTestBank = 1;\n",
    "src/b.md": "ends with acme\n// test bank, over two lines\n",
    "c.txt": "an account 00001111 and a wolpertinger café",
    "d.bin": Buffer.from("\0\x01quibbleton\0", "latin1"),
    "e.bin": Buffer.from("Quibbleton", "utf16le"),
    "ok.ts": "acme bank",
  }).check();
  assert.equal(status, 1);
  assert.deepEqual(said.match(/^ {2}.*$/gm), ["  a.ts:2", "  a.ts:4", "  c.txt:1", "  d.bin:1", "  e.bin:1", "  src/b.md:1"]);
});

test("a name that holds a term is found, and is not shown", () => {
  const made = setup({ "src/quibbleton-notes/x.ts": "fine", "ok.ts": "fine" });
  symlinkSync("/nowhere/quibbleton", join(made.dir, "link"));
  const { status, said } = made.check();
  assert.equal(status, 1);
  assert.deepEqual(said.match(/^ {2}.*$/gm), ["  link:1", "  src/***/x.ts:0"]);
});

test("without a list that is there, has something in it, and is private, the answer is no", () => {
  const files = { "a.ts": "fine" };
  const missing = setup(files, null).check();
  assert.equal(missing.status, 2);
  assert.match(missing.said, /could not be read \(ENOENT\)/);
  for (const list of ["", "\n\n", "# only a comment\n  # and another\n"]) {
    const { status, said } = setup(files, list).check();
    assert.equal(status, 2);
    assert.match(said, /is empty/);
  }
  const unusable = setup(files, "Quibbleton\n***\n").check();
  assert.equal(unusable.status, 2);
  assert.match(unusable.said, /Line 2 .* no letters or digits/);
  for (const mode of [0o644, 0o640, 0o604, 0o700, 0o620]) {
    const made = setup(files);
    chmodSync(made.terms, mode);
    const { status, said } = made.check();
    assert.equal(status, 2, mode.toString(8));
    assert.match(said, /yours alone to read/);
  }
  const stricter = setup(files);
  chmodSync(stricter.terms, 0o400);
  assert.equal(stricter.check().status, 0);
});

test("a folder with nothing in it, or that isn't there, is not a pass", () => {
  const made = setup();
  assert.equal(made.check().status, 2);
  rmSync(made.dir, { recursive: true });
  assert.equal(made.check().status, 2);
});

test("as a hook it lets a clean push through, and stops one that holds a term", () => {
  const made = setup({ "a.ts": "fine" });
  made.startPushing();
  made.commit();
  const clean = made.push("main");
  assert.equal(clean.status, 0, clean.said);
  made.write({ "b.ts": "\n\nQuibbleton" });
  made.commit();
  const stopped = made.push("main");
  assert.equal(stopped.status, 1);
  assert.match(stopped.said, /PUSH REFUSED[\s\S]*\n {2}b\.ts:3\n/);
  assert.equal(made.git("rev-parse", "origin/main"), made.git("rev-parse", "main~1"));
});

test("a term in a commit on the way, a message, an author, a tag or a branch name stops it too", () => {
  const made = setup({ "a.ts": "Quibbleton" });
  made.startPushing();
  made.commit();
  made.write({ "a.ts": "fine" });
  made.commit();
  assert.match(made.push("main").said, /a\.ts:1 \(in commit [0-9a-f]{12}\)/);

  const words = setup({ "a.ts": "fine" });
  words.startPushing();
  words.commit();
  assert.equal(words.push("main").status, 0);
  words.git("checkout", "-q", "-b", "message");
  words.commit("About Quibbleton");
  assert.match(words.push("message").said, /PUSH REFUSED[\s\S]*\(commit [0-9a-f]{12}\):\d/);
  words.git("checkout", "-q", "-b", "author", "main");
  words.git("commit", "-q", "--allow-empty", "--author=Quibbleton <q@example.com>", "-m", "fine");
  assert.match(words.push("author").said, /PUSH REFUSED[\s\S]*\(commit [0-9a-f]{12}\):\d/);
  words.git("tag", "-a", "v0", "-m", "For Acme Test Bank", "main");
  assert.match(words.push("v0").said, /PUSH REFUSED[\s\S]*\(tag [0-9a-f]{12}\):\d/);
});

test("a branch name is looked at before anything is sent", () => {
  const made = setup({ "a.ts": "fine" });
  made.startPushing();
  made.commit();
  const tip = made.git("rev-parse", "main").trim();
  const run = (input: string) => spawnSync(join(made.dir, ".git/hooks/pre-push"), ["origin", "nowhere"], { cwd: made.dir, env: made.env, input, encoding: "utf8" });
  const named = run(`refs/heads/main ${tip} refs/heads/quibbleton ${"0".repeat(40)}\n`);
  assert.equal(named.status, 1);
  assert.match(named.stderr, /\(a branch or tag name\):0/);
  assert.doesNotMatch(named.stderr, /quibbleton/);
  assert.equal(run("what is this\n").status, 2);
  assert.equal(run(`(delete) ${"0".repeat(40)} refs/heads/old ${tip}\n`).status, 0, "taking a branch away sends nothing");
});

test("as a hook it refuses when the list or the check itself is gone", () => {
  const made = setup({ "a.ts": "fine" });
  made.startPushing();
  made.commit();
  rmSync(made.terms);
  assert.match(made.push("main").said, /PUSH REFUSED: The list of real identifiers could not be read/);
  writeFileSync(made.terms, LIST, { mode: 0o600 });
  rmSync(join(made.dir, ".git/hooks/real-identifiers.mts"));
  assert.notEqual(made.push("main").status, 0);
  assert.equal(made.git("ls-remote", "origin"), "");
});

// ---- The files where a phrase may be said

const SALT = `salt ${"ab".repeat(32)}`;

/** As `setup`, with a list of allowed exceptions beside the list. */
function setupAllowing(files: Record<string, string>, lines: string, mode = 0o600) {
  const made = setup(files);
  const allow = join(made.root, "real-identifiers-allow.txt");
  writeFileSync(allow, lines, { mode });
  return { ...made, allow };
}

test("a phrase passes in the files it is allowed in, and the exceptions are told by number and digest", () => {
  const lines = `# invented\n${SALT}\nacme  TEST bank | src/a.ts | test/a.test.ts\n`;
  const { status, said } = setupAllowing({ "src/a.ts": "'Acme Test Bank'", "test/a.test.ts": "acme-test-bank", "b.ts": "fine" }, lines).check();
  assert.equal(status, 0, said);
  assert.ok(said.includes(`Allowed exceptions: 1 entry, sha256 ${createHash("sha256").update(lines).digest("hex")}\n`));
});

test("it still fails in any other file, and so does any other term in a file that is allowed one", () => {
  const { status, said } = setupAllowing({
    "src/a.ts": "Acme Test Bank\nQuibbleton\nAcme Test Bank", "src/a.ts.md": "Acme Test Bank", "other/src/a.ts": "Acme Test Bank", "src/A.ts": "Acme Test Bank",
  }, `${SALT}\nAcme Test Bank | src/a.ts`).check();
  assert.equal(status, 1);
  assert.deepEqual(said.match(/^ {2}.*$/gm), ["  other/src/a.ts:1", "  src/A.ts:1", "  src/a.ts:2", "  src/a.ts.md:1"]);
});

test("an exception is for what a file says, and not for its name", () => {
  const { status, said } = setupAllowing({ "acme-test-bank.ts": "Acme Test Bank" }, `${SALT}\nAcme Test Bank | acme-test-bank.ts`).check();
  assert.equal(status, 1);
  assert.deepEqual(said.match(/^ {2}.*$/gm), ["  ***:0"]);
});

test("with no list of exceptions there are none", () => {
  const { status, said } = setup({ "src/a.ts": "Acme Test Bank" }).check();
  assert.equal(status, 1);
  assert.match(said, /Allowed exceptions: none/);
  assert.match(said, /^ {2}src\/a\.ts:1$/m);
});

test("a list of exceptions that isn't private, or can't be read for certain, stops the check", () => {
  const files = { "src/a.ts": "fine" };
  const good = `${SALT}\nAcme Test Bank | src/a.ts\n`;
  for (const mode of [0o644, 0o640, 0o604, 0o700, 0o620]) {
    const made = setupAllowing(files, good);
    chmodSync(made.allow, mode);
    const { status, said } = made.check();
    assert.equal(status, 2, mode.toString(8));
    assert.match(said, /list of allowed exceptions must be yours alone to read/);
  }
  const open = setupAllowing(files, good);
  chmodSync(open.root, 0o755);
  assert.match(open.check().said, /STOPPED: The folder .* must be yours alone/);
  const folder = setup(files);
  mkdirSync(join(folder.root, "real-identifiers-allow.txt"));
  assert.equal(folder.check().status, 2);
  assert.match(setupAllowing(files, "Acme Test Bank | src/a.ts").check().said, /STOPPED: .* needs a line with its salt/);
  for (const line of ["Acme Test Bank", "Acme Test Bank |", "| src/a.ts", "*** | src/a.ts", "Acme Test Bank | src/", "Acme Test Bank | src/*.ts", "Acme Test Bank | /src/a.ts", "Acme Test Bank | src/../a.ts", "Acme Test Bank | src/a.ts |"]) {
    const { status, said } = setupAllowing(files, `${SALT}\n${line}\n`).check();
    assert.equal(status, 2, line);
    assert.match(said, /Line 2 of the list of allowed exceptions/);
  }
});

test("as a hook it goes by the same exceptions, and a commit's own words have none", () => {
  const made = setupAllowing({ "src/a.ts": "Acme Test Bank" }, `${SALT}\nAcme Test Bank | src/a.ts`);
  made.startPushing();
  made.commit();
  const clean = made.push("main");
  assert.equal(clean.status, 0, clean.said);
  made.write({ "src/b.ts": "Acme Test Bank" });
  made.commit();
  assert.match(made.push("main").said, /PUSH REFUSED[\s\S]*\n {2}src\/b\.ts:1\n/);
  made.git("reset", "-q", "--hard", "main~1");
  made.commit("About Acme Test Bank");
  assert.match(made.push("main").said, /PUSH REFUSED[\s\S]*\(commit [0-9a-f]{12}\):\d/);
});
