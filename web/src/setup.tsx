// Adding an account, recording a balance, importing a bank's transactions or a broker's
// positions from a CSV export, and editing or closing an account, in one dialog.
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type KeyboardEvent } from "react";
import { send, type Account, type CsvColumn, type CsvImport, type CsvOptions, type Overview, type PositionColumn, type PositionsImport, type PositionsOptions, type VestingColumn, type VestingImport, type VestingOptions } from "./api.ts";
import { count, dayMonth, dayMonthYear, money, moneyExact, moneySigned, plural } from "./format.ts";

export type AccountView = "balance" | "positions" | "vesting" | "import" | "details";
/** What the dialog opens on. `view` picks the tab, for a link that means one particular job. */
/** `step` says where this account comes in a run of several: "1 of 2". */
export type SetupTarget = { kind: "new" } | { kind: "account"; account: Account; view?: AccountView; step?: string };

const TYPE_LABELS: Record<string, string> = {
  checking: "Checking", savings: "Savings", brokerage: "Brokerage", crypto: "Crypto",
  "401k": "401(k)", roth_401k: "Roth 401(k)", ira: "Traditional IRA", roth_ira: "Roth IRA", hsa: "HSA",
  property: "Property", vehicle: "Vehicle", other_asset: "Other asset",
  credit_card: "Credit card", loan: "Loan", mortgage: "Mortgage", other_liability: "Other debt",
};
export const TYPE_GROUPS: [string, string[]][] = [
  ["Cash", ["checking", "savings"]],
  ["Investments", ["brokerage", "crypto"]],
  ["Retirement and health", ["401k", "roth_401k", "ira", "roth_ira", "hsa"]],
  ["Property", ["property", "vehicle", "other_asset"]],
  ["Debt", ["credit_card", "loan", "mortgage", "other_liability"]],
];
export const typeLabel = (type: string) => TYPE_LABELS[type] ?? type.replaceAll("_", " ");

/** The types the server offers, grouped for the picker. A type this file hasn't heard of still appears, under Other. */
function typeOptions(types: Overview["account_types"], onlyClass?: string) {
  const offered = Object.keys(types).filter((t) => !onlyClass || types[t]!.class === onlyClass);
  const grouped = new Set(TYPE_GROUPS.flatMap(([, list]) => list));
  return [...TYPE_GROUPS, ["Other", offered.filter((t) => !grouped.has(t))] as [string, string[]]]
    .map(([group, list]) => [group, list.filter((t) => offered.includes(t))] as const)
    .filter(([, list]) => list.length > 0)
    .map(([group, list]) => (
      <optgroup key={group} label={group}>{list.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}</optgroup>
    ));
}

const today = () => new Date().toLocaleDateString("en-CA");
const plainDollars = (cents: number) => (cents / 100).toFixed(2).replace(/\.00$/, "");

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

/** Sends one change, shows the server's explanation if it is refused, and reports back when it lands. */
function useSave(onSaved: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = (method: "POST" | "PATCH", path: string, body: unknown) => {
    setBusy(true);
    setError(null);
    send(method, path, body).then(onSaved, (err: Error) => {
      setError(err.message);
      setBusy(false);
    });
  };
  return { busy, error, save };
}

/** A dialog over the page. `asking` is the id of the sentence in one that interrupts with a question, so it is announced with what it asks. */
export function Sheet({ title, wide, asking, onClose, children }: { title: string; wide?: boolean; asking?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const el = ref.current!;
    // Whatever opened it gets the keyboard back when it closes. By then this dialog is already out
    // of the page, so the browser cannot do that itself and would leave focus at the top.
    const opener = document.activeElement as HTMLElement | null;
    el.showModal();
    return () => {
      el.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog ref={ref} className={wide ? "sheet wide" : "sheet"} role={asking ? "alertdialog" : undefined} aria-labelledby={titleId} aria-describedby={asking}
      onCancel={(e) => { e.preventDefault(); if (e.target === ref.current) onClose(); /* and not for a dialog opened over this one */ }}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="sheet-body">
        <h2 id={titleId}>{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

/**
 * Asks before something is taken away, or changed (`changes`). The way out that changes nothing has
 * the keyboard to start with, and one that removes is marked as such.
 */
export function ConfirmSheet({ title, keep = "Keep it", remove, changes, onRemove, onClose, children }: { title: string; keep?: string; remove: string; changes?: boolean; onRemove: () => void; onClose: () => void; children: ReactNode }) {
  const bodyId = useId();
  return (
    <Sheet title={title} asking={bodyId} onClose={onClose}>
      <p className="muted" id={bodyId}>{children}</p>
      <div className="actions">
        <button type="button" className="btn" autoFocus onClick={onClose}>{keep}</button>
        <button type="button" className={changes ? "btn primary" : "btn danger"} onClick={onRemove}>{remove}</button>
      </div>
    </Sheet>
  );
}

// Retirement and health accounts are always in one person's name.
const ONE_OWNER_ONLY = new Set(["401k", "roth_401k", "ira", "roth_ira", "hsa"]);

/** Who an account of this kind can belong to: each person, and "joint" once there are two and the kind allows it. */
export function ownersFor(d: Overview, type: string): string[] {
  const names = d.people.map((p) => p.name);
  return names.length >= 2 && !ONE_OWNER_ONLY.has(type) ? [...names, "joint"] : names;
}
export const ownerLabel = (owner: string) => (owner === "joint" ? "Joint" : owner);

function OwnerField({ owner, setOwner, d, type }: { owner: string; setOwner: (v: string) => void; d: Overview; type: string }) {
  // An owner from before the household was entered stays selectable, so opening the form never changes it by itself.
  const owners = [...new Set([...ownersFor(d, type), ...(owner ? [owner] : [])])];
  return (
    <Field label="Whose is it">
      <select value={owner} onChange={(e) => setOwner(e.target.value)}>{owners.map((o) => <option key={o} value={o}>{ownerLabel(o)}</option>)}</select>
    </Field>
  );
}

function NewAccount({ d, onClose, onSaved }: { d: Overview; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState("");
  const [type, setType] = useState("checking");
  const [institution, setInstitution] = useState("");
  const [owner, setOwner] = useState(d.viewing ?? (d.people.length === 1 ? d.people[0]!.name : "joint"));
  const [balance, setBalance] = useState("");
  // Changing the kind can rule out the owner chosen so far (a 401(k) can't be joint).
  const pickType = (next: string) => {
    setType(next);
    if (!ownersFor(d, next).includes(owner)) setOwner(d.people[0]?.name ?? owner);
  };
  const { busy, error, save } = useSave(onSaved);
  const owed = d.account_types[type]?.class === "liability";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save("POST", "api/accounts", { name, type, institution, owner, balance });
  };
  return (
    <Sheet title="Add an account" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Checking" required autoFocus /></Field>
        <div className="field-row">
          <Field label="Kind"><select value={type} onChange={(e) => pickType(e.target.value)}>{typeOptions(d.account_types)}</select></Field>
          <OwnerField owner={owner} setOwner={setOwner} d={d} type={type} />
        </div>
        <Field label="Institution (optional)"><input value={institution} onChange={(e) => setInstitution(e.target.value)} placeholder="Bank, broker, or lender" /></Field>
        <Field label={owed ? "Amount owed today (optional)" : "Balance today (optional)"} hint={owed ? "Enter what you owe as a positive number, or leave it for later." : "Leave it empty to fill in later."}>
          <input value={balance} onChange={(e) => setBalance(e.target.value)} inputMode="decimal" placeholder="0.00" />
        </Field>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>Add account</button>
        </div>
      </form>
    </Sheet>
  );
}

const VIEWS: [AccountView, string][] = [["balance", "Balance"], ["positions", "Positions"], ["vesting", "Unvested"], ["import", "Transactions"], ["details", "Details"]];
/** Accounts that hold investments, and so have positions worth importing. */
const HOLDS_POSITIONS = new Set(["brokerage", "crypto", "401k", "roth_401k", "ira", "roth_ira", "hsa"]);
/** Accounts an employer's stock plan pays into, and so can have shares still waiting to vest. */
const HAS_VESTING = new Set(["brokerage"]);
const offers = (view: AccountView, type: string) => (view === "positions" ? HOLDS_POSITIONS.has(type) : view === "vesting" ? HAS_VESTING.has(type) : true);

interface AccountFormProps { account: Account; d: Overview; onClose: () => void; onSaved: () => void }

function ExistingAccount({ account, d, first, step, onClose, onSaved, onChanged }: AccountFormProps & { first?: AccountView; step?: string; onChanged: () => void }) {
  const [view, setView] = useState<AccountView>(first ?? "balance");
  const tabs = VIEWS.filter(([key]) => offers(key, account.type));
  // Tabs as a keyboard expects them: one stop for the whole row, and the arrow keys, Home and End move along it.
  const byKey = useRef(false);
  const onKeyDown = (e: KeyboardEvent) => {
    const at = tabs.findIndex(([key]) => key === view);
    const to = e.key === "ArrowRight" ? (at + 1) % tabs.length : e.key === "ArrowLeft" ? (at - 1 + tabs.length) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    byKey.current = true;
    setView(tabs[to]![0]);
  };
  // The keyboard stays on the row of tabs. This runs after the new panel is in, so a field in it that asks for focus does not take it.
  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    document.getElementById(`tab-${view}`)?.focus();
  }, [view]);
  return (
    <Sheet title={step ? `${account.name} (${step})` : account.name} wide onClose={onClose}>
      <div className="seg" role="tablist" aria-label={`${account.name}: what to change`} onKeyDown={onKeyDown}>
        {tabs.map(([key, label]) => (
          <button key={key} type="button" role="tab" id={`tab-${key}`} aria-controls={view === key ? `panel-${key}` : undefined} aria-selected={view === key} tabIndex={view === key ? 0 : -1} onClick={() => setView(key)}>{label}</button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${view}`} aria-labelledby={`tab-${view}`}>
        {view === "balance" && <BalanceForm account={account} d={d} onClose={onClose} onSaved={onSaved} />}
        {view === "positions" && <PositionsForm account={account} onClose={onClose} onChanged={onChanged} />}
        {view === "vesting" && <VestingForm account={account} d={d} onClose={onClose} onChanged={onChanged} />}
        {view === "import" && <ImportForm account={account} onClose={onClose} onChanged={onChanged} toBalance={() => setView("balance")} />}
        {view === "details" && <DetailsForm account={account} d={d} onClose={onClose} onSaved={onSaved} />}
      </div>
    </Sheet>
  );
}

function BalanceForm({ account, onClose, onSaved }: AccountFormProps) {
  const [balance, setBalance] = useState(account.balance_as_of ? plainDollars(account.balance_cents) : "");
  const [asOf, setAsOf] = useState(today);
  const { busy, error, save } = useSave(onSaved);
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); save("PATCH", `api/accounts/${account.id}`, { balance, as_of: asOf }); }}>
      <div className="field-row">
        <Field label={account.class === "liability" ? "Amount owed" : "Balance"}>
          <input value={balance} onChange={(e) => setBalance(e.target.value)} inputMode="decimal" required autoFocus onFocus={(e) => e.target.select()} />
        </Field>
        <Field label="As of"><input type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value)} required /></Field>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy}>Save balance</button>
      </div>
    </form>
  );
}

function DetailsForm({ account, d, onClose, onSaved }: AccountFormProps) {
  const [name, setName] = useState(account.name);
  const [type, setType] = useState(account.type);
  const [institution, setInstitution] = useState(account.institution ?? "");
  const [owner, setOwner] = useState(account.owner);
  const { busy, error, save } = useSave(onSaved);
  const path = `api/accounts/${account.id}`;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); save("PATCH", path, { name, type, institution, owner }); }}>
      <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required /></Field>
      <div className="field-row">
        <Field label="Kind"><select value={type} onChange={(e) => setType(e.target.value)}>{typeOptions(d.account_types, account.class)}</select></Field>
        <OwnerField owner={owner} setOwner={setOwner} d={d} type={type} />
      </div>
      <Field label="Institution (optional)"><input value={institution} onChange={(e) => setInstitution(e.target.value)} /></Field>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn quiet start" disabled={busy} title="Stops counting it from today. Its history is kept and it can be reopened."
          onClick={() => save("PATCH", path, { closed: true })}>Close account</button>
        <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy}>Save</button>
      </div>
    </form>
  );
}

const MAX_CSV_BYTES = 5 * 1024 * 1024;

export function FilePicker({ name, hint, onChoose, accept = ".csv,text/csv,text/plain", label = "Choose a CSV file" }: { name?: string; hint: string; onChoose: (file: File | undefined) => void; accept?: string; label?: string }) {
  return (
    <label className="filepick">
      <input type="file" accept={accept} onChange={(e) => onChoose(e.target.files?.[0])} />
      <span className="btn">{name ? "Choose another file" : label}</span>
      <span className="muted">{name ?? hint}</span>
    </label>
  );
}
const COLUMN_FIELDS: [CsvColumn, string][] = [
  ["date", "Date"], ["description", "Description"], ["amount", "Amount"],
  ["debit", "Money out, if separate"], ["credit", "Money in, if separate"], ["category", "Category (optional)"],
];

/**
 * Choose a file, see what it would add, adjust how it is read if the guess is wrong, then import.
 * Every adjustment asks the server for a fresh preview, so what is shown is what will be written.
 */
function ImportForm({ account, onClose, onChanged, toBalance }: { account: Account; onClose: () => void; onChanged: () => void; toBalance: () => void }) {
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [preview, setPreview] = useState<CsvImport | null>(null);
  const [done, setDone] = useState<CsvImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // For an account linked to bank sync that the feed has sent nothing for: the last day to take from files.
  const [through, setThrough] = useState<string>();
  const [throughDraft, setThroughDraft] = useState("");

  const run = (csv: string, options: CsvOptions | undefined, commit: boolean, filesThrough = through) => {
    setBusy(true);
    setError(null);
    send<CsvImport>("POST", `api/accounts/${account.id}/import`, { csv, options, commit, files_through: filesThrough }).then(
      (result) => {
        setBusy(false);
        if (!commit) {
          // Offered once per file: the last day the file reaches, or as far as files already go.
          setThroughDraft((was) => was || [result.file_last, result.files_reach].filter(Boolean).sort().at(-1) || "");
          return setPreview(result);
        }
        setDone(result);
        onChanged();
      },
      (err: Error) => {
        setBusy(false);
        setError(err.message);
      },
    );
  };
  const choose = async (chosen: File | undefined) => {
    if (!chosen) return;
    setPreview(null);
    setDone(null);
    setThrough(undefined);
    setThroughDraft("");
    if (chosen.size > MAX_CSV_BYTES) return setError("That file is over 5 MB. Export a shorter date range and import it in parts.");
    const csv = await chosen.text();
    setFile({ name: chosen.name, csv });
    run(csv, undefined, false, undefined);
  };
  const useThrough = (day: string | undefined) => { setThrough(day); if (file && preview) run(file.csv, preview.options, false, day); };
  const adjust = (patch: Partial<CsvOptions>) => { if (file && preview) run(file.csv, { ...preview.options, ...patch }, false); };

  if (done) {
    return (
      <div className="form">
        <p><b>{plural(done.new, "transaction")} imported</b> into {account.name}{done.duplicates > 0 && <>, and {done.duplicates} skipped because {done.duplicates === 1 ? "it was" : "they were"} already there</>}.</p>
        <p className="muted">An import adds transactions but leaves the balance as it was. Record the balance shown on your statement to keep net worth right.</p>
        <div className="actions">
          <button type="button" className="btn quiet" onClick={onClose}>Done</button>
          <button type="button" className="btn primary" onClick={toBalance}>Record balance</button>
        </div>
      </div>
    );
  }

  const ready = preview && preview.missing.length === 0;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); if (file && preview) run(file.csv, preview.options, true); }}>
      <FilePicker name={file?.name} hint="Download a transaction export from your bank's website, then choose it here." onChoose={choose} />

      {preview && preview.missing.length > 0 && (
        <p className="form-error" role="alert">
          {preview.rows === 0 ? "No rows were found in that file." : `Couldn't tell which column holds the ${preview.missing.join(" or the ")}. Choose the columns below.`}
        </p>
      )}
      {preview && preview.rows === 0 && preview.missing.length === 0 && <p className="form-error" role="alert">No rows were found in that file.</p>}

      {ready && preview.rows > 0 && (
        <>
          <div className="import-summary">
            <div><b className="num">{preview.new}</b><span>new</span></div>
            <div><b className="num">{preview.duplicates}</b><span>already imported</span></div>
            <div><b className="num">{moneyExact(preview.money_out_cents)}</b><span>money out</span></div>
            <div><b className="num">{moneyExact(preview.money_in_cents)}</b><span>money in</span></div>
          </div>
          {preview.cutover_open && (preview.after_cutover > 0 || through) && (
            <div className="cutover-choice">
              {through
                ? <p><b>Files up to {dayMonthYear(through)}, bank sync after.</b> This is saved with the import. Bank sync then leaves alone anything dated that day or earlier, so nothing is counted twice.</p>
                : <p><b>This account is linked to bank sync, which hasn't sent any transactions for it yet.</b> To use this file meanwhile, say the last day to take from files. Bank sync takes over the day after.</p>}
              <div className="field-row">
                <Field label="Take files up to and including" hint="The last day the file covers in full. A purchase the bank posts later with this date or an earlier one would come from neither side.">
                  <input type="date" value={throughDraft} min={preview.files_reach ?? undefined} onChange={(e) => setThroughDraft(e.target.value)} />
                </Field>
                <span className="stub-actions">
                  <button type="button" className={through === throughDraft ? "btn small quiet" : "btn small primary"} disabled={busy || !throughDraft || through === throughDraft} onClick={() => useThrough(throughDraft)}>{through ? "Change the day" : "Use this day"}</button>
                  {through && <button type="button" className="btn small quiet" disabled={busy} onClick={() => useThrough(undefined)}>Undo</button>}
                </span>
              </div>
            </div>
          )}
          {preview.after_cutover > 0 && (preview.cutover_on || !preview.cutover_open) && (
            <p className="sheet-note">
              {plural(preview.after_cutover, "row")} {preview.cutover_on ? <>dated {dayMonthYear(preview.cutover_on)} or later</> : null} {preview.after_cutover === 1 ? "is" : "are"} left out:
              this account gets its transactions from bank sync{preview.cutover_on ? " from that day on" : ""}, and taking them from a file as well would count them twice.
            </p>
          )}
          <table className="table num">
            <thead><tr><th scope="col">{preview.first && preview.last ? `${dayMonth(preview.first)} to ${dayMonth(preview.last)}` : "Date"}</th><th scope="col">Amount</th></tr></thead>
            <tbody>
              {preview.sample.map((row, i) => (
                <tr key={i} className={row.is_new ? undefined : "dim"}>
                  <td>{row.description} <small>{dayMonth(row.posted_on)}{row.category && ` · ${row.category}`}{!row.is_new && " · already imported"}</small></td>
                  <td>{moneySigned(row.amount_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {preview.rows > preview.sample.length && <p className="foot">Showing the first {preview.sample.length} of {preview.rows} rows.{preview.remembered && " Read the same way as this account's last file."}</p>}
          {preview.invalid_count > 0 && <p className="foot">{plural(preview.invalid_count, "row")} can't be read and will be skipped ({preview.invalid[0]}).</p>}
          <label className="check">
            <input type="checkbox" checked={preview.options.invert} onChange={(e) => adjust({ invert: e.target.checked })} />
            <span>Flip the signs <small>Purchases should show as negative above. Tick this if they show as positive.</small></span>
          </label>
        </>
      )}

      {preview && (
        <details className="columns" open={preview.missing.length > 0}>
          <summary>How the file is read</summary>
          <Field label="Line the column names are on" hint="Some exports start with a few lines of account details before the table.">
            <input type="number" min={1} max={1000} value={preview.options.header_line} onChange={(e) => adjust({ header_line: Number(e.target.value) || 1 })} />
          </Field>
          <div className="field-row">
            {COLUMN_FIELDS.map(([key, label]) => (
              <Field key={key} label={label}>
                <select value={preview.options.columns[key] ?? ""} onChange={(e) => adjust({ columns: { ...preview.options.columns, [key]: e.target.value } })}>
                  <option value="">Not in this file</option>
                  {preview.headers.map((h) => <option key={h} value={h}>{h}</option>)}
                </select>
              </Field>
            ))}
          </div>
        </details>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy || !ready || preview.new === 0}>
          {ready && preview.new > 0 ? `Import ${plural(preview.new, "transaction")}` : ready && preview.rows > 0 ? "Nothing new to import" : "Import"}
        </button>
      </div>
    </form>
  );
}

const ASSET_CLASSES: [string, string][] = [
  ["employer_stock", "Employer stock"], ["stock", "Single stock"], ["us_stock", "US stock fund"], ["intl_stock", "International fund"],
  ["bond", "Bonds"], ["target_date", "Target-date fund"], ["fund", "Other fund"], ["real_estate", "Real estate"], ["cash", "Cash"], ["crypto", "Crypto"],
];
const POSITION_FIELDS: [PositionColumn, string][] = [
  ["symbol", "Symbol"], ["description", "Name"], ["value", "Value"], ["quantity", "Shares"],
  ["costBasis", "Cost basis (optional)"], ["account", "Account, if the file has several"],
];

/**
 * A positions file is a snapshot of what the account holds, so importing one replaces the last:
 * holdings missing from the file are recorded as sold. The file doesn't say what kind of thing
 * each holding is, so that is chosen here once per symbol and reused from then on.
 */
function PositionsForm({ account, onClose, onChanged }: { account: Account; onClose: () => void; onChanged: () => void }) {
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [preview, setPreview] = useState<PositionsImport | null>(null);
  const [done, setDone] = useState<PositionsImport | null>(null);
  const [classes, setClasses] = useState<Record<string, string>>({});
  const [setBalance, setSetBalance] = useState(true);
  const [asOf, setAsOf] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = (csv: string, options: PositionsOptions | undefined, commit: boolean) => {
    setBusy(true);
    setError(null);
    send<PositionsImport>("POST", `api/accounts/${account.id}/positions`, { csv, options, commit, classes, as_of: asOf, set_balance: setBalance }).then(
      (result) => {
        setBusy(false);
        if (!commit) return setPreview(result);
        setDone(result);
        onChanged();
      },
      (err: Error) => {
        setBusy(false);
        setError(err.message);
      },
    );
  };
  const choose = async (chosen: File | undefined) => {
    if (!chosen) return;
    setPreview(null);
    setDone(null);
    if (chosen.size > MAX_CSV_BYTES) return setError("That file is over 5 MB, which is too large for a positions export.");
    const csv = await chosen.text();
    setFile({ name: chosen.name, csv });
    run(csv, undefined, false);
  };
  const adjust = (patch: Partial<PositionsOptions>) => { if (file && preview) run(file.csv, { ...preview.options, ...patch }, false); };

  if (done) {
    return (
      <div className="form">
        <p><b>{plural(done.positions.length, "position")} recorded</b> for {account.name} as of {dayMonth(done.as_of)}{done.sold.length > 0 && <>, and {plural(done.sold.length, "holding")} marked as sold</>}.</p>
        <p className="muted">{done.balance_set ? `The balance was set to their total, ${money(done.total_cents)}.` : "The balance was left as it was."}</p>
        <div className="actions"><button type="button" className="btn primary" onClick={onClose}>Done</button></div>
      </div>
    );
  }

  const ready = preview && preview.missing.length === 0 && !preview.needs_account && preview.positions.length > 0;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); if (file && preview) run(file.csv, preview.options, true); }}>
      <FilePicker name={file?.name} hint="Download your positions (holdings) from your broker's website as a CSV, then choose it here." onChoose={choose} />

      {preview && preview.missing.length > 0 && (
        <p className="form-error" role="alert">Couldn't tell which column holds the {preview.missing.join(" or the ")}. Choose the columns below.</p>
      )}
      {preview && preview.needs_account && (
        <Field label={`This file covers several accounts. Which one is ${account.name}?`}>
          <select value="" onChange={(e) => adjust({ account_value: e.target.value })}>
            <option value="" disabled>Choose an account</option>
            {preview.account_values.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </Field>
      )}
      {preview && preview.missing.length === 0 && !preview.needs_account && preview.positions.length === 0 && <p className="form-error" role="alert">No positions were found in that file.</p>}

      {ready && (
        <>
          <table className="table num positions" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Holding</th><th role="columnheader" scope="col">Kind</th><th role="columnheader" scope="col">Value</th></tr></thead>
            <tbody role="rowgroup">
              {preview.positions.map((p) => (
                <tr role="row" key={p.symbol}>
                  <td role="cell">{p.symbol} <small>{[p.description, p.quantity !== null && `${p.quantity.toLocaleString("en-US", { maximumFractionDigits: 3 })} shares`, p.previous_value_cents === null ? "new" : `was ${money(p.previous_value_cents)}`].filter(Boolean).join(" · ")}</small></td>
                  <td role="cell">
                    <select aria-label={`Kind of holding for ${p.symbol}`} value={classes[p.symbol] ?? p.asset_class ?? ""} onChange={(e) => setClasses({ ...classes, [p.symbol]: e.target.value })}>
                      <option value="">Not set</option>
                      {ASSET_CLASSES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                    </select>
                  </td>
                  <td role="cell">{moneyExact(p.value_cents)}</td>
                </tr>
              ))}
              {preview.sold.map((p) => (
                <tr role="row" key={p.symbol} className="dim"><td role="cell">{p.symbol} <small>not in this file, so recorded as sold · was {money(p.previous_value_cents)}</small></td><td role="cell" /><td role="cell">{moneyExact(0)}</td></tr>
              ))}
            </tbody>
            <tfoot role="rowgroup"><tr role="row"><td role="cell">Total</td><td role="cell" /><td role="cell">{moneyExact(preview.total_cents)}</td></tr></tfoot>
          </table>
          {preview.positions.some((p) => !(classes[p.symbol] ?? p.asset_class)) && (
            <p className="foot">Set the kind for each holding once; it is remembered. Single companies are what the concentration warning watches, so a broad fund left as "Not set" can be flagged by mistake.</p>
          )}
          {preview.options.account_value && <p className="foot">Rows for {preview.options.account_value} only.{preview.remembered && " Read the same way as this account's last file."}</p>}
          <div className="field-row">
            <label className="check">
              <input type="checkbox" checked={setBalance} onChange={(e) => setSetBalance(e.target.checked)} />
              <span>Set the balance to this total <small>{account.balance_as_of ? `Currently ${money(account.balance_cents)}.` : "No balance recorded yet."}</small></span>
            </label>
            <Field label="As of"><input type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value)} required /></Field>
          </div>
        </>
      )}

      {preview && (
        <details className="columns" open={preview.missing.length > 0}>
          <summary>How the file is read</summary>
          <Field label="Line the column names are on" hint="Brokers often put a summary above the table.">
            <input type="number" min={1} max={1000} value={preview.options.header_line} onChange={(e) => adjust({ header_line: Number(e.target.value) || 1 })} />
          </Field>
          <div className="field-row">
            {POSITION_FIELDS.map(([key, label]) => (
              <Field key={key} label={label}>
                <select value={preview.options.columns[key] ?? ""} onChange={(e) => adjust({ columns: { ...preview.options.columns, [key]: e.target.value }, ...(key === "account" && { account_value: null }) })}>
                  <option value="">Not in this file</option>
                  {preview.headers.map((h) => <option key={h} value={h}>{h}</option>)}
                </select>
              </Field>
            ))}
          </div>
          {preview.account_values.length > 1 && preview.options.account_value && (
            <Field label="Which account in the file">
              <select value={preview.options.account_value} onChange={(e) => adjust({ account_value: e.target.value })}>
                {preview.account_values.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </Field>
          )}
        </details>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy || !ready}>{ready ? `Record ${plural(preview.positions.length, "position")}` : "Record positions"}</button>
      </div>
    </form>
  );
}

const VEST_FIELDS: [VestingColumn, string][] = [["date", "Vest date"], ["shares", "Shares vesting that day"], ["symbol", "Symbol"], ["recordType", "Kind of line, if the file says"]];
const VESTS_SHOWN = 6;

/** A workbook isn't text, so the file travels as base64. */
export async function base64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Shares granted but not yet vested. They are listed and valued here and nowhere else: never in
 * the balance, the positions, or net worth. A plan's export replaces the schedule on record;
 * single vests can also be typed in or removed.
 */
function VestingForm({ account, d, onClose, onChanged }: { account: Account; d: Overview; onClose: () => void; onChanged: () => void }) {
  const mine = d.unvested.vests.filter((v) => v.account_id === account.id);
  const symbols = d.unvested.symbols.filter((s) => mine.some((v) => v.symbol === s.symbol));
  const [file, setFile] = useState<{ name: string; data: string } | null>(null);
  const [preview, setPreview] = useState<VestingImport | null>(null);
  const [imported, setImported] = useState<VestingImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [add, setAdd] = useState({ symbol: "", vest_on: "", shares: "" });
  const [fileSymbol, setFileSymbol] = useState("");
  const path = `api/accounts/${account.id}/vesting`;

  const change = (body: unknown, then?: () => void) => {
    setBusy(true);
    setError(null);
    send("POST", path, body).then(() => { setBusy(false); onChanged(); then?.(); }, (err: Error) => { setBusy(false); setError(err.message); });
  };
  const run = (data: string, options: VestingOptions | undefined, commit: boolean) => {
    setBusy(true);
    setError(null);
    send<VestingImport>("POST", path, { file: data, options, commit }).then(
      (result) => {
        setBusy(false);
        if (!commit) return setPreview(result);
        setImported(result);
        setPreview(null);
        setFile(null);
        onChanged();
      },
      (err: Error) => { setBusy(false); setError(err.message); },
    );
  };
  const choose = async (chosen: File | undefined) => {
    if (!chosen) return;
    setPreview(null);
    setImported(null);
    if (chosen.size > MAX_CSV_BYTES) return setError("That file is over 5 MB, which is too large for a vesting schedule.");
    const data = await base64(chosen);
    setFile({ name: chosen.name, data });
    run(data, undefined, false);
  };
  const adjust = (patch: Partial<VestingOptions>) => { if (file && preview) run(file.data, { ...preview.options, ...patch }, false); };

  const shown = showAll ? mine : mine.slice(0, VESTS_SHOWN);
  const worth = mine.every((v) => v.value_cents !== null) ? mine.reduce((n, v) => n + v.value_cents!, 0) : null;
  const ready = preview && preview.missing.length === 0 && !preview.needs_symbol && preview.vests.length > 0;

  return (
    <div className="form">
      <p className="muted">Shares you have been granted that haven't vested yet. They are potential, so they are shown on their own and never counted in this account's balance or in net worth.</p>

      {mine.length > 0 && (
        <>
          {/* The roles are spelled out because a narrow dialog lays each row out on several lines, as a holding's is. */}
          <table className="table num vests" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Vests on</th><th role="columnheader" scope="col">Shares</th><th role="columnheader" scope="col">Worth today</th><th role="columnheader" scope="col"><span className="sr">Remove</span></th></tr></thead>
            <tbody role="rowgroup">
              {shown.map((v) => (
                <tr role="row" key={v.id}>
                  <td role="cell">{dayMonthYear(v.vest_on)} <small>{v.symbol}</small></td>
                  <td role="cell" data-label="Shares">{count(v.shares)}</td>
                  <td role="cell" data-label="Worth today">{v.value_cents === null ? "—" : money(v.value_cents)}</td>
                  <td role="cell"><button type="button" className="btn quiet small" disabled={busy} aria-label={`Remove the ${v.symbol} vest on ${dayMonthYear(v.vest_on)}`} onClick={() => change({ remove: v.id })}>×</button></td>
                </tr>
              ))}
            </tbody>
            <tfoot role="rowgroup"><tr role="row"><td role="cell">{plural(mine.length, "vest")}{mine.length > shown.length && <small><button type="button" className="link" onClick={() => setShowAll(true)}>show all</button></small>}</td><td role="cell" data-label="Shares">{count(mine.reduce((n, v) => n + v.shares, 0))}</td><td role="cell" data-label="Worth today">{worth === null ? "—" : money(worth)}</td><td role="cell" /></tr></tfoot>
          </table>
          {symbols.map((s) => <SharePrice key={s.symbol} s={s} busy={busy} onSave={(price) => change({ price: { symbol: s.symbol, price } })} />)}
        </>
      )}

      <form className="vest-add" onSubmit={(e) => { e.preventDefault(); change({ add }, () => setAdd({ ...add, vest_on: "", shares: "" })); }}>
        <Field label="Symbol"><input value={add.symbol} onChange={(e) => setAdd({ ...add, symbol: e.target.value })} placeholder={symbols[0]?.symbol ?? "ACME"} required maxLength={12} /></Field>
        <Field label="Vests on"><input type="date" value={add.vest_on} min={today()} onChange={(e) => setAdd({ ...add, vest_on: e.target.value })} required /></Field>
        <Field label="Shares"><input value={add.shares} onChange={(e) => setAdd({ ...add, shares: e.target.value })} inputMode="decimal" required /></Field>
        <button type="submit" className="btn" disabled={busy}>Add vest</button>
      </form>

      <FilePicker name={file?.name} accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" label="Import a schedule"
        hint="An Excel or CSV export of your vesting schedule from the stock plan's website. It replaces the vests listed above." onChoose={choose} />
      {imported && <p><b>{plural(imported.vests.length, "vest")} imported</b>, {count(imported.shares)} shares in all.</p>}

      {preview && preview.missing.length > 0 && <p className="form-error" role="alert">Couldn't tell which column holds the {preview.missing.join(" or the ")}. Choose the columns below.</p>}
      {preview && preview.missing.length === 0 && preview.vests.length === 0 && <p className="form-error" role="alert">No vests still to come were found in that file{preview.already_vested > 0 && ` (${plural(preview.already_vested, "line")} had already vested)`}.</p>}
      {preview && preview.needs_symbol && (
        <div className="vest-add">
          <Field label="The file doesn't name the stock. What is its ticker symbol?"><input value={fileSymbol} onChange={(e) => setFileSymbol(e.target.value)} placeholder="ACME" maxLength={12} /></Field>
          <button type="button" className="btn" disabled={busy || !fileSymbol.trim()} onClick={() => adjust({ symbol: fileSymbol })}>Use</button>
        </div>
      )}
      {ready && (
        <>
          <table className="table num">
            <thead><tr><th scope="col">In the file: vests on</th><th scope="col">Shares</th></tr></thead>
            <tbody>{preview.vests.slice(0, VESTS_SHOWN).map((v) => <tr key={v.symbol + v.vest_on}><td>{dayMonthYear(v.vest_on)} <small>{v.symbol}</small></td><td>{count(v.shares)}</td></tr>)}</tbody>
            <tfoot><tr><td>{plural(preview.vests.length, "vest")}{preview.vests.length > VESTS_SHOWN && <small>first {VESTS_SHOWN} shown</small>}</td><td>{count(preview.shares)}</td></tr></tfoot>
          </table>
          <p className="foot">
            {preview.already_vested > 0 && `${plural(preview.already_vested, "line")} that had already vested ${preview.already_vested === 1 ? "was" : "were"} left out. `}
            {preview.replaces > 0 ? `Importing replaces the ${plural(preview.replaces, "vest")} on record for this account.` : "Check a date or two against the plan's website before importing."}
          </p>
        </>
      )}
      {preview && (
        <details className="columns" open={preview.missing.length > 0}>
          <summary>How the file is read</summary>
          <div className="field-row">
            {preview.sheets.length > 1 && (
              <Field label="Sheet"><select value={preview.options.sheet} onChange={(e) => adjust({ sheet: e.target.value, header_line: undefined, columns: {} })}>{preview.sheets.map((s) => <option key={s} value={s}>{s}</option>)}</select></Field>
            )}
            <Field label="Line the column names are on"><input type="number" min={1} max={1000} value={preview.options.header_line} onChange={(e) => adjust({ header_line: Number(e.target.value) || 1 })} /></Field>
          </div>
          <div className="field-row">
            {VEST_FIELDS.map(([key, label]) => (
              <Field key={key} label={label}>
                <select value={preview.options.columns[key] ?? ""} onChange={(e) => adjust({ columns: { ...preview.options.columns, [key]: e.target.value } })}>
                  <option value="">Not in this file</option>
                  {preview.headers.map((h) => <option key={h} value={h}>{h}</option>)}
                </select>
              </Field>
            ))}
          </div>
        </details>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="btn quiet" onClick={onClose}>{ready ? "Cancel" : "Done"}</button>
        {ready && <button type="button" className="btn primary" disabled={busy} onClick={() => run(file!.data, preview.options, true)}>{preview.replaces > 0 ? `Replace with these ${plural(preview.vests.length, "vest")}` : `Import ${plural(preview.vests.length, "vest")}`}</button>}
      </div>
    </div>
  );
}

/** What a stock's unvested shares are valued at, and a way to say otherwise. */
function SharePrice({ s, busy, onSave }: { s: Overview["unvested"]["symbols"][number]; busy: boolean; onSave: (price: string) => void }) {
  const [price, setPrice] = useState(s.price_cents === null ? "" : (s.price_cents / 100).toFixed(2));
  return (
    <form className="vest-price" onSubmit={(e) => { e.preventDefault(); onSave(price); }}>
      <Field label={`${s.symbol} price per share`}
        hint={s.price_source === "holdings" ? `Worked out from the ${s.symbol} shares you hold, as of ${dayMonth(s.price_as_of!)}. A price typed here is used until newer positions come in.`
          : s.price_source === "manual" ? `Typed in on ${dayMonth(s.price_as_of!)}.`
          : `No account holds ${s.symbol} with a share count, so there is no price to value these with yet.`}>
        <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="0.00" required />
      </Field>
      <button type="submit" className="btn" disabled={busy}>Set price</button>
    </form>
  );
}

export function AccountDialog({ target, d, onClose, onSaved, onChanged }: { target: SetupTarget; d: Overview; onClose: () => void; onSaved: () => void; onChanged: () => void }) {
  return target.kind === "new"
    ? <NewAccount d={d} onClose={onClose} onSaved={onSaved} />
    : <ExistingAccount account={target.account} first={target.view} step={target.step} d={d} onClose={onClose} onSaved={onSaved} onChanged={onChanged} />;
}
