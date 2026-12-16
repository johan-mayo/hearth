// The app's address, read and written (web/src/route.ts). Nothing here needs a browser: an
// address is a string, and what is checked is that every address the app has ever produced
// still means what it meant, and that nothing typed by a person can turn into part of one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOTHING_TO_OPEN, NO_FILTERS, TABS, TOPICS, buildRoute, chargeIn, parseRoute, recurringHref, startsRecurring, tabFor, type Route, type Topic } from "../web/src/route.ts";

const route = (topic: Topic | null, month: string | null = null, who: string | null = null, filters = NO_FILTERS, opens = NOTHING_TO_OPEN): Route => ({ topic, month, who, filters, opens });

test("an address is read as before, with or without its #", () => {
  const cases: [string, Route][] = [
    ["", route(null)],
    ["#", route(null)],
    ["#overview", route("overview")],
    ["#net-worth", route("net-worth")],
    ["#setup", route("setup")],
    ["#income", route("income")],
    ["#budgets/2026-12?who=Sam", route("budgets", "2026-12", "Sam")],
    ["#investments", route("investments")],
    ["#accounts/2026-12", route("accounts", "2026-12")],
    ["#spending/2026-11?who=Alex", route("spending", "2026-11", "Alex")],
    ["#transactions/2026-11?q=market&account=3", route("transactions", "2026-11", null, { q: "market", account: "3", category: "" })],
    ["#transactions/2026-11?who=Sam&q=pixelbox+market&category=Groceries", route("transactions", "2026-11", "Sam", { q: "pixelbox market", account: "", category: "Groceries" })],
    ["#transactions?q=a%26b", route("transactions", null, null, { q: "a&b", account: "", category: "" })],
    // A person's name is whatever the household typed, spaces and all.
    ["#spending?who=Mary%20Ann", route("spending", null, "Mary Ann")],
    ["#spending?who=", route("spending")],
  ];
  for (const [hash, expected] of cases) {
    assert.deepEqual(parseRoute(hash), expected, hash);
    assert.deepEqual(parseRoute(hash.replace(/^#/, "")), expected, `${hash} without #`);
  }
});

test("an address that names no known topic has none, and keeps the rest", () => {
  for (const hash of ["#nowhere", "#Spending", "#spending%20", "#transactions%2F2026-11", "#../api/month", "#constructor", "#__proto__", "#toString", "#0", "#/spending", "#%00"]) {
    assert.equal(parseRoute(hash).topic, null, hash);
  }
  assert.deepEqual(parseRoute("#nowhere/2026-11?who=Alex"), route(null, "2026-11", "Alex"));
  // Only the list of transactions is narrowed; the same words after another topic are ignored.
  assert.deepEqual(parseRoute("#spending/2026-11?q=market&account=3&category=Groceries").filters, NO_FILTERS);
  assert.deepEqual(parseRoute("#nowhere?q=market").filters, NO_FILTERS);
});

test("a month is a year and a month, or it is no month", () => {
  for (const month of ["2026-11", "1999-01", "2026-00", "2026-13"]) assert.equal(parseRoute(`#spending/${month}`).month, month, month); // the server says whether there is such a month
  for (const month of ["2026-1", "26-11", "2026-11-01", "2026/11", "202611", "abcd-ef", " 2026-11", "2026-11 ", "2026-11%20", "２０２６-11", "2026-11\n", ""]) {
    assert.equal(parseRoute(`#spending/${month}`).month, null, JSON.stringify(month));
  }
  assert.equal(parseRoute("#spending/2026-11/extra").month, "2026-11");
  assert.equal(parseRoute("#spending//2026-11").month, null);
});

test("an account is a short whole number, and text is cut to what the server takes", () => {
  const filters = (query: string) => parseRoute(`#transactions/2026-11?${query}`).filters;
  assert.equal(filters("account=3").account, "3");
  for (const account of ["-1", "1.5", "1e3", "abc", "3 OR 1=1", "1234567890", " 3", "0x10"]) assert.equal(filters(`account=${encodeURIComponent(account)}`).account, "", account);
  assert.equal(filters(`q=${"m".repeat(5000)}`).q.length, 100);
  assert.equal(filters(`category=${"c".repeat(5000)}`).category.length, 100);
});

test("every address written is read back as what was meant", () => {
  const months = [null, "2026-11"];
  const people = [null, "Alex", "Mary Ann", "Zoë", "O'Neil & Co"];
  const narrowed = [NO_FILTERS, { q: "market", account: "3", category: "" }, { q: "50% off", account: "", category: "Food & drink" }];
  let checked = 0;
  for (const topic of TOPICS) for (const month of months) for (const who of people) for (const filters of narrowed) {
    const address = buildRoute(topic, month, who, filters);
    assert.match(address, /^#[a-z-]+(\/\d{4}-\d{2})?(\?[A-Za-z0-9*\-._+%=&]+)?$/, address);
    // Only the list of transactions carries what narrows it.
    assert.deepEqual(parseRoute(address), route(topic, month, who, topic === "transactions" ? filters : NO_FILTERS), address);
    checked++;
  }
  assert.equal(checked, TOPICS.length * 2 * 5 * 3);
  // The forms the app has always written, letter for letter.
  assert.equal(buildRoute("net-worth"), "#net-worth");
  assert.equal(buildRoute("spending", "2026-11", "Alex"), "#spending/2026-11?who=Alex");
  assert.equal(buildRoute("transactions", "2026-11", null, { q: "market", account: "3", category: "" }), "#transactions/2026-11?q=market&account=3");
  assert.equal(buildRoute("spending", "2026-11", null, { q: "market", account: "3", category: "" }), "#spending/2026-11");
  assert.equal(buildRoute("income", null, "Sam"), "#income?who=Sam");
});

test("an address can ask for a dialog to be opened, where that means something", () => {
  const opens = (hash: string) => parseRoute(hash).opens;
  assert.deepEqual(parseRoute("#income/2026-12?stub=340"), route("income", "2026-12", null, NO_FILTERS, { stub: "340", update: [], sync: false }));
  assert.deepEqual(parseRoute("#income/2026-12?who=Alex&stub=340"), route("income", "2026-12", "Alex", NO_FILTERS, { stub: "340", update: [], sync: false }));
  // However the comma arrives.
  assert.deepEqual(opens("#accounts/2026-12?update=5,6"), { stub: "", update: ["5", "6"], sync: false });
  assert.deepEqual(opens("#accounts/2026-12?update=5%2C6"), { stub: "", update: ["5", "6"], sync: false });
  for (const topic of TOPICS) assert.equal(opens(`#${topic}?sync=1`).sync, true, topic);

  // Anywhere else, or anything that is not what it should be, opens nothing.
  for (const hash of ["", "#", "#income", "#spending?stub=340", "#accounts?stub=340", "#income?update=5", "#overview?update=5", "#nowhere?sync=1", "#?sync=1", "#constructor?sync=1", "#overview?sync=", "#overview?sync=0", "#overview?sync=true", "#overview?sync=11"]) {
    assert.deepEqual(opens(hash), NOTHING_TO_OPEN, hash);
  }
  for (const id of ["", "0x1", "-3", "3.5", "1e3", "abc", "1234567890", "3 OR 1=1", "<script>", "٣"]) {
    assert.equal(opens(`#income?stub=${encodeURIComponent(id)}`).stub, "", JSON.stringify(id));
    assert.deepEqual(opens(`#accounts?update=${encodeURIComponent(id)},7`).update, ["7"], JSON.stringify(id));
  }
  // Each account once, and only so many.
  assert.deepEqual(opens("#accounts?update=5,5,6,5").update, ["5", "6"]);
  assert.equal(opens(`#accounts?update=${Array.from({ length: 500 }, (_, i) => i + 1).join(",")}`).update.length, 20);
  // The charge an address points out is only ever a number, and only among the transactions.
  assert.equal(chargeIn("#transactions/2026-12?q=sample+bistro&charge=355"), 355);
  for (const hash of ["#transactions/2026-12", "#spending/2026-12?charge=355", "#transactions?charge=", "#transactions?charge=-1", "#transactions?charge=1e3", "#transactions?charge=12345678901", "#transactions?q=charge=355", ""]) assert.equal(chargeIn(hash), null, hash);
  // An address the app writes for itself never opens anything, so leaving a page or coming back does not bring a dialog up again.
  for (const topic of TOPICS) assert.deepEqual(opens(buildRoute(topic, "2026-12", "Alex", { q: "stub=1&sync=1", account: "3", category: "update=5" })), NOTHING_TO_OPEN, topic);
});

test("an address can ask for Spending with its list narrowed to what recurs, and says nothing else by it", () => {
  assert.equal(recurringHref("2026-12", null), "#spending/2026-12?show=recurring");
  assert.equal(recurringHref("2026-12", "Mary Ann"), "#spending/2026-12?who=Mary+Ann&show=recurring");
  for (const who of [null, "Alex", "a&show=b"]) {
    assert.ok(startsRecurring(recurringHref("2026-12", who)), String(who));
    assert.deepEqual(parseRoute(recurringHref("2026-12", who)), route("spending", "2026-12", who));
  }
  for (const hash of ["", "#spending", "#spending/2026-12?who=recurring", "#spending?show=", "#spending?show=all", buildRoute("spending", "2026-12", "show=recurring")]) assert.equal(startsRecurring(hash), false, hash);
});

test("nothing typed can break out of an address", () => {
  const hostile = [
    `"><script>alert(1)</script>`, `'><img src=x onerror=alert(1)>`, "%00", "\0", "a#b", "a?b", "a&who=Sam", "a=b", "#transactions/1999-01?who=Sam", "?q=1#spending",
    "javascript:alert(1)", "a/b/../c", "a\\b", "a\nb", "a\r\nSet-Cookie: x=1", "‮evil", "%", "%%%", "%2", "+", " ", "💸", "😀".repeat(40), "x".repeat(5000),
  ];
  for (const text of hostile) {
    const address = buildRoute("transactions", "2026-11", text, { q: text, account: "3", category: text });
    // One #, one ?, and nothing but letters, digits and percent-escapes besides: no quote, bracket, space or control character to end an attribute or start a tag.
    assert.match(address, /^#transactions\/2026-11\?[A-Za-z0-9*\-._+%=&]+$/, JSON.stringify(text).slice(0, 60));
    assert.equal(address.split("#").length, 2);
    assert.equal(address.split("?").length, 2);
    assert.deepEqual([...new URLSearchParams(address.split("?")[1]).keys()], ["who", "q", "account", "category"]);
    // Read back, it is the same topic, month and account, and the text is the text (cut to 100 where the server would refuse more).
    const back = parseRoute(address);
    assert.equal(back.topic, "transactions");
    assert.equal(back.month, "2026-11");
    assert.equal(back.who, text);
    assert.deepEqual(back.filters, { q: text.slice(0, 100), account: "3", category: text.slice(0, 100) });
    // A browser may hand the address back with its escapes undone. Then the text can change what narrows the list, never where the list is.
    const loose = parseRoute(`#transactions/2026-11?q=${text}`);
    assert.ok(loose.topic === "transactions" && loose.month === "2026-11", JSON.stringify(text).slice(0, 60));
    assert.ok(loose.filters.q.length <= 100 && loose.filters.category.length <= 100 && /^\d{0,9}$/.test(loose.filters.account));
  }
  // A month that is not a month is still written safely, and read back as none.
  const odd = buildRoute("spending", `2026-11"><script>`);
  assert.match(odd, /^#spending\/[A-Za-z0-9\-._%]+$/);
  assert.equal(parseRoute(odd).month, null);
});

test("each topic is under one of the six tabs", () => {
  assert.deepEqual(TABS.map((t) => [t.topic, t.label]), [["overview", "Overview"], ["spending", "Spending"], ["budgets", "Budgets"], ["investments", "Investing"], ["income", "Income"], ["accounts", "Accounts"]]);
  const under: Record<Topic, string> = { overview: "overview", setup: "overview", "net-worth": "overview", spending: "spending", transactions: "spending", budgets: "budgets", investments: "investments", income: "income", accounts: "accounts" };
  for (const topic of TOPICS) assert.equal(tabFor(topic), under[topic], topic);
  // Every tab opens a topic of its own name, so no tab is a dead end.
  for (const tab of TABS) assert.ok(TOPICS.includes(tab.topic) && tabFor(tab.topic) === tab.topic);
});
