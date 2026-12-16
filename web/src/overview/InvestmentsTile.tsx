import type { Overview } from "../api.ts";
import { Donut } from "../Donut.tsx";
import { groupSlices } from "../donut.ts";
import { Legend } from "../Legend.tsx";
import { count, money } from "../format.ts";
import { buildRoute } from "../route.ts";
import { chartSlices } from "../slices.ts";
import { Empty, Panel, WarnIcon } from "../views.tsx";

/** What is held, the four largest and the rest together, and a word if one company is too much of it. */
export function InvestmentsTile({ d }: { d: Overview }) {
  const { investments: inv, unvested } = d;
  const c = inv.concentration;
  const held = chartSlices("holdings", groupSlices(inv.positions.filter((p) => p.value_cents > 0).map((p) => ({ label: p.symbol, value: p.value_cents })), { maxNamed: 4, otherLabel: "Other" }), money);
  const coming = c && unvested.symbols.find((s) => s.symbol === c.symbol);
  return (
    <Panel title="Investments" aside={inv.total_cents ? money(inv.total_cents) : undefined}>
      {held.length === 0
        ? <Empty>{inv.total_cents === 0 ? "Nothing invested is on record." : d.in_progress ? "Upload a positions file from your broker to see what this is made of." : "What this was made of is only kept for the latest upload."}</Empty>
        : (
          <div className="donut-block">
            <Donut name="Holdings by value" slices={held} size={148} centre={[String(inv.positions.length), inv.positions.length === 1 ? "holding" : "holdings"]} />
            <Legend slices={held} />
          </div>
        )}
      {c && (
        <p className="home-warn"><WarnIcon /><span><b>{c.symbol} is {Math.round(c.pct)}% of your holdings.</b>{c.asset_class === "employer_stock" && " It is employer stock, so the same company also pays you."}{coming && ` ${count(coming.shares)} more ${coming.shares === 1 ? "share is" : "shares are"} still to vest.`}</span></p>
      )}
      {inv.total_cents > 0 && <p className="home-link"><a className="link" href={buildRoute("investments", d.month, d.viewing)}>See investments</a></p>}
    </Panel>
  );
}
