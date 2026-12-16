// The Budgets page: each budget against how far the month has got, and not only against its limit; how it would have done in
// the months before; and what has no budget. Nothing is changed here but through the dialog (budgets.tsx) the buttons open.
import type { BudgetMonths, BudgetStatus, Overview } from "./api.ts";
import { BudgetsElsewhere, amount } from "./budgets.tsx";
import { listed, money, moneyAuto, monthName, monthShort, plural } from "./format.ts";
import { GroupIcon, groupOf } from "./icons/GroupIcon.tsx";
import { recurringHref, transactionsHref } from "./route.ts";
import { categoryOf, stillToCome, type ComingItem } from "./spending-figures.ts";
import { monthSoFar, nextFor } from "./budget-figures.ts";
import { Empty, Folding, Panel, WarnIcon } from "./views.tsx";

/** What was spent of a budget, with an upright line at how far the month has got, where that says something. */
const Track = ({ ratio, pace, day }: { ratio: number; pace: number | null; day?: number }) => (
  <span className={day ? "track large" : "track"} aria-hidden="true">
    <i style={{ width: `${Math.min(ratio, 1) * 100}%` }} />
    {pace !== null && <u style={{ left: `${pace * 100}%` }}>{day && <em>day {day}</em>}</u>}
  </span>
);

/** The months before against the budget as it is now. Twice the budget is as high as it goes. */
function Past({ b, past }: { b: BudgetStatus; past: BudgetMonths["budgets"][number]["past"] }) {
  const over = past.filter((m) => m.spent_cents > b.monthly_cents).length;
  return (
    <div className="past" role="img" aria-label={`Over in ${over} of the ${plural(past.length, "month")} before: ${past.map((m) => `${monthName(m.month)} ${money(m.spent_cents)}`).join(", ")}.`}>
      <span>{past.map((m) => <i key={m.month} className={m.spent_cents > b.monthly_cents ? "over" : undefined} title={`${monthShort(m.month)}: ${money(m.spent_cents)}`} style={{ height: `${Math.max(Math.min(m.spent_cents / b.monthly_cents, 2) * 50, 4)}%` }} />)}<u /></span>
      <small>{over} of {past.length} over</small>
    </div>
  );
}

function BudgetLine({ b, d, months, coming, onEdit }: { b: BudgetStatus; d: Overview; months: BudgetMonths; coming: ComingItem[]; onEdit: (category: string) => void }) {
  const of = months.budgets.find((x) => x.category === b.category)!;
  const { pace } = monthSoFar(d);
  return (
    <li className={`budget-row ${b.state}`}>
      <GroupIcon name={b.category} size={24} />
      <div className="budget-name"><h3>{b.category}</h3><p className="num"><b>{amount(b.spent_cents)}</b> of {moneyAuto(b.monthly_cents)}</p></div>
      <div className="budget-how">
        <Track ratio={b.ratio} pace={of.fixed ? null : pace} />
        <p>
          {b.state === "over" ? <b className="more-than num"><span aria-hidden="true">▲ </span>{amount(b.over_cents)} over</b>
            : <b className="num">{b.state === "near" && <WarnIcon />}{b.left_cents === 0 ? "All of it spent" : `${amount(b.left_cents)} ${d.in_progress ? "left" : "under"}`}</b>}
          {" "}<span className="muted">{nextFor(b, d, of.fixed, coming)}</span>
        </p>
        <p className="muted">{b.unmatched ? "No spending is on record under this name." : b.why ?? (d.in_progress ? "Nothing spent yet." : "Nothing was spent.")}{b.why && <> <a className="link" href={transactionsHref(d.month, null, { category: b.category })}>See charges<span className="sr">, {b.category}</span></a></>}</p>
      </div>
      {of.past.length > 0 ? <Past b={b} past={of.past} /> : <span />}
      <button type="button" className="btn small" onClick={() => onEdit(b.category)}>Edit<span className="sr"> the {b.category} budget</span></button>
    </li>
  );
}

export function BudgetsView({ d, onEdit }: { d: Overview; onEdit: (category?: string) => void }) {
  const { budgets, budget_months: months, groups } = d.home;
  const { day, days, pace } = monthSoFar(d);
  const head = (
    <header className="head spending-head">
      <div><h1>Budgets</h1><p>{monthName(d.month)}{d.in_progress ? `, day ${day} of ${days}` : ", measured against the budgets as they are now"}</p></div>
      {budgets && <button type="button" className="btn primary" onClick={() => onEdit()}>{budgets.length > 0 ? "New budget" : "Set a budget"}</button>}
    </header>
  );
  if (!budgets || !months) return <>{head}<BudgetsElsewhere d={d} topic="budgets" /></>;

  const total = budgets.reduce((n, b) => n + b.monthly_cents, 0);
  const spent = budgets.reduce((n, b) => n + b.spent_cents, 0);
  const over = budgets.filter((b) => b.state === "over").length;
  const category = new Map(groups.map((g) => [g.merchant, g.category]));
  const soon = (stillToCome(d)?.items ?? []).filter((i) => i.expected_on.slice(0, 7) <= d.month);
  const comingIn = (name: string) => soon.filter((i) => categoryOf({ category: groupOf(category.get(i.merchant), i.kind) }).toLowerCase() === name.toLowerCase());
  const bills = d.spending.bills_monthly_cents;
  return (
    <>
      {head}
      {budgets.length > 0 && (
        <section className="panel budget-sum" aria-label="All budgets together">
          <p><span>Spent against budgets</span><b className="num">{money(spent)} <small>of {money(total)}</small></b></p>
          <Track ratio={spent / total} pace={pace} day={d.in_progress ? day : undefined} />
          <p><span>Passed their limit</span><b className="num">{over} <small>of {budgets.length}</small></b></p>
        </section>
      )}
      <div className="budget-page">
        <Panel title="Your budgets" aside={budgets.length > 0 && d.in_progress && `the upright line is where day ${day} falls`}>
          {budgets.length === 0 ? <Empty>No budgets yet. {months.without.length > 0 ? "Set one to see when a category runs over. What each usually comes to is beside its name." : "Set one to see when a category runs over."}</Empty>
            : <ul className="budget-rows">{budgets.map((b) => <BudgetLine key={b.category} b={b} d={d} months={months} coming={comingIn(b.category)} onEdit={onEdit} />)}</ul>}
        </Panel>
        <div>
          {months.without.length > 0 && (
            <Panel title="No budget yet" aside="a usual month">
              <Folding items={months.without} shown={6} id="no-budget" what="categories with no budget">{(some) => (
                <ul className="no-budget">
                  {some.map((c) => (
                    <li key={c.category}>
                      <GroupIcon name={c.category} /><span>{c.category}<small className="num">usually about {money(c.usual_cents)}, {amount(c.spent_cents)} {d.in_progress ? "so far" : `in ${monthName(d.month)}`}</small></span>
                      <button type="button" className="btn small" onClick={() => onEdit(c.category)}>Set one<span className="sr"> for {c.category}</span></button>
                    </li>
                  ))}
                </ul>
              )}</Folding>
            </Panel>
          )}
          {bills > 0 && (
            <Panel title="Not worth budgeting" aside={`${money(bills)} a month`}>
              <p className="muted">{d.spending.bills.length > 1 ? listed(d.spending.bills.map((i) => i.name)) : "Bills"} cost much the same every month, so a limit says little about them. <a className="link" href={recurringHref(d.month, null)}>See them in Spending</a></p>
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}
