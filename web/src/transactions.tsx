// One month's transactions, line by line: to see whether something was charged twice, or what an
// import brought in. It only reads (GET api/transactions, a page at a time), and what it shows
// stays in the page: there is nothing here to export or send anywhere.
import { useEffect, useRef, useState } from "react";
import type { Overview } from "./api.ts";
import { dayMonth, moneyExact, monthName, plural } from "./format.ts";
import { NO_FILTERS, routeQuery, type TxnFilters } from "./route.ts";
import { Field } from "./setup.tsx";
import { LinesSkeleton } from "./skeletons.tsx";
import { Empty, Panel } from "./views.tsx";

const PAGE = 100;
const TYPING_PAUSE_MS = 250;

interface Txn { id: number; posted_on: string; description: string; amount_cents: number; category: string | null; account: string }
interface Page { rows: Txn[]; total: number; categories: string[] }
/** What is on show, and the question it answers: an answer to an earlier question is never added to. */
interface Shown extends Page { asked: string }

/** Money in carries a plus; money out is the plain amount. */
const amount = (cents: number) => (cents > 0 ? `+${moneyExact(cents)}` : moneyExact(Math.abs(cents)));

/** `marked` is the charge the address pointed out: shown as such, and brought into view once. */
export function TransactionsView({ d, filters, marked, onFilters }: { d: Overview; filters: TxnFilters; marked: number | null; onFilters: (next: TxnFilters) => void }) {
  const accounts = [...d.accounts, ...d.closed_accounts].map(({ id, name }) => ({ id: String(id), name })).sort((a, b) => a.name.localeCompare(b.name));
  // An account from an old address that is not among these (someone else's, in one person's view) narrows nothing.
  const account = accounts.some((a) => a.id === filters.account) ? filters.account : "";
  const q = filters.q.trim();
  const narrowed = q !== "" || account !== "" || filters.category !== "";

  // The search box is typed into freely and asked about only after a pause. What it last sent is
  // remembered, so that a change of address from elsewhere (a link, the back button) fills it in
  // and its own echo does not overwrite what is being typed.
  const [text, setText] = useState(filters.q);
  const sent = useRef(filters.q);
  const live = useRef(filters);
  live.current = filters;
  /** A change to what narrows the list, taking whatever is in the search box with it. */
  const narrow = (change: Partial<TxnFilters>) => { sent.current = text; onFilters({ ...live.current, q: text, ...change }); };
  useEffect(() => {
    if (filters.q === sent.current) return;
    sent.current = filters.q;
    setText(filters.q);
  }, [filters.q]);
  useEffect(() => {
    if (text === sent.current) return;
    const timer = setTimeout(() => { if (text !== sent.current) narrow({}); }, TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const params = new URLSearchParams({ month: d.month, limit: String(PAGE) });
  for (const [key, value] of Object.entries({ q, account, category: filters.category, owner: d.viewing ?? "" })) if (value) params.set(key, value);
  const asked = params.toString();
  const latest = useRef(asked);
  latest.current = asked;
  const [shown, setShown] = useState<Shown | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const fetchPage = async (offset: number, signal?: AbortSignal): Promise<Page> => {
    const res = await fetch(`api/transactions?${asked}&offset=${offset}`, { signal });
    const answer = await res.json().catch(() => null);
    if (!res.ok) throw new Error(answer?.error ?? `The server answered ${res.status}`);
    return answer as Page;
  };
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError(null);
    fetchPage(0, controller.signal).then(
      (page) => { setShown({ ...page, asked }); setBusy(false); },
      (err: Error) => { if (controller.signal.aborted) return; setError(err.message); setBusy(false); },
    );
    return () => controller.abort();
  }, [asked, attempt]);
  const more = () => {
    if (!shown || busy) return;
    setBusy(true);
    setError(null);
    fetchPage(shown.rows.length).then(
      (page) => {
        if (latest.current !== asked) return; // the question changed while this was on its way
        const have = new Set(shown.rows.map((r) => r.id));
        setShown({ ...page, asked, rows: [...shown.rows, ...page.rows.filter((r) => !have.has(r.id))] });
        setBusy(false);
      },
      (err: Error) => { if (latest.current !== asked) return; setError(err.message); setBusy(false); },
    );
  };

  const pointed = useRef<HTMLTableRowElement>(null);
  const found = marked !== null && shown?.asked === asked && shown.rows.some((t) => t.id === marked);
  useEffect(() => { if (found) pointed.current?.scrollIntoView({ block: "center" }); }, [found, marked]);

  const when = `${monthName(d.month)} ${d.month.slice(0, 4)}`;
  const categories = shown?.categories ?? [];
  // A category from the address that this month does not have is still shown as chosen, so an empty list explains itself.
  const categoryChoices = filters.category && !categories.some((c) => c.toLowerCase() === filters.category.toLowerCase()) ? [filters.category, ...categories] : categories;
  const current = shown?.asked === asked;
  const clear = <button type="button" className="link" onClick={() => { sent.current = ""; setText(""); onFilters(NO_FILTERS); }}>Clear the search and filters</button>;
  return (
    <>
      <header className="head">
        <h1>Transactions</h1>
        <span className="head-side">
          <span className="muted">{when}{d.in_progress ? " so far" : ""}</span>
          <a className="btn quiet" href={`#spending/${encodeURIComponent(d.month)}${routeQuery(d.viewing)}`}>‹ Spending</a>
        </span>
      </header>
      {d.viewing && <p className="foot">Showing {d.viewing}'s own accounts only.</p>}
      <Panel title={when} aside={shown && current ? (narrowed ? `${plural(shown.total, "match", "matches")}` : plural(shown.total, "transaction")) : undefined}>
        <form className="txn-filters" role="search" onSubmit={(e) => e.preventDefault()}>
          <Field label="Search descriptions">
            <input type="search" value={text} maxLength={100} placeholder="A merchant, a payer, any word" onChange={(e) => setText(e.target.value)} />
          </Field>
          <Field label="Account">
            <select value={account} onChange={(e) => narrow({ account: e.target.value })}>
              <option value="">All accounts</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </Field>
          {categoryChoices.length > 0 && (
            <Field label="Category">
              <select value={filters.category} onChange={(e) => narrow({ category: e.target.value })}>
                <option value="">All categories</option>
                {categoryChoices.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </Field>
          )}
        </form>
        <div aria-busy={busy} className="txn-list fit">
          {!shown && !error && <><LinesSkeleton /><p className="sr" role="status">Loading transactions</p></>}
          {shown && shown.rows.length === 0 && (
            <Empty>
              {narrowed
                ? <>Nothing in {monthName(d.month)} matches. {clear}</>
                : `No transactions on record for ${monthName(d.month)}${d.viewing ? ` in ${d.viewing}'s own accounts` : ""}.`}
            </Empty>
          )}
          {shown && shown.rows.length > 0 && (
            // The roles are spelled out because a phone lays each row out as two lines, and a table that is not laid out as one stops being announced as one.
            <table className="table txns" role="table">
              <thead role="rowgroup">
                <tr role="row"><th role="columnheader" scope="col">Date</th><th role="columnheader" scope="col">Description</th><th role="columnheader" scope="col">Category</th><th role="columnheader" scope="col">Account</th><th role="columnheader" scope="col">Amount</th></tr>
              </thead>
              <tbody role="rowgroup">
                {shown.rows.map((t) => (
                  <tr role="row" key={t.id} {...(t.id === marked && { className: "marked", ref: pointed })}>
                    <td role="cell">{dayMonth(t.posted_on)}</td>
                    <td role="cell">{t.description}{t.id === marked && <i className="tag">this charge</i>}</td>
                    <td role="cell">{t.category ?? <span className="muted">Uncategorised</span>}</td>
                    <td role="cell">{t.account}</td>
                    <td role="cell" className="num">{amount(t.amount_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {error && <p className="form-error more" role="alert">{error} <button type="button" className="btn small" onClick={() => (shown && current && shown.rows.length ? more() : setAttempt(attempt + 1))}>Try again</button></p>}
        {shown && shown.rows.length > 0 && (
          <p className="more">
            <span role="status">Showing {shown.rows.length === shown.total ? (shown.total === 1 ? "the only one" : `all ${shown.total}`) : `${shown.rows.length} of ${shown.total}`}.</span>
            {shown.rows.length < shown.total && <> <button type="button" className="btn small" disabled={busy} onClick={more}>{busy ? "Loading…" : "Load more"}</button></>}
            {narrowed && <> {clear}</>}
          </p>
        )}
      </Panel>
      <p className="foot">Every line the bank records hold for the month, as imported. Nothing here can be changed; a merchant's kind or category is set from Spending.</p>
    </>
  );
}
