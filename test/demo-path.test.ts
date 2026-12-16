// The demo seeder replaces a whole database file. These hold it to a demo folder and to files it
// made itself. A stand-in for the real database is used throughout, in a home folder of the test's own.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { DEMO_MARKER, checkDemoTarget } from "../src/demo-path.ts";
import { addPerson, setSetting } from "../src/ledger.ts";

const home = mkdtempSync(join(tmpdir(), "hearth-home-"));
after(() => rmSync(home, { recursive: true, force: true }));
const dataDir = join(home, ".local", "share", "home-finance");
const demoDir = join(home, "project", ".demo");
mkdirSync(dataDir, { recursive: true });
mkdirSync(demoDir, { recursive: true });

/** A database somebody uses: with a person in it, and no demo marker. */
function inUse(path: string): string {
  const db = openDb(path);
  addPerson(db, { name: "Robin", birthYear: null, relationship: "self" });
  db.close();
  return path;
}
const real = inUse(join(dataDir, "finance.db"));
const before = readFileSync(real);

const seed = (path: string | undefined, env: Record<string, string> = {}, ...args: string[]) => {
  const { FIN_DB: _db, XDG_DATA_HOME: _xdg, ...rest } = process.env;
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/seed-demo.ts"), "--today=2026-12-14", ...args], {
    env: { ...rest, HOME: home, ...(path === undefined ? {} : { FIN_DB: path }), ...env }, encoding: "utf8",
  });
};
const refused = (why: RegExp, path: string | undefined, env: Record<string, string> = {}) => {
  for (const args of [[], ["--reset"]]) {
    const run = seed(path, env, ...args);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, why);
  }
  assert.deepEqual(readFileSync(real), before, "the database in use was changed");
};
const DATA_FOLDER = /Hearth's data folder/;

test("the seeder never writes in the data folder, however it is reached", () => {
  refused(/Set FIN_DB/, undefined);
  refused(DATA_FOLDER, real);
  refused(DATA_FOLDER, join(dataDir, "new.db"));
  assert.ok(!existsSync(join(dataDir, "new.db")));
  refused(DATA_FOLDER, join(dataDir, "..", "home-finance", ".demo", "finance.db")); // a demo folder inside it is still inside it
  symlinkSync(dataDir, join(home, "project", "elsewhere"));
  refused(DATA_FOLDER, join(home, "project", "elsewhere", "finance.db"));
  symlinkSync(real, join(demoDir, "linked.db"));
  refused(DATA_FOLDER, join(demoDir, "linked.db"));
  // Moving the data folder by the environment adds a place that is refused, and takes none away.
  const moved = join(home, "moved");
  refused(DATA_FOLDER, join(moved, "home-finance", "finance.db"), { XDG_DATA_HOME: moved });
  refused(DATA_FOLDER, real, { XDG_DATA_HOME: moved });
});

test("this account's own data folder is refused even when HOME says it is somewhere else", () => {
  // Asked of the check itself, which changes nothing. No file there is opened or looked for by name.
  const kept = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.throws(() => checkDemoTarget(join(userInfo().homedir, ".local", "share", "home-finance", "no-such-demo.db")), DATA_FOLDER);
  } finally {
    if (kept === undefined) delete process.env.HOME; else process.env.HOME = kept;
  }
});

test("outside a demo folder nothing is written, and in one only a demo is replaced", () => {
  refused(/only written in a \.demo folder/, join(home, "project", "finance.db"));
  assert.ok(!existsSync(join(home, "project", "finance.db")));

  // Someone's own database in a demo folder has no marker, so it stays.
  const copy = inUse(join(demoDir, "copy.db"));
  const bytes = readFileSync(copy);
  refused(/not made by the demo seeder/, copy);
  assert.deepEqual(readFileSync(copy), bytes);
  // The real one under a second name there: the marker and the link count each refuse it.
  linkSync(real, join(demoDir, "same-file.db"));
  refused(/not made by the demo seeder/, join(demoDir, "same-file.db"));
  // A link to a place that does not exist yet is not followed there.
  symlinkSync(join(home, "project", "not-yet.db"), join(demoDir, "dangling.db"));
  refused(/link to somewhere else|only written in a \.demo folder/, join(demoDir, "dangling.db"));
  assert.ok(!existsSync(join(home, "project", "not-yet.db")));

  const demo = join(demoDir, "finance.db");
  assert.equal(seed(demo).status, 0);
  assert.match(seed(demo).stderr, /already exists\. Pass --reset/);
  assert.equal(checkDemoTarget(demo), "demo");
  assert.equal(seed(demo, {}, "--reset").status, 0);
  assert.deepEqual(readFileSync(real), before);
});

test("the marker alone does not make the data folder fair game", () => {
  const db = openDb(join(dataDir, "marked.db"));
  setSetting(db, DEMO_MARKER.key, DEMO_MARKER.value);
  db.close();
  refused(DATA_FOLDER, join(dataDir, "marked.db"));
});
