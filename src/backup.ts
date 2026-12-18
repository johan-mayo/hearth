// Backups of the database, in `backups/` beside it: `fin backup` makes one, `fin backup drill <file>` proves one
// restores. Not encrypted (the owner's decision): each is a whole copy of the household's data, readable by anyone
// who has the file, so every one is 0600 in a 0700 folder from the moment it exists.
//
// A copy is made with VACUUM INTO, which is safe while Hearth runs, into an empty 0600 file of its own. It is
// checked (integrity, schema version, and the rows in every table against the database itself) and only then given
// its name. Old ones are deleted after a new one is in place, never when it failed, and only files whose names this
// makes: 7 daily and 4 weekly, and those made before a merge or upgrade for 30 days.
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, copyFileSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Db, SCHEMA_VERSION, dbPath, openDb } from "./db.ts";

export const KEEP_DAILY = 7, KEEP_WEEKLY = 4, KEEP_BEFORE_DAYS = 30;
/** Past this the page says the newest backup is old. */
export const OLD_AFTER_MS = 3 * 86_400_000;

/** `hearth-20261216T230000Z.db`, or `hearth-20261216T230000Z-before.db` for one made before a merge or upgrade. */
const NAMED = /^hearth-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(-before)?\.db$/;
const PARTIAL = /^\.hearth-\d{8}T\d{6}Z-[0-9a-f]{12}\.partial(-journal)?$/;
const stamp = (at: Date) => at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export const backupsDir = (path = dbPath()) => join(dirname(path), "backups");

/** When a backup was made, from its name. Null for a name this doesn't make. */
export function madeAt(name: string): { at: Date; before: boolean } | null {
  const m = NAMED.exec(name);
  if (!m) return null;
  const at = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  return Number.isNaN(at.getTime()) || stamp(at) !== name.slice(7, 23) ? null : { at, before: m[7] !== undefined };
}

/** The ISO week a moment falls in, by UTC: "2026-W53". The year is the week's, which at the turn of the year may not be the day's. */
function isoWeek(at: Date): string {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday); // the Thursday of its week decides the year
  const first = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  return `${day.getUTCFullYear()}-W${String(Math.ceil(((day.getTime() - first.getTime()) / 86_400_000 + 1) / 7)).padStart(2, "0")}`;
}

/**
 * Of these names, the backups to delete at `now`. Routine ones: the newest of each of the last 7 days that have one, and of
 * each of the last 4 weeks that have one, are kept. One made before a merge or upgrade is kept for 30 days. Any name this
 * doesn't make, and any dated after `now`, is never in the list.
 */
export function toDelete(names: string[], now: Date): string[] {
  const routine = names.map((name) => ({ name, made: madeAt(name) })).filter((b) => b.made && !b.made.before && b.made.at <= now).sort((a, b) => b.made!.at.getTime() - a.made!.at.getTime());
  const kept = new Set<string>();
  for (const [count, bucket] of [[KEEP_DAILY, (at: Date) => at.toISOString().slice(0, 10)], [KEEP_WEEKLY, isoWeek]] as const) {
    const seen = new Set<string>();
    for (const b of routine) {
      const key = bucket(b.made!.at);
      if (seen.has(key)) continue;
      if (seen.size === count) break;
      seen.add(key);
      kept.add(b.name);
    }
  }
  const before = names.filter((name) => { const made = madeAt(name); return made?.before && now.getTime() - made.at.getTime() > KEEP_BEFORE_DAYS * 86_400_000; });
  return [...routine.filter((b) => !kept.has(b.name)).map((b) => b.name), ...before].sort();
}

/** The backups folder, made 0700 if it isn't there and closed to others if it is. Refused if it is anything but a folder of this user's. */
function readyFolder(dir: string): void {
  if (!existsSync(dirname(dir))) throw new Error("There is no database there yet. Nothing was backed up.");
  let info;
  try {
    info = lstatSync(dir);
  } catch {
    mkdirSync(dir, { mode: 0o700 });
    info = lstatSync(dir);
  }
  if (!info.isDirectory()) throw new Error(`${dir} isn't a folder of its own (it is a link or a file). Nothing was backed up.`);
  if (process.getuid && info.uid !== process.getuid()) throw new Error(`${dir} belongs to another user. Nothing was backed up.`);
  if ((info.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/** A read of the database: its schema version and the rows in each table. */
function census(db: DatabaseSync): { version: number; rows: Record<string, number> } {
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  const rows: Record<string, number> = {};
  for (const t of tables) rows[t] = (db.prepare(`SELECT count(*) AS n FROM "${t.replace(/"/g, '""')}"`).get() as { n: number }).n;
  return { version: (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, rows };
}
const sameCensus = (a: ReturnType<typeof census>, b: ReturnType<typeof census>) => a.version === b.version && JSON.stringify(a.rows) === JSON.stringify(b.rows);

function writtenToDisk(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export interface Made { name: string; deleted: string[]; tables: number }

/**
 * Backs up the database at `path`. `before` marks one made before a merge or upgrade. `afterCopy` is for tests: it is
 * handed the copy as soon as it is made, before it is counted.
 */
export function makeBackup(o: { path?: string; before?: boolean; now?: Date; afterCopy?: (copy: string) => void } = {}): Made {
  const path = o.path ?? dbPath();
  if (!existsSync(path)) throw new Error("There is no database there yet. Nothing was backed up.");
  const dir = backupsDir(path);
  readyFolder(dir);
  const now = o.now ?? new Date();
  const name = `hearth-${stamp(now)}${o.before ? "-before" : ""}.db`;
  const partial = join(dir, `.hearth-${stamp(now)}-${randomBytes(6).toString("hex")}.partial`);
  // Left by one that was stopped half way: not touched until it is an hour old, in case it is still going.
  for (const left of readdirSync(dir)) {
    const at = join(dir, left);
    if (PARTIAL.test(left) && lstatSync(at).isFile() && Date.now() - lstatSync(at).mtimeMs > 3_600_000) unlinkSync(at);
  }

  // Its own read-only handle: `openReadOnly` also sets query_only, which VACUUM INTO won't run under. And a second
  // handle that only holds SQLite's write reservation while the copy is made and counted, so that nothing is saved in
  // between. It never writes. Readers carry on. The 5 seconds are how long a change WAITS for the reservation (and how
  // long the backup waits to take it), not how long the backup holds it: that is as long as the copy and the count
  // take. On a large database a change that would have to wait longer fails safely, with "database is locked", and
  // changes nothing.
  const source = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  const hold = new DatabaseSync(path, { allowExtension: false });
  try {
    source.exec("PRAGMA busy_timeout = 5000");
    hold.exec("PRAGMA busy_timeout = 5000");
    closeSync(openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    chmodSync(partial, 0o600); // whatever the umask
    let expected: ReturnType<typeof census>;
    hold.exec("BEGIN IMMEDIATE");
    try {
      const version = () => (source.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      const was = version();
      source.prepare("VACUUM INTO ?").run(partial);
      o.afterCopy?.(partial);
      expected = census(source);
      if (version() !== was) throw new Error("Hearth's data changed while it was copied. Nothing was kept; try again.");
    } finally {
      hold.exec("ROLLBACK");
    }
    const copy = new DatabaseSync(partial, { readOnly: true, allowExtension: false });
    try {
      const integrity = copy.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
      if (integrity.length !== 1 || integrity[0]!.integrity_check !== "ok") throw new Error("The copy failed SQLite's integrity check. Nothing was kept, and older backups are as they were.");
      if (!sameCensus(census(copy), expected)) throw new Error("The copy didn't hold what the database does. Nothing was kept, and older backups are as they were.");
    } catch (err) {
      throw /^The copy/.test((err as Error).message) ? err : new Error("The copy couldn't be read back. Nothing was kept, and older backups are as they were.");
    } finally {
      copy.close();
    }
    writtenToDisk(partial);
    // Given its name only now, and never over another.
    try {
      linkSync(partial, join(dir, name));
    } catch {
      throw new Error("A backup was already made this second. Nothing more was kept; try again in a moment.");
    }
    writtenToDisk(dir);
    return { name, deleted: prune(dir, now), tables: Object.keys(expected.rows).length };
  } finally {
    source.close();
    hold.close();
    // Named or not, the half-made file goes: a backup that was kept is its other name.
    for (const f of [partial, `${partial}-journal`]) rmSync(f, { force: true });
  }
}

/** The plain files in the folder: a link or a folder named like a backup is neither counted nor deleted. */
const plainFiles = (dir: string) => readdirSync(dir).filter((name) => { try { return lstatSync(join(dir, name)).isFile(); } catch { return false; } });

/** Deletes what `toDelete` lists, and only plain files: never through a link, never a folder. */
function prune(dir: string, now: Date): string[] {
  const deleted: string[] = [];
  for (const name of toDelete(plainFiles(dir), now)) {
    const at = join(dir, name);
    if (!lstatSync(at).isFile()) continue;
    unlinkSync(at);
    deleted.push(name);
  }
  return deleted;
}

/** When the newest backup beside the database at `path` was made, or null if there is none. Goes by the names, and reads nothing in them. */
export function newestBackup(path = dbPath()): Date | null {
  let names: string[];
  try {
    names = plainFiles(backupsDir(path));
  } catch {
    return null;
  }
  const times = names.map((n) => madeAt(n)?.at.getTime()).filter((t): t is number => t !== undefined);
  return times.length ? new Date(Math.max(...times)) : null;
}

export interface Drilled { file_version: number; version: number; tables: { name: string; rows: number }[] }

/**
 * Restores a backup into a new temporary 0700 folder, opens it as Hearth would (bringing a copy of an older one up to
 * date), counts what is in it, and deletes the folder. Says counts only. The file itself is only read.
 */
export function drillBackup(file: string, o: { opened?: (db: Db, path: string) => void } = {}): Drilled {
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error("That isn't a file. Nothing was restored.");
  const folder = mkdtempSync(join(tmpdir(), "hearth-drill-"));
  try {
    chmodSync(folder, 0o700);
    const copy = join(folder, "finance.db");
    copyFileSync(file, copy, constants.COPYFILE_EXCL);
    chmodSync(copy, 0o600);
    let fileVersion: number;
    try {
      // The file may be anyone's: no SQLite extension can be loaded by it, on this handle or the next.
      const read = new DatabaseSync(copy, { readOnly: true, allowExtension: false });
      try {
        o.opened?.(read, copy);
        const integrity = read.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
        if (integrity.length !== 1 || integrity[0]!.integrity_check !== "ok") throw new Error();
        fileVersion = (read.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      } finally {
        read.close();
      }
    } catch {
      throw new Error("That isn't a whole Hearth backup: SQLite can't read it, or it fails the integrity check. Nothing was restored.");
    }
    if (fileVersion > SCHEMA_VERSION) throw new Error(`That backup was made by a later release of Hearth (schema version ${fileVersion}; this one knows up to ${SCHEMA_VERSION}). Drill it with that release. Nothing was restored.`);
    let db: Db;
    try {
      db = openDb(copy);
    } catch {
      throw new Error("This Hearth can't open that backup. Nothing was restored.");
    }
    try {
      o.opened?.(db, copy);
      const { version, rows } = census(db);
      return { file_version: fileVersion, version, tables: Object.entries(rows).map(([name, n]) => ({ name, rows: n })) };
    } finally {
      db.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
