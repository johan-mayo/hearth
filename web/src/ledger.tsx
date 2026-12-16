// The ledger on Spending: one list of what was spent, the latest first, with what is still to come above it. Everything
// else here is a way to narrow that list: the months, the categories against their usual, and the Recurring card.
// All of it is worked out from the month the page already has, so narrowing asks the server for nothing.
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import type { MonthCharge, Overview, Renewals } from "./api.ts";
import { dayMonth, money, moneyCompact, moneyExact, monthName, monthShort, monthYear, plural, weekday } from "./format.ts";
import { GroupIcon, groupOf } from "./icons/GroupIcon.tsx";
import { buildRoute } from "./route.ts";
import { sliceColor } from "./slices.ts";
import { WIDE, againstUsual, byCategory, byDay, categoryOf, daysCovered, narrowed, stillToCome, type ComingItem, type Narrowing, type Show, type UsualRow } from "./spending-figures.ts";
import { Empty, Folding, Panel, WarnIcon } from "./views.tsx";

const KINDS = [["bill", "Bills", "Bill"], ["subscription", "Subscriptions", "Subscription"], ["adhoc", "One-off", "One-off"]] as const;
const COLOR: Record<MonthCharge["kind"], string> = { bill: sliceColor("kind", 0), subscription: sliceColor("kind", 1), adhoc: sliceColor("kind", 2) };
const Key = ({ kind, children }: { kind: MonthCharge["kind"]; children: ReactNode }) => <span><i style={{ background: COLOR[kind] }} />{children}</span>;

interface Narrows { by: Narrowing; onNarrow: (change: Partial<Narrowing>) => void }

// ── The months ───────────────────────────────────────────────────────────────

const MONTHS_SHOWN = 7;

/** Each month as a column, and the way to it. Narrowed to what recurs, so are the columns. */
export function MonthStrip({ d, show }: { d: Overview; show: Show }) {
  const recurring = show === "recurring";
  const months = d.home.months.slice(-MONTHS_SHOWN).map((m) => {
    const parts = { bill: m.bills_cents, subscription: m.subscriptions_cents, adhoc: recurring ? 0 : m.adhoc_cents };
    return { month: m.month, unfinished: m.in_progress, parts, total: parts.bill + parts.subscription + parts.adhoc };
  });
  const most = Math.max(1, ...months.map((m) => m.total));
  const kinds = KINDS.filter(([kind]) => !recurring || kind !== "adhoc");
  return (
    <section className="panel strip" aria-labelledby="month-by-month">
      <header><h2 id="month-by-month">Month by month{recurring && ": recurring only"}</h2><p className="keys">{kinds.map(([kind, many]) => <Key key={kind} kind={kind}>{many}</Key>)}</p></header>
      {months.length < 2 ? <Empty>{months.length === 0 ? "Nothing has been spent in any month on record." : "One month on record so far."} Each later upload adds to this, and a second month is enough to start comparing.</Empty> : (
        <ol>
          {months.map(({ month, unfinished, parts, total }) => (
            // The month still under way is drawn and named as unfinished, so it is not read as a drop.
            <li key={month}>
              <a href={buildRoute("spending", month, d.viewing)} aria-current={month === d.month ? "true" : undefined}>
                <span className={unfinished ? "column unfinished" : "column"} aria-hidden="true">{[...KINDS].reverse().map(([kind]) => parts[kind] > 0 && <i key={kind} style={{ height: `${(parts[kind] / most) * 100}%`, "--part": COLOR[kind] } as object} />)}</span>
                <span className="month-name"><span aria-hidden="true">{monthShort(month)}</span><span className="sr">{monthYear(month)}</span>{unfinished && <em> so far</em>}</span>
                <b className="num" aria-hidden="true"><span className="roomy">{money(total)}</span><span className="tight">{moneyCompact(total)}</span></b>
                <span className="sr">{money(total)}: {kinds.map(([kind, many]) => `${many} ${money(parts[kind])}`).join(", ")}</span>
              </a>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// ── The categories ───────────────────────────────────────────────────────────

/** How a category stands against its usual, which is always the middle of the bar, whatever the category's size. */
function Bullet({ u }: { u: UsualRow }) {
  const ratio = u.usual_cents > 0 ? Math.min(u.amount_cents / u.usual_cents, 2) : 2;
  return <span className="bullet" aria-hidden="true"><i style={{ width: `${Math.min(ratio, 1) * 50}%` }} />{ratio > 1 && <b style={{ width: `${(ratio - 1) * 50}%` }} />}<u /></span>;
}
const Off = ({ u }: { u: UsualRow }) => <b className={u.over ? "more-than num" : "less-than num"}><span aria-hidden="true">{u.over ? "▲" : "▼"} </span>{money(u.size_cents)} {u.over ? "more" : "less"}</b>;

/** On a narrow page the list has to come soon, so what moved most is a few chips over it, and the rest opens from the last of them. */
const CHIPS = 3;

/**
 * Every category, each of which narrows the list to itself. Those that moved are first, against their usual; narrowed to what
 * recurs, it is what the month's bills and subscriptions come to in each.
 */
export function Categories({ d, by, onNarrow }: { d: Overview } & Narrows) {
  const [open, setOpen] = useState(false);
  const c = d.spending.compared;
  const recurring = by.show === "recurring";
  const { moved, same } = c && !recurring ? againstUsual(c) : { moved: [], same: byCategory(narrowed(d.home.charges, { ...WIDE, show: by.show })) };
  const all = moved.length + same.length;
  const press = (category: string) => ({ "aria-pressed": by.category === category, onClick: () => onNarrow({ category: by.category === category ? "" : category }) });
  const months = c && (c.months.length === 1 ? monthName(c.months[0]!) : `${monthShort(c.months[0]!)}–${monthShort(c.months.at(-1)!)}`);
  const title = recurring ? "Recurring by category" : c ? "Against your usual" : "By category";
  const flat = (rows: typeof same) => (
    <ul className="facets flat">
      {rows.map((r) => <li key={r.category}><button type="button" {...press(r.category)}><GroupIcon name={r.category} /><span className="facet-name">{r.category}</span><b className="num">{money(r.amount_cents)}</b></button></li>)}
    </ul>
  );
  return (
    <div className="rail">
      {moved.length > 0 && (
        <ul className="quick" aria-label="What moved most against your usual">
          {moved.slice(0, CHIPS).map((u) => <li key={u.category}><button type="button" {...press(u.category)}><GroupIcon name={u.category} size={16} /><span>{u.category}</span><Off u={u} /></button></li>)}
          <li><button type="button" aria-expanded={open} aria-controls="categories" onClick={() => setOpen(!open)}>{open ? "Fewer" : `All ${all}`}<span className="sr"> categories</span></button></li>
        </ul>
      )}
      <div id="categories" className={open || moved.length === 0 ? "open" : undefined}>
        <Panel title={title} aside={recurring ? daysCovered(d) : c && `${c.through_day ? `first ${plural(c.through_day, "day")}` : "whole month"}, ${months}`}>
          {all === 0 ? <Empty>{d.in_progress ? "Nothing has posted yet this month." : "No spending on record for this month."}</Empty> : (
            <>
              {moved.length > 0 && <p className="foot lead-in">The upright line is your usual. Select a category to narrow the list to it.</p>}
              {moved.length > 0 && <Folding items={moved} shown={7} id="against-usual" what="categories that moved">{(rows) => (
                <ul className="facets">
                  {rows.map((u) => (
                    <li key={u.category}>
                      <button type="button" {...press(u.category)}>
                        <GroupIcon name={u.category} /><span className="facet-name">{u.category}</span><b className="num">{money(u.amount_cents)}</b>
                        <Bullet u={u} />
                        <span className="facet-note"><Off u={u} /><span className="num">{u.usual_cents > 0 ? `usually ${money(u.usual_cents)}` : "nothing usually"}</span></span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}</Folding>}
              {moved.length > 0 && same.length > 0 && <h3>As usual</h3>}
              {same.length > 0 && flat(same)}
              {!c && !recurring && <p className="foot">Nothing earlier to compare with yet. A second month on record is enough to start.</p>}
            </>
          )}
        </Panel>
      </div>
    </div>
  );
}

// ── What recurs ──────────────────────────────────────────────────────────────

/** What bills and subscriptions come to by the month, and the way to all of them. It goes by the Recurring list, or by past charges until there is something on it. */
export function RecurringCard({ d, list, onOpen }: { d: Overview; list: Renewals | null; onOpen: () => void }) {
  const s = d.spending;
  const active = list ? [...list.bill.items, ...list.subscription.items].filter((i) => i.status === "active").length : 0;
  const [bills, subscriptions] = active > 0 ? [list!.bill.monthly_cents, list!.subscription.monthly_cents] : [s.bills_monthly_cents, s.subscriptions_monthly_cents];
  const total = bills + subscriptions;
  const next = d.home.upcoming?.items.reduce<{ name: string; expected_on: string; amount_cents: number } | null>((most, i) => (!most || i.amount_cents > most.amount_cents ? i : most), null);
  const asked = list?.suggestions.length ?? 0;
  return (
    <Panel title="Recurring" className="recurring-card" aside={active > 0 && plural(active, "item")}>
      {total === 0 ? <Empty>No bills or subscriptions yet. Hearth suggests one once it has been charged a few months running.</Empty> : (
        <>
          <p className="home-figure num">{money(total)}</p>
          <p className="muted">a month, bills and subscriptions together{active === 0 && ", going by past charges"}</p>
          <span className="split-bar" aria-hidden="true">{bills > 0 && <i style={{ flexGrow: bills, background: COLOR.bill }} />}{subscriptions > 0 && <i style={{ flexGrow: subscriptions, background: COLOR.subscription }} />}</span>
          <p className="keys num"><Key kind="bill">Bills {money(bills)}</Key><Key kind="subscription">Subscriptions {money(subscriptions)}</Key></p>
        </>
      )}
      {next && <p className="foot">Next big one: {next.name}, {dayMonth(next.expected_on)}.</p>}
      {asked > 0 && <p className="foot">{plural(asked, "charge looks", "charges look")} like {asked === 1 ? "it renews" : "they renew"}, for you to confirm.</p>}
      <p className="home-link"><button type="button" className="link" onClick={onOpen}>Narrow the list to these</button></p>
    </Panel>
  );
}

// ── The list ─────────────────────────────────────────────────────────────────

/** What a line says besides its name and amount. On a narrow page it goes under the name. */
const About = ({ category, kind, children }: { category: ReactNode; kind: MonthCharge["kind"]; children: ReactNode }) => (
  <span className="txn-about"><span>{category}</span><span className="keys">{kind !== "adhoc" && <Key kind={kind}>{KINDS.find(([k]) => k === kind)![2]}</Key>}</span><span>{children}</span></span>
);

/** What is expected and has not been seen. It is worked out, and drawn so that nobody takes it for a charge. */
function StillToCome({ d, by }: { d: Overview; by: Narrowing }) {
  const [later, setLater] = useState(false);
  const coming = stillToCome(d);
  // Which account will be charged is not known, and what was bought by choice is never expected.
  if (!coming || by.show === "adhoc" || by.account !== "") return null;
  const groups = new Map(d.home.groups.map((g) => [g.merchant, g.category]));
  const group = (i: ComingItem) => groupOf(groups.get(i.merchant), i.kind);
  const items = coming.items.filter((i) => (by.category === "" || categoryOf({ category: group(i) }) === by.category) && i.name.toLowerCase().includes(by.q.trim().toLowerCase()));
  const [soon, next] = [items.filter((i) => i.expected_on.slice(0, 7) <= d.month), items.filter((i) => i.expected_on.slice(0, 7) > d.month)];
  if (items.length === 0) return null;
  const sum = (some: ComingItem[]) => some.reduce((n, i) => n + i.amount_cents, 0);
  const about = (cents: string) => <><span aria-hidden="true">~</span><span className="sr">about </span>{cents}</>;
  const rows = (some: ComingItem[]) => (
    <ul>
      {some.map((i, n) => (
        <li key={n} className="txn">
          <GroupIcon name={group(i)} /><span className="txn-name">{i.name}</span>
          <About category={i.late ? `expected ${dayMonth(i.expected_on)}, not seen yet` : `due ${dayMonth(i.expected_on)}`} kind={i.kind}>{null}</About>
          <span className="txn-amount num">{about(moneyExact(i.amount_cents))}</span>
        </li>
      ))}
    </ul>
  );
  const month = next.length > 0 && monthName(next[0]!.expected_on);
  return (
    <section className="to-come" aria-labelledby="to-come">
      <header><h3 id="to-come">{soon.length > 0 ? `Still to come in ${monthName(d.month)}` : `Nothing more is expected in ${monthName(d.month)}`}</h3>{soon.length > 0 && <span className="num">{about(money(sum(soon)))}</span>}</header>
      {soon.length > 0 && rows(soon)}
      {next.length > 0 && <p className="foot">{soon.length > 0 ? "Then " : ""}{plural(next.length, soon.length > 0 ? "more" : "bill", soon.length > 0 ? "more" : "bills")} by {dayMonth(next.at(-1)!.expected_on)}, {about(money(sum(next)))}. <button type="button" className="link" aria-expanded={later} aria-controls="to-come-later" onClick={() => setLater(!later)}>{later ? "Hide" : "Show"} {month}</button></p>}
      <div id="to-come-later">{later && next.length > 0 && rows(next)}</div>
    </section>
  );
}

const FIRST = 20, MORE = 100;

/**
 * The charges themselves, by day, with what narrows them along the top. `children` is what goes over the list when it is
 * narrowed to what recurs: the Recurring list itself. Selecting a line corrects its merchant.
 */
export function Ledger({ d, by, onNarrow, onPick, titleRef, children }: { d: Overview; onPick: (c: MonthCharge) => void; titleRef: Ref<HTMLHeadingElement>; children?: ReactNode } & Narrows) {
  const charges = d.home.charges;
  const flagged = new Set(d.home.unusual.map((c) => c.transaction_id));
  const month = monthName(d.month);
  const accounts = [...new Set(charges.map((c) => c.account))].sort((a, b) => a.localeCompare(b));
  const shown = narrowed(charges, by);
  const asked = JSON.stringify([d.month, d.viewing, by]);
  const [wanted, setWanted] = useState({ asked, n: FIRST });
  const limit = wanted.asked === asked ? wanted.n : FIRST;
  // Whole days only, so that what a day comes to is never over half of its lines.
  let n = 0;
  const days = byDay(shown).filter((x) => { const there = n < limit; if (there) n += x.charges.length; return there; });
  const rest = shown.slice(n);
  // Opening more of the list takes the keyboard to the first new line: the button has moved, or gone.
  const next = useRef<string | null>(null);
  useEffect(() => { if (next.current) document.getElementById(next.current)?.focus(); next.current = null; });

  const is = { recurring: charges.filter((c) => c.kind !== "adhoc").length, adhoc: charges.filter((c) => c.kind === "adhoc").length };
  const narrow = by.category !== "" || by.account !== "" || by.q.trim() !== "" || by.show !== "all";
  const total = money(shown.reduce((sum, c) => sum + c.amount_cents, 0));
  const clear = <button type="button" className="link" onClick={() => onNarrow(WIDE)}>Show everything</button>;
  const line = (c: MonthCharge) => (
    <li key={c.id}>
      <button type="button" className="txn" id={`charge-line-${c.id}`} onClick={() => onPick(c)}>
        <GroupIcon name={groupOf(c.category, c.kind === "subscription" ? "subscription" : "bill")} /><span className="txn-name">{c.name}{flagged.has(c.id) && <WarnIcon />}</span>
        <About category={c.category === "Subscriptions" && c.kind === "subscription" ? null : categoryOf(c)} kind={c.kind}>{c.account}</About>
        <span className="txn-amount num">{moneyExact(c.amount_cents)}</span>
      </button>
    </li>
  );
  return (
    <section className="panel ledger" aria-labelledby="ledger">
      <h2 id="ledger" className="sr" ref={titleRef} tabIndex={-1}>What was spent in {month}</h2>
      <form role="search" className="ledger-tools" onSubmit={(e) => e.preventDefault()}>
        <label className="search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
          <span className="sr">Search {month}</span><input type="search" value={by.q} maxLength={100} placeholder={`Search ${month}`} onChange={(e) => onNarrow({ q: e.target.value })} />
        </label>
        <div className="seg" role="group" aria-label="What to show">
          {([["all", "All", charges.length], ["recurring", "Recurring", is.recurring], ["adhoc", "One-off", is.adhoc]] as const).map(([show, name, count]) => (
            <button key={show} type="button" aria-pressed={by.show === show} onClick={() => onNarrow({ show })}>{name} <small className="num">{count}</small></button>
          ))}
        </div>
        {(accounts.length > 1 || by.account !== "") && (
          <select aria-label="Account" value={by.account} onChange={(e) => onNarrow({ account: e.target.value })}>
            <option value="">Any account</option>
            {(accounts.includes(by.account) || by.account === "" ? accounts : [by.account, ...accounts]).map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        )}
      </form>
      {children}
      {by.show === "recurring" && <h3 className="ledger-title">Charged in {daysCovered(d, month)}</h3>}
      <p className={narrow ? "ledger-sum" : "sr"} role="status">
        {shown.length === 0 && charges.length > 0 ? `Nothing in ${month} matches. ` : <><b className="num">{total}</b> in {plural(shown.length, "charge")}{by.category && `, ${by.category}`}{by.account && `, ${by.account}`}. </>}
        {narrow && clear}
      </p>
      <StillToCome d={d} by={by} />
      {charges.length === 0 && <Empty>{d.in_progress ? "Nothing has posted yet this month." : "No spending on record for this month."}</Empty>}
      {days.map(({ day, total_cents, charges: of }) => (
        <section key={day}>
          <h3 className="day"><span>{day === d.as_of && d.in_progress && "Today, "}{weekday(day)} {dayMonth(day)}</span><b className="num">{moneyExact(total_cents)}</b></h3>
          <ul>{of.map(line)}</ul>
        </section>
      ))}
      {rest.length > 0 && (
        <p className="more"><button type="button" className="btn" onClick={() => { next.current = `charge-line-${rest[0]!.id}`; setWanted({ asked, n: limit + MORE }); }}>Show {rest.length > MORE ? `${MORE} of the ${rest.length} left` : `${rest.length} more`}, {dayMonth(rest.at(-1)!.posted_on)}{rest.at(-1)!.posted_on !== rest[0]!.posted_on && ` to ${dayMonth(rest[0]!.posted_on)}`}</button></p>
      )}
    </section>
  );
}
