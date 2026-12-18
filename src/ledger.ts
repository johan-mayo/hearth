// Everything that writes to the database. Used by the CLI and the web UI's account setup;
// the MCP server never imports this.
import type { Db } from "./db.ts";

export const ACCOUNT_TYPES = {
  checking: { class: "asset", tax: "taxable" },
  savings: { class: "asset", tax: "taxable" },
  brokerage: { class: "asset", tax: "taxable" },
  crypto: { class: "asset", tax: "taxable" },
  "401k": { class: "asset", tax: "pre_tax" },
  ira: { class: "asset", tax: "pre_tax" },
  roth_401k: { class: "asset", tax: "roth" },
  roth_ira: { class: "asset", tax: "roth" },
  hsa: { class: "asset", tax: "hsa" },
  property: { class: "asset", tax: "none" },
  vehicle: { class: "asset", tax: "none" },
  other_asset: { class: "asset", tax: "none" },
  credit_card: { class: "liability", tax: "none" },
  loan: { class: "liability", tax: "none" },
  mortgage: { class: "liability", tax: "none" },
  other_liability: { class: "liability", tax: "none" },
} as const;

export type AccountType = keyof typeof ACCOUNT_TYPES;
export const TAX_TREATMENTS = ["taxable", "pre_tax", "roth", "hsa", "none"] as const;
/** What a holding is. Single companies (employer_stock, stock) are what the concentration warning watches. */
export const ASSET_CLASSES = ["employer_stock", "stock", "us_stock", "intl_stock", "bond", "target_date", "fund", "real_estate", "cash", "crypto"] as const;
/** How someone relates to the first person in the household ('self'). */
export const RELATIONSHIPS = ["self", "spouse", "domestic_partner", "partner", "dependent", "other"] as const;
export const INCOME_KINDS = ["w2", "1099", "business", "other"] as const;
export const INCOME_EVENT_TYPES = ["paycheck", "bonus", "rsu_vest", "1099_payment", "business", "other"] as const;

function lookupId(db: Db, table: "accounts" | "income_sources", name: string): number {
  const row = db.prepare(`SELECT id FROM ${table} WHERE name = ?`).get(name) as { id: number } | undefined;
  if (row) return row.id;
  const known = (db.prepare(`SELECT name FROM ${table} ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
  const what = table === "accounts" ? "account" : "income source";
  throw new Error(`No ${what} named "${name}". Known: ${known.join(", ") || "(none yet)"}`);
}

export const accountId = (db: Db, name: string) => lookupId(db, "accounts", name);

export function addAccount(
  db: Db,
  a: { name: string; type: string; institution?: string; owner?: string; taxTreatment?: string; notes?: string },
): number {
  const defaults = ACCOUNT_TYPES[a.type as AccountType];
  if (!defaults) throw new Error(`Unknown account type "${a.type}". Use one of: ${Object.keys(ACCOUNT_TYPES).join(", ")}`);
  const result = db
    .prepare("INSERT INTO accounts (name, institution, type, class, tax_treatment, owner, notes) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(a.name, a.institution ?? null, a.type, defaults.class, a.taxTreatment ?? defaults.tax, a.owner ?? "joint", a.notes ?? null);
  return Number(result.lastInsertRowid);
}

/** Edits an account's details. The type may change only within what you own or within what you owe. */
export function updateAccount(
  db: Db,
  id: number,
  c: { name?: string; type?: string; institution?: string | null; owner?: string; taxTreatment?: string },
): void {
  const current = db.prepare("SELECT type, class FROM accounts WHERE id = ?").get(id) as { type: string; class: string } | undefined;
  if (!current) throw new Error(`No account with id ${id}`);
  const set: Record<string, string | null> = {};
  if (c.name !== undefined) set.name = c.name;
  if (c.institution !== undefined) set.institution = c.institution;
  if (c.owner !== undefined) set.owner = c.owner;
  if (c.taxTreatment !== undefined) set.tax_treatment = c.taxTreatment;
  if (c.type !== undefined && c.type !== current.type) {
    const next = ACCOUNT_TYPES[c.type as AccountType];
    if (!next) throw new Error(`Unknown account type "${c.type}". Use one of: ${Object.keys(ACCOUNT_TYPES).join(", ")}`);
    // Balances are stored unsigned, so moving an account across this line would flip what its history means.
    if (next.class !== current.class) throw new Error(`A ${current.type} account can't become a ${c.type}; close it and add a new one.`);
    set.type = c.type;
    if (c.taxTreatment === undefined) set.tax_treatment = next.tax;
  }
  const columns = Object.keys(set);
  if (columns.length === 0) return;
  db.prepare(`UPDATE accounts SET ${columns.map((col) => `${col} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(set), id);
}

/** A closed account drops out of net worth from that day on but keeps its history. Pass null to reopen. */
export function setAccountClosed(db: Db, id: number, closedOn: string | null): void {
  db.prepare("UPDATE accounts SET closed_on = ? WHERE id = ?").run(closedOn, id);
}

/** Records the balance for a day, replacing any earlier value for that same day. */
export function setBalance(db: Db, b: { account: string; balanceCents: number; asOf: string; source?: string }): void {
  db.prepare(
    `INSERT INTO balance_snapshots (account_id, as_of, balance_cents, source) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, as_of) DO UPDATE SET
       balance_cents = excluded.balance_cents, source = excluded.source, recorded_at = datetime('now')`,
  ).run(accountId(db, b.account), b.asOf, b.balanceCents, b.source ?? "manual");
}

export function setHolding(
  db: Db,
  h: { account: string; symbol: string; valueCents: number; asOf: string; quantity?: number; costBasisCents?: number; assetClass?: string },
): void {
  db.prepare(
    `INSERT INTO holdings (account_id, as_of, symbol, quantity, value_cents, cost_basis_cents, asset_class) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, as_of, symbol) DO UPDATE SET
       quantity = excluded.quantity, value_cents = excluded.value_cents,
       cost_basis_cents = excluded.cost_basis_cents, asset_class = excluded.asset_class`,
  ).run(accountId(db, h.account), h.asOf, h.symbol.toUpperCase(), h.quantity ?? null, h.valueCents, h.costBasisCents ?? null, h.assetClass ?? null);
}

export interface PersonDetails { name: string; birthYear: number | null; relationship: string }

export function addPerson(db: Db, p: PersonDetails): number {
  return Number(db.prepare("INSERT INTO people (name, birth_year, relationship) VALUES (?, ?, ?)").run(p.name, p.birthYear, p.relationship).lastInsertRowid);
}

/** What an undo on the Recurring list would put back can name the person too, and nobody is to come back under a name that is gone. */
const forgetRecurringUndos = (db: Db): void => { db.prepare("DELETE FROM recurring_undos").run(); };

/** Owners are recorded by name, so a new name is carried over to everything the person owns. */
export function updatePerson(db: Db, id: number, p: PersonDetails): void {
  const current = db.prepare("SELECT name FROM people WHERE id = ?").get(id) as { name: string } | undefined;
  if (!current) throw new Error(`No person with id ${id}`);
  db.prepare("UPDATE people SET name = ?, birth_year = ?, relationship = ? WHERE id = ?").run(p.name, p.birthYear, p.relationship, id);
  if (current.name !== p.name) {
    db.prepare("UPDATE accounts SET owner = ? WHERE owner = ? COLLATE NOCASE").run(p.name, current.name);
    db.prepare("UPDATE income_sources SET owner = ? WHERE owner = ? COLLATE NOCASE").run(p.name, current.name);
    db.prepare("UPDATE recurring_items SET owner = ? WHERE owner = ? COLLATE NOCASE").run(p.name, current.name);
    forgetRecurringUndos(db);
  }
}

/** Only someone who owns nothing can be removed; what they own has to be moved or closed first. */
export function removePerson(db: Db, id: number): void {
  const person = db.prepare("SELECT name FROM people WHERE id = ?").get(id) as { name: string } | undefined;
  if (!person) return;
  const owns = db.prepare("SELECT (SELECT COUNT(*) FROM accounts WHERE owner = ? COLLATE NOCASE) + (SELECT COUNT(*) FROM income_sources WHERE owner = ? COLLATE NOCASE) AS n").get(person.name, person.name) as { n: number };
  if (owns.n > 0) throw new Error(`${person.name} still has accounts or income on record. Give those to someone else first.`);
  // A recurring item said to be theirs goes back to whoever owns the account that pays it.
  db.prepare("UPDATE recurring_items SET owner = NULL, owner_set = 0 WHERE owner = ? COLLATE NOCASE").run(person.name);
  forgetRecurringUndos(db);
  db.prepare("DELETE FROM people WHERE id = ?").run(id);
}

/** One vest of unvested shares. A second entry for the same stock and day replaces the first. */
export function setVest(db: Db, v: { accountId: number; symbol: string; vestOn: string; shares: number }): void {
  db.prepare(
    `INSERT INTO vesting (account_id, symbol, vest_on, shares) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, symbol, vest_on) DO UPDATE SET shares = excluded.shares`,
  ).run(v.accountId, v.symbol.toUpperCase(), v.vestOn, v.shares);
}

export function removeVest(db: Db, accountId: number, vestId: number): void {
  db.prepare("DELETE FROM vesting WHERE id = ? AND account_id = ?").run(vestId, accountId);
}

/** A plan's schedule is a snapshot, so a new one replaces every vest still to come for the account. Past ones are kept. */
export function replaceVesting(db: Db, accountId: number, vests: { symbol: string; vest_on: string; shares: number }[], after: string): void {
  db.prepare("DELETE FROM vesting WHERE account_id = ? AND vest_on > ?").run(accountId, after);
  for (const v of vests) setVest(db, { accountId, symbol: v.symbol, vestOn: v.vest_on, shares: v.shares });
}

export function setSharePrice(db: Db, p: { symbol: string; priceCents: number; asOf: string }): void {
  db.prepare("INSERT INTO share_prices (symbol, price_cents, as_of) VALUES (?, ?, ?) ON CONFLICT (symbol) DO UPDATE SET price_cents = excluded.price_cents, as_of = excluded.as_of")
    .run(p.symbol.toUpperCase(), p.priceCents, p.asOf);
}

export function addIncomeSource(db: Db, s: { name: string; kind: string; owner: string; notes?: string }): number {
  if (!(INCOME_KINDS as readonly string[]).includes(s.kind)) {
    throw new Error(`Unknown income kind "${s.kind}". Use one of: ${INCOME_KINDS.join(", ")}`);
  }
  const result = db.prepare("INSERT INTO income_sources (name, kind, owner, notes) VALUES (?, ?, ?, ?)").run(s.name, s.kind, s.owner, s.notes ?? null);
  return Number(result.lastInsertRowid);
}

export interface IncomeEvent {
  source: string;
  paidOn: string;
  type: string;
  grossCents: number;
  federalWithheldCents?: number;
  stateWithheldCents?: number;
  socialSecurityCents?: number;
  medicareCents?: number;
  sdiCents?: number;
  pretax401kCents?: number;
  hsaCents?: number;
  symbol?: string;
  shares?: number;
  notes?: string;
  /** From a pay stub: the take-home amount, and the bank deposit it arrived as. */
  netCents?: number;
  transactionId?: number;
}

export function addIncomeEvent(db: Db, e: IncomeEvent): number {
  if (!(INCOME_EVENT_TYPES as readonly string[]).includes(e.type)) {
    throw new Error(`Unknown income type "${e.type}". Use one of: ${INCOME_EVENT_TYPES.join(", ")}`);
  }
  const result = db
    .prepare(
      `INSERT INTO income_events (source_id, paid_on, type, gross_cents, federal_withheld_cents, state_withheld_cents,
         social_security_cents, medicare_cents, sdi_cents, pretax_401k_cents, hsa_cents, symbol, shares, notes, net_cents, transaction_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      lookupId(db, "income_sources", e.source), e.paidOn, e.type, e.grossCents,
      e.federalWithheldCents ?? 0, e.stateWithheldCents ?? 0, e.socialSecurityCents ?? 0, e.medicareCents ?? 0,
      e.sdiCents ?? 0, e.pretax401kCents ?? 0, e.hsaCents ?? 0, e.symbol?.toUpperCase() ?? null, e.shares ?? null, e.notes ?? null,
      e.netCents ?? null, e.transactionId ?? null,
    );
  return Number(result.lastInsertRowid);
}

/** One of Hearth's own settings, or undefined when it has never been set. */
export function getSetting(db: Db, key: string): string | undefined {
  return (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}
export function setSetting(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

export const CONTRIBUTION_KINDS = ["401k", "hsa", "rsu"] as const;
export type ContributionKind = (typeof CONTRIBUTION_KINDS)[number];

/** Remembers which account an income stream's 401(k), HSA or vested shares go to, for the next stub to suggest. */
export function setSourceAccount(db: Db, sourceId: number, kind: ContributionKind, accountId: number): void {
  db.prepare("INSERT INTO source_accounts (source_id, kind, account_id) VALUES (?, ?, ?) ON CONFLICT (source_id, kind) DO UPDATE SET account_id = excluded.account_id").run(sourceId, kind, accountId);
}

/** Records what a pay stub says went into an account, as a suggestion. */
export function addStubContribution(db: Db, c: { eventId: number; kind: ContributionKind; amountCents: number; employerCents: number; accountId: number | null }): void {
  db.prepare("INSERT INTO stub_contributions (event_id, kind, amount_cents, employer_cents, account_id, state) VALUES (?, ?, ?, ?, ?, ?)")
    .run(c.eventId, c.kind, c.amountCents, c.employerCents, c.accountId, "suggested");
}

/**
 * Accepts a suggested contribution: the account's balance on the pay date becomes what it was
 * before plus the contribution. Refused when the account already has a newer balance, which
 * came from the account itself and so already includes the money.
 */
export function applyStubContribution(db: Db, id: number): { account_id: number; balance_cents: number; as_of: string } {
  const c = db
    .prepare("SELECT c.kind, c.amount_cents, c.account_id, c.state, e.paid_on FROM stub_contributions c JOIN income_events e ON e.id = c.event_id WHERE c.id = ?")
    .get(id) as { kind: string; amount_cents: number; account_id: number | null; state: string; paid_on: string } | undefined;
  if (!c) throw new Error("No such suggestion");
  if (c.state === "applied") throw new Error("That has already been added to the account");
  if (c.kind === "rsu") throw new Error("Vested shares come in with the account's positions, not as an amount added to its balance");
  if (c.account_id === null) throw new Error("Choose which account this goes into first");
  const latest = db.prepare("SELECT as_of, balance_cents FROM balance_snapshots WHERE account_id = ? ORDER BY as_of DESC LIMIT 1").get(c.account_id) as { as_of: string; balance_cents: number } | undefined;
  if (latest && latest.as_of > c.paid_on) throw new Error(`The account's balance from ${latest.as_of} is newer than this paycheck, so it should already include it`);
  const balance = (latest?.balance_cents ?? 0) + c.amount_cents;
  db.prepare(
    `INSERT INTO balance_snapshots (account_id, as_of, balance_cents, source) VALUES (?, ?, ?, 'paystub')
     ON CONFLICT (account_id, as_of) DO UPDATE SET balance_cents = excluded.balance_cents, source = excluded.source, recorded_at = datetime('now')`,
  ).run(c.account_id, c.paid_on, balance);
  db.prepare("UPDATE stub_contributions SET state = 'applied' WHERE id = ?").run(id);
  return { account_id: c.account_id, balance_cents: balance, as_of: c.paid_on };
}

/** Sets a suggestion aside (or brings it back), or points it at a different account. An applied one stays applied. */
export function changeStubContribution(db: Db, id: number, change: { dismissed?: boolean; accountId?: number }): void {
  const c = db.prepare("SELECT c.state, c.kind, e.source_id FROM stub_contributions c JOIN income_events e ON e.id = c.event_id WHERE c.id = ?").get(id) as { state: string; kind: ContributionKind; source_id: number } | undefined;
  if (!c) throw new Error("No such suggestion");
  if (c.state === "applied") throw new Error("That has already been added to the account");
  if (change.accountId !== undefined) {
    if (!db.prepare("SELECT 1 FROM accounts WHERE id = ? AND class = 'asset'").get(change.accountId)) throw new Error("No such account");
    db.prepare("UPDATE stub_contributions SET account_id = ?, state = 'suggested' WHERE id = ?").run(change.accountId, id);
    setSourceAccount(db, c.source_id, c.kind, change.accountId);
  }
  if (change.dismissed !== undefined) db.prepare("UPDATE stub_contributions SET state = ? WHERE id = ?").run(change.dismissed ? "dismissed" : "suggested", id);
}

/** Asked of income that was entered by hand: it is not a pay stub, so what is done to pay stubs is not done to it. */
export class NotAPayStubError extends Error {
  constructor() { super("That income was entered by hand and is not a pay stub, so it can't be removed or tied to a deposit here"); }
}

/**
 * Finds a pay stub, and refuses anything else. A pay stub is an income event that belongs to
 * one bank deposit, or one saved with its take-home pay to wait for that deposit; saving a
 * stub always records one or the other. An event with neither was entered by hand
 * (`fin income add`) and is not a stub, and neither is a vest.
 */
function payStubEvent(db: Db, eventId: number): { transaction_id: number | null } {
  const event = db.prepare("SELECT type, net_cents, transaction_id FROM income_events WHERE id = ?").get(eventId) as { type: string; net_cents: number | null; transaction_id: number | null } | undefined;
  if (!event || event.type === "rsu_vest") throw new Error("No pay stub with that id");
  if (event.transaction_id === null && event.net_cents === null) throw new NotAPayStubError();
  return event;
}

/** Takes back a pay stub, whether it belongs to a bank deposit or is still waiting for one. Income entered any other way is left alone. */
export function removePayStub(db: Db, eventId: number): void {
  payStubEvent(db, eventId);
  db.prepare("DELETE FROM income_events WHERE id = ?").run(eventId);
}

/**
 * Ties a stub that was saved before its paycheck showed up in the bank to the deposit it
 * describes. From then on it stands for that one deposit, not for the whole month.
 */
export function tiePayStub(db: Db, eventId: number, transactionId: number): void {
  const event = payStubEvent(db, eventId);
  if (event.transaction_id !== null) throw new Error("That pay stub already belongs to a deposit");
  if (db.prepare("SELECT 1 FROM income_events WHERE transaction_id = ?").get(transactionId)) throw new Error("That deposit already has a pay stub");
  db.prepare("UPDATE income_events SET transaction_id = ? WHERE id = ?").run(transactionId, eventId);
  setStubSkip(db, transactionId, false);
}

/** Says a deposit has no pay stub to add (or takes that back), so it is no longer asked for. */
export function setStubSkip(db: Db, transactionId: number, skip: boolean): void {
  if (skip) db.prepare("INSERT OR IGNORE INTO stub_skips (transaction_id) VALUES (?)").run(transactionId);
  else db.prepare("DELETE FROM stub_skips WHERE transaction_id = ?").run(transactionId);
}

export function addTaxPayment(db: Db, p: { taxYear: number; jurisdiction: string; paidOn: string; amountCents: number; notes?: string }): void {
  if (p.jurisdiction !== "federal" && p.jurisdiction !== "state") throw new Error(`Jurisdiction must be "federal" or "state"`);
  db.prepare("INSERT INTO tax_payments (tax_year, jurisdiction, paid_on, amount_cents, notes) VALUES (?, ?, ?, ?, ?)").run(
    p.taxYear, p.jurisdiction, p.paidOn, p.amountCents, p.notes ?? null,
  );
}

/** Goes back to inferring whether a merchant's charges are a bill, a subscription, or one-off. */
export function clearRecurringOverride(db: Db, merchant: string): void {
  db.prepare("DELETE FROM recurring_overrides WHERE merchant = ?").run(merchant);
}

/**
 * Says what deposits from a payer are: recurring income, a one-off, or not income. Null goes back to inferring it.
 * Nothing else writes income_overrides (test/receipt.test.ts looks), so no answer changes without its receipt going.
 */
export function setIncomeOverride(db: Db, payer: string, kind: string | null, receipt?: string): void {
  if (kind !== null && kind !== "recurring" && kind !== "one_off" && kind !== "not_income") throw new Error('Kind must be "recurring", "one_off", or "not_income"');
  // Whatever could undo the answer that was there is used up, or cannot undo this one, even if it says the same.
  db.prepare("DELETE FROM income_override_receipts WHERE payer = ?").run(payer);
  if (kind === null) {
    db.prepare("DELETE FROM income_overrides WHERE payer = ?").run(payer);
    return;
  }
  db.prepare("INSERT INTO income_overrides (payer, kind) VALUES (?, ?) ON CONFLICT (payer) DO UPDATE SET kind = excluded.kind").run(payer, kind);
  if (receipt !== undefined) db.prepare("INSERT INTO income_override_receipts (payer, receipt) VALUES (?, ?)").run(payer, receipt);
}

/** Changes what kind of income a stream is: W-2 pay, 1099 work, a business, or something else. */
export function setIncomeSourceKind(db: Db, sourceId: number, kind: string): void {
  if (!(INCOME_KINDS as readonly string[]).includes(kind)) throw new Error(`Unknown income kind "${kind}". Use one of: ${INCOME_KINDS.join(", ")}`);
  if (db.prepare("UPDATE income_sources SET kind = ? WHERE id = ?").run(kind, sourceId).changes === 0) throw new Error("No such income source");
}

/**
 * Says which entered income source a payer's deposits are the take-home side of: a source id,
 * null for none of them, or "auto" to go back to matching by name.
 */
export function setPayerSource(db: Db, payer: string, sourceId: number | null | "auto"): void {
  if (sourceId === "auto") {
    db.prepare("DELETE FROM payer_sources WHERE payer = ?").run(payer);
    return;
  }
  if (sourceId !== null && !db.prepare("SELECT 1 FROM income_sources WHERE id = ?").get(sourceId)) throw new Error("No such income source");
  db.prepare("INSERT INTO payer_sources (payer, source_id) VALUES (?, ?) ON CONFLICT (payer) DO UPDATE SET source_id = excluded.source_id").run(payer, sourceId);
}

/**
 * Files a merchant under a category from now on, and refiles the transactions given (the ones
 * already on record for that merchant). Null forgets the rule and leaves transactions as they are.
 */
export function setMerchantCategory(db: Db, merchant: string, category: string | null, transactionIds: number[] = []): void {
  if (category === null) {
    db.prepare("DELETE FROM merchant_categories WHERE merchant = ?").run(merchant);
    return;
  }
  db.prepare("INSERT INTO merchant_categories (merchant, category) VALUES (?, ?) ON CONFLICT (merchant) DO UPDATE SET category = excluded.category").run(merchant, category);
  const update = db.prepare("UPDATE transactions SET category = ? WHERE id = ?");
  for (const id of transactionIds) update.run(category, id);
}

/** Corrects how a merchant's charges are classified. `merchant` is the normalised key. */
export function setRecurringOverride(db: Db, merchant: string, kind: string): void {
  if (kind !== "bill" && kind !== "subscription" && kind !== "adhoc") throw new Error(`Kind must be "bill", "subscription", or "adhoc"`);
  db.prepare("INSERT INTO recurring_overrides (merchant, kind) VALUES (?, ?) ON CONFLICT (merchant) DO UPDATE SET kind = excluded.kind").run(merchant, kind);
}
