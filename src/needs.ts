// POST /api/needs: the few things that "Needs you" and Spending's "Worth a second look" can settle in
// one press, and the way back from each. Saying that new deposits are what Hearth guessed they are, and
// saying that one unusual charge is fine.
//
// Nothing here changes a transaction. Each action adds a row of its own beside the records (an answer
// about a payer, or a mark on one charge), and undoing it takes that row away again. What may be
// settled is worked out afresh from the records every time, by the rules that put it on the page, so a
// request can only ever settle something that is waiting. Messages are fixed sentences: what was sent
// is never repeated in one.
import type { Db } from "./db.ts";
import { CONFIRM_MAX, CONFIRM_MAX_KEY, depositsToAnswer, flaggedCharges } from "./home.ts";
import { setIncomeOverride } from "./ledger.ts";
import { today as todayStr } from "./money.ts";
import { people } from "./queries.ts";
import { RequestError } from "./setup.ts";
import { moneyIn } from "./spending.ts";

type Body = Record<string, unknown>;

/** What can be asked for, and everything each may be sent with. `owner` is the person whose view it was pressed in. */
const FIELDS = {
  confirm_deposits: ["month", "payers", "owner"],
  undo_confirm_deposits: ["changed"],
  ack_charge: ["transaction_id", "owner"],
  unack_charge: ["transaction_id", "owner"],
} as const;

/** What a payer was confirmed as: Hearth's guess at the time, which is never "not income", since those are not asked about. */
export interface Confirmed { payer: string; kind: "recurring" | "one_off" }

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

/** Files each payer still being asked about as what Hearth guesses it is. One that has been answered, or was never asked about, is passed over. */
function confirmDeposits(db: Db, body: Body, today: string) {
  const { month, payers } = body;
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new RequestError(400, "The month must be given as YYYY-MM.");
  if (!isShortList(payers) || !payers.every(isPayer)) throw new RequestError(400, `Send 1 to ${CONFIRM_MAX} payers, each by the name Hearth keeps it under.`);
  const asked = new Map(depositsToAnswer(moneyIn(db, month, today, ownerOf(db, body.owner))).map((s) => [s.payer, s.kind]));
  const wanted = [...new Set(payers)];
  const changed = wanted.flatMap((payer): Confirmed[] => {
    const kind = asked.get(payer);
    return kind === "recurring" || kind === "one_off" ? [{ payer, kind }] : [];
  });
  for (const { payer, kind } of changed) setIncomeOverride(db, payer, kind);
  return { confirmed: changed.length, skipped: wanted.length - changed.length, changed };
}

/** Takes back what was confirmed. An answer that has been changed since is somebody's own, and stays. */
function undoConfirmDeposits(db: Db, body: Body) {
  const { changed } = body;
  const isConfirmed = (c: unknown): c is Confirmed => {
    if (typeof c !== "object" || c === null || Array.isArray(c) || Object.keys(c).sort().join() !== "kind,payer") return false;
    const { payer, kind } = c as Body;
    return isPayer(payer) && (kind === "recurring" || kind === "one_off");
  };
  if (!isShortList(changed) || !changed.every(isConfirmed)) throw new RequestError(400, `Send back what was confirmed: 1 to ${CONFIRM_MAX} payers, each with the kind it was given.`);
  const stored = db.prepare("SELECT kind FROM income_overrides WHERE payer = ?");
  let undone = 0;
  for (const { payer, kind } of changed) {
    if ((stored.get(payer) as { kind: string } | undefined)?.kind !== kind) continue;
    setIncomeOverride(db, payer, null);
    undone++;
  }
  return { undone, kept: changed.length - undone };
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
  if (known === "confirm_deposits") return confirmDeposits(db, rest, today);
  if (known === "undo_confirm_deposits") return undoConfirmDeposits(db, rest);
  return known === "ack_charge" ? ackCharge(db, rest, today) : unackCharge(db, rest);
}
