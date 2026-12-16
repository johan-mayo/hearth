import { useState, type ReactNode, type Ref } from "react";
import type { Account, Overview } from "./api.ts";
import { BarList, LineChart } from "./charts.tsx";
import { Donut } from "./Donut.tsx";
import { groupSlices } from "./donut.ts";
import { chartSlices } from "./slices.ts";
import { count, dayMonth, dayMonthYear, label, money, monthName, monthShort, monthYear, percent, plural, whose } from "./format.ts";
import type { SetupTarget } from "./setup.tsx";

export const WarnIcon = () => (
  <svg className="warn-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" role="img" aria-label="Worth a look">
    <path d="M8 2 14.5 13.5h-13Z" /><path d="M8 6.5v3.2M8 11.6v.1" />
  </svg>
);

/** The name and its mark. Given an address it is also the way back to the overview. */
export const Brand = ({ href }: { href?: string }) => {
  const mark = <span className="mark" aria-hidden="true"><svg viewBox="0 0 20 24"><path d="M10 1c1 4.5 6.5 7 6.5 13a6.5 6.5 0 0 1-13 0c0-3 1.5-4.5 3-6 .3 2 1.2 3 2.2 3.2C8 7.5 8.7 4 10 1Z" fill="currentColor" /></svg></span>;
  // Where there is no room for the name it is still what the link is called.
  return href ? <a className="brand" href={href} aria-label="Hearth">{mark}<span>Hearth</span></a> : <span className="brand">{mark}Hearth</span>;
};

/** A change in value: the arrow carries direction, so colour is never the only signal. */
function Delta({ cents }: { cents: number | null }) {
  if (cents === null || cents === 0) return <span className="muted">—</span>;
  return <span className="num"><i className={cents > 0 ? "up" : "down"}>{cents > 0 ? "▲" : "▼"}</i> {money(Math.abs(cents))}</span>;
}

/**
 * How one account moved since last month, in words where an arrow would mislead. A balance that
 * has not been updated has an unknown change, which is not the same as none. For something owed
 * the change is already turned round, so more than zero is debt paid off.
 */
function Moved({ a }: { a: Account }) {
  if (a.stale) return <span className="unknown"><WarnIcon /> not updated</span>;
  const cents = a.change_cents;
  if (cents === null || cents === 0) return <span className="muted">—</span>;
  if (a.class !== "liability") return <Delta cents={cents} />;
  return cents > 0 ? <span className="num">paid down {money(cents)}</span> : <span className="num"><i className="down">▼</i> owed {money(-cents)} more</span>;
}

/** A titled box. `titleRef` is for a panel whose title is somewhere to send the keyboard, when what it was on has gone. */
export function Panel({ title, aside, className, titleRef, children }: { title: string; aside?: ReactNode; className?: string; titleRef?: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return <section className={className ? `panel ${className}` : "panel"}><header><h2 ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</h2>{aside && <span>{aside}</span>}</header>{children}</section>;
}

export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;
/** A view with nothing in it yet: says what would fill it and, when it can be done from here, links to where. */
export const Nudge = ({ title, action, children }: { title: string; action?: string; children: ReactNode }) => (
  <section className="panel nudge"><div><h2>{title}</h2><p>{children}</p></div>{action && <a className="btn primary" href="#setup">{action}</a>}</section>
);
export const Rows = ({ children }: { children: ReactNode }) => <div className="rows">{children}</div>;
/**
 * One line of a list, with a drawing at the start of it if there is one. Given `onClick`, the whole line is a button. `mark` names a line that is
 * not a button so that the keyboard can be sent to it (`data-*` attributes to find it by).
 */
export const Row = ({ icon, name, sub, value, dim, onClick, mark }: { icon?: ReactNode; name: ReactNode; sub?: ReactNode; value: ReactNode; dim?: boolean; onClick?: () => void; mark?: Record<`data-${string}`, string | number> }) => {
  const cells = <><span className={icon ? "iconed" : undefined}>{icon}{name}{sub && <> <small>{sub}</small></>}</span><span className="num">{value}</span></>;
  return onClick ? <button type="button" onClick={onClick}>{cells}</button> : <div className={dim ? "dim" : undefined} {...mark} tabIndex={mark ? -1 : undefined}>{cells}</div>;
};

/** A list that shows its first lines, and the rest when asked. One line more than the limit is shown rather than hidden behind a button of the same height. */
export function Folding<T>({ items, shown, id, what, children }: { items: T[]; shown: number; id: string; what: string; children: (items: T[]) => ReactNode }) {
  const [all, setAll] = useState(false);
  const folds = items.length > shown + 1;
  return (
    <>
      <div id={id}>{children(all || !folds ? items : items.slice(0, shown))}</div>
      {folds && <p className="more"><button type="button" className="link" aria-expanded={all} aria-controls={id} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${items.length}`}<span className="sr"> {what}</span></button></p>}
    </>
  );
}

const GROUPS: [string, (a: Account) => boolean][] = [
  ["Cash", (a) => ["checking", "savings"].includes(a.type)],
  ["Investments", (a) => ["brokerage", "crypto"].includes(a.type)],
  ["Retirement and health", (a) => ["401k", "roth_401k", "ira", "roth_ira", "hsa"].includes(a.type)],
  ["Property", (a) => a.class === "asset"],
  ["Debt", (a) => a.class === "liability"],
];
const signed = (a: Account) => (a.class === "liability" ? -a.balance_cents : a.balance_cents);

/** Each account lands in the first group that claims it; empty groups are dropped. */
function groupAccounts(all: Account[]) {
  const left = new Set(all);
  return GROUPS.map(([title, belongs]) => {
    const accounts = [...left].filter(belongs);
    accounts.forEach((a) => left.delete(a));
    return { title, accounts, total_cents: accounts.reduce((n, a) => n + signed(a), 0) };
  }).filter((g) => g.accounts.length > 0);
}

const share = (cents: number, total: number) => (total ? `${money(cents)} · ${percent((cents / total) * 100)}` : money(cents));

// ── Net worth ────────────────────────────────────────────────────────────────

export function NetWorthView({ d }: { d: Overview }) {
  const nw = d.net_worth;
  const title = <header className="head"><h1>Net worth</h1></header>;
  const unvested = d.unvested;
  const counted = d.accounts.filter((a) => a.balance_as_of !== null);
  if (counted.length === 0) {
    return (
      <>
        {title}
        <Nudge title="No balances yet" action={d.in_progress ? "Go to setup" : undefined}>Net worth appears as soon as one account has a balance, and fills out as you add the rest.</Nudge>
      </>
    );
  }
  const movers = [...counted].sort((a, b) => Math.abs(b.change_cents ?? 0) - Math.abs(a.change_cents ?? 0));
  const assetGroups = groupAccounts(counted.filter((a) => a.class === "asset")).sort((a, b) => b.total_cents - a.total_cents);
  const debts = counted.filter((a) => a.class === "liability").sort((a, b) => b.balance_cents - a.balance_cents);
  const first = nw.history.length > 2 ? nw.history[0]! : null;
  return (
    <>
      {title}
      <section className="lead" aria-label="Net worth now">
        <div>
          <p className="home-figure num">{money(nw.net_worth_cents)}</p>
          <p className="home-moved"><Delta cents={nw.change_cents} /> since {monthName(nw.previous_month)}</p>
        </div>
        <dl className="glance">
          <div><dt>Assets</dt><dd className="num">{money(nw.assets_cents)}</dd></div>
          <div><dt>Owed</dt><dd className="num">{money(nw.liabilities_cents)}</dd></div>
          {first && <div><dt>Since {monthName(first.date)}</dt><dd><Delta cents={nw.net_worth_cents - first.net_worth_cents} /></dd></div>}
          {/* Shares that have not vested yet, which are no part of net worth: set apart, and said to be. */}
          {unvested.vests.length > 0 && (
            <div className="potential">
              <dt>Unvested · not counted</dt>
              <dd className="num">{unvested.unpriced.length === unvested.symbols.length ? `${count(unvested.symbols.reduce((n, s) => n + s.shares, 0))} shares` : money(unvested.total_cents)}</dd>
            </div>
          )}
        </dl>
      </section>
      <Panel title="Over the past year">
        <LineChart name="Net worth" height={240} points={nw.history.map((p) => ({ label: `${monthShort(p.date)} ’${p.date.slice(2, 4)}`, title: monthYear(p.date), value: p.net_worth_cents }))} />
      </Panel>
      <div className="pair">
        <Panel title="What moved" aside={`since ${monthName(nw.previous_month)}`}>
          {/* Three columns shared by every line: the account, what it stands at, and how it moved. */}
          <div className="fit">
            <div className="rows moved">
              {movers.map((a) => <div key={a.name}><span>{a.name}</span><small className="num">{money(signed(a))}</small><Moved a={a} /></div>)}
            </div>
          </div>
        </Panel>
        <Panel title="Where it sits" aside="value · share of assets">
          <BarList bars={assetGroups.map((g) => ({ label: g.title, value: g.total_cents, display: share(g.total_cents, nw.assets_cents), title: g.accounts.map((a) => a.name).join(", ") }))} />
          <h3>Owed</h3>
          {debts.length ? <Rows>{debts.map((a) => <Row key={a.name} name={a.name} sub={a.institution} value={money(a.balance_cents)} />)}</Rows> : <Empty>Nothing owed.</Empty>}
        </Panel>
      </div>
    </>
  );
}

// ── Investments ──────────────────────────────────────────────────────────────

/** Shares still to vest: what they would be worth today and when they arrive. Deliberately its own panel, outside every total. */
function Unvested({ d }: { d: Overview }) {
  const u = d.unvested;
  const [open, limit] = [u.vests.slice(0, 8), 8];
  const rest = u.vests.slice(limit);
  const sum = (vests: typeof u.vests) => (vests.every((v) => v.value_cents !== null) ? money(vests.reduce((n, v) => n + v.value_cents!, 0)) : "");
  return (
    <Panel title="Not yet vested" aside="potential · not in net worth or the figures above">
      <div className="potential-head">
        <div className="big num">{u.unpriced.length === u.symbols.length ? "—" : money(u.total_cents)}</div>
        <p className="muted">
          {u.symbols.map((s) => `${count(s.shares)} ${s.symbol}${s.price_cents === null ? ", no share price yet" : ` at ${money(s.price_cents)} a share`}`).join(" · ")}.
          {" "}What this turns into depends on the share price on each vest date, on staying employed until then, and on the tax withheld when it vests.
        </p>
      </div>
      <Rows>
        {open.map((v) => <Row key={v.id} name={dayMonthYear(v.vest_on)} sub={`${count(v.shares)} ${v.symbol} · ${v.account}`} value={v.value_cents === null ? "—" : money(v.value_cents)} />)}
        {rest.length > 0 && <Row dim name={`${plural(rest.length, "later vest")}, through ${dayMonthYear(rest.at(-1)!.vest_on)}`} value={sum(rest)} />}
      </Rows>
    </Panel>
  );
}

export function InvestmentsView({ d }: { d: Overview }) {
  const inv = d.investments;
  const c = inv.concentration;
  const more = c && d.unvested.symbols.find((s) => s.symbol === c.symbol);
  // The four largest holdings and the rest together. The list beside the ring has every one, each marked with the colour of its slice.
  const held = chartSlices("holdings", groupSlices(inv.positions.filter((p) => p.value_cents > 0).map((p) => ({ label: p.symbol, value: p.value_cents })), { maxNamed: 4, otherLabel: "Other" }), money);
  const named = new Map(held.map((s) => [s.label, s.color]));
  const together = held.find((s) => s.note);
  return (
    <>
      <header className="head"><h1>Investments</h1><span className="muted">{plural(inv.positions.length, "holding")} across {plural(inv.by_account.length, "account")}</span></header>
      {c && (
        <div className="callout"><WarnIcon />
          <div><b>One holding is {Math.round(c.pct)}% of what you've invested</b>
            <p>{c.symbol}{c.asset_class === "employer_stock" ? " is employer stock, so the same company also pays you." : " is your largest position."}
              {more && ` Another ${more.value_cents === null ? `${count(more.shares)} shares` : money(more.value_cents)} of it is still to vest.`}</p></div>
        </div>
      )}
      {inv.positions.length ? (
        <Panel title="Holdings" aside="value · share">
          <div className={held.length ? "holdings" : undefined}>
            {/* Holdings with no value recorded have nothing to be a share of; the list still names them. */}
            {held.length > 0 && (
              <div className="donut-block">
                <Donut name="Holdings by value" slices={held} size={168} centre={[money(inv.positions_total_cents), "in holdings"]} />
              </div>
            )}
            <BarList bars={inv.positions.map((p) => ({ swatch: p.value_cents > 0 ? named.get(p.symbol) ?? together?.color : undefined, label: <><span className="ticker">{p.symbol}</span><wbr />{p.asset_class && <small>{label(p.asset_class)}</small>}</>, value: p.value_cents, display: share(p.value_cents, inv.positions_total_cents), title: p.accounts }))} />
          </div>
          {together && <p className="foot">The smallest share one slice, {together.label} ({together.share}): {together.note}.</p>}
        </Panel>
      ) : <Nudge title="No holdings recorded" action={d.in_progress ? "Upload positions" : undefined}>Upload a positions file from your broker to see what you hold, how it is spread, and whether one company is too much of it.</Nudge>}
      {d.unvested.vests.length > 0 && <Unvested d={d} />}
      {inv.total_cents > 0 && (
        <div className="pair">
          <Panel title="By account" aside="value · share">
            <BarList bars={inv.by_account.map((a) => ({ label: <>{a.name} <small>{whose(d.people, a.owner)}</small></>, value: a.amount_cents, display: share(a.amount_cents, inv.total_cents) }))} />
          </Panel>
          <Panel title="By tax type" aside="value · share">
            <BarList bars={inv.by_tax_treatment.map((t) => ({ label: <>{label(t.tax_treatment)} <small>{t.accounts.join(", ")}</small></>, value: t.amount_cents, display: share(t.amount_cents, inv.total_cents) }))} />
          </Panel>
        </div>
      )}
    </>
  );
}

// ── Accounts ─────────────────────────────────────────────────────────────────

export interface AccountSetup { open: (target: SetupTarget) => void; reopen: (id: number) => void }

/**
 * One account on two lines: its name against what it stands at, then where it is held and whose
 * it is against how fresh that figure is. Given `onClick` the whole thing is a button, and says so with an arrow.
 */
function AccountRow({ a, people, onClick }: { a: Account; people: Overview["people"]; onClick?: () => void }) {
  const tax = label(a.tax_treatment);
  const cells = (
    <>
      <span className="acct-main">
        <span>{a.name}</span>
        <small>{[a.institution, whose(people, a.owner)].filter(Boolean).join(" · ")}{tax && tax !== "Other" && <i className="tag">{tax}</i>}</small>
      </span>
      <span className="acct-side">
        <span className="num">{a.balance_as_of === null ? <span className="muted">—</span> : money(signed(a))}</span>
        {a.balance_as_of === null ? <small>no balance yet</small> : a.stale ? <span className="stale"><WarnIcon />{a.days_old} days old</span> : <small>Updated {dayMonth(a.balance_as_of)}</small>}
      </span>
      {onClick && <span className="chev" aria-hidden="true">›</span>}
    </>
  );
  return onClick ? <button type="button" className="acct-row" onClick={onClick}>{cells}</button> : <div className="acct-row">{cells}</div>;
}

/** With `setup`, accounts can be added, and each line opens that account for a new balance or an edit. */
export function AccountsView({ d, setup }: { d: Overview; setup?: AccountSetup }) {
  return (
    <>
      <header className="head">
        <h1>Accounts</h1>
        <span className="head-side">
          <span className="muted">{plural(d.accounts.length, "account")}</span>
          <a className="btn quiet" href="#setup">Setup checklist</a>
          {setup && <button type="button" className="btn" onClick={() => setup.open({ kind: "new" })}>Add account</button>}
        </span>
      </header>
      <div className="masonry">
        {groupAccounts(d.accounts).map((g) => (
          <Panel key={g.title} title={g.title} aside={money(g.total_cents)}>
            <Rows>
              {g.accounts.map((a) => (
                <AccountRow key={a.id} a={a} people={d.people} onClick={setup && (() => setup.open({ kind: "account", account: a }))} />
              ))}
            </Rows>
          </Panel>
        ))}
        {d.closed_accounts.length > 0 && (
          <Panel title="Closed" aside="not counted">
            <Rows>
              {d.closed_accounts.map((a) => (
                <Row key={a.id} dim name={a.name} sub={`closed ${dayMonth(a.closed_on)}`}
                  value={setup ? <button type="button" className="btn small" onClick={() => setup.reopen(a.id)}>Reopen</button> : ""} />
              ))}
            </Rows>
          </Panel>
        )}
      </div>
      <p className="foot">{setup ? "Select an account to update its balance." : "Go to the current month to add or update accounts."}</p>
    </>
  );
}
