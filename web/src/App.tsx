import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { send, useMonth, type Overview } from "./api.ts";
import { BackupNotice } from "./backup.tsx";
import { BudgetsView } from "./budgets-page.tsx";
import { BudgetNoteBar, BudgetsDialog, useBudgetNote } from "./budgets.tsx";
import { SyncBanner, SyncSheet, useBankSync } from "./sync.tsx";
import { dayMonth, money, monthName, monthShort, monthYear, plural, syncSilent } from "./format.ts";
import { Household, HouseholdDialog, SetupView, Welcome } from "./onboarding.tsx";
import { OverviewView } from "./overview/OverviewView.tsx";
import { PhoneNav, usePhone } from "./phone-nav.tsx";
import { AccountDialog, type SetupTarget } from "./setup.tsx";
import { PageSkeleton } from "./skeletons.tsx";
import { SpendingView } from "./spending.tsx";
import { IncomeView } from "./income.tsx";
import { NOTHING_TO_OPEN, TABS, buildRoute, chargeIn, parseRoute, tabFor, type Topic, type TxnFilters } from "./route.ts";
import { THEMES, THEME_LABEL, chooseTheme, readTheme } from "./theme.ts";
import { TransactionsView } from "./transactions.tsx";
import { AccountsView, Brand, InvestmentsView, NetWorthView, WarnIcon } from "./views.tsx";

/** Each topic as the browser tab names it. */
const TOPIC_LABEL: Record<Topic, string> = { overview: "Overview", setup: "Setup", "net-worth": "Net worth", spending: "Spending", transactions: "Transactions", budgets: "Budgets", investments: "Investments", income: "Income & tax", accounts: "Accounts" };

export function App() {
  // The address is "#topic/2026-12?who=Name" (see route.ts), so a view can be bookmarked or linked from elsewhere.
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(location.hash));
    addEventListener("hashchange", onChange);
    return () => removeEventListener("hashchange", onChange);
  }, []);
  const { data, error, loading, reload } = useMonth(route.month, route.who);
  const [setup, setSetup] = useState<SetupTarget | null>(null);
  const [household, setHousehold] = useState(false);
  const phone = usePhone();
  const sync = useBankSync(reload);
  const [syncOpen, setSyncOpen] = useState(false);
  // Open, and on which category's field if it was opened for one.
  const [budgetsOpen, setBudgetsOpen] = useState<{ at?: string } | null>(null);
  const budgetNotes = useBudgetNote(reload);
  // What an address asked to have opened: the deposit to add a stub for, and the accounts to bring up to date, the one at hand first.
  const [stubFor, setStubFor] = useState<number | null>(null);
  const [updating, setUpdating] = useState<{ ids: number[]; of: number } | null>(null);
  // Moving within the list of transactions (another month, another person) keeps what it is narrowed by; every other topic has nothing to keep.
  const address = (next: Topic, month: string | null, who: string | null, filters: TxnFilters = route.filters) => buildRoute(next, month, who, filters);
  const go = (next: Topic, month: string | null = route.month, who: string | null = route.who, filters?: TxnFilters) => { location.hash = address(next, month, who, filters); };
  // Narrowing the list rewrites the address in place: it stays something to bookmark, without a step in the history for every letter typed.
  const narrow = (filters: TxnFilters) => { history.replaceState(null, "", address("transactions", route.month, route.who, filters)); setRoute(parseRoute(location.hash)); };
  // An address that names no topic, or one that is not known, is the overview. With no balance anywhere there is nothing to look at yet, so the checklist is the front page.
  const topic: Topic | null = data ? (route.topic ?? (data.in_progress && data.accounts.every((a) => a.balance_as_of === null) ? "setup" : "overview")) : null;
  // Opens what the address asks for, once the month it names is here, and takes the asking back out of the address: it is
  // done once, and neither reloading the page nor coming back to it does it again. Opening is all it does. Balances are
  // set as of today, so accounts are only gone through in the current month.
  const { opens } = route;
  useEffect(() => {
    if (!data || loading || (!opens.stub && !opens.update.length && !opens.sync)) return;
    // Still the page before this one: what was asked for is on its way.
    if ((route.month ?? data.month) !== data.month || (route.who ?? "").toLowerCase() !== (data.viewing ?? "").toLowerCase()) return;
    if (opens.sync) setSyncOpen(true);
    if (opens.stub) setStubFor(Number(opens.stub));
    const ids = data.in_progress ? opens.update.map(Number).filter((id) => data.accounts.some((a) => a.id === id)) : [];
    if (ids.length) setUpdating({ ids, of: ids.length });
    history.replaceState(null, "", address(route.topic ?? "overview", route.month, route.who));
    setRoute((r) => ({ ...r, opens: NOTHING_TO_OPEN }));
  }, [opens, data, loading]);
  // A change that was refused, said at the top of the page until it is dismissed or the page moves on.
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => setProblem(null), [topic, route.month, route.who]);
  // The browser tab says where you are, so two tabs, a bookmark or the history can be told apart.
  const month = data?.month;
  useEffect(() => { document.title = topic && month ? `${TOPIC_LABEL[topic]} · ${monthYear(month)} · Hearth` : "Hearth"; }, [topic, month]);
  // Choosing a tab moves the keyboard to the page it opened, not left behind on the tab, and the page starts at its top.
  // A change of month or person moves nothing.
  const main = useRef<HTMLElement>(null);
  const shown = useRef<Topic | null>(null);
  useEffect(() => {
    const was = shown.current;
    shown.current = topic;
    if (!topic || was === null || topic === was) return;
    scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [topic]);
  // Someone who has since been renamed or removed: fall back to the whole household. A server that cannot be reached says nothing about who is in it.
  useEffect(() => { if (error?.kind === "http" && route.who) location.hash = address(route.topic ?? "overview", route.month, null); }, [error, route.who]);

  if (error) {
    const again = <button type="button" className="btn primary" disabled={loading} onClick={reload}>{loading ? "Trying…" : "Try again"}</button>;
    if (error.kind === "network") return <Message title="Hearth can't reach its local server" action={again}>Nothing answered on this computer. Start it with <code>pnpm api</code>, then try again.</Message>;
    // The server's own sentence, ending in one full stop. It writes only its own faults to its log, so only those point there, and only if the sentence has not already.
    const said = error.message.replace(/[.\s]+$/, "");
    return <Message title="Hearth hit a problem" action={again}>{said}.{error.logged && !/\blog\b/i.test(said) && " Details are in the server's log."}</Message>;
  }
  if (!data) return <Loading topic={route.topic ?? "overview"} />;
  if (data.people.length === 0) return <main><Household d={data} onDone={reload} /></main>;
  // One account after another: saving a balance brings up the next, and closing the dialog leaves the rest for later.
  const due = updating && data.accounts.find((a) => a.id === updating.ids[0]);
  const dialog = due ? (
    <AccountDialog key={due.id} target={{ kind: "account", account: due, view: "balance", step: updating.of > 1 ? `${updating.of - updating.ids.length + 1} of ${updating.of}` : undefined }} d={data}
      onClose={() => setUpdating(null)} onChanged={reload}
      onSaved={() => { setUpdating(updating.ids.length > 1 ? { ...updating, ids: updating.ids.slice(1) } : null); reload(); }} />
  ) : setup ? <AccountDialog target={setup} d={data} onClose={() => setSetup(null)} onChanged={reload} onSaved={() => { setSetup(null); reload(); }} />
    : household ? <HouseholdDialog d={data} onClose={() => setHousehold(false)} onSaved={() => { setHousehold(false); reload(); }} />
    : budgetsOpen ? <BudgetsDialog viewing={data.viewing} at={budgetsOpen.at} notes={budgetNotes} onTogether={() => go(topic ?? "overview", route.month, null)} onClose={() => setBudgetsOpen(null)} />
    : syncOpen && <SyncSheet sync={sync} d={data} onClose={() => setSyncOpen(false)} />;
  if (!data.viewing && data.accounts.length === 0 && data.closed_accounts.length === 0 && data.months.length <= 1) return <main><Welcome d={data} onDone={reload} /></main>;

  // Accounts are set up as of today, so the controls only appear on the current month.
  const change = (id: number, body: unknown) => { send("PATCH", `api/accounts/${id}`, body).then(reload, (err: Error) => setProblem(err.message)); };
  const accountSetup = data.in_progress ? { open: setSetup, reopen: (id: number) => change(id, { closed: false }) } : undefined;
  const setupActions = data.in_progress ? { open: setSetup, skip: (id: number, step: string) => change(id, { skip_step: step }) } : undefined;

  if (!topic) return null; // never: there is data, so there is a topic

  const monthNav = <MonthNav months={data.months} month={data.month} onPick={(month) => go(topic, month)} />;
  const names = data.people.map((p) => p.name);
  // An account chosen in the list of transactions may not be this person's, so that choice is let go with the change.
  const pickWho = (name: string | null) => go(topic, route.month, name, topic === "transactions" ? { ...route.filters, account: "" } : undefined);
  // What is on its way while the page waits: the month asked for and, when it is one person's view, whose.
  const asked = route.month ?? data.month;
  const waitingFor = `${monthName(asked)} ${asked.slice(0, 4)}${route.who ? `, ${route.who}` : ""}`;
  const asOf = data.in_progress ? `As of ${dayMonth(data.as_of)}` : `Month ended ${dayMonth(data.as_of)}`;
  const views: Record<Topic, ReactNode> = {
    overview: <OverviewView d={data} onChanged={reload} onBudgets={() => setBudgetsOpen({})} />,
    setup: <SetupView d={data} actions={setupActions} />,
    "net-worth": <NetWorthView d={data} />,
    spending: <SpendingView d={data} onChanged={reload} />,
    budgets: <BudgetsView d={data} onEdit={(at) => setBudgetsOpen({ at })} />,
    transactions: <TransactionsView d={data} filters={route.filters} marked={chargeIn(location.hash)} onFilters={narrow} />,
    investments: <InvestmentsView d={data} />,
    income: <IncomeView d={data} onChanged={reload} onError={setProblem} stubFor={stubFor} onStubOpened={() => setStubFor(null)} />,
    accounts: <AccountsView d={data} setup={accountSetup} />,
  };
  // Up to three names sit side by side as a toggle. A larger household gets a list to pick from.
  const whose = names.length > 1 && (names.length <= 3 ? <WhoToggle names={names} viewing={data.viewing} onPick={pickWho} /> : <WhoSelect names={names} viewing={data.viewing} onPick={pickWho} />);
  const tab = tabFor(topic);
  const waiting = data.home.needs.length;

  return (
    <div className="app">
      {/* The address stays the topic's, so this moves the keyboard without going anywhere. */}
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}>Skip to content</a>
      {/* Said aloud while another month or person is fetched; it is here from the start so that the change is noticed. */}
      <p className="sr" role="status">{loading ? `Loading ${waitingFor}` : ""}</p>
      <header className="top">
        <Brand href={address("overview", route.month, route.who)} />
        {!phone && (
          <nav className="tabs" aria-label="Main">
            <div className="tabs-in">
              {TABS.map((t) => (
                <a key={t.topic} href={address(t.topic, route.month, route.who)} aria-current={tab === t.topic ? "page" : undefined}>
                  <span className="tab-label">{t.label}</span>
                  {t.topic === "overview" && waiting > 0 && <><span className="tab-count num" aria-hidden="true">{waiting}</span><span className="sr">, {plural(waiting, "thing needs", "things need")} you</span></>}
                </a>
              ))}
            </div>
          </nav>
        )}
        <div className="top-tools">
          {monthNav}
          {!phone && whose}
          <Settings items={[["Household", () => setHousehold(true)], ["Budgets", () => setBudgetsOpen({})], ["Bank sync", () => setSyncOpen(true)]]} />
        </div>
      </header>
      {/* On a phone the tabs and whose money float over the foot of the page, and fold away as it is read. */}
      {phone && (
        <PhoneNav tab={tab} href={(to) => address(to, route.month, route.who)} toCheck={data.home.to_check} toggle={whose} viewing={data.viewing}
          month={data.in_progress ? null : data.month.slice(0, 4) === data.months.at(-1)!.slice(0, 4) ? monthShort(data.month) : monthYear(data.month)} />
      )}
      <main className="detail" id="main" tabIndex={-1} ref={main} aria-busy={loading}>
        {problem && (
          <div className="notice warn" role="alert"><WarnIcon />
            <span><b>That change wasn't made.</b> {problem}</span>
            <button type="button" className="btn small quiet" onClick={() => setProblem(null)}>Dismiss</button>
          </div>
        )}
        <SyncBanner sync={sync} onOpen={() => setSyncOpen(true)} />
        {data.viewing && (
          <p className="asof viewing">
            Only what is in {data.viewing}'s name.
            {data.joint_left_out && ` ${plural(data.joint_left_out.accounts, "joint account")} worth ${money(data.joint_left_out.net_worth_cents)} ${data.joint_left_out.accounts === 1 ? "is" : "are"} left out; see Together.`}
            {` ${NOT_A_PERMISSION}`}
          </p>
        )}
        {views[topic]}
      </main>
      <footer className="foot-notes">
        <p className="asof">{asOf}</p>
        {data.sync && <SyncNote sync={data.sync} onOpen={() => setSyncOpen(true)} />}
        {/* At the foot, so that arriving after the page moves nothing anyone is about to press. */}
        <BackupNotice />
      </footer>
      {/* What was just changed, and the way back, over the foot of the page wherever it is scrolled to. The dialog has its own while it is open. */}
      {!budgetsOpen && <BudgetNoteBar notes={budgetNotes} floating />}
      {dialog}
    </div>
  );
}

/** The first load: the shape of the page the address names, with nothing in it yet. */
function Loading({ topic }: { topic: Topic }) {
  return (
    <div className="app">
      <header className="top"><Brand /></header>
      <main className="detail" aria-busy="true">
        <PageSkeleton topic={topic} />
        <p className="sr" role="status">Loading your finances</p>
      </main>
    </div>
  );
}

function Message({ title, action, children }: { title: string; action?: ReactNode; children?: ReactNode }) {
  return <main><div className="message" role="alert"><h1>{title}</h1>{children && <p>{children}</p>}{action && <div>{action}</div>}</div></main>;
}

/** Back and forward through the months on record. */
function MonthNav({ months, month, onPick }: { months: string[]; month: string; onPick: (month: string) => void }) {
  const i = months.indexOf(month);
  return (
    <nav className="month" aria-label="Month">
      <button type="button" disabled={i <= 0} onClick={() => onPick(months[i - 1]!)} aria-label="Previous month">‹</button>
      <span>{monthYear(month)}</span>
      <button type="button" disabled={i < 0 || i >= months.length - 1} onClick={() => onPick(months[i + 1]!)} aria-label="Next month">›</button>
    </nav>
  );
}

/** Said of the switch wherever it is explained: it hides nothing from anyone. */
const NOT_A_PERMISSION = "The person switch changes what is shown. It isn't a permission: everyone who can open Hearth can see and change everything.";

/** Whose money to show: everyone's together, or what is in one person's name. */
function WhoToggle({ names, viewing, onPick }: { names: string[]; viewing: string | null; onPick: (name: string | null) => void }) {
  return (
    <div className="seg who" role="group" aria-label="Whose money to show" aria-description={NOT_A_PERMISSION} title={NOT_A_PERMISSION}>
      {[null, ...names].map((name) => (
        <button key={name ?? ""} type="button" aria-pressed={viewing === name} onClick={() => onPick(name)}>{name ?? "Together"}</button>
      ))}
    </div>
  );
}

/** The same choice for more names than sit side by side. */
function WhoSelect({ names, viewing, onPick }: { names: string[]; viewing: string | null; onPick: (name: string | null) => void }) {
  return (
    <select className="who-select" aria-label="Whose money to show" aria-description={NOT_A_PERMISSION} title={NOT_A_PERMISSION} value={viewing ?? ""} onChange={(e) => onPick(e.target.value || null)}>
      <option value="">Together</option>
      {names.map((name) => <option key={name} value={name}>{name}</option>)}
    </select>
  );
}

/**
 * The things set once and seldom changed, behind one button. It closes when something is chosen, on Escape, and when
 * the pointer or keyboard goes elsewhere. The theme is the exception: it changes under the open menu, so it can be compared.
 */
function Settings({ items }: { items: [string, () => void][] }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [theme, setTheme] = useState(readTheme);
  const themeTitle = useId();
  useEffect(() => {
    const menu = ref.current!;
    const outside = (e: Event) => { if (menu.open && !menu.contains(e.target as Node)) menu.open = false; };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !menu.open) return;
      menu.open = false;
      menu.querySelector("summary")!.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    menu.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("focusin", outside); menu.removeEventListener("keydown", escape); };
  }, []);
  return (
    <details className="menu" ref={ref}>
      <summary aria-label="Settings" title="Settings">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
        </svg>
      </summary>
      <div className="menu-items">
        {items.map(([name, open]) => <button key={name} type="button" onClick={() => {
          // The button that opened the menu takes the keyboard back, so that what this opens can return it there when it closes.
          ref.current!.open = false;
          ref.current!.querySelector("summary")!.focus();
          open();
        }}>{name}</button>)}
        {/* Kept in this browser only; Auto follows the system. */}
        <div className="menu-group" role="group" aria-labelledby={themeTitle}>
          <span id={themeTitle}>Theme</span>
          <div className="seg">
            {THEMES.map((t) => <button key={t} type="button" aria-pressed={theme === t} onClick={() => { chooseTheme(t); setTheme(t); }}>{THEME_LABEL[t]}</button>)}
          </div>
        </div>
      </div>
    </details>
  );
}

/** One line on bank sync: when it last ran, and whether anything is waiting, with the way to where it is dealt with. */
function SyncNote({ sync, onOpen }: { sync: NonNullable<Overview["sync"]>; onOpen: () => void }) {
  const waiting = sync.to_review + sync.unlinked_accounts + sync.refused_batches;
  const last = sync.last_applied_at ? new Date(`${sync.last_applied_at.replace(" ", "T")}Z`) : null;
  return (
    <p className="asof">
      {last ? `Bank sync last ran ${last.toLocaleDateString("en-US", { month: "short", day: "numeric" })}.` : "Bank sync has not run yet."}
      {last && syncSilent(sync) && " No transactions from it yet, only balances and holdings."}
      {waiting > 0 && <> {plural(waiting, "thing needs", "things need")} a look. <button type="button" className="link" onClick={onOpen}>Review in Bank sync</button></>}
    </p>
  );
}
