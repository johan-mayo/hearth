// Bank sync from the app: noticing what is waiting in the inbox, applying it when asked (or on
// open, if that is the setting), and the things that then need a person: a feed account with
// no account here, a transaction put up for review, a batch that was refused.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { send, type Overview, type SyncRun, type SyncState } from "./api.ts";
import { dayMonthYear, label, moneySigned, plural } from "./format.ts";
import { Field, Sheet, ownerLabel, ownersFor } from "./setup.tsx";
import { WarnIcon } from "./views.tsx";

const CHECK_EVERY_MS = 60_000;

/**
 * Keeps an eye on the inbox: once when the app opens, then every minute while its tab is in
 * view, and whenever the tab comes back into view. Looking is a read and changes nothing.
 * When something is waiting and the setting is "on open", the app tells the server so, and the
 * server, which holds the setting, applies it; otherwise it waits to be asked.
 */
export function useBankSync(onChanged: () => void) {
  const [state, setState] = useState<SyncState | null>(null);
  const [last, setLast] = useState<SyncRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  const run = useCallback((body: { apply: true } | { auto: true }) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    send<SyncRun>("POST", "api/sync", body)
      .then((r) => { setState(r.state); if (r.applied) { setLast(r); onChanged(); } }, (err: Error) => setError(err.message))
      .finally(() => { running.current = false; setBusy(false); });
  }, [onChanged]);

  const check = useCallback(() => {
    fetch("api/sync").then((res) => (res.ok ? res.json() : null)).then((s: SyncState | null) => {
      if (!s) return;
      setState(s);
      if (s.mode === "on_open" && !s.running && s.pending.batches + s.pending.rejected.length > 0) run({ auto: true });
    }).catch(() => { /* the server is away; the next look will say */ });
  }, [run]);

  useEffect(() => {
    check();
    const look = () => { if (document.visibilityState === "visible") check(); };
    const timer = setInterval(look, CHECK_EVERY_MS);
    document.addEventListener("visibilitychange", look);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", look); };
  }, [check]);

  /** A change to how sync is set, a review settled, or an account linked; then a fresh look. A setting is only sent once it was asked about, and says so (`confirmed`). */
  const change = useCallback((body: unknown) => send("POST", "api/sync", body).then(() => { check(); onChanged(); }), [check, onChanged]);
  return { state, last, busy, error, apply: () => run({ apply: true }), change, clearLast: () => setLast(null) };
}
export type BankSync = ReturnType<typeof useBankSync>;

const reasons = (files: { file: string | null; errors: string[] }[]) => files.map((f) => `${f.file ?? "a file"}: ${f.errors[0] ?? "not a batch"}`).join("; ");
const feedName = (u: SyncState["unlinked"][number]) => [u.institution, u.name].filter(Boolean).join(" ") || "an account";

/** When a run began, as a time of day, with the day as well when that is not today. */
function began(since: string): string {
  const at = new Date(since);
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === new Date().toDateString() ? time : `${time} on ${at.toLocaleDateString([], { day: "numeric", month: "short" })}`;
}
/** Longer than a sync takes by a wide margin. Past this the notice says what to do about it. */
const LONG_RUN_MS = 5 * 60_000;

/** What the last run did, in counts. */
function ranLine(r: Extract<SyncRun, { applied: true }>): string {
  if (r.batches === 0 && r.refused.length === 0) return r.already_applied ? "Bank sync: those batches had been applied before. Nothing new." : "Bank sync found nothing to apply.";
  const parts = [
    `${plural(r.transactions.added, "transaction")} added`,
    r.transactions.already_here ? `${r.transactions.already_here} already here` : null,
    r.balances.written ? `${plural(r.balances.written, "balance")} updated` : null,
    r.holdings.written + r.holdings.closed ? `${plural(r.holdings.written + r.holdings.closed, "holding")} updated` : null,
  ].filter(Boolean).join(", ");
  return `Bank sync applied ${plural(r.batches, "batch", "batches")}: ${parts}.`;
}

/**
 * The notices at the top of the page: batches ready with a button to apply them, what the last
 * run did, and anything waiting on a person. Counts only; no amount appears here.
 */
export function SyncBanner({ sync, onOpen }: { sync: BankSync; onOpen: () => void }) {
  const { state, last, busy, error } = sync;
  if (!state) return null;
  const { pending } = state;
  const ran = last && last.applied ? last : null;
  const refused = ran?.refused.length ? ran.refused : pending.rejected.length ? [] : state.refused;
  const running = busy ? null : state.running;
  if (!running && !pending.batches && !pending.rejected.length && !ran && !state.unlinked.length && !state.reviews.length && !refused.length && !error) return null;
  return (
    <div className="sync-notices" role="status">
      {running && (
        <div className={Date.now() - Date.parse(running.since) > LONG_RUN_MS ? "notice warn" : "notice"}>
          {Date.now() - Date.parse(running.since) > LONG_RUN_MS && <WarnIcon />}
          <span><b>A bank sync is running</b>, started {began(running.since)}. Nothing else can sync until it ends.
            {Date.now() - Date.parse(running.since) > LONG_RUN_MS && <> That is longer than a sync takes. It is <code>fin sync</code> in a terminal or another copy of this app; stopping it lets go of the inbox.</>}</span>
        </div>
      )}
      {pending.batches > 0 && (
        <div className="notice">
          <span><b>{plural(pending.batches, "new batch", "new batches")} ready</b> ({plural(pending.accounts, "account")}, {plural(pending.transactions, "transaction")}) from bank sync.</span>
          <button type="button" className="btn small primary" disabled={busy || !!running} onClick={sync.apply}>{busy ? "Syncing…" : "Sync now"}</button>
        </div>
      )}
      {pending.rejected.length > 0 && (
        <div className="notice warn"><WarnIcon />
          <span><b>{plural(pending.rejected.length, "file")} in the inbox can't be read as a batch</b> and won't be applied. {reasons(pending.rejected)}</span>
          {pending.batches === 0 && <button type="button" className="btn small" disabled={busy || !!running} onClick={sync.apply}>Set aside</button>}
        </div>
      )}
      {error && <div className="notice warn"><WarnIcon /><span><b>Bank sync didn't run.</b> {error}</span></div>}
      {ran && (
        <div className="notice">
          <span>{ranLine(ran)}{ran.to_review > 0 && <> {plural(ran.to_review, "transaction")} put up for review; nothing was changed or removed.</>}</span>
          <span className="stub-actions">
            {ran.to_review > 0 && <button type="button" className="btn small" onClick={onOpen}>Review</button>}
            <button type="button" className="btn small quiet" onClick={sync.clearLast}>OK</button>
          </span>
        </div>
      )}
      {refused.length > 0 && (
        <div className="notice warn"><WarnIcon />
          <span><b>{plural(refused.length, "batch was", "batches were")} refused</b> and set aside in the inbox's failed folder; nothing from {refused.length === 1 ? "it" : "them"} was applied. {reasons(refused)}</span>
        </div>
      )}
      {state.unlinked.length > 0 && (
        <div className="notice">
          <span><b>{state.unlinked.length === 1 ? "New account found" : `${state.unlinked.length} new accounts found`} in the bank feed:</b> {state.unlinked.map(feedName).join(", ")}. Nothing is stored for {state.unlinked.length === 1 ? "it" : "them"} until {state.unlinked.length === 1 ? "it is" : "they are"} linked.</span>
          <button type="button" className="btn small primary" onClick={onOpen}>Link or forget {state.unlinked.length === 1 ? "it" : "them"}</button>
        </div>
      )}
      {state.reviews.length > 0 && !(ran && ran.to_review > 0) && (
        <div className="notice">
          <span><b>{plural(state.reviews.length, "transaction")} to review</b> from bank sync.</span>
          <button type="button" className="btn small" onClick={onOpen}>Review</button>
        </div>
      )}
    </div>
  );
}

/** One feed account with no account here: tie it to one that exists, make one for it, or take it off the list if it is no longer used. */
function LinkAccount({ u, d, sync, onForgot }: { u: SyncState["unlinked"][number]; d: Overview; sync: BankSync; onForgot: () => void }) {
  const NEW = "new";
  const [to, setTo] = useState(String(u.candidates.find((c) => c.institution && c.institution === u.institution)?.id ?? NEW));
  const owners = ownersFor(d, u.suggested_type);
  // With more than one possible owner nothing is chosen for you; one person alone needs no asking.
  const mustChoose = owners.length > 1;
  const [owner, setOwner] = useState(mustChoose ? "" : (owners[0] ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [linking, setLinking] = useState(false);
  // Answered with "Keep it": the keyboard goes back to the button that asked.
  const [kept, setKept] = useState(false);
  const question = useId(), linkQuestion = useId();
  const linkTo = to === NEW ? `a new ${label(u.suggested_type).toLowerCase()} account` : u.candidates.find((c) => String(c.id) === to)?.name ?? "that account";
  const forget = () => {
    setBusy(true);
    setError(null);
    sync.change({ forget: { source: u.source, source_account_id: u.source_account_id }, confirmed: true }).then(onForgot, (err: Error) => { setError(err.message); setBusy(false); });
  };
  const link = () => {
    setBusy(true);
    setError(null);
    const which = to === NEW ? { new_account: { ...(owner && { owner }) } } : { account_id: Number(to) };
    sync.change({ link: { source: u.source, source_account_id: u.source_account_id, ...which }, confirmed: true }).catch((err: Error) => { setError(err.message); setBusy(false); setLinking(false); });
  };
  return (
    <div className="sync-item">
      <p><b>{feedName(u)}</b> <small>{u.kind} · from {u.source}</small></p>
      {linking ? (
        <div className="sync-ask" role="alertdialog" aria-labelledby={linkQuestion}>
          <p id={linkQuestion}>Link {feedName(u)} to {linkTo}? Bank sync then adds what the feed has for it, from the batches already applied as well.</p>
          <button type="button" className="btn small" autoFocus disabled={busy} onClick={() => setLinking(false)}>Not now</button>
          <button type="button" className="btn small primary" disabled={busy} onClick={link}>{busy ? "Linking…" : "Link it"}</button>
        </div>
      ) : asking ? (
        <div className="sync-ask" role="alertdialog" aria-labelledby={question}>
          <p id={question}>Forget this old feed account? Its transactions stay.</p>
          <button type="button" className="btn small" autoFocus disabled={busy} onClick={() => { setAsking(false); setKept(true); setError(null); }}>Keep it</button>
          <button type="button" className="btn small danger" disabled={busy} onClick={forget}>{busy ? "Forgetting…" : "Forget it"}</button>
        </div>
      ) : (
        <div className="field-row">
          <Field label="Link to">
            <select value={to} onChange={(e) => setTo(e.target.value)}>
              {u.candidates.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              <option value={NEW}>A new account ({label(u.suggested_type).toLowerCase()})</option>
            </select>
          </Field>
          {to === NEW && mustChoose && (
            <Field label="Whose is it">
              <select value={owner} onChange={(e) => setOwner(e.target.value)} required>
                <option value="" disabled>Choose…</option>
                {owners.map((o) => <option key={o} value={o}>{ownerLabel(o)}</option>)}
              </select>
            </Field>
          )}
          <span className="stub-actions">
            <button type="button" className="btn small primary" disabled={busy || (to === NEW && mustChoose && !owner)} onClick={() => setLinking(true)}>Link</button>
            <button type="button" className="btn small quiet" autoFocus={kept} disabled={busy} onClick={() => setAsking(true)}>Forget<span className="sr"> {feedName(u)}</span></button>
          </span>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  );
}

/** Everything about bank sync in one place: the setting, what is waiting, new accounts, reviews. */
export function SyncSheet({ sync, d, onClose }: { sync: BankSync; d: Overview; onClose: () => void }) {
  const { state, busy } = sync;
  const [error, setError] = useState<string | null>(null);
  const [forgot, setForgot] = useState<{ name: string } | null>(null); // an object, so that two of one name are two answers
  // How sync runs is asked about before it is changed.
  const [askingMode, setAskingMode] = useState<SyncState["mode"] | null>(null);
  const modeQuestion = useId();
  const note = useRef<HTMLDivElement>(null);
  // The row that was answered is about to go, so the keyboard moves to what came of it.
  useEffect(() => { if (forgot) note.current?.focus(); }, [forgot]);
  if (!state) return null;
  const change = (body: unknown) => { setError(null); sync.change(body).catch((err: Error) => setError(err.message)); };
  const { pending } = state;
  const MODES = { manual: "only when you press Sync now", on_open: "automatically, each time Hearth opens and whenever a batch arrives while it is open" };
  return (
    <Sheet wide title="Bank sync" onClose={onClose}>
      <div className="form">
        <fieldset className="choices">
          <legend>When new batches arrive</legend>
          <label className="check"><input type="radio" name="sync-mode" checked={(askingMode ?? state.mode) === "manual"} onChange={() => setAskingMode("manual")} /> <span><b>Ask me first</b> — show what is waiting and apply it when I press Sync now.</span></label>
          <label className="check"><input type="radio" name="sync-mode" checked={(askingMode ?? state.mode) === "on_open"} onChange={() => setAskingMode("on_open")} /> <span><b>Apply automatically</b> — apply whatever is waiting each time Hearth opens, and whatever arrives while it is open.</span></label>
          {askingMode && askingMode !== state.mode && (
            <div className="sync-ask" role="alertdialog" aria-labelledby={modeQuestion}>
              <p id={modeQuestion}>Apply new batches {MODES[askingMode]}?</p>
              <button type="button" className="btn small" autoFocus onClick={() => setAskingMode(null)}>Keep it as it is</button>
              <button type="button" className="btn small primary" onClick={() => { setAskingMode(null); change({ mode: askingMode, confirmed: true }); }}>Change it</button>
            </div>
          )}
          <p className="muted sheet-note">Either way a sync only adds. A transaction the feed has changed or no longer lists is put up for review below and is never overwritten or removed.</p>
        </fieldset>

        <section>
          <h3>Waiting in the inbox</h3>
          {state.running && !busy && <p className="muted">A bank sync is running, started {began(state.running.since)}. Nothing else can sync until it ends.</p>}
          {pending.batches === 0 && pending.rejected.length === 0
            ? <p className="muted">Nothing is waiting.{state.last_applied_at && ` Last applied ${dayMonthYear(state.last_applied_at.slice(0, 10))}.`}</p>
            : (
              <div className="notice">
                <span>{plural(pending.batches, "batch", "batches")} ready: {plural(pending.accounts, "account")}, {plural(pending.transactions, "transaction")}, {plural(pending.balances, "balance")}, {plural(pending.holdings, "holding")}.
                  {pending.rejected.length > 0 && ` ${plural(pending.rejected.length, "file")} can't be read and will be set aside: ${reasons(pending.rejected)}`}</span>
                <button type="button" className="btn small primary" disabled={busy || !!state.running} onClick={sync.apply}>{busy ? "Syncing…" : "Sync now"}</button>
              </div>
            )}
          {sync.error && <p className="form-error" role="alert">{sync.error}</p>}
        </section>

        <div role="status" ref={note} tabIndex={-1} hidden={!forgot}>{forgot && <p className="notice">Forgot {forgot.name}. If a new batch mentions it, it comes back here.</p>}</div>
        {state.unlinked.length > 0 && (
          <section>
            <h3>New accounts in the feed</h3>
            <p className="muted sheet-note">The feed sent these, and nothing is stored for one until it is linked. Linking goes back over the batches already applied for what they held for it. Forget one that is no longer used, such as the old side of a connection that was replaced.</p>
            {state.unlinked.map((u) => <LinkAccount key={`${u.source}|${u.source_account_id}`} u={u} d={d} sync={sync} onForgot={() => setForgot({ name: feedName(u) })} />)}
          </section>
        )}

        {state.reviews.length > 0 && (
          <section>
            <h3>To review</h3>
            <p className="muted sheet-note">Each of these is here as it was first recorded. Keeping it as it is settles the question; nothing is deleted either way.</p>
            {state.reviews.map((r) => (
              <div className="sync-item" key={r.id}>
                <p><b>{r.description}</b> <small>{dayMonthYear(r.posted_on)} · {r.account} · {moneySigned(r.amount_cents)}</small></p>
                <p className="muted">
                  {r.kind === "not_seen" ? "The feed's latest full listing for these days no longer includes it. It may have been reversed, or re-issued under another id."
                    : r.feed ? `The feed now reports it as ${dayMonthYear(r.feed.posted_on)} · ${moneySigned(r.feed.amount_cents)} · ${r.feed.description}.` : "The feed now reports it differently."}
                </p>
                <span className="stub-actions"><button type="button" className="btn small" onClick={() => change({ dismiss: r.id })}>Keep it as it is</button></span>
              </div>
            ))}
          </section>
        )}

        {state.refused.length > 0 && (
          <section>
            <h3>Refused since the last sync</h3>
            {state.refused.map((f, i) => <p key={i} className="muted"><b>{f.file ?? "A file"}</b>: {f.errors.join(" ")} It is in the inbox's failed folder, with the reasons beside it.</p>)}
          </section>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="actions"><button type="button" className="btn quiet" onClick={onClose}>Done</button></div>
      </div>
    </Sheet>
  );
}
