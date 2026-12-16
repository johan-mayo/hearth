// The sentence the Overview opens with, and the few categories behind it.
// It is put together from the month's comparison with the months before it by the rules below: the same figures always give
// the same words, and nothing is guessed at. Nothing of the page in here, so it can be tested alone.
import { money, monthName } from "./format.ts";

/** Nearer to usual than both of these is "right on your usual pace". */
const PACE_PERCENT = 5;
const PACE_CENTS = 2000;
/** A category that moved less than this is not worth a chip. */
const CHIP_CENTS = 100;
const MOST_CHIPS = 4;

export interface StoryInput {
  month: string;
  in_progress: boolean;
  spent_cents: number;
  compared: { through_day: number | null; spent_cents: number; usual_cents: number; by_category: { category: string; change_cents: number }[] } | null;
  /** One person's view: their name. */
  who?: string | null;
}
/** A category that moved. `words` is the whole of it for anyone who cannot see the sign and the colour. */
export interface Chip { category: string; amount: string; words: string; over: boolean }
/** The headline in three parts, so that the amount can be set apart from the words around it. */
export interface Story { before: string; amount: string; after: string; text: string; chips: Chip[]; compared: boolean }

const onPace = (size: number, usual: number) => size < PACE_CENTS || size * 100 < usual * PACE_PERCENT;

/** "Groceries" takes "are"; "Dining", "Gas" and "Fitness" take "is". */
const isPlural = (name: string) => /[^aius]s$/i.test(name.trim());
/** A category as the subject of a sentence. The two that are not the name of anything get a noun. */
const subject = (category: string) => (/^(other|uncategori[sz]ed)$/i.test(category.trim()) ? `${category.trim()} spending` : category.trim());

function chipsFor(compared: NonNullable<StoryInput["compared"]>): Chip[] {
  return compared.by_category
    .filter((c) => Math.abs(c.change_cents) >= CHIP_CENTS)
    .sort((a, b) => Math.abs(b.change_cents) - Math.abs(a.change_cents))
    .slice(0, MOST_CHIPS)
    .map((c) => {
      const [over, size] = [c.change_cents > 0, money(Math.abs(c.change_cents))];
      return { category: c.category, amount: `${over ? "+" : "−"}${size}`, words: `${c.category}, ${size} ${over ? "more" : "less"} than usual`, over };
    });
}

export function story({ month, in_progress: now, spent_cents, compared, who }: StoryInput): Story {
  const name = monthName(month);
  const tell = (before: string, amount: string, after: string, chips: Chip[] = []): Story =>
    ({ before, amount, after, text: `${before}${amount}${after}`, chips, compared: usual !== null });
  // Months on record with nothing spent by this day are nothing to be measured against.
  const usual = compared && compared.usual_cents > 0 ? compared : null;

  if (spent_cents <= 0) return now ? tell(`Nothing has posted yet in ${name}.`, "", "") : tell(`No spending on record for ${name}.`, "", "");
  if (!usual) {
    const spender = who ?? "You";
    return now ? tell(`${who ? `${who} has` : "You've"} spent `, money(spent_cents), ` so far in ${name}.`) : tell(`${spender} spent `, money(spent_cents), ` in ${name}.`);
  }

  const chips = chipsFor(usual);
  const off = usual.spent_cents - usual.usual_cents;
  const size = Math.abs(off);
  if (onPace(size, usual.usual_cents)) {
    return now ? tell(`${who ? `${who} is` : "You're"} right on ${who ? "the" : "your"} usual pace.`, "", "", chips) : tell(`${name} came in right on ${who ? `${who}'s` : "your"} usual.`, "", "", chips);
  }

  const over = off > 0;
  // What moved furthest the way the whole month did.
  const lead = usual.by_category.filter((c) => (over ? c.change_cents > 0 : c.change_cents < 0)).sort((a, b) => Math.abs(b.change_cents) - Math.abs(a.change_cents))[0];
  const amount = `${money(size)} ${over ? "over" : "under"}`;
  let because = "";
  if (lead) {
    const [what, many] = [subject(lead.category), isPlural(subject(lead.category))];
    because = now ? ` ${what} ${many ? "are" : "is"} ${over ? "the biggest push" : "doing the heavy lifting"}.`
      : over ? ` ${what} ${many ? "were" : "was"} the biggest push.` : ` ${what} did the heavy lifting.`;
  }
  return now
    ? tell(who ? `${who} is ` : "You're ", amount, ` ${who ? "the" : "your"} usual pace.${because}`, chips)
    : tell(`${who ?? "You"} finished ${name} `, amount, ` ${who ? "the" : "your"} usual.${because}`, chips);
}
