// Fills a throwaway database with a made-up household so the UI can be shown without real
// data. Everything is generated relative to today, so the demo never looks stale.
// Refuses to write anywhere but a demo folder, or to replace a file it did not make itself, so it
// can never touch real data: the rules are in src/demo-path.ts.
// --today=YYYY-MM-DD makes it as if it were run on that day: the same day gives the same household.
import { rmSync } from "node:fs";
import { setBudget } from "./budgets.ts";
import { inTransaction, openDb } from "./db.ts";
import { DEMO_MARKER, checkDemoTarget } from "./demo-path.ts";
import { accountId, addAccount, addPerson, addIncomeEvent, addIncomeSource, addTaxPayment, setBalance, setPayerSource, addStubContribution, setSourceAccount, setHolding, setSetting, setVest } from "./ledger.ts";
import { parseDate, today as todayStr } from "./money.ts";
import { addMonths, monthEnd } from "./spending.ts";

const path = process.env.FIN_DB;
if (!path) throw new Error("Set FIN_DB to where the demo database should go (the demo never uses the default location).");
if (checkDemoTarget(path) === "demo") {
  if (!process.argv.includes("--reset")) throw new Error(`${path} already exists. Pass --reset to replace it.`);
  rmSync(path);
}

const db = openDb(path);
setSetting(db, DEMO_MARKER.key, DEMO_MARKER.value); // first, so that even a seeding that stops half way can be replaced
const asked = process.argv.find((arg) => arg.startsWith("--today="));
const today = asked ? parseDate(asked.slice("--today=".length)) : todayStr();
const thisMonth = today.slice(0, 7);
const months = Array.from({ length: 12 }, (_, i) => addMonths(thisMonth, i - 11));

// Small seeded generator so every run produces the same household.
let state = 20261209;
const rand = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 100);
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
const day = (month: string, d: number) => `${month}-${String(d).padStart(2, "0")}`;

inTransaction(db, () => {
  addPerson(db, { name: "Alex", birthYear: Number(thisMonth.slice(0, 4)) - 36, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: Number(thisMonth.slice(0, 4)) - 34, relationship: "spouse" });

  // Month-end balances, oldest first. The last value of a 12-point series is today's balance;
  // the two 10-point series stop early so the UI has stale balances to flag.
  const accounts: [string, string, string, string, number[]][] = [
    ["Checking", "checking", "Example Credit Union", "joint", [9800, 10400, 11200, 10900, 11800, 11500, 12200, 12900, 12510, 12600, 13490, 12480]],
    ["Savings", "savings", "Example Credit Union", "joint", [32700, 33200, 33700, 34200, 34700, 35200, 35700, 36200, 36700, 37200, 37700, 38200]],
    ["Brokerage", "brokerage", "Sample Invest", "Alex", [112000, 115500, 113200, 119800, 125000, 123400, 130100, 136400, 131500, 139800, 148200, 148900]],
    ["401k", "401k", "Sample Invest", "Alex", [128000, 131500, 130200, 135400, 139900, 138600, 148300, 151900, 151200, 155900, 157400, 162300]],
    ["Roth IRA", "roth_ira", "Sample Invest", "Sam", [35200, 35900, 35500, 36600, 37500, 37300, 38900, 39700, 40600, 41750]],
    ["HSA", "hsa", "Demo Health", "Alex", [18200, 18600, 19100, 19500, 20100, 20600, 21200, 20500, 21990, 23630]],
    ["Car loan", "loan", "Example Credit Union", "joint", [19900, 19400, 18900, 18400, 17900, 17400, 16900, 16400, 15900, 15400, 14900, 14400]],
    // A card each, in their own name, paid off as they go: they change who paid for what, and nothing about net worth.
    ["Alex Card", "credit_card", "Example Credit Union", "Alex", Array<number>(12).fill(0)],
    ["Sam Card", "credit_card", "Example Credit Union", "Sam", Array<number>(12).fill(0)],
  ];
  for (const [name, type, institution, owner, series] of accounts) {
    addAccount(db, { name, type, institution, owner });
    series.forEach((dollars, i) =>
      setBalance(db, { account: name, balanceCents: dollars * 100, asOf: i === 11 ? today : monthEnd(months[i]!), source: "demo" }),
    );
  }

  const holdings: [string, string, number, string][] = [
    ["Brokerage", "ACME", 118400, "employer_stock"], ["Brokerage", "US-INDEX", 22300, "us_stock"], ["Brokerage", "CASH", 8200, "cash"],
    ["401k", "US-INDEX", 97300, "us_stock"], ["401k", "INTL-INDEX", 39550, "intl_stock"], ["401k", "BONDS", 25450, "bond"],
    ["Roth IRA", "US-INDEX", 33000, "us_stock"], ["Roth IRA", "INTL-INDEX", 8750, "intl_stock"],
    ["HSA", "BONDS", 8450, "bond"], ["HSA", "CASH", 15180, "cash"],
  ];
  // The employer stock is held as 320 shares at $370, which is also what the unvested shares are valued at.
  for (const [account, symbol, dollars, assetClass] of holdings) setHolding(db, { account, symbol, valueCents: dollars * 100, asOf: today, assetClass, quantity: symbol === "ACME" ? 320 : undefined });

  // RSUs still to vest: two grants, quarterly, tapering off over three years. Potential, not net worth.
  const brokerage = accountId(db, "Brokerage");
  [45, 45, 45, 45, 30, 30, 30, 30, 12, 12, 12, 12].forEach((shares, i) => setVest(db, { accountId: brokerage, symbol: "ACME", vestOn: day(addMonths(thisMonth, 3 * (i + 1) - 1), 15), shares }));

  // Income for the current tax year.
  addIncomeSource(db, { name: "Employer A", kind: "w2", owner: "Alex" });
  addIncomeSource(db, { name: "Employer B", kind: "w2", owner: "Sam" });
  addIncomeSource(db, { name: "Consulting", kind: "1099", owner: "Alex" });
  // The consulting client pays under its own name, which nothing but a person could tie to "Consulting".
  setPayerSource(db, "example labs ach payment", Number((db.prepare("SELECT id FROM income_sources WHERE name = 'Consulting'").get() as { id: number }).id));
  const share = (gross: number, pct: number) => Math.round((gross * pct) / 100);
  const consulting: Record<string, number> = { "02": 3500, "05": 4000, "08": 3000, "10": 4500, "11": 3500 };
  for (const month of months.filter((m) => m.slice(0, 4) === thisMonth.slice(0, 4))) {
    const mm = month.slice(5);
    const paid = (d: number) => day(month, d) <= today;
    if (paid(20)) {
      const g = 966667;
      addIncomeEvent(db, { source: "Employer A", paidOn: day(month, 20), type: "paycheck", grossCents: g, federalWithheldCents: share(g, 19), stateWithheldCents: share(g, 7.2), socialSecurityCents: share(g, 6.2), medicareCents: share(g, 1.45), sdiCents: share(g, 1.2), pretax401kCents: share(g, 10) });
    }
    if (paid(15)) {
      const g = 616667;
      addIncomeEvent(db, { source: "Employer B", paidOn: day(month, 15), type: "paycheck", grossCents: g, federalWithheldCents: share(g, 13), stateWithheldCents: share(g, 5), socialSecurityCents: share(g, 6.2), medicareCents: share(g, 1.45), sdiCents: share(g, 1.2) });
    }
    if (["03", "06", "09", "12"].includes(mm) && paid(1)) {
      const g = 1300000;
      addIncomeEvent(db, { source: "Employer A", paidOn: day(month, 1), type: "rsu_vest", grossCents: g, federalWithheldCents: share(g, 22), stateWithheldCents: share(g, 10.23), socialSecurityCents: share(g, 6.2), medicareCents: share(g, 1.45), symbol: "ACME", shares: 65 });
    }
    if (consulting[mm] && paid(10)) addIncomeEvent(db, { source: "Consulting", paidOn: day(month, 10), type: "1099_payment", grossCents: consulting[mm]! * 100 });
    if (["04", "06", "09"].includes(mm) && paid(15)) addTaxPayment(db, { taxYear: Number(month.slice(0, 4)), jurisdiction: "federal", paidOn: day(month, 15), amountCents: 100000 });
  }

  // Seven months of transactions: enough history for recurring charges to be detected.
  const insert = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, source, dedupe_key) VALUES (?, ?, ?, ?, ?, 'demo', ?)") as unknown as { run: (account: number, date: string, cents: number, description: string, category: string | null, key: string) => unknown };
  const [joint, alexCard, samCard] = [accountId(db, "Checking"), accountId(db, "Alex Card"), accountId(db, "Sam Card")];
  let n = 0;
  const spend = (date: string, cents: number, description: string, category: string, account = joint) => insert.run(account, date, -cents, description, category, `demo:${n++}`);
  // Who pays for what. Bills and groceries come out of joint Checking; a subscription or two, and about
  // two in three of the purchases people make for themselves, go on a card. It goes by turns and not by
  // rand(), which would change every amount after it.
  const cardFor: Record<string, number> = { "Demo AI Assistant": alexCard, "The Daily Placeholder": samCard };
  let turn = 0;
  const payer = (category: string) => (category === "Groceries" ? joint : [alexCard, samCard, joint][turn++ % 3]!);
  const recurring: [number, number, string, string][] = [
    [1, 285000, "Sample Court Apartments", "Housing"], [5, 50000, "Example CU Auto Loan", "Loan"], [2, 14200, "Placeholder Auto Insurance", "Insurance"],
    [4, 9000, "Demo Mobile", "Phone"], [6, 7000, "Example Internet", "Internet"],
    [1, 4500, "Sample Gym", "Subscriptions"], [3, 2300, "Samplecast Streaming", "Subscriptions"], [12, 2000, "Demo AI Assistant", "Subscriptions"],
    [5, 1700, "The Daily Placeholder", "Subscriptions"], [8, 1700, "Demotune Music Family", "Subscriptions"], [15, 1100, "Example Video", "Subscriptions"],
    [18, 1000, "Sample Cloud Storage", "Subscriptions"], [22, 500, "Demokey Passwords", "Subscriptions"],
  ];
  const adhoc: [number, string, [number, number], string[]][] = [
    [0.34, "Groceries", [32, 128], ["Demo Grocer #204", "Demo Grocer #377", "Example Foods"]],
    [0.05, "Groceries", [150, 228], ["Demo Warehouse"]],
    [0.4, "Dining", [9, 72], ["Sample Bistro", "Sample Taqueria", "Example Coffee", "Example Noodles", "Demo Bakery"]],
    [0.13, "Shopping", [18, 190], ["Example Outfitters", "Example & Sample Books", "Acme Hardware", "Demo Homewares"]],
    [0.1, "Gas", [38, 62], ["Sample Fuel #0412"]],
    [0.08, "Other", [8, 58], ["Sample Pharmacy", "Example Parking", "Demo Barbers"]],
  ];
  for (const month of months.slice(5)) {
    const lastDay = Number((month === thisMonth ? today : monthEnd(month)).slice(8));
    for (const [d, cents, name, category] of recurring) if (d <= lastDay) spend(day(month, d), cents, name, category, cardFor[name]);
    if (15 <= lastDay) spend(day(month, 15), between(104, 132), "Example Power & Water", "Utilities");
    if (21 <= lastDay) spend(day(month, 21), 50000, "Transfer to Savings", "Transfer");
    for (const [d, cents, name] of [[5, 365000, "Payroll Employer A"], [20, 365000, "Payroll Employer A"], [15, 470000, "Payroll Employer B"]] as const) {
      if (d <= lastDay) insert.run(joint, day(month, d), cents, name, "Income", `demo:${n++}`);
    }
    // Money in beyond the paychecks: a client who pays some months, and this month two payers
    // never seen before, one that reads like a second job and one that doesn't say what it is.
    const mm = month.slice(5);
    if (consulting[mm] && 12 <= lastDay) insert.run(joint, day(month, 12), consulting[mm]! * 100, "Example Labs ACH Payment", "Income", `demo:${n++}`);
    if (month === thisMonth) {
      if (3 <= lastDay) insert.run(joint, day(month, 3), 64000, "Sample Tutoring Payroll", null, `demo:${n++}`);
      if (4 <= lastDay) insert.run(joint, day(month, 4), 180000, "Example Studio", null, `demo:${n++}`);
    }
    // A subscription too new to be recognised (two charges so far), and filed by the bank under a vague category.
    if (month >= addMonths(thisMonth, -1) && 2 <= lastDay) spend(day(month, 2), 1499, "Demo Game Pass", "Other");
    for (let d = 1; d <= lastDay; d++) {
      for (const [chance, category, [lo, hi], merchants] of adhoc) if (rand() < chance) spend(day(month, d), between(lo, hi), pick(merchants), category, payer(category));
    }
  }
  // Budgets as a household might type them. From the middle of the month, whichever day it is, two have been
  // passed (Dining and Subscriptions) and one is close (Phone).
  for (const [category, amount] of [["Groceries", 1000], ["Dining", 250], ["Gas", 160], ["Subscriptions", 100], ["Phone", 100]] as const) setBudget(db, category, amount * 100);

  // Last month's Employer A pay as two pay stubs, one for each deposit: what an employer that pays twice
  // a month looks like once its stubs are in. This month's deposit is left waiting for its stub.
  const lastMonth = addMonths(thisMonth, -1);
  const employerA = (db.prepare("SELECT id FROM income_sources WHERE name = 'Employer A'").get() as { id: number }).id;
  db.prepare("DELETE FROM income_events WHERE source_id = ? AND type = 'paycheck' AND paid_on LIKE ?").run(employerA, `${lastMonth}-%`);
  // Employer A's 401(k) money goes to the 401k account: the tie the next stub will suggest again.
  const k401 = accountId(db, "401k");
  setSourceAccount(db, employerA, "401k", k401);
  for (const t of db.prepare("SELECT id, posted_on FROM transactions WHERE description = 'Payroll Employer A' AND posted_on LIKE ?").all(`${lastMonth}-%`) as { id: number; posted_on: string }[]) {
    const event = addIncomeEvent(db, {
      source: "Employer A", paidOn: t.posted_on, type: "paycheck", grossCents: 550000, federalWithheldCents: 82500, stateWithheldCents: 27500,
      socialSecurityCents: 34100, medicareCents: 7975, sdiCents: 6600, pretax401kCents: 26325, netCents: 365000, transactionId: t.id,
    });
    // Already reflected in the 401k balances above, so these read as accepted.
    addStubContribution(db, { eventId: event, kind: "401k", amountCents: 26325 + 13163, employerCents: 13163, accountId: k401 });
    db.prepare("UPDATE stub_contributions SET state = 'applied' WHERE event_id = ?").run(event);
  }
});

console.log(`Demo household written to ${path}`);
