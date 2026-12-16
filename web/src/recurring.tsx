// The Recurring list on Spending: what the household has said renews, in two sections, with what Hearth suggests for it.
// Nothing goes on the list, changes or comes off it but by a press here, and each press can be gone back on where that
// means something. The list is as it is today whatever month is on show.
import { Fragment, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toCents } from "../../src/money.ts";
import { send, type Overview, type RenewalChange, type RenewalItem, type Renewals, type RenewalSuggestion } from "./api.ts";
import { dayMonth, dayMonthYear, listed, money, moneyAuto, moneyExact, monthName, plural, whose } from "./format.ts";
import { GroupIcon, groupOf } from "./icons/GroupIcon.tsx";
import { SettledNote, sentence, useSettling, type Said } from "./needs.tsx";
import { transactionsHref } from "./route.ts";
import { ConfirmSheet, Field, Sheet, ownerLabel } from "./setup.tsx";
import { Empty, Folding, Panel, Row, Rows } from "./views.tsx";

type Section = RenewalItem["section"];
const SECTION_NAMES: Record<Section, string> = { bill: "Bills", subscription: "Subscriptions" };
const PER = { weekly: "a week", monthly: "a month", yearly: "a year" } as const;

/** The list for whoever's view it is, read again whenever the page's own figures are. Null until it is here, or if it could not be read. */
export function useRenewals(d: Overview): { list: Renewals | null; failed: boolean; again: () => void } {
  const [list, setList] = useState<Renewals | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`api/recurring${d.viewing ? `?who=${encodeURIComponent(d.viewing)}` : ""}`, { signal: controller.signal })
      .then((res) => { if (!res.ok) throw new Error(); return res.json() as Promise<Renewals>; })
      .then((read) => { setList(read); setFailed(false); }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [d, tries]);
  // Somebody else's list is not shown while the one asked for is on its way.
  return { list: list?.viewing === d.viewing ? list : null, failed, again: () => setTries((n) => n + 1) };
}

/** A day, with its year when it is far enough off for that to be in doubt: most of a year, either way. */
const onDay = (date: string, today: string) => (Math.abs(Date.parse(date) - Date.parse(today)) < 300 * 86_400_000 ? dayMonth(date) : dayMonthYear(date));
const change = (action: string, fields: object) => send<RenewalChange>("POST", "api/recurring", { action, ...fields });

// ── One item ─────────────────────────────────────────────────────────────────

/** Opens the form on an item, with the keyboard on its "Mark as cancelled" when that is what was asked for. */
type OpenItem = (i: RenewalItem, at?: "cancel") => void;

/** What is known of an item besides its name and price, in the order it is wanted: how often, when next, whose, and paid from where. */
function about(i: RenewalItem, d: Overview, today: string): string {
  const when = i.status === "cancelled" ? `cancelled ${onDay(i.cancelled_on!, today)}`
    : i.status === "paused" ? "not counted while it is paused"
    : i.next_charge_on === null ? "no date yet"
    : i.not_seen_since ? `expected ${onDay(i.not_seen_since, today)}`
    : i.next_charge_on < today ? `expected ${onDay(i.next_charge_on, today)}`
    : `next ${onDay(i.next_charge_on, today)}`;
  return [i.cadence !== "monthly" && i.cadence, when, whose(d.people, i.owner), i.account?.name].filter(Boolean).join(" · ");
}
const STATUS_TAGS = { active: null, paused: "paused", cancelled: "cancelled" } as const;

const ItemRow = ({ i, d, today, onOpen }: { i: RenewalItem; d: Overview; today: string; onOpen: (i: RenewalItem) => void }) => {
  const tag = STATUS_TAGS[i.status] ?? (i.not_seen_since && "not seen yet");
  return (
    <Row icon={<GroupIcon name={groupOf(i.category, i.section)} />} onClick={() => onOpen(i)} name={<>{i.name}{tag && <i className="tag">{tag}</i>}</>} sub={about(i, d, today)}
      value={<>{moneyAuto(i.amount_cents)}{i.cadence !== "monthly" && <small>{PER[i.cadence]}, about {moneyAuto(i.monthly_cents)} a month</small>}</>} />
  );
};

/** Goes by the new price of an item from now on, or leaves it at the old one. `button` is the one that was pressed, by its id. */
export function settlePrice(at: ReturnType<typeof useSettling>, i: RenewalItem, action: "accept_price" | "keep_price", button: string) {
  const { was_cents, now_cents } = i.price!;
  const [text, back] = action === "accept_price" ? [`${i.name} is ${moneyAuto(now_cents)} from now on.`, { amount_cents: was_cents }] : [`${i.name} stays at ${moneyAuto(was_cents)}.`, {}];
  void at.run(button, () => change(action, { id: i.id, amount_cents: now_cents }), () => ({
    text, undo: () => void at.run(at.undoId, () => change("undo", { id: i.id, of: action, ...back }), () => ({ text: "Undone." })),
  }));
}

/** Under an item whose latest charge was another price: what it was and is now, and which of the two to go by. */
function PriceNote({ i, at }: { i: RenewalItem; at: ReturnType<typeof useSettling> }) {
  const { was_cents, now_cents } = i.price!;
  const [yes, no] = [`accept_price-${i.id}`, `keep_price-${i.id}`];
  return (
    <div className="renewal-note">
      <p>{now_cents > was_cents ? "Price went up: was " : "Was "}<span className="num">{moneyAuto(was_cents)}</span>, now <b className="num">{moneyAuto(now_cents)}</b></p>
      <div className="look-actions">
        <button type="button" id={yes} className="btn small" disabled={at.busy !== null} onClick={() => settlePrice(at, i, "accept_price", yes)}>Accept new price<span className="sr">: {i.name}</span></button>
        <button type="button" id={no} className="btn small quiet" disabled={at.busy !== null} onClick={() => settlePrice(at, i, "keep_price", no)}>Keep old price<span className="sr">: {i.name}</span></button>
      </div>
    </div>
  );
}

/** Under a subscription that may have been forgotten. A question, and nothing about the item changes by it. */
function NudgeNote({ i, at, onCancel }: { i: RenewalItem; at: ReturnType<typeof useSettling>; onCancel: () => void }) {
  const { kinds, months, same_as } = i.nudge!;
  const why = [kinds.includes("unused") && `charging for ${plural(months, "month")}`, kinds.includes("duplicate") && `same category as ${listed(same_as, 2)}`].filter(Boolean).join(", and ");
  const answer = (action: "nudge_still_using" | "nudge_snooze", text: string) => void at.run(`${action}-${i.id}`, () => change(action, { id: i.id, kinds }), () => ({
    text, undo: () => void at.run(at.undoId, () => change("undo", { id: i.id, of: "nudge", kinds }), () => ({ text: "Undone." })),
  }));
  return (
    <div className="renewal-note">
      <p><b>Still using this?</b> {why.charAt(0).toUpperCase() + why.slice(1)}.</p>
      <div className="look-actions">
        <button type="button" id={`nudge_still_using-${i.id}`} className="btn small" disabled={at.busy !== null} onClick={() => answer("nudge_still_using", `Good. Hearth won't ask about ${i.name} again.`)}>Still using it<span className="sr">: {i.name}</span></button>
        <button type="button" id={`nudge_snooze-${i.id}`} className="btn small quiet" disabled={at.busy !== null} onClick={() => answer("nudge_snooze", `Hearth will leave ${i.name} for three months.`)}>Snooze<span className="sr">: {i.name}</span></button>
        <button type="button" className="btn small quiet" disabled={at.busy !== null} onClick={onCancel}>Cancel<span className="sr">: {i.name}</span></button>
      </div>
    </div>
  );
}

/** How many subscriptions are asked about at a time: the dearest first, and the next once one has been answered. */
const NUDGES_SHOWN = 3;

/**
 * A section's items, soonest due first, with those that are paused or cancelled folded away under them. What there is to ask about an
 * item is under its line.
 */
function ItemList({ items, id, what, d, today, at, onOpen }: { items: RenewalItem[]; id: string; what: string; d: Overview; today: string; at: ReturnType<typeof useSettling>; onOpen: OpenItem }) {
  const nudged = items.filter((i) => i.nudge).sort((a, b) => b.yearly_cents - a.yearly_cents).slice(0, NUDGES_SHOWN);
  const rows = (some: RenewalItem[]) => (
    <Rows>
      {some.map((i) => (
        <Fragment key={i.id}>
          <ItemRow i={i} d={d} today={today} onOpen={onOpen} />
          {i.price && <PriceNote i={i} at={at} />}
          {nudged.includes(i) && <NudgeNote i={i} at={at} onCancel={() => onOpen(i, "cancel")} />}
        </Fragment>
      ))}
    </Rows>
  );
  const active = items.filter((i) => i.status === "active");
  const rest = items.filter((i) => i.status !== "active");
  const of = (status: RenewalItem["status"]) => rest.filter((i) => i.status === status).length;
  return (
    <div className="renewals">
      {active.length > 0 && <Folding items={active} shown={8} id={id} what={what}>{rows}</Folding>}
      {rest.length > 0 && (
        <details className="more">
          <summary>{[of("paused") > 0 && `${of("paused")} paused`, of("cancelled") > 0 && `${of("cancelled")} cancelled`].filter(Boolean).join(", ")}<span className="sr"> {what}</span></summary>
          {rows(rest)}
        </details>
      )}
    </div>
  );
}

// ── Suggestions ──────────────────────────────────────────────────────────────

const WHY = (s: RenewalSuggestion) =>
  s.why === "yearly" ? `charged ${plural(s.seen, "time")}, a year apart` : s.why === "seen_twice" ? "the same amount two months running" : `charged in ${plural(s.seen, "month")}`;

function Suggestions({ list, d, at }: { list: Renewals; d: Overview; at: ReturnType<typeof useSettling> }) {
  const answer = (s: RenewalSuggestion, action: "confirm" | "dismiss", button: string) => void at.run(button, () => change(action, { merchant: s.merchant }), ({ id }) => ({
    text: action === "confirm" ? `${s.name} is on the list, under ${SECTION_NAMES[s.section]}.` : `${s.name} won't be suggested again.`,
    undo: () => void at.run(at.undoId, () => change("undo", { id, of: action }), () => ({ text: `Undone. ${s.name} is a suggestion again.` })),
  }));
  return (
    <section className="renewal-asks" aria-labelledby="renewal-asks">
      <h3 id="renewal-asks" className="first">Hearth thinks these renew</h3>
      <Folding items={list.suggestions} shown={4} id="renewal-suggestions" what="suggestions">{(shown) => (
        <ul>
          {shown.map((s) => {
            const [yes, no] = [`renewal-yes-${s.merchant}`, `renewal-no-${s.merchant}`];
            return (
              <li key={s.merchant}>
                <div className="iconed">
                  <GroupIcon name={groupOf(s.category, s.section)} />
                  <b>{s.name}</b> <span className="num">{moneyAuto(s.amount_cents)} {PER[s.cadence]}</span>
                  <p>{s.section === "bill" ? "A bill" : "A subscription"}: {WHY(s)}. {[`Next ${onDay(s.next_charge_on, list.as_of)}`, whose(d.people, s.owner), s.account.name].filter(Boolean).join(" · ")}</p>
                </div>
                <div className="look-actions">
                  <button type="button" id={yes} className="btn small primary" disabled={at.busy !== null} onClick={() => answer(s, "confirm", yes)}>{at.busy === yes ? "Adding…" : "Confirm"}<span className="sr">: {s.name}</span></button>
                  <button type="button" id={no} className="btn small" disabled={at.busy !== null} onClick={() => answer(s, "dismiss", no)}>Not recurring<span className="sr">: {s.name}</span></button>
                </div>
              </li>
            );
          })}
        </ul>
      )}</Folding>
    </section>
  );
}

// ── The form ─────────────────────────────────────────────────────────────────

/** What the form is open on: an item, or null for one to add. `at` is where the keyboard starts, if it was opened for that. */
export interface RenewalTarget { item: RenewalItem | null; at?: "cancel" }

/**
 * Adds an item, or changes one that is there. Only what was changed is sent. What is done to an item as a whole (moving it,
 * pausing it, taking it off) is a button of its own, and is done at once.
 */
export function RenewalSheet({ target, list, d, onClose, onDone }: { target: RenewalTarget; list: Renewals; d: Overview; onClose: () => void; onDone: (said: Said & { back?: () => Promise<unknown> }) => void }) {
  const { item } = target;
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (target.at === "cancel") cancel.current?.focus(); }, []);
  const was = {
    name: item?.name ?? "", section: item?.section ?? "", amount: item ? (item.amount_cents / 100).toFixed(2) : "", cadence: item?.cadence ?? "monthly",
    next: item?.next_charge_on ?? "", account: item?.account ? String(item.account.id) : "", owner: item?.owner_set ? item.owner ?? "" : "", category: item?.category ?? "",
  };
  const [form, setForm] = useState(was);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const listId = useId();
  const set = (key: keyof typeof was) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const changed = (Object.keys(was) as (keyof typeof was)[]).filter((key) => form[key].trim() !== was[key]);

  const submitting = (request: () => Promise<RenewalChange>, then: (answer: RenewalChange) => Parameters<typeof onDone>[0]) => {
    setBusy(true);
    setError(null);
    request().then((answer) => onDone(then(answer)), (err: unknown) => { setError(sentence(err)); setBusy(false); });
  };
  /** What was typed into these fields, as the server takes it. */
  const fields = (values: typeof was, keys: (keyof typeof was)[]) => Object.assign({}, ...keys.map((key) => {
    const value = values[key].trim();
    if (key === "amount") return { amount_cents: toCents(value) };
    if (key === "next") return { next_charge_on: value || null };
    if (key === "account") return { account_id: value ? Number(value) : null };
    if (key === "section") return value ? { section: value } : {};
    return { [key]: key === "name" || key === "cadence" ? value : value || null };
  })) as Record<string, unknown>;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    let sent: Record<string, unknown>;
    try {
      sent = fields(form, item ? changed : Object.keys(was) as (keyof typeof was)[]);
    } catch {
      return setError("That amount isn't a number. Type it like 12.99.");
    }
    if (!item) return submitting(() => change("add", sent), ({ id, item: added }) => ({
      text: `${added!.name} is on the list, under ${SECTION_NAMES[added!.section]}.`, back: () => change("remove", { id }),
    }));
    if (changed.length === 0) return onClose();
    // Another rhythm moves the next day along with it, so going back on one puts back both.
    const before = changed.includes("cadence") && !changed.includes("next") ? [...changed, "next" as const] : changed;
    submitting(() => change("edit", { id: item.id, ...sent }), ({ item: now }) => ({ text: `${now!.name} is changed.`, back: () => change("edit", { id: item.id, ...fields(was, before) }) }));
  };

  const other: Section = item?.section === "bill" ? "subscription" : "bill";
  const act = (action: string, rest: object, text: string, back?: [string, object]) => submitting(() => change(action, { id: item!.id, ...rest }), () => ({ text, back: back && (() => change(back[0], { id: item!.id, ...back[1] })) }));
  const account = list.accounts.find((a) => String(a.id) === form.account);
  // An account that is closed since stays selectable, so opening the form never changes it by itself.
  const accounts = item?.account && !list.accounts.some((a) => a.id === item.account!.id) ? [...list.accounts, { ...item.account, owner: "" }] : list.accounts;
  const owners = d.people.length > 1 ? [...new Set([...d.people.map((p) => p.name), "joint", ...(was.owner ? [was.owner] : [])])] : [];
  // The charges are looked for where they are: a person's view of Transactions leaves out what is paid from a joint account.
  const seen = item?.last_charge;
  const charges = item?.merchant && seen && transactionsHref(seen.posted_on.slice(0, 7), d.viewing && list.accounts.find((a) => a.id === item.account?.id)?.owner === d.viewing ? d.viewing : null, { q: item.merchant });

  return (
    <Sheet title={item ? item.name : "Add recurring item"} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        {item && <p className="muted sheet-note">{seen ? <>Last charged {moneyExact(seen.amount_cents)} on {onDay(seen.posted_on, list.as_of)}. {charges && <a className="link" href={charges}>See these charges</a>}</> : "No charge for it is on record yet."}</p>}
        <Field label="Name"><input value={form.name} onChange={set("name")} maxLength={60} required autoFocus={!item} autoComplete="off" /></Field>
        <div className="field-row">
          <Field label="Amount"><input value={form.amount} onChange={set("amount")} inputMode="decimal" placeholder="0.00" required autoComplete="off" /></Field>
          <Field label="Charged"><select value={form.cadence} onChange={set("cadence")}><option value="monthly">Every month</option><option value="yearly">Every year</option><option value="weekly">Every week</option></select></Field>
        </div>
        <div className="field-row">
          <Field label="Next charge"><input type="date" value={form.next} onChange={set("next")} /></Field>
          <Field label="Paid from"><select value={form.account} onChange={set("account")}><option value="">Not set</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
        </div>
        {(!item || owners.length > 0) && (
          <div className="field-row">
            {!item && <Field label="Section"><select value={form.section} onChange={set("section")}><option value="">Let Hearth choose</option><option value="bill">Bills</option><option value="subscription">Subscriptions</option></select></Field>}
            {owners.length > 0 && <Field label="Whose is it"><select value={form.owner} onChange={set("owner")}><option value="">Follow the account{account?.owner ? ` (${ownerLabel(account.owner)})` : ""}</option>{owners.map((o) => <option key={o} value={o}>{ownerLabel(o)}</option>)}</select></Field>}
          </div>
        )}
        <Field label="Category">
          <input value={form.category} onChange={set("category")} list={listId} maxLength={40} placeholder="Not set" autoComplete="off" />
          <datalist id={listId}>{list.categories.map((c) => <option key={c} value={c} />)}</datalist>
        </Field>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="btn quiet" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>{item ? "Save" : "Add"}</button>
        </div>
      </form>
      {item && (
        <section className="renewal-does" aria-label={`What to do with ${item.name}`}>
          <div className="look-actions">
            <button type="button" className="btn small" disabled={busy || changed.length > 0} onClick={() => act("move", { section: other }, `${item.name} is under ${SECTION_NAMES[other]} now.`, ["move", { section: item.section }])}>Move to {SECTION_NAMES[other]}</button>
            {item.status === "active" && <button type="button" className="btn small" disabled={busy || changed.length > 0} onClick={() => act("pause", {}, `${item.name} is paused, and out of the totals.`, ["resume", {}])}>Pause</button>}
            {item.status === "paused" && <button type="button" className="btn small" disabled={busy || changed.length > 0} onClick={() => act("resume", {}, `${item.name} is active again.`, ["pause", {}])}>Resume</button>}
            {item.status === "cancelled"
              ? <button type="button" className="btn small" disabled={busy || changed.length > 0} onClick={() => act("uncancel", {}, `${item.name} is active again.`)}>Not cancelled after all</button>
              : <button ref={cancel} type="button" className="btn small" disabled={busy || changed.length > 0} onClick={() => act("cancel", {}, `${item.name} is marked as cancelled, and out of the totals.`, ["uncancel", { status: item.status }])}>Mark as cancelled</button>}
            <button type="button" className="btn small" disabled={busy || changed.length > 0} onClick={() => (item.origin === "manual" ? setRemoving(true) : act("remove", {}, `${item.name} is off the list, and won't be suggested again.`, ["undo", { of: "remove", status: item.status }]))}>Remove</button>
          </div>
          <p className="effect">{changed.length > 0 ? "Save or cancel what you changed above first." : "These change this list only. To stop being charged, cancel with the company itself."}</p>
        </section>
      )}
      {removing && item && (
        <ConfirmSheet title={`Remove ${item.name}?`} remove="Remove it" onClose={() => setRemoving(false)} onRemove={() => { setRemoving(false); act("remove", {}, `${item.name} is off the list.`); }}>
          It was added by hand, so removing it deletes what you entered. No transaction is changed.
        </ConfirmSheet>
      )}
    </Sheet>
  );
}

// ── The tile ─────────────────────────────────────────────────────────────────

/** Both sections with what they come to, what Hearth suggests for them, and the way to add one by hand. */
export function RecurringTile({ d, renewals, at, onOpen }: { d: Overview; renewals: ReturnType<typeof useRenewals>; at: ReturnType<typeof useSettling>; onOpen: (t: RenewalTarget) => void }) {
  const { list, failed, again } = renewals;
  const items = list ? [...list.bill.items, ...list.subscription.items] : [];
  const active = items.filter((i) => i.status === "active").length;
  const section = (kind: Section): ReactNode => {
    const { items: mine, monthly_cents } = list![kind];
    return (
      <section aria-labelledby={`renewals-${kind}-title`}>
        <h3 id={`renewals-${kind}-title`}>{SECTION_NAMES[kind]} <span className="num">{money(monthly_cents)} a month</span></h3>
        {mine.length === 0 ? <Empty>No {SECTION_NAMES[kind].toLowerCase()} on the list yet.</Empty> : <ItemList items={mine} id={`renewals-${kind}`} what={SECTION_NAMES[kind].toLowerCase()} d={d} today={list!.as_of} at={at} onOpen={(item, to) => onOpen({ item, at: to })} />}
      </section>
    );
  };
  return (
    <Panel title="Recurring" className="recurring" aside={active > 0 && plural(active, "item")}>
      <SettledNote at={at} />
      {!list ? (failed ? <p className="empty">The list could not be read. <button type="button" className="link" onClick={again}>Try again</button></p> : <Empty>Reading the list…</Empty>) : (
        <>
          {items.length > 0 && (
            <div className="split-figures">
              <div><span>Per month</span><b className="num">{money(list.totals.monthly_cents)}</b></div>
              <div><span>Per year</span><b className="num">{money(list.totals.yearly_cents)}</b></div>
            </div>
          )}
          {list.suggestions.length > 0 && <Suggestions list={list} d={d} at={at} />}
          {items.length > 0 ? <div className="renewal-sections">{section("bill")}{section("subscription")}</div>
            : list.suggestions.length > 0 ? <p className="foot">Confirm the ones that are right, and what they come to by the month and the year is added up here.</p>
            : <Empty>Nothing on the list yet. Hearth suggests a bill or subscription once it has been charged a few months running, or twice, a year apart. You can also add one by hand.</Empty>}
          <p className="home-link"><button type="button" className="btn" onClick={() => onOpen({ item: null })}>Add recurring item</button></p>
          {(d.viewing || !d.in_progress) && <p className="foot">{[d.viewing && `${d.viewing}'s own items and the joint ones.`, !d.in_progress && `This is the list as it is today, not as it was in ${monthName(d.month)}.`].filter(Boolean).join(" ")}</p>}
        </>
      )}
    </Panel>
  );
}
