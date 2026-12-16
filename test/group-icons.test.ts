// The drawings beside spending categories (web/src/icons): that every name finds one, that all are drawn alike and take
// their colour from the theme, that they can be seen, and where on Spending they are, in a browser on the demo.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { openDb } from "../src/db.ts";
import { changeRecurring } from "../src/recurring-actions.ts";
import { recurringList } from "../src/recurring.ts";
import { today } from "../src/money.ts";
import { type Page, findChromium, openPage } from "./helpers/browser.ts";
import { seedDemo } from "./helpers/demo.ts";
import { openSite } from "./helpers/site.ts";

const WEB = resolve(import.meta.dirname, "../web");
const dir = mkdtempSync(join(tmpdir(), "hearth-icons-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** An element as plain data: what it is, what it was given, and what is in it. */
interface El { type: string | ((props: object) => El); props: Record<string, any>; children: unknown[] }
type Icon = (props: object) => El;

/** Both files as they are, with elements made as plain data, so that what they draw can be read without a page. */
async function load() {
  const { transformWithOxc } = await import(pathToFileURL(join(WEB, "node_modules/vite/dist/node/index.js")).href) as { transformWithOxc: (code: string, file: string, options: object) => Promise<{ code: string }> };
  for (const name of ["groups", "GroupIcon"]) {
    const { code } = await transformWithOxc(readFileSync(join(WEB, `src/icons/${name}.tsx`), "utf8"), `${name}.tsx`, { jsx: { runtime: "classic", pragma: "h" }, sourcemap: false });
    writeFileSync(join(dir, `${name}.mjs`), `const h = (type, props, ...children) => ({ type, props: { ...props, ...(children.length && { children }) }, children });\n${code.replaceAll("groups.tsx", "groups.mjs")}`);
  }
  const groups = await import(pathToFileURL(join(dir, "groups.mjs")).href) as { GROUP_ICONS: Record<string, Icon>; groupIcon: (name: unknown) => Icon | undefined };
  const { GroupIcon } = await import(pathToFileURL(join(dir, "GroupIcon.mjs")).href) as { GroupIcon: Icon };
  return { ...groups, GroupIcon };
}
/** The <svg> an icon comes to, with its components worked through. */
const drawn = (el: El): El => (typeof el.type === "string" ? el : drawn(el.type(el.props)));
const shapes = (el: unknown): El[] => (Array.isArray(el) ? el.flatMap(shapes) : el && typeof el === "object" ? [el as El, ...shapes((el as El).props.children ?? [])] : []);

const { GROUP_ICONS, groupIcon, GroupIcon } = await load();
const source = readFileSync(join(WEB, "src/icons/groups.tsx"), "utf8");
const mapped = [...source.slice(source.indexOf("const BY_NAME"), source.indexOf("export function groupIcon")).matchAll(/^ {2}"([^"]+)": "([^"]+)",$/gm)].map((m) => [m[1]!, m[2]!] as const);

test("every name that is mapped finds its drawing, in any capitals and spacing, and the demo's categories all have one", () => {
  assert.ok(mapped.length >= 65 && Object.keys(GROUP_ICONS).length === 45);
  for (const [name, icon] of mapped) {
    assert.ok(Object.hasOwn(GROUP_ICONS, icon), `${name} is drawn as ${icon}, which there is none of`);
    for (const written of [name, name.toUpperCase(), `  ${name.replaceAll(" ", "   ")} `]) assert.equal(groupIcon(written), GROUP_ICONS[icon], written);
  }
  // Each drawing is for something, and no two are one.
  assert.deepEqual([...new Set(mapped.map(([, icon]) => icon))].sort(), Object.keys(GROUP_ICONS).sort());
  const names = new Set(mapped.map(([name]) => name));
  const db = openDb(seedDemo(after));
  const used = (db.prepare("SELECT DISTINCT category FROM transactions WHERE category IS NOT NULL").all() as { category: string }[]).map((r) => r.category.toLowerCase());
  assert.ok(used.length > 8);
  assert.deepEqual(used.filter((c) => !names.has(c)), []);
});

test("a name with no drawing has that of Other, whatever it is", () => {
  const other = drawn(GROUP_ICONS.other!({ size: 20 }));
  // The last few are names that a plain object answers to by itself.
  for (const name of ["Zeppelins", "", "   ", null, undefined, "🪁", "constructor", "__proto__", "toString", "valueof", "hasOwnProperty"]) assert.deepEqual(drawn(GroupIcon({ name })), other, String(name));
});

test("all are drawn alike, on one grid with one stroke, and have no colour of their own", () => {
  for (const [name, Icon] of Object.entries(GROUP_ICONS)) {
    const svg = drawn(Icon({}));
    assert.deepEqual([svg.type, svg.props.viewBox, svg.props.fill, svg.props.stroke, svg.props.strokeWidth, svg.props.strokeLinecap, svg.props.strokeLinejoin], ["svg", "0 0 24 24", "none", "currentColor", 1.8, "round", "round"], name);
    for (const { props } of shapes(svg.props.children)) for (const key of ["fill", "stroke"]) assert.ok([undefined, "none", "currentColor"].includes(props[key]), `${name}: ${key} ${props[key]}`);
    for (const { props } of shapes(svg.props.children)) assert.equal(props.strokeWidth, undefined, name);
  }
  for (const file of ["groups", "GroupIcon"]) assert.doesNotMatch(readFileSync(join(WEB, `src/icons/${file}.tsx`), "utf8"), /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, file);
});

test("three sizes, silent beside a name, and named when there is none", () => {
  for (const size of [16, 20, 24]) {
    const { props } = drawn(GroupIcon({ name: "Groceries", size }));
    assert.deepEqual([props.width, props.height, props["data-size"], props["aria-hidden"], props.role], [size, size, size, true, undefined]);
  }
  assert.equal(drawn(GroupIcon({ name: "Groceries" })).props.width, 20);
  const alone = drawn(GroupIcon({ name: "Groceries", title: "Groceries" }));
  assert.deepEqual([alone.props["aria-hidden"], alone.props.role], [undefined, "img"]);
  assert.ok(shapes(alone.props.children).some((x) => x.type === "title"));
});

const chromium = findChromium();
/** Each page that draws them, how it is known to be there, and its lists: what each is in, and its lines. */
const PLACES: { hash: string; ready: string; lists: Record<string, [within: string, lines: string]> }[] = [
  { hash: "#spending", ready: ".facets button", lists: { "Worth a second look": [".look", ".look-queue ol button, .look-open h3"], "Against your usual": [".rail", ".quick button[aria-pressed], .facets button"], "Still to come": [".to-come", ".txn"], "The charges": [".ledger", ".txn"] } },
  { hash: "#spending?show=recurring", ready: ".recurring .renewal-sections", lists: { Recurring: [".recurring", ".rows > button, .renewal-asks li"], "Recurring by category": [".rail", ".facets button"] } },
  { hash: "#budgets", ready: ".budget-row", lists: { "Your budgets": [".budget-rows", ".budget-row"], "No budget yet": [".no-budget", "li"] } },
];
test("on Spending and Budgets each list of categories has them, in the second ink, 3:1 or better in both themes", { skip: chromium ? false : "no Chromium on this machine (HEARTH_TEST_CHROMIUM can name one)" }, async () => {
  const path = seedDemo(after, `${today().slice(0, 7)}-14`);
  const db = openDb(path);
  for (const s of recurringList(db).suggestions.slice(0, 6)) changeRecurring(db, { action: "confirm", merchant: s.merchant });
  db.close();
  const site = await openSite(path, process.env.HEARTH_TEST_WEB);
  let page: Page | undefined;
  try {
    const opened = page = await openPage(chromium!);
    await page.cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const theme of ["light", "dark"]) {
      await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
      for (const { hash, ready, lists } of PLACES) {
        await page.cdp("Page.navigate", { url: "about:blank" });
        await page.cdp("Page.navigate", { url: `${site.url}/${hash}` });
        await page.until(`!!document.querySelector('${ready}')`, "the page");
        const found = await opened.run<{ where: string; lines: number; icons: { size: number; ratio: number; ink: boolean; hidden: boolean }[] }[]>(`(() => {
          const rgb = (c) => c.match(/[\\d.]+/g).map(Number);
          const light = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
          const behind = (el) => { for (let x = el; x; x = x.parentElement) { const c = getComputedStyle(x).backgroundColor; if (rgb(c)[3] !== 0) return c; } };
          const ink = (() => { const p = document.createElement('p'); p.style.color = 'var(--ink-2)'; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; })();
          return Object.entries(${JSON.stringify(lists)}).map(([where, [within, lines]]) => ({ where, lines: document.querySelector(within).querySelectorAll(lines).length, icons: [...document.querySelector(within).querySelectorAll('svg.group-icon')].map((svg) => {
            const c = getComputedStyle(svg).color, [a, b] = [light(c), light(behind(svg))].sort((x, y) => y - x);
            return { size: Number(svg.dataset.size ?? svg.getAttribute('width')), ratio: (a + .05) / (b + .05), ink: c === ink, hidden: svg.getAttribute('aria-hidden') === 'true' };
          }) }));
        })()`);
        for (const { where, lines, icons } of found) {
          const about = `${where}, ${theme}`;
          assert.ok(lines > 0, about);
          assert.equal(icons.length, lines, `${about}: one to a line`);
          for (const i of icons) {
            assert.ok(i.ratio >= 3, `${about}: ${i.ratio}`);
            assert.ok([16, 20, 24].includes(i.size), `${about}: ${i.size}`);
            assert.deepEqual([i.hidden, i.ink], [true, true], about);
          }
        }
      }
    }
  } finally {
    await page?.close();
    await site.close();
  }
});
