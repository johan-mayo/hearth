import { parseArgs, type ParseArgsConfig } from "node:util";
import { refuseUnlessPlain } from "./guard.ts";
import { dbPath, openDb } from "./db.ts";
import { importCsv } from "./import-csv.ts";
import { ACCOUNT_TYPES, INCOME_EVENT_TYPES, INCOME_KINDS, addAccount, addIncomeEvent, addIncomeSource, addTaxPayment, setBalance, setHolding, setRecurringOverride } from "./ledger.ts";
import { merchantKey } from "./spending.ts";
import { formatCents, parseDate, toCents, today } from "./money.ts";
import { listAccounts, netWorth, netWorthHistory } from "./queries.ts";
import { readFileSync, readSync } from "node:fs";
import { isatty } from "node:tty";
import { join } from "node:path";
import { type Batch, MAX_BATCH_BYTES, readBatch } from "./batch.ts";
import { inTransaction } from "./db.ts";
import { backupsDir, drillBackup, makeBackup } from "./backup.ts";
import { freshDatabase } from "./fresh.ts";
import { type SyncResult, addToInbox, dismissReview, feedAccounts, forgetFeedAccount, hasAccounts, importCategoryMap, inboxDir, linkAccount, openReviews, pruneInbox, reapplyProcessed, remapCategories, setCategoryMapping, syncFile, syncInbox, syncRunning, syncStatus, unlinkAccount } from "./sync.ts";

const HELP = `fin — household finance database

  fin init                                         create the database
  fin init --fresh [--owner <name>] [--dry-run]    start a new, empty database; refuses if one is already there
  fin init --fresh --force-new                     the same, after renaming the one already there to <name>.bak-<time>
  fin path                                         print where the database lives
  fin backup [--before]                            copy the database into backups/ beside it, check the copy, and
                                                   delete old ones (keeps 7 daily, 4 weekly; --before: one kept 30 days)
  fin backup drill <file>                          restore a backup in a temporary folder, check it, and say how many
                                                   rows each table has; the folder is deleted after

  fin account add <name> --type <type> [--institution X] [--owner X] [--tax-treatment X]
  fin account list
  fin balance set <account> <amount> [--date YYYY-MM-DD]
  fin holding set <account> <symbol> --value <amount> [--quantity N] [--cost-basis <amount>]
                                     [--asset-class X] [--date YYYY-MM-DD]
  fin import <account> <file.csv | -> [--invert] [--dry-run] [--header-line N]
                                  [--date-col X] [--amount-col X] [--description-col X]
                                  [--debit-col X] [--credit-col X] [--category-col X]

  fin income source <name> --kind <kind> --owner <person>
  fin income add <source> --gross <amount> [--type <type>] [--date YYYY-MM-DD]
                          [--federal A] [--state A] [--ss A] [--medicare A] [--sdi A]
                          [--k401 A] [--hsa A] [--symbol X] [--shares N] [--notes X]
  fin tax-payment add --year YYYY --jurisdiction federal|state --amount <amount> [--date YYYY-MM-DD]

  fin recurring set <merchant> bill|subscription|adhoc   correct how a merchant is classified

  fin sync [--dry-run]                             apply the bank-feed batches waiting in the inbox
  fin inbox add [--dry-run] < batch.json           check one batch given on standard input and put it in the inbox
  fin sync --file <batch.json> [--dry-run]         apply one batch file, leaving the file where it is
  fin sync --bootstrap [--owner <name>] [--dry-run]  for a database with no accounts: make one per feed account, linked
  fin sync status [--details]                      last sync, unlinked feed accounts, anything to review
                                                   (--details shows the amounts and descriptions under review)
  fin sync prune --older-than <days> [--apply]     list old batch files in the inbox's processed/ and failed/
                                                   folders; --apply deletes them
  fin sync reapply [--dry-run]                     go back over processed batches, after linking an account
  fin sync map <feed category> <category|none>     say what a feed category means here
  fin category-map import <file.json | ->          load many such meanings at once; ones already set here are kept
  fin sync remap [--dry-run]                       re-file feed rows after the category map has changed
  fin sync dismiss <review id>                     settle a review by keeping the transaction as it is
  fin link [--file <batch.json>]                   list the feed's accounts and what each is linked to
  fin link <feed account id> <account> [--cutover YYYY-MM-DD|none] [--source X] [--file <batch.json>]
  fin unlink <account>
  fin feed forget <feed account id> [--source X]   take an old, unlinked feed account off the list; transactions stay

  fin networth [--as-of YYYY-MM-DD]
  fin history [--interval day|month]

Account types: ${Object.keys(ACCOUNT_TYPES).join(", ")}
Income kinds:  ${INCOME_KINDS.join(", ")}
Income types:  ${INCOME_EVENT_TYPES.join(", ")}
Loans and cards are entered as the positive amount owed.`;

/** Largest CSV file read from standard input: as much as the app takes in one upload. */
const MAX_CSV_BYTES = 8 * 1024 * 1024;

/**
 * What is given on standard input, as text. When fin runs as Hearth's user, it can't read the owner's files, so
 * they come this way: "-" in place of a file, or `fin inbox add < batch.json`.
 */
function fromStdin(what: string, limit: number): string {
  if (isatty(0)) throw new Error(`Give ${what} on standard input, as in: fin ... < file`);
  const chunks: Buffer[] = [];
  const chunk = Buffer.alloc(64 * 1024);
  let size = 0;
  for (;;) {
    let n: number;
    try {
      n = readSync(0, chunk, 0, chunk.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue; }
      if (code === "EOF") break;
      throw err;
    }
    if (n === 0) break;
    size += n;
    if (size > limit) throw new Error(`${what[0]!.toUpperCase()}${what.slice(1)} on standard input is larger than ${limit / 1024 / 1024} MB. Nothing was done.`);
    chunks.push(Buffer.from(chunk.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function args(argv: string[], options: NonNullable<ParseArgsConfig["options"]> = {}) {
  const parsed = parseArgs({ args: argv, options, allowPositionals: true });
  return { opt: parsed.values as Record<string, string | boolean | undefined>, pos: parsed.positionals };
}
const str = { type: "string" } as const;
const need = (value: string | boolean | undefined, what: string): string => {
  if (typeof value !== "string" || !value) throw new Error(`Missing ${what}. Run "fin help" for usage.`);
  return value;
};
const date = (v: string | boolean | undefined) => (typeof v === "string" ? parseDate(v) : today());
const cents = (v: string | boolean | undefined) => (typeof v === "string" ? toCents(v) : undefined);
const num = (v: string | boolean | undefined) => (typeof v === "string" ? Number(v) : undefined);
const text = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);

function main(argv: string[]): void {
  const [a, b, ...rest] = argv;
  const two = `${a ?? ""} ${b ?? ""}`.trim();

  if (!a || a === "help" || a === "--help" || a === "-h") return console.log(HELP);
  if (a === "path") return console.log(dbPath());

  if (a === "init") {
    const { opt } = args([b ?? "", ...rest].filter(Boolean), { fresh: { type: "boolean" }, "force-new": { type: "boolean" }, "dry-run": { type: "boolean" }, owner: str });
    if (opt.fresh !== true) {
      if (opt["force-new"] === true || opt["dry-run"] === true || opt.owner !== undefined) throw new Error(`Those options go with "fin init --fresh".`);
      openDb().close();
      return console.log(`Database ready at ${dbPath()}`);
    }
    // Decided before anything opens the database: opening it would create it.
    const plan = freshDatabase({ forceNew: opt["force-new"] === true, dryRun: opt["dry-run"] === true, owner: text(opt.owner) });
    const will = plan.dry_run ? "would be " : "";
    if (plan.backup) console.log(`The database already there ${will}renamed to ${plan.backup} (kept, readable only by you).`);
    console.log(`A new, empty database ${will}created at ${plan.path}.`);
    if (plan.owner) console.log(`Household: ${plan.owner}, on their own.`);
    if (plan.folder_note) console.log(plan.folder_note);
    if (plan.dry_run) return console.log("Dry run: nothing written, nothing renamed.");
    if (plan.backup) console.log("If the app or the MCP server is running, restart it: it is still holding the old file.");
    return console.log(`Next, with the feed's batch in the inbox: fin sync --bootstrap${plan.owner ? "" : " --owner <name>"} --dry-run`);
  }

  if (a === "backup") {
    // Nothing here opens the database to write: a backup reads it, and a drill reads only the file it is given.
    if (b === "drill") {
      const { pos } = args(rest);
      if (pos.length !== 1) throw new Error(`Give one backup file: fin backup drill <file>`);
      const drilled = drillBackup(pos[0]!);
      console.log(`The backup restored, passed SQLite's integrity check, and opened. Its temporary folder is deleted.`);
      console.log(`Schema version ${drilled.file_version}${drilled.version !== drilled.file_version ? `, brought up to ${drilled.version} in the copy` : ""}.`);
      for (const t of drilled.tables) console.log(`  ${t.name}: ${t.rows}`);
      return;
    }
    const { opt, pos } = args([b ?? "", ...rest].filter(Boolean), { before: { type: "boolean" } });
    if (pos.length) throw new Error(`"fin backup" takes only --before. To check a backup: fin backup drill <file>`);
    const made = makeBackup({ before: opt.before === true });
    console.log(`Backed up to ${join(backupsDir(), made.name)}, and checked: ${made.tables} tables, every row there.`);
    if (made.deleted.length) console.log(`Deleted ${made.deleted.length} older ${made.deleted.length === 1 ? "backup" : "backups"}: ${made.deleted.join(", ")}`);
    return;
  }

  if (two === "inbox add") {
    // Nothing here opens the database: the batch is checked on its own, and left for a sync to apply.
    const { opt, pos } = args(rest, { "dry-run": { type: "boolean" } });
    if (pos.length) throw new Error(`"fin inbox add" reads the batch from standard input: fin inbox add < batch.json`);
    const text = fromStdin("the batch", MAX_BATCH_BYTES);
    if (opt["dry-run"] === true) {
      const read = readBatch(text);
      if (!read.ok) throw new Error(`That isn't a usable batch. Nothing was added.\n  ${read.errors.join("\n  ")}`);
      return console.log(`A usable batch: ${plural(read.batch.accounts.length, "account")}, ${plural(read.batch.transactions.length, "transaction")}. Dry run: nothing added.`);
    }
    const { name, batch } = addToInbox(text);
    return console.log(`Added to the inbox as ${name}: ${plural(batch.accounts.length, "account")}, ${plural(batch.transactions.length, "transaction")}. Apply it with: fin sync`);
  }
  if (a === "inbox") throw new Error(`Unknown command "${two}". Run "fin help" for usage.`);

  const db = openDb();

  if (two === "account add") {
    const { opt, pos } = args(rest, { type: str, institution: str, owner: str, "tax-treatment": str, notes: str });
    const name = need(pos[0], "account name");
    addAccount(db, {
      name, type: need(opt.type, "--type"), institution: text(opt.institution), owner: text(opt.owner),
      taxTreatment: text(opt["tax-treatment"]), notes: text(opt.notes),
    });
    return console.log(`Added account "${name}"`);
  }

  if (two === "account list") {
    return console.table(
      listAccounts(db).map((r) => ({
        account: r.name, type: r.type, owner: r.owner, tax: r.tax_treatment,
        balance: r.balance_cents === null ? "—" : formatCents(r.balance_cents), as_of: r.balance_as_of ?? "—",
      })),
    );
  }

  if (two === "balance set") {
    const { opt, pos } = args(rest, { date: str });
    const account = need(pos[0], "account name");
    const balanceCents = toCents(need(pos[1], "amount"));
    const asOf = date(opt.date);
    setBalance(db, { account, balanceCents, asOf });
    return console.log(`${account}: ${formatCents(balanceCents)} as of ${asOf}`);
  }

  if (two === "holding set") {
    const { opt, pos } = args(rest, { value: str, quantity: str, "cost-basis": str, "asset-class": str, date: str });
    const account = need(pos[0], "account name");
    const symbol = need(pos[1], "symbol");
    const valueCents = toCents(need(opt.value, "--value"));
    setHolding(db, {
      account, symbol, valueCents, asOf: date(opt.date), quantity: num(opt.quantity),
      costBasisCents: cents(opt["cost-basis"]), assetClass: text(opt["asset-class"]),
    });
    return console.log(`${account} ${symbol.toUpperCase()}: ${formatCents(valueCents)}`);
  }

  if (a === "import") {
    const { opt, pos } = args([b ?? "", ...rest].filter(Boolean), {
      "date-col": str, "amount-col": str, "description-col": str, "debit-col": str, "credit-col": str, "category-col": str,
      "header-line": str, invert: { type: "boolean" }, "dry-run": { type: "boolean" },
    });
    const result = importCsv(db, {
      account: need(pos[0], "account name"), file: need(pos[1], "CSV file path, or - for standard input"),
      text: pos[1] === "-" ? fromStdin("the CSV file", MAX_CSV_BYTES) : undefined,
      dateCol: text(opt["date-col"]), amountCol: text(opt["amount-col"]), descriptionCol: text(opt["description-col"]),
      debitCol: text(opt["debit-col"]), creditCol: text(opt["credit-col"]), categoryCol: text(opt["category-col"]),
      headerLine: num(opt["header-line"]), invert: opt.invert === true, dryRun: opt["dry-run"] === true,
    });
    if (result.afterCutover) {
      console.log(`Left out ${result.afterCutover} rows${result.cutoverOn ? ` dated ${result.cutoverOn} or later` : ""}: this account gets its transactions from bank sync${result.cutoverOn ? " from that day on" : ""}.`);
    }
    console.log(
      opt["dry-run"]
        ? `Dry run: ${result.rows - result.invalid.length} of ${result.rows} rows readable (${result.first} to ${result.last}). Nothing written.`
        : `Imported ${result.inserted} new transactions (${result.first} to ${result.last}); skipped ${result.duplicates} already present.`,
    );
    if (result.invalid.length) {
      console.log(`Skipped ${result.invalid.length} unreadable rows:`);
      for (const line of result.invalid.slice(0, 10)) console.log(`  ${line}`);
    }
    return;
  }

  if (two === "income source") {
    const { opt, pos } = args(rest, { kind: str, owner: str, notes: str });
    const name = need(pos[0], "source name");
    addIncomeSource(db, { name, kind: need(opt.kind, "--kind"), owner: need(opt.owner, "--owner"), notes: text(opt.notes) });
    return console.log(`Added income source "${name}"`);
  }

  if (two === "income add") {
    const { opt, pos } = args(rest, {
      gross: str, type: str, date: str, federal: str, state: str, ss: str, medicare: str, sdi: str,
      k401: str, hsa: str, symbol: str, shares: str, notes: str,
    });
    const source = need(pos[0], "source name");
    const grossCents = toCents(need(opt.gross, "--gross"));
    addIncomeEvent(db, {
      source, paidOn: date(opt.date), type: text(opt.type) ?? "paycheck", grossCents,
      federalWithheldCents: cents(opt.federal), stateWithheldCents: cents(opt.state), socialSecurityCents: cents(opt.ss),
      medicareCents: cents(opt.medicare), sdiCents: cents(opt.sdi), pretax401kCents: cents(opt.k401), hsaCents: cents(opt.hsa),
      symbol: text(opt.symbol), shares: num(opt.shares), notes: text(opt.notes),
    });
    return console.log(`${source}: recorded ${formatCents(grossCents)} gross`);
  }

  if (two === "tax-payment add") {
    const { opt } = args(rest, { year: str, jurisdiction: str, amount: str, date: str, notes: str });
    const amountCents = toCents(need(opt.amount, "--amount"));
    const jurisdiction = need(opt.jurisdiction, "--jurisdiction");
    addTaxPayment(db, { taxYear: Number(need(opt.year, "--year")), jurisdiction, paidOn: date(opt.date), amountCents, notes: text(opt.notes) });
    return console.log(`Recorded ${formatCents(amountCents)} ${jurisdiction} estimated payment`);
  }

  if (two === "recurring set") {
    const { pos } = args(rest);
    const merchant = merchantKey(need(pos[0], "merchant name"));
    const kind = need(pos[1], "kind (bill, subscription, or adhoc)");
    setRecurringOverride(db, merchant, kind);
    return console.log(`"${merchant}" will be treated as ${kind}`);
  }

  if (a === "link") {
    const { opt, pos } = args([b ?? "", ...rest].filter(Boolean), { file: str, source: str, cutover: str });
    const batch = typeof opt.file === "string" ? batchFrom(opt.file) : undefined;
    if (pos.length === 0) {
      const rows = feedAccounts(db, batch);
      if (!rows.length) return console.log(`No feed accounts seen yet. Run "fin sync", or "fin link --file <batch.json>" to read them from a batch.`);
      console.table(rows.map((r) => ({
        source: r.source, "feed account id": r.source_account_id, institution: r.institution ?? "—", name: r.name ?? "—", kind: r.subtype ?? r.type ?? r.class,
        "linked to": r.account ?? "—", "feed from": r.account ? (r.cutover_on ?? "the start") : "—",
      })));
      return console.log(`Link one with: fin link <feed account id> "<account name>"   (the start of the id is enough)`);
    }
    const cutover = opt.cutover === undefined ? undefined : opt.cutover === "none" ? null : parseDate(need(opt.cutover, "--cutover"));
    const linked = inTransaction(db, () => linkAccount(db, { feedAccount: need(pos[0], "feed account id"), account: need(pos[1], "account name"), source: text(opt.source), cutover, batch }));
    console.log(`Linked ${linked.feed_name ? `"${linked.feed_name}"` : linked.source_account_id} (${linked.source}) to "${linked.account}".`);
    console.log(linked.cutover_on
      ? `Feed transactions apply from ${linked.cutover_on}; before that the account keeps what came from files.`
      : "The account has no transactions from files, so the feed supplies all of them.");
    if (linked.replaced) console.log(`This replaces the link to feed account ${linked.replaced}.`);
    if (linked.warning) console.log(`Note: ${linked.warning}`);
    return console.log(`Run "fin sync reapply" to pick up rows that earlier batches held for it.`);
  }

  if (a === "category-map") {
    if (b !== "import") throw new Error(`Unknown command "${two}". Run "fin help" for usage.`);
    const { pos } = args(rest);
    // Counts only: what a household calls things is its own business, and this may end up in a log.
    const file = need(pos[0], "JSON file, or - for standard input");
    const { added, kept } = importCategoryMap(db, file === "-" ? fromStdin("the category map", MAX_CSV_BYTES) : readFileSync(file, "utf8"));
    return console.log(`${plural(added, "mapping")} added, ${kept} already set here and kept. Run "fin sync remap --dry-run" to see whether any row would be filed differently.`);
  }

  if (a === "unlink") {
    const account = need(b, "account name");
    return console.log(unlinkAccount(db, account) ? `"${account}" is no longer linked to a feed. Its transactions stay.` : `"${account}" was not linked.`);
  }

  if (a === "feed") {
    if (b !== "forget") throw new Error(`Unknown command "${two}". Run "fin help" for usage.`);
    const { opt, pos } = args(rest, { source: str });
    const gone = inTransaction(db, () => forgetFeedAccount(db, { feedAccount: need(pos[0], "feed account id"), source: text(opt.source) }));
    console.log(`Forgot ${[gone.institution, gone.name].filter(Boolean).join(" · ") || "(no name)"}, feed account ${gone.source_account_id} (${gone.source}). Nothing else was changed: transactions, balances and holdings stay.`);
    return console.log(`If a new batch mentions it, it comes back as not linked. That is expected. Going back over old batches does not bring it back.`);
  }

  if (a === "sync") {
    const sub = b && !b.startsWith("-") ? b : "";
    const { opt, pos } = args((sub ? rest : [b ?? "", ...rest]).filter(Boolean), { file: str, "dry-run": { type: "boolean" }, details: { type: "boolean" }, "older-than": str, apply: { type: "boolean" }, bootstrap: { type: "boolean" }, owner: str });
    const dryRun = opt["dry-run"] === true;
    const bootstrap = opt.bootstrap === true ? { owner: text(opt.owner) } : undefined;
    if (!bootstrap && opt.owner !== undefined) throw new Error(`--owner goes with "fin sync --bootstrap".`);
    if (bootstrap && sub) throw new Error(`--bootstrap goes with "fin sync" or "fin sync --file <batch.json>".`);
    if (bootstrap && hasAccounts(db)) throw new Error(`This database already has accounts, so --bootstrap will not make more. Nothing was changed. Link feed accounts with "fin link", or start again with "fin init --fresh".`);

    if (sub === "status") return printStatus(db, opt.details === true);
    if (sub === "prune") {
      const days = Number(need(opt["older-than"], "--older-than <days>"));
      const old = pruneInbox(days, opt.apply === true);
      if (!old.length) return console.log(`No batch files older than ${plural(days, "day")} in ${inboxDir()}.`);
      for (const f of old) console.log(`  ${f.file}  (${plural(f.age_days, "day")} old)`);
      return console.log(opt.apply === true ? `Deleted ${plural(old.length, "file")}.` : `${plural(old.length, "file")} would be deleted. Nothing was: add --apply to delete them.`);
    }
    if (sub === "map") {
      const to = need(pos[1], "category (or none)");
      const key = setCategoryMapping(db, need(pos[0], "feed category"), to === "none" ? null : to);
      return console.log(`${key} → ${to === "none" ? "left uncategorised" : to}. Run "fin sync remap" to re-file rows already imported.`);
    }
    if (sub === "remap") {
      const result = inTransaction(db, () => remapCategories(db, dryRun));
      if (!result.changes.length) console.log("Every feed row is already filed as the map says.");
      for (const c of result.changes) console.log(`  ${plural(c.rows, "row")}: ${c.from ?? "uncategorised"} → ${c.to ?? "uncategorised"}`);
      printUnmapped(result.unmapped_categories);
      return console.log(dryRun ? "Dry run: nothing written." : "Done.");
    }
    if (sub === "dismiss") {
      const id = Number(need(pos[0], "review id"));
      return console.log(dismissReview(db, id) ? `Review ${id} settled; the transaction stays as it is.` : `No open review ${id}.`);
    }
    if (sub && sub !== "reapply") throw new Error(`Unknown command "sync ${sub}". Run "fin help" for usage.`);

    const results = sub === "reapply" ? reapplyProcessed(db, dryRun) : typeof opt.file === "string" ? [syncFile(db, opt.file, dryRun, bootstrap)] : syncInbox(db, dryRun, bootstrap);
    if (!results.length) return console.log(sub === "reapply" ? "No processed batches to go back over." : `Nothing waiting in ${inboxDir()}.`);
    for (const r of results) printResult(r);
    if (dryRun) console.log("Dry run: nothing written, no files moved.");
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }

  if (a === "networth") {
    const { opt } = args([b ?? "", ...rest].filter(Boolean), { "as-of": str });
    const nw = netWorth(db, date(opt["as-of"]));
    console.table(nw.accounts.map((r) => ({ account: r.name, class: r.class, balance: formatCents(r.balance_cents), as_of: r.balance_as_of })));
    console.log(`Assets ${formatCents(nw.assets_cents)}  −  Liabilities ${formatCents(nw.liabilities_cents)}  =  Net worth ${formatCents(nw.net_worth_cents)}  (as of ${nw.as_of})`);
    return;
  }

  if (a === "history") {
    const { opt } = args([b ?? "", ...rest].filter(Boolean), { interval: str });
    return console.table(
      netWorthHistory(db, { interval: opt.interval === "day" ? "day" : "month" }).map((p) => ({
        date: p.date, net_worth: formatCents(p.net_worth_cents), change: p.change_cents === null ? "—" : formatCents(p.change_cents),
      })),
    );
  }

  throw new Error(`Unknown command "${two}". Run "fin help" for usage.`);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function batchFrom(file: string): Batch {
  const read = readBatch(readFileSync(file, "utf8"));
  if (!read.ok) throw new Error(`${file} is not a usable batch:\n  ${read.errors.join("\n  ")}`);
  return read.batch;
}

function printUnmapped(list: { category: string; rows: number }[]): void {
  if (!list.length) return;
  console.log(`  Feed categories with no meaning here yet (left uncategorised):`);
  for (const u of list) console.log(`    ${u.category}  (${plural(u.rows, "row")})`);
  console.log(`  Give one a meaning with: fin sync map <feed category> <category|none>`);
}

/** What one batch did, or would do. Counts only: no amounts, no descriptions. */
function printResult(r: SyncResult): void {
  const name = r.file.split("/").pop();
  if (!r.ok) {
    console.log(`${name}: refused. Nothing from it was applied.`);
    for (const e of r.errors ?? []) console.log(`  ${e}`);
    return;
  }
  if (r.already_applied) return console.log(`${name}: already applied (batch ${r.batch!.batch_id}).`);
  const c = r.counts!;
  const will = r.dry_run ? "would be " : "";
  if (r.created) {
    console.log(`${plural(r.created.length, "account")} ${will}made from the feed and linked, with no cutover:`);
    for (const a of r.created) {
      console.log(`  ${a.name}  ·  ${a.type}${a.guessed ? " (a guess: the feed's kind was not recognised)" : ""}  ·  ${a.institution ?? "no institution given"}  ·  feed: ${a.feed_kind}`
        + (a.symbols.length ? `  ·  holds ${a.symbols.join(", ")}` : ""));
    }
    if (r.created.some((a) => a.guessed)) console.log(`  Set a guessed kind right afterwards in the app, under Accounts.`);
  }
  console.log(`${name}: batch ${r.batch!.batch_id} from ${r.batch!.source}, made ${r.batch!.created_at}${c.stale ? " (older than one already applied: fills gaps only)" : ""}`);
  const t = c.transactions;
  console.log(`  Transactions: ${t.inserted} ${will}added, ${t.duplicate} already here, ${t.before_cutover} before the cutover`
    + (t.already_in_csv ? `, ${t.already_in_csv} already here from a file` : "")
    + (t.rekeyed ? `, ${t.rekeyed} matched under a new feed id` : "")
    + (t.not_a_cash_account ? `, ${t.not_a_cash_account} for accounts that do not take transactions` : "")
    + (t.unlinked ? `, ${t.unlinked} for unlinked accounts` : ""));
  if (t.changed || t.not_seen) console.log(`  For review, nothing changed: ${t.changed} the feed now reports differently, ${t.not_seen} it no longer lists. See "fin sync status".`);
  const b = c.balances;
  console.log(`  Balances: ${b.written} ${will}written, ${b.unchanged} unchanged`
    + (b.kept_manual ? `, ${b.kept_manual} left as entered by hand` : "") + (b.kept_newer ? `, ${b.kept_newer} left as a newer batch had them` : "") + (b.unlinked ? `, ${b.unlinked} for unlinked accounts` : ""));
  const h = c.holdings;
  if (h.written + h.closed + h.skipped + h.unlinked + h.empty_snapshots > 0) {
    console.log(`  Holdings: ${h.written} ${will}written, ${h.closed} ${will}closed`
      + (h.skipped ? `, ${h.skipped} left as a newer batch had them` : "") + (h.unlinked ? `, ${h.unlinked} for unlinked accounts` : "")
      + (h.empty_snapshots ? `, ${plural(h.empty_snapshots, "empty snapshot")} ignored` : ""));
  }
  if (c.unclassified_symbols.length) console.log(`  Holdings with no kind set (set one with "fin holding set ... --asset-class"): ${c.unclassified_symbols.join(", ")}`);
  const unknown = c.unknown_accounts.filter((u) => !u.forgotten);
  if (unknown.length) {
    console.log(`  Feed accounts not linked to anything here (their rows were not stored):`);
    for (const u of unknown) {
      console.log(`    ${u.source_account_id}  ${[u.institution, u.name].filter(Boolean).join(" · ") || "(no name)"}  [${u.class}]  ${u.transactions} transactions, ${u.balances} balances, ${u.holdings} holdings`);
    }
    console.log(`  Link one with: fin link <feed account id> "<account name>"`);
  }
  printUnmapped(c.unmapped_categories);
}

/**
 * Without `details` this prints ids, dates and counts only, so its output is safe to keep in a
 * log. The amounts and descriptions a person needs in order to decide are shown on request.
 */
function printStatus(db: ReturnType<typeof openDb>, details = false): void {
  const s = syncStatus(db);
  const running = syncRunning();
  if (running) console.log(`A sync is running now, started ${running.since.slice(0, 19).replace("T", " ")} UTC. Nothing else can sync until it ends; if it has hung, stopping its process lets go of the inbox.`);
  if (!s.sources.length) console.log("No batch has been applied yet.");
  for (const src of s.sources) console.log(`${src.source}: last applied ${src.applied_at} UTC (batch made ${src.batch_created_at}), ${plural(src.batches, "batch", "batches")} in all`);
  console.log(`${plural(s.linked, "feed account")} linked, ${s.unlinked.length} not linked.`);
  for (const u of s.unlinked) console.log(`  not linked: ${u.source_account_id}  ${[u.institution, u.name].filter(Boolean).join(" · ") || "(no name)"}  [${u.class}]`);
  for (const f of s.failed_since_last_sync) {
    console.log(`Refused since the last sync: ${f.file ?? "(a file)"} at ${f.at} UTC`);
    for (const e of f.errors.slice(0, 5)) console.log(`  ${e}`);
  }
  const reviews = openReviews(db);
  if (!reviews.length) return console.log("Nothing to review.");
  console.log(`${plural(reviews.length, "transaction")} to review. Each is kept as it is until you say otherwise:`);
  for (const r of reviews) {
    if (!details) {
      console.log(`  #${r.id}  ${r.kind === "not_seen" ? "no longer in the feed" : "the feed now reports it differently"}: dated ${r.posted_on}, in "${r.account}"`);
      continue;
    }
    const was = `${r.posted_on}  ${formatCents(r.amount_cents)}  ${r.description}  (${r.account})`;
    console.log(r.kind === "not_seen"
      ? `  #${r.id}  no longer in the feed: ${was}`
      : `  #${r.id}  feed now says ${r.feed!.posted_on}  ${formatCents(r.feed!.amount_cents)}  ${r.feed!.description}; here it is ${was}`);
  }
  if (!details) console.log(`See the amounts and descriptions with: fin sync status --details`);
  console.log(`Settle one, keeping the transaction, with: fin sync dismiss <id>`);
}

refuseUnlessPlain("fin", true);
try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(`Error: ${(err as Error).message}`);
  process.exitCode = 1;
}
