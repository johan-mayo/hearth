// A made-up household for the Recurring list, in a database a test names: two people, and what they are charged.
import { openDb } from "../../src/db.ts";
import { addAccount, addPerson } from "../../src/ledger.ts";
import { recurringItems, recurringSuggestions } from "../../src/recurring.ts";
import { addMonths } from "../../src/spending.ts";

const TODAY = "2026-12-14";

/** Alex and Sam, with a joint account and a card each. */
export function renewals(path: string) {
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  const samId = addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const joint = addAccount(db, { name: "Checking", type: "checking" });
  const alex = addAccount(db, { name: "Alex Card", type: "credit_card", owner: "Alex" });
  const sam = addAccount(db, { name: "Sam Card", type: "credit_card", owner: "Sam" });
  let key = 0;
  const charge = (date: string, dollars: number, description: string, category: string | null = null, account = joint) =>
    db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)").run(account, date, -Math.round(dollars * 100), description, category, `k${key++}`);
  /** The same charge on a day of each of the last few months, this one (0) or the one before (1) last. */
  const monthly = (day: number, dollars: number, description: string, category: string | null = null, account = joint, months = 5, ago = 1) => {
    for (let i = months - 1; i >= 0; i--) charge(`${addMonths("2026-12", -ago - i)}-${String(day).padStart(2, "0")}`, dollars, description, category, account);
  };
  const keep = (fields: Record<string, string | number | null>) => {
    const row = { name: "Something", section: "subscription", amount_cents: 1000, cadence: "monthly", status: "active", origin: "manual", ...fields };
    return Number(db.prepare(`INSERT INTO recurring_items (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row)).lastInsertRowid);
  };
  const suggested = (who?: string, today = TODAY) => Object.fromEntries(recurringSuggestions(db, today, who).map((s) => [s.merchant, s]));
  return { db, path, joint, alex, sam, samId, charge, monthly, keep, suggested, items: (today = TODAY, who?: string) => recurringItems(db, today, who) };
}
