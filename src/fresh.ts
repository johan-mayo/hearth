// Starting over with a new, empty database. The one already there is never deleted or
// overwritten: with --force-new it is renamed aside, in the same folder, readable only by you.
import { chmodSync, existsSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { dbPath, openDb } from "./db.ts";
import { addPerson } from "./ledger.ts";

/** Files SQLite may keep beside a database while it is in use; they move with it. */
const SIDECARS = ["-wal", "-shm", "-journal"];
const stamp = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export interface FreshPlan {
  path: string;
  /** Where the existing database goes, or null when there is none. */
  backup: string | null;
  owner: string | null;
  dry_run: boolean;
  /** Set when the folder holding the database is open to other users of this machine. */
  folder_note: string | null;
}

/**
 * Creates a new, empty database at the usual place (FIN_DB, or the data folder). If one is
 * already there this refuses, unless `forceNew` is set, in which case the old file is first
 * renamed to `<name>.bak-<time>` beside it and left at 0600. With `dryRun` nothing is touched.
 */
export function freshDatabase(o: { forceNew?: boolean; dryRun?: boolean; owner?: string; now?: Date } = {}): FreshPlan {
  const path = dbPath();
  const exists = existsSync(path);
  const owner = o.owner?.trim() || null;
  if (owner?.toLowerCase() === "joint") throw new Error(`"joint" is not a person's name.`);
  if (exists && !o.forceNew) {
    throw new Error(`A database already exists at ${path}. Nothing was changed. To set it aside as a backup and start a new one, run: fin init --fresh --force-new`);
  }
  const backup = exists ? `${path}.bak-${stamp(o.now ?? new Date())}` : null;
  if (backup && [backup, ...SIDECARS.map((s) => backup + s)].some((f) => existsSync(f))) throw new Error(`${backup} already exists. Nothing was changed; try again in a moment.`);
  const folder = dirname(path);
  const open = existsSync(folder) && (statSync(folder).mode & 0o077) !== 0;
  const plan: FreshPlan = {
    path, backup, owner, dry_run: o.dryRun === true,
    folder_note: open ? `${folder} can be read by other users of this machine. The database files are private (0600), but the folder is not; "chmod 700" it if it holds nothing else.` : null,
  };
  if (o.dryRun) return plan;

  if (backup) {
    renameSync(path, backup);
    chmodSync(backup, 0o600);
    for (const s of SIDECARS) if (existsSync(path + s)) { renameSync(path + s, backup + s); chmodSync(backup + s, 0o600); }
  }
  const db = openDb(path);
  try {
    if (owner) addPerson(db, { name: owner, birthYear: null, relationship: "self" });
  } finally {
    db.close();
  }
  return plan;
}
