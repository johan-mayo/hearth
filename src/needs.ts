// POST /api/needs: the few things that "Needs you" and Spending's "Worth a second look" can settle in
// one press, and the way back from each. Saying that new deposits are what Hearth guessed they are, and
// saying that one unusual charge is fine.
//
// Nothing here changes a transaction. Each action adds a row of its own beside the records (an answer
// about a payer, or a mark on one charge), and undoing it takes that row away again. Answers about payers are
// taken back by the receipt they were given with (src/receipt.ts), so one given by hand never is. What may be
// settled is worked out afresh from the records every time, by the rules that put it on the page, so a
// request can only ever settle something that is waiting. Messages are fixed sentences: what was sent
// is never repeated in one.
import { asOne } from "./as-one.ts";
import type { Db } from "./db.ts";
import { CONFIRM_MAX, CONFIRM_MAX_KEY, depositsToAnswer, flaggedCharges } from "./home.ts";
import { setIncomeOverride } from "./ledger.ts";
import { today as todayStr } from "./money.ts";
import { people } from "./queries.ts";
import { isReceipt, newReceipt, sameReceipt } from "./receipt.ts";
import { RequestError } from "./setup.ts";
import { moneyIn } from "./spending.ts";

type Body = Record<string, unknown>;

/** What can be asked for, and everything each may be sent with. `owner` is the person whose view it was pressed in: it narrows what the press settles, and is not a permission. */
const FIELDS = {
  confirm_deposits: ["month", "payers", "owner"],
  undo_confirm_deposits: ["receipt"],
  ack_charge: ["transaction_id", "owner"],
  unack_charge: ["transaction_id", "owner"],
} as const;

const isPayer = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= CONFIRM_MAX_KEY;
const isShortList = (value: unknown): value is unknown[] => Array.isArray(value) && value.length >= 1 && value.length <= CONFIRM_MAX;

/** The person whose view this is, as the household spells the name; undefined for everyone together. */
function ownerOf(db: Db, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new RequestError(400, "Say whose view it is by name, or leave it out.");
  const found = people(db).find((p) => p.name.toLowerCase() === value.toLowerCase())?.name;
  if (found === undefined) throw new RequestError(404, "No one by that name is in the household.");
  return found;
}

function chargeOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new RequestError(400, "Say which charge it is by its id.");
  return value;
}

/**
 * Files each payer still being asked about as what Hearth guesses it is. One that has been answered, or was never asked
 * about, is passed over. The receipt covers all that were filed, and is null if none were.
 */
function confirmDeposits(db: Db, body: Body, today: string) {
  const { month, payers } = body;
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new RequestError(400, "The month must be given as YYYY-MM.");
  if (!isShortList(payers) || !payers.every(isPayer)) throw new RequestError(400, `Send 1 to ${CONFIRM_MAX} payers, each by the name Hearth keeps it under.`);
  const asked = new Map(depositsToAnswer(moneyIn(db, month, today, ownerOf(db, body.owner))).map((s) => [s.payer, s.kind]));
  const wanted = [...new Set(payers)];
  // Never "not income": a deposit that is guessed to be that is not asked about.
  const guessed = wanted.filter((payer) => asked.get(payer) === "recurring" || asked.get(payer) === "one_off");
  const receipt = guessed.length > 0 ? newReceipt() : null;
  for (const payer of guessed) setIncomeOverride(db, payer, asked.get(payer)!, receipt!);
  return { confirmed: guessed.length, skipped: wanted.length - guessed.length, receipt };
}

/** Takes back what was confirmed in the press the receipt is from. An answer that has been given again since is somebody's own, and stays. */
function undoConfirmDeposits(db: Db, body: Body) {
  const { receipt } = body;
  if (!isReceipt(receipt)) throw new RequestError(400, "Send the receipt that came with what was confirmed.");
  // Every one is compared here, and not by the database, which would stop at the first difference.
  const theirs = (db.prepare("SELECT payer, receipt FROM income_override_receipts").all() as { payer: string; receipt: string }[]).filter((r) => sameReceipt(r.receipt, receipt));
  for (const { payer } of theirs) setIncomeOverride(db, payer, null);
  return { undone: theirs.length };
}

/** Marks one flagged charge as fine. Marking it again is no error; a charge that is not flagged cannot be marked. */
function ackCharge(db: Db, body: Body, today: string) {
  const transaction_id = chargeOf(body.transaction_id);
  const owner = ownerOf(db, body.owner);
  const charge = db.prepare("SELECT posted_on FROM transactions WHERE id = ?").get(transaction_id) as { posted_on: string } | undefined;
  if (!charge || !flaggedCharges(db, charge.posted_on.slice(0, 7), today, owner).some((t) => t.transaction_id === transaction_id)) throw new RequestError(409, "That charge isn't flagged any more.");
  db.prepare("INSERT INTO charge_acks (transaction_id) VALUES (?) ON CONFLICT (transaction_id) DO NOTHING").run(transaction_id);
  return { transaction_id, acked: true };
}

/** Takes the mark off again, and only the mark. */
function unackCharge(db: Db, body: Body) {
  const transaction_id = chargeOf(body.transaction_id);
  const owner = ownerOf(db, body.owner) ?? null;
  const { changes } = db
    .prepare(
      `DELETE FROM charge_acks WHERE transaction_id = ? AND (? IS NULL OR transaction_id IN (
         SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.owner = ? COLLATE NOCASE))`,
    )
    .run(transaction_id, owner, owner);
  if (changes === 0) throw new RequestError(409, "That charge isn't marked as fine.");
  return { transaction_id, acked: false };
}

export function changeNeeds(db: Db, body: Body, today: string = todayStr()) {
  const { action, ...rest } = body;
  if (typeof action !== "string" || !Object.hasOwn(FIELDS, action)) throw new RequestError(400, "That isn't something that can be done here.");
  const known = action as keyof typeof FIELDS;
  if (Object.keys(rest).some((key) => !(FIELDS[known] as readonly string[]).includes(key))) throw new RequestError(400, "Send what that action takes, and nothing else.");
  return asOne(db, () => {
    if (known === "confirm_deposits") return confirmDeposits(db, rest, today);
    if (known === "undo_confirm_deposits") return undoConfirmDeposits(db, rest);
    return known === "ack_charge" ? ackCharge(db, rest, today) : unackCharge(db, rest);
  });
}
