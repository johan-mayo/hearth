import type { Overview } from "../api.ts";
import { BarList } from "../charts.tsx";
import { Donut } from "../Donut.tsx";
import { Legend } from "../Legend.tsx";
import { money, monthName, plural } from "../format.ts";
import { chartSlices, sliceColor } from "../slices.ts";
import { Empty, Panel } from "../views.tsx";

/** How much of what came in has been spent. Once more has gone out than in there is no whole to take a share of, so it is two bars instead. */
export function InOutTile({ d }: { d: Overview }) {
  const [came, spent] = [d.money_in.total_cents, d.spending.spent_cents];
  const left = came - spent;
  const asking = d.home.needs.find((n) => n.kind === "deposits")?.count ?? 0;
  const parts = [{ label: "Spent", value: spent }, { label: d.in_progress ? "Not spent (yet)" : "Not spent", value: left }];
  const slices = left >= 0 ? chartSlices("inOut", parts.map((p) => ({ ...p, other: false, holds: [p] })), money) : [];
  return (
    <Panel title="Money in vs spent" aside={d.in_progress ? `${monthName(d.month)} so far` : monthName(d.month)}>
      {came <= 0 && spent <= 0 ? <Empty>{d.in_progress ? "Nothing has come in or gone out yet this month." : "Nothing on record for this month."}</Empty>
        : left >= 0 ? (
          <div className="donut-block">
            <Donut name="Money in, spent and not spent" slices={slices} size={148} centre={[money(came), "came in"]} />
            <Legend slices={slices} />
          </div>
        ) : (
          <>
            <p className="home-line">{came > 0 ? <>{money(-left)} more went out than came in{d.in_progress && " so far"}.</> : <>Nothing has come in{d.viewing && ` to ${d.viewing}'s own accounts`}{d.in_progress && " yet"}.</>}</p>
            <BarList color={sliceColor("inOut", 0)} bars={[{ label: "Came in", value: Math.max(came, 0), display: money(came) }, { label: "Spent", value: spent, display: money(spent) }]} />
          </>
        )}
      {asking > 0 && <p className="foot">Came in includes {asking === 1 ? "a deposit" : `the ${plural(asking, "deposit")}`} still waiting for an answer.</p>}
    </Panel>
  );
}
