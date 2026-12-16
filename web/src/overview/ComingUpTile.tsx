import { useState } from "react";
import type { Home, Overview } from "../api.ts";
import { dayMonth, listed, money, plural } from "../format.ts";
import { buildRoute } from "../route.ts";
import { Empty, Panel } from "../views.tsx";

/** How many bills there are before the rest are asked for. */
const SHOWN = 6;
/** A balance older than this is said to be that old, rather than dated. */
const OLD_DAYS = 7;
type Upcoming = NonNullable<Home["upcoming"]>;

/** What the checking accounts hold, and how far back that was. */
export function cover({ accounts, total_cents }: NonNullable<Upcoming["cash_cover"]>): string {
  const oldest = accounts.reduce((a, b) => (b.days_old > a.days_old ? b : a));
  const age = oldest.days_old > OLD_DAYS ? `${accounts.length > 1 ? "oldest balance" : "balance"} is ${oldest.days_old} days old` : `as of ${dayMonth(oldest.as_of)}`;
  return `${listed(accounts.map((a) => a.name))} ${accounts.length > 1 ? "together have" : "has"} ${money(total_cents)} (${age}).`;
}

/** Bills by day, with about what each comes to. */
const ComingList = ({ items }: { items: { name: string; expected_on: string; amount_cents: number; late: boolean }[] }) => (
  <ul className="coming">
    {items.map((i, n) => (
      <li key={n}>
        <time dateTime={i.expected_on}>{dayMonth(i.expected_on)}</time>
        <span>{i.name}{i.late && <small>expected, not seen yet</small>}</span>
        <b className="num"><span aria-hidden="true">~</span><span className="sr">about </span>{money(i.amount_cents)}</b>
      </li>
    ))}
  </ul>
);

/** Bills and subscriptions expected in the next three weeks, and what there is to pay them with. The amounts are what each usually costs. */
export function ComingUpTile({ d, upcoming }: { d: Overview; upcoming: Upcoming }) {
  const { items, est_tax: tax } = upcoming;
  const [all, setAll] = useState(false);
  // One line more than the limit is shown rather than hidden behind a button of the same height.
  const folds = items.length > SHOWN + 1;
  return (
    <Panel title="Coming up" aside="next 3 weeks">
      {items.length === 0
        ? <Empty>{d.spending.trend.length > 2 ? "No bills or subscriptions are expected in the next three weeks." : "Bills show up here once the same charge has been seen three months running, or once you add one under Recurring in Spending."}</Empty>
        : (
          <>
            <div id="coming"><ComingList items={(all || !folds ? items : items.slice(0, SHOWN)).map((i) => ({ ...i, late: i.state === "expected_not_seen" }))} /></div>
            {folds && <p className="more"><button type="button" className="link" aria-expanded={all} aria-controls="coming" onClick={() => setAll(!all)}>{all ? "Show fewer" : `See all ${plural(items.length, "bill")}`}</button></p>}
            <p className="home-line">{money(upcoming.total_cents)} due by {dayMonth(upcoming.through)}. {upcoming.cash_cover && cover(upcoming.cash_cover)}</p>
          </>
        )}
      {tax && <p className="home-line muted">{tax.quarter} federal estimate due {dayMonth(tax.due)}{tax.amount_cents ? `: about ${money(tax.amount_cents)} if it is like this year's others` : ""}.{items.length > 0 && " Not in the total."}</p>}
      {items.length > 0 && <p className="foot">Worked out from your Recurring list and past charges: days and amounts are estimates, and a bill that is neither on the list nor has come round three times is not here.</p>}
      <p className="home-link"><a className="link" href={buildRoute("spending", d.month, d.viewing)}>Bills and subscriptions in Spending</a></p>
    </Panel>
  );
}
