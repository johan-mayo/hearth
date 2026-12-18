// What a refusal says and does: nothing that was sent comes back in one, whichever form it was sent
// from, and a body that was too large does not hold up what is asked next. Made-up values only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { addAccount, addIncomeSource, addPerson, setPayerSource } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { startServer } from "../src/server.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-refusals-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Two people, a checking account, a brokerage, and a deposit from an employer that is on record. */
function household(name: string) {
  const path = join(dir, name);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const checking = addAccount(db, { name: "Checking", type: "checking" });
  const brokerage = addAccount(db, { name: "Brokerage", type: "brokerage", owner: "Alex" });
  const source = addIncomeSource(db, { name: "Northwind", kind: "w2", owner: "Alex" });
  const deposit = Number(db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, dedupe_key) VALUES (?, ?, 290000, 'NORTHWIND PAYROLL', 'k1')").run(checking, today()).lastInsertRowid);
  setPayerSource(db, "northwind payroll", source);
  db.close();
  return { path, checking, brokerage, source, deposit };
}

test("no form's refusal repeats what was typed or what the file held", async () => {
  const h = household("echo.db");
  const server = await startServer({ port: 0, dbPath: h.path });
  const MARK = "Mallory7f3a";
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const person = { name: "Alex", birth_year: 1990 };
  const stub = { paid_on: today(), gross: "4400", federal: "600", net: "2900" };
  const refused: [string, string, unknown, RegExp][] = [
    // An account: its name, type, tax treatment, owner, balance and date; one at a time and several at once.
    ["POST", "/api/accounts", { name: "Savings", type: MARK }, /not an account type/],
    ["POST", "/api/accounts", { name: "Savings", type: "savings", tax_treatment: MARK }, /not a tax treatment/],
    ["POST", "/api/accounts", { name: "Savings", type: "savings", owner: MARK }, /No one by that name is in the household\. Choose Alex, Sam, or joint\./],
    ["POST", "/api/accounts", { name: "Savings", type: "savings", balance: MARK }, /as a number/],
    ["POST", "/api/accounts", { name: "Savings", type: "savings", balance: 1, as_of: MARK }, /YYYY-MM-DD/],
    ["POST", "/api/accounts", { name: MARK.repeat(20), type: "savings" }, /too long/],
    ["POST", "/api/accounts", { name: { [MARK]: 1 }, type: "savings" }, /must be text/],
    ["POST", "/api/accounts", { accounts: [{ name: MARK, type: "savings" }, { name: MARK, type: "savings" }] }, /have the same name/],
    ["POST", "/api/accounts", { accounts: [{ name: MARK, type: "savings" }, { name: "cHeCkInG", type: "savings" }] }, /already exists/],
    ["PATCH", `/api/accounts/${h.checking}`, { name: "bRoKeRaGe" }, /already exists/],
    ["PATCH", `/api/accounts/${h.checking}`, { owner: MARK }, /No one by that name/],
    ["PATCH", `/api/accounts/${h.checking}`, { skip_step: MARK }, /can't be skipped/],
    // The household: a name entered twice, a year, a relationship, someone who has gone.
    ["POST", "/api/people", { people: [{ name: MARK }, { name: MARK, relationship: "spouse" }] }, /have the same name/],
    ["POST", "/api/people", { people: [{ name: MARK, birth_year: MARK }] }, /four digits/],
    ["POST", "/api/people", { people: [person, { name: MARK, relationship: MARK }] }, /how each person is related/],
    ["POST", "/api/people", { people: [person, { name: MARK, relationship: "spouse", id: 999 }] }, /no longer on record/],
    // Files: a column that is not in the file, quoting the reader gives up on, a file that is not one.
    ["POST", `/api/accounts/${h.checking}/import`, { csv: `Date,Description,Amount\n"${MARK}`, options: { columns: { date: MARK } } }, /CSV export/],
    ["POST", `/api/accounts/${h.brokerage}/positions`, { csv: `Symbol,${MARK}\n"${MARK}`, options: { header_line: 1, columns: { symbol: MARK } } }, /positions export/],
    ["POST", `/api/accounts/${h.brokerage}/vesting`, { file: b64(`Vest Date,Shares\n"${MARK}`) }, /couldn't be read/],
    ["POST", `/api/accounts/${h.brokerage}/vesting`, { file: b64(`PK\u0003\u0004${MARK}`) }, /couldn't be read/],
    ["POST", "/api/paystub", { file: b64(MARK) }, /isn't a PDF/],
    // A pay stub's figures, and the stream a deposit belongs to.
    ["POST", "/api/paystub", { commit: true, source_id: h.source, values: { ...stub, gross: MARK } }, /Gross pay isn't an amount/],
    ["POST", "/api/paystub", { commit: true, source_id: h.source, values: { ...stub, paid_on: MARK } }, /pay date shown/],
    ["POST", "/api/paystub", { commit: true, new_source: { name: MARK, owner: "joint" }, values: stub }, /whose pay/],
    ["POST", "/api/paystub", { commit: true, new_source: { name: MARK, owner: `${MARK}b` }, values: stub }, /No one by that name/],
    ["POST", "/api/merchant", { key: MARK, flow: "in", new_source: { name: MARK, kind: MARK, owner: "Alex" } }, /W-2 pay, 1099 work/],
    ["POST", "/api/merchant", { key: MARK, flow: "in", new_source: { name: MARK, kind: "w2", owner: `${MARK}b` } }, /No one by that name/],
    ["POST", "/api/merchant", { key: MARK, flow: "in", source: h.source, source_kind: MARK }, /W-2 pay, 1099 work/],
    ["POST", "/api/merchant", { key: MARK, flow: "in", source: 999 }, /no longer on record/],
    ["POST", "/api/merchant", { key: MARK, flow: "out", kind: MARK }, /a bill, a subscription/],
    ["POST", "/api/merchant", { key: MARK, flow: MARK }, /flow must be/],
    ["POST", "/api/merchant", { key: MARK, flow: "out", category: MARK.repeat(5) }, /40 characters/],
    // Bank sync: a field it does not take is not read back either.
    ["POST", "/api/sync", { mode: MARK }, /manual or on_open/],
    ["POST", "/api/sync", { apply: true, [MARK]: "/etc/passwd" }, /a field this doesn't take/],
  ];
  try {
    for (const [method, at, body, expected] of refused) {
      const about = `${method} ${at} ${JSON.stringify(body).slice(0, 100)}`;
      const res = await fetch(`${server.url}${at}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const said = await res.text();
      assert.ok(res.status >= 400 && res.status < 500, `${about}: ${res.status} ${said}`);
      assert.deepEqual(Object.keys(JSON.parse(said)), ["error"], about);
      assert.match(JSON.parse(said).error, expected, about);
      assert.ok(!/mallory|checking|brokerage|passwd/i.test(said), `${about} came back with ${said}`);
    }
    // And nothing was half-written on the way to a refusal.
    const db = openDb(h.path);
    assert.deepEqual(db.prepare("SELECT name FROM accounts ORDER BY id").all().map((r) => r.name), ["Checking", "Brokerage"]);
    assert.deepEqual(db.prepare("SELECT name FROM people ORDER BY id").all().map((r) => r.name), ["Alex", "Sam"]);
    assert.deepEqual(db.prepare("SELECT name, kind FROM income_sources").all().map((r) => ({ ...r })), [{ name: "Northwind", kind: "w2" }]);
    db.close();
  } finally {
    server.close();
  }
});

test("after a body that was too large, the connection is closed, and the next request is answered at once on a new one", async () => {
  const h = household("large.db");
  const server = await startServer({ port: 0, dbPath: h.path });
  const port = Number(new URL(server.url).port);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const ask = (method: string, path: string, body?: string) =>
    new Promise<{ status: number; port: number; ms: number; connection: string | undefined }>((done, fail) => {
      const began = performance.now();
      const req = request({ host: "127.0.0.1", port, method, path, agent, headers: body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } }, (res) => {
        const from = res.socket.localPort!;
        res.resume().on("end", () => done({ status: res.statusCode!, port: from, ms: performance.now() - began, connection: res.headers.connection }));
      });
      req.on("error", fail).end(body);
    });
  try {
    // Past the small limit, and past the one for files, where most of it is still on its way when it is refused.
    for (const [path, size] of [["/api/budgets", 200_000], ["/api/people", 5_000_000], [`/api/accounts/${h.checking}/import`, 20_000_000]] as const) {
      const before = await ask("GET", "/api/budgets");
      const big = await ask("POST", path, JSON.stringify({ pad: "x".repeat(size) }));
      // Node reads none of the rest: the answer closes the connection, at this entrance too.
      assert.deepEqual([big.status, big.port, big.connection], [413, before.port, "close"], path);
      const next = await ask("GET", "/api/budgets");
      assert.deepEqual([next.status, next.port !== before.port], [200, true], `${path}: a new connection`);
      assert.ok(next.ms < 1500, `${path}: the next request took ${Math.round(next.ms)} ms`);
      // A change goes through as well, not just a read, and that connection carries on.
      const change = await ask("POST", "/api/budgets", JSON.stringify({ category: "Dining", monthly_cents: 30000 }));
      assert.deepEqual([change.status, change.port, change.ms < 1500], [200, next.port, true], path);
    }
  } finally {
    agent.destroy();
    server.close();
  }
});

test("a body with no end is refused once, then cut off, and one that stops half-way ends with its connection", async () => {
  const h = household("endless.db");
  const server = await startServer({ port: 0, dbPath: h.path });
  const port = Number(new URL(server.url).port);
  const head = `POST /api/budgets HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n`;
  try {
    // Sent in chunks, so there is no length to go by, and never finished.
    const { answer, sent } = await new Promise<{ answer: string; sent: number }>((done) => {
      const piece = "x".repeat(1024 * 1024);
      let answer = "", sent = 0, open = true;
      const socket = connect(port, "127.0.0.1");
      const pour = () => {
        while (open && sent < 400 * piece.length) {
          sent += piece.length;
          if (!socket.write(`${piece.length.toString(16)}\r\n${piece}\r\n`)) return void socket.once("drain", pour);
        }
      };
      socket.on("connect", () => { socket.write(`${head}Transfer-Encoding: chunked\r\n\r\n`); pour(); });
      socket.setEncoding("latin1").on("data", (c: string) => { answer += c; });
      socket.on("error", () => {}).on("close", () => { open = false; done({ answer, sent }); });
    });
    assert.match(answer, /^HTTP\/1\.1 413 /);
    assert.equal(answer.match(/HTTP\/1\.1/g)!.length, 1);
    assert.ok(sent < 200 * 1024 * 1024, `cut off after ${sent} bytes`);

    // Half of what was promised, and then gone: nothing is saved, and the server is still there.
    await new Promise<void>((done) => {
      const socket = connect(port, "127.0.0.1", () => socket.write(`${head}Content-Length: 4000\r\n\r\n{"category": "Dining"`, () => socket.destroy()));
      socket.on("close", () => done());
    });
    const after = await fetch(`${server.url}/api/budgets`);
    assert.deepEqual([after.status, ((await after.json()) as { budgets: unknown[] }).budgets], [200, []]);
  } finally {
    server.close();
  }
});
