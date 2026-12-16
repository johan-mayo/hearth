// Where the demo household may be written. The seeder replaces a whole database file, so before it
// touches one, both of these have to hold, and one thing must not:
//
//   - The file is in a demo folder: `.demo/` (git-ignored), or a test's own `hearth-demo-…`
//     folder under the system's temporary one.
//   - If there is a file there already, it carries the marker the seeder leaves in its settings.
//   - It is not in Hearth's data folder, however it was spelled or linked to. This is asked first,
//     and nothing (a flag, FIN_DB, XDG_DATA_HOME, HOME) turns it off.
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { openReadOnly } from "./db.ts";

/** The row in `settings` that says a database holds the made-up household. */
export const DEMO_MARKER = { key: "demo_household", value: "synthetic" };

/** A path with every link along it followed, as far as it exists. */
function real(path: string): string {
  const full = resolve(path);
  if (existsSync(full)) return realpathSync(full);
  const parent = dirname(full);
  return parent === full ? full : join(real(parent), basename(full));
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + sep);

/** Every place the real data could be: the account's own home folder as well as what the environment says. */
function dataFolders(): string[] {
  const homes = [userInfo().homedir, homedir()].map((home) => join(home, ".local", "share"));
  return [...homes, ...(process.env.XDG_DATA_HOME ? [process.env.XDG_DATA_HOME] : [])].map((share) => real(join(share, "home-finance")));
}

function hasMarker(path: string): boolean {
  let db;
  try {
    db = openReadOnly(path);
    return (db.prepare("SELECT value FROM settings WHERE key = ?").get(DEMO_MARKER.key) as { value: string } | undefined)?.value === DEMO_MARKER.value;
  } catch {
    return false; // not a database, or not one of Hearth's
  } finally {
    db?.close();
  }
}

/** Throws unless the demo may be written at `path`. Says whether a demo is there already. Changes nothing. */
export function checkDemoTarget(path: string): "new" | "demo" {
  const target = real(path);
  const folders = dataFolders();
  if (folders.some((folder) => inside(target, folder))) throw new Error("That is Hearth's data folder, where the real database lives. The demo is never written there.");
  const folder = dirname(target);
  const temporary = real(tmpdir());
  const isDemoFolder = basename(folder) === ".demo" || (dirname(folder) === temporary && basename(folder).startsWith("hearth-demo-"));
  if (!isDemoFolder) throw new Error("The demo is only written in a .demo folder, for example FIN_DB=.demo/finance.db. Nothing was changed.");
  // A link that leads nowhere does not "exist", and writing through it would make the file at its other end.
  const link = lstatSync(resolve(path), { throwIfNoEntry: false });
  if (link?.isSymbolicLink()) throw new Error("That is a link to somewhere else. The demo is only written to a file of its own. Nothing was changed.");
  if (!link) return "new";
  // The same file under a second name (a hard link) has no path to give it away.
  if (!link.isFile() || statSync(target).nlink > 1 || !hasMarker(target)) {
    throw new Error("The file there was not made by the demo seeder, so it is left alone. If it is an old demo, delete it yourself and run this again.");
  }
  return "demo";
}
