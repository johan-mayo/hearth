import type { Overview } from "../api.ts";
import { BudgetsElsewhere, BudgetsTile } from "../budgets.tsx";
import { ComingUpTile } from "./ComingUpTile.tsx";
import { ChartTile, StoryTile } from "./HeroTile.tsx";
import { InOutTile } from "./InOutTile.tsx";
import { InvestmentsTile } from "./InvestmentsTile.tsx";
import { NeedsTile } from "./NeedsTile.tsx";
import { NetWorthTile } from "./NetWorthTile.tsx";
import { WhoPaidTile } from "./WhoPaidTile.tsx";

/**
 * The front page: how the month is going, what needs a person, and one tile for each of the rest.
 * Every figure comes with the month from the server. Each button and link only goes to, or opens, where
 * something can be done, except for the one that confirms new deposits (NeedsTile).
 *
 * The story and its chart share one large tile; on a phone they come apart, with what needs you between them.
 */
export function OverviewView({ d, onChanged, onBudgets }: { d: Overview; onChanged: () => void; onBudgets: () => void }) {
  const tiles = [
    d.home.who_paid && <WhoPaidTile key="who" d={d} who={d.home.who_paid} />,
    <InOutTile key="io" d={d} />,
    <NetWorthTile key="nw" d={d} />,
    d.home.budgets && <BudgetsTile key="budgets" d={d} budgets={d.home.budgets} onEdit={onBudgets} />,
    d.home.upcoming && <ComingUpTile key="up" d={d} upcoming={d.home.upcoming} />,
    <InvestmentsTile key="inv" d={d} />,
  ].filter(Boolean);
  return (
    <>
      <div className="home-top">
        <div className="home-hero"><StoryTile d={d} /><ChartTile d={d} /></div>
        <NeedsTile d={d} onChanged={onChanged} />
      </div>
      {/* Three to a row, and six of them in the current month; four make two rows of two, and five a row of three over one of two. */}
      <div className="home-tiles" data-tiles={tiles.length}>{tiles}</div>
      {!d.home.budgets && <BudgetsElsewhere d={d} topic="overview" />}
    </>
  );
}
