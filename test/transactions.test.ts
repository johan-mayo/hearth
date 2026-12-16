import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb, openReadOnly } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { MAX_PAGE, transactionPage, type TransactionFilter, type TransactionPage } from "../src/transactions.ts";
import { readFilters, routeQuery, transactionsHref } from "../web/src/route.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-transactions-"));
after(() => rmSync(dir, { recursive: true, force: true }));

interface Seeded { id: number; account_id: number; owner: string; posted_on: string; amount_cents: number; description: string; category: string | null }

/** Three accounts (joint, Alex's, Sam's) with transactions either side of November 2026, and 250 in September to page through. */
function seed(path: string): Seeded[] {
  const db = openDb(path);
  for (const [name, relationship] of [["Alex", "self"], ["Sam", "spouse"]]) db.prepare("INSERT INTO people (name, relationship) VALUES (?, ?)").run(name!, relationship!);
  const owners = ["joint", "Alex", "Sam"];
  for (const [i, name] of ["Joint Checking", "Alex Card", "Sam Card"].entries()) {
    db.prepare("INSERT INTO accounts (id, name, type, class, tax_treatment, owner) VALUES (?, ?, 'checking', 'asset', 'none', ?)").run(i + 1, name, owners[i]!);
  }
  const add = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, tax_tag, notes, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const lines: [number, string, number, string, string | null][] = [
    [1, "2026-10-31", -5000, "Demo Grocer #204", "Groceries"],
    [1, "2026-11-01", -4210, "Demo Grocer #204", "Groceries"],
    [1, "2026-11-01", -4210, "Demo Grocer #204", "Groceries"], // charged twice on one day
    [2, "2026-11-15", -2000, "50% OFF OUTLET", "Shopping"],
    [2, "2026-11-16", -1000, "50 OFF OUTLET", "Shopping"],
    [3, "2026-11-17", -700, "A_B STORE", null],
    [3, "2026-11-18", -800, "AXB STORE", null],
    [1, "2026-11-20", 365000, "Payroll Employer A", "Income"],
    [2, "2026-11-21", -100, "BACK\\SLASH CO", null],
    [3, "2026-11-30", -1500, "Pixelbox Diner", "dining"],
    [1, "2026-12-01", -3000, "Demo Grocer #377", "Groceries"],
  ];
  for (const [i, [account, day, cents, description, category]] of lines.entries()) add.run(account, day, cents, description, category, "medical", "a private note", `line-${i}`);
  for (let i = 0; i < 250; i++) add.run(1, `2026-09-${String((i % 28) + 1).padStart(2, "0")}`, -100 - i, `Pixelbox Shop ${i}`, "Other", null, null, `sep-${i}`);
  const all = db.prepare("SELECT t.id, t.account_id, a.owner, t.posted_on, t.amount_cents, t.description, t.category FROM transactions t JOIN accounts a ON a.id = t.account_id").all() as unknown as Seeded[];
  db.close();
  return all;
}

test("a month's transactions: only that month, only what the filters allow, a page at a time", () => {
  const path = join(dir, "query.db");
  const all = seed(path);
  const db = openReadOnly(path);
  const page = (filter: Partial<TransactionFilter>) => transactionPage(db, { month: "2026-11", ...filter });
  const found = (filter: Partial<TransactionFilter>) => page(filter).rows.map((r) => r.description);

  try {
    // November, newest first, and nothing from the last day of October or the first of December.
    const november = page({});
    assert.equal(november.total, 9);
    assert.equal(november.rows.length, 9);
    assert.ok(november.rows.every((r) => r.posted_on.startsWith("2026-11-")));
    assert.deepEqual(november.rows.map((r) => r.posted_on), [...november.rows.map((r) => r.posted_on)].sort().reverse());
    assert.deepEqual([page({ month: "2026-10" }).total, page({ month: "2026-12" }).total, page({ month: "2026-08" }).total], [1, 1, 0]);

    // A line is what a statement shows and the account's name. The note and the tax tag on every row stay where they are.
    for (const row of november.rows) assert.deepEqual(Object.keys(row).sort(), ["account", "amount_cents", "category", "description", "id", "posted_on"]);
    const { id: _id, ...payroll } = november.rows.find((r) => r.description === "Payroll Employer A")!;
    assert.deepEqual(payroll, { posted_on: "2026-11-20", description: "Payroll Employer A", amount_cents: 365000, category: "Income", account: "Joint Checking" });
    assert.ok(!JSON.stringify(november).includes("private note") && !JSON.stringify(november).includes("medical"));

    // The same charge twice on one day is two lines.
    assert.deepEqual(found({ q: "demo grocer" }), ["Demo Grocer #204", "Demo Grocer #204"]);
    assert.equal(page({ q: "demo grocer" }).total, 2);
    assert.deepEqual(found({ q: "  Demo Grocer  " }), ["Demo Grocer #204", "Demo Grocer #204"]);

    // What is searched for is taken as written: % and _ are not wildcards, and a backslash is a backslash.
    assert.deepEqual(found({ q: "50%" }), ["50% OFF OUTLET"]);
    assert.deepEqual(found({ q: "%" }), ["50% OFF OUTLET"]);
    assert.deepEqual(found({ q: "A_B" }), ["A_B STORE"]);
    assert.deepEqual(found({ q: "_" }), ["A_B STORE"]);
    assert.deepEqual(found({ q: "\\" }), ["BACK\\SLASH CO"]);
    assert.deepEqual(found({ q: "k\\s" }), ["BACK\\SLASH CO"]);
    assert.deepEqual(found({ q: "%%" }), []);
    // Nor is it SQL: it is looked for, finds nothing, and changes nothing.
    for (const q of ["' OR 1=1 --", "'; DROP TABLE transactions; --", "\" OR \"\"=\"", "%' ESCAPE '"]) assert.deepEqual(found({ q }), [], q);
    assert.equal(page({}).total, 9);

    // Each filter alone.
    assert.deepEqual(found({ account: 2 }), ["BACK\\SLASH CO", "50 OFF OUTLET", "50% OFF OUTLET"]);
    assert.deepEqual(found({ account: 999 }), []);
    assert.deepEqual(found({ category: "DINING" }), ["Pixelbox Diner"]);
    assert.deepEqual(found({ category: "Groceries" }), ["Demo Grocer #204", "Demo Grocer #204"]);
    assert.deepEqual(found({ category: "Groc" }), []); // a category is matched whole
    assert.deepEqual(found({ category: "%" }), []);
    // One person: what is in accounts in their name. Joint accounts are not theirs alone, and someone else's account is out of reach.
    assert.deepEqual(found({ owner: "Sam" }), ["Pixelbox Diner", "AXB STORE", "A_B STORE"]);
    assert.deepEqual(found({ owner: "sam" }), ["Pixelbox Diner", "AXB STORE", "A_B STORE"]);
    assert.deepEqual(found({ owner: "Sam", account: 2 }), []);
    assert.deepEqual(found({ owner: "Sam", account: 1 }), []);
    assert.deepEqual(found({ owner: "Nobody" }), []);

    // Every combination, in three months, against the same rule worked out here from the rows themselves.
    const expected = (f: TransactionFilter) => all
      .filter((t) => t.posted_on.startsWith(f.month))
      .filter((t) => f.owner === undefined || t.owner.toLowerCase() === f.owner.toLowerCase())
      .filter((t) => f.account === undefined || t.account_id === f.account)
      .filter((t) => !f.category || (t.category ?? "").toLowerCase() === f.category.toLowerCase())
      .filter((t) => !f.q || t.description.toLowerCase().includes(f.q.toLowerCase()))
      .map((t) => t.id).sort((a, b) => a - b);
    let checked = 0;
    for (const month of ["2026-10", "2026-11", "2026-12"]) {
      for (const owner of [undefined, "Alex", "Sam"]) for (const account of [undefined, 1, 2, 3]) for (const category of [undefined, "Groceries", "Shopping", "dining"]) for (const q of [undefined, "demo grocer", "o", "%", "_", "store"]) {
        const filter = { month, owner, account, category, q, limit: MAX_PAGE };
        const got = transactionPage(db, filter);
        assert.deepEqual(got.rows.map((r) => r.id).sort((a, b) => a - b), expected(filter), JSON.stringify(filter));
        assert.equal(got.total, expected(filter).length, JSON.stringify(filter));
        assert.ok(got.rows.every((r) => r.posted_on.startsWith(month)), JSON.stringify(filter));
        checked++;
      }
    }
    assert.equal(checked, 3 * 3 * 4 * 4 * 6);

    // The categories to choose from are the month's (and the person's), whatever else is filtered on.
    assert.deepEqual(november.categories, ["dining", "Groceries", "Income", "Shopping"]);
    assert.deepEqual(page({ q: "demo grocer", account: 1 }).categories, ["dining", "Groceries", "Income", "Shopping"]);
    assert.deepEqual(page({ owner: "Sam" }).categories, ["dining"]);
    assert.deepEqual(page({ month: "2026-12" }).categories, ["Groceries"]);

    // Pages: in order, without gaps or repeats, and the total is of everything that matches.
    const paged = [0, 4, 8].flatMap((offset) => page({ limit: 4, offset }).rows.map((r) => r.id));
    assert.deepEqual(paged, november.rows.map((r) => r.id));
    assert.equal(page({ limit: 4, offset: 8 }).rows.length, 1);
    assert.equal(page({ limit: 4, offset: 8 }).total, 9);
    assert.deepEqual(page({ offset: 9 }).rows, []);
    // A page is never larger than the cap, whatever is asked for; nonsense sizes fall back to something sane.
    const september = (filter: Partial<TransactionFilter>) => transactionPage(db, { month: "2026-09", ...filter });
    assert.equal(september({}).rows.length, 100);
    assert.equal(september({}).total, 250);
    for (const limit of [MAX_PAGE + 1, 100_000, Number.MAX_SAFE_INTEGER]) assert.equal(september({ limit }).rows.length, MAX_PAGE, String(limit));
    assert.equal(september({ limit: MAX_PAGE, offset: MAX_PAGE }).rows.length, 50);
    assert.equal(september({ limit: 0 }).rows.length, 1);
    assert.equal(september({ limit: -5, offset: -5 }).rows.length, 1);
    const everySeptemberId = [0, 200].flatMap((offset) => september({ limit: MAX_PAGE, offset }).rows.map((r) => r.id));
    assert.equal(new Set(everySeptemberId).size, 250);

    // A month that is not a month is refused before anything is read.
    for (const month of ["2026-13", "2026-00", "2026-1", "2026", "", "2026-11-01", "2026-11' OR '1'='1"]) assert.throws(() => transactionPage(db, { month }), /YYYY-MM/, month);
  } finally {
    db.close();
  }
});

test("GET /api/transactions is a read and nothing else: one method, the same gate, checked inputs, capped pages", async () => {
  const dbPath = join(dir, "http.db");
  seed(dbPath);
  const server = await startServer({ port: 0, dbPath });
  const port = Number(new URL(server.url).port);
  const get = (query: string) => fetch(`${server.url}/api/transactions${query}`);
  const page = async (query: string) => (await (await get(query)).json()) as TransactionPage;
  /** A request with headers of our choosing: fetch will not send a made-up Host. */
  const raw = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; body: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => { text += c; }).on("end", () => done({ status: res.statusCode!, body: text }));
      });
      req.on("error", fail).end(body);
    });
  const count = () => { const db = openReadOnly(dbPath); try { return Number((db.prepare("SELECT COUNT(*) AS n FROM transactions").get() as { n: number }).n); } finally { db.close(); } };
  const before = count();

  try {
    const res = await get("?month=2026-11");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(res.headers.get("content-disposition"), null); // shown in the page, never offered as a file
    const november = (await res.json()) as TransactionPage;
    assert.equal(november.total, 9);
    assert.deepEqual(Object.keys(november).sort(), ["categories", "rows", "total"]);
    for (const row of november.rows) assert.deepEqual(Object.keys(row).sort(), ["account", "amount_cents", "category", "description", "id", "posted_on"]);

    // The address carries the filters, percent-encoded like any other.
    assert.deepEqual((await page(`?month=2026-11&q=${encodeURIComponent("50%")}`)).rows.map((r) => r.description), ["50% OFF OUTLET"]);
    assert.deepEqual((await page("?month=2026-11&q=a_b")).rows.map((r) => r.description), ["A_B STORE"]);
    assert.deepEqual((await page("?month=2026-11&account=3&category=dining")).rows.map((r) => r.description), ["Pixelbox Diner"]);
    assert.deepEqual((await page("?month=2026-11&owner=sam")).rows.map((r) => r.account), ["Sam Card", "Sam Card", "Sam Card"]);
    assert.equal((await page(`?month=2026-11&q=${encodeURIComponent("' OR 1=1 --")}`)).total, 0);
    // Left empty, a filter is no filter; with no month it is this month.
    assert.equal((await page("?month=2026-11&q=&account=&category=&limit=&offset=")).total, 9);
    assert.equal((await get("")).status, 200);

    // Pages are capped here, not by the page that asks.
    assert.equal((await page("?month=2026-09")).rows.length, 100);
    assert.equal((await page("?month=2026-09&limit=999999999")).rows.length, MAX_PAGE);
    assert.equal((await page("?month=2026-09&limit=999999999")).total, 250);
    assert.equal((await page(`?month=2026-09&limit=${MAX_PAGE}&offset=${MAX_PAGE}`)).rows.length, 50);

    // What is not a month, a number or a person is refused with a sentence, and nothing is read.
    const refused: [string, number, RegExp][] = [
      ["?month=2026-13", 400, /YYYY-MM/], ["?month=november", 400, /YYYY-MM/], ["?month=2026-11-01", 400, /YYYY-MM/], ["?month=", 400, /YYYY-MM/],
      ["?month=2026-11&limit=lots", 400, /page size/], ["?month=2026-11&limit=0", 400, /page size/], ["?month=2026-11&limit=-1", 400, /page size/], ["?month=2026-11&limit=1e3", 400, /page size/],
      ["?month=2026-11&limit=10000000000", 400, /page size/],
      ["?month=2026-11&offset=-1", 400, /offset/], ["?month=2026-11&offset=1.5", 400, /offset/],
      ["?month=2026-11&account=Joint%20Checking", 400, /account/], ["?month=2026-11&account=0", 400, /account/], ["?month=2026-11&account=1%20OR%201=1", 400, /account/],
      [`?month=2026-11&q=${"x".repeat(101)}`, 400, /100 characters/], [`?month=2026-11&category=${"x".repeat(101)}`, 400, /category/],
      ["?month=2026-11&owner=Nobody", 404, /^No one by that name is in the household\.$/], ["?month=2026-11&owner=joint", 404, /^No one by that name/],
    ];
    for (const [query, status, message] of refused) {
      const bad = await get(query);
      assert.equal(bad.status, status, query);
      assert.match(((await bad.json()) as { error: string }).error, message, query);
    }

    // A name that is not in the household is not repeated back, whatever it holds and however long it is.
    for (const name of ["Mallory-7f3a", "<script>alert(1)</script>", "x".repeat(5000)]) {
      const unknown = await get(`?month=2026-11&owner=${encodeURIComponent(name)}`);
      assert.equal(unknown.status, 404);
      const text = await unknown.text();
      assert.equal(text, JSON.stringify({ error: "No one by that name is in the household." }));
      assert.ok(!text.includes(name.slice(0, 12)));
    }

    // Only GET. Everything else is turned away as the wrong method, with or without a body, and from the app's own page too.
    const here = { host: `127.0.0.1:${port}` };
    const own = { ...here, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      for (const headers of [here, own]) {
        const other = await raw(method, "/api/transactions?month=2026-11", headers, method === "HEAD" || headers === here ? undefined : "{\"month\":\"2026-11\"}");
        assert.equal(other.status, 405, `${method} ${JSON.stringify(headers)}`);
        assert.ok(!other.body.includes("Demo Grocer"), method);
      }
    }
    // Nothing else lives under the address.
    for (const path of ["/api/transactions/", "/api/transactions/1", "/api/transactions.csv", "/api/transactions/export"]) assert.equal((await raw("GET", path, here)).status, 404, path);

    // The same gate as every other address: a look-alike name pointed at this machine gets nothing.
    for (const host of ["evil.example:4780", "127.0.0.1.evil.example", "evil.example"]) {
      const evil = await raw("GET", "/api/transactions?month=2026-11", { host });
      assert.equal(evil.status, 403, host);
      assert.ok(!evil.body.includes("Demo Grocer"), host);
    }
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) assert.equal((await raw("GET", "/api/transactions?month=2026-11", { host })).status, 200, host);
    // And a cross-site write, which the gate refuses before the method is even looked at.
    assert.equal((await raw("POST", "/api/transactions", { ...here, origin: "https://evil.example", "content-type": "application/json" }, "{}")).status, 403);

    assert.equal(count(), before);
  } finally {
    server.close();
  }
});

test("what is typed into the search box cannot break out of the address it is written into", () => {
  const typed = [
    "example noodles", "50% off", "a+b", "a&who=Sam", "q=1&account=2&category=x", "#accounts", "?who=Sam", "x/../y", "a=b",
    "\"><script>alert(1)</script>", "' onmouseover='alert(1)", "javascript:alert(1)", "</a><a href=\"//evil.example\">", "back\\slash", "tab\tnew\nline",
    "caf\u00e9 \u{1F35C}", "\u2028\u2029", "%00%0a", "%", "&&&", "===", "   ",
  ];
  // Everything after "#transactions/YYYY-MM?" is letters, digits, and the few marks that mean nothing to a link.
  const safe = /^#transactions\/2026-12\?[A-Za-z0-9*\-._%+=&]*$/;
  for (const text of typed) {
    for (const [who, filters] of [[null, { q: text }], [text, { q: text, category: text }], ["Sam", { q: text, account: "3", category: text }]] as const) {
      const href = transactionsHref("2026-12", who, filters);
      assert.match(href, safe, text);
      // Read back, it says exactly what went in, and nothing typed has become a parameter of its own.
      const query = new URLSearchParams(href.slice(href.indexOf("?") + 1));
      assert.deepEqual([...new Set(query.keys())].sort(), Object.keys({ ...(who ? { who } : {}), ...filters }).sort(), text);
      assert.equal(query.get("who"), who, text);
      assert.deepEqual(readFilters(query), { account: "", category: "", ...filters }, text);
    }
  }
  // The month is the server's, but it is not trusted to be harmless either.
  assert.equal(transactionsHref("2026-12\"><b>", null), "#transactions/2026-12%22%3E%3Cb%3E");
  // Nothing empty is written, and an account that is not a number is no account.
  assert.equal(routeQuery(null), "");
  assert.equal(routeQuery("Sam", { q: "", account: "", category: "" }), "?who=Sam");
  assert.deepEqual(readFilters(new URLSearchParams("account=1%20OR%201=1&q=x")), { q: "x", account: "", category: "" });
  assert.equal(readFilters(new URLSearchParams(`q=${"x".repeat(500)}`)).q.length, 100);
});
