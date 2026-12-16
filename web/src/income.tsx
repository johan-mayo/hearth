import { useState } from "react";
import { Refused, send, type IncomeKind, type KindConflict, type Overview } from "./api.ts";
import { BarList } from "./charts.tsx";
import { dayMonth, label, money, monthName, percent, plural, syncSilent, whose } from "./format.ts";
import { PayStubs } from "./paystub.tsx";
import { KindConfirm, MerchantDialog, STREAM_KINDS, streamKind, type Target } from "./spending.tsx";
import { Empty, Nudge, Panel, Row, Rows, WarnIcon } from "./views.tsx";

/** The columns of the table by source, and one row's worth of them. Nothing is known of what was withheld from a deposit. */
const SUMS = ["Income", "Federal", "State", "Soc. Sec. + Medicare"];
const sums = (cents: (number | null)[]) => cents.map((n, i) => (n === null
  ? <td role="cell" key={i} className="muted none" data-label={SUMS[i]}><span aria-hidden="true">—</span><span className="sr">not known</span></td>
  : <td role="cell" key={i} data-label={SUMS[i]}>{money(n)}</td>));

const KIND_LABEL: Record<IncomeKind, string> = { recurring: "recurring", one_off: "one-off", not_income: "not income" };

type Payer = Overview["income"]["from_bank"]["payers"][number];

/** Bank payers that belong to no income stream yet: one question each, with the guess from the description marked. */
function TypeQuestions({ payers, onAnswered }: { payers: Payer[]; onAnswered: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ payer: Payer; kinds: KindConflict; from: HTMLElement } | null>(null);
  const asking = payers.filter((p) => !p.source);
  if (asking.length === 0) return null;
  const answer = (p: Payer, kind: string, from: HTMLElement, changeKind = false) => {
    setBusy(p.payer);
    setError(null);
    send("POST", "api/merchant", { key: p.payer, flow: "in", new_source: { name: p.name, kind, owner: p.owner, ...(changeKind && { change_kind: true }) } }).then(onAnswered, (err: Error) => {
      if (err instanceof Refused && err.kindConflict) setConflict({ payer: p, kinds: err.kindConflict, from }); else setError(err.message);
    }).finally(() => setBusy(null));
  };
  return (
    <section className="ask" aria-label="Income to put a type to">
      {asking.slice(0, 4).map((p) => (
        <div key={p.payer}>
          <div>
            <b>What kind of income is {p.name}?</b>
            <p>{p.income_kind ? `Hearth's guess: ${streamKind(p.income_kind)}, because ${p.income_kind_why}.` : "Nothing in the bank's description says."} The type decides whether tax is expected to have been withheld.</p>
          </div>
          <div className="ask-actions">
            {STREAM_KINDS.map(([kind, name]) => <button key={kind} type="button" className={kind === p.income_kind ? "btn primary" : "btn"} disabled={busy === p.payer} onClick={(e) => answer(p, kind, e.currentTarget)}>{name}</button>)}
          </div>
        </div>
      ))}
      {asking.length > 4 && <p className="muted">And {asking.length - 4} more, marked "type not set" in the table below.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {conflict && <KindConfirm name={conflict.payer.name} conflict={conflict.kinds} from={conflict.from} onClose={() => setConflict(null)} onConfirm={() => { setConflict(null); answer(conflict.payer, conflict.kinds.requested, conflict.from, true); }} />}
    </section>
  );
}

/**
 * Income from two places, kept apart: what was entered by hand (gross pay and what was withheld)
 * and what the bank shows arriving (take-home, picked up from each transaction upload).
 * `stubFor` is a deposit to open the pay stub form for straight away; `onStubOpened` says that it has been.
 */
export function IncomeView({ d, onChanged, onError, stubFor, onStubOpened }: { d: Overview; onChanged: () => void; onError: (message: string) => void; stubFor: number | null; onStubOpened: () => void }) {
  const inc = d.income;
  const bank = inc.from_bank;
  const [target, setTarget] = useState<Target | null>(null);
  type Sums = (typeof inc.by_kind)[number];
  const total = (pick: (r: Sums) => number) => inc.by_kind.reduce((n, k) => n + pick(k), 0);
  const estimates = inc.estimated_tax_payments.reduce((n, p) => n + p.amount_cents, 0);
  const fica = (r: Sums) => r.social_security_cents + r.medicare_cents;
  const split = (entered: number, fromBank: number) => (fromBank === 0 ? "entered" : entered === 0 ? "from bank deposits" : `${money(entered)} entered · ${money(fromBank)} from bank`);

  // Entered pay belongs to whoever earned it; a deposit to its source's owner, or failing that the account's.
  const people = new Map<string, number>();
  for (const o of inc.by_owner) people.set(o.owner ?? "", (people.get(o.owner ?? "") ?? 0) + o.gross_cents);
  for (const o of bank.by_owner) people.set(o.owner, (people.get(o.owner) ?? 0) + o.amount_cents);
  const byPerson = [...people].sort((a, b) => b[1] - a[1]);
  const shared = d.people.length > 1 || byPerson.length > 1;
  const hasEntered = new Set(inc.by_source.map((r) => r.source));
  const seenInBank = new Map(bank.deposited_by_source.map((x) => [x.source, x.deposited_cents]));
  const withheld = [...inc.by_owner].sort((a, b) => b.gross_cents - a.gross_cents);

  return (
    <>
      <header className="head"><h1>Income &amp; tax</h1><span className="muted">{inc.tax_year} so far</span></header>
      {inc.total_cents === 0 ? (
        <>
          <Nudge title={`No income for ${inc.tax_year} yet`} action={d.in_progress ? "Upload transactions" : undefined}>
            {syncSilent(d.sync)
              ? "Bank sync is linked but hasn't sent any transactions yet. Deposits count as income as soon as it does, or once a transaction export from the account your pay lands in is uploaded."
              : "Deposits count as income once transactions are in for the account your pay lands in, from bank sync or an uploaded export."}
            {" "}A pay stub doesn't have to wait for that: add it below, and it is tied to its deposit when the deposit arrives.
          </Nudge>
          <PayStubs d={d} onChanged={onChanged} onError={onError} stubFor={stubFor} onStubOpened={onStubOpened} />
        </>
      ) : (
        <>
          <div className="stats">
            <div><span>Income, {inc.tax_year}</span><b className="num">{money(inc.total_cents)}</b><small>{split(inc.gross_cents, bank.year_cents)}</small></div>
            <div><span>{monthName(d.month)}{d.in_progress ? " so far" : ""}</span><b className="num">{money(inc.month.total_cents)}</b><small>{inc.month.total_cents ? split(inc.month.entered_cents, inc.month.bank_cents) : "nothing yet"}</small></div>
            <div><span>Federal withheld</span><b className="num">{money(total((k) => k.federal_withheld_cents))}</b><small>entered pay only</small></div>
            <div><span>State withheld</span><b className="num">{money(total((k) => k.state_withheld_cents))}</b><small>entered pay only</small></div>
            <div><span>Estimates paid</span><b className="num">{money(estimates)}</b></div>
          </div>
          {inc.next_estimate && (
            <div className="callout"><WarnIcon />
              <div><b>{inc.next_estimate.quarter} federal estimate is due {dayMonth(inc.next_estimate.due)}</b>
                <p>{money(inc.untaxed_income_cents)} of this year's income is 1099 or business income, which arrives with nothing withheld. {money(estimates)} paid in estimates so far.</p></div>
            </div>
          )}
          <TypeQuestions payers={bank.payers} onAnswered={onChanged} />
          <PayStubs d={d} onChanged={onChanged} onError={onError} stubFor={stubFor} onStubOpened={onStubOpened} />
          <div className="split">
            <Panel title="By source" aside="entered by hand, or picked up from the bank">
              <div className="fit">
                {/* The roles are spelled out because a narrow tile lays each row out on several lines, as Transactions does. */}
                <table className="table num stacks" role="table">
                <thead role="rowgroup"><tr role="row">{["Source", ...SUMS].map((name) => <th key={name} role="columnheader" scope="col">{name}</th>)}</tr></thead>
                <tbody role="rowgroup">
                  {inc.by_source.map((r) => (
                    <tr role="row" key={`${r.source}-${r.type}`}>
                      <td role="cell">{r.source}<i className="tag">entered</i>
                        <small>{[label(r.kind), label(r.type).toLowerCase(), whose(d.people, r.owner), "gross"].filter(Boolean).join(" · ")}{r.type !== "rsu_vest" && seenInBank.has(r.source ?? "") && ` · bank shows ${money(seenInBank.get(r.source ?? "")!)} take-home`}</small></td>
                      {sums([r.gross_cents, r.federal_withheld_cents, r.state_withheld_cents, fica(r)])}
                    </tr>
                  ))}
                  {bank.payers.map((p) => (
                    <tr role="row" key={p.payer}>
                      <td role="cell">
                        <button type="button" className="rowlink" onClick={() => setTarget({ key: p.payer, flow: "in", name: p.name, kind: p.kind ?? "", basis: p.basis })}>{p.name}</button>
                        <i className="tag">from bank</i>
                        <small>
                          {[
                            p.income_kind ? streamKind(p.income_kind) + (p.income_kind_basis === "guessed" ? " (guessed)" : "") : "type not set",
                            p.kind && KIND_LABEL[p.kind] + (p.basis === "inferred" ? " (guessed)" : ""),
                            p.months.length === 1 ? monthName(p.months[0]!) : plural(p.months.length, "month"),
                            !p.source ? null : hasEntered.has(p.source.name) ? `no pay entered for ${p.source.name} then` : p.source.name !== p.name ? `stream: ${p.source.name}` : null,
                          ].filter(Boolean).join(" · ")}
                        </small>
                      </td>
                      {sums([p.amount_cents, null, null, null])}
                    </tr>
                  ))}
                </tbody>
                <tfoot role="rowgroup"><tr role="row"><td role="cell">Total</td>{sums([inc.total_cents, total((k) => k.federal_withheld_cents), total((k) => k.state_withheld_cents), total(fica)])}</tr></tfoot>
              </table></div>
            </Panel>
            {/* One person: there is no split between people to show, so the panel opens with the types. */}
            <Panel title={shared ? "By person" : "By type"} aside={shared ? "income · share" : "income"}>
              {shared && <BarList bars={byPerson.map(([owner, cents]) => ({ label: owner === "joint" ? "Joint accounts" : owner, value: cents, display: inc.total_cents ? `${money(cents)} · ${percent((cents / inc.total_cents) * 100)}` : money(cents) }))} />}
              {shared && <h3>By type</h3>}
              <BarList color="var(--bar-neutral)" bars={inc.by_type.map((t) => ({ label: t.kind === "unknown" ? "Type not set" : label(t.kind), value: t.entered_cents + t.bank_cents, display: money(t.entered_cents + t.bank_cents), title: `${money(t.entered_cents)} entered, ${money(t.bank_cents)} from bank` }))} />
              <h3>Withheld</h3>
              {withheld.length
                ? <Rows>{withheld.map((o) => <Row key={o.owner} name={o.owner} sub="federal + state" value={money(o.federal_withheld_cents + o.state_withheld_cents)} />)}</Rows>
                : <Empty>Not known. Deposits arrive after tax, and no pay stubs are entered.</Empty>}
              <h3>Estimates paid</h3>
              {inc.estimated_tax_payments.length
                ? <Rows>{inc.estimated_tax_payments.map((p) => <Row key={p.jurisdiction} name={p.jurisdiction[0]!.toUpperCase() + p.jurisdiction.slice(1)} sub={plural(p.payments, "payment")} value={money(p.amount_cents)} />)}</Rows>
                : <Empty>None recorded for {inc.tax_year}.</Empty>}
            </Panel>
          </div>
          <p className="foot">
            Entered income is gross pay as you recorded it. Income from the bank is every deposit not marked as a transfer or as not income, picked up
            each time transactions are uploaded: take-home amounts, so any tax taken out before they arrived isn't known. Select one to say it isn't income
            or to tie it to pay you enter by hand. In a month where pay has been entered for a source, that source's deposits aren't added on top.
            {bank.covered.length > 0 && ` Already covered that way: ${bank.covered.map((c) => `${c.name} (${c.source})`).join(", ")}.`}
            {" "}These are the amounts recorded, not a tax calculation. Due dates ignore weekend and holiday shifts.
          </p>
        </>
      )}
      {target && <MerchantDialog target={target} people={d.people} viewing={{ month: d.month, who: d.viewing }} onClose={() => setTarget(null)} onSaved={() => { setTarget(null); onChanged(); }} />}
    </>
  );
}
