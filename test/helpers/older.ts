// A database as an earlier Hearth would have left it: src/db.ts itself, made to stop after an earlier
// migration. And what is in a database, so that two can be compared.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Db, openReadOnly } from "../../src/db.ts";

type Row = Record<string, unknown>;
export const version = (db: Db) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
export const schema = (db: Db) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => ({ ...r })) as { type: string; name: string; sql: string }[];
/** Every row of every table, or of the tables named. */
export const everything = (db: Db, tables = schema(db).filter((t) => t.type === "table").map((t) => t.name)): Record<string, Row[]> =>
  Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all().map((r) => ({ ...r }))]));

/** `openDb` as it was when there were only so many migrations. The copy of the file goes in `dir`. */
export async function openAsOf(migrations: number, dir: string): Promise<(path: string) => Db> {
  const source = readFileSync(join(import.meta.dirname, "../../src/db.ts"), "utf8");
  const older = source.replaceAll("MIGRATIONS.length", String(migrations));
  if (older === source) throw new Error("src/db.ts no longer counts its migrations the way this expects");
  const file = join(dir, `db-${migrations}.mts`);
  // What it takes from beside it is still where it was.
  writeFileSync(file, older.replace(/ from "\.\/([\w-]+\.ts)"/g, (_, name: string) => ` from ${JSON.stringify(new URL(`../../src/${name}`, import.meta.url).href)}`));
  return ((await import(pathToFileURL(file).href)) as { openDb: (path: string) => Db }).openDb;
}

/** Puts every row another database has, in the tables both of them have, into this one. */
export function copyInto(db: Db, from: string): void {
  const source = openReadOnly(from);
  const tables = schema(db).filter((t) => t.type === "table").map((t) => t.name);
  db.exec("PRAGMA foreign_keys = OFF");
  for (const [table, rows] of Object.entries(everything(source, tables))) {
    db.exec(`DELETE FROM "${table}"`);
    for (const row of rows) db.prepare(`INSERT INTO "${table}" (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...(Object.values(row) as string[]));
  }
  db.exec("PRAGMA foreign_keys = ON");
  source.close();
}
