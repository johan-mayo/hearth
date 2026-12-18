// What holds if something in front of it gives way: no MCP tool hands over a column kept for the household,
// a query's database cannot be joined to a file or load code, the log keeps no household data, and a request
// that never finishes arriving is ended. Made-up values only.
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { type Server, request } from "node:http";
import { connect as dial } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type Db, openCurrent, openDb, openReadOnly } from "../src/db.ts";
import { faultForLog } from "../src/fault.ts";
import { addAccount, addIncomeSource, addPerson } from "../src/ledger.ts";
import { openCurated } from "../src/mcp-schema.ts";
import { today } from "../src/money.ts";
import { rawQuery } from "../src/queries.ts";
import { startServer } from "../src/server.ts";
import { timedQuery } from "../src/timed-query.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "hearth-hardening-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const demo = seedDemo(after);

// ---- 1. The ten tools that read the file itself

const KEPT = ["notes", "detail", "dedupe_key", "source_txn_id"];
/** Every name used for a value anywhere in an answer. */
const keysIn = (v: unknown): string[] => (v === null || typeof v !== "object" ? [] : Array.isArray(v) ? v.flatMap(keysIn) : Object.entries(v).flatMap(([k, x]) => [k, ...keysIn(x)]));

test("no MCP tool gives back notes, what a batch said of a transaction, or the keys transactions are matched by", async () => {
  const MARK = "kept-back-7f3a";
  const db = openDb(demo);
  const noted = (db.prepare("SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'notes' ORDER BY 1").all() as { name: string }[]).map((t) => t.name);
  assert.deepEqual(noted, ["accounts", "income_events", "income_sources", "tax_payments", "transactions"]);
  for (const table of noted) db.prepare(`UPDATE ${table} SET notes = ? || '-notes-' || rowid`).run(MARK);
  db.prepare("UPDATE transactions SET dedupe_key = ? || '-dedupe-' || id, source_txn_id = ? || '-feed-' || id").run(MARK, MARK);
  db.prepare("INSERT INTO sync_reviews (kind, transaction_id, detail) SELECT 'changed', id, ? || '-detail-' || id FROM transactions").run(`{"was":"${MARK}"}`);
  // There is something marked to be given away, in every one of them.
  for (const [table, column] of [...noted.map((t) => [t, "notes"]), ["transactions", "dedupe_key"], ["transactions", "source_txn_id"], ["sync_reviews", "detail"]]) {
    const { n, marked } = db.prepare(`SELECT COUNT(*) AS n, SUM(${column} LIKE '%${MARK}%') AS marked FROM ${table}`).get() as { n: number; marked: number };
    assert.ok(n > 0 && marked === n, `${table}.${column}`);
  }
  const months = (db.prepare("SELECT DISTINCT substr(posted_on, 1, 7) AS m FROM transactions ORDER BY 1").all() as { m: string }[]).map((r) => r.m);
  const years = (db.prepare("SELECT DISTINCT CAST(substr(paid_on, 1, 4) AS INTEGER) AS y FROM income_events ORDER BY 1").all() as { y: number }[]).map((r) => r.y);
  db.close();

  const year = { from: "2025-01-01", to: "2026-12-31" };
  const asks: Record<string, Record<string, unknown>[]> = {
    list_accounts: [{}],
    net_worth: [{ as_of: DEMO_TODAY }],
    net_worth_history: [{ interval: "month" }, { interval: "day" }],
    cashflow: [{ ...year, group_by: "category" }, { ...year, group_by: "month" }],
    spending_breakdown: months.map((month) => ({ month })),
    // As they come, and looked for by what is kept back, which finds nothing.
    list_transactions: [{ limit: 500 }, { account: "Checking", limit: 500 }, { search: "a", limit: 500 }, { search: MARK }],
    portfolio_allocation: [{}],
    income_summary: years.map((tax_year) => ({ tax_year })),
    sync_status: [{}],
    describe_schema: [{}],
  };
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/mcp.ts")], env: { ...process.env, FIN_DB: demo } as Record<string, string> }));
  try {
    // All of them but `query`, which has tests of its own; a tool added later has to be added here.
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).filter((n) => n !== "query").sort(), Object.keys(asks).sort());
    for (const [name, all] of Object.entries(asks)) {
      assert.ok(all.length > 0, name);
      for (const args of all) {
        const about = `${name} ${JSON.stringify(args)}`;
        const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
        const text = r.content.map((c) => c.text).join("\n");
        assert.ok(!r.isError, `${about}: ${text}`);
        assert.ok(!text.includes(MARK), about);
        if (name === "describe_schema") {
          for (const column of KEPT) assert.doesNotMatch(text, new RegExp(`\\b${column}\\b`), about);
          continue;
        }
        const keys = keysIn(JSON.parse(text));
        assert.deepEqual(keys.filter((k) => KEPT.includes(k)), [], about);
        if (args.search !== MARK) assert.ok(keys.length > 3, `${about} says something`);
      }
    }
    // A transaction is these six things.
    const rows = JSON.parse(((await client.callTool({ name: "list_transactions", arguments: { limit: 500 } })) as { content: { text: string }[] }).content[0]!.text).untrusted_data as Record<string, unknown>[];
    assert.ok(rows.length > 100);
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["account", "amount", "category", "description", "posted_on", "tax_tag"]);
  } finally {
    await client.close();
  }
});

// ---- 2. No way back from the copy to a file, and no code loaded

test("the real file cannot be attached to a query's database, by the check on the text or by SQLite itself", async () => {
  const sql = `ATTACH '${demo}' AS x`;
  // The check on the text, on the way in.
  await assert.rejects(async () => timedQuery(demo, sql), /Only a single SELECT/);
  for (const around of [`SELECT 1; ${sql}`, `WITH a AS (SELECT 1) ${sql}`, `SELECT 1 /* */ ; ${sql}; SELECT * FROM x.sync_reviews`]) await assert.rejects(async () => timedQuery(demo, around), /Only (one statement|a single SELECT)/, around);

  // SQLite, with no check in front of it.
  const copy = openCurated(demo);
  try {
    const none = /^too many attached databases/;
    const elsewhere = join(dir, "made-by-attach.db");
    for (const path of [demo, `file:${demo}?mode=ro`, ":memory:", "", elsewhere]) {
      assert.throws(() => copy.exec(`ATTACH '${path}' AS x`), { message: none }, path);
      assert.throws(() => copy.prepare(`ATTACH '${path}' AS x`).all(), { message: none }, path);
      assert.throws(() => copy.prepare("ATTACH ? AS x").all(path), { message: none }, path);
    }
    assert.throws(() => copy.exec(`VACUUM INTO '${elsewhere}'`));
    assert.ok(!existsSync(elsewhere));
    // Nothing it holds has a file behind it, and what is attached to take up the room is empty.
    const held = copy.prepare("SELECT name, file FROM pragma_database_list").all() as { name: string; file: string }[];
    assert.ok(held.length > 1);
    for (const { name, file } of held) {
      assert.equal(file, "", name);
      if (name !== "main") assert.equal((copy.prepare(`SELECT COUNT(*) AS n FROM ${name}.sqlite_master`).get() as { n: number }).n, 0, name);
    }
    // Of several statements only the first is ever run, so one cannot make room for the next.
    copy.prepare(`SELECT 1; DETACH ${held.at(-1)!.name}; ${sql}`).all();
    assert.equal(copy.prepare("SELECT 1 FROM pragma_database_list").all().length, held.length);
    // Queries read as they did.
    assert.ok((rawQuery(copy, "SELECT COUNT(*) AS n FROM transactions").rows[0]!.n as number) > 100);
  } finally {
    copy.close();
  }
});

test("no extension can be loaded, by the check on the text or by SQLite itself, on any handle Hearth opens", async () => {
  for (const sql of ["SELECT load_extension('/tmp/none.so')", "SELECT load_extension('/tmp/none.so', 'start')", "SELECT name FROM accounts WHERE Load_Extension ('x')"]) await assert.rejects(async () => timedQuery(demo, sql), /"LOAD_EXTENSION" is not/, sql);
  const handles: [string, Db][] = [["the copy", openCurated(demo)], ["read-only", openReadOnly(demo)], ["current", openCurrent(demo)], ["read-write", openDb(demo)]];
  for (const [about, db] of handles) {
    try {
      assert.throws(() => db.prepare("SELECT load_extension('/tmp/none.so')").all(), { message: "not authorized" }, about);
      assert.throws(() => db.loadExtension("/tmp/none.so"), /not allowed/, about);
      assert.throws(() => db.enableLoadExtension(true), /disabled at database creation/, about);
    } finally {
      db.close();
    }
  }
});

// ---- 3. What the log keeps of a fault, and a stream's name entered twice

/** A household of one, its server, and what the server writes to its log. */
async function running(name: string) {
  const path = join(dir, name);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addAccount(db, { name: "Checking", type: "checking" });
  const source = addIncomeSource(db, { name: "Northwind", kind: "w2", owner: "Alex" });
  const server = await startServer({ port: 0, dbPath: path });
  const logged: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  return {
    db, source, logged,
    post: async (at: string, body: unknown) => {
      const res = await fetch(`${server.url}${at}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, text: await res.text() };
    },
    close: () => { console.error = real; server.close(); db.close(); },
  };
}

test("a fault is logged by its kind and where it came from: no payer, amount or line of a file, whatever its message says", async () => {
  const h = await running("faults.db");
  try {
    // Each ledger write is made to fail with a message that carries what it was writing.
    h.db.exec(`
      CREATE TRIGGER t1 BEFORE UPDATE ON income_sources BEGIN SELECT RAISE(ABORT, 'Mallory Payroll could not be changed'); END;
      CREATE TRIGGER t2 BEFORE INSERT ON income_sources BEGIN SELECT RAISE(ABORT, 'Mallory Payroll paid 4321.99'); END;
      CREATE TRIGGER t3 BEFORE INSERT ON payer_sources BEGIN SELECT RAISE(ABORT, 'mallory payroll, 2026-12-01, 4321.99'); END;
      CREATE TRIGGER t4 BEFORE INSERT ON transactions BEGIN SELECT RAISE(ABORT, '2026-12-01,MALLORY PAYROLL,4321.99'); END;`);
    const payer = { key: "mallory payroll", flow: "in" };
    const faults: [string, string, unknown][] = [
      ["setIncomeSourceKind", "/api/merchant", { ...payer, new_source: { name: "Northwind", kind: "1099", change_kind: true } }],
      ["addIncomeSource", "/api/merchant", { ...payer, new_source: { name: "Mallory Payroll", kind: "1099" } }],
      ["addIncomeSource, from a pay stub", "/api/paystub", { commit: true, new_source: { name: "Mallory Payroll" }, values: { paid_on: today(), gross: "4321.99", net: "3000" } }],
      ["setPayerSource", "/api/merchant", { ...payer, source: h.source }],
    ];
    for (const [about, at, body] of faults) {
      h.logged.length = 0;
      const { status, text } = await h.post(at, body);
      assert.equal(status, 500, `${about}: ${text}`);
      assert.deepEqual(JSON.parse(text), { error: "Something went wrong on this machine. The server's log says what kind of error it was and where in the code." }, about);
      // One entry: the kind of error, and one to three places in this repository, the ledger first.
      assert.equal(h.logged.length, 1, about);
      assert.match(h.logged[0]!, /^Request failed: Error\n    at \w+ \(src\/ledger\.ts:\d+:\d+\)(\n    at ([\w$.<> ]+ \()?(src\/|node:)[\w/.-]+:\d+:\d+\)?){0,2}$/, about);
      assert.ok(h.logged[0]!.includes(about.split(",")[0]!), `${about}: ${h.logged[0]}`);
      assert.doesNotMatch(h.logged[0]!, /mallory|4321|2026-12-01/i, about);
      for (const out of [ROOT, homedir(), tmpdir(), "file:"]) assert.ok(!h.logged[0]!.includes(out), `${about}: ${out}`);
    }
    // A file that fails is answered in a set sentence, and puts nothing in the log at all.
    h.logged.length = 0;
    const csv = "Date,Description,Amount\n2026-12-01,MALLORY PAYROLL,4321.99\n";
    const file = await h.post("/api/accounts/1/import", { csv, commit: true, options: { columns: { date: "Date", description: "Description", amount: "Amount" } } });
    assert.equal(file.status, 400);
    assert.doesNotMatch(file.text, /mallory|4321/i);
    assert.deepEqual(h.logged, []);
    // Nothing was half-written.
    assert.deepEqual(h.db.prepare("SELECT name, kind FROM income_sources").all().map((r) => ({ ...r })), [{ name: "Northwind", kind: "w2" }]);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM payer_sources").get() as { n: number }).n, 0);
  } finally {
    h.close();
  }
});

test("a message never gets into the log by way of the stack, even one made to look like a place in the code", () => {
  const forged = `    at Mallory (${ROOT}/src/ledger.ts:4321:99)`;
  for (const message of [
    "Mallory Payroll paid 4321.99",
    "Mallory Payroll\npaid 4321.99\nat Mallory 4321.99",
    `paid 4321.99\n${forged}`,
    `${forged}\n${forged}\n${forged}\n${forged}`,
    `Error: Mallory\n${forged}\n`,
  ]) {
    for (const err of [new Error(message), new TypeError(message), new RangeError(message, { cause: new Error(message) })]) {
      const said = faultForLog(err);
      const [first, ...rest] = said.split("\n");
      assert.equal(first, err.name);
      assert.ok(rest.length >= 1 && rest.length <= 3, said);
      for (const line of rest) assert.match(line, /^    at (?:[\w$.<> ]+ \()?(?:test\/hardening\.test\.ts|node:[\w/]+):\d+:\d+\)?$/, message);
      assert.doesNotMatch(said, /mallory|4321/i, message);
    }
  }
  // With a message changed since, or with a stack that is not one, there is no telling them apart: the name is all there is.
  const changed = new Error(`Mallory\n${forged}`);
  assert.ok(changed.stack!.includes("Mallory")); // written out here, so what follows is not in it
  changed.message = "something else";
  const renamed = Object.assign(new Error("x"), { name: "Mallory Payroll 4321.99" });
  assert.equal(faultForLog(changed), "Error");
  assert.equal(faultForLog(renamed).split("\n")[0], "Error");
  for (const thrown of ["Mallory 4321.99", null, undefined, 4321, { message: "Mallory", stack: 4321 }, { message: "Mallory" }]) assert.equal(faultForLog(thrown), "Error");
  // Code that is outside the repository is left out, home folder and all.
  const outside = Object.assign(new Error("x"), { stack: `Error: x\n    at run (${homedir()}/Mallory/a.js:1:2)\n    at file:///srv/Mallory/b.js:3:4\n    at async go (file://${ROOT}/src/server.ts:5:6)` });
  assert.equal(faultForLog(outside), "Error\n    at async go (src/server.ts:5:6)");
});

test("an income stream's name entered twice is a 400 that says so, and never a fault", async () => {
  const h = await running("twice.db");
  try {
    const before = h.db.prepare("SELECT id, name FROM income_sources").all().length;
    // Named as one that is on record, in any capitals: the payer joins that stream, and no second one is made.
    assert.equal((await h.post("/api/merchant", { key: "northwind payroll", flow: "in", new_source: { name: "nORTHWIND", kind: "w2" } })).status, 200);
    assert.equal(h.db.prepare("SELECT id, name FROM income_sources").all().length, before);
    assert.equal((h.db.prepare("SELECT source_id FROM payer_sources WHERE payer = 'northwind payroll'").get() as { source_id: number }).source_id, h.source);

    // On record only once the name had been looked for and not found: the insert itself is what is refused.
    h.db.exec("CREATE TRIGGER first BEFORE INSERT ON income_sources BEGIN INSERT INTO income_sources (name, kind, owner) VALUES (NEW.name, 'other', 'Alex'); END");
    for (const [at, body] of [
      ["/api/merchant", { key: "mallory payroll", flow: "in", new_source: { name: "Mallory", kind: "1099" } }],
      ["/api/paystub", { commit: true, new_source: { name: "Mallory" }, values: { paid_on: today(), gross: "4321.99", net: "3000" } }],
    ] as const) {
      const { status, text } = await h.post(at, body);
      assert.deepEqual([status, JSON.parse(text)], [400, { error: "An income stream by that name already exists. Choose it from the list, or pick another name." }], at);
    }
    assert.deepEqual(h.logged, []);
    assert.equal(h.db.prepare("SELECT id, name FROM income_sources").all().length, before);
  } finally {
    h.close();
  }
});

// ---- 4. A request that never finishes arriving

test("a request has 30 seconds to arrive, and one that is past its time is ended with a 408", async () => {
  // Node says which server a request came to, so this is the one Hearth runs, as it is set up.
  let seen: Server | undefined;
  const note = (m: unknown) => { seen = (m as { server: Server }).server; };
  subscribe("http.server.request.start", note);
  const server = await startServer({ port: 0, dbPath: join(dir, "slow.db") });
  try {
    assert.equal((await fetch(`${server.url}/api/budgets`)).status, 200);
    // Node's limit is for the whole of a request, so it is as long as a file may take. Hearth times every other body itself (test/remote-uploads.test.ts).
    assert.deepEqual([seen!.requestTimeout, seen!.headersTimeout], [120_000, 30_000]);

    // The same server with less patience, so that this does not take half a minute.
    seen!.requestTimeout = seen!.headersTimeout = 200;
    const port = Number(new URL(server.url).port);
    const began = performance.now();
    const left = (sent: string) => new Promise<string>((done) => {
      let answer = "";
      const socket = dial(port, "127.0.0.1", () => socket.write(sent));
      socket.setEncoding("latin1").on("data", (c: string) => { answer += c; }).on("error", () => {}).on("close", () => done(answer));
    });
    const head = `POST /api/budgets HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`;
    const [headers, body] = await Promise.all([left(head), left(`${head}Content-Type: application/json\r\nContent-Length: 4000\r\n\r\n{"category"`)]);
    for (const answer of [headers, body]) assert.match(answer, /^HTTP\/1\.1 408 Request Timeout\r\n/);
    assert.ok(performance.now() - began < 9000, "looked for every 5 seconds");
    assert.equal((await fetch(`${server.url}/api/budgets`)).status, 200);
  } finally {
    unsubscribe("http.server.request.start", note);
    server.close();
  }
});

// ---- 5. What the tests leave behind

test("every test that makes a temporary folder makes a private one, and removes it", () => {
  const files = ["", "helpers"].flatMap((at) => readdirSync(join(import.meta.dirname, at)).filter((name) => name.endsWith(".ts")).map((name) => join(import.meta.dirname, at, name)));
  assert.ok(files.length > 20);
  let makers = 0;
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => !line.startsWith("import "));
    // tmpdir() is only ever where mkdtemp (0700) makes a folder, and each folder made there has its removal.
    const made = lines.flatMap((line) => /const (\w+) = mkdtempSync\(join\(tmpdir\(\), "(?:home-finance|hearth)-[a-z]+-"\)\);/.exec(line)?.[1] ?? []);
    if (file !== import.meta.filename) assert.equal(lines.filter((line) => line.includes("tmpdir()")).length, made.length, file);
    for (const name of made) assert.ok(lines.some((line) => line.includes(`rmSync(${name}, { recursive: true, force: true })`)), `${file}: ${name}`);
    makers += made.length;
  }
  assert.ok(makers > 10);
});

// ---- Whose view is asked for is not who is asking

test("owner and who have no part in whether a request is let in: they narrow the answer, and hide nothing", async () => {
  const path = join(dir, "views.db");
  const db = openDb(path);
  for (const name of ["Alex", "Sam"]) addPerson(db, { name, birthYear: null, relationship: name === "Alex" ? "self" : "partner" });
  const account = addAccount(db, { name: "Alex Savings", type: "savings", owner: "Alex" });
  addAccount(db, { name: "Sam Savings", type: "savings", owner: "Sam" });
  db.close();
  const server = await startServer({ port: 0, dbPath: path });
  const { host } = new URL(server.url);
  const ask = (method: string, at: string, headers: Record<string, string>, body?: object) =>
    new Promise<{ status: number; text: string }>((done, fail) => {
      const req = request(`${server.url}${at}`, { method, headers: { host, ...(body && { "content-type": "application/json" }), ...headers } }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => { text += c; }).on("end", () => done({ status: res.statusCode!, text }));
      });
      req.on("error", fail).end(body && JSON.stringify(body));
    });
  const READS = ["/", "/api/month", "/api/transactions", "/api/budgets", "/api/recurring", "/api/merchant", "/api/sync"];
  const WRITES = ["/api/budgets", "/api/needs", "/api/recurring", "/api/merchant", "/api/paystub", "/api/sync", "/api/people", "/api/accounts", `/api/accounts/${account}/import`, `/api/accounts/${account}/positions`, `/api/accounts/${account}/vesting`];
  // Nobody, each of the household, everyone by other names, and somebody who isn't there.
  const NAMES = [undefined, "Alex", "Sam", "joint", "", "*", "Nobody"];
  const named = (at: string, name?: string) => (name === undefined ? at : `${at}?owner=${encodeURIComponent(name)}&who=${encodeURIComponent(name)}`);
  const sent = (name?: string) => (name === undefined ? {} : { owner: name, who: name });
  try {
    for (const name of NAMES) {
      // What the gate refuses, it refuses in the same words whoever is named, and before the name is looked at.
      for (const at of READS) {
        const res = await ask("GET", named(at, name), { host: "evil.example" });
        assert.deepEqual(res, await ask("GET", at, { host: "evil.example" }), `${at} ${name}`);
        assert.equal(res.status, 403);
      }
      for (const at of WRITES) for (const from of [{ host: "evil.example" }, { origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
        const res = await ask("POST", named(at, name), from, sent(name));
        assert.deepEqual(res, await ask("POST", at, from, {}), `${at} ${name}`);
        assert.equal(res.status, 403);
      }
      // And what it lets in, it lets in whoever is named. These say nothing that could be done, so nothing is.
      for (const at of READS) assert.notEqual((await ask("GET", named(at, name), {})).status, 403, `${at} ${name}`);
      for (const at of WRITES) assert.notEqual((await ask("POST", named(at, name), {}, sent(name))).status, 403, `${at} ${name}`);
    }

    // One person's view is narrower, and the rest is one request away, to look at and to change.
    const accounts = async (query: string) => (JSON.parse((await ask("GET", `/api/month${query}`, {})).text) as { accounts: { name: string }[] }).accounts.map((a) => a.name).sort();
    assert.deepEqual([await accounts("?owner=Sam"), await accounts("?owner=Alex"), await accounts("")], [["Sam Savings"], ["Alex Savings"], ["Alex Savings", "Sam Savings"]]);
    assert.equal((await ask("PATCH", `/api/accounts/${account}?owner=Sam`, {}, { name: "Alex Cash" })).status, 200);
    assert.deepEqual(await accounts(""), ["Alex Cash", "Sam Savings"]);
  } finally {
    await server.close();
  }
});
