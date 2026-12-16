// What the Budgets page works out from the month the server sends: how far the month has got, and what can be said about
// the rest of it for one budget. Nothing of the page in here, so that it can be tested alone.
import type { BudgetStatus, Overview } from "./api.ts";
import { listed, money, plural } from "./format.ts";

/** The day it is, of how many, and how much of the month that is. A month that is over has no pace to keep to. */
export function monthSoFar(d: Pick<Overview, "month" | "as_of" | "in_progress">): { day: number; days: number; pace: number | null } {
  const days = new Date(Date.UTC(Number(d.month.slice(0, 4)), Number(d.month.slice(5, 7)), 0)).getUTCDate();
  const day = d.in_progress ? Number(d.as_of.slice(8, 10)) : days;
  return { day, days, pace: d.in_progress ? day / days : null };
}

/**
 * What comes next for a budget, in a sentence, or nothing if there is nothing to say. `fixed` is one that mostly goes to
 * bills and subscriptions: what is left of it is not for spending by the day, so it says which of those are still to come.
 */
export function nextFor(b: Pick<BudgetStatus, "left_cents" | "state">, d: Pick<Overview, "month" | "as_of" | "in_progress">, fixed: boolean, coming: { name: string; amount_cents: number }[]): string {
  if (!d.in_progress) return "";
  const { day, days } = monthSoFar(d);
  const left = days - day;
  const rest = coming.reduce((n, i) => n + i.amount_cents, 0);
  const due = coming.length === 0 ? "" : `Still to come: ${listed(coming.map((i) => i.name), 2)}, about ${money(rest)}.`;
  if (b.state === "over") return fixed ? due || "These renew by themselves. Cancel one, or raise the limit." : left === 0 ? "" : `It passed the limit with ${plural(left, "day")} to go.`;
  if (fixed) return due || "Nothing more is expected this month.";
  if (left === 0) return "The month ends today.";
  // Less than a dollar a day is not a figure to live by.
  return b.left_cents / left < 100 ? `${plural(left, "day")} to go.` : `About ${money(b.left_cents / left)} a day for ${plural(left, "day")}.`;
}
