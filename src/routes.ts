// Every address under /api that Hearth answers, and the only list of them: the server finds what to do by looking here
// (src/server.ts), and the test that nothing is answered without a login goes through the same list. So a new address
// can't be added to the one and forgotten in the other.

export interface Rule {
  /** A file can be sent here. It takes a larger body than the others, more time to arrive, and one at a time. */
  file?: true;
  /** What a good answer says, if it isn't 200. */
  status?: 201;
}

/** The method and the address. `:month` is a month such as 2026-12, and `:id` a number. A GET only ever reads. */
export const ROUTES = {
  // Everything the page shows for a month; its `home` is what the Overview leads with, worked out from the rest. ?owner=Name narrows it to one person's accounts and income.
  "GET /api/month": {},
  "GET /api/month/:month": {},
  // One month's transactions, a page at a time.
  "GET /api/transactions": {},
  // The budgets, what each category usually comes to and the categories there are; then one change at a time, or its undo.
  "GET /api/budgets": {},
  "POST /api/budgets": {},
  // What can be settled in one press from what needs you, and taken back.
  "POST /api/needs": {},
  // The Recurring list. ?who=Name is one person's view of it: what is theirs and what is joint. Then one change to it.
  "GET /api/recurring": {},
  "POST /api/recurring": {},
  // One merchant or payer: its history to look at, and how it should be classified from now on.
  "GET /api/merchant": {},
  "POST /api/merchant": {},
  // A pay stub for one deposit: a PDF to read, the confirmed figures to record, or a stub to skip or take back.
  "POST /api/paystub": { file: true },
  // Bank sync: what is waiting in the inbox, and the request to apply it or change how it runs.
  "GET /api/sync": {},
  "POST /api/sync": {},
  // When the newest backup was made, going by its name, so the page can say when that is too long ago.
  "GET /api/backup": {},
  "POST /api/people": {},
  "POST /api/accounts": { status: 201 },
  "PATCH /api/accounts/:id": {},
  // Transactions, holdings, and unvested shares (a file, or a change typed in by hand).
  "POST /api/accounts/:id/import": { file: true },
  "POST /api/accounts/:id/positions": { file: true },
  "POST /api/accounts/:id/vesting": { file: true },
} as const satisfies Record<`${"GET" | "POST" | "PATCH"} /api/${string}`, Rule>;
export type RouteName = keyof typeof ROUTES;

const PARTS: Record<string, string> = { ":month": "(\\d{4}-(?:0[1-9]|1[0-2]))", ":id": "(\\d+)" };
const LIST = (Object.keys(ROUTES) as RouteName[]).map((name) => {
  const [method, path] = name.split(" ") as [string, string];
  return { name, method, address: new RegExp(`^${path.replace(/:\w+/g, (part) => PARTS[part]!)}$`), rule: ROUTES[name] as Rule };
});

/** What is at an address for a method, with the month or number in it; "other method" if it is only there for another; undefined if nothing is. */
export function routeFor(method: string | undefined, pathname: string): { name: RouteName; rule: Rule; part: string | undefined } | "other method" | undefined {
  const here = LIST.filter((route) => route.address.test(pathname));
  const route = here.find((r) => r.method === method);
  if (!route) return here.length ? "other method" : undefined;
  return { name: route.name, rule: route.rule, part: route.address.exec(pathname)![1] };
}
