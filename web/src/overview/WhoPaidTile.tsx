import type { Home, Overview } from "../api.ts";
import { Donut } from "../Donut.tsx";
import { groupSlices } from "../donut.ts";
import { Legend } from "../Legend.tsx";
import { money } from "../format.ts";
import { chartSlices } from "../slices.ts";
import { daysCovered } from "../spending-figures.ts";
import { Empty, Panel } from "../views.tsx";

const title = (owner: string) => (owner === "joint" ? "Joint" : owner);

/** Whose accounts the month's spending left. It is what the bank can say: not who bought something, only which account paid. */
export function WhoPaidTile({ d, who }: { d: Overview; who: NonNullable<Home["who_paid"]> }) {
  // Joint first, then each person in the household's order, with nothing for whoever paid nothing: so the
  // same person is the same colour every month, whoever paid most. Anyone since removed comes last.
  const paid = new Map(who.owners.map((o) => [o.owner.toLowerCase(), o]));
  const order = ["joint", ...d.people.map((p) => p.name)];
  const gone = who.owners.filter((o) => !order.some((name) => name.toLowerCase() === o.owner.toLowerCase())).map((o) => o.owner);
  const rows = [...order, ...gone].map((name) => ({ label: title(name), value: paid.get(name.toLowerCase())?.amount_cents ?? 0 }));
  const [first] = who.owners;
  const slices = rows.length > 6
    ? chartSlices("category", groupSlices(rows.filter((r) => r.value > 0)), money)
    : chartSlices(rows.length > 3 ? "category" : "who", rows.map((r) => ({ ...r, other: false, holds: [r] })), money);
  const most = slices.reduce((a, b) => (b.value > a.value ? b : a));
  return (
    <Panel title="Who paid, by account" aside={daysCovered(d)}>
      {!first ? <Empty>{d.in_progress ? "Nothing has posted yet this month." : "No spending on record for this month."}</Empty>
        : who.only_one_bucket ? <Empty>Everything is on {first.owner === "joint" ? "joint" : `${first.owner}'s`} accounts.</Empty>
        : (
          <>
            <div className="donut-block">
              <Donut name="Spending by whose account paid" slices={slices} size={148} centre={[most.share, most.label]} />
              <Legend slices={slices} />
            </div>
            <p className="foot">Whose account the money left, not who bought what.</p>
          </>
        )}
    </Panel>
  );
}
