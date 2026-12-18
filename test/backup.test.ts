// Backups: `fin backup` and `fin backup drill`, what is kept, and the notice when the newest is old. Every database
// here is made up, in a scratch folder.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backupsDir, drillBackup, makeBackup, madeAt, newestBackup, toDelete } from "../src/backup.ts";
import { openDb } from "../src/db.ts";
import { addAccount, addPerson, setBalance } from "../src/ledger.ts";
import { startServer } from "../src/server.ts";
import { seedDemo } from "./helpers/demo.ts";
import { noBrowser, withApp } from "./helpers/hands.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-backup-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const CLI = resolve(import.meta.dirname, "../src/cli.ts");
const NODE = [process.execPath, "--disable-warning=ExperimentalWarning"];
/** In names and settings, to show that a drill never prints what is in the database. */
const MARK = "Robin Example Checking 7731";

/** A small made-up household in a folder of its own: `<folder>/data/finance.db`. */
function household(): string {
  const path = join(mkdtempSync(join(dir, "home-")), "data", "finance.db");
  const db = openDb(path);
  addPerson(db, { name: "Robin", birthYear: 1990, relationship: "self" });
  addAccount(db, { name: MARK, type: "checking" });
  addAccount(db, { name: "Example Card", type: "credit_card" });
  setBalance(db, { account: MARK, balanceCents: 123_456, asOf: "2026-12-01" });
  for (let i = 0; i < 50; i++) db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(`example-${i}`, MARK);
  for (let i = 0; i < 40; i++) db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, dedupe_key) VALUES (1, ?, ?, ?, ?)").run(`2026-12-${String(1 + (i % 28)).padStart(2, "0")}`, -100 * (i + 1), `Example Cafe ${i}`, `example-${i}`);
  db.close();
  return path;
}

/** Rows in each table, read straight from a database. */
function rows(path: string): Record<string, number> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const names = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    return Object.fromEntries(names.map((n) => [n, (db.prepare(`SELECT count(*) AS n FROM "${n}"`).get() as { n: number }).n]));
  } finally {
    db.close();
  }
}
/** A backup's name for a moment, and for 23:00 on a day. */
const named = (iso: string, before = false) => `hearth-${iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace(/\.000Z$/, "Z")}${before ? "-before" : ""}.db`;
const day = (d: string, time = "23:00:00") => named(new Date(`${d}T${time}Z`).toISOString().replace(".000Z", "Z"));
const mode = (path: string) => lstatSync(path).mode & 0o777;
const leftovers = (folder: string) => readdirSync(folder).filter((n) => n.startsWith("."));
const fin = (path: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(NODE[0]!, [...NODE.slice(1), CLI, ...args], { env: { PATH: process.env.PATH, HOME: dir, FIN_DB: path, ...env }, encoding: "utf8", timeout: 30_000 });

// ── Made, and restored elsewhere ─────────────────────────────────────────────

test("a backup made in one folder restores in another with the same rows in every table", () => {
  const path = household();
  const made = makeBackup({ path });
  assert.match(made.name, /^hearth-\d{8}T\d{6}Z\.db$/);
  const folder = backupsDir(path);
  const file = join(folder, made.name);
  assert.deepEqual([mode(folder), mode(file), leftovers(folder), made.deleted], [0o700, 0o600, [], []]);
  assert.deepEqual(rows(file), rows(path));

  // Somewhere else entirely, as the external drive would be.
  const elsewhere = join(mkdtempSync(join(dir, "drive-")), made.name);
  cpSync(file, elsewhere);
  const drilled = drillBackup(elsewhere);
  assert.deepEqual(Object.fromEntries(drilled.tables.map((t) => [t.name, t.rows])), rows(path));
  assert.equal(drilled.version, drilled.file_version);
  // The drill only read the file.
  assert.deepEqual(rows(elsewhere), rows(path));
});

test("a drill works in a folder of its own, 0700, loads no SQLite extension, and leaves the backup as it was", () => {
  const path = household();
  const made = makeBackup({ path });
  const drive = mkdtempSync(join(dir, "drive-"));
  for (const sourceMode of [0o600, 0o644, 0o400]) {
    const file = join(drive, `${sourceMode.toString(8)}-${made.name}`);
    cpSync(join(backupsDir(path), made.name), file);
    chmodSync(file, sourceMode);
    const before = { bytes: readFileSync(file), mode: mode(file), mtime: statSync(file).mtimeMs };
    const seen: string[] = [];
    drillBackup(file, {
      opened: (db, copy) => {
        assert.notEqual(copy, file);
        assert.deepEqual([mode(join(copy, "..")), mode(copy), readdirSync(join(copy, "..")).filter((n) => !n.startsWith("finance.db"))], [0o700, 0o600, []]);
        assert.throws(() => db.prepare("SELECT load_extension('/tmp/none.so')").all(), { message: "not authorized" });
        assert.throws(() => db.loadExtension("/tmp/none.so"), /not allowed/);
        assert.throws(() => db.enableLoadExtension(true), /disabled at database creation/);
        seen.push(copy);
      },
    });
    assert.equal(seen.length, 2, "both handles the drill opens");
    assert.equal(existsSync(join(seen[0]!, "..")), false, "its folder is gone");
    assert.deepEqual({ bytes: readFileSync(file), mode: mode(file), mtime: statSync(file).mtimeMs }, before);
  }
});

test("fin backup and fin backup drill, as typed: the drill prints counts only and leaves no folder behind", () => {
  const path = household();
  const made = fin(path, ["backup"]);
  assert.equal(made.status, 0, made.stderr);
  const [name] = readdirSync(backupsDir(path));
  assert.match(made.stdout, new RegExp(`^Backed up to .*/backups/${name!.replace(/\./g, "\\.")}, and checked: \\d+ tables, every row there\\.\\n$`));

  const temporary = mkdtempSync(join(dir, "tmp-"));
  const drill = fin(path, ["backup", "drill", join(backupsDir(path), name!)], { TMPDIR: temporary });
  assert.equal(drill.status, 0, drill.stderr);
  const lines = drill.stdout.trim().split("\n");
  assert.match(lines[0]!, /^The backup restored, passed SQLite's integrity check, and opened\./);
  assert.match(lines[1]!, /^Schema version \d+\.$/);
  for (const line of lines.slice(2)) assert.match(line, /^ {2}[a-z_0-9]+: \d+$/);
  assert.ok(lines.includes("  settings: 50") && lines.includes("  accounts: 2"), drill.stdout);
  assert.ok(!(drill.stdout + drill.stderr).includes(MARK) && !(drill.stdout + drill.stderr).includes("7731"));
  assert.deepEqual(readdirSync(temporary), []);

  // A damaged file is refused, says nothing of what it holds, and leaves no folder either.
  const damaged = join(dir, "damaged.db");
  writeFileSync(damaged, readFileSync(join(backupsDir(path), name!)).subarray(0, 3000));
  const bad = fin(path, ["backup", "drill", damaged], { TMPDIR: temporary });
  assert.deepEqual([bad.status, bad.stdout], [1, ""]);
  assert.match(bad.stderr, /^Error: That isn't a whole Hearth backup/);
  assert.deepEqual(readdirSync(temporary), []);
  for (const args of [["backup", "drill"], ["backup", "drill", "a", "b"], ["backup", "now"], ["backup", "--keep", "9"]]) assert.equal(fin(path, args).status, 1, args.join(" "));
  // --before makes one that is kept for 30 days.
  const before = fin(path, ["backup", "--before"]);
  assert.match(before.stdout, /hearth-\d{8}T\d{6}Z-before\.db/);
});

// ── While Hearth is changing ─────────────────────────────────────────────────

test("a backup while another connection is writing is whole: nothing is saved between the copy and its count", async () => {
  const path = household();
  // A change tried right after the copy is made waits for the count; one that won't wait is turned away, and nothing of it is saved.
  const impatient = new DatabaseSync(path);
  let refused = "";
  const made = makeBackup({ path, afterCopy: () => { try { impatient.prepare("INSERT INTO settings (key, value) VALUES ('late', 'x')").run(); } catch (err) { refused = (err as Error).message; } } });
  impatient.close();
  assert.match(refused, /database is locked/);
  assert.deepEqual([rows(join(backupsDir(path), made.name)).settings, rows(path).settings], [50, 50]);

  // Another process writing all the while: each backup is whole.
  const writer = spawn(NODE[0]!, [...NODE.slice(1), "--input-type=module", "-e", `
    import { openDb } from ${JSON.stringify(resolve(import.meta.dirname, "../src/db.ts"))};
    const db = openDb(${JSON.stringify(path)});
    for (let i = 0; ; i++) { db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("w-" + i, "x"); await new Promise((r) => setTimeout(r, 2)); }
  `], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 300));
    for (let i = 1; i <= 5; i++) {
      const one = makeBackup({ path, now: new Date(Date.now() + 10_000 + i * 1000) });
      const drilled = drillBackup(join(backupsDir(path), one.name));
      assert.ok(drilled.tables.find((t) => t.name === "settings")!.rows > 51, one.name);
    }
  } finally {
    writer.kill("SIGKILL");
    await new Promise((r) => writer.once("exit", r));
  }
  assert.deepEqual(leftovers(backupsDir(path)), []);
});

test("every file a backup makes is 0600 from the moment it exists, and the folder 0700, under a loose umask", async () => {
  const path = join(mkdtempSync(join(dir, "big-")), "finance.db");
  cpSync(seedDemo(after), path);
  const folder = backupsDir(path);
  mkdirSync(folder);
  chmodSync(folder, 0o777); // left open by something else: closed again
  const seen = new Map<string, Set<number>>();
  const look = () => {
    for (const name of readdirSync(folder)) {
      try { (seen.get(name) ?? seen.set(name, new Set()).get(name)!).add(mode(join(folder, name))); } catch { /* gone already */ }
    }
  };
  const watcher = watch(folder, look);
  const polling = setInterval(look, 1);
  try {
    for (let i = 0; i < 3; i++) {
      const child = spawn("/bin/sh", ["-c", `umask 000; exec "$0" "$@"`, NODE[0]!, ...NODE.slice(1), CLI, "backup"], { env: { PATH: process.env.PATH, HOME: dir, FIN_DB: path }, stdio: "ignore" });
      assert.equal(await new Promise((r) => child.once("exit", r)), 0);
      await new Promise((r) => setTimeout(r, 1100)); // a new second, a new name
    }
  } finally {
    watcher.close();
    clearInterval(polling);
  }
  look();
  assert.ok([...seen.keys()].some((n) => n.endsWith(".partial")), `the half-made file was seen: ${[...seen.keys()]}`);
  for (const [name, modes] of seen) assert.deepEqual([...modes], [0o600], name);
  assert.equal(mode(folder), 0o700);
  // Three the same day: the newest of the day is kept.
  assert.equal([...seen.keys()].filter((n) => madeAt(n)).length, 3);
  assert.equal(readdirSync(folder).filter((n) => madeAt(n)).length, 1);
});

// ── When it goes wrong ───────────────────────────────────────────────────────

test("a damaged copy is refused: nothing is kept, nothing half-made is left, and older backups are as they were", () => {
  const path = household();
  const folder = backupsDir(path);
  const first = makeBackup({ path, now: new Date("2026-12-10T23:00:00Z") });
  // Old enough that a good backup on the 31st would delete them.
  for (let d = 1; d <= 9; d++) writeFileSync(join(folder, day(`2026-11-0${d}`)), "", { mode: 0o600 });
  const before = readdirSync(folder);
  const damages: [string, (copy: string) => void][] = [
    ["cut short", (copy) => writeFileSync(copy, readFileSync(copy).subarray(0, 4096))],
    ["scribbled on", (copy) => { const bytes = readFileSync(copy); bytes.fill(0x41, 5000, 9000); writeFileSync(copy, bytes); }],
    ["rows missing", (copy) => { const c = new DatabaseSync(copy); c.exec("DELETE FROM settings WHERE key = 'example-3'"); c.close(); }],
    ["emptied", (copy) => writeFileSync(copy, "")],
    // The rows are all there, but an index no longer agrees with its table: only the integrity check sees it.
    ["index wrong", (copy) => { const c = new DatabaseSync(copy); c.exec("PRAGMA writable_schema = ON; UPDATE sqlite_schema SET sql = 'CREATE INDEX transactions_posted_on ON transactions (description)' WHERE name = 'transactions_posted_on'"); c.close(); }],
  ];
  for (const [name, damage] of damages) {
    assert.throws(() => makeBackup({ path, now: new Date("2026-12-31T23:00:00Z"), afterCopy: damage }), /^Error: The copy .*Nothing was kept, and older backups are as they were\.$/, name);
    assert.deepEqual(readdirSync(folder), before, name);
  }
  assert.ok(existsSync(join(folder, first.name)));

  // No database, a backups folder that is a link, or a file in its place: refused, with nothing made.
  const none = join(mkdtempSync(join(dir, "none-")), "finance.db");
  assert.throws(() => makeBackup({ path: none }), /There is no database there yet/);
  assert.ok(!existsSync(backupsDir(none)));
  const linked = household();
  const outside = mkdtempSync(join(dir, "outside-"));
  symlinkSync(outside, backupsDir(linked));
  assert.throws(() => makeBackup({ path: linked }), /isn't a folder of its own/);
  assert.deepEqual(readdirSync(outside), []);
  const file = household();
  writeFileSync(backupsDir(file), "");
  assert.throws(() => makeBackup({ path: file }), /isn't a folder of its own/);
});

test("half-made files from a backup that was stopped are cleared once they are an hour old, and not before", () => {
  const path = household();
  const folder = backupsDir(path);
  mkdirSync(folder, { mode: 0o700 });
  const old = join(folder, ".hearth-20261201T000000Z-0123456789ab.partial");
  const recent = join(folder, ".hearth-20261216T000000Z-ba9876543210.partial");
  const other = join(folder, ".hearth-notes.partial");
  for (const f of [old, recent, other]) writeFileSync(f, "x", { mode: 0o600 });
  const twoHours = (Date.now() - 2 * 3_600_000) / 1000;
  utimesSync(old, twoHours, twoHours);
  utimesSync(other, twoHours, twoHours);
  makeBackup({ path });
  assert.deepEqual([existsSync(old), existsSync(recent), existsSync(other)], [false, true, true]);
});

// ── What is kept ─────────────────────────────────────────────────────────────


test("7 daily and 4 weekly are kept, by ISO week across the turn of the month and the year, and those before an upgrade for 30 days", () => {
  // One a day at 23:00 from 1 December 2026 to 10 January 2027, and a second, earlier one on a few days.
  const names: string[] = [];
  for (let at = Date.UTC(2026, 11, 1); at <= Date.UTC(2027, 0, 10); at += 86_400_000) names.push(day(new Date(at).toISOString().slice(0, 10)));
  names.push(day("2027-01-09", "08:00:00"), day("2027-01-03", "08:00:00"), day("2026-12-31", "08:00:00"));
  const now = new Date("2027-01-10T23:30:00Z");
  const deleted = new Set(toDelete(names, now));
  const kept = names.filter((n) => !deleted.has(n)).sort();
  // The last 7 days; then the newest of each ISO week: 2027-W01 is 4-10 January, 2026-W53 is 28 December to 3 January,
  // then 21-27 and 14-20 December.
  assert.deepEqual(kept, ["2026-12-20", "2026-12-27", "2027-01-03", "2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08", "2027-01-09", "2027-01-10"].map((d) => day(d)));
  assert.ok(deleted.has(day("2027-01-09", "08:00:00")) && deleted.has(day("2027-01-03", "08:00:00")));

  // A month end: one a day through November and December, seen on 3 December.
  const autumn: string[] = [];
  for (let at = Date.UTC(2026, 9, 25); at <= Date.UTC(2026, 11, 3); at += 86_400_000) autumn.push(day(new Date(at).toISOString().slice(0, 10)));
  const keptAutumn = autumn.filter((n) => !toDelete(autumn, new Date("2026-12-03T23:30:00Z")).includes(n));
  // 27 Nov - 3 Dec, then the Sundays that end the weeks of 16-22 and 9-15 November (30 Nov - 6 Dec and 23-29 Nov are covered).
  assert.deepEqual(keptAutumn, ["2026-11-15", "2026-11-22", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"].map((d) => day(d)));

  // Before an upgrade: 30 days, and not counted with the rest.
  const before = [named("2026-12-11T23:31:00Z", true), named("2026-12-11T23:29:00Z", true)];
  assert.deepEqual(toDelete([...before, day("2027-01-10")], now), [named("2026-12-11T23:29:00Z", true)]);
  // Dated after now (a clock put back), or not a name it makes: never.
  const strangers = ["hearth-20270301T000000Z.db", "hearth-20270301T010000Z.db", "notes.txt", "hearth-20261201T230000Z.db.bak", "Hearth-20261201T230000Z.db", "hearth-20261201T230000.db", "hearth-20261301T230000Z.db", "hearth-20261231T250000Z.db", "hearth-20261201T230000Z-after.db", ".hearth-20261201T230000Z.db"];
  assert.deepEqual(toDelete([...strangers, ...names], now).filter((n) => strangers.includes(n)), []);
  assert.deepEqual(toDelete([], now), []);
});

test("a real backup deletes only plain files it named itself: never a link, a folder, or anything else in the folder", () => {
  const path = household();
  const folder = backupsDir(path);
  mkdirSync(folder, { mode: 0o700 });
  const outside = join(dir, `kept-${Date.now()}.db`);
  writeFileSync(outside, "mine");
  const old = ["hearth-20250101T000000Z.db", "hearth-20250102T000000Z.db", "hearth-20250103T000000Z-before.db"];
  for (const n of old) writeFileSync(join(folder, n), "", { mode: 0o600 });
  const strangers = ["notes.txt", "hearth-20250104T000000Z.db.bak", "Hearth-20250105T000000Z.db", "finance.db"];
  for (const n of strangers) writeFileSync(join(folder, n), "keep", { mode: 0o600 });
  symlinkSync(outside, join(folder, "hearth-20250106T000000Z.db"));
  mkdirSync(join(folder, "hearth-20250107T000000Z.db"));
  const made = makeBackup({ path });
  assert.deepEqual(made.deleted, ["hearth-20250103T000000Z-before.db"]);
  // The old routine ones are still among the last 7 days that have one, so they stay until newer ones come.
  for (const n of [...strangers, "hearth-20250101T000000Z.db", "hearth-20250102T000000Z.db"]) assert.ok(existsSync(join(folder, n)), n);
  assert.ok(lstatSync(join(folder, "hearth-20250106T000000Z.db")).isSymbolicLink() && statSync(join(folder, "hearth-20250107T000000Z.db")).isDirectory());
  assert.equal(readFileSync(outside, "utf8"), "mine");
  // Forty days of backups later the plain old ones are gone; the link and the folder named like backups still aren't.
  for (let i = 1; i <= 40; i++) makeBackup({ path, now: new Date(Date.now() + i * 86_400_000) });
  for (const n of ["hearth-20250101T000000Z.db", "hearth-20250102T000000Z.db"]) assert.ok(!existsSync(join(folder, n)), n);
  assert.ok(existsSync(join(folder, "hearth-20250106T000000Z.db")) && existsSync(join(folder, "hearth-20250107T000000Z.db")));
  assert.equal(readFileSync(outside, "utf8"), "mine");
  for (const n of strangers) assert.ok(existsSync(join(folder, n)), n);
});

// ── The notice ───────────────────────────────────────────────────────────────

test("the page is told when the newest backup was made, and that it is old past 3 days or when there is none: never where they are", async () => {
  const path = household();
  const server = await startServer({ port: 0, dbPath: path });
  const ask = async () => (await (await fetch(`${server.url}/api/backup`)).json()) as { newest_at: string | null; old: boolean };
  try {
    assert.deepEqual(await ask(), { newest_at: null, old: true });
    const folder = backupsDir(path);
    mkdirSync(folder, { mode: 0o700 });
    const ago = (days: number) => new Date(Math.floor((Date.now() - days * 86_400_000) / 1000) * 1000);
    const four = ago(4);
    writeFileSync(join(folder, named(four.toISOString())), "");
    assert.deepEqual(await ask(), { newest_at: four.toISOString(), old: true });
    const two = ago(2);
    writeFileSync(join(folder, named(two.toISOString(), true)), "");
    writeFileSync(join(folder, "hearth-29991231T000000.db"), ""); // not a name it makes
    mkdirSync(join(folder, named(ago(0).toISOString()))); // nor is a folder named like one a backup
    assert.deepEqual(await ask(), { newest_at: two.toISOString(), old: false });
    assert.equal(newestBackup(path)!.toISOString(), two.toISOString());
  } finally {
    server.close();
  }
  // The demo's made-up household is never told it has no backup.
  const demo = await startServer({ port: 0, dbPath: seedDemo(after) });
  try {
    assert.deepEqual(await (await fetch(`${demo.url}/api/backup`)).json(), { newest_at: null, old: false });
  } finally {
    demo.close();
  }
});

test("the page says so at its foot, and only while the newest backup is old", { skip: noBrowser }, async () => {
  const path = household();
  const notice = "document.querySelector('.foot-notes .notice.warn')?.textContent ?? ''";
  await withApp(path, "#accounts", ".foot-notes", async ({ p }) => {
    await p.until(`${notice}.startsWith('No backup has been made yet.')`, "the notice");
    // Never at the top of the page, where arriving late would move what is about to be pressed.
    assert.equal(await p.run<boolean>("!!document.querySelector('main .notice.warn')"), false);
  });
  makeBackup({ path });
  await withApp(path, "#accounts", ".foot-notes", async ({ p }) => {
    await p.until("performance.getEntriesByType('resource').some((r) => r.name.endsWith('/api/backup'))", "the question");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await p.run<string>(notice), "");
  });
});
