// The app's address: which topic, which month, whose money, and for the list of transactions
// what narrows it. "#spending/2026-12?who=Alex", "#transactions/2026-12?q=market&account=3".
// It is kept apart from the views, with nothing of the page in it (no React, no document, no
// window), so that it can be tested on its own: a string goes in and a route comes out, and back.
//
// Everything written into an address goes through URLSearchParams, which percent-encodes every
// character except letters, digits and * - . _ (a space becomes +). That is stricter than
// encodeURIComponent, which lets ! ' ( ) ~ through. So nothing typed into the search box can end
// the address early, start a second parameter, or carry markup into a link.

/** Every address the app answers to. "transactions" is reached from Spending; "net-worth" and "setup" from Overview. */
export const TOPICS = ["overview", "setup", "net-worth", "spending", "transactions", "budgets", "investments", "income", "accounts"] as const;
export type Topic = (typeof TOPICS)[number];

/** The six places in the navigation, in the order they are shown. */
export const TABS = [
  { topic: "overview", label: "Overview" },
  { topic: "spending", label: "Spending" },
  { topic: "budgets", label: "Budgets" },
  { topic: "investments", label: "Investing" },
  { topic: "income", label: "Income" },
  { topic: "accounts", label: "Accounts" },
] as const;
export type Tab = (typeof TABS)[number]["topic"];

/** The tab a topic is under: the list of transactions belongs to Spending, and net worth and setup to Overview. */
export function tabFor(topic: Topic): Tab {
  if (topic === "transactions") return "spending";
  if (topic === "net-worth" || topic === "setup") return "overview";
  return topic;
}

/** What narrows the list of transactions. All of it is in the address, so a filtered list can be bookmarked and survives a change of month. */
export interface TxnFilters { q: string; account: string; category: string }
export const NO_FILTERS: TxnFilters = { q: "", account: "", category: "" };
/** The longest search text or category taken from an address, as on the server. */
const MAX_TEXT = 100;

/**
 * Something for the page to open on arrival: the pay stub form for one deposit (on Income), accounts
 * to go through at their balance one after another (on Accounts), or Bank sync (anywhere). Opening is
 * all an address can do; whatever is opened saves nothing until its own button is pressed.
 */
export interface Opens { stub: string; update: string[]; sync: boolean }
export const NOTHING_TO_OPEN: Opens = { stub: "", update: [], sync: false };
/** The most accounts one address goes through. */
const MAX_UPDATES = 20;
const ID = /^\d{1,9}$/;

/** What an address asks for. A topic it does not name, or names wrongly, is null, and so is a month that is not a year and a month. */
export interface Route { topic: Topic | null; month: string | null; who: string | null; filters: TxnFilters; opens: Opens }

/** The part of an address after "?". Nothing empty is written. */
export function routeQuery(who: string | null, filters: Partial<TxnFilters> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries({ who, q: filters.q, account: filters.account, category: filters.category })) if (value) query.set(key, value);
  const text = query.toString();
  return text ? `?${text}` : "";
}

/** The address of a month's transactions, optionally already searched. */
export const transactionsHref = (month: string, who: string | null, filters: Partial<TxnFilters> = {}) => `#transactions/${encodeURIComponent(month)}${routeQuery(who, filters)}`;

/** What an address says the list is narrowed by. An account that is not a number is no account, and text is cut to what the server takes. */
export function readFilters(query: URLSearchParams): TxnFilters {
  const account = query.get("account") ?? "";
  return { q: (query.get("q") ?? "").slice(0, MAX_TEXT), account: ID.test(account) ? account : "", category: (query.get("category") ?? "").slice(0, MAX_TEXT) };
}

/** What an address asks to have opened. Each is read only where it means something, and anything that is not an id is dropped. */
function readOpens(topic: string, query: URLSearchParams): Opens {
  const stub = topic === "income" ? (query.get("stub") ?? "") : "";
  const update = topic === "accounts" ? (query.get("update") ?? "").split(",").filter((id) => ID.test(id)) : [];
  return { stub: ID.test(stub) ? stub : "", update: [...new Set(update)].slice(0, MAX_UPDATES), sync: TOPICS.includes(topic as Topic) && query.get("sync") === "1" };
}

/** Reads an address, with or without its "#". Only the list of transactions has filters; anywhere else they are ignored. */
export function parseRoute(hash: string): Route {
  const [path = "", ...rest] = hash.replace(/^#/, "").split("?");
  const [topic, month] = path.split("/");
  const query = new URLSearchParams(rest.join("?"));
  return {
    topic: TOPICS.includes(topic as Topic) ? (topic as Topic) : null,
    month: /^\d{4}-\d{2}$/.test(month ?? "") ? month! : null,
    who: query.get("who") || null,
    filters: topic === "transactions" ? readFilters(query) : NO_FILTERS,
    opens: readOpens(topic ?? "", query),
  };
}

/**
 * The one charge an address to the list of transactions points out, by its id. Like what is opened on arrival it is never
 * written back, so it goes as soon as the list is narrowed or the month changes.
 */
export function chargeIn(hash: string): number | null {
  const [path = "", ...rest] = hash.replace(/^#/, "").split("?");
  const id = path.split("/")[0] === "transactions" ? (new URLSearchParams(rest.join("?")).get("charge") ?? "") : "";
  return ID.test(id) ? Number(id) : null;
}

/** The address of a month's bills and subscriptions: Spending, with its list narrowed to them. */
export const recurringHref = (month: string, who: string | null) => `${buildRoute("spending", month, who)}${who ? "&" : "?"}show=recurring`;
/** Whether an address asks for that. It says how the page opens, and is not written back as the list is narrowed some other way. */
export const startsRecurring = (hash: string): boolean => new URLSearchParams(hash.split("?").slice(1).join("?")).get("show") === "recurring";

/**
 * Writes an address, "#" included: the inverse of parseRoute. Filters are written only for the list of transactions,
 * and what to open never is: that comes with the server's list of what needs you (src/home.ts), and goes once it has been opened.
 */
export function buildRoute(topic: Topic, month: string | null = null, who: string | null = null, filters: Partial<TxnFilters> = NO_FILTERS): string {
  return `#${topic}${month ? `/${encodeURIComponent(month)}` : ""}${routeQuery(who, topic === "transactions" ? filters : NO_FILTERS)}`;
}
