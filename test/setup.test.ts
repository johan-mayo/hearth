import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { openReadOnly } from "../src/db.ts";
import { today } from "../src/money.ts";
import { openDb } from "../src/db.ts";
import { addIncomeEvent, addIncomeSource } from "../src/ledger.ts";
import { startServer } from "../src/server.ts";
import { addMonths } from "../src/spending.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-setup-"));
after(() => rmSync(dir, { recursive: true, force: true }));

interface Month {
  accounts: { id: number; name: string; balance_cents: number; class: string; tax_treatment: string; owner: string; institution: string | null }[];
  closed_accounts: { id: number; name: string }[];
  net_worth: { net_worth_cents: number };
}

test("accounts can be set up, updated, and closed through the local server", async () => {
  const path = join(dir, "setup.db");
  const server = await startServer({ port: 0, dbPath: path });
  const send = (method: string, url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${server.url}${url}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const month = async () => (await (await fetch(`${server.url}/api/month`)).json()) as Month;
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;

  try {
    // Add: the first balance comes with the account, so it counts toward net worth at once.
    const added = await send("POST", "/api/accounts", { name: "  Example   Checking ", type: "checking", institution: "Acme CU", balance: "$1,250.50" });
    assert.equal(added.status, 201);
    const { id } = (await added.json()) as { id: number };
    const loan = await send("POST", "/api/accounts", { name: "Car loan", type: "loan", balance: 18400 });
    assert.equal(loan.status, 201);
    const loanId = ((await loan.json()) as { id: number }).id;

    let m = await month();
    assert.deepEqual(m.accounts.map((a) => [a.name, a.balance_cents, a.class]).sort(), [["Car loan", 1840000, "liability"], ["Example Checking", 125050, "asset"]]);
    assert.equal(m.net_worth.net_worth_cents, 125050 - 1840000);
    assert.equal(m.accounts.find((a) => a.id === id)!.owner, "joint");

    // What the form can get wrong comes back as a sentence, and nothing is half-written.
    const bad: [unknown, number, RegExp][] = [
      [{ name: "Savings", type: "piggybank", balance: 1 }, 400, /not an account type/],
      [{ name: "", type: "savings", balance: 1 }, 400, /name/],
      [{ name: "Savings", type: "savings", balance: "lots" }, 400, /number/],
      [{ name: "Savings", type: "savings", balance: 1, as_of: "2999-01-01" }, 400, /future/],
      [{ name: "example checking", type: "savings", balance: 1 }, 409, /already exists/],
    ];
    for (const [body, status, message] of bad) {
      const res = await send("POST", "/api/accounts", body);
      assert.equal(res.status, status, JSON.stringify(body));
      assert.match(await error(res), message);
    }
    assert.equal((await month()).accounts.length, 2);

    // Update: details, a balance for today, and a balance for an earlier day.
    assert.equal((await send("PATCH", `/api/accounts/${id}`, { name: "Checking", owner: "Alex", institution: "" })).status, 200);
    assert.equal((await send("PATCH", `/api/accounts/${id}`, { balance: "900" })).status, 200);
    assert.equal((await send("PATCH", `/api/accounts/${id}`, { balance: "700", as_of: "2026-01-31" })).status, 200);
    m = await month();
    const checking = m.accounts.find((a) => a.id === id)!;
    assert.deepEqual([checking.name, checking.owner, checking.institution, checking.balance_cents], ["Checking", "Alex", null, 90000]);
    const db = openReadOnly(path);
    assert.deepEqual(
      db.prepare("SELECT as_of, balance_cents FROM balance_snapshots WHERE account_id = ? ORDER BY as_of").all(id).map((r) => ({ ...r })),
      [{ as_of: "2026-01-31", balance_cents: 70000 }, { as_of: today(), balance_cents: 90000 }],
    );
    db.close();

    // A type can change within what you own, taking its usual tax treatment, but not across to a debt.
    assert.equal((await send("PATCH", `/api/accounts/${id}`, { type: "roth_ira" })).status, 200);
    assert.equal((await month()).accounts.find((a) => a.id === id)!.tax_treatment, "roth");
    const flipped = await send("PATCH", `/api/accounts/${id}`, { type: "loan" });
    assert.equal(flipped.status, 400);
    assert.match(await error(flipped), /can't be turned into a debt/);
    assert.equal((await send("PATCH", "/api/accounts/999", { name: "Ghost" })).status, 404);

    // Close and reopen.
    assert.equal((await send("PATCH", `/api/accounts/${loanId}`, { closed: true })).status, 200);
    m = await month();
    assert.deepEqual(m.accounts.map((a) => a.name), ["Checking"]);
    assert.deepEqual(m.closed_accounts.map((a) => a.name), ["Car loan"]);
    assert.equal(m.net_worth.net_worth_cents, 90000);
    assert.equal((await send("PATCH", `/api/accounts/${loanId}`, { closed: false })).status, 200);
    assert.equal((await month()).accounts.length, 2);

    // Another site can't make the browser change anything.
    const before = JSON.stringify(await month());
    assert.equal((await send("POST", "/api/accounts", { name: "Evil", type: "checking", balance: 1 }, { origin: "https://example.com" })).status, 403);
    // fetch won't send a made-up Host header, so the look-alike-domain case goes over a plain request.
    const viaOtherName = await new Promise<number>((done, fail) => {
      const req = request(`${server.url}/api/accounts/${id}`, { method: "PATCH", headers: { host: "evil.example:4780", "content-type": "application/json" } }, (res) => {
        res.resume();
        done(res.statusCode!);
      });
      req.on("error", fail).end(JSON.stringify({ closed: true }));
    });
    assert.equal(viaOtherName, 403);
    const form = await fetch(`${server.url}/api/accounts`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ name: "Evil", type: "checking", balance: 1 }) });
    assert.equal(form.status, 415);
    assert.equal((await fetch(`${server.url}/api/accounts`, { method: "DELETE" })).status, 405);
    assert.equal(JSON.stringify(await month()), before);
  } finally {
    server.close();
  }
});

test("a bank CSV can be previewed and imported through the local server", async () => {
  const path = join(dir, "import.db");
  const server = await startServer({ port: 0, dbPath: path });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const count = () => {
    const db = openReadOnly(path);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM transactions").get() as { n: number }).n;
    db.close();
    return n;
  };
  try {
    const { body: card } = await post("/api/accounts", { name: "Card", type: "credit_card", balance: 250 });
    const url = `/api/accounts/${card.id}/import`;
    // A card export: a preamble line, its own column names, and purchases listed as positive.
    const csv = ["Statement for card ending 1234", "Trans. Date,Merchant Name,Charge", "12/01/2026,GROCER,82.10", "12/02/2026,COFFEE,4.50", "12/02/2026,COFFEE,4.50", "12/03/2026,REFUND,-10.00", "bad date,OOPS,1.00"].join("\n");

    // Read with nothing to go on: the line of account details is skipped to reach the header, and
    // the answer says which columns it still can't place.
    const blind = await post(url, { csv });
    assert.equal(blind.status, 200);
    assert.deepEqual([blind.body.options.header_line, blind.body.options.columns.date, blind.body.missing], [2, "Trans. Date", ["amount (or debit/credit)"]]);
    assert.equal(count(), 0);

    // Told where the header is and which columns are which, the preview shows what would happen.
    const options = { header_line: 2, invert: true, columns: { amount: "Charge" } };
    const preview = await post(url, { csv, options });
    assert.deepEqual(
      [preview.body.committed, preview.body.missing, preview.body.rows, preview.body.new, preview.body.duplicates, preview.body.invalid_count],
      [false, [], 5, 4, 0, 1],
    );
    assert.deepEqual([preview.body.first, preview.body.last, preview.body.money_out_cents, preview.body.money_in_cents], ["2026-12-01", "2026-12-03", 9110, 1000]);
    assert.deepEqual(preview.body.sample[0], { posted_on: "2026-12-01", description: "GROCER", amount_cents: -8210, category: null, is_new: true });
    assert.equal(preview.body.options.columns.date, "Trans. Date"); // found without being told
    assert.equal(count(), 0);

    const done = await post(url, { csv, options, commit: true });
    assert.deepEqual([done.body.committed, done.body.new, done.body.duplicates], [true, 4, 0]);
    assert.equal(count(), 4);

    // Next month's file overlaps the last one. No options sent: the account remembers how to read it.
    const next = csv.replace("bad date,OOPS,1.00", "12/09/2026,BOOKS,20.00");
    const again = await post(url, { csv: next });
    assert.deepEqual([again.body.remembered, again.body.new, again.body.duplicates, again.body.options.invert], [true, 1, 4, true]);
    assert.equal((await post(url, { csv: next, commit: true })).body.new, 1);
    assert.equal(count(), 5);

    assert.equal((await post(url, {})).status, 400);
    assert.equal((await post("/api/accounts/999/import", { csv })).status, 404);
  } finally {
    server.close();
  }
});

test("a broker's positions export replaces an account's holdings", async () => {
  const path = join(dir, "positions.db");
  const server = await startServer({ port: 0, dbPath: path });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const month = async () => (await (await fetch(`${server.url}/api/month`)).json()) as Record<string, any>;
  try {
    const hsa = (await post("/api/accounts", { name: "HSA", type: "hsa", balance: 100 })).body.id as number;
    const k401 = (await post("/api/accounts", { name: "Acme 401(k) Plan", type: "401k", balance: 100 })).body.id as number;
    const brokerage = (await post("/api/accounts", { name: "Brokerage", type: "brokerage", balance: 100 })).body.id as number;

    // One file for every account at the broker, with a money-market fund marked by asterisks, a
    // pending line, a fund with no ticker, and a disclaimer underneath.
    const everything = [
      "Account Number,Account Name,Symbol,Description,Quantity,Last Price,Current Value,Cost Basis Total",
      'X11112222,Example Health Account,EXIDX,EXAMPLE 500 INDEX FUND,50.5,$200.00,"$10,100.00","$8,000.00"',
      "X11112222,Example Health Account,EXCSH**,EXAMPLE GOVERNMENT MONEY MARKET,,,$900.00,n/a",
      "X11112222,Example Health Account,Pending Activity,,,,$25.00,",
      "99999,ACME 401(K) PLAN,,EXAMPLE RETIREMENT 2055,1200,$50.00,$60000.00,$41000.00",
      "",
      '"The data and information in this spreadsheet is provided to you solely for your use."',
      '"Date downloaded 12/09/2026 9:00 PM ET"',
    ].join("\n");

    // Several accounts and none named like this one: it asks which, showing account numbers by their last four only.
    const which = await post(`/api/accounts/${hsa}/positions`, { csv: everything });
    assert.deepEqual([which.body.needs_account, which.body.account_values, which.body.positions], [true, ["ACME 401(K) PLAN", "Example Health Account"], []]);
    const byNumber = await post(`/api/accounts/${hsa}/positions`, { csv: everything, options: { header_line: 1, columns: { account: "Account Number" } } });
    assert.deepEqual(byNumber.body.account_values, ["…2222", "…9999"]);

    const options = { ...which.body.options, account_value: "Example Health Account" };
    const preview = await post(`/api/accounts/${hsa}/positions`, { csv: everything, options });
    assert.deepEqual(preview.body.positions.map((p: any) => [p.symbol, p.value_cents, p.quantity, p.cost_basis_cents, p.asset_class]), [
      ["EXIDX", 1010000, 50.5, 800000, null],
      ["EXCSH", 90000, null, null, "cash"], // recognised as cash from its description
    ]);
    assert.deepEqual([preview.body.total_cents, preview.body.sold, preview.body.committed], [1100000, [], false]);

    const done = await post(`/api/accounts/${hsa}/positions`, { csv: everything, options, classes: { EXIDX: "us_stock", EXCSH: "nonsense" }, set_balance: true, commit: true });
    assert.deepEqual([done.status, done.body.committed, done.body.balance_set], [200, true, true]);
    let m = await month();
    assert.equal(m.accounts.find((a: any) => a.id === hsa).balance_cents, 1100000);
    assert.deepEqual(m.investments.positions.map((p: any) => [p.symbol, p.value_cents, p.asset_class]), [["EXIDX", 1010000, "us_stock"], ["EXCSH", 90000, "cash"]]);

    // The 401(k) is named like its rows, so it needs no telling. Its fund has no ticker, so the name stands in.
    const plan = await post(`/api/accounts/${k401}/positions`, { csv: everything });
    assert.deepEqual([plan.body.needs_account, plan.body.options.account_value, plan.body.positions.map((p: any) => p.symbol)], [false, "ACME 401(K) PLAN", ["EXAMPLE RETIREMENT 2055"]]);

    // Next time: the account's rows are remembered, the fund's kind carries over, and what was sold goes to zero.
    const later = everything.replace('"$10,100.00"', '"$10,500.00"').replace(/^X11112222,Example Health Account,EXCSH.*\n/m, "");
    const again = await post(`/api/accounts/${hsa}/positions`, { csv: later });
    assert.deepEqual([again.body.remembered, again.body.needs_account], [true, false]);
    assert.deepEqual(again.body.positions.map((p: any) => [p.symbol, p.asset_class, p.previous_value_cents]), [["EXIDX", "us_stock", 1010000]]);
    assert.deepEqual(again.body.sold, [{ symbol: "EXCSH", asset_class: "cash", previous_value_cents: 90000 }]);
    await post(`/api/accounts/${hsa}/positions`, { csv: later, commit: true });
    m = await month();
    assert.deepEqual(m.investments.positions.map((p: any) => [p.symbol, p.value_cents]), [["EXIDX", 1050000]]);
    assert.equal(m.accounts.find((a: any) => a.id === hsa).balance_cents, 1100000); // balance untouched unless asked

    // A different broker: summary lines above the table, a total line below it.
    const other = ["Account Summary", "Account,Net Account Value", "Brokerage -1234,49000.00", "", "View Summary - PositionsSimple", "Symbol,Last Price $,Quantity,Price Paid $,Value $", "ACME,400.00,120,310.00,48000.00", "CASH,,,,1000.00", "TOTAL,,,,49000.00", "", "Generated at Dec 09 2026 09:00 PM ET"].join("\n");
    const broker = await post(`/api/accounts/${brokerage}/positions`, { csv: other });
    assert.deepEqual([broker.body.options.header_line, broker.body.missing, broker.body.total_cents], [6, [], 4900000]);
    assert.deepEqual(broker.body.positions.map((p: any) => [p.symbol, p.value_cents, p.asset_class]), [["ACME", 4800000, null], ["CASH", 100000, "cash"]]);

    assert.equal((await post(`/api/accounts/${hsa}/positions`, { csv: "nothing,useful\n1,2\n", commit: true })).status, 400);
  } finally {
    server.close();
  }
});

test("accounts can be listed first and filled in afterwards, one step at a time", async () => {
  const server = await startServer({ port: 0, dbPath: join(dir, "onboarding.db") });
  const send = async (method: string, url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const steps = async () => {
    const m = (await (await fetch(`${server.url}/api/month`)).json()) as { net_worth: { net_worth_cents: number }; accounts: { name: string; balance_as_of: string | null; steps: { kind: string; state: string }[] }[] };
    return { net: m.net_worth.net_worth_cents, steps: Object.fromEntries(m.accounts.map((a) => [a.name, a.steps.map((s) => `${s.kind} ${s.state}`).join(", ")])) };
  };

  try {
    // One bad entry stops the whole list, so the form can be corrected and sent again.
    const twice = await send("POST", "/api/accounts", { accounts: [{ name: "Checking", type: "checking" }, { name: "checking", type: "savings" }] });
    assert.deepEqual([twice.status, /Give each its own/.test(twice.body.error)], [409, true]);
    assert.equal((await send("POST", "/api/accounts", { accounts: [{ name: "Checking", type: "checking" }, { name: "Vault", type: "piggybank" }] })).status, 400);
    assert.equal((await send("POST", "/api/accounts", { accounts: [] })).status, 400);
    assert.deepEqual((await steps()).steps, {});

    const added = await send("POST", "/api/accounts", {
      accounts: [
        { name: "Checking", type: "checking", institution: "Acme CU" },
        { name: "401(k)", type: "401k", institution: "Sample Invest", owner: "Alex" },
        { name: "Car loan", type: "loan" },
      ],
    });
    assert.equal(added.status, 201);
    const [checking, k401, loan] = added.body.ids as number[];

    // Listed with nothing counted yet, and each kind of account asks for what suits it.
    assert.deepEqual(await steps(), {
      net: 0,
      steps: { Checking: "transactions todo, balance todo", "401(k)": "positions todo", "Car loan": "balance todo" },
    });

    // A positions file fills in the balance; a transactions file does not.
    await send("POST", `/api/accounts/${k401}/positions`, { csv: "Symbol,Current Value\nFXAIX,5000.00\n", set_balance: true, commit: true });
    await send("POST", `/api/accounts/${checking}/import`, { csv: "Date,Description,Amount\n2026-12-01,Rent,-1500.00\n", commit: true });
    await send("PATCH", `/api/accounts/${loan}`, { balance: 2000 });
    assert.deepEqual(await steps(), {
      net: 500000 - 200000,
      steps: { Checking: "transactions done, balance todo", "401(k)": "positions done, balance done", "Car loan": "balance done" },
    });

    // An upload can be skipped; a balance cannot. Skipping positions is what brings the balance step out.
    const ira = (await send("POST", "/api/accounts", { name: "IRA", type: "ira" })).body.id as number;
    assert.equal((await send("PATCH", `/api/accounts/${ira}`, { skip_step: "positions" })).status, 200);
    assert.equal((await steps()).steps.IRA, "positions skipped, balance todo");
    assert.equal((await send("PATCH", `/api/accounts/${loan}`, { skip_step: "balance" })).status, 400);
    const other = (await send("POST", "/api/accounts", { name: "Card", type: "credit_card" })).body.id as number;
    assert.equal((await send("PATCH", `/api/accounts/${other}`, { skip_step: "transactions" })).status, 200);
    assert.equal((await steps()).steps.Card, "transactions skipped, balance todo");
  } finally {
    server.close();
  }
});

/** A minimal .xlsx: text cells go through the shared-strings table, numbers are written inline, as Excel does. */
function xlsx(sheets: Record<string, (string | number)[][]>): Buffer {
  const strings: string[] = [];
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const column = (i: number) => String.fromCharCode(65 + i);
  const names = Object.keys(sheets);
  const files: [string, string][] = [
    ["xl/workbook.xml", `<workbook xmlns:r="r"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`],
    ...names.map((n, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet><sheetData>${sheets[n]!.map((row, r) =>
      `<row r="${r + 1}">${row.map((cell, c) => cell === "" ? "" : typeof cell === "number"
        ? `<c r="${column(c)}${r + 1}"><v>${cell}</v></c>`
        : `<c r="${column(c)}${r + 1}" t="s"><v>${strings.includes(cell) ? strings.indexOf(cell) : strings.push(cell) - 1}</v></c>`).join("")}</row>`).join("")}</sheetData></worksheet>`]),
  ];
  files.push(["xl/sharedStrings.xml", `<sst>${strings.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`]);

  const parts: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text), packed = deflateRawSync(raw), head = Buffer.alloc(30), entry = Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(8, 8); head.writeUInt32LE(crc32(raw), 14);
    head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(name.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(crc32(raw), 16);
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(raw.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(head, Buffer.from(name), packed);
    directory.push(entry, Buffer.from(name));
    offset += 30 + name.length + packed.length;
  }
  const end = Buffer.alloc(22), dir = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

test("unvested shares are kept apart from net worth and can come from a stock plan's export", async () => {
  const server = await startServer({ port: 0, dbPath: join(dir, "vesting.db") });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const month = async () => (await (await fetch(`${server.url}/api/month`)).json()) as Record<string, any>;
  const year = Number(today().slice(0, 4));
  const us = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8)}/${iso.slice(0, 4)}`;
  const [past, soon, later] = [`${year - 1}-03-15`, `${year + 1}-03-15`, `${year + 2}-03-15`];
  const serial = (iso: string) => Math.round((Date.parse(iso) - Date.UTC(1899, 11, 30)) / 86_400_000);

  try {
    const plan = (await post("/api/accounts", { name: "Sharebox plan", type: "brokerage" })).body.id as number;
    assert.deepEqual((await month()).accounts[0].steps.map((s: any) => `${s.kind} ${s.state}`), ["positions todo", "vesting todo"]);

    // The vested shares arrive as a position, which is also where the share price comes from.
    await post(`/api/accounts/${plan}/positions`, { csv: "Symbol,Quantity,Value\nACME,100,40000.00\n", set_balance: true, commit: true });

    // The plan's workbook: a cover sheet, then grants with their schedules nested under them.
    const header = ["Record Type", "Symbol", "Grant Date", "Granted Qty.", "Vested Qty.", "Unvested Qty.", "Est. Market Value", "Vest Period", "Vest Date", "Date", "Event Type"];
    const file = xlsx({
      Summary: [["Prepared for you & yours"], ["Total", 1]],
      "Restricted Stock": [
        header,
        ["Grant", "ACME", us(`${year - 2}-03-15`), 300, 100, 200, "$80,000.00"],
        ["Vest Schedule", "", "", "", 100, "", "", 1, us(past)],
        ["Vest Schedule", "", "", "", 100, "", "", 2, us(soon)],
        ["Vest Schedule", "", "", "", 100, "", "", 3, serial(later)], // a date kept the way Excel keeps one
        ["Event", "", "", "", "", "", "", "", "", us(past), "Shares vested"],
        ["Grant", "ACME", us(`${year - 1}-06-01`), 50, 0, 50, "$20,000.00"],
        ["Vest Schedule", "", "", "", 50, "", "", 1, us(soon)],
        ["Totals", "", "", 350, 100, 250],
      ],
    }).toString("base64");

    const preview = await post(`/api/accounts/${plan}/vesting`, { file });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual([preview.body.committed, preview.body.options.sheet, preview.body.missing, preview.body.already_vested, preview.body.needs_symbol], [false, "Restricted Stock", [], 1, false]);
    assert.deepEqual(preview.body.options.columns, { date: "Vest Date", shares: "Vested Qty.", symbol: "Symbol", recordType: "Record Type" });
    // Two grants vesting on the same day are one vest; the grant lines' own totals are not vests.
    assert.deepEqual(preview.body.vests, [{ symbol: "ACME", vest_on: soon, shares: 150 }, { symbol: "ACME", vest_on: later, shares: 100 }]);
    assert.equal((await month()).unvested.vests.length, 0);

    assert.equal((await post(`/api/accounts/${plan}/vesting`, { file, commit: true })).body.committed, true);
    let m = await month();
    assert.deepEqual([m.unvested.total_cents, m.unvested.unpriced], [250 * 40000, []]);
    assert.deepEqual(m.unvested.symbols.map((s: any) => [s.symbol, s.shares, s.price_cents, s.price_source, s.next_vest_on]), [["ACME", 250, 40000, "holdings", soon]]);
    // Potential only: net worth and the investments total still count the 100 vested shares and nothing else.
    assert.deepEqual([m.net_worth.net_worth_cents, m.investments.total_cents, m.investments.positions_total_cents], [4000000, 4000000, 4000000]);
    assert.deepEqual(m.accounts[0].steps.map((s: any) => `${s.kind} ${s.state} ${s.latest}`), [`positions done ${today()}`, `vesting done ${soon}`, `balance done ${today()}`]);

    // By hand: a stock nothing holds has no price until one is given.
    assert.equal((await post(`/api/accounts/${plan}/vesting`, { add: { symbol: "newco", vest_on: soon, shares: 10 } })).status, 200);
    m = await month();
    assert.deepEqual([m.unvested.unpriced, m.unvested.total_cents], [["NEWCO"], 250 * 40000]);
    await post(`/api/accounts/${plan}/vesting`, { price: { symbol: "NEWCO", price: "12.50" } });
    m = await month();
    assert.deepEqual([m.unvested.unpriced, m.unvested.total_cents], [[], 250 * 40000 + 10 * 1250]);
    const newco = m.unvested.vests.find((v: any) => v.symbol === "NEWCO");
    await post(`/api/accounts/${plan}/vesting`, { remove: newco.id });
    assert.equal((await month()).unvested.vests.length, 2);

    assert.equal((await post(`/api/accounts/${plan}/vesting`, { add: { symbol: "ACME", vest_on: past, shares: 10 } })).status, 400);
    assert.equal((await post(`/api/accounts/${plan}/vesting`, { add: { symbol: "not a ticker!", vest_on: soon, shares: 10 } })).status, 400);

    // A plain CSV with no symbol column asks which stock it is, then replaces what was there.
    const csv = Buffer.from(`Vest Date,Shares\n${soon},40\n${past},40\n`).toString("base64");
    const bare = await post(`/api/accounts/${plan}/vesting`, { file: csv });
    assert.deepEqual([bare.body.needs_symbol, bare.body.replaces, bare.body.already_vested], [true, 2, 1]);
    assert.equal((await post(`/api/accounts/${plan}/vesting`, { file: csv, commit: true })).status, 400);
    assert.equal((await post(`/api/accounts/${plan}/vesting`, { file: csv, options: { symbol: "acme" }, commit: true })).status, 200);
    assert.deepEqual((await month()).unvested.vests.map((v: any) => [v.symbol, v.vest_on, v.shares, v.value_cents]), [["ACME", soon, 40, 40 * 40000]]);

    assert.equal((await post(`/api/accounts/${plan}/vesting`, { file: Buffer.from([0, 1, 2, 3, 0]).toString("base64") })).status, 400);
    assert.equal((await post(`/api/accounts/${plan}/vesting`, { file: Buffer.from("PK\x03\x04 not really a workbook").toString("base64") })).status, 400);
  } finally {
    server.close();
  }
});

test("the household says whose an account can be, and each person's money can be viewed on its own", async () => {
  const server = await startServer({ port: 0, dbPath: join(dir, "household.db") });
  const post = async (url: string, body: unknown, method = "POST") => {
    const res = await fetch(`${server.url}${url}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const month = async (owner?: string) => (await (await fetch(`${server.url}/api/month${owner ? `?owner=${encodeURIComponent(owner)}` : ""}`)).json()) as Record<string, any>;

  try {
    assert.deepEqual((await month()).people, []);
    assert.equal((await post("/api/people", { people: [] })).status, 400);
    assert.equal((await post("/api/people", { people: [{ name: "Joint" }] })).status, 400);
    assert.equal((await post("/api/people", { people: [{ name: "Jo", birth_year: 1492 }] })).status, 400);

    // Just one person: everything is theirs, and nothing can be joint.
    const solo = await post("/api/people", { people: [{ name: " Jo ", birth_year: 1990 }] });
    assert.deepEqual(solo.body.people.map((p: any) => [p.name, p.birth_year, p.relationship]), [["Jo", 1990, "self"]]);
    const jo = solo.body.people[0].id as number;
    const checking = (await post("/api/accounts", { name: "Checking", type: "checking", balance: 1000 })).body.id as number;
    assert.equal((await month()).accounts[0].owner, "Jo");
    assert.equal((await post("/api/accounts", { name: "Shared", type: "savings", owner: "joint" })).status, 400);
    assert.equal((await post("/api/accounts", { name: "Stray", type: "savings", owner: "Nobody" })).status, 400);

    // A second person needs a relationship; then accounts can be theirs or joint.
    assert.equal((await post("/api/people", { people: [{ id: jo, name: "Jo", birth_year: 1990 }, { name: "Sam" }] })).status, 400);
    const two = await post("/api/people", { people: [{ id: jo, name: "Jo", birth_year: 1990 }, { name: "Sam", birth_year: 1991, relationship: "spouse" }] });
    assert.deepEqual(two.body.people.map((p: any) => [p.name, p.relationship]), [["Jo", "self"], ["Sam", "spouse"]]);
    const sam = two.body.people[1].id as number;
    assert.equal((await post("/api/accounts", { name: "Sam IRA", type: "ira", owner: "sam", balance: 500 })).status, 201);
    assert.equal((await post("/api/accounts", { name: "Shared", type: "savings", owner: "joint", balance: 200 })).status, 201);
    assert.equal((await post("/api/accounts", { name: "Card", type: "credit_card", balance: 50 })).status, 201); // unsaid, with two people, is joint
    await post(`/api/accounts/${checking}/import`, { csv: `Date,Description,Amount\n${today()},Groceries,-40.00\n`, commit: true });

    const all = await month();
    assert.deepEqual([all.viewing, all.joint_left_out, all.net_worth.net_worth_cents], [null, null, 100000 + 50000 + 20000 - 5000]);
    const hers = await month("sam");
    assert.deepEqual([hers.viewing, hers.net_worth.net_worth_cents, hers.accounts.map((a: any) => a.name), hers.spending.spent_cents], ["Sam", 50000, ["Sam IRA"], 0]);
    assert.deepEqual(hers.joint_left_out, { accounts: 2, net_worth_cents: 20000 - 5000 });
    const his = await month("Jo");
    assert.deepEqual([his.net_worth.net_worth_cents, his.accounts.map((a: any) => a.name), his.spending.spent_cents, his.net_worth.history.at(-1).net_worth_cents], [100000, ["Checking"], 4000, 100000]);
    assert.equal((await fetch(`${server.url}/api/month?owner=Nobody`)).status, 404);

    // A new name follows the person to what they own; someone who owns something can't be dropped.
    const renamed = await post("/api/people", { people: [{ id: jo, name: "Sam", birth_year: 1990 }, { id: sam, name: "Jo", birth_year: 1991, relationship: "domestic_partner" }] });
    assert.deepEqual(renamed.body.people.map((p: any) => [p.id, p.name, p.relationship]), [[jo, "Sam", "self"], [sam, "Jo", "domestic_partner"]]);
    assert.deepEqual((await month("Jo")).accounts.map((a: any) => a.name), ["Sam IRA"]);
    const dropped = await post("/api/people", { people: [{ id: jo, name: "Sam" }] });
    assert.deepEqual([dropped.status, /still has accounts/.test(dropped.body.error)], [409, true]);
    assert.equal((await month()).people.length, 2);
  } finally {
    server.close();
  }
});

test("deposits are taken as income, new payers are flagged, and a wrong guess can be corrected", async () => {
  const server = await startServer({ port: 0, dbPath: join(dir, "flows.db") });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const month = async () => (await (await fetch(`${server.url}/api/month`)).json()) as Record<string, any>;
  const now = today().slice(0, 7);
  const [m3, m2, m1] = [-3, -2, -1].map((n) => addMonths(now, n));

  try {
    const checking = (await post("/api/accounts", { name: "Checking", type: "checking", balance: 1000 })).body.id as number;
    const card = (await post("/api/accounts", { name: "Card", type: "credit_card", balance: 100 })).body.id as number;
    const lines = [
      "Date,Description,Amount,Category",
      ...[m3, m2, m1, now].flatMap((m) => [`${m}-01,ACME CORP DIR DEP 00${m.slice(5)},3000.00,`, `${m}-01,Rent,-1500.00,Housing`, `${m}-01,Grocer,-200.00,Groceries`]),
      ...[m1, now].map((m) => `${m}-01,Streamly,-12.00,Other`),
      `${m2}-01,Old Client,500.00,`,
      `${now}-01,Side Gig LLC,800.00,`,
      `${now}-01,Transfer from savings,400.00,Transfer`,
      `${now}-01,Grocer,-100.00,Groceries`,
    ];
    assert.equal((await post(`/api/accounts/${checking}/import`, { csv: lines.join("\n"), commit: true })).body.new, 18);
    await post(`/api/accounts/${card}/import`, { csv: `Date,Description,Amount\n${now}-01,Payment thank you,250.00\n`, commit: true });

    // A payment onto a card is not a deposit, and a transfer is listed but left out; everything else that arrives is income.
    let m = await month();
    assert.deepEqual(m.money_in.sources.map((s: any) => [s.payer, s.amount_cents, s.kind, s.basis, s.is_new]), [
      ["acme corp dir dep", 300000, "recurring", "inferred", false],
      ["side gig llc", 80000, "one_off", "inferred", true],
      ["transfer from savings", 40000, "not_income", "inferred", true],
    ]);
    assert.deepEqual([m.money_in.total_cents, m.money_in.recurring_cents, m.money_in.questions, m.money_in.sources[0].usual_cents], [380000, 300000, 1, 300000]);
    assert.deepEqual(m.money_in.expected, []); // Old Client paid once, which is not a pattern

    // The answer to "will this keep coming?" sticks, and can be handed back to the inference.
    assert.equal((await post("/api/merchant", { key: "side gig llc", flow: "in", kind: "recurring" })).status, 200);
    m = await month();
    assert.deepEqual([m.money_in.sources[1].kind, m.money_in.sources[1].basis, m.money_in.questions, m.money_in.recurring_cents], ["recurring", "set", 0, 380000]);
    await post("/api/merchant", { key: "side gig llc", flow: "in", kind: "not_income" });
    assert.deepEqual([(await month()).money_in.total_cents, (await month()).money_in.not_income_cents], [300000, 120000]);
    await post("/api/merchant", { key: "side gig llc", flow: "in", kind: "auto" });
    assert.equal((await month()).money_in.questions, 1);
    assert.equal((await post("/api/merchant", { key: "side gig llc", flow: "in", kind: "bill" })).status, 400);

    // Two charges are too few to call a subscription, so it sits with the one-off purchases until told.
    assert.deepEqual(m.spending.subscriptions, []);
    // It charged the same last month, though, which is worth pointing out.
    assert.deepEqual(m.spending.adhoc.merchants.map((x: any) => [x.merchant, x.amount_cents, x.count, x.repeat_of]), [["streamly", 1200, 1, m1]]);
    await post("/api/merchant", { key: "streamly", flow: "out", kind: "subscription", category: "Subscriptions" });
    m = await month();
    assert.deepEqual(m.spending.subscriptions.map((x: any) => [x.merchant, x.amount_cents, x.basis]), [["streamly", 1200, "set"]]);
    assert.deepEqual(m.spending.by_category.map((c: any) => c.category).sort(), ["Groceries", "Housing", "Subscriptions"]);
    // The category follows the merchant into later imports, whatever the bank calls it.
    await post(`/api/accounts/${checking}/import`, { csv: `Date,Description,Amount,Category\n${now}-02,STREAMLY #4471,-12.00,Misc\n`, commit: true });
    const detail = (await (await fetch(`${server.url}/api/merchant?key=streamly&flow=out`)).json()) as Record<string, any>;
    assert.deepEqual([detail.category, detail.months.at(-1).amount_cents, detail.months.at(-2).amount_cents, detail.recent.length], ["Subscriptions", 2400, 1200, 3]);

    // Trends: each month's split, and this month against the ones before, cut off at the same day.
    m = await month();
    assert.deepEqual(m.spending.trend.map((t: any) => [t.month, t.bills_cents, t.in_cents]), [[m3, 170000, 300000], [m2, 170000, 350000], [m1, 170000, 300000], [now, 180000, 380000]]);
    assert.deepEqual([m.spending.compared.months, m.spending.compared.through_day === null || m.spending.compared.through_day === Number(today().slice(8))], [[m3, m2, m1], true]);
    const groceries = m.spending.compared.by_category.find((c: any) => c.category === "Groceries");
    assert.deepEqual([groceries.amount_cents, groceries.usual_cents, groceries.change_cents], [30000, 20000, 10000]);
  } finally {
    server.close();
  }
});

test("bank deposits count as income until pay is entered for the same source", async () => {
  const dbPath = join(dir, "income.db");
  const server = await startServer({ port: 0, dbPath });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const income = async () => ((await (await fetch(`${server.url}/api/month`)).json()) as Record<string, any>).income;
  const now = today().slice(0, 7);

  try {
    const checking = (await post("/api/accounts", { name: "Checking", type: "checking", balance: 1000 })).body.id as number;
    const csv = ["Date,Description,Amount,Category", `${now}-01,ACME CORP PAYROLL 0042,3000.00,`, `${now}-01,Side Gig LLC,800.00,`, `${now}-01,From savings,400.00,Transfer`].join("\n");
    await post(`/api/accounts/${checking}/import`, { csv, commit: true });

    // An upload is all it takes: what arrived is this month's income, and this year's.
    let inc = await income();
    assert.deepEqual(inc.from_bank.payers.map((p: any) => [p.payer, p.amount_cents, p.month_cents, p.months, p.source, p.kind]), [
      ["acme corp payroll", 300000, 300000, [now], null, "recurring"],
      ["side gig llc", 80000, 80000, [now], null, "one_off"],
    ]);
    assert.deepEqual([inc.gross_cents, inc.from_bank.year_cents, inc.total_cents, inc.month], [0, 380000, 380000, { entered_cents: 0, bank_cents: 380000, total_cents: 380000 }]);

    // Saying a deposit is income, or is not, moves it in or out.
    await post("/api/merchant", { key: "from savings", flow: "in", kind: "one_off" });
    await post("/api/merchant", { key: "side gig llc", flow: "in", kind: "not_income" });
    inc = await income();
    assert.deepEqual(inc.from_bank.payers.map((p: any) => [p.payer, p.amount_cents, p.basis]), [["acme corp payroll", 300000, "inferred"], ["from savings", 40000, "set"]]);

    // Pay entered by hand for the same employer replaces its deposits for that month rather than adding to them.
    const db = openDb(dbPath);
    const acme = addIncomeSource(db, { name: "Acme Corp", kind: "w2", owner: "joint" });
    addIncomeSource(db, { name: "Consulting", kind: "1099", owner: "joint" });
    addIncomeEvent(db, { source: "Acme Corp", paidOn: `${now}-01`, type: "paycheck", grossCents: 450000, federalWithheldCents: 80000 });
    db.close();
    inc = await income();
    assert.deepEqual(inc.from_bank.payers.map((p: any) => p.payer), ["from savings"]);
    assert.deepEqual(inc.from_bank.covered, [{ payer: "acme corp payroll", name: "ACME CORP PAYROLL 0042", deposited_cents: 300000, source: "Acme Corp" }]);
    assert.deepEqual([inc.gross_cents, inc.total_cents, inc.month], [450000, 490000, { entered_cents: 450000, bank_cents: 40000, total_cents: 490000 }]);

    // The match is by name, and can be overruled either way.
    const detail = async () => (await (await fetch(`${server.url}/api/merchant?key=${encodeURIComponent("acme corp payroll")}&flow=in`)).json()) as Record<string, any>;
    assert.deepEqual([(await detail()).source_id, (await detail()).source_basis, (await detail()).sources.map((s: any) => s.name)], [acme, "auto", ["Acme Corp", "Consulting"]]);
    await post("/api/merchant", { key: "acme corp payroll", flow: "in", source: null });
    assert.deepEqual([(await income()).from_bank.year_cents, (await detail()).source_id, (await detail()).source_basis], [340000, null, "set"]);
    await post("/api/merchant", { key: "acme corp payroll", flow: "in", source: "auto" });
    assert.equal((await income()).from_bank.year_cents, 40000);
    assert.equal((await post("/api/merchant", { key: "acme corp payroll", flow: "in", source: 999 })).status, 400);
    assert.equal((await post("/api/merchant", { key: "grocer", flow: "out", source: acme })).status, 400);

    // Each bank payer has a kind of income: its stream's, or failing that a guess from the description.
    inc = await income();
    assert.deepEqual(inc.from_bank.payers.map((p: any) => [p.payer, p.income_kind, p.income_kind_basis]), [["from savings", null, null]]);
    await post("/api/merchant", { key: "acme corp payroll", flow: "in", source: null });
    await post("/api/merchant", { key: "side gig llc", flow: "in", kind: "auto" });
    inc = await income();
    assert.deepEqual(inc.from_bank.payers.map((p: any) => [p.payer, p.income_kind, p.income_kind_basis]), [["acme corp payroll", "w2", "guessed"], ["side gig llc", null, null], ["from savings", null, null]]);
    assert.deepEqual([inc.untaxed_income_cents, inc.next_estimate], [0, null]);

    // Saying what a payer is makes it a stream of its own, and 1099 work counts as income with nothing withheld.
    assert.equal((await post("/api/merchant", { key: "side gig llc", flow: "in", new_source: { name: "Side Gig", kind: "1099" } })).status, 200);
    inc = await income();
    assert.deepEqual(inc.from_bank.payers.find((p: any) => p.payer === "side gig llc").source.name, "Side Gig");
    assert.deepEqual([inc.from_bank.payers.find((p: any) => p.payer === "side gig llc").income_kind, inc.untaxed_income_cents, inc.next_estimate !== null], ["1099", 80000, true]);
    assert.deepEqual(inc.by_type, [
      { kind: "w2", entered_cents: 450000, bank_cents: 300000 },
      { kind: "1099", entered_cents: 0, bank_cents: 80000 },
      { kind: "unknown", entered_cents: 0, bank_cents: 40000 },
    ]);
    // The kind can be changed later, and the stream is offered to other payers.
    const gig = (await detail()).sources.find((x: any) => x.name === "Side Gig");
    assert.deepEqual([gig.kind, (await detail()).kind_guess.kind], ["1099", "w2"]);
    await post("/api/merchant", { key: "side gig llc", flow: "in", source: gig.id, source_kind: "business", change_kind: true });
    assert.equal((await income()).from_bank.payers.find((p: any) => p.payer === "side gig llc").income_kind, "business");
    assert.equal((await post("/api/merchant", { key: "side gig llc", flow: "in", new_source: { name: "Another", kind: "salary" } })).status, 400);
  } finally {
    server.close();
  }
});

test("every request passes one gate: only this machine's own address is answered, and nothing a page sends can stop the server", async () => {
  const { connect } = await import("node:net");
  const server = await startServer({ port: 0, dbPath: join(dir, "gate.db") });
  const port = Number(new URL(server.url).port);
  /** A request with headers of our choosing: fetch will not send a made-up Host. */
  const raw = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => { text += c; }).on("end", () => done({ status: res.statusCode!, headers: res.headers, body: text }));
      });
      req.on("error", fail).end(body);
    });
  const json = { "content-type": "application/json" };

  try {
    // A look-alike domain pointed at 127.0.0.1 arrives under its own name, and gets nothing: not the month, not a merchant, not the page.
    const evil = { host: "evil.example:4780" };
    for (const [method, path] of [["GET", "/api/month"], ["GET", "/api/merchant?key=x&flow=out"], ["GET", "/"], ["GET", "/assets/index.js"], ["HEAD", "/api/month"], ["HEAD", "/"]] as const) {
      const res = await raw(method, path, evil);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.ok(!res.body.includes("net_worth"), `${method} ${path}`);
    }
    for (const [method, path] of [["POST", "/api/accounts"], ["POST", "/api/people"], ["POST", "/api/merchant"], ["POST", "/api/paystub"], ["PATCH", "/api/accounts/1"], ["POST", "/api/accounts/1/import"], ["POST", "/api/accounts/1/vesting"]] as const) {
      assert.equal((await raw(method, path, { ...evil, ...json }, "{}")).status, 403, `${method} ${path}`);
    }
    // No Host at all (only an old-style request can omit it) is refused as well. Sent by hand: a client library fills one in.
    const bare = await new Promise<string>((done, fail) => {
      const socket = connect(port, "127.0.0.1", () => socket.write("GET /api/month HTTP/1.0\r\n\r\n"));
      let text = "";
      socket.setEncoding("utf8").on("data", (c: string) => { text += c; }).on("close", () => done(text)).on("error", fail);
    });
    assert.match(bare, /^HTTP\/1\.[01] 403 /);
    assert.ok(!bare.includes("net_worth"));
    assert.equal((await raw("GET", "/api/month", { host: "127.0.0.1.evil.example" })).status, 403);
    // Its own names, with any port and in any case, are answered.
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`, "localhost"]) assert.equal((await raw("GET", "/api/month", { host })).status, 200, host);
    // A change from a page on another site is still refused, whatever address it used.
    assert.equal((await raw("POST", "/api/people", { host: `127.0.0.1:${port}`, origin: "https://evil.example", ...json }, "{}")).status, 403);
    // And when a browser sends no Origin, what it reports about where the request was made decides.
    const here = { host: `127.0.0.1:${port}`, ...json };
    const closeIt = JSON.stringify({ name: "Gate", type: "checking", balance: 1 });
    for (const site of ["cross-site", "same-site", "CROSS-SITE", "anything-else", ""]) {
      for (const [method, path] of [["POST", "/api/accounts"], ["POST", "/api/people"], ["PATCH", "/api/accounts/1"], ["DELETE", "/api/accounts/1"], ["PUT", "/"]] as const) {
        // A DELETE carries no body: the client would send one without saying how long it is.
        assert.equal((await raw(method, path, { ...here, "sec-fetch-site": site }, method === "DELETE" ? undefined : closeIt)).status, 403, `${method} ${path} from ${site}`);
      }
    }
    assert.equal(((await (await fetch(`${server.url}/api/month`)).json()) as Month).accounts.length, 0);
    // The app's own page, a request no page made, and a tool that is not a browser all still get through.
    for (const extra of [{ "sec-fetch-site": "same-origin", origin: `http://127.0.0.1:${port}` }, { "sec-fetch-site": "none" }, {}] as Record<string, string>[]) {
      const made = await raw("POST", "/api/accounts", { ...here, ...extra }, JSON.stringify({ name: `Gate ${JSON.stringify(extra).length}`, type: "checking", balance: 1 }));
      assert.equal(made.status, 201, JSON.stringify(extra));
    }
    // Reading is not a change: a page elsewhere may be refused the answer by the browser, but the gate for reads is the address alone.
    assert.equal((await raw("GET", "/api/month", { host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site" })).status, 200);

    // Every response says how it may be used: the answer, the page, a refusal, a missing address.
    const want: Record<string, string> = {
      "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin", "cache-control": "no-store",
    };
    for (const res of [await raw("GET", "/api/month"), await raw("GET", "/"), await raw("GET", "/api/month", evil), await raw("GET", "/api/nowhere"), await raw("POST", "/", json, "{}"), await raw("GET", "/%E0%A4%A")]) {
      for (const [name, value] of Object.entries(want)) assert.equal(res.headers[name], value, `${name} on a ${res.status}`);
    }

    // An address that cannot be decoded used to end the process. Now it is a 400, and the server carries on.
    for (const path of ["/%E0%A4%A", "/%", "/assets/%ZZ.js", "/a%00b"]) assert.equal((await raw("GET", path)).status, 400, path);
    // So is something that is not HTTP at all.
    const garbage = await new Promise<string>((done, fail) => {
      const socket = connect(port, "127.0.0.1", () => socket.write("NOT HTTP AT ALL\r\n\r\n"));
      let text = "";
      socket.setEncoding("utf8").on("data", (c: string) => { text += c; }).on("close", () => done(text)).on("error", fail);
    });
    assert.match(garbage, /^HTTP\/1\.1 400 Bad Request/);
    for (const [name, value] of Object.entries(want)) assert.ok(garbage.toLowerCase().includes(`${name}: ${value.toLowerCase()}`), `${name} on a request that is not HTTP`);
    assert.equal((await fetch(`${server.url}/api/month`)).status, 200);
    // Nothing outside the built UI is ever read: a path that climbs out gets the page, not the file.
    assert.doesNotMatch((await raw("GET", "/..%2f..%2fpackage.json")).body, /"home-finance"/);
  } finally {
    server.close();
  }
});

test("the server will not listen beyond this machine unless told to in so many words", async () => {
  const saved = process.env.HEARTH_ALLOW_NON_LOOPBACK;
  delete process.env.HEARTH_ALLOW_NON_LOOPBACK;
  try {
    for (const host of ["0.0.0.0", "::", "192.168.1.20", "example.com"]) {
      assert.throws(() => startServer({ port: 0, host, dbPath: join(dir, "bind.db") }), /Refusing to listen on .*HEARTH_ALLOW_NON_LOOPBACK=1/, host);
    }
    process.env.HEARTH_ALLOW_NON_LOOPBACK = "true"; // only the exact value counts
    assert.throws(() => startServer({ port: 0, host: "0.0.0.0", dbPath: join(dir, "bind.db") }), /Refusing to listen/);
    for (const host of ["127.0.0.1", "localhost"]) (await startServer({ port: 0, host, dbPath: join(dir, "bind.db") })).close();
  } finally {
    if (saved === undefined) delete process.env.HEARTH_ALLOW_NON_LOOPBACK; else process.env.HEARTH_ALLOW_NON_LOOPBACK = saved;
  }
});

// Waiting on a login. When one exists, the override alone must stop being enough: listening
// beyond this machine without the login switched on has to be refused at start-up. See the
// TODO(auth) beside the check in src/server.ts.
test.todo("with a login available, HEARTH_ALLOW_NON_LOOPBACK=1 still refuses to start unless the login is switched on");
