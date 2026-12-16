// What the month's figures were, to the byte, before the recurring model was taken out of them
// (src/spending.ts) and the overview page was added to them (src/home.ts). Both were meant to
// change nothing that was already there, and this is what says so: the demo household, seeded as
// of a fixed day, through spendingBreakdown, monthlyTrend and monthOverview.
//
// What is kept is a fingerprint of each part rather than the part, so a failure names the figure
// that moved ("overview 2026-12 Alex › money_in"). If a change is meant to move one, or the demo
// household itself changes, record them again with RECORD_GOLDEN=1 pnpm test, and say why. The file
// begins with the demo's own marker, which scripts/public-scan.ts asks of every fixture.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { openReadOnly } from "../src/db.ts";
import { DEMO_MARKER } from "../src/demo-path.ts";
import { monthOverview } from "../src/overview.ts";
import { monthlyTrend, spendingBreakdown } from "../src/spending.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";

const FIXTURE = new URL("./fixtures/golden-demo.json", import.meta.url);
const print = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

test("the demo's figures are what they were before the recurring model was shared out", () => {
  const db = openReadOnly(seedDemo(after));
  const now: Record<string, string> = {};
  // The month in progress, whole months, a month from before recurring charges could be known, and the next month just begun; for everyone and for each owner.
  const cases: [string, string][] = [["2026-12", DEMO_TODAY], ["2026-11", DEMO_TODAY], ["2026-08", DEMO_TODAY], ["2026-02", DEMO_TODAY], ["2026-12", "2026-12-31"], ["2027-01", "2027-01-02"]];
  for (const [month, today] of cases) for (const owner of [undefined, "Alex", "Sam", "joint"]) {
    const what = `${month} on ${today} ${owner ?? "Together"}`;
    now[`breakdown ${what}`] = print(spendingBreakdown(db, month, today, owner));
    now[`trend ${what}`] = print(monthlyTrend(db, month, today, owner));
    const { home: _home, ...overview } = monthOverview(db, month, today, owner) as ReturnType<typeof monthOverview> & { home?: unknown };
    for (const [part, value] of Object.entries(overview)) now[`overview ${what} › ${part}`] = print(value);
    now[`overview ${what} › in this order`] = print(Object.keys(overview));
  }
  if (process.env.RECORD_GOLDEN === "1") writeFileSync(FIXTURE, `${JSON.stringify({ [DEMO_MARKER.key]: DEMO_MARKER.value, ...now }, null, 1)}\n`);
  const { [DEMO_MARKER.key]: marker, ...before } = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, string>;
  assert.equal(marker, DEMO_MARKER.value, "the fixture says it is made up");
  assert.deepEqual(Object.keys(now).filter((key) => now[key] !== before[key]), [], "these figures changed");
  assert.deepEqual(Object.keys(now), Object.keys(before));
});
