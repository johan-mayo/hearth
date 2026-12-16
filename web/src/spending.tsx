import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Refused, send, type KindConflict, type MerchantDetail, type Overview, type Person } from "./api.ts";
import { BarList } from "./charts.tsx";
import { dayMonth, money, moneyAuto, monthName, monthShort, monthYear, plural, syncSilent } from "./format.ts";
import { Categories, Ledger, MonthStrip, RecurringCard } from "./ledger.tsx";
import { useSettling } from "./needs.tsx";
import { RecurringTile, RenewalSheet, useRenewals, type RenewalTarget } from "./recurring.tsx";
import { startsRecurring, transactionsHref } from "./route.ts";
import { SecondLook } from "./second-look.tsx";
import { ConfirmSheet, Field, Sheet } from "./setup.tsx";
import { WIDE, opening, type Narrowing } from "./spending-figures.ts";
import { Nudge } from "./views.tsx";

/** What the correction form opens on: a merchant money went to, or a payer it came from, and how it is treated now. */
export interface Target { key: string; flow: "in" | "out"; name: string; kind: string; basis: "inferred" | "set" }

const OUT_KINDS: [string, string, string][] = [
  ["bill", "Bill", "Has to be paid: rent, utilities, insurance, a loan."],
  ["subscription", "Subscription", "Renews by itself until you cancel it."],
  ["adhoc", "One-off", "Bought when you chose to. Not expected again."],
];
const IN_KINDS: [string, string, string][] = [
  ["recurring", "Recurring", "Pay you can count on, month after month."],
  ["one_off", "One-off", "Income, but not something to plan around."],
  ["not_income", "Not income", "A refund, or your own money moving between accounts."],
];
const KIND_WORDS: Record<string, string> = {
  bill: "a bill", subscription: "a subscription", adhoc: "a one-off purchase",
  recurring: "recurring income", one_off: "a one-off", not_income: "not income",
};
/** How a stream of income is taxed. */
export const STREAM_KINDS: [string, string][] = [["w2", "W-2 job"], ["1099", "1099 work"], ["business", "Business"], ["other", "Other"]];
export const streamKind = (kind: string | null | undefined) => STREAM_KINDS.find(([k]) => k === kind)?.[1] ?? "";

/**
 * Asks before a stream already on record becomes another kind of income. Cancelling leaves it as it is, and gives the
 * keyboard back to `from`, the button that was pressed: it was disabled while the server was asked, and lost it then.
 */
export function KindConfirm({ name, conflict, from, onConfirm, onClose }: { name: string; conflict: KindConflict; from: HTMLElement | null; onConfirm: () => void; onClose: () => void }) {
  useEffect(() => () => from?.focus(), []);
  return (
    <ConfirmSheet title="Change the type of income?" keep="Cancel" remove="Change it" changes onClose={onClose} onRemove={onConfirm}>
      {name} is recorded as {streamKind(conflict.current)}. Change it to {streamKind(conflict.requested)}? This changes your tax figures.
    </ConfirmSheet>
  );
}

/** Corrects how one merchant or payer is treated from now on: its kind, and for a merchant its category. */
export function MerchantDialog({ target, people, viewing, onClose, onSaved }: { target: Target; people: Person[]; viewing: { month: string; who: string | null }; onClose: () => void; onSaved: () => void }) {
  const [streamName, setStreamName] = useState(target.name);
  const [streamKindPicked, setStreamKind] = useState<string | null>(null);
  const [streamOwner, setStreamOwner] = useState(people[0]?.name ?? "");
  const [detail, setDetail] = useState<MerchantDetail | null>(null);
  const [kind, setKind] = useState(target.basis === "set" ? target.kind : "auto");
  const [category, setCategory] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<KindConflict | null>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const listId = useId();
  useEffect(() => {
    fetch(`api/merchant?key=${encodeURIComponent(target.key)}&flow=${target.flow}`)
      .then(async (res) => {
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `The server answered ${res.status}`);
        return res.json() as Promise<MerchantDetail>;
      })
      .then(setDetail, (err: Error) => setError(err.message));
  }, [target.key, target.flow]);

  const out = target.flow === "out";
  const kinds = out ? OUT_KINDS : IN_KINDS;
  const filed = category ?? detail?.category ?? "";
  // Which entered income source this payer is the take-home side of: said outright, or matched by name.
  const linked = detail?.source_basis === "set" ? String(detail.source_id ?? "none") : "auto";
  const matched = detail?.sources?.find((x) => x.id === detail.source_id)?.name;
  const picked = source ?? linked;
  // The stream whose type is on show: the one picked, or the one the name matched.
  const stream = detail?.sources?.find((x) => String(x.id) === (picked === "auto" ? String(detail.source_id) : picked));
  const typeShown = streamKindPicked ?? stream?.kind ?? detail?.kind_guess?.kind ?? "w2";
  const save = (changeKind: boolean) => {
    const body: Record<string, unknown> = { key: target.key, flow: target.flow };
    if (kind !== (target.basis === "set" ? target.kind : "auto")) body.kind = kind;
    if (out && category !== null && category.trim() !== (detail?.category ?? "")) body.category = category.trim();
    if (picked === "new") body.new_source = { name: streamName, kind: typeShown, owner: streamOwner, ...(changeKind && { change_kind: true }) };
    else if (source !== null && source !== linked) body.source = picked === "auto" ? "auto" : picked === "none" ? null : Number(picked);
    if (stream && streamKindPicked !== null && streamKindPicked !== stream.kind) Object.assign(body, { source: stream.id, source_kind: streamKindPicked, ...(changeKind && { change_kind: true }) });
    if (Object.keys(body).length === 2) return onClose();
    setBusy(true);
    setError(null);
    send("POST", "api/merchant", body).then(onSaved, (err: Error) => {
      if (err instanceof Refused && err.kindConflict) setConflict(err.kindConflict); else setError(err.message);
      setBusy(false);
    });
  };
  const submit = (e: FormEvent) => { e.preventDefault(); save(false); };
  const paid = detail?.months.filter((m) => m.count > 0).length ?? 0;

  return (
    <Sheet title={detail?.name ?? target.name} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        {detail && (
          <div>
            <p className="muted sheet-note">{out ? "Charged" : "Paid you"} in {paid} of the last 6 months.</p>
            <BarList color={out ? "var(--bar-neutral)" : "var(--ink-2)"} bars={detail.months.map((m) => ({ label: monthShort(m.month), value: m.amount_cents, display: m.count ? moneyAuto(m.amount_cents) : "—", title: `${monthYear(m.month)}: ${plural(m.count, out ? "charge" : "deposit")}` }))} />
            {/* The totals above are sums; the lines they are made of are in the month's list, searched for this name. */}
            <p className="more"><a className="link" href={transactionsHref(viewing.month, viewing.who, { q: target.key })}>See these {out ? "charges" : "deposits"}</a> one by one, for {monthName(viewing.month)}.</p>
          </div>
        )}
        <fieldset className="choices">
          <legend>{out ? "What kind of charge is it?" : "What kind of deposit is it?"}</legend>
          {kinds.map(([value, name, hint]) => (
            <label key={value} className="check">
              <input type="radio" name="kind" checked={kind === value} onChange={() => setKind(value)} />
              <span>{name} <small>{hint}</small></span>
            </label>
          ))}
          <label className="check">
            <input type="radio" name="kind" checked={kind === "auto"} onChange={() => setKind("auto")} />
            <span>Let Hearth decide <small>{target.basis === "inferred" && KIND_WORDS[target.kind] ? `Right now it reads as ${KIND_WORDS[target.kind]}.` : "Work it out from the pattern."}</small></span>
          </label>
        </fieldset>
        {out && (
          <Field label="Category" hint="Applies to every charge from this merchant, past and future, whatever the bank calls it.">
            <input value={filed} onChange={(e) => setCategory(e.target.value)} list={listId} maxLength={40} placeholder="Uncategorised" />
            <datalist id={listId}>{detail?.categories.map((c) => <option key={c} value={c} />)}</datalist>
          </Field>
        )}
        {!out && detail?.sources && (
          <>
            <Field label="Income stream" hint="One employer, client or business. Its type says how the income is taxed, and pay you enter by hand for the same stream is never counted twice.">
              <select value={picked} onChange={(e) => { setSource(e.target.value); setStreamKind(null); }}>
                <option value="auto">{detail.source_basis === "auto" && matched ? `Matched by name: ${matched}` : `Not set${detail.kind_guess ? ` (guess: ${streamKind(detail.kind_guess.kind)})` : ""}`}</option>
                {detail.sources.map((x) => <option key={x.id} value={x.id}>{x.name} · {streamKind(x.kind)}</option>)}
                <option value="new">New stream…</option>
                {detail.sources.length > 0 && <option value="none">None of these</option>}
              </select>
            </Field>
            {picked === "new" && (
              <Field label="Name"><input value={streamName} onChange={(e) => setStreamName(e.target.value)} maxLength={80} required /></Field>
            )}
            {(picked === "new" || stream) && (
              <div className="field-row">
                <Field label="Type">
                  <select value={typeShown} onChange={(e) => setStreamKind(e.target.value)}>{STREAM_KINDS.map(([k, name]) => <option key={k} value={k}>{name}</option>)}</select>
                </Field>
                {picked === "new" && people.length > 1 && (
                  <Field label="Whose">
                    <select value={streamOwner} onChange={(e) => setStreamOwner(e.target.value)}>
                      {people.map((p) => <option key={p.id} value={p.name}>{p.name}</option>)}
                      <option value="joint">Joint</option>
                    </select>
                  </Field>
                )}
              </div>
            )}
          </>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
          <button ref={saveButton} type="submit" className="btn primary" disabled={busy}>Save</button>
        </div>
      </form>
      {conflict && <KindConfirm name={picked === "new" || !stream ? streamName.trim() : stream.name} conflict={conflict} from={saveButton.current} onClose={() => setConflict(null)} onConfirm={() => { setConflict(null); save(true); }} />}
    </Sheet>
  );
}

/** The title, and the month in a line: what was spent, and how that compares. */
function Opening({ d }: { d: Overview }) {
  const { spent_cents, days, off } = opening(d);
  const through = d.spending.transactions_through;
  return (
    <header className="head spending-head">
      <div>
        <h1>Spending</h1>
        <p><b className="num">{money(spent_cents)}</b> in {days}{off && (Math.abs(off.cents) < 100 ? <>, the same as {off.against}</> : <>, <b className="num">{money(Math.abs(off.cents))} {off.cents > 0 ? "over" : "under"}</b> {off.against}</>)}</p>
        {d.in_progress && through && <p className="foot">Transactions are in through {dayMonth(through)}.</p>}
      </div>
      <p className="head-side">
        <a className="btn" href={transactionsHref(d.month, d.viewing)}>All transactions</a>
        {d.in_progress && through && <a className="btn" href="#setup">Upload more</a>}
      </p>
    </header>
  );
}

/**
 * The month's spending as one list, with what stands out in it first: what is worth a second look, one at a time, then the
 * months, and the list with the ways to narrow it beside it. Narrowed to what recurs, it has the Recurring list over it.
 */
export function SpendingView({ d, onChanged }: { d: Overview; onChanged: () => void }) {
  const s = d.spending;
  const [target, setTarget] = useState<Target | null>(null);
  const [by, setBy] = useState<Narrowing>(() => ({ ...WIDE, show: startsRecurring(location.hash) ? "recurring" : "all" }));
  const narrow = (change: Partial<Narrowing>) => setBy((was) => ({ ...was, ...change }));
  const ledger = useRef<HTMLHeadingElement>(null);
  const renewals = useRenewals(d);
  const listAt = useSettling(d, () => { renewals.again(); onChanged(); }, "undo-recurring");
  const [renewal, setRenewal] = useState<RenewalTarget | null>(null);
  const list = renewals.list;
  const recurring = <RecurringTile d={d} renewals={renewals} at={listAt} onOpen={setRenewal} />;
  const sheet = renewal && list && (
    <RenewalSheet target={renewal} list={list} d={d} onClose={() => setRenewal(null)} onDone={({ back, ...said }) => {
      setRenewal(null);
      listAt.tell({ ...said, undo: back && (() => void listAt.run(listAt.undoId, back, () => ({ text: "Undone." }))) });
    }} />
  );
  const scheduled = [...s.bills, ...s.subscriptions].some((i) => i.status === "scheduled");
  const nothing = s.spent_cents === 0 && !scheduled && d.money_in.sources.length === 0 && s.trend.length === 0;
  // One person's view: joint accounts are left out of everything here.
  const ownOnly = d.viewing !== null && (d.joint_left_out?.accounts ?? 0) > 0;

  if (nothing) return (
    <>
      <header className="head"><h1>Spending</h1></header>
      <Nudge title={`No transactions for ${monthName(d.month)}`} action={d.in_progress && !ownOnly ? "Upload transactions" : undefined}>
        {ownOnly ? `Nothing in ${d.viewing}'s own accounts. Spending on joint accounts is under Together.`
          : syncSilent(d.sync)
          ? "Bank sync is linked to your accounts but hasn't sent any transactions for them yet; they appear here when it does. To fill in now, upload a transaction export from your bank or card. You'll be asked where files stop and bank sync takes over, so nothing is counted twice."
          : "Upload a transaction export from your bank or card to see what went to bills, subscriptions, and everything else."}
      </Nudge>
      {recurring}
      {sheet}
    </>
  );

  return (
    <>
      <Opening d={d} />
      <SecondLook key={`${d.month} ${d.viewing ?? ""}`} d={d} list={list} onPick={setTarget} onChanged={onChanged} />
      <MonthStrip d={d} show={by.show} />
      <div className="work">
        <Categories d={d} by={by} onNarrow={narrow} />
        <Ledger d={d} by={by} onNarrow={narrow} titleRef={ledger} onPick={(c) => setTarget({ key: c.merchant, flow: "out", name: c.name, kind: c.kind, basis: c.basis })}>
          {by.show === "recurring" && recurring}
        </Ledger>
        {/* The category that was picked may have no bills in it, so this takes the list back to all of them. */}
        {by.show !== "recurring" && <RecurringCard d={d} list={list} onOpen={() => { setBy({ ...WIDE, show: "recurring" }); ledger.current?.focus(); }} />}
      </div>
      <p className="foot">All of this is worked out from the months on record. Select a line to correct its merchant: that applies to every month and to later uploads.</p>
      {sheet}
      {target && <MerchantDialog target={target} people={d.people} viewing={{ month: d.month, who: d.viewing }} onClose={() => setTarget(null)} onSaved={() => { setTarget(null); onChanged(); }} />}
    </>
  );
}
