import { useEffect, useRef, useState, type FormEvent } from "react";
import { send, type Account, type ContributionKind, type Overview, type StubContribution, type StubDeposit, type StubExtra, type StubField, type StubRead, type UntiedStub } from "./api.ts";
import { dayMonth, dayMonthYear, money, moneyExact, monthName, monthShort, plural, whose } from "./format.ts";
import { ConfirmSheet, Field, FilePicker, Sheet, base64 } from "./setup.tsx";
import { Empty, Panel, Row, Rows } from "./views.tsx";

const MAX_PDF_BYTES = 5 * 1024 * 1024;

type Stream = Overview["income"]["stubs"]["streams"][number];
/** A stub for one deposit; or, with no deposit, for a paycheck the bank records don't show yet. */
interface Target { stream: Stream | null; deposit: StubDeposit | null }
const NEW = "new";

const FIELDS: [StubField, string][] = [
  ["gross", "Gross pay"], ["net", "Take-home pay"], ["federal", "Federal income tax"], ["state", "State income tax"],
  ["social_security", "Social Security"], ["medicare", "Medicare"], ["sdi", "State disability (SDI)"], ["pretax_401k", "401(k), pre-tax"], ["hsa", "HSA"],
];
const EXTRAS: [StubExtra, string][] = [["match_401k", "Employer 401(k) match"], ["roth_401k", "Roth 401(k)"], ["hsa_employer", "Employer HSA contribution"], ["rsu", "RSU income this period"]];
const GOES_TO: Record<ContributionKind, { name: string; types: string[]; missing: string }> = {
  "401k": { name: "401(k)", types: ["401k", "roth_401k"], missing: "a 401(k) account" },
  hsa: { name: "HSA", types: ["hsa"], missing: "an HSA account" },
  rsu: { name: "Vested shares", types: ["brokerage"], missing: "a brokerage account" },
};
const dollars = (cents: number) => (cents / 100).toFixed(2);
/** What was typed, in cents; nothing typed is zero, and something that isn't an amount is null. */
const typed = (value: string) => {
  const clean = value.replace(/[$,\s]/g, "");
  return clean === "" ? 0 : /^\d*\.?\d{0,2}$/.test(clean) ? Math.round(Number(clean) * 100) : null;
};

/**
 * The stub for one paycheck. Choosing the PDF fills in what could be read from it; every figure
 * can be corrected or typed from scratch, and the sums are checked against the deposit before saving.
 *
 * Without a deposit the stub names its employer instead, one already here or a new one, and is
 * kept until the paycheck shows up in the bank records.
 */
function PayStubDialog({ target, d, onClose, onSaved }: { target: Target; d: Overview; onClose: () => void; onSaved: () => void }) {
  const { deposit } = target;
  const streams = d.income.stubs.streams;
  const [employer, setEmployer] = useState(String(target.stream?.source.id ?? NEW));
  const [employerName, setEmployerName] = useState("");
  const [owner, setOwner] = useState(d.viewing ?? d.people[0]?.name ?? "");
  const stream = deposit ? target.stream : streams.find((s) => String(s.source.id) === employer) ?? null;
  const [fileName, setFileName] = useState<string>();
  const [read, setRead] = useState<StubRead | null>(null);
  const [values, setValues] = useState<Record<string, string>>(deposit ? { net: dollars(deposit.amount_cents) } : {});
  const [paidOn, setPaidOn] = useState(deposit?.posted_on ?? "");
  const [type, setType] = useState("paycheck");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name);
    // Sent as text, a file grows by a third, and the server takes 8 MB in all. Better said here than by a connection cut short.
    if (file.size > MAX_PDF_BYTES) return setError("That file is over 5 MB, which is larger than a pay stub. Type the figures in instead.");
    setBusy(true);
    setError(null);
    try {
      const answer = await send<StubRead>("POST", "api/paystub", { ...(deposit && { transaction_id: deposit.transaction_id }), file: await base64(file) });
      setRead(answer);
      setValues((was) => ({ ...was, ...Object.fromEntries(Object.entries({ ...answer.cents, ...answer.extra }).map(([k, v]) => [k, dollars(v)])) }));
      if (answer.paid_on) setPaidOn(answer.paid_on);
    } catch (err) {
      setRead(null);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const from = deposit ? { transaction_id: deposit.transaction_id } : employer === NEW ? { new_source: { name: employerName, owner } } : { source_id: Number(employer) };
    send("POST", "api/paystub", { ...from, commit: true, values: { ...values, paid_on: paidOn, type } })
      .then(onSaved, (err: Error) => { setError(err.message); setBusy(false); });
  };

  const cents = Object.fromEntries([...FIELDS, ...EXTRAS].map(([f]) => [f, typed(values[f] ?? "")])) as Record<StubField | StubExtra, number | null>;
  const valid = [...FIELDS, ...EXTRAS].every(([f]) => cents[f] !== null);
  const into401k = (cents.pretax_401k ?? 0) + (cents.roth_401k ?? 0) + (cents.match_401k ?? 0);
  const intoHsa = (cents.hsa ?? 0) + (cents.hsa_employer ?? 0);
  const gross = cents.gross ?? 0;
  const net = cents.net || deposit?.amount_cents || 0;
  const taken = (["federal", "state", "social_security", "medicare", "sdi", "pretax_401k", "hsa"] as StubField[]).reduce((n, f) => n + (cents[f] ?? 0), 0);
  const other = gross - taken - net;
  const found = read ? FIELDS.length - read.missing.length : 0;

  return (
    <Sheet wide title={deposit ? `Pay stub: ${stream!.source.name}, ${dayMonthYear(deposit.posted_on)}` : "Pay stub"} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        {deposit
          ? <p className="muted sheet-note">{moneyExact(deposit.amount_cents)} arrived on {dayMonthYear(deposit.posted_on)} as "{deposit.description}". This stub is for that paycheck only; other paychecks from {stream!.source.name} each have their own.</p>
          : (
            <>
              <p className="muted sheet-note">
                For a paycheck that isn't in the bank records yet. The stub is kept as it is, and when the deposit shows up, from bank sync or an uploaded file,
                you are asked whether to tie the two together. Nothing is matched without your say.
              </p>
              <div className="field-row">
                <Field label="Employer">
                  <select value={employer} onChange={(e) => setEmployer(e.target.value)}>
                    {streams.map((s) => <option key={s.source.id} value={s.source.id}>{s.source.name}</option>)}
                    <option value={NEW}>A new employer…</option>
                  </select>
                </Field>
                {employer === NEW && (
                  <Field label="Employer's name" hint="As it reads on the bank statement, so its deposits are recognised.">
                    <input value={employerName} onChange={(e) => setEmployerName(e.target.value)} maxLength={80} required />
                  </Field>
                )}
                {employer === NEW && d.people.length > 1 && (
                  <Field label="Whose pay"><select value={owner} onChange={(e) => setOwner(e.target.value)}>{d.people.map((p) => <option key={p.id} value={p.name}>{p.name}</option>)}</select></Field>
                )}
              </div>
            </>
          )}
        <FilePicker name={fileName} accept=".pdf,application/pdf" label="Choose the stub's PDF" onChoose={choose}
          hint="Read on this computer and not kept. Social Security and account numbers are stripped out before anything else sees the text." />
        {read && (
          <p className="stub-read">
            {read.unreadable ? "This PDF has no text to read; it may be a scan or a photo. Type the figures in from the stub."
              : <>Found {found} of {FIELDS.length} figures{read.removed > 0 && <>, and took out {plural(read.removed, "ID or account number")}</>}. Check each against the stub.
                {read.missing.length > 0 && <> Not found: {read.missing.join(", ")}. Leave one blank if the stub doesn't have it.</>}</>}
          </p>
        )}
        <div className="field-row">
          <Field label="Pay date"><input type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} required /></Field>
          <Field label="Kind of pay"><select value={type} onChange={(e) => setType(e.target.value)}><option value="paycheck">Regular paycheck</option><option value="bonus">Bonus</option></select></Field>
        </div>
        <div className="field-row stub-fields">
          {FIELDS.map(([f, name]) => (
            <Field key={f} label={name}>
              <input inputMode="decimal" value={values[f] ?? ""} placeholder="0.00" aria-invalid={cents[f] === null} required={f === "gross" || (f === "net" && !deposit)}
                onChange={(e) => setValues({ ...values, [f]: e.target.value })} />
            </Field>
          ))}
        </div>
        {gross > 0 && valid && (
          <ul className="stub-checks">
            {deposit ? (
              <li data-ok={net === deposit.amount_cents}>
                {net === deposit.amount_cents ? `Take-home pay matches the ${moneyExact(deposit.amount_cents)} deposit.`
                  : `Take-home pay is ${moneyExact(net)} but ${moneyExact(deposit.amount_cents)} was deposited. That is fine if part of this paycheck goes to another account; otherwise this may be a different paycheck's stub.`}
              </li>
            ) : (
              <li data-ok={net > 0}>
                {net > 0 ? `A ${moneyExact(net)} deposit from ${stream?.source.name ?? (employerName || "this employer")} near the pay date will be offered as this stub's paycheck.`
                  : "Enter the take-home pay: it is how the deposit is recognised when it arrives."}
              </li>
            )}
            <li data-ok={other >= 0}>
              {other >= 0 ? `${moneyExact(gross)} gross, less ${moneyExact(taken)} listed here and ${moneyExact(other)} in other deductions (benefits and the like), leaves ${moneyExact(net)}.`
                : `The amounts taken out and the take-home pay come to ${moneyExact(-other)} more than the gross pay. One of the figures is wrong.`}
            </li>
          </ul>
        )}
        <fieldset className="choices">
          <legend>Also on the stub, and bound for an account rather than taken as tax. Leave blank what it doesn't show.</legend>
          <div className="field-row stub-extras">
            {EXTRAS.map(([f, name]) => (
              <Field key={f} label={name}>
                <input inputMode="decimal" value={values[f] ?? ""} placeholder="0.00" aria-invalid={cents[f] === null} onChange={(e) => setValues({ ...values, [f]: e.target.value })} />
              </Field>
            ))}
          </div>
          {valid && (into401k > 0 || intoHsa > 0 || (cents.rsu ?? 0) > 0) && (
            <p className="muted sheet-note">
              After saving, this is suggested for your accounts and nothing is changed until you accept it:
              {into401k > 0 && ` ${moneyExact(into401k)} into the 401(k)`}{into401k > 0 && intoHsa > 0 && ","}{intoHsa > 0 && ` ${moneyExact(intoHsa)} into the HSA`}
              {(cents.rsu ?? 0) > 0 && `${into401k + intoHsa > 0 ? ", and" : ""} a reminder to bring in the vested shares`}.
            </p>
          )}
        </fieldset>
        {read && !read.unreadable && (
          <details className="columns">
            <summary>What was read from the PDF</summary>
            <pre className="stub-text">{read.text}</pre>
          </details>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy || !valid || gross <= 0 || other < 0 || (!deposit && net <= 0)}>Save pay stub</button>
        </div>
      </form>
    </Sheet>
  );
}

/**
 * One thing a stub says went into an account. The account offered is the one this income stream
 * used last time; choosing another is remembered instead. The balance only moves on "Add to balance".
 */
function Suggestion({ c, accounts, change }: { c: StubContribution; accounts: Account[]; change: (body: Record<string, unknown>) => void }) {
  const to = GOES_TO[c.kind];
  const choices = accounts.filter((a) => to.types.includes(a.type));
  const what = <><b>{to.name}</b> {moneyExact(c.amount_cents)}{c.employer_cents > 0 && <small>{moneyExact(c.employer_cents)} of it from your employer</small>}</>;
  if (c.state !== "suggested") {
    return (
      <div className="suggestion dim">
        <span>{what} <small>{c.state === "applied" ? `added to ${c.account ?? "the account"}` : "set aside"}</small></span>
        {c.state === "dismissed" && <button type="button" className="btn small quiet" onClick={() => change({ contribution: c.id, dismiss: false })}>Undo</button>}
      </div>
    );
  }
  return (
    <div className="suggestion">
      <span>
        {what}
        <small>
          {choices.length === 0 ? `Add ${to.missing} under Accounts to send this somewhere.`
            : c.account_id === null ? "Choose the account it goes into. The choice is remembered for the next stub."
            : c.kind === "rsu" ? `Upload fresh positions for ${c.account} to bring in the shares that vested.`
            : c.seen ? `${c.account} already shows a ${moneyExact(c.seen.amount_cents)} deposit on ${dayMonth(c.seen.posted_on)}, so there is nothing to add.`
            : c.newer_balance ? `${c.account}'s balance is from ${dayMonth(c.newer_balance)}, after this paycheck, so it already includes this.`
            : `Suggested: add it to ${c.account}'s balance.`}
        </small>
      </span>
      <span className="stub-actions">
        {choices.length > 0 && (
          <select aria-label={`Account for the ${to.name}`} value={c.account_id ?? ""} onChange={(e) => e.target.value && change({ contribution: c.id, account_id: Number(e.target.value) })}>
            {c.account_id === null && <option value="">Choose account…</option>}
            {choices.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
        {c.account_id !== null && c.kind !== "rsu" && !c.seen && !c.newer_balance && <button type="button" className="btn small primary" onClick={() => change({ contribution: c.id, apply: true })}>Add to balance</button>}
        {c.account_id !== null && c.kind === "rsu" && <a className="btn small" href="#setup">Upload positions</a>}
        <button type="button" className="btn small quiet" onClick={() => change({ contribution: c.id, dismiss: true })}>{c.seen || c.newer_balance || c.kind === "rsu" ? "Done" : "Not needed"}</button>
      </span>
    </div>
  );
}

const SHOWN = 4;

/**
 * Why a deposit is not counted as income, when pay for its month was entered without naming a
 * deposit. A stub saved ahead of its paycheck can still be tied to its own deposit, and then this
 * one counts again. Pay typed in by hand (`byHand`, by id) is not a stub and is never tied, so
 * nothing is promised for it.
 */
function coveredNote(x: StubDeposit, stream: string, byHand: Set<number>): string {
  if (x.match) return `Not counted as income on its own: it looks like the paycheck of the stub dated ${dayMonth(x.match.paid_on)}, which is already counted. Tie the two together so each paycheck stands for itself.`;
  const several = x.covered_by.length > 1;
  const dates = x.covered_by.map((c) => dayMonth(c.paid_on)).join(", ");
  const tieable = x.covered_by.length > 0 && x.covered_by.every((c) => !byHand.has(c.id));
  return `Not counted as income: ${monthName(x.posted_on.slice(0, 7))}'s pay from ${stream} is already counted from the pay entered by hand`
    + (tieable ? ` (the ${several ? "stubs" : "stub"} dated ${dates})` : dates ? ` (dated ${dates})` : "")
    + ", so counting this deposit too would count it twice."
    + (tieable ? ` Once ${several ? "each of those stubs is" : "that stub is"} tied to its own deposit, this one counts again and asks for its stub.` : "");
}

/** Lines that say the same thing are folded into one from this many up. */
const FOLD_FROM = 3;
/** The months a run of dates covers, "Jan–Oct", or the one month when it is one. */
function monthSpan(dates: string[]): string {
  const months = dates.map((on) => on.slice(0, 7)).sort();
  const [from, to] = [months[0]!, months.at(-1)!];
  return from === to ? monthShort(from) : `${monthShort(from)}–${monthShort(to)}`;
}
/** A stub with no deposit yet is waiting on the person when there is something to press: a deposit to tie it to, or an account update it suggests. */
const asksSomething = (u: UntiedStub) => u.deposit !== null || u.contributions.some((c) => c.state === "suggested");

/**
 * Every W-2 stream: the stubs saved ahead of their paycheck, and its paychecks, one line
 * apiece, asking for the stub of any that has none. With no stream yet, the way to add a first stub.
 */
export function PayStubs({ d, onChanged, onError, stubFor, onStubOpened }: { d: Overview; onChanged: () => void; onError: (message: string) => void; stubFor: number | null; onStubOpened: () => void }) {
  const stubs = d.income.stubs;
  const [target, setTarget] = useState<Target | null>(null);
  // Come here for one deposit's stub: its form opens as if its button had been pressed. A deposit that asks for no stub (it has one now, or is not here) opens nothing.
  useEffect(() => {
    if (stubFor === null) return;
    for (const stream of stubs.streams) {
      const deposit = stream.deposits.find((x) => x.transaction_id === stubFor && x.status === "wanted");
      if (deposit) setTarget({ stream, deposit });
    }
    onStubOpened();
  }, [stubFor]);
  // What has been opened out, by name: a stream's full list of deposits, or one of its folded lines.
  const [open, setOpen] = useState<string[]>([]);
  const toggle = (key: string) => setOpen(open.includes(key) ? open.filter((k) => k !== key) : [...open, key]);
  const change = (body: unknown) => { send("POST", "api/paystub", body).then(onChanged, (err: Error) => onError(err.message)); };
  // The stub being asked about before it is removed, and whether it belongs to a deposit, which changes what removing it does.
  const [removing, setRemoving] = useState<{ id: number; tied: boolean } | null>(null);
  // Removing a stub takes away the button that had the keyboard. Once the list is back without it, the
  // keyboard goes to the deposit the stub belonged to, which is still there and asks for a stub again;
  // otherwise to the stub after it, or the one before; and with no stub left, to the panel's title.
  const title = useRef<HTMLHeadingElement>(null);
  const moveTo = useRef<string[] | null>(null);
  const remove = (id: number) => {
    const rows = [...(title.current?.closest(".panel")?.querySelectorAll<HTMLElement>("[data-stub]") ?? [])];
    const at = rows.findIndex((row) => row.dataset.stub === String(id));
    const deposit = rows[at]?.dataset.deposit;
    const others = at < 0 ? rows : [...rows.slice(at + 1), ...rows.slice(0, at).reverse()];
    const next = [...(deposit ? [`[data-deposit="${deposit}"]`] : []), ...others.map((row) => `[data-stub="${row.dataset.stub}"]`)];
    send("POST", "api/paystub", { remove: id }).then(() => { moveTo.current = next; onChanged(); }, (err: Error) => onError(err.message));
  };
  useEffect(() => {
    const wanted = moveTo.current;
    if (!wanted) return;
    moveTo.current = null;
    const panel = title.current?.closest(".panel");
    (wanted.map((q) => panel?.querySelector<HTMLElement>(q)).find(Boolean) ?? title.current)?.focus();
  }, [d]);
  const ahead = stubs.streams.reduce((n, s) => n + s.untied.length, 0);
  // Only a stub waits for a deposit; pay typed in by hand is not tied to one.
  const waiting = stubs.streams.reduce((n, s) => n + s.untied.filter((u) => u.net_cents !== null).length, 0);
  const aside = stubs.streams.length === 0 ? "none yet" : [
    stubs.wanted ? `${plural(stubs.wanted, "paycheck")} without one` : ahead ? null : "every paycheck has one",
    waiting ? `${waiting} waiting for ${waiting === 1 ? "its" : "their"} deposit` : null,
    stubs.suggested ? `${plural(stubs.suggested, "account update")} suggested` : null,
  ].filter(Boolean).join(" · ");
  return (
    <Panel title="Pay stubs" aside={aside} titleRef={title}>
      {stubs.streams.length === 0 && (
        <Empty>A pay stub records gross pay and what was withheld, which a bank deposit can't show. One can be added now; it doesn't need its deposit to be on record first.</Empty>
      )}
      {stubs.streams.map((s) => {
        const all = open.includes(`${s.source.id}`);
        const onFile = s.deposits.filter((x) => x.status === "on_file" || x.status === "entered").length;
        // Lines with nothing to press, when there are several saying the same thing, become one line that opens out.
        const settled = s.untied.filter((u) => !asksSomething(u));
        const folds = [
          { key: `${s.source.id}:hand`, of: settled.filter((u) => u.net_cents === null), what: (n: number) => `${n} paychecks entered by hand`, note: "no deposit tied to them" },
          { key: `${s.source.id}:stubs`, of: settled.filter((u) => u.net_cents !== null), what: (n: number) => `${n} pay stubs waiting for their deposits`, note: "nothing in the bank records to tie them to yet" },
        ].filter((f) => f.of.length >= FOLD_FROM);
        const folded = new Set(folds.flatMap((f) => f.of));
        const untied = (u: UntiedStub) => [
          <Row key={`u${u.id}`} name={dayMonthYear(u.paid_on)} mark={u.net_cents === null ? undefined : { "data-stub": u.id }}
            sub={u.deposit ? `stub on file · the deposit on ${dayMonth(u.deposit.posted_on)} looks like this paycheck`
              : u.net_cents === null ? "pay entered by hand · no deposit tied to it"
              : "stub on file · waiting for its deposit to show up in the bank records"}
            value={
              <span className="stub-actions">
                <span className="num">{money(u.gross_cents)} gross</span>
                {u.deposit && <button type="button" className="btn small primary" onClick={() => change({ tie: u.id, transaction_id: u.deposit!.transaction_id })}>Tie to that deposit</button>}
                {u.net_cents !== null && <button type="button" className="btn small quiet" onClick={() => setRemoving({ id: u.id, tied: false })}>Remove</button>}
              </span>
            } />,
          ...u.contributions.map((c) => <Suggestion key={`c${c.id}`} c={c} accounts={d.accounts} change={change} />),
        ];
        const first = s.untied.filter((u) => !folded.has(u));
        const byHand = new Set(s.untied.filter((u) => u.net_cents === null).map((u) => u.id));
        return (
          <div className="stub-stream" key={s.source.id}>
            <h3>{s.source.name} <small>{[whose(d.people, s.source.owner), s.deposits.length ? `${onFile} of ${plural(s.deposits.length, "paycheck")} accounted for in ${d.income.tax_year}` : `no deposits on record for ${d.income.tax_year}`].filter(Boolean).join(" · ")}</small></h3>
            {first.length + s.deposits.length > 0 && (
              <Rows>
                {first.flatMap(untied)}
                {(all ? s.deposits : s.deposits.slice(0, SHOWN)).flatMap((x) => [
                  <Row key={x.transaction_id} name={dayMonthYear(x.posted_on)} dim={x.status === "skipped" || (x.status === "entered" && !x.match)}
                    mark={{ "data-deposit": x.transaction_id, ...(x.stub && { "data-stub": x.stub.id }) }}
                    sub={x.status === "on_file" ? `stub on file · ${money(x.stub!.gross_cents)} gross`
                      : x.status === "entered" ? coveredNote(x, s.source.name, byHand)
                      : x.status === "skipped" ? "no stub for this one"
                      : x.match ? `looks like the paycheck of the stub dated ${dayMonth(x.match.paid_on)}`
                      : "needs its pay stub"}
                    value={
                      <span className="stub-actions">
                        <span className="num">{moneyExact(x.amount_cents)}</span>
                        {x.match && x.status !== "on_file" && <button type="button" className="btn small primary" onClick={() => change({ tie: x.match!.id, transaction_id: x.transaction_id })}>Tie to that stub</button>}
                        {x.status === "wanted" && <><button type="button" className={x.match ? "btn small" : "btn small primary"} onClick={() => setTarget({ stream: s, deposit: x })}>{x.match ? "Add a different stub" : "Add pay stub"}</button>
                          <button type="button" className="btn small quiet" onClick={() => change({ transaction_id: x.transaction_id, skip: true })}>No stub</button></>}
                        {x.status === "skipped" && <button type="button" className="btn small quiet" onClick={() => change({ transaction_id: x.transaction_id, skip: false })}>Undo</button>}
                        {x.status === "on_file" && <button type="button" className="btn small quiet" onClick={() => setRemoving({ id: x.stub!.id, tied: true })}>Remove</button>}
                      </span>
                    } />,
                  ...x.contributions.map((c) => <Suggestion key={`c${c.id}`} c={c} accounts={d.accounts} change={change} />),
                ])}
              </Rows>
            )}
            {s.deposits.length > SHOWN && (
              <p className="more"><button type="button" className="link" aria-expanded={all} onClick={() => toggle(`${s.source.id}`)}>{all ? "Show fewer deposits" : `Show all ${s.deposits.length} deposits`}</button></p>
            )}
            {folds.map((f) => {
              const shown = open.includes(f.key);
              return (
                <div className="rows folded" key={f.key}>
                  <Row dim name={<b>{f.what(f.of.length)}</b>} sub={`${monthSpan(f.of.map((u) => u.paid_on))} · ${f.note}`}
                    value={<button type="button" className="link" aria-expanded={shown} onClick={() => toggle(f.key)}>{shown ? "Hide" : "Show"}<span className="sr"> the {f.what(f.of.length)}</span></button>} />
                  {shown && f.of.flatMap(untied)}
                </div>
              );
            })}
            <p className="more"><button type="button" className="btn small" onClick={() => setTarget({ stream: s, deposit: null })}>Add a pay stub</button> for a paycheck that isn't listed here yet.</p>
          </div>
        );
      })}
      {stubs.streams.length === 0 && <p className="more"><button type="button" className="btn small primary" onClick={() => setTarget({ stream: null, deposit: null })}>Add a pay stub</button></p>}
      {stubs.streams.length > 0 && <p className="more"><button type="button" className="link" onClick={() => setTarget({ stream: null, deposit: null })}>Add a stub from another employer</button></p>}
      {target && <PayStubDialog target={target} d={d} onClose={() => setTarget(null)} onSaved={() => { setTarget(null); onChanged(); }} />}
      {removing && (
        <ConfirmSheet title="Remove this pay stub?" remove="Remove pay stub" onClose={() => setRemoving(null)} onRemove={() => { remove(removing.id); setRemoving(null); }}>
          {removing.tied && "The deposit goes back to counting as take-home from the bank. "}Anything already added to an account's balance stays there.
        </ConfirmSheet>
      )}
    </Panel>
  );
}
