// "Worth a second look", at the top of Spending: one thing at a time, with what it was judged by beside the buttons that
// answer it, and the rest of them in a list. New deposits are the ones "Needs you" on the Overview asks about, and both read
// the same record, so an answer given in either place is given. Nothing is sent but by one of the buttons here.
import { useRef, useState, type ReactNode } from "react";
import { send, type IncomeKind, type Overview, type RenewalItem, type Renewals, type UnusualCharge } from "./api.ts";
import { dayMonth, money, moneyAuto, moneyExact, plural, weekday } from "./format.ts";
import { GroupIcon } from "./icons/GroupIcon.tsx";
import { SettledNote, chargeButton, useSettling } from "./needs.tsx";
import { settlePrice } from "./recurring.tsx";
import { evidence } from "./spending-figures.ts";
import type { Target } from "./spending.tsx";
import { Folding, WarnIcon } from "./views.tsx";

const ANSWERS: [IncomeKind, string, string][] = [["recurring", "Recurring", "recurring income"], ["one_off", "One-off", "a one-off"], ["not_income", "Not income", "not income"]];
const guessed = (kind: IncomeKind) => ANSWERS.find(([k]) => k === kind)![1].toLowerCase();

type Deposit = Overview["money_in"]["sources"][number];
/** One thing to look at, whatever it is about. `open` is what is shown when it is its turn, with Later among its buttons. */
interface Look { key: string; icon: ReactNode; name: string; amount: string; why: string; ask?: boolean; open: (later: ReactNode) => ReactNode }

/** Beside a deposit, where a charge has its category's: the arrow of the Income tab. */
const MoneyInIcon = () => <svg className="group-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3.5V14m-4-4 4 4 4-4" /><path d="M4.5 15.5V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5" /></svg>;

/** This charge among the merchant's earlier ones, with a line at what is usual. It is told in words for whoever cannot see it. */
function Evidence({ c }: { c: UnusualCharge }) {
  const { before, charge, usual, ticks, months } = evidence(c);
  const at = ({ x, y }: { x: number; y: number }) => ({ left: `${x}%`, bottom: `${y}%` });
  return (
    <div className="evidence" role="img" aria-label={`${plural(c.visits, "earlier charge")}, usually about ${money(c.usual_cents)}. This one is ${moneyExact(c.amount_cents)}.`}>
      {ticks.map((t) => <span key={t.cents} className="evidence-tick" style={{ bottom: `${t.y}%` }}><em>{money(t.cents)}</em></span>)}
      <span className="evidence-usual" style={{ bottom: `${usual}%` }}><em>usually about {money(c.usual_cents)}</em></span>
      {before.map((spot, i) => <i key={i} className="evidence-dot" style={at(spot)} />)}
      {/* Its figure is on the side there is room. */}
      <i className={charge.x < 50 ? "evidence-dot now early" : "evidence-dot now"} style={at(charge)}><em>{moneyExact(c.amount_cents)}</em></i>
      <span className="evidence-months">{months.map((m) => <em key={m.x} style={{ left: `${m.x}%` }}>{m.label}</em>)}</span>
    </div>
  );
}

/**
 * The queue. What is open is the first of them, unless another was picked; Later puts one at the end of the line, in this
 * page only. A charge said to be fine moves to "Already checked", where that can be undone.
 */
export function SecondLook({ d, list, onPick, onChanged }: { d: Overview; list: Renewals | null; onPick: (t: Target) => void; onChanged: () => void }) {
  const at = useSettling(d, onChanged);
  const [picked, setPicked] = useState<string | null>(null);
  const [later, setLater] = useState<string[]>([]);
  // On a narrow page the rest of the line is one row that names them, until it is opened.
  const [listed, setListed] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const queue = useRef<HTMLDivElement>(null);
  const { unusual, checked } = d.home;
  const m = d.money_in;
  const busy = at.busy !== null;
  /** Opens one, and takes the keyboard to it: what was pressed may be a long way from it, or gone. */
  const turnTo = (key: string | null) => { setPicked(key); setListed(false); requestAnimationFrame(() => title.current?.focus()); };

  const charge = (c: UnusualCharge): Look => ({
    key: `charge-${c.transaction_id}`, icon: <GroupIcon name={c.category} />, name: c.description, amount: moneyExact(c.amount_cents), why: "More than usual",
    open: (later) => (
      <>
        <p className="muted">{weekday(c.posted_on)} {dayMonth(c.posted_on)} · {c.category ?? "Uncategorised"} · {c.account} · {plural(c.visits, "earlier visit")}</p>
        <Evidence c={c} />
        <div className="answers">
          <button type="button" id={chargeButton(c.transaction_id)} className="btn primary" disabled={busy} aria-describedby="look-does" onClick={() => at.looksRight(c)}>{at.busy === chargeButton(c.transaction_id) ? "Marking…" : "Looks right"}<span className="sr">: {c.description}</span></button>
          <button type="button" className="btn" aria-describedby="look-does" onClick={() => onPick({ key: c.merchant, flow: "out", name: c.description, kind: "adhoc", basis: c.basis })}>Fix it<span className="sr">: {c.description}</span></button>
          {later}
        </div>
        <p className="effect" id="look-does">Looks right clears the flag and opens the next one. The charge itself is not changed. Fix it opens the merchant, to change its category or kind. <a className="link" href={c.goes_to}>See in Transactions<span className="sr">: {c.description}</span></a></p>
      </>
    ),
  });
  const deposit = (s: Deposit, n: number): Look => ({
    key: `payer-${s.payer}`, icon: <MoneyInIcon />, name: s.name, amount: money(s.amount_cents), why: "New deposit", ask: true,
    open: (later) => (
      <>
        <p className="muted">{s.last_on && `${weekday(s.last_on)} ${dayMonth(s.last_on)} · `}{s.count > 1 ? `${s.count} deposits` : "the first from this payer"}</p>
        <div className="look-why"><p><b>What kind of money is it?</b></p><p>Hearth guessed {guessed(s.kind)}: {s.why}.</p></div>
        <div className="answers" role="group" aria-label={`What kind of money ${s.name} is`} aria-describedby="look-does">
          {ANSWERS.map(([kind, name, filed]) => {
            const button = `payer-${n}-${kind}`;
            return <button key={kind} type="button" id={button} className={kind === s.kind ? "btn primary" : "btn"} disabled={busy} onClick={() => void at.run(button, () => send("POST", "api/merchant", { key: s.payer, flow: "in", kind }), () => ({ text: `${s.name} is filed as ${filed}.` }))}>{name}</button>;
          })}
          {later}
        </div>
        <p className="effect" id="look-does">Your answer files it under Income, and takes it off Needs you on the Overview. Not income takes it out of the totals.</p>
      </>
    ),
  });
  const price = (i: RenewalItem): Look => {
    const { was_cents, now_cents, charged_on } = i.price!;
    const [yes, no] = [`look-accept-${i.id}`, `look-keep-${i.id}`];
    const more = now_cents - was_cents;
    const payments = { weekly: 52, monthly: 12, yearly: 1 }[i.cadence];
    return {
      key: `price-${i.id}`, icon: <GroupIcon name={i.category ?? (i.section === "subscription" ? "Subscriptions" : null)} />, name: i.name, amount: moneyExact(now_cents), why: more > 0 ? "Price went up" : "Price went down",
      open: (later) => (
        <>
          <p className="muted">{weekday(charged_on)} {dayMonth(charged_on)} · on your Recurring list</p>
          <div className="look-why"><p>Was <b className="num">{moneyAuto(was_cents)}</b>, now <b className="num">{moneyAuto(now_cents)}</b></p><p>That is {money(Math.abs(more) * payments)} {more > 0 ? "more" : "less"} a year.</p></div>
          <div className="answers">
            <button type="button" id={yes} className="btn primary" disabled={busy} aria-describedby="look-does" onClick={() => settlePrice(at, i, "accept_price", yes)}>Accept new price<span className="sr">: {i.name}</span></button>
            <button type="button" id={no} className="btn" disabled={busy} aria-describedby="look-does" onClick={() => settlePrice(at, i, "keep_price", no)}>Keep old price<span className="sr">: {i.name}</span></button>
            {later}
          </div>
          <p className="effect" id="look-does">This is the price the Recurring list goes by. No charge is changed.</p>
        </>
      ),
    };
  };

  // The same payers that "Needs you" counts (depositsToAnswer in src/home.ts).
  const asking = m.first_month ? [] : m.sources.filter((s) => s.is_new && s.basis === "inferred" && s.kind !== "not_income");
  // The list is as it is today, so what it asks is asked in the current month only.
  const prices = d.in_progress && list ? [...list.bill.items, ...list.subscription.items].filter((i) => i.status === "active" && i.price) : [];
  const all = [...unusual.map(charge), ...asking.map(deposit), ...prices.map(price)];
  const looks = [...all.filter((x) => !later.includes(x.key)), ...later.flatMap((key) => all.filter((x) => x.key === key))];
  const open = looks.find((x) => x.key === picked) ?? looks[0];

  const done = checked.length > 0 && (
    <details className="more">
      <summary>Already checked ({checked.length})</summary>
      <ul className="checked">
        {checked.map((c) => (
          <li key={c.transaction_id}>
            <span>{c.description} · <span className="num">{moneyExact(c.amount_cents)}</span><small className="num">{dayMonth(c.posted_on)} · usually about {money(c.usual_cents)} · Marked as fine</small></span>
            <button type="button" id={`charge-${c.transaction_id}-again`} className="btn small" disabled={busy} onClick={() => at.flagAgain(c, `charge-${c.transaction_id}-again`)}>Undo<span className="sr">: flag {c.description} again</span></button>
          </li>
        ))}
      </ul>
    </details>
  );

  if (!open) return (
    <section className="panel look clear" aria-labelledby="second-look">
      <SettledNote at={at} />
      <div className="look-clear">
        <span className="look-tick" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg></span>
        <div><h2 id="second-look">Nothing {checked.length > 0 ? "left " : ""}to check</h2><p className="muted">A charge well over a merchant's usual, or a deposit from someone new, waits here.</p></div>
      </div>
      {done}
    </section>
  );
  const others = looks.length - 1;
  const next = looks.filter((x) => x !== open);
  /** The keyboard goes into the line with whoever opened it, to the first of them: the one on show above is not in it here. */
  const showLine = () => { setListed(!listed); if (!listed) requestAnimationFrame(() => queue.current?.querySelector<HTMLElement>("li button:not([aria-current])")?.focus()); };
  return (
    <section className="panel look" aria-labelledby="second-look">
      <header><h2 id="second-look">Worth a second look</h2><b className="count num">{looks.length}<span className="sr"> {looks.length === 1 ? "thing" : "things"}</span></b></header>
      <article className="look-open" aria-labelledby="look-title">
        <SettledNote at={at} />
        <p className="look-crumb"><span className={open.ask ? "ask-mark" : undefined}>{open.ask ? <b aria-hidden="true">?</b> : <WarnIcon />}{open.why}</span><span className="num">{looks.indexOf(open) + 1} of {looks.length}</span></p>
        <h3 id="look-title" ref={title} tabIndex={-1}>{open.icon}<span>{open.name}</span><b className="num">{open.amount}</b></h3>
        {open.open(others > 0 && <button type="button" className="btn quiet" disabled={busy} onClick={() => { setLater((was) => [...was.filter((key) => key !== open.key), open.key]); turnTo(null); }}>Later<span className="sr">: {open.name} goes to the end of the line</span></button>)}
      </article>
      <div className="look-queue">
        {others > 0 && (
          <button type="button" className="look-then" aria-expanded={listed} aria-controls="look-line" onClick={showLine}>
            <b>Then <span className="num">{others} more</span></b>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            {!listed && <small>{next.slice(0, 3).map((x) => x.name).join(", ")}{others > 3 && `, and ${others - 3} more`}</small>}
          </button>
        )}
        {others > 0 && <div id="look-line" className={listed ? "look-line open" : "look-line"} ref={queue}><Folding items={looks} shown={5} id="look-queue" what="things to check">{(some) => (
          <ol>
            {some.map((x) => (
              <li key={x.key}>
                <button type="button" aria-current={x === open ? "true" : undefined} onClick={() => turnTo(x.key)}>{x.icon}<span><b>{x.name}</b><small>{x.why}</small></span><span className="num">{x.amount}</span></button>
              </li>
            ))}
          </ol>
        )}</Folding></div>}
        {done}
      </div>
    </section>
  );
}
