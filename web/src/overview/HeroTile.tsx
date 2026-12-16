import type { Overview } from "../api.ts";
import { Donut } from "../Donut.tsx";
import { Legend } from "../Legend.tsx";
import { dayMonth, money, monthName, plural } from "../format.ts";
import { buildRoute } from "../route.ts";
import { categorySlices, daysCovered } from "../spending-figures.ts";
import { story, type Chip } from "../story.ts";
import { Empty } from "../views.tsx";

/** The categories that moved, each with its sign; the words are for whoever cannot see the sign and the colour. */
function Chips({ chips, through }: { chips: Chip[]; through: number | null | undefined }) {
  if (chips.length === 0) return null;
  return (
    <ul className="chips" aria-label={through ? `What moved against your usual first ${plural(through, "day")}` : "What moved against your usual month"}>
      {chips.map((chip) => (
        <li key={chip.category} className={chip.over ? "chip over" : "chip"}>
          <span aria-hidden="true">{chip.category} <b className="num">{chip.amount}</b></span><span className="sr">{chip.words}</span>
        </li>
      ))}
    </ul>
  );
}

/** A few figures in a row of small tiles, each under its name. One with no digits in it says why there is none. */
const Glance = ({ figures }: { figures: [string, string][] }) => (
  <dl className="glance">{figures.map(([name, value]) => <div key={name}><dt>{name}</dt><dd className={/\d/.test(value) ? "num" : "unknown"}>{value}</dd></div>)}</dl>
);

/** How the month is going in a sentence, what is behind it, and the four figures it rests on. */
export function StoryTile({ d }: { d: Overview }) {
  const { spending: s, in_progress: now } = d;
  const c = s.compared;
  const told = story({ month: d.month, in_progress: now, spent_cents: s.spent_cents, compared: c, who: d.viewing });
  const [day, days] = [Number(d.as_of.slice(8, 10)), new Date(Number(d.month.slice(0, 4)), Number(d.month.slice(5, 7)), 0).getDate()];
  // One person's view leaves joint accounts out, so nothing spent there does not mean nothing spent.
  const ownOnly = d.viewing !== null && (d.joint_left_out?.accounts ?? 0) > 0;
  const figures: [string, string][] = [
    [now ? "Spent so far" : "Spent", money(s.spent_cents)],
    [c?.through_day ? `Usual by day ${c.through_day}` : now ? "Usual by now" : "Usual in a month", told.compared ? money(c!.usual_cents) : "Not known yet"],
    ["Came in", money(d.money_in.total_cents)],
    now ? ["Bills still to come", money(s.scheduled_cents)] : ["Bills and subscriptions", money(s.bills_cents + s.subscriptions_cents)],
  ];
  return (
    <section className="home-story" aria-labelledby="story">
      <p className="eyebrow">{monthName(d.month)}{now ? ` · day ${day} of ${days}` : ` ${d.month.slice(0, 4)}`}</p>
      <h1 id="story">{told.before}{told.amount && <em>{told.amount}</em>}{told.after}</h1>
      <Chips chips={told.chips} through={c?.through_day} />
      {!told.compared && <p className="muted">{s.spent_cents === 0 && ownOnly ? `Only ${d.viewing}'s own accounts are counted here. Spending on joint accounts is under Together.` : "Once a second month is on record this compares with your usual."}</p>}
      <p className="home-link"><a className="link" href={buildRoute("spending", d.month, d.viewing)} aria-describedby="story-goes">See the full story</a> <span className="effect" id="story-goes">Opens Spending for {now && day > 1 ? `${monthName(d.month)} 1–${day}` : now ? dayMonth(d.as_of) : monthName(d.month)}.</span></p>
      <Glance figures={figures} />
    </section>
  );
}

/** The month's spending by category, as a ring and its list. */
export function ChartTile({ d }: { d: Overview }) {
  const slices = categorySlices(d.spending.by_category);
  const charges = d.spending.by_category.reduce((n, c) => n + c.count, 0);
  const days = daysCovered(d);
  const nothing = d.in_progress ? "Nothing has posted yet this month." : "No spending on record for this month.";
  return (
    <section className="home-chart" aria-labelledby="where">
      <header><h2 id="where">Where it went</h2><span>{days}{charges > 0 && ` · ${plural(charges, "charge")}`}</span></header>
      <Donut name="Spending by category" slices={slices} size={236} labels centre={[money(d.spending.spent_cents), d.in_progress ? `spent ${days}` : `spent in ${days}`]} empty={nothing} />
      {slices.length ? <><Legend slices={slices} /><p className="foot">Slices run clockwise from the top, in list order.</p></> : <Empty>{nothing}</Empty>}
    </section>
  );
}
