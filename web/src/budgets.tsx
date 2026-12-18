// Budgets: how the month stands against each one, as the overview has it, and the dialog they are typed into. The page of
// their own is in budgets-page.tsx.
// Nothing is saved by looking at any of it, by opening the dialog, or by taking a suggestion in it: only by Save, by
// answering "Remove it", and by Undo. Every name here came from a bank or a person, and is shown as text.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { toCents } from "../../src/money.ts";
import { Refused, send, type BudgetChange, type BudgetChoices, type BudgetStatus, type Overview } from "./api.ts";
import { listed, money, moneyAuto, moneyExact, plural } from "./format.ts";
import { buildRoute, transactionsHref, type Topic } from "./route.ts";
import { Sheet } from "./setup.tsx";
import { Empty, Panel, WarnIcon } from "./views.tsx";

/** Whole dollars, and to the cent where whole dollars would say there was nothing. */
export const amount = (cents: number) => (cents !== 0 && Math.abs(cents) < 100 ? moneyExact(cents) : money(cents));

/** How one budget stands, in words: the bar's colour is never the only thing that says so. A month that is over has nothing "left" to spend. */
function standing(b: BudgetStatus, inProgress: boolean): string {
  if (b.state === "over") return `Over by ${amount(b.over_cents)}`;
  const rest = b.left_cents === 0 ? "all of it spent" : `${amount(b.left_cents)} ${inProgress ? "left" : "under"}`;
  return b.state === "near" ? `Close: ${rest}` : rest;
}

function BudgetRow({ b, d }: { b: BudgetStatus; d: Overview }) {
  const of = `${amount(b.spent_cents)} of ${moneyAuto(b.monthly_cents)}`;
  const says = standing(b, d.in_progress);
  // A budget with room to spare needs no explaining here; its own page has the whole of it.
  const explained = b.why !== null && b.state !== "ok";
  return (
    <li className={`budget ${b.state}`}>
      <div className="budget-line"><b>{b.category}</b><span className="num">{of}</span></div>
      <div className="budget-bar" role="img" aria-label={`${b.category}: ${of}, ${b.state === "over" ? `${amount(b.over_cents)} over` : says.charAt(0).toLowerCase() + says.slice(1)}`}><i style={{ width: `${Math.min(b.ratio, 1) * 100}%` }} /></div>
      <div className="budget-line">
        <span className="budget-state num">{b.state === "over" && <span aria-hidden="true">▲ </span>}{b.state === "near" && <WarnIcon />}{says}</span>
        {explained && <a className="link" href={transactionsHref(d.month, null, { category: b.category })}>See why<span className="sr">, {b.category}</span></a>}
      </div>
      {explained && <p className="budget-why">{b.why}</p>}
    </li>
  );
}

/** How many budgets the overview lists before the rest are asked for. */
const SHOWN = 6;

/** The month against its budgets, those over first. */
export function BudgetsTile({ d, budgets, onEdit }: { d: Overview; budgets: BudgetStatus[]; onEdit: () => void }) {
  const [all, setAll] = useState(false);
  const [over, near] = (["over", "near"] as const).map((state) => budgets.filter((b) => b.state === state).length) as [number, number];
  const folds = budgets.length > SHOWN + 1;
  if (budgets.length === 0) return (
    <Panel title="Budgets">
      <Empty>No budgets yet. Set one to see when a category runs over.</Empty>
      <button type="button" className="btn primary" onClick={onEdit}>Set a budget</button>
    </Panel>
  );
  return (
    <Panel title="Budgets" className="budgets" aside={over > 0 ? <b className="count">{over} over</b> : near > 0 ? `${near} close` : "none over"}>
      <ul id="budgets">{(all || !folds ? budgets : budgets.slice(0, SHOWN)).map((b) => <BudgetRow key={b.category} b={b} d={d} />)}</ul>
      {folds && <p className="more"><button type="button" className="link" aria-expanded={all} aria-controls="budgets" onClick={() => setAll(!all)}>{all ? "Show fewer" : `See all ${plural(budgets.length, "budget")}`}</button></p>}
      {!d.in_progress && <p className="foot">Measured against the budgets as they are now.</p>}
      <p className="home-link look-actions"><button type="button" className="btn" onClick={onEdit}>Edit budgets</button> <a className="link" href={buildRoute("budgets", d.month, null)}>All about your budgets</a></p>
    </Panel>
  );
}

/** What stands in for the tile in one person's view. */
export const BudgetsElsewhere = ({ d, topic }: { d: Overview; topic: Topic }) => (
  <p className="foot">Budgets are for the whole household. Switch to <a className="link" href={buildRoute(topic, d.month, null)}>Together</a> to see them.</p>
);

// ── Changing them ────────────────────────────────────────────────────────────

/** What was just changed, in words, and the changes to go back on: none once they have been, or when there is nothing left to undo. */
export interface BudgetNote { text: string; undo: BudgetChange[]; error?: string }

const changed = (c: BudgetChange) => {
  if (c.monthly_cents === null) return `${c.category} budget removed${c.previous_cents === null ? "" : ` (it was ${moneyAuto(c.previous_cents)} a month)`}`;
  return `${c.category} budget set to ${moneyAuto(c.monthly_cents)} a month${c.previous_cents === null ? "" : ` (it was ${moneyAuto(c.previous_cents)})`}`;
};
const saidOf = (changes: BudgetChange[]) => (changes.length === 1 ? `${changed(changes[0]!)}.` : `${plural(changes.length, "budget")} saved: ${listed(changes.map((c) => `${c.category} ${moneyAuto(c.monthly_cents ?? 0)}`), 4)}.`);
const setTo = (category: string, monthly_cents: number | null) => send<BudgetChange>("POST", "api/budgets", { category, monthly_cents });

/** Keeps what was last changed, and has it taken back when asked: the server knows what each budget was, and goes by the receipt. `version` goes up whenever a budget changes, for whoever has them on show. */
export function useBudgetNote(onChanged: () => void) {
  const [note, setNote] = useState<BudgetNote | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const moved = useCallback(() => { setVersion((v) => v + 1); onChanged(); }, [onChanged]);
  const saved = (changes: BudgetChange[]) => { if (changes.length) { setNote({ text: saidOf(changes), undo: changes.filter((c) => c.receipt !== null) }); moved(); } };
  const undo = async () => {
    if (!note || busy) return;
    setBusy(true);
    // Each is struck off as it is taken back. One that is refused, because it has been changed again since, doesn't hold up the rest.
    const back: BudgetChange[] = [], left: BudgetChange[] = [];
    let error: string | undefined;
    for (const c of note.undo) {
      try { back.push(await send<BudgetChange>("POST", "api/budgets", { category: c.category, receipt: c.receipt })); } catch (err) {
        left.push(c);
        error ??= err instanceof Refused ? `${c.category}: ${err.message}` : (err as Error).message;
      }
    }
    setNote(error !== undefined ? { ...note, undo: left, error } : { text: `Undone: ${listed(back.map((c) => (c.monthly_cents === null ? `${c.category} has no budget` : `${c.category} is back to ${moneyAuto(c.monthly_cents)} a month`)), 4)}.`, undo: [] });
    setBusy(false);
    moved();
  };
  return { note, busy, version, saved, undo, dismiss: () => setNote(null) };
}
export type BudgetNotes = ReturnType<typeof useBudgetNote>;

/** The line that says what changed, with the way back. It stays until it is dismissed. */
export function BudgetNoteBar({ notes, floating }: { notes: BudgetNotes; floating?: boolean }) {
  const { note, busy } = notes;
  const ok = useRef<HTMLButtonElement>(null);
  // A button that has done its work goes, and takes the keyboard with it, so the keyboard is sent on first.
  const undo = () => { ok.current?.focus(); void notes.undo(); };
  const dismiss = () => {
    const at = ok.current!;
    (at.closest("dialog")?.querySelector<HTMLElement>("input, .actions button") ?? document.getElementById("main"))?.focus({ preventScroll: true });
    notes.dismiss();
  };
  // Here from the start, so that a message arriving in it is said aloud.
  return (
    <div role="status" className={floating ? "toast" : undefined}>
      {note && (
        <div className="notice">
          <span>{note.error ? <><b>That wasn't all undone.</b> {note.error}</> : note.text}</span>
          <span className="stub-actions">
            {note.undo.length > 0 && <button type="button" className="btn small" disabled={busy} onClick={undo}>{busy ? "Undoing…" : "Undo"}</button>}
            <button type="button" className="btn small quiet" ref={ok} onClick={dismiss}>Dismiss</button>
          </span>
        </div>
      )}
    </div>
  );
}

const plainDollars = (cents: number) => (cents / 100).toFixed(2).replace(/\.00$/, "");
const MAX_BUDGET_CENTS = 100_000_000; // as on the server, which has the last word
/** An amount as typed, in cents, or what is wrong with it. */
function read(text: string): { cents: number } | { wrong: string } {
  let cents: number;
  try { cents = toCents(text); } catch { return { wrong: "Enter an amount in dollars, like 250." }; }
  if (cents < 1) return { wrong: "Enter more than $0." };
  return cents > MAX_BUDGET_CENTS ? { wrong: "Enter $1,000,000 or less." } : { cents };
}

/** Every category with spending in the last six months, and an amount a month for whichever should have one. The keyboard starts on `at`, if it was opened for one of them. */
export function BudgetsDialog({ viewing, at, notes, onTogether, onClose }: { viewing: string | null; at?: string; notes: BudgetNotes; onTogether: () => void; onClose: () => void }) {
  const [data, setData] = useState<BudgetChoices | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only what has been typed, or filled in from a suggestion, and not saved. Anything else shows the budget as it is.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [wrong, setWrong] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const opened = useRef(false);
  useEffect(() => {
    if (!data || opened.current) return;
    opened.current = true;
    const field = at === undefined ? null : [...document.querySelectorAll<HTMLInputElement>(".budget-amount input")].find((x) => x.dataset.category === at);
    field?.focus();
    field?.scrollIntoView({ block: "center" });
  }, [data]);
  // Where the keyboard goes once a question has been answered: what it was on is not in the page while the question is.
  const answered = useRef<string | null>(null);
  useEffect(() => {
    if (asking || !answered.current) return;
    (document.getElementById(answered.current) ?? document.querySelector<HTMLElement>("dialog .actions button"))?.focus();
    answered.current = null;
  }, [asking]);
  // Always as of today, whichever month is on show: a budget is for the months to come as well.
  useEffect(() => {
    const controller = new AbortController();
    fetch("api/budgets", { signal: controller.signal })
      .then(async (res) => { const answer = await res.json().catch(() => null); if (!res.ok || !answer) throw new Error(answer?.error ?? `The server answered ${res.status}`); setData(answer as BudgetChoices); })
      .catch((err: Error) => { if (!controller.signal.aborted) setError(err instanceof TypeError ? "Hearth can't reach its local server." : err.message); });
    return () => controller.abort();
  }, [notes.version]);

  if (viewing) return (
    <Sheet title="Budgets" onClose={onClose}>
      <p className="muted">Budgets are for the whole household, and only {viewing}'s accounts are on show. Switch to Together to see and set them.</p>
      <div className="actions"><button type="button" className="btn quiet" onClick={onClose}>Close</button><button type="button" className="btn primary" onClick={onTogether}>Switch to Together</button></div>
    </Sheet>
  );
  if (!data && !error) return null; // it opens with its fields in it, so that the keyboard starts on the first of them

  const budgets = new Map(data?.budgets.map((b) => [b.category, b]));
  const usual = new Map(data?.suggestions.map((s) => [s.category, s.monthly_cents]));
  // A budget with no spending lately is still listed, and one that matches nothing at all comes last.
  const names = [...new Set([...(data?.categories ?? []), ...(data?.budgets ?? []).filter((b) => !b.unmatched).map((b) => b.category)])].sort((a, b) => a.localeCompare(b));
  const rows = [...names, ...(data?.budgets ?? []).filter((b) => b.unmatched && !names.includes(b.category)).map((b) => b.category)];
  const id = (category: string, part: "amount" | "wrong" | "clear" | "ask") => `budget-${rows.indexOf(category)}-${part}`;
  const inField = (category: string) => { const b = budgets.get(category); return typed[category] ?? (b ? plainDollars(b.monthly_cents) : ""); };
  /** A row is changed if what is in it is not what it opened with. One typed over with the same amount is not. */
  const isChanged = (category: string) => {
    const text = inField(category).trim();
    const b = budgets.get(category);
    if (text === "") return b !== undefined;
    const now = read(text);
    return !("cents" in now) || now.cents !== b?.monthly_cents;
  };
  const changes = rows.filter(isChanged);
  const fill = (category: string, text: string) => {
    setTyped((t) => ({ ...t, [category]: text }));
    setWrong(({ [category]: _fixed, ...rest }) => rest);
  };
  const forget = (done: string[]) => setTyped((t) => Object.fromEntries(Object.entries(t).filter(([category]) => !done.includes(category))));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const found: Record<string, string> = {};
    const amounts: [string, number][] = [];
    for (const category of changes) {
      const text = inField(category).trim();
      const now = text === "" ? { wrong: "Enter an amount, or use Clear to remove this budget." } : read(text);
      if ("cents" in now) amounts.push([category, now.cents]); else found[category] = now.wrong;
    }
    setWrong(found);
    const first = changes.find((category) => found[category]);
    if (first) return document.getElementById(id(first, "amount"))?.focus();
    setBusy(true);
    const done: BudgetChange[] = [];
    let at = "";
    try {
      for (const [category, cents] of amounts) { at = category; done.push(await setTo(category, cents)); }
      onClose();
    } catch (err) {
      setError(`The ${at} budget wasn't saved. ${(err as Error).message}`);
      forget(amounts.slice(0, done.length).map(([category]) => category));
      setBusy(false);
    }
    notes.saved(done);
  };
  const remove = async (category: string) => {
    setBusy(true);
    setError(null);
    try {
      const change = await setTo(category, null);
      forget([category]);
      setWrong(({ [category]: _gone, ...rest }) => rest);
      // The row's own field, if the row is staying.
      answered.current = names.includes(category) ? id(category, "amount") : "gone";
      notes.saved([change]);
    } catch (err) {
      answered.current = id(category, "clear");
      setError(`The ${category} budget wasn't removed. ${(err as Error).message}`);
    }
    setAsking(null);
    setBusy(false);
  };
  const keep = () => { if (asking) answered.current = id(asking, "clear"); setAsking(null); };

  return (
    <Sheet title="Budgets" wide onClose={asking ? keep : onClose}>
      <form className="form budget-form" onSubmit={save} noValidate>
        <p className="muted">What the household means to spend in a month, by category. Amounts are saved when you press Save.</p>
        <BudgetNoteBar notes={notes} />
        {data && rows.length === 0 && <Empty>No spending on record yet, so there are no categories to set a budget for.</Empty>}
        {rows.length > 0 && (
          <div className="fit">
            {/* The roles are spelled out because a phone lays each row out as two lines, as it does in Transactions. */}
            <table className="table budget-table" role="table">
              <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Category</th><th role="columnheader" scope="col">Dollars a month</th><th role="columnheader" scope="col"><span className="sr">Remove</span></th></tr></thead>
              <tbody role="rowgroup">
                {rows.map((category) => {
                  const b = budgets.get(category);
                  const suggested = usual.get(category);
                  const problem = wrong[category];
                  const now = read(inField(category));
                  return (
                    <tr role="row" key={category}>
                      <td role="cell">{category}{b?.unmatched && <small>No spending found under this name. Remove?</small>}</td>
                      {asking === category ? (
                        <td role="cell" colSpan={2}>
                          <div className="budget-ask" role="alertdialog" aria-labelledby={id(category, "ask")}>
                            <p id={id(category, "ask")}>Remove the {category} budget?</p>
                            <button type="button" className="btn small" autoFocus onClick={keep}>Keep it</button>
                            <button type="button" className="btn small danger" disabled={busy} onClick={() => void remove(category)}>Remove it</button>
                          </div>
                        </td>
                      ) : (
                        <>
                          <td role="cell">
                            <span className="budget-amount"><span aria-hidden="true">$</span>
                              <input id={id(category, "amount")} data-category={category} value={inField(category)} onChange={(e) => fill(category, e.target.value)} onFocus={(e) => e.target.select()} inputMode="decimal" autoComplete="off" placeholder="No budget"
                                aria-label={`${category}, dollars a month`} aria-invalid={problem ? true : undefined} aria-describedby={problem ? id(category, "wrong") : undefined} />
                            </span>
                            {problem && <small className="form-error" id={id(category, "wrong")}>{problem}</small>}
                            {suggested !== undefined && !("cents" in now && now.cents === suggested) && (
                              <button type="button" className="link" onClick={() => { fill(category, plainDollars(suggested)); document.getElementById(id(category, "amount"))?.focus(); }}>Use {money(suggested)} (your usual)<span className="sr"> for {category}</span></button>
                            )}
                          </td>
                          <td role="cell">{b && <button type="button" id={id(category, "clear")} className="btn small quiet" disabled={busy} onClick={() => setAsking(category)}>{b.unmatched ? "Remove" : "Clear"}<span className="sr"> the {category} budget</span></button>}</td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="budget-end">
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="actions">
            <button type="button" className="btn quiet" onClick={onClose}>{changes.length ? "Cancel" : "Close"}</button>
            <button type="submit" className="btn primary" disabled={busy || changes.length === 0}>{busy ? "Saving…" : changes.length ? `Save ${plural(changes.length, "change")}` : "Save"}</button>
          </div>
        </div>
      </form>
    </Sheet>
  );
}
