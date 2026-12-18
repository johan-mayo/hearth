// A change made whole or not at all. It is apart from src/db.ts because it needs nothing of Node's, so that what
// uses it can be in the public demo, which runs in a browser.
import type { Db } from "./db.ts";

/** All of it or none of it, inside a transaction or not: for what must never be half done, whoever calls it. */
export function asOne<T>(db: Db, fn: () => T): T {
  db.exec("SAVEPOINT as_one");
  try {
    const result = fn();
    db.exec("RELEASE as_one");
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK TO as_one; RELEASE as_one"); } catch { notUndone(db); }
    throw err;
  }
}

/**
 * For when going back failed. What went wrong is still the first error, and is what the caller hears of. Some faults make
 * SQLite undo everything by itself, and then there was nothing left to go back to. Otherwise the work is still there half
 * done, and whatever was saved next would save it too: so the handle is closed, which undoes it all and lets others write.
 * Whoever opened it opens another for the next change, and looks at `isOpen` before closing this one.
 */
export function notUndone(db: Db): void {
  if (db.isOpen && db.isTransaction) db.close();
}
