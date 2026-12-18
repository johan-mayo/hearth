// Account setup and CSV import from the web UI: checks what the browser sent, then writes through the ledger.
// Messages thrown here are shown to the person filling in the form, so they say what to change. They are
// fixed sentences: what was typed or what a file held is never repeated in one, only names already on record.
import type { Db } from "./db.ts";
import { type CsvColumns, type CsvProfile, CutoverError, csvProfile, importCsvText, saveCsvProfile } from "./import-csv.ts";
import { type PositionColumns, type PositionsProfile, applyPositions, planPositions, positionsProfile, readPositions, savePositionsProfile } from "./import-positions.ts";
import { type VestingColumns, type VestingOptions, looseDate, readVesting } from "./import-vesting.ts";
import { people } from "./queries.ts";
import { guessIncomeKind, sourceMatcher } from "./income.ts";
import { STUB_EXTRAS, STUB_FIELDS, type StubExtra, type StubField, pdfText, readPayStub, redact } from "./paystub.ts";
import { merchantHistory, merchantKey, merchantTransactionIds } from "./spending.ts";
import { ACCOUNT_TYPES, ASSET_CLASSES, INCOME_KINDS as STREAM_KINDS, type AccountType, RELATIONSHIPS, TAX_TREATMENTS, addAccount, addPerson, clearRecurringOverride, removePerson, removeVest, setIncomeOverride, setIncomeSourceKind, addIncomeEvent, NotAPayStubError, removePayStub, tiePayStub, setStubSkip, addStubContribution, applyStubContribution, changeStubContribution, setMerchantCategory, setPayerSource, addIncomeSource, getSetting, setSetting, setRecurringOverride, updatePerson, replaceVesting, setAccountClosed, setBalance, setSharePrice, setVest, updateAccount } from "./ledger.ts";
import { parseDate, toCents, today } from "./money.ts";
import { basename } from "node:path";
import { FeedAccountLinkedError, type SyncResult, SyncBusyError, dismissReview, feedAccounts, forgetFeedAccount, hearthType, inboxPending, linkAccount, openReviews, reapplyProcessed, syncInbox, syncRunning, syncStatus, withSyncLock } from "./sync.ts";

export class RequestError extends Error {
  status: number;
  /** Sent beside the message, for the page to act on. Never anything that was sent here. */
  details: Record<string, unknown> | undefined;
  /** The connection is closed once this is answered: what is left of the request may still be on the way. */
  hangUp: boolean;
  constructor(status: number, message: string, details?: Record<string, unknown>, hangUp = false) {
    super(message);
    this.status = status;
    this.details = details;
    this.hangUp = hangUp;
  }
}

type Body = Record<string, unknown>;

/** A trimmed, single-spaced string, or undefined when the field was left out. */
function text(body: Body, key: string, label: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new RequestError(400, `${label} must be text.`);
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length > 80) throw new RequestError(400, `${label} is too long (80 characters at most).`);
  return clean;
}

function details(body: Body) {
  const name = text(body, "name", "The name");
  if (name === "") throw new RequestError(400, "Give the account a name.");
  const type = text(body, "type", "The type");
  if (type !== undefined && !(type in ACCOUNT_TYPES)) throw new RequestError(400, "That is not an account type.");
  const taxTreatment = text(body, "tax_treatment", "The tax treatment");
  if (taxTreatment !== undefined && !(TAX_TREATMENTS as readonly string[]).includes(taxTreatment)) {
    throw new RequestError(400, "That is not a tax treatment.");
  }
  const institution = text(body, "institution", "The institution");
  const owner = text(body, "owner", "The owner");
  return {
    name,
    type: type as AccountType | undefined,
    taxTreatment,
    institution: institution === undefined ? undefined : institution || null,
    owner, // settled against the household in ownerFor
  };
}

/**
 * Whose the account is, checked against the household: one of its people, or 'joint' once
 * there are two or more. Left blank it is the only person's, or joint. With no household
 * entered yet (accounts added from the command line) any name is taken as given.
 */
function ownerFor(db: Db, owner: string | undefined, fallback: "default" | "keep"): string | undefined {
  const household = people(db);
  const only = household.length === 1 ? household[0]!.name : undefined;
  if (owner === undefined || owner === "") return owner === "" || fallback === "default" ? (only ?? "joint") : undefined;
  if (household.length === 0) return owner;
  if (owner.toLowerCase() === "joint") {
    if (only) throw new RequestError(400, `${only} is the only person here, so nothing can be joint yet. Add the other person first.`);
    return "joint";
  }
  const person = household.find((p) => p.name.toLowerCase() === owner.toLowerCase());
  if (!person) throw new RequestError(400, `No one by that name is in the household. Choose ${household.map((p) => p.name).join(", ")}${only ? "" : ", or joint"}.`);
  return person.name;
}

/** The balance and its date, or undefined when no balance was sent. */
function balance(body: Body): { cents: number; asOf: string } | undefined {
  const raw = body.balance;
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" && typeof raw !== "number") throw new RequestError(400, "Enter the balance as a number, like 1250.00.");
  let cents: number, asOf: string;
  try {
    cents = toCents(raw);
  } catch {
    throw new RequestError(400, "Enter the balance as a number, like 1250.00.");
  }
  try {
    asOf = body.as_of === undefined || body.as_of === null || body.as_of === "" ? today() : parseDate(String(body.as_of));
  } catch {
    throw new RequestError(400, "Enter the balance date as YYYY-MM-DD.");
  }
  if (asOf > today()) throw new RequestError(400, "The balance date can't be in the future.");
  return { cents, asOf };
}

/** Turns SQLite's unique-name failure into a sentence; anything else is passed on untouched. */
function explainingDuplicates<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (/UNIQUE constraint failed: accounts\.name/.test((err as Error).message)) {
      throw new RequestError(409, "An account by that name already exists. It may be one you closed; reopen it or pick another name.");
    }
    throw err;
  }
}

/** A new income stream. The name was looked up first; should it be on record by now all the same, that is said, and not left as a fault. */
function newStream(db: Db, stream: { name: string; kind: string; owner: string }): number {
  try {
    return addIncomeSource(db, stream);
  } catch (err) {
    if (/UNIQUE constraint failed: income_sources\.name/.test((err as Error).message)) {
      throw new RequestError(400, "An income stream by that name already exists. Choose it from the list, or pick another name.");
    }
    throw err;
  }
}

/** A new account. The balance can come later, so that every account can be listed first and filled in after. */
export function createAccount(db: Db, body: Body): { id: number } {
  const d = details(body);
  if (!d.name) throw new RequestError(400, "Give the account a name.");
  if (!d.type) throw new RequestError(400, "Choose what kind of account this is.");
  const opening = balance(body);
  const owner = ownerFor(db, d.owner, "default");
  const id = explainingDuplicates(() =>
    addAccount(db, { name: d.name!, type: d.type!, institution: d.institution ?? undefined, owner, taxTreatment: d.taxTreatment }),
  );
  if (opening) setBalance(db, { account: d.name, balanceCents: opening.cents, asOf: opening.asOf });
  return { id };
}

const MAX_ACCOUNTS_AT_ONCE = 40;

/** Several new accounts in one go, as the first-run screen sends them. One bad entry stops them all. */
export function createAccounts(db: Db, list: unknown): { ids: number[] } {
  if (!Array.isArray(list) || list.length === 0) throw new RequestError(400, "Choose at least one account to add.");
  if (list.length > MAX_ACCOUNTS_AT_ONCE) throw new RequestError(400, `Add ${MAX_ACCOUNTS_AT_ONCE} accounts at most in one go.`);
  const names = new Set<string>();
  return {
    ids: list.map((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new RequestError(400, "Each account must be an object.");
      const name = text(entry as Body, "name", "The name")?.toLowerCase();
      if (name && names.has(name)) throw new RequestError(409, "Two of these accounts have the same name. Give each its own.");
      if (name) names.add(name);
      return createAccount(db, entry as Body).id;
    }),
  };
}

const SKIPPABLE_STEPS = ["transactions", "positions", "vesting"];

/** Any mix of: edited details, a balance for a day, skipping a setup step, and closing or reopening. */
export function changeAccount(db: Db, id: number, body: Body): { id: number } {
  const current = db.prepare("SELECT name, type, class FROM accounts WHERE id = ?").get(id) as { name: string; type: string; class: string } | undefined;
  if (!current) throw new RequestError(404, "That account no longer exists.");

  const d = details(body);
  if (d.type && ACCOUNT_TYPES[d.type].class !== current.class) {
    throw new RequestError(400, current.class === "asset"
      ? "An account you own can't be turned into a debt. Close it and add a new account instead."
      : "A debt can't be turned into an account you own. Close it and add a new account instead.");
  }
  d.owner = ownerFor(db, d.owner, "keep");
  if (Object.values(d).some((v) => v !== undefined)) explainingDuplicates(() => updateAccount(db, id, d));

  const next = balance(body);
  if (next) setBalance(db, { account: d.name ?? current.name, balanceCents: next.cents, asOf: next.asOf });

  if (body.skip_step !== undefined) {
    if (typeof body.skip_step !== "string" || !SKIPPABLE_STEPS.includes(body.skip_step)) throw new RequestError(400, "A balance can't be skipped; the uploads can.");
    db.prepare("INSERT OR IGNORE INTO setup_skips (account_id, step) VALUES (?, ?)").run(id, body.skip_step);
  }

  if (body.closed !== undefined) {
    if (typeof body.closed !== "boolean") throw new RequestError(400, "closed must be true or false.");
    setAccountClosed(db, id, body.closed ? today() : null);
  }
  return { id };
}

const COLUMN_KEYS = ["date", "description", "amount", "debit", "credit", "category"] as const;

/** How to read the file, as chosen in the form; undefined when the form left it to the server. */
function csvOptions(raw: unknown): CsvProfile | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new RequestError(400, "options must be an object.");
  const o = raw as Body;
  const columns: CsvColumns = {};
  for (const key of COLUMN_KEYS) {
    const value = ((o.columns ?? {}) as Body)[key];
    if (typeof value === "string" && value.trim() && value.length <= 200) columns[key] = value;
  }
  const headerLine = o.header_line === undefined || o.header_line === null ? 1 : Number(o.header_line);
  if (!Number.isInteger(headerLine) || headerLine < 1 || headerLine > 1000) throw new RequestError(400, "The header line must be a line number, like 1.");
  return { columns, invert: o.invert === true, headerLine };
}

/**
 * Reads a bank's CSV export into an account. Without `commit` it only reports what it found,
 * and works on a database handle that cannot write. The way the file was read is remembered
 * per account, so next month's export from the same bank needs no setup.
 */
export function importAccountCsv(db: Db, id: number, body: Body) {
  const account = db.prepare("SELECT name FROM accounts WHERE id = ?").get(id) as { name: string } | undefined;
  if (!account) throw new RequestError(404, "That account no longer exists.");
  if (typeof body.csv !== "string" || !body.csv.trim()) throw new RequestError(400, "Choose a CSV file to import.");
  const commit = body.commit === true;
  const chosen = csvOptions(body.options);
  const options = chosen ?? csvProfile(db, id) ?? undefined;
  // For an account linked to bank sync that the feed has sent nothing for yet: the last day to take from files.
  let filesThrough: string | undefined;
  if (body.files_through !== undefined && body.files_through !== null && body.files_through !== "") {
    try {
      filesThrough = parseDate(String(body.files_through));
    } catch {
      throw new RequestError(400, "The last day to take from files isn't a date.");
    }
    if (filesThrough > today()) throw new RequestError(400, "The last day to take from files can't be later than today.");
  }

  let result: ReturnType<typeof importCsvText>;
  try {
    const read = (headerLine?: number) => importCsvText(db, account.name, body.csv as string, { ...options, ...(headerLine && { headerLine }), dryRun: !commit, lenient: true, filesThrough });
    result = read();
    // Many exports open with a few lines about the account. With nothing to go on, look a little
    // further down for the line that names a date column and start from there.
    if (!options && result.missing.includes("date")) {
      for (let line = 2; line <= 15; line++) {
        const lower = read(line);
        if (lower.rows === 0) break;
        if (!lower.missing.includes("date")) {
          result = lower;
          break;
        }
      }
    }
  } catch (err) {
    if (err instanceof CutoverError) throw new RequestError(400, err.message);
    throw new RequestError(400, "That file couldn't be read as a CSV export. Choose the file just as the bank gave it, and check which column is which.");
  }
  if (commit) {
    if (result.missing.length) throw new RequestError(400, `Choose which column holds the ${result.missing.join(" and the ")} first.`);
    saveCsvProfile(db, id, result.profile);
  }
  return {
    committed: commit,
    remembered: !chosen && options !== undefined, // read the way this account's last file was
    headers: result.headers,
    options: { columns: result.profile.columns, invert: result.profile.invert, header_line: result.profile.headerLine },
    missing: result.missing,
    rows: result.rows,
    new: result.fresh,
    duplicates: result.duplicates,
    // Rows left out because this account takes its transactions from a bank feed from that day on.
    after_cutover: result.afterCutover,
    cutover_on: result.cutoverOn,
    // Linked to bank sync, which has sent no transactions for this account yet: where files stop is still open.
    cutover_open: result.cutoverOpen,
    files_through: result.filesThrough,
    file_last: result.fileLast,
    // Files already imported reach this far, so the day files stop cannot be earlier.
    files_reach: result.filesReach,
    invalid: result.invalid.slice(0, 20),
    invalid_count: result.invalid.length,
    first: result.first,
    last: result.last,
    money_in_cents: result.moneyInCents,
    money_out_cents: result.moneyOutCents,
    sample: result.sample,
  };
}

const POSITION_KEYS = ["symbol", "description", "quantity", "value", "costBasis", "account"] as const;

function positionsOptions(raw: unknown): Partial<PositionsProfile> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new RequestError(400, "options must be an object.");
  const o = raw as Body;
  const columns: PositionColumns = {};
  for (const key of POSITION_KEYS) {
    const value = ((o.columns ?? {}) as Body)[key];
    if (typeof value === "string" && value.trim() && value.length <= 200) columns[key] = value;
  }
  const headerLine = Number(o.header_line);
  if (!Number.isInteger(headerLine) || headerLine < 1 || headerLine > 1000) throw new RequestError(400, "The header line must be a line number, like 1.");
  return { columns, headerLine, accountValue: typeof o.account_value === "string" && o.account_value ? o.account_value.slice(0, 200) : undefined };
}

/**
 * Reads a broker's positions export into an account's holdings. Like the transaction import,
 * without `commit` it only reports, on a handle that cannot write, and the way the file was
 * read is remembered for next time. `classes` says what kind of thing each symbol is.
 */
export function importAccountPositions(db: Db, id: number, body: Body) {
  const account = db.prepare("SELECT name FROM accounts WHERE id = ?").get(id) as { name: string } | undefined;
  if (!account) throw new RequestError(404, "That account no longer exists.");
  if (typeof body.csv !== "string" || !body.csv.trim()) throw new RequestError(400, "Choose a positions file to import.");
  const commit = body.commit === true;
  const chosen = positionsOptions(body.options);
  const options = chosen ?? positionsProfile(db, id) ?? undefined;

  const classes: Record<string, string> = {};
  for (const [symbol, kind] of Object.entries((body.classes ?? {}) as Body)) {
    if (typeof kind === "string" && (ASSET_CLASSES as readonly string[]).includes(kind)) classes[symbol] = kind;
  }
  let asOf: string;
  try {
    asOf = body.as_of === undefined || body.as_of === null || body.as_of === "" ? today() : parseDate(String(body.as_of));
  } catch {
    throw new RequestError(400, "Enter the date as YYYY-MM-DD.");
  }
  if (asOf > today()) throw new RequestError(400, "The date can't be in the future.");

  let file: ReturnType<typeof readPositions>;
  try {
    file = readPositions(body.csv, options);
    // A remembered way of reading that no longer fits (the broker changed its export) gives way to a fresh look.
    if (!chosen && options && file.missing.length) file = readPositions(body.csv);
  } catch (err) {
    throw new RequestError(400, "That file couldn't be read as a positions export. Choose the file just as the broker gave it, and check which column is which.");
  }
  // With several accounts in one file, the one named like this account is the obvious pick.
  if (file.needsAccount) {
    const same = file.accountValues.find((v) => v.toLowerCase() === account.name.toLowerCase());
    if (same) file = readPositions(body.csv, { ...file.profile, accountValue: same });
  }
  const plan = planPositions(db, id, file.positions, classes);

  if (commit) {
    if (file.missing.length) throw new RequestError(400, `Choose which column holds the ${file.missing.join(" and the ")} first.`);
    if (file.needsAccount) throw new RequestError(400, "This file covers several accounts. Choose which one this is first.");
    if (plan.positions.length === 0) throw new RequestError(400, "No positions were found in that file.");
    applyPositions(db, account.name, plan, asOf, body.set_balance === true);
    savePositionsProfile(db, id, file.profile);
  }
  return {
    committed: commit,
    remembered: !chosen && options !== undefined,
    headers: file.headers,
    options: { columns: file.profile.columns, header_line: file.profile.headerLine, account_value: file.profile.accountValue ?? null },
    missing: file.missing,
    account_values: file.accountValues,
    needs_account: file.needsAccount,
    ignored: file.ignored,
    as_of: asOf,
    balance_set: commit && body.set_balance === true,
    ...plan,
  };
}

const MAX_VESTS = 2000;

function symbolOf(value: unknown): string {
  const symbol = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) throw new RequestError(400, "Enter the stock's ticker symbol, like ACME.");
  return symbol;
}

/**
 * Unvested shares entered by hand: add a vest, remove one, or set the share price they are
 * valued at. Any mix in one request.
 */
export function changeVesting(db: Db, id: number, body: Body): { id: number } {
  if (!db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id)) throw new RequestError(404, "That account no longer exists.");

  if (body.add !== undefined) {
    const add = (body.add ?? {}) as Body;
    const vestOn = typeof add.vest_on === "string" ? looseDate(add.vest_on) : null;
    if (!vestOn) throw new RequestError(400, "Enter the vest date as YYYY-MM-DD.");
    if (vestOn <= today()) throw new RequestError(400, "A vest date must be in the future. Shares that have already vested belong in the account's positions.");
    const shares = Number(add.shares);
    if (!(shares > 0) || shares > 1e9) throw new RequestError(400, "Enter how many shares vest that day.");
    setVest(db, { accountId: id, symbol: symbolOf(add.symbol), vestOn, shares });
  }
  if (body.remove !== undefined) {
    if (!Number.isInteger(body.remove)) throw new RequestError(400, "remove must be a vest's id.");
    removeVest(db, id, body.remove as number);
  }
  if (body.price !== undefined) {
    const price = (body.price ?? {}) as Body;
    let cents: number;
    try {
      cents = toCents(price.price as string | number);
    } catch {
      throw new RequestError(400, "Enter the share price as a number, like 412.50.");
    }
    if (!(cents > 0)) throw new RequestError(400, "Enter the share price as a number, like 412.50.");
    setSharePrice(db, { symbol: symbolOf(price.symbol), priceCents: cents, asOf: today() });
  }
  return { id };
}

const VESTING_KEYS = ["date", "shares", "symbol", "recordType"] as const;

function vestingOptions(raw: unknown): VestingOptions | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new RequestError(400, "options must be an object.");
  const o = raw as Body;
  const columns: VestingColumns = {};
  for (const key of VESTING_KEYS) {
    const value = ((o.columns ?? {}) as Body)[key];
    if (typeof value === "string" && value.trim() && value.length <= 200) columns[key] = value;
  }
  const headerLine = o.header_line === undefined || o.header_line === null ? undefined : Number(o.header_line);
  if (headerLine !== undefined && (!Number.isInteger(headerLine) || headerLine < 1 || headerLine > 1000)) throw new RequestError(400, "The header line must be a line number, like 1.");
  return {
    columns, headerLine,
    sheet: typeof o.sheet === "string" ? o.sheet.slice(0, 200) : undefined,
    symbol: typeof o.symbol === "string" && o.symbol.trim() ? symbolOf(o.symbol) : undefined,
  };
}

/**
 * Reads a stock plan's vesting schedule from an Excel or CSV export, sent as base64 because a
 * workbook is not text. Without `commit` it only reports. Committing replaces every vest still
 * to come for the account with the ones in the file.
 */
export function importAccountVesting(db: Db, id: number, body: Body) {
  if (!db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id)) throw new RequestError(404, "That account no longer exists.");
  if (typeof body.file !== "string" || !body.file) throw new RequestError(400, "Choose a file to import.");
  const commit = body.commit === true;
  let read: ReturnType<typeof readVesting>;
  try {
    read = readVesting(Buffer.from(body.file, "base64"), vestingOptions(body.options), today());
  } catch (err) {
    if (err instanceof RequestError) throw err;
    throw new RequestError(400, `That file couldn't be read: ${(err as Error).message}.`);
  }
  if (read.vests.length > MAX_VESTS) throw new RequestError(400, "That file has more vest dates than a vesting schedule plausibly would. Check which columns were picked.");

  const replaced = (db.prepare("SELECT COUNT(*) AS n FROM vesting WHERE account_id = ? AND vest_on > ?").get(id, today()) as { n: number }).n;
  if (commit) {
    if (read.missing.length) throw new RequestError(400, `Choose which column holds the ${read.missing.join(" and the ")} first.`);
    if (read.needsSymbol) throw new RequestError(400, "The file doesn't say which stock this is. Enter its ticker symbol first.");
    if (read.vests.length === 0) throw new RequestError(400, "No vests still to come were found in that file.");
    replaceVesting(db, id, read.vests, today());
  }
  return {
    committed: commit,
    sheets: read.sheets,
    headers: read.headers,
    options: { columns: read.options.columns, sheet: read.options.sheet, header_line: read.options.headerLine, symbol: read.options.symbol ?? null },
    missing: read.missing,
    needs_symbol: read.needsSymbol,
    already_vested: read.alreadyVested,
    replaces: replaced,
    vests: read.vests,
    shares: read.vests.reduce((n, v) => n + v.shares, 0),
  };
}

const MAX_PEOPLE = 12;

/**
 * The household as a whole list: people with an `id` are updated, those without are added, and
 * anyone on record but missing from the list is removed (which is refused while they still own
 * something). The first person is always 'self'; everyone else says how they relate to them.
 */
export function saveHousehold(db: Db, body: Body): { people: ReturnType<typeof people> } {
  const list = body.people;
  if (!Array.isArray(list) || list.length === 0) throw new RequestError(400, "Add at least one person, starting with yourself.");
  if (list.length > MAX_PEOPLE) throw new RequestError(400, `A household here has ${MAX_PEOPLE} people at most.`);
  const thisYear = Number(today().slice(0, 4));
  const before = people(db);
  const names = new Set<string>();

  const entries = list.map((raw, i) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new RequestError(400, "Each person must be an object.");
    const entry = raw as Body;
    const name = text(entry, "name", "The name");
    if (!name) throw new RequestError(400, i === 0 ? "Enter your name." : "Enter a name for each person, or remove the empty line.");
    if (name.toLowerCase() === "joint") throw new RequestError(400, '"Joint" is how shared accounts are labelled, so it can\'t be a person\'s name.');
    if (names.has(name.toLowerCase())) throw new RequestError(409, "Two people here have the same name. Tell them apart, for example with an initial.");
    names.add(name.toLowerCase());

    let birthYear: number | null = null;
    if (entry.birth_year !== undefined && entry.birth_year !== null && entry.birth_year !== "") {
      birthYear = Number(entry.birth_year);
      if (!Number.isInteger(birthYear) || birthYear < thisYear - 120 || birthYear > thisYear) throw new RequestError(400, "Enter each year of birth as four digits, like 1990.");
    }
    const relationship = i === 0 ? "self" : entry.relationship;
    if (typeof relationship !== "string" || !(RELATIONSHIPS as readonly string[]).includes(relationship) || (i > 0 && relationship === "self")) {
      throw new RequestError(400, "Choose how each person is related to the first one.");
    }
    const id = entry.id === undefined || entry.id === null ? null : Number(entry.id);
    if (id !== null && !before.some((p) => p.id === id)) throw new RequestError(404, "Someone in this list is no longer on record. Reload and try again.");
    return { id, name, birthYear, relationship };
  });

  // Renames go through a placeholder first, so two people can swap names without tripping the unique rule.
  for (const p of before) {
    if (!entries.some((e) => e.id === p.id)) {
      try {
        removePerson(db, p.id);
      } catch (err) {
        throw new RequestError(409, (err as Error).message);
      }
    }
  }
  const renamed = entries.filter((e) => e.id !== null && before.find((p) => p.id === e.id)!.name.toLowerCase() !== e.name.toLowerCase());
  for (const e of renamed) {
    const was = before.find((p) => p.id === e.id)!;
    updatePerson(db, e.id!, { name: `(renaming ${e.id})`, birthYear: was.birth_year, relationship: was.relationship });
  }
  for (const e of entries) {
    if (e.id === null) addPerson(db, e);
    else updatePerson(db, e.id, e);
  }
  return { people: people(db) };
}

const SPENDING_KINDS = ["bill", "subscription", "adhoc"];
const INCOME_KINDS = ["recurring", "one_off", "not_income"];

/** What kind of income a stream is, as the ledger names them. */
function streamKind(kind: unknown): string {
  if (typeof kind !== "string" || !(STREAM_KINDS as readonly string[]).includes(kind)) throw new RequestError(400, "An income stream is W-2 pay, 1099 work, a business, or other.");
  return kind;
}

const STREAM_KIND_WORDS: Record<string, string> = { w2: "W-2 pay", "1099": "1099 work", business: "a business", other: "other income" };

/** Makes a stream on record another kind of income. Its kind decides its tax, so that has to be asked for outright: `confirmed` is the request's own flag. */
function changeStreamKind(db: Db, stream: { id: number; kind: string }, kind: string, confirmed: unknown): void {
  if (stream.kind === kind) return;
  if (confirmed !== true) {
    throw new RequestError(409, `That income stream is recorded as ${STREAM_KIND_WORDS[stream.kind] ?? "something else"}, and this would change it to ${STREAM_KIND_WORDS[kind]}. That changes your tax figures, so it has to be confirmed.`, { kind_conflict: { current: stream.kind, requested: kind } });
  }
  setIncomeSourceKind(db, stream.id, kind);
}

function merchantOf(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new RequestError(400, "Say which merchant or payer this is about.");
  return value;
}
const flowOf = (value: unknown): "in" | "out" => {
  if (value !== "in" && value !== "out") throw new RequestError(400, 'flow must be "in" or "out".');
  return value;
};

/** A merchant's or payer's recent history, for the form that corrects how it is classified. */
export function merchantDetail(db: Db, key: string | null, flow: string | null) {
  const history = merchantHistory(db, merchantOf(key), flowOf(flow));
  if (history.flow === "out") return history;
  // For a payer: the income sources entered by hand, and which of them it is taken to be.
  const { sources, match, told } = sourceMatcher(db);
  const source = match(history.key);
  return {
    ...history,
    sources: sources.map(({ id, name, kind, owner }) => ({ id, name, kind, owner })),
    source_id: source?.id ?? null,
    source_basis: told(history.key) ? "set" as const : "auto" as const,
    // What kind of income the description alone suggests, for a payer with no stream yet.
    kind_guess: guessIncomeKind(history.name),
  };
}

/**
 * Corrects how a merchant (money out) or a payer (money in) is treated from now on, in every
 * month: what kind of charge or income it is, with "auto" going back to the inferred answer,
 * and for a merchant which category it belongs under.
 */
export function changeMerchant(db: Db, body: Body): { key: string } {
  const key = merchantOf(body.key);
  const flow = flowOf(body.flow);
  if (body.kind !== undefined) {
    if (flow === "out") {
      if (body.kind === "auto") clearRecurringOverride(db, key);
      else if (typeof body.kind === "string" && SPENDING_KINDS.includes(body.kind)) setRecurringOverride(db, key, body.kind);
      else throw new RequestError(400, "A charge is a bill, a subscription, or a one-off purchase.");
    } else if (body.kind === "auto") setIncomeOverride(db, key, null);
    else if (typeof body.kind === "string" && INCOME_KINDS.includes(body.kind)) setIncomeOverride(db, key, body.kind);
    else throw new RequestError(400, "A deposit is recurring income, a one-off, or not income.");
  }
  if (body.source !== undefined) {
    if (flow !== "in") throw new RequestError(400, "Only a deposit can belong to an income source.");
    if (body.source !== "auto" && body.source !== null && !Number.isInteger(body.source)) throw new RequestError(400, "source is an income source's id, null for none, or \"auto\".");
    if (Number.isInteger(body.source) && !db.prepare("SELECT 1 FROM income_sources WHERE id = ?").get(body.source as number)) throw new RequestError(400, "That income stream is no longer on record.");
    setPayerSource(db, key, body.source as number | null | "auto");
  }
  // A new stream for this payer: one employer, client or business, with the kind of income it is.
  if (body.new_source !== undefined) {
    if (flow !== "in") throw new RequestError(400, "Only a deposit can belong to an income source.");
    const fields = body.new_source as Body;
    if (typeof fields !== "object" || fields === null) throw new RequestError(400, "new_source needs a name, a kind and an owner.");
    const name = text(fields, "name", "The name");
    if (!name) throw new RequestError(400, "Give the income stream a name.");
    const kind = streamKind(fields.kind);
    // A name already on record means that stream.
    const existing = db.prepare("SELECT id, kind FROM income_sources WHERE name = ?").get(name) as { id: number; kind: string } | undefined;
    if (existing) changeStreamKind(db, existing, kind, fields.change_kind);
    setPayerSource(db, key, existing?.id ?? newStream(db, { name, kind, owner: ownerFor(db, text(fields, "owner", "The owner"), "default")! }));
  }
  if (body.source_kind !== undefined) {
    if (!Number.isInteger(body.source)) throw new RequestError(400, "source_kind changes the stream named by source.");
    const kind = streamKind(body.source_kind);
    // `source` was settled just above, which refuses one that is not on record.
    changeStreamKind(db, db.prepare("SELECT id, kind FROM income_sources WHERE id = ?").get(body.source as number) as { id: number; kind: string }, kind, body.change_kind);
  }
  if (body.category !== undefined) {
    const category = text(body, "category", "The category");
    if (category && category.length > 40) throw new RequestError(400, "Keep the category to 40 characters.");
    setMerchantCategory(db, key, category || null, category ? merchantTransactionIds(db, key) : []);
  }
  return { key };
}

const STUB_LABELS: Record<StubField | StubExtra, string> = {
  gross: "Gross pay", federal: "Federal tax", state: "State tax", social_security: "Social Security", medicare: "Medicare",
  sdi: "State disability", pretax_401k: "401(k)", hsa: "HSA", net: "Take-home pay",
  match_401k: "Employer 401(k) match", roth_401k: "Roth 401(k)", hsa_employer: "Employer HSA contribution", rsu: "RSU income",
};

/** What a stub's PDF says, with the ID and account numbers taken out, for the form to show. */
async function readStubFile(body: Body, depositCents?: number) {
  if (typeof body.file !== "string" || !body.file) throw new RequestError(400, "Choose the pay stub's PDF.");
  let text: string;
  try {
    text = await pdfText(Buffer.from(body.file, "base64"));
  } catch (err) {
    throw new RequestError(400, `${(err as Error).message}.`);
  }
  const clean = redact(text);
  const read = readPayStub(clean.text, depositCents);
  return {
    committed: false,
    paid_on: read.paid_on,
    cents: read.cents,
    extra: read.extra,
    missing: STUB_FIELDS.filter((f) => !read.found.includes(f)).map((f) => STUB_LABELS[f]),
    // A scan has no text to read: the page is a picture.
    unreadable: clean.text.trim().length < 40,
    removed: clean.removed,
    text: clean.text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l, i, all) => l || all[i - 1]).join("\n").slice(0, 12000),
  };
}

/**
 * Records the confirmed figures of one stub as pay from `source`. With a deposit it is tied to
 * that deposit; without one it waits for the paycheck to show up in the bank records. What the
 * stub says went into accounts, yours and the employer's together, is left as suggestions
 * pointed at whichever account this stream's last stub used. Nothing is added to any account.
 */
function recordStub(db: Db, source: { id: number; name: string }, body: Body, deposit: { id: number; posted_on: string; amount_cents: number } | null): number {
  const values = (typeof body.values === "object" && body.values !== null ? body.values : {}) as Body;
  const cents = (field: StubField | StubExtra): number => {
    const raw = values[field];
    if (raw === undefined || raw === null || raw === "") return 0;
    if (typeof raw !== "string" && typeof raw !== "number") throw new RequestError(400, `${STUB_LABELS[field]} must be an amount.`);
    try {
      const n = toCents(raw);
      if (n < 0) throw new Error("negative");
      return n;
    } catch {
      throw new RequestError(400, `${STUB_LABELS[field]} isn't an amount. Enter it as a number, like 1250.00.`);
    }
  };
  const amounts = Object.fromEntries(STUB_FIELDS.map((f) => [f, cents(f)])) as Record<StubField, number>;
  if (amounts.gross <= 0) throw new RequestError(400, "Enter the gross pay: the amount before anything was taken out.");
  // With no deposit to go by, the take-home pay is how the paycheck is recognised when it arrives.
  if (!deposit && amounts.net <= 0) throw new RequestError(400, "Enter the take-home pay. It is how this paycheck is recognised when it shows up in the bank.");
  const net = amounts.net || deposit!.amount_cents;
  const taken = amounts.federal + amounts.state + amounts.social_security + amounts.medicare + amounts.sdi + amounts.pretax_401k + amounts.hsa;
  if (taken + net > amounts.gross) throw new RequestError(400, "The amounts taken out and the take-home pay add up to more than the gross pay. Check the figures against the stub.");
  let paidOn: string;
  try {
    if (typeof values.paid_on === "string" && values.paid_on) paidOn = parseDate(values.paid_on);
    else if (deposit) paidOn = deposit.posted_on;
    else throw new Error("missing");
  } catch {
    throw new RequestError(400, deposit ? "The pay date isn't a date." : "Enter the pay date shown on the stub.");
  }
  if (!deposit && db.prepare("SELECT 1 FROM income_events WHERE source_id = ? AND paid_on = ? AND gross_cents = ? AND type <> 'rsu_vest'").get(source.id, paidOn, amounts.gross)) {
    throw new RequestError(409, "A pay stub from this employer with that pay date and gross pay is already recorded.");
  }
  const type = values.type === "bonus" ? "bonus" : "paycheck";
  const id = addIncomeEvent(db, {
    source: source.name, paidOn, type, grossCents: amounts.gross, federalWithheldCents: amounts.federal, stateWithheldCents: amounts.state,
    socialSecurityCents: amounts.social_security, medicareCents: amounts.medicare, sdiCents: amounts.sdi, pretax401kCents: amounts.pretax_401k,
    hsaCents: amounts.hsa, netCents: net, transactionId: deposit?.id,
  });
  if (deposit) setStubSkip(db, deposit.id, false);
  const extra = Object.fromEntries(STUB_EXTRAS.map((f) => [f, cents(f)])) as Record<StubExtra, number>;
  const remembered = new Map((db.prepare("SELECT kind, account_id FROM source_accounts WHERE source_id = ?").all(source.id) as { kind: string; account_id: number }[]).map((r) => [r.kind, r.account_id]));
  const going = [
    { kind: "401k" as const, amountCents: amounts.pretax_401k + extra.roth_401k + extra.match_401k, employerCents: extra.match_401k },
    { kind: "hsa" as const, amountCents: amounts.hsa + extra.hsa_employer, employerCents: extra.hsa_employer },
    { kind: "rsu" as const, amountCents: extra.rsu, employerCents: 0 },
  ];
  for (const c of going) if (c.amountCents > 0) addStubContribution(db, { eventId: id, ...c, accountId: remembered.get(c.kind) ?? null });
  return id;
}

/**
 * The employer a stub with no deposit is from: one already here (`source_id`), or a new W-2
 * stream (`new_source`, a name and whose pay it is). A job's pay is one person's, never joint.
 */
function stubStream(db: Db, body: Body): { id: number; name: string } {
  if (body.source_id !== undefined) {
    const source = db.prepare("SELECT id, name FROM income_sources WHERE id = ?").get(Number.isInteger(body.source_id) ? (body.source_id as number) : -1) as { id: number; name: string } | undefined;
    if (!source) throw new RequestError(404, "That income stream is no longer on record.");
    return source;
  }
  const fields = body.new_source as Body;
  if (typeof fields !== "object" || fields === null) throw new RequestError(400, "Say which employer this pay stub is from.");
  const name = text(fields, "name", "The employer's name");
  if (!name) throw new RequestError(400, "Give the employer a name.");
  const existing = db.prepare("SELECT id, name FROM income_sources WHERE name = ?").get(name) as { id: number; name: string } | undefined;
  if (existing) return existing;
  const owner = ownerFor(db, text(fields, "owner", "The owner"), "default")!;
  if (owner === "joint") throw new RequestError(400, "Say whose pay this is.");
  return { id: newStream(db, { name, kind: "w2", owner }), name };
}

/**
 * A pay stub. Sent a PDF, it answers with what it could read for the form to show; sent
 * `commit` with the confirmed figures, it records them as pay. The PDF and its text are read
 * and dropped; only the figures are kept.
 *
 * With `transaction_id` the stub is for that bank deposit, and is recorded against the
 * deposit's income stream. Without one it is for a paycheck the bank records do not show yet:
 * it names its employer (`source_id` or `new_source`) and waits. `tie` joins such a stub to its
 * deposit once that has arrived; this is only ever done when asked. `skip` says a deposit has
 * no stub; `remove` takes a recorded stub back.
 */
export function payStub(db: Db, body: Body) {
  // A suggestion a stub left behind: accept it, set it aside, bring it back, or point it at another account.
  if (body.contribution !== undefined) {
    const id = Number(body.contribution);
    try {
      if (body.account_id !== undefined) changeStubContribution(db, id, { accountId: Number(body.account_id) });
      if (body.dismiss !== undefined) changeStubContribution(db, id, { dismissed: body.dismiss === true });
      return body.apply === true ? { applied: applyStubContribution(db, id) } : { changed: true };
    } catch (err) {
      throw new RequestError(400, `${(err as Error).message}.`);
    }
  }
  if (body.remove !== undefined) {
    try {
      removePayStub(db, Number(body.remove));
    } catch (err) {
      if (err instanceof NotAPayStubError) throw new RequestError(400, `${err.message}.`);
      throw new RequestError(404, (err as Error).message);
    }
    return { removed: true };
  }
  // A stub with no deposit: its PDF is read by `previewPayStub`, or it is recorded against its employer to wait for the paycheck.
  if (body.transaction_id === undefined) {
    if (body.commit !== true) throw new RequestError(400, "Choose the pay stub's PDF.");
    const source = stubStream(db, body);
    return { source, committed: true, id: recordStub(db, source, body, null) };
  }
  const deposit = depositFor(db, body);
  if (body.skip !== undefined) {
    setStubSkip(db, deposit.id, body.skip === true);
    return { skipped: body.skip === true };
  }
  const source = streamOf(db, deposit);
  // A stub saved earlier turns out to be this deposit's: the two become one, and the stub stops standing for the whole month.
  if (body.tie !== undefined) {
    const event = db.prepare("SELECT source_id FROM income_events WHERE id = ?").get(Number.isInteger(body.tie) ? (body.tie as number) : -1) as { source_id: number } | undefined;
    if (event && event.source_id !== source.id) throw new RequestError(400, `That pay stub is from another income stream, and this deposit belongs to ${source.name}.`);
    try {
      tiePayStub(db, Number(body.tie), deposit.id);
    } catch (err) {
      if (err instanceof NotAPayStubError) throw new RequestError(400, `${err.message}.`);
      throw new RequestError(409, `${(err as Error).message}.`);
    }
    return { tied: true };
  }
  stubless(db, deposit);
  if (body.commit !== true) throw new RequestError(400, "Choose the pay stub's PDF.");
  return { deposit, source: { id: source.id, name: source.name }, committed: true, id: recordStub(db, source, body, deposit) };
}

const depositFor = (db: Db, body: Body) => {
  const deposit = db
    .prepare("SELECT t.id, t.posted_on, t.amount_cents, t.description FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = ? AND t.amount_cents > 0 AND a.class = 'asset'")
    .get(Number.isInteger(body.transaction_id) ? (body.transaction_id as number) : -1) as { id: number; posted_on: string; amount_cents: number; description: string } | undefined;
  if (!deposit) throw new RequestError(404, "That deposit is no longer on record.");
  return deposit;
};
const streamOf = (db: Db, deposit: { description: string }) => {
  const source = sourceMatcher(db).match(merchantKey(deposit.description));
  if (!source) throw new RequestError(400, "Say which income stream this deposit belongs to first.");
  return source;
};
const stubless = (db: Db, deposit: { id: number }) => {
  if (db.prepare("SELECT 1 FROM income_events WHERE transaction_id = ?").get(deposit.id)) throw new RequestError(409, "This deposit already has a pay stub. Remove it first to replace it.");
};

/**
 * POST /api/paystub with a `file` and no `commit`: what the PDF says, for the form, and for which deposit if one is named.
 * It only reads, and it waits for pdftotext without holding anything up.
 */
export async function previewPayStub(db: Db, body: Body) {
  if (["contribution", "remove", "skip", "tie"].some((k) => body[k] !== undefined)) throw new RequestError(400, "Send the pay stub's PDF by itself.");
  if (body.transaction_id === undefined) return readStubFile(body);
  const deposit = depositFor(db, body);
  const source = streamOf(db, deposit);
  stubless(db, deposit);
  return { deposit, source: { id: source.id, name: source.name }, ...(await readStubFile(body, deposit.amount_cents)) };
}

// ---------------------------------------------------------------------------------------
// Bank sync from the app

const SYNC_MODES = ["manual", "on_open"] as const;
type SyncMode = (typeof SYNC_MODES)[number];
const syncMode = (db: Db): SyncMode => (getSetting(db, "bank_sync") === "on_open" ? "on_open" : "manual");

/** A request may say what to do, never where to read from: anything it adds beyond these is refused. */
function onlyFields(body: Body, allowed: string[]): void {
  if (Object.keys(body).some((k) => !allowed.includes(k))) throw new RequestError(400, "That request has a field this doesn't take.");
}

/**
 * Where bank sync stands, for the app to show: what is waiting in the inbox (counts, and the
 * files that would be refused, with why), feed accounts not linked to an account here, the
 * transactions put up for review, whether to ask before applying, and whether a sync is at
 * work right now (and since when), so that one that has hung is seen. `inbox` is the folder
 * the server was started with; nothing here reads a path a request named. Writes nothing.
 */
export function syncState(db: Db, inbox: string) {
  const status = syncStatus(db);
  const pending = inboxPending(db, inbox);
  const taken = new Set((db.prepare("SELECT account_id FROM account_links").all() as { account_id: number }[]).map((r) => r.account_id));
  const accounts = db.prepare("SELECT id, name, class, type, institution FROM accounts WHERE closed_on IS NULL ORDER BY name").all() as { id: number; name: string; class: string; type: string; institution: string | null }[];
  return {
    mode: syncMode(db),
    // Another sync holding the inbox: `fin sync` in a terminal, or a second copy of the app.
    running: syncRunning(inbox),
    last_applied_at: status.sources.map((x) => x.applied_at).sort().at(-1) ?? null,
    pending: {
      batches: pending.batches, accounts: pending.accounts, transactions: pending.transactions, balances: pending.balances, holdings: pending.holdings,
      already_applied: pending.already_applied, rejected: pending.rejected,
    },
    // Batches refused since the last one that went in: already set aside in the inbox's failed/ folder.
    refused: status.failed_since_last_sync.map((f) => ({ file: f.file, at: f.at, errors: f.errors.slice(0, 3) })),
    unlinked: feedAccounts(db).filter((f) => f.account_id === null).map((f) => ({
      source: f.source, source_account_id: f.source_account_id, institution: f.institution, name: f.name,
      kind: f.subtype ?? f.type ?? f.class, class: f.class, suggested_type: hearthType(f).type,
      // Accounts here that it could be: the same side of the ledger, and not linked to a feed already.
      candidates: accounts.filter((a) => (a.class === "liability") === (f.class === "liability") && !taken.has(a.id)).map((a) => ({ id: a.id, name: a.name, type: a.type, institution: a.institution })),
    })),
    reviews: openReviews(db),
  };
}

/**
 * Applies what is waiting in the inbox: the same call `fin sync` makes, so the same checks, the
 * same all-or-nothing per batch, and the same rule that a row the feed changed or dropped goes
 * to review and is never overwritten or deleted. Answers with counts, the files that were
 * refused, and where sync stands afterwards.
 *
 * `apply` is the person asking for it. `auto` is the app saying it has just been opened, or has
 * just noticed something waiting: that applies only when the setting is "on_open", and with
 * "manual" it changes nothing and answers with where things stand.
 */
export function applyInbox(db: Db, body: Body, inbox: string) {
  onlyFields(body, ["apply", "auto"]);
  if ((body.apply === true) === (body.auto === true)) throw new RequestError(400, "Send apply: true, or auto: true.");
  if (body.auto === true && syncMode(db) !== "on_open") return { applied: false as const, state: syncState(db, inbox) };
  let results: SyncResult[];
  try {
    results = syncInbox(db, false, undefined, inbox);
  } catch (err) {
    if (err instanceof SyncBusyError) throw new RequestError(409, err.message);
    throw err;
  }
  return { applied: true as const, ...summary(results), state: syncState(db, inbox) };
}

/** What a run did, in counts: nothing here says what any transaction was or how much it was for. */
function summary(results: SyncResult[]) {
  const applied = results.filter((r) => r.ok && !r.already_applied);
  const sum = (pick: (c: NonNullable<SyncResult["counts"]>) => number) => applied.reduce((n, r) => n + pick(r.counts!), 0);
  return {
    batches: applied.length,
    already_applied: results.filter((r) => r.already_applied).length,
    refused: results.filter((r) => !r.ok).map((r) => ({ file: basename(r.file), errors: (r.errors ?? []).slice(0, 3) })),
    transactions: { added: sum((c) => c.transactions.inserted), already_here: sum((c) => c.transactions.duplicate + c.transactions.rekeyed + c.transactions.already_in_csv), before_cutover: sum((c) => c.transactions.before_cutover), for_unlinked: sum((c) => c.transactions.unlinked) },
    balances: { written: sum((c) => c.balances.written), kept_manual: sum((c) => c.balances.kept_manual) },
    holdings: { written: sum((c) => c.holdings.written), closed: sum((c) => c.holdings.closed) },
    to_review: sum((c) => c.transactions.changed + c.transactions.not_seen),
    unlinked_accounts: new Set(applied.flatMap((r) => r.counts!.unknown_accounts.filter((u) => !u.forgotten).map((u) => `${r.batch!.source}|${u.source_account_id}`))).size,
  };
}

/**
 * The other things the app can change about bank sync, one per request:
 * `mode` (ask before applying, or apply when the app is opened); `dismiss` (settle a review by
 * keeping the transaction as it is); `link` (tie a feed account to an account here, or to a new
 * one made for it, then go back over the batches already put away for what they held for it);
 * `forget` (take a feed account that is no longer used, and is not linked, off the list).
 *
 * Each but `dismiss` can say `confirmed: true`, that the page asked first. With `mustConfirm`, as for a request from
 * another device, the change is refused without it.
 */
export function changeSync(db: Db, sent: Body, inbox: string, mustConfirm = false) {
  const { confirmed, ...body } = sent;
  if (confirmed !== undefined && (confirmed !== true || body.dismiss !== undefined)) throw new RequestError(400, "That request has a field this doesn't take.");
  if (mustConfirm && confirmed !== true && body.dismiss === undefined) throw new RequestError(400, "Confirm this change to bank sync first. Nothing was changed.");
  if (body.mode !== undefined) {
    onlyFields(body, ["mode"]);
    if (!SYNC_MODES.includes(body.mode as SyncMode)) throw new RequestError(400, "Bank sync is either manual or on_open.");
    setSetting(db, "bank_sync", body.mode as SyncMode);
    return { mode: body.mode as SyncMode };
  }
  if (body.dismiss !== undefined) {
    onlyFields(body, ["dismiss"]);
    if (!Number.isInteger(body.dismiss) || !dismissReview(db, body.dismiss as number)) throw new RequestError(404, "That review is no longer open.");
    return { dismissed: true };
  }
  if (body.forget !== undefined) {
    onlyFields(body, ["forget"]);
    const old = body.forget as Body;
    if (typeof old !== "object" || old === null) throw new RequestError(400, "forget names a feed account.");
    onlyFields(old, ["source", "source_account_id"]);
    // The app names one exactly; the start of an id is only enough for `fin feed forget`.
    const feed = feedAccounts(db).find((f) => f.source === old.source && f.source_account_id === old.source_account_id);
    if (!feed) throw new RequestError(404, "That feed account is not on the list any more.");
    try {
      forgetFeedAccount(db, { feedAccount: feed.source_account_id, source: feed.source });
    } catch (err) {
      if (err instanceof FeedAccountLinkedError) throw new RequestError(409, `${err.message}.`);
      throw err;
    }
    return { forgotten: true };
  }
  if (body.link === undefined) throw new RequestError(400, "Say what to change: apply, mode, dismiss, link or forget.");
  onlyFields(body, ["link"]);
  const link = body.link as Body;
  if (typeof link !== "object" || link === null) throw new RequestError(400, "link names a feed account and the account it belongs to.");
  onlyFields(link, ["source", "source_account_id", "account_id", "new_account"]);
  const feed = feedAccounts(db).find((f) => f.source === link.source && f.source_account_id === link.source_account_id);
  if (!feed) throw new RequestError(404, "That feed account has not been seen.");
  if (feed.account_id !== null) throw new RequestError(409, `That feed account is already linked to ${feed.account}.`);

  let name: string;
  if (link.new_account !== undefined) {
    const fields = link.new_account as Body;
    if (typeof fields !== "object" || fields === null) throw new RequestError(400, "new_account takes a name, a type and an owner.");
    onlyFields(fields, ["name", "type", "owner"]);
    const type = text(fields, "type", "The type") || hearthType(feed).type;
    if (!(type in ACCOUNT_TYPES)) throw new RequestError(400, "Choose what kind of account this is.");
    if ((ACCOUNT_TYPES[type as AccountType].class === "liability") !== (feed.class === "liability")) throw new RequestError(400, `The feed calls this ${feed.class === "liability" ? "a debt" : "an account you own"}. Choose a kind to match.`);
    name = text(fields, "name", "The name") || [feed.name ?? [feed.institution, feed.subtype ?? feed.type ?? feed.class].filter(Boolean).join(" ")].join("");
    if (!name) throw new RequestError(400, "Give the account a name.");
    // With more than one person here, nobody is assumed: the feed does not say whose account it is,
    // and a guess would put it in the wrong person's view. One person alone owns it without being asked.
    const asked = text(fields, "owner", "The owner");
    if (!asked && people(db).length >= 2) throw new RequestError(400, "Say whose account this is: one of the people here, or joint.");
    const owner = ownerFor(db, asked, "default");
    explainingDuplicates(() => addAccount(db, { name, type, institution: feed.institution ?? undefined, owner }));
  } else {
    const account = db.prepare("SELECT id, name, class FROM accounts WHERE id = ? AND closed_on IS NULL").get(Number.isInteger(link.account_id) ? (link.account_id as number) : -1) as { id: number; name: string; class: string } | undefined;
    if (!account) throw new RequestError(404, "That account no longer exists.");
    // From the app a link is only ever added. Moving one that exists is a deliberate act, left to `fin link`.
    if (db.prepare("SELECT 1 FROM account_links WHERE account_id = ?").get(account.id)) throw new RequestError(409, `${account.name} is already linked to a feed account.`);
    if ((account.class === "liability") !== (feed.class === "liability")) throw new RequestError(400, `The feed calls this ${feed.class === "liability" ? "a debt" : "an account you own"}, and ${account.name} is not one. Choose another account.`);
    name = account.name;
  }
  const linked = linkAccount(db, { feedAccount: feed.source_account_id, account: name, source: feed.source });
  // What earlier batches held for this account was reported at the time and not stored: go back for it.
  let results: SyncResult[];
  try {
    results = withSyncLock(() => reapplyProcessed(db, false, inbox), inbox);
  } catch (err) {
    if (err instanceof SyncBusyError) throw new RequestError(409, err.message);
    throw err;
  }
  return { linked: { account: linked.account, cutover_on: linked.cutover_on }, picked_up: summary(results) };
}
