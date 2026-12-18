// Getting started. First who the household is; then every account is listed, with no numbers;
// then a checklist shows what each account still needs (a file to upload or a balance to type
// in) and opens the right form.
import { useRef, useState, type FormEvent } from "react";
import { send, type Account, type Overview, type SetupStep } from "./api.ts";
import { dayMonth, dayMonthYear, listed, money, plural } from "./format.ts";
import { Field, Sheet, TYPE_GROUPS, ownerLabel, ownersFor, typeLabel, type AccountView, type SetupTarget } from "./setup.tsx";
import { Brand, WarnIcon } from "./views.tsx";

// ── Who the household is ─────────────────────────────────────────────────────

const RELATIONSHIPS: [string, string][] = [
  ["spouse", "Spouse"], ["domestic_partner", "Registered domestic partner"], ["partner", "Partner, not married"], ["dependent", "Dependent"], ["other", "Someone else"],
];

interface Draft { key: number; id: number | null; name: string; birth_year: string; relationship: string }

/**
 * The people being edited, and how to save them. Starts from who is on record; failing that,
 * from the owners already named on accounts and income (data entered before this step existed);
 * failing that, one empty line for yourself.
 */
function usePeople(d: Overview, onSaved: () => void) {
  const nextKey = useRef(1);
  const draft = (p: Partial<Draft>): Draft => ({ key: nextKey.current++, id: null, name: "", birth_year: "", relationship: "", ...p });
  const [people, setPeople] = useState<Draft[]>(() => {
    if (d.people.length) return d.people.map((p) => draft({ id: p.id, name: p.name, birth_year: p.birth_year === null ? "" : String(p.birth_year), relationship: p.relationship }));
    const named = [...new Set([...d.accounts.map((a) => a.owner), ...d.income.by_owner.map((o) => o.owner ?? "")])].filter((o) => o && o.toLowerCase() !== "joint");
    return named.length ? named.map((name) => draft({ name })) : [draft({})];
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const edit = (key: number, patch: Partial<Draft>) => setPeople((now) => now.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  const save = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    send("POST", "api/people", { people: people.map(({ id, name, birth_year, relationship }) => ({ id, name, birth_year, relationship })) }).then(onSaved, (err: Error) => {
      setError(err.message);
      setBusy(false);
    });
  };

  const thisYear = new Date().getFullYear();
  const age = (year: string) => (/^\d{4}$/.test(year) && Number(year) <= thisYear ? `Turns ${thisYear - Number(year)}.` : undefined);
  const fields = (
    <div className="people">
      {people.map((p, i) => (
        <div className="person" key={p.key} data-other={i > 0}>
          <Field label={i === 0 ? "Your name" : "Name"}><input value={p.name} onChange={(e) => edit(p.key, { name: e.target.value })} required maxLength={80} autoFocus={i === 0 && !p.name} /></Field>
          <Field label="Year born" hint={age(p.birth_year)}><input value={p.birth_year} onChange={(e) => edit(p.key, { birth_year: e.target.value })} inputMode="numeric" pattern="\d{4}" placeholder="1990" maxLength={4} /></Field>
          {i > 0 && (
            <>
              <Field label={`Relationship to ${people[0]!.name.trim() || "you"}`}>
                <select value={p.relationship} onChange={(e) => edit(p.key, { relationship: e.target.value })} required>
                  <option value="" disabled>Choose</option>
                  {RELATIONSHIPS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
              </Field>
              <button type="button" className="btn quiet" aria-label={`Remove ${p.name || "this person"}`} onClick={() => setPeople((now) => now.filter((x) => x.key !== p.key))}>×</button>
            </>
          )}
        </div>
      ))}
      <div><button type="button" className="btn quiet small" onClick={() => setPeople((now) => [...now, draft({})])}>+ Add {people.length === 1 ? "a partner or someone else" : "another person"}</button></div>
    </div>
  );
  return { people, fields, busy, error, save };
}

const WHY_ASKED = "The year of birth is for rules that go by age, such as retirement catch-up contributions. The relationship decides how a household can file its taxes: spouses, registered domestic partners and unmarried partners are each treated differently. Both are only recorded for now; nothing is calculated from them yet.";

/** The very first screen: who this is for. One person is a complete answer. */
export function Household({ d, onDone }: { d: Overview; onDone: () => void }) {
  const { people, fields, busy, error, save } = usePeople(d, onDone);
  return (
    <form className="welcome narrow" onSubmit={save}>
      <header className="welcome-head">
        <Brand />
        <p className="eyebrow">Step 1 of 3 · Who this is for</p>
        <h1>Whose money are you tracking?</h1>
        <p>Start with yourself. If you manage money with a partner, add them too: each account can then be marked as yours, theirs, or joint, and you can look at everything together or at one person at a time. That only changes what is shown: everyone who can open Hearth can see and change everything. Just you is fine, and people can be added later.</p>
      </header>
      <section className="panel">{fields}</section>
      <p className="foot">{WHY_ASKED}</p>
      <footer className="welcome-bar">
        <span>{error ? <span className="form-error" role="alert">{error}</span> : <span className="muted">{people.length === 1 ? "Tracking one person." : `Tracking ${people.length} people.`}</span>}</span>
        <button type="submit" className="btn primary" disabled={busy}>Continue</button>
      </footer>
    </form>
  );
}

/** The same form later on, to add someone or correct a name, year, or relationship. */
export function HouseholdDialog({ d, onClose, onSaved }: { d: Overview; onClose: () => void; onSaved: () => void }) {
  const { fields, busy, error, save } = usePeople(d, onSaved);
  return (
    <Sheet title="Household" wide onClose={onClose}>
      <form className="form" onSubmit={save}>
        {fields}
        <p className="foot">{WHY_ASKED} A new name carries over to that person's accounts. Someone who still has accounts can't be removed.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>Save</button>
        </div>
      </form>
    </Sheet>
  );
}

// ── Which accounts there are ─────────────────────────────────────────────────

const TYPE_HINTS: Record<string, string> = {
  checking: "Everyday spending and bills",
  savings: "Emergency fund and short-term savings",
  brokerage: "Stocks, funds, and RSUs. Unvested shares are tracked apart and never counted.",
  crypto: "Coins at an exchange or in a wallet",
  "401k": "Workplace retirement plan, pre-tax",
  roth_401k: "Workplace retirement plan, Roth",
  ira: "Retirement account you opened yourself, pre-tax",
  roth_ira: "Retirement account you opened yourself, Roth",
  hsa: "Health savings account",
  property: "A home or land, at what it would sell for",
  vehicle: "A car, at what it would sell for",
  other_asset: "Anything else of value you want counted",
  credit_card: "A card you pay off or carry a balance on",
  loan: "Car, student, or personal loan",
  mortgage: "What is left on a home loan",
  other_liability: "Anything else you owe",
};
// Which groups share a column. Fixed, so nothing jumps sideways as lines are added.
const COLUMNS = [["Cash", "Investments", "Property"], ["Retirement and health", "Debt", "Other"]];

const listOf = (names: string[]) => (names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

interface Line { key: number; type: string; name: string; institution: string; owner: string }

/** The first screen: tick every account you have. Nothing is saved until the button at the bottom. */
export function Welcome({ d, onDone }: { d: Overview; onDone: () => void }) {
  const [lines, setLines] = useState<Line[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextKey = useRef(1);
  const alone = d.people.length === 1;

  const offered = Object.keys(d.account_types);
  const grouped = new Set(TYPE_GROUPS.flatMap(([, types]) => types));
  const groups = new Map([...TYPE_GROUPS, ["Other", offered.filter((t) => !grouped.has(t))] as [string, string[]]]
    .map(([group, types]) => [group, types.filter((t) => offered.includes(t))] as const));

  const add = (type: string) => setLines((now) => {
    const taken = new Set(now.map((l) => l.name.trim().toLowerCase()));
    let name = typeLabel(type);
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${typeLabel(type)} ${n}`;
    // The first account of a kind is joint where that is possible and otherwise yours; a second is
    // most often the next person's.
    const owners = ownersFor(d, type);
    const already = now.filter((l) => l.type === type).length;
    const owner = already === 0 && owners.includes("joint") ? "joint" : (d.people[already % d.people.length]?.name ?? "joint");
    return [...now, { key: nextKey.current++, type, name, institution: "", owner }];
  });
  const edit = (key: number, patch: Partial<Line>) => setLines((now) => now.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    send("POST", "api/accounts", { accounts: lines.map(({ type, name, institution, owner }) => ({ type, name, institution, owner })) }).then(onDone, (err: Error) => {
      setError(err.message);
      setBusy(false);
    });
  };

  return (
    <form className="welcome" onSubmit={submit}>
      <header className="welcome-head">
        <Brand />
        <p className="eyebrow">Step 2 of 3 · List the accounts</p>
        <h1>Which accounts {alone ? "do you" : `do ${listOf(d.people.map((p) => p.name))}`} have?</h1>
        <p>Tick everything you know of{alone ? "" : " and say whose each one is"}. No numbers yet. Once they are listed you get a checklist of what to upload or type in for each one, and you can do that in any order.</p>
      </header>

      <div className="welcome-groups">
        {COLUMNS.map((column) => (
          <div key={column[0]}>
            {column.filter((group) => groups.get(group)?.length).map((group) => (
              <section className="panel" key={group}>
                <header><h2>{group}</h2></header>
                {groups.get(group)!.map((type) => {
                  const mine = lines.filter((l) => l.type === type);
                  return (
                    <div className="kind" key={type}>
                      <label className="check">
                        <input type="checkbox" checked={mine.length > 0} onChange={(e) => (e.target.checked ? add(type) : setLines((now) => now.filter((l) => l.type !== type)))} />
                        <span>{typeLabel(type)} <small>{TYPE_HINTS[type]}</small></span>
                      </label>
                      {mine.length > 0 && (
                        <div className="kind-lines">
                          {mine.map((line) => (
                            <div className="kind-line" key={line.key} data-alone={alone}>
                              <Field label="Name"><input value={line.name} onChange={(e) => edit(line.key, { name: e.target.value })} required maxLength={80} /></Field>
                              <Field label="Institution"><input value={line.institution} onChange={(e) => edit(line.key, { institution: e.target.value })} placeholder="Optional" maxLength={80} /></Field>
                              {!alone && <Field label="Whose"><select value={line.owner} onChange={(e) => edit(line.key, { owner: e.target.value })}>{ownersFor(d, type).map((o) => <option key={o} value={o}>{ownerLabel(o)}</option>)}</select></Field>}
                              {mine.length > 1 && <button type="button" className="btn quiet" aria-label={`Remove ${line.name}`} onClick={() => setLines((now) => now.filter((l) => l.key !== line.key))}>×</button>}
                            </div>
                          ))}
                          <div><button type="button" className="btn quiet small" onClick={() => add(type)}>+ Add another</button></div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </section>
            ))}
          </div>
        ))}
      </div>
      <footer className="welcome-bar">
        <span>
          {error ? <span className="form-error" role="alert">{error}</span>
            : lines.length ? <><b>{plural(lines.length, "account")}</b> chosen. You can add more later.</>
            : <span className="muted">Nothing chosen yet.</span>}
        </span>
        <button type="submit" className="btn primary" disabled={busy || lines.length === 0}>{lines.length ? `Add ${plural(lines.length, "account")}` : "Add accounts"}</button>
      </footer>
    </form>
  );
}

// ── The checklist ────────────────────────────────────────────────────────────

/** Accounts grouped by where you would sign in to get their numbers; those with no institution come last. */
function byPlace(d: Overview): [string, Account[]][] {
  const places = new Map<string, Account[]>();
  for (const a of d.accounts) places.set(a.institution ?? "", [...(places.get(a.institution ?? "") ?? []), a]);
  return [...places].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
}

/** Progress is counted in accounts with nothing left to do, since the number of steps shifts as uploads are done or skipped. */
const accountsReady = (d: Overview) => ({ ready: d.accounts.filter((a) => a.steps.every((s) => s.state !== "todo")).length, total: d.accounts.length });

const TAB: Record<SetupStep["kind"], AccountView> = { transactions: "import", positions: "positions", vesting: "vesting", balance: "balance" };

/** A step in words: what to do while it is open, and what was done once it isn't. */
function describe(account: Account, step: SetupStep): { title: string; detail: string; action: string } {
  const from = account.institution ?? null;
  const owed = account.class === "liability";
  if (step.kind === "transactions") {
    if (step.state === "done") return { title: "Transactions", detail: `In through ${dayMonth(step.latest!)}${step.sync ? " · linked to bank sync" : ""}`, action: "Upload more" };
    if (step.state === "skipped") return { title: "Transactions", detail: "Skipped", action: "Upload" };
    // Nothing to do but wait; a file can still fill in the days before the feed starts.
    if (step.state === "waiting") return { title: "Transactions", detail: `Linked to bank sync, which hasn't sent any for this account yet. Nothing is needed from you. To fill in now, upload a CSV from ${from ?? "the bank's website"} and say where files stop.`, action: "Upload CSV" };
    return { title: "Upload transactions", detail: `A CSV export from ${from ?? "the bank's website"}. Go back at least three full months so bills and subscriptions can be spotted.`, action: "Upload CSV" };
  }
  if (step.kind === "positions") {
    if (step.state === "done") return { title: "Positions", detail: `As of ${dayMonth(step.latest!)}`, action: "Update" };
    if (step.state === "skipped") return { title: "Positions", detail: "Skipped", action: "Upload" };
    return { title: "Upload positions", detail: `A CSV of what the account holds, from ${from ?? "the broker's website"}. It brings the balance with it.`, action: "Upload CSV" };
  }
  if (step.kind === "vesting") {
    if (step.state === "done") return { title: "Unvested shares", detail: step.latest ? `Next vest ${dayMonthYear(step.latest)}` : "All vested", action: "Update" };
    if (step.state === "skipped") return { title: "Unvested shares", detail: "Skipped", action: "Add" };
    return { title: "Add unvested shares", detail: "RSUs that haven't vested yet, typed in or from the stock plan's export. They are kept apart as potential and never counted in net worth. Skip if there are none.", action: "Add" };
  }
  if (step.state === "done") return { title: owed ? "Amount owed" : "Balance", detail: `${money(account.balance_cents)} as of ${dayMonth(step.latest!)}`, action: "Update" };
  return { title: owed ? "Enter what you owe" : "Enter the balance", detail: `What ${from ?? "the account"} shows today.`, action: owed ? "Enter amount" : "Enter balance" };
}

/** Where an account's balance comes from: typed in, or brought by a positions file. */
const staleStep = (a: Account) => a.steps.find((s) => s.kind === "balance") ?? a.steps.find((s) => s.kind === "positions");

const Check = () => <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 5.2 4.2 7.4 8 3" /></svg>;

export interface SetupActions { open: (target: SetupTarget) => void; skip: (id: number, step: SetupStep["kind"]) => void }

/** Every account and what it still needs, grouped by where you would sign in to get it. */
export function SetupView({ d, actions }: { d: Overview; actions?: SetupActions }) {
  const { ready, total } = accountsReady(d);
  const groups = byPlace(d);
  // Every step can be done and a balance still be old. Then "everything is in" is only half of it.
  const stale = d.accounts.filter((a) => a.stale);
  const allIn = ready === total;

  return (
    <>
      <header className="head">
        <h1>{ready === total ? "Setup" : "Get set up"}</h1>
        <span className="head-side">
          <span className="muted">{ready} of {plural(total, "account")} ready</span>
          {actions && <button type="button" className="btn" onClick={() => actions.open({ kind: "new" })}>Add account</button>}
        </span>
      </header>
      <section className="panel setup-lead" aria-label="Progress">
        <div className="progress" data-warn={(allIn && stale.length > 0) || undefined} role="progressbar" aria-label="Setup progress" aria-valuemin={0} aria-valuemax={total} aria-valuenow={ready}><i style={{ width: `${total ? (ready / total) * 100 : 0}%` }} /></div>
        <p className="lede">
          {allIn && stale.length > 0
            ? `Everything is in, but ${plural(stale.length, "balance is", "balances are")} over 30 days old: ${listed(stale.map((a) => a.name), 6)}. Update ${stale.length === 1 ? "it" : "them"} below.`
            : allIn
            ? "Everything is in. Come back here each month to upload fresh files and update balances."
            : "Every account needs a balance. Accounts you spend from also want their transactions, and investment accounts get their balance from a positions file. It goes fastest one institution at a time: sign in, download everything you need there, then upload it here."}
        </p>
      </section>
      <div className="masonry">
        {groups.map(([place, accounts]) => {
          const steps = accounts.flatMap((a) => a.steps);
          const left = steps.filter((s) => s.state === "todo").length;
          const old = accounts.filter((a) => a.stale).length;
          return (
            <section className="panel" key={place}>
              <header><h2>{place || (groups.length > 1 ? "No institution given" : "Your accounts")}</h2><span>{left ? `${left} to do` : old ? `${plural(old, "balance")} out of date` : "done"}</span></header>
              {accounts.map((a) => (
                <div className="acct" key={a.id}>
                  <div className="acct-head">
                    <span><b>{a.name}</b><small>{[typeLabel(a.type), ...(d.people.length > 1 ? [ownerLabel(a.owner)] : [])].join(" · ")}</small></span>
                    {a.balance_as_of && <span className="num">{money(a.class === "liability" ? -a.balance_cents : a.balance_cents)}</span>}
                  </div>
                  <ol className="steps">
                    {a.steps.map((step) => {
                      const { title, detail, action } = describe(a, step);
                      // The step that brings the balance is the one to redo when the balance has gone old.
                      const outOfDate = a.stale && step === staleStep(a);
                      return (
                        <li key={step.kind} data-state={step.state} data-stale={outOfDate || undefined}>
                          <span className="step-mark">{outOfDate ? <WarnIcon /> : step.state === "done" && <Check />}</span>
                          <span className="step-text"><span>{title}{outOfDate ? <span className="sr"> (out of date)</span> : step.state === "done" && <span className="sr"> (done)</span>}</span><small>{detail}{outOfDate && ` · ${a.days_old} days old`}</small></span>
                          {actions && (
                            <span className="step-actions">
                              {step.state === "todo" && step.kind !== "balance" && <button type="button" className="btn quiet small" onClick={() => actions.skip(a.id, step.kind)} aria-label={`Skip ${step.kind === "vesting" ? "unvested shares" : step.kind} for ${a.name}`}>Skip</button>}
                              <button type="button" className={step.state === "todo" ? "btn small" : outOfDate ? "btn small primary" : "btn quiet small"} onClick={() => actions.open({ kind: "account", account: a, view: TAB[step.kind] })} aria-label={`${outOfDate ? `Update ${step.kind}` : action}: ${a.name}`}>{outOfDate ? `Update ${step.kind}` : action}</button>
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              ))}
            </section>
          );
        })}
      </div>
      <p className="foot">{actions ? "Skip an upload you don't need or can't get; for an investment account you then type the balance instead. The upload stays available from the account itself." : "Go to the current month to work on setup."}</p>
    </>
  );
}
