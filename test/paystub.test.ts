import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { openDb, openReadOnly } from "../src/db.ts";
import { DEMO_MARKER } from "../src/demo-path.ts";
import { addIncomeEvent } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { pdfText, readPayStub, redact } from "../src/paystub.ts";
import { startServer } from "../src/server.ts";
import { addMonths } from "../src/spending.ts";
import { pdf } from "./helpers/samples.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-paystub-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Two layouts in the style of the common payroll services: figures beside their labels with the
// year to date after them, and a summary laid out as a table with the labels in a row of their own.
const BESIDE = `
  ACME CORP                                   Earnings Statement
  Employee ID: 48213      SSN: XXX-XX-1234    Pay Date: 12/04/2026
  Period Beginning: 11/16/2026   Period Ending: 11/30/2026

  Earnings          rate      hours     this period     year to date
  Regular          55.00      80.00        4,400.00        96,800.00
  Gross Pay                               $4,400.00        96,800.00

  Deductions   Statutory
  Federal Income Tax                        -610.00        13,420.00
  Social Security Tax                       -272.80         6,001.60
  Medicare Tax                               -63.80         1,403.60
  CA State Income Tax                       -198.00         4,356.00
  CA SDI                                     -52.80         1,161.60
  Other
  401(k)                                    -220.00         4,840.00
  401(k) Employer Match                      110.00         2,420.00
  Medical                                    -82.60         1,817.20
  Net Pay                                 $2,900.00
  Checking  Acct ******6789   routing 123456789              2,900.00
`;
const TABLE = `
  Example Works Inc.
  Name               Company               Pay Period Begin    Pay Period End    Check Date
  Sam Rivera         Example Works Inc.   11/16/2026          11/30/2026        Dec 5, 2026

                     Gross Pay      Pre Tax Deductions      Employee Taxes      Post Tax Deductions      Net Pay
  Current             3,083.33                  150.00              742.10                     0.00     2,191.23
  YTD                70,916.59                3,450.00           17,068.30                     0.00    50,398.29

  Employee Taxes                          Amount          YTD
  OASDI                                   191.17      4,396.91
  Medicare                                 44.71      1,028.33
  Federal Withholding                     338.00      7,774.00
  State Tax - CA                          131.22      3,018.06
  CA SDI - CASDI                           37.00        851.00
  Pre Tax Deductions
  HSA                                     150.00      3,450.00
  Federal taxable wages                 2,933.33     67,466.59
`;

test("a pay stub's figures are found by their labels, in either common layout", () => {
  assert.deepEqual(readPayStub(BESIDE), {
    paid_on: "2026-12-04",
    cents: { gross: 440000, federal: 61000, social_security: 27280, medicare: 6380, state: 19800, sdi: 5280, pretax_401k: 22000, net: 290000 },
    extra: { match_401k: 11000 },
    found: ["gross", "federal", "state", "social_security", "medicare", "sdi", "pretax_401k", "net"],
  });
  assert.deepEqual(readPayStub(TABLE), {
    paid_on: "2026-12-05",
    cents: { gross: 308333, net: 219123, social_security: 19117, medicare: 4471, federal: 33800, state: 13122, sdi: 3700, hsa: 15000 },
    extra: {},
    found: ["gross", "federal", "state", "social_security", "medicare", "sdi", "hsa", "net"],
  });
  // Nothing recognisable is nothing found, not a guess.
  assert.deepEqual(readPayStub("Thank you for your business\nInvoice total 120.00"), { paid_on: null, cents: {}, extra: {}, found: [] });
});

test("a stub with two tables side by side, year-to-date-only lines and taxes named by their heading", () => {
  // Earnings on the left, taxes and deductions on the right, every name and figure invented. One line of text holds
  // a row of each, so the gross pay shares its line with the 401(k), and the take-home pay with the employer's match.
  const text = readFileSync(new URL("./fixtures/stub-two-tables.txt", import.meta.url), "utf8");
  assert.ok(text.includes(`${DEMO_MARKER.key}=${DEMO_MARKER.value}`), "the fixture says it is made up");
  const expected = {
    paid_on: "2026-06-05",
    cents: { gross: 400000, federal: 40000, social_security: 25000, medicare: 6000, state: 14000, pretax_401k: 20000, net: 280000 },
    // The employer's match has only a year-to-date figure.
    extra: {},
    found: ["gross", "federal", "state", "social_security", "medicare", "pretax_401k", "net"],
  };
  assert.deepEqual(readPayStub(text), expected);
  assert.deepEqual(readPayStub(text, 280000), expected);
  // A tax line that doesn't say whose tax it is goes by the heading above it, and a later heading ends that.
  const headed = ["Taxes: Federal", "  Withholding Tax     400.00-    4,000.00-", "Taxes: California", "  Withholding Tax     140.00-    1,400.00-", "  State Disability     40.00-      400.00-",
    "Other Deductions", "  Withholding          10.00-      100.00-", "  Health Savings Acct  50.00-      500.00-"];
  assert.deepEqual(readPayStub(headed.join("\n")).cents, { federal: 40000, state: 14000, sdi: 4000, hsa: 5000 });
  // A year-to-date "Net Pay" line of another kind, above the real one, is not the take-home pay.
  const nets = ["Gross Pay           4,000.00    40,000.00", "Net Pay Advance                    500.00", "Total Net Pay       2,800.00    28,000.00"];
  assert.deepEqual(readPayStub(nets.join("\n")).cents, { gross: 400000, net: 280000 });
  // Nothing withheld this period, only a year-to-date figure: that is not this period's tax.
  const lines = ["Gross Pay                  4,400.00     96,800.00", "Federal Income Tax                      13,420.00", "Medicare Tax                  63.80      1,403.60", "Net Pay                    4,336.20"];
  assert.deepEqual(readPayStub(lines.join("\n")).cents, { gross: 440000, medicare: 6380, net: 433620 });
  // When two lines could be the take-home pay, the one that matches the bank deposit is it.
  assert.equal(readPayStub("Net Pay Advance    500.00\nNet Pay to Checking    2,900.00", 290000).cents.net, 290000);
});

test("Social Security and account numbers are taken out of a stub's text; money is left alone", () => {
  const clean = redact("SSN 123-45-6789 or XXX-XX-6789, acct ******6789, routing 123456789, employee 48213, gross 1,234,567.89 and 4400.00 on 12/04/2026");
  assert.equal(clean.text, "SSN [removed] or [removed], acct [removed], routing [removed], employee 48213, gross 1,234,567.89 and 4400.00 on 12/04/2026");
  assert.equal(clean.removed, 4);
});

const hasPdfToText = (() => { try { execFileSync("pdftotext", ["-v"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("each paycheck asks for its own pay stub, and a stub replaces that one deposit", async () => {
  const dbPath = join(dir, "stubs.db");
  const server = await startServer({ port: 0, dbPath });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const income = async () => ((await (await fetch(`${server.url}/api/month`)).json()) as Record<string, any>).income;
  const now = today().slice(0, 7);

  try {
    const checking = (await post("/api/accounts", { name: "Checking", type: "checking", balance: 1000 })).body.id as number;
    const csv = ["Date,Description,Amount", `${now}-01,ACME CORP PAYROLL 0042,2900.00`, `${now}-02,ACME CORP PAYROLL 0043,2900.00`, `${now}-02,Old Client LLC,500.00`].join("\n");
    await post(`/api/accounts/${checking}/import`, { csv, commit: true });

    // No stream, no stub to ask for: it starts once the payer is known to be a W-2 job. A 1099 client never has one.
    assert.deepEqual((await income()).stubs, { wanted: 0, suggested: 0, to_tie: 0, streams: [] });
    await post("/api/merchant", { key: "acme corp payroll", flow: "in", new_source: { name: "Acme", kind: "w2" } });
    await post("/api/merchant", { key: "old client llc", flow: "in", new_source: { name: "Old Client", kind: "1099" } });
    let inc = await income();
    assert.deepEqual([inc.stubs.wanted, inc.stubs.streams.length, inc.stubs.streams[0].source.name], [2, 1, "Acme"]);
    assert.deepEqual(inc.stubs.streams[0].deposits.map((d: any) => [d.posted_on, d.amount_cents, d.status]), [[`${now}-02`, 290000, "wanted"], [`${now}-01`, 290000, "wanted"]]);
    const [second, first] = inc.stubs.streams[0].deposits.map((d: any) => d.transaction_id) as [number, number];

    // The stub's figures, confirmed, become that paycheck: gross with what was withheld, in place of its deposit.
    const values = { paid_on: `${now}-01`, gross: "4,400.00", federal: "610", state: 198, social_security: "272.80", medicare: "63.80", sdi: "52.80", pretax_401k: "220", net: "2900" };
    assert.equal((await post("/api/paystub", { transaction_id: first, commit: true, values: { ...values, gross: "" } })).status, 400);
    assert.equal((await post("/api/paystub", { transaction_id: first, commit: true, values: { ...values, gross: "3000" } })).status, 400); // more taken out than was paid
    assert.equal((await post("/api/paystub", { transaction_id: first, commit: true, values })).status, 200);
    assert.equal((await post("/api/paystub", { transaction_id: first, commit: true, values })).status, 409);
    inc = await income();
    assert.deepEqual(inc.stubs.streams[0].deposits.map((d: any) => [d.status, d.stub?.gross_cents ?? null, d.stub?.net_cents ?? null]), [["wanted", null, null], ["on_file", 440000, 290000]]);
    // The other paycheck of the month is still take-home from the bank, and still wants its stub.
    assert.deepEqual([inc.stubs.wanted, inc.gross_cents, inc.from_bank.year_cents, inc.total_cents], [1, 440000, 340000, 780000]);
    assert.deepEqual(inc.from_bank.payers.map((p: any) => [p.payer, p.amount_cents]), [["old client llc", 50000], ["acme corp payroll", 290000]].sort((a: any, b: any) => b[1] - a[1]));
    const stored = openReadOnly(dbPath);
    assert.deepEqual({ ...(stored.prepare("SELECT paid_on, type, federal_withheld_cents, pretax_401k_cents, net_cents, transaction_id FROM income_events").get() as object) },
      { paid_on: `${now}-01`, type: "paycheck", federal_withheld_cents: 61000, pretax_401k_cents: 22000, net_cents: 290000, transaction_id: first });
    stored.close();

    // A deposit with no stub can be told so; a stub recorded by mistake can be taken back.
    await post("/api/paystub", { transaction_id: second, skip: true });
    inc = await income();
    assert.deepEqual([inc.stubs.wanted, inc.stubs.streams[0].deposits[0].status, inc.from_bank.year_cents], [0, "skipped", 340000]);
    await post("/api/paystub", { transaction_id: second, skip: false });
    await post("/api/paystub", { remove: inc.stubs.streams[0].deposits[1].stub.id });
    inc = await income();
    assert.deepEqual([inc.stubs.wanted, inc.gross_cents, inc.from_bank.year_cents], [2, 0, 630000]);
    assert.equal((await post("/api/paystub", { remove: 999 })).status, 404);
    assert.equal((await post("/api/paystub", { transaction_id: 999, skip: true })).status, 404);

    // Reading the PDF: the figures come back for the form, and the numbers that must not travel are gone.
    assert.equal((await post("/api/paystub", { transaction_id: first, file: Buffer.from("not a pdf").toString("base64") })).status, 400);
    if (hasPdfToText) {
      const file = pdf([
        [40, 740, "ACME CORP"], [300, 740, "Pay Date: 12/04/2026"], [40, 725, "SSN: 123-45-6789"], [300, 725, "Account ******6789"],
        [40, 690, "Gross Pay"], [300, 690, "4,400.00"], [420, 690, "96,800.00"],
        [40, 675, "Federal Income Tax"], [300, 675, "-610.00"], [420, 675, "13,420.00"],
        [40, 660, "Medicare Tax"], [300, 660, "-63.80"], [420, 660, "1,403.60"],
        [40, 645, "Net Pay"], [300, 645, "2,900.00"],
      ]).toString("base64");
      const read = (await post("/api/paystub", { transaction_id: first, file })).body;
      assert.deepEqual([read.committed, read.paid_on, read.cents, read.removed, read.unreadable], [false, "2026-12-04", { gross: 440000, federal: 61000, medicare: 6380, net: 290000 }, 2, false]);
      assert.deepEqual(read.missing, ["State tax", "Social Security", "State disability", "401(k)", "HSA"]);
      assert.ok(!read.text.includes("6789") && read.text.includes("[removed]"));
      assert.deepEqual([read.deposit.amount_cents, read.source.name], [290000, "Acme"]);
      // Reading changed nothing.
      assert.equal((await income()).stubs.wanted, 2);
    }
  } finally {
    server.close();
  }
});

test("what a stub says went into the 401(k) and HSA is suggested for the stream's accounts, and only added when accepted", async () => {
  const server = await startServer({ port: 0, dbPath: join(dir, "contributions.db") });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const month = async () => (await (await fetch(`${server.url}/api/month`)).json()) as Record<string, any>;
  const balance = async (id: number) => (await month()).accounts.find((a: any) => a.id === id).balance_cents as number;
  const now = today().slice(0, 7);
  const earlier = `${addMonths(now, -1)}-15`;

  try {
    const account = async (name: string, type: string, amount: number) => (await post("/api/accounts", { name, type, balance: amount })).body.id as number;
    const checking = await account("Checking", "checking", 1000);
    const [k, k2, h] = [await account("Work 401k", "401k", 10000), await account("Old 401k", "401k", 500), await account("HSA", "hsa", 2000)];
    await post(`/api/accounts/${checking}/import`, { csv: `Date,Description,Amount\n${now}-01,ACME CORP PAYROLL 0042,2900.00\n${earlier},ACME CORP PAYROLL 0041,2900.00\n`, commit: true });
    await post("/api/merchant", { key: "acme corp payroll", flow: "in", new_source: { name: "Acme", kind: "w2" } });
    const deposits = async () => (await month()).income.stubs.streams[0].deposits as any[];
    const [latest, previous] = (await deposits()).map((d) => d.transaction_id) as [number, number];

    // Saving a stub leaves suggestions and touches no account. Yours and the employer's go in together.
    const values = { gross: "4400", federal: "610", pretax_401k: "220", match_401k: "110", hsa: "100", hsa_employer: "50", net: "2900" };
    assert.equal((await post("/api/paystub", { transaction_id: latest, commit: true, values: { ...values, paid_on: today() } })).status, 200);
    let made = (await deposits())[0].contributions;
    assert.deepEqual(made.map((c: any) => [c.kind, c.amount_cents, c.employer_cents, c.account_id, c.state]), [["401k", 33000, 11000, null, "suggested"], ["hsa", 15000, 5000, null, "suggested"]]);
    assert.deepEqual([(await month()).income.stubs.suggested, await balance(k), await balance(h)], [2, 1000000, 200000]);
    const [to401k, toHsa] = made.map((c: any) => c.id) as [number, number];

    // It needs an account before it can be accepted; accepting adds it to that account's balance, once.
    assert.equal((await post("/api/paystub", { contribution: to401k, apply: true })).status, 400);
    assert.equal((await post("/api/paystub", { contribution: to401k, account_id: checking + 99 })).status, 400);
    assert.equal((await post("/api/paystub", { contribution: to401k, account_id: k })).status, 200);
    assert.equal(await balance(k), 1000000);
    assert.deepEqual((await post("/api/paystub", { contribution: to401k, apply: true })).body.applied, { account_id: k, balance_cents: 1033000, as_of: today() });
    assert.equal((await post("/api/paystub", { contribution: to401k, apply: true })).status, 400);
    // One that isn't wanted can be set aside, and the account is left alone.
    await post("/api/paystub", { contribution: toHsa, account_id: h, dismiss: true });
    made = (await deposits())[0].contributions;
    assert.deepEqual([made.map((c: any) => c.state), await balance(k), await balance(h), (await month()).income.stubs.suggested], [["applied", "dismissed"], 1033000, 200000, 0]);

    // The next stub from the same stream suggests the same accounts, and still adds nothing by itself.
    assert.equal((await post("/api/paystub", { transaction_id: previous, commit: true, values: { ...values, paid_on: earlier } })).status, 200);
    assert.deepEqual((await month()).income.stubs.streams[0].accounts, { "401k": k, hsa: h });
    made = (await deposits())[1].contributions;
    assert.deepEqual(made.map((c: any) => [c.kind, c.account_id, c.account, c.state]), [["401k", k, "Work 401k", "suggested"], ["hsa", h, "HSA", "suggested"]]);
    assert.deepEqual([await balance(k), await balance(h)], [1033000, 200000]);
    // That paycheck is older than the balances on record, which came from the accounts and already include it.
    assert.deepEqual(made.map((c: any) => c.newer_balance), [today(), today()]);
    assert.equal((await post("/api/paystub", { contribution: made[0].id, apply: true })).status, 400);
    // A deposit of the same amount in the account's own transactions is the contribution, seen from the other side.
    await post(`/api/accounts/${h}/import`, { csv: `Date,Description,Amount\n${addMonths(now, -1)}-16,Payroll contribution,100.00\n`, commit: true });
    assert.deepEqual((await deposits())[1].contributions[1].seen, { posted_on: `${addMonths(now, -1)}-16`, amount_cents: 10000 });
    // Pointing a suggestion at another account is what the stream remembers from then on.
    await post("/api/paystub", { contribution: made[0].id, account_id: k2 });
    assert.deepEqual((await month()).income.stubs.streams[0].accounts, { "401k": k2, hsa: h });

    // Taking a stub back takes its suggestions with it; a balance already raised stays as it is.
    await post("/api/paystub", { remove: (await deposits())[0].stub.id });
    assert.deepEqual([(await deposits())[0].contributions, await balance(k)], [[], 1033000]);
  } finally {
    server.close();
  }
});

test("a pay stub can be saved before its paycheck is in the bank records; it is tied to the deposit only when asked, and no pay is counted twice meanwhile", async () => {
  const dbPath = join(dir, "untied.db");
  const server = await startServer({ port: 0, dbPath });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const income = async () => ((await (await fetch(`${server.url}/api/month`)).json()) as Record<string, any>).income;
  const now = today().slice(0, 7);

  try {
    assert.equal((await post("/api/people", { people: [{ name: "Sam", birth_year: 1990 }] })).status, 200);
    const checking = (await post("/api/accounts", { name: "Checking", type: "checking", balance: 1000 })).body.id as number;
    await post("/api/accounts", { name: "Work 401k", type: "401k", balance: 10000 });

    // No transactions anywhere, and no employer yet: the stub brings its employer with it.
    const values = { paid_on: `${now}-01`, gross: "4,400.00", federal: "610", state: 198, social_security: "272.80", medicare: "63.80", sdi: "52.80", pretax_401k: "220", net: "2900", match_401k: "110" };
    const from = { new_source: { name: "Acme" } };
    for (const [why, body, expected] of [
      ["no employer", { commit: true, values }, /which employer/],
      ["an employer that is not there", { commit: true, values, source_id: 999 }, /no longer on record/],
      ["no take-home pay", { commit: true, ...from, values: { ...values, net: "" } }, /take-home pay\. It is how this paycheck is recognised/],
      ["no pay date", { commit: true, ...from, values: { ...values, paid_on: "" } }, /pay date shown on the stub/],
      ["more taken out than was paid", { commit: true, ...from, values: { ...values, gross: "3000" } }, /more than the gross pay/],
    ] as [string, object, RegExp][]) {
      const refused = await post("/api/paystub", body);
      assert.ok(refused.status >= 400, why);
      assert.match(refused.body.error, expected, why);
    }
    assert.deepEqual((await income()).stubs.streams, [], "a refused stub leaves no employer behind");
    const saved = await post("/api/paystub", { commit: true, ...from, values });
    assert.deepEqual([saved.status, saved.body.committed, saved.body.source.name], [200, true, "Acme"]);
    assert.equal((await post("/api/paystub", { commit: true, source_id: saved.body.source.id, values })).status, 409, "the same stub twice");

    let inc = await income();
    let stream = inc.stubs.streams[0];
    assert.deepEqual([inc.stubs.streams.length, stream.source.name, stream.source.owner, stream.deposits.length, inc.stubs.wanted, inc.stubs.to_tie], [1, "Acme", "Sam", 0, 0, 0]);
    assert.deepEqual(stream.untied.map((u: any) => [u.id, u.paid_on, u.gross_cents, u.net_cents, u.deposit]), [[saved.body.id, `${now}-01`, 440000, 290000, null]]);
    // What it says went into the 401(k) is suggested as for any other stub, and it counts as entered pay.
    assert.deepEqual(stream.untied[0].contributions.map((c: any) => [c.kind, c.amount_cents, c.employer_cents, c.state]), [["401k", 33000, 11000, "suggested"]]);
    assert.deepEqual([inc.gross_cents, inc.from_bank.year_cents, inc.total_cents, inc.stubs.suggested], [440000, 0, 440000, 1]);

    // The bank records catch up: that paycheck, and a second one of another amount in the same month.
    await post(`/api/accounts/${checking}/import`, { csv: ["Date,Description,Amount", `${now}-01,ACME CORP PAYROLL 0042,2900.00`, `${now}-02,ACME CORP PAYROLL 0043,3100.00`].join("\n"), commit: true });
    inc = await income();
    stream = inc.stubs.streams[0];
    const [second, first] = stream.deposits as any[];
    // Nothing was tied. The month's deposits are not added on top of the stub, and each line says why.
    assert.deepEqual(stream.deposits.map((x: any) => [x.posted_on, x.status, x.covered_by.map((c: any) => c.id), x.match?.id ?? null]), [[`${now}-02`, "entered", [saved.body.id], null], [`${now}-01`, "entered", [saved.body.id], saved.body.id]]);
    assert.deepEqual([stream.untied[0].deposit, inc.stubs.to_tie, inc.stubs.wanted], [{ transaction_id: first.transaction_id, posted_on: `${now}-01` }, 1, 0]);
    assert.deepEqual([inc.gross_cents, inc.from_bank.year_cents, inc.total_cents], [440000, 0, 440000]);

    // Tied when asked, to a deposit of its own stream that has no stub. Then the stub is that one paycheck, and the other counts again.
    assert.equal((await post("/api/paystub", { tie: 999, transaction_id: first.transaction_id })).status, 409);
    assert.equal((await post("/api/paystub", { tie: saved.body.id, transaction_id: 999 })).status, 404);
    assert.equal((await post("/api/paystub", { tie: saved.body.id, transaction_id: first.transaction_id })).status, 200);
    assert.equal((await post("/api/paystub", { tie: saved.body.id, transaction_id: second.transaction_id })).status, 409);
    inc = await income();
    stream = inc.stubs.streams[0];
    assert.deepEqual(stream.deposits.map((x: any) => [x.status, x.stub?.id ?? null, x.covered_by.length, x.contributions.length]), [["wanted", null, 0, 0], ["on_file", saved.body.id, 0, 1]]);
    assert.deepEqual([stream.untied.length, inc.stubs.to_tie, inc.stubs.wanted, inc.gross_cents, inc.from_bank.year_cents, inc.total_cents], [0, 0, 1, 440000, 310000, 750000]);

    // A stub for the other paycheck, saved against the employer already here, finds its deposit at once; taken back, the deposit asks again.
    const other = await post("/api/paystub", { commit: true, source_id: stream.source.id, values: { paid_on: `${now}-02`, gross: "4600", federal: "700", net: "3100" } });
    assert.equal(other.status, 200);
    inc = await income();
    assert.deepEqual([inc.stubs.streams[0].deposits[0].status, inc.stubs.streams[0].deposits[0].match.id, inc.stubs.to_tie, inc.from_bank.year_cents], ["entered", other.body.id, 1, 0]);
    assert.equal((await post("/api/paystub", { remove: other.body.id })).status, 200);
    inc = await income();
    assert.deepEqual([inc.stubs.streams[0].deposits[0].status, inc.stubs.streams[0].untied.length, inc.from_bank.year_cents], ["wanted", 0, 310000]);

    // A stub from another stream is not tied to this stream's deposit.
    const elsewhere = await post("/api/paystub", { commit: true, new_source: { name: "Globex" }, values: { paid_on: `${now}-02`, gross: "4000", net: "3100" } });
    assert.match((await post("/api/paystub", { tie: elsewhere.body.id, transaction_id: second.transaction_id })).body.error, /another income stream, and this deposit belongs to Acme/);

    // With two people, a new employer has to say whose pay it is.
    const sam = ((await (await fetch(`${server.url}/api/month`)).json()) as any).people[0].id as number;
    assert.equal((await post("/api/people", { people: [{ id: sam, name: "Sam", birth_year: 1990 }, { name: "Robin", birth_year: 1991, relationship: "partner" }] })).status, 200);
    assert.match((await post("/api/paystub", { commit: true, new_source: { name: "Initech" }, values })).body.error, /Say whose pay this is/);
    const robins = await post("/api/paystub", { commit: true, new_source: { name: "Initech", owner: "Robin" }, values });
    assert.equal(robins.status, 200);
    assert.equal((await income()).stubs.streams.find((s: any) => s.source.name === "Initech").source.owner, "Robin");

    // Reading a stub's PDF needs no deposit either, and writes nothing.
    assert.equal((await post("/api/paystub", { file: Buffer.from("not a pdf").toString("base64") })).status, 400);
    if (hasPdfToText) {
      const file = pdf([[40, 740, "ACME CORP"], [300, 740, "Pay Date: 12/04/2026"], [40, 725, "SSN: 123-45-6789"], [40, 690, "Gross Pay"], [300, 690, "4,400.00"], [40, 645, "Net Pay"], [300, 645, "2,900.00"]]).toString("base64");
      const read = (await post("/api/paystub", { file })).body;
      assert.deepEqual([read.committed, read.paid_on, read.cents, read.removed, "deposit" in read], [false, "2026-12-04", { gross: 440000, net: 290000 }, 1, false]);
      assert.ok(!read.text.includes("6789"));
    }
  } finally {
    server.close();
  }
});

test("only a pay stub is removed or tied as one: income entered by hand is refused and left where it is", async () => {
  const dbPath = join(dir, "by-hand.db");
  const server = await startServer({ port: 0, dbPath });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const events = () => {
    const db = openReadOnly(dbPath);
    try { return (db.prepare("SELECT id FROM income_events ORDER BY id").all() as { id: number }[]).map((e) => e.id); } finally { db.close(); }
  };
  const now = today().slice(0, 7);

  try {
    assert.equal((await post("/api/people", { people: [{ name: "Sam", birth_year: 1990 }] })).status, 200);
    const checking = (await post("/api/accounts", { name: "Checking", type: "checking", balance: 1000 })).body.id as number;
    // Two stubs: one waiting for its deposit, one that belongs to a deposit. And two deposits with no stub.
    const waiting = await post("/api/paystub", { commit: true, new_source: { name: "Acme" }, values: { paid_on: `${now}-01`, gross: "4400", net: "2900" } });
    assert.equal(waiting.status, 200);
    await post(`/api/accounts/${checking}/import`, { csv: ["Date,Description,Amount", `${now}-02,ACME CORP PAYROLL 0043,3100.00`, `${now}-02,ACME CORP PAYROLL 0044,1200.00`, `${now}-02,ACME CORP PAYROLL 0045,1300.00`].join("\n"), commit: true });
    const deposits = ((await (await fetch(`${server.url}/api/month`)).json()) as any).income.stubs.streams[0].deposits as any[];
    const deposit = (cents: number) => deposits.find((x) => x.amount_cents === cents).transaction_id as number;
    const tied = await post("/api/paystub", { commit: true, transaction_id: deposit(310000), values: { paid_on: `${now}-02`, gross: "4600" } });
    assert.equal(tied.status, 200);

    // Income entered by hand, as `fin income add` enters it: pay, a bonus, and a vest. None of them came from a pay stub.
    const db = openDb(dbPath);
    const byHand = [
      addIncomeEvent(db, { source: "Acme", paidOn: `${now}-02`, type: "paycheck", grossCents: 500000, federalWithheldCents: 80000 }),
      addIncomeEvent(db, { source: "Acme", paidOn: `${now}-02`, type: "bonus", grossCents: 120000 }),
    ];
    const vest = addIncomeEvent(db, { source: "Acme", paidOn: `${now}-02`, type: "rsu_vest", grossCents: 2000000, symbol: "ACME", shares: 100 });
    db.close();
    const all = [waiting.body.id, tied.body.id, ...byHand, vest];
    assert.deepEqual(events(), all);

    // Asked to remove them as pay stubs, the app refuses and says why. They are all still there.
    for (const id of byHand) {
      const refused = await post("/api/paystub", { remove: id });
      assert.deepEqual([refused.status, refused.body.error], [400, "That income was entered by hand and is not a pay stub, so it can't be removed or tied to a deposit here."]);
    }
    assert.deepEqual([(await post("/api/paystub", { remove: vest })).status, (await post("/api/paystub", { remove: 999 })).status], [404, 404]);
    assert.deepEqual(events(), all);
    // Nor can one be made into a stub by tying it to a deposit, which would be a way round.
    for (const id of byHand) {
      const refused = await post("/api/paystub", { tie: id, transaction_id: deposit(120000) });
      assert.deepEqual([refused.status, /entered by hand and is not a pay stub/.test(refused.body.error)], [400, true]);
      assert.equal((await post("/api/paystub", { remove: id })).status, 400);
    }
    assert.deepEqual(events(), all);

    // Pay stubs are removed as before, both kinds: the one with a deposit and the one still waiting for it.
    assert.deepEqual([(await post("/api/paystub", { remove: tied.body.id })).status, (await post("/api/paystub", { remove: waiting.body.id })).status], [200, 200]);
    assert.deepEqual(events(), [...byHand, vest]);
  } finally {
    server.close();
  }
});

/** Runs `inside` with a stand-in for pdftotext first on the PATH: a shell script, given the folder its PID is written to. */
async function withPdfToText<T>(script: string, inside: (pidAt: string) => Promise<T>): Promise<T> {
  const bin = mkdtempSync(join(dir, "bin-"));
  const pidAt = join(bin, "pid");
  writeFileSync(join(bin, "pdftotext"), `#!/bin/sh\necho $$ > '${pidAt}'\n${script}\n`);
  chmodSync(join(bin, "pdftotext"), 0o700);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ""}`;
  try {
    return await inside(pidAt);
  } finally {
    process.env.PATH = path;
  }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const PDF = Buffer.from("%PDF-1.4 a pay stub").toString("base64");

test("Hearth answers everyone else while pdftotext reads a stub, and one that hangs is killed outright after 15 seconds", async () => {
  const server = await startServer({ port: 0, dbPath: join(dir, "slow.db") });
  const stub = async () => {
    const res = await fetch(`${server.url}/api/paystub`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file: PDF }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  // Asks for the month every quarter second until `until` settles, and gives the longest any answer took.
  const meanwhile = async (until: Promise<unknown>) => {
    let done = false, longest = 0, asked = 0;
    void until.finally(() => { done = true; });
    while (!done) {
      const at = performance.now();
      assert.equal((await fetch(`${server.url}/api/month`)).status, 200);
      longest = Math.max(longest, performance.now() - at);
      asked++;
      await new Promise((r) => setTimeout(r, 250));
    }
    return { longest, asked };
  };

  try {
    // Slow but sound: two seconds, then the text. The month is answered all the while, and the stub is read.
    await withPdfToText("cat > /dev/null; sleep 2; printf '  Gross Pay     4,400.00\\n  Net Pay     2,900.00\\n'", async () => {
      const read = stub();
      const others = await meanwhile(read);
      const { status, body } = await read;
      assert.deepEqual([status, body.cents], [200, { gross: 440000, net: 290000 }]);
      assert.ok(others.asked >= 5 && others.longest < 1000, JSON.stringify(others));
    });

    // One that never ends, and pays no heed to being asked to stop: it is killed after 15 seconds, the stub gets an
    // answer it can show, and no one else waited on it.
    await withPdfToText("trap '' TERM\nexec sleep 300", async (pidAt) => {
      const at = performance.now();
      const read = stub();
      const others = await meanwhile(read);
      const { status, body } = await read;
      const took = performance.now() - at;
      assert.deepEqual([status, body.error], [400, "That PDF couldn't be read. Type the figures in instead."]);
      assert.ok(took > 14_500 && took < 18_000, `took ${took} ms`);
      assert.ok(others.asked >= 40 && others.longest < 1000, JSON.stringify(others));
      const pid = Number(readFileSync(pidAt, "utf8"));
      assert.ok(pid > 0 && !alive(pid), `pdftotext ${pid} is still running`);
    });
  } finally {
    server.close();
  }
});

test("one that leaves something of its own holding the pipe open is still given up on at 15 seconds", async () => {
  // The sleep it leaves behind holds its output open. Node closes its end when it kills pdftotext, and Hearth gives up
  // at 16 seconds by itself should that ever not happen.
  await withPdfToText("sleep 300 &\necho $! > \"$(dirname \"$0\")/left\"\nwait", async (pidAt) => {
    const at = performance.now();
    try {
      await assert.rejects(pdfText(Buffer.from(PDF, "base64")), { message: "That PDF couldn't be read. Type the figures in instead" });
      const took = performance.now() - at;
      assert.ok(took > 14_500 && took < 16_500, `took ${took} ms`);
      assert.ok(!alive(Number(readFileSync(pidAt, "utf8"))));
    } finally {
      const left = Number(readFileSync(join(pidAt, "..", "left"), "utf8"));
      if (left > 0 && alive(left)) process.kill(left, "SIGKILL");
    }
  });
});

test("pdftotext that says too much, or reads none of the file, is stopped and the stub gets a message it can show", async () => {
  // Past 4 MB of text it is killed, and nothing it said is kept.
  await withPdfToText("exec head -c 5000000 /dev/zero", async (pidAt) => {
    await assert.rejects(pdfText(Buffer.from(PDF, "base64")), { message: "That PDF couldn't be read. Type the figures in instead" });
    assert.ok(!alive(Number(readFileSync(pidAt, "utf8"))));
  });
  // One that leaves without reading a large file: the rest of the file has nowhere to go, and that is no crash.
  const large = Buffer.concat([Buffer.from("%PDF-1.4 "), Buffer.alloc(4 * 1024 * 1024, 32)]);
  await withPdfToText("exit 1", async () => {
    await assert.rejects(pdfText(large), { message: "That PDF couldn't be read. Type the figures in instead" });
  });
  await withPdfToText("printf 'Net Pay 1.00'", async () => assert.equal(await pdfText(large), "Net Pay 1.00"));
  // Not on the PATH at all.
  const path = process.env.PATH;
  process.env.PATH = join(dir, "nowhere");
  try {
    await assert.rejects(pdfText(large), /needs the pdftotext tool/);
  } finally {
    process.env.PATH = path;
  }
});
