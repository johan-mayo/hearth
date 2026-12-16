import type { Overview } from "../api.ts";
import { money, monthName, monthShort, monthYear } from "../format.ts";
import { buildRoute } from "../route.ts";
import { Sparkline } from "../Sparkline.tsx";
import { Empty, Panel } from "../views.tsx";

/** What everything comes to, how that moved since last month, and the shape of the year behind it. */
export function NetWorthTile({ d }: { d: Overview }) {
  const nw = d.net_worth;
  const points = nw.history.slice(-12).map((p) => ({ label: `${monthShort(p.date)} '${p.date.slice(2, 4)}`, title: monthYear(p.date), value: p.net_worth_cents }));
  const moved = nw.change_cents;
  const since = monthName(nw.previous_month);
  return (
    <Panel title="Net worth" aside={points.length > 1 ? `${monthShort(nw.history.at(-points.length)!.date)} to ${monthShort(d.month)}` : undefined}>
      {d.accounts.every((a) => a.balance_as_of === null) ? <Empty>It appears as soon as one account has a balance.</Empty> : (
        <>
          <p className="home-figure num">{money(nw.net_worth_cents)}</p>
          <p className="home-moved">{moved === null ? <span className="muted">The first month on record.</span>
            : moved === 0 ? <span className="muted">No change since {since}.</span>
            : <span className={moved > 0 ? "up" : "down"}><span aria-hidden="true">{moved > 0 ? "▲" : "▼"}</span> {moved > 0 ? "Up" : "Down"} {money(Math.abs(moved))} since {since}</span>}</p>
          {points.length > 1 && <Sparkline name="Net worth" points={points} height={64} />}
          <p className="home-link"><a className="link" href={buildRoute("net-worth", d.month, d.viewing)}>See net worth</a></p>
        </>
      )}
    </Panel>
  );
}
