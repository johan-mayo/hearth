// Rules the page's source keeps, checked by reading it: it talks to its own server and nowhere else,
// writes no markup from data, and carries no styling or code that nothing uses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const WEB = resolve(import.meta.dirname, "../web");
const files = (dir: string, kind: RegExp): { name: string; text: string }[] =>
  readdirSync(join(WEB, dir), { recursive: true, encoding: "utf8" }).filter((f) => kind.test(f)).map((f) => ({ name: `web/${dir}/${f}`, text: readFileSync(join(WEB, dir, f), "utf8") }));
/** Source without its comments. Good enough for this code: no string here has a comment's opening in it. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const scripts = files("src", /\.tsx?$/);
const css = code(readFileSync(join(WEB, "src/styles.css"), "utf8"));

test("the page only ever asks its own server: every request is to a relative api/ path", () => {
  let asked = 0;
  for (const { name, text } of scripts) {
    const source = code(text);
    for (const [, to] of source.matchAll(/\bfetch\(\s*([^,)]+)/g)) {
      asked++;
      // send() is handed its path; what it is handed is checked below.
      if (name === "web/src/api.ts" && to === "path") continue;
      assert.match(to!, /^["`]api\//, `${name}: fetch(${to}`);
    }
    for (const [, to] of source.matchAll(/\b(?:send|save)(?:<[^(]*>)?\(\s*(?:method|"(?:POST|PATCH)"),\s*([^,)]+)/g)) {
      asked++;
      // The account dialog writes its path once and hands it on.
      if (name === "web/src/setup.tsx" && to === "path") continue;
      assert.match(to!, /^["`]api\//, `${name}: send(…, ${to}`);
    }
    assert.doesNotMatch(source, /XMLHttpRequest|sendBeacon|WebSocket|EventSource|RTCPeerConnection|importScripts|serviceWorker/, name);
  }
  const paths = [...code(scripts.find((s) => s.name === "web/src/setup.tsx")!.text).matchAll(/\bconst path = (.+)/g)].map((m) => m[1]!);
  assert.ok(paths.length > 0 && paths.every((p) => p.startsWith("`api/accounts/")), paths.join("\n"));
  assert.ok(asked > 12, `only ${asked} requests were found: the scan is looking for the wrong thing`);
});

test("no address of anywhere else is written in the page, its styles or its files", () => {
  const all = [...scripts, ...files("src", /\.css$/), ...files("public", /\.(js|svg|html|json)$/), { name: "web/index.html", text: readFileSync(join(WEB, "index.html"), "utf8") }];
  for (const { name, text } of all) {
    // A drawing's xmlns is a name, not an address: nothing is fetched from it.
    assert.doesNotMatch(text.replaceAll(/xmlns(:xlink)?="http:\/\/www\.w3\.org\/[\w/]+"/g, ""), /\b(https?|wss?|ftp):\/\/|["'(`]\/\/[a-z0-9]/i, name);
    assert.doesNotMatch(code(text), /@import|url\(\s*["']?(?!#|data:)/i, name);
  }
  // Nothing is brought in but React and the page's own files.
  for (const { name, text } of scripts) for (const [, from] of code(text).matchAll(/^(?:import|export)\b(?:[^"=;]*\bfrom)?\s*"([^"]+)";/gm)) assert.match(from!, /^(\.\.?\/|react(-dom\/client)?$)/, `${name} imports ${from}`);
});

test("what comes from the bank is only ever text: no markup is made from a string", () => {
  for (const { name, text } of scripts) assert.doesNotMatch(code(text), /dangerouslySetInnerHTML|\.(inner|outer)HTML\b|insertAdjacentHTML|document\.write|\beval\(|new Function|javascript:/, name);
});

test("every button says what kind it is, so none submits a form by accident", () => {
  let buttons = 0;
  for (const { name, text } of scripts) for (const [tag] of code(text).matchAll(/<button\b[^>]*/g)) {
    buttons++;
    assert.match(tag, /\btype="(button|submit)"/, `${name}: ${tag}`);
  }
  assert.ok(buttons > 40);
});

test("every table heading says whether it heads a column or a row", () => {
  let headings = 0;
  for (const { name, text } of scripts) for (const [tag] of code(text).matchAll(/<th\b[^>]*/g)) {
    headings++;
    assert.match(tag, /\bscope="(col|row)"/, `${name}: ${tag}`);
  }
  assert.ok(headings > 20);
});

test("motion is only for whoever has not asked for less of it", () => {
  // Every animation sits in a block that asks first. A transition is undone for everyone who has asked.
  const asked = [...css.matchAll(/@media \(prefers-reduced-motion: no-preference\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");
  assert.equal([...css.matchAll(/\banimation\s*:/g)].length, [...asked.matchAll(/\banimation\s*:/g)].length);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\*[^}]*transition: none !important/);
  for (const { name, text } of scripts) assert.doesNotMatch(code(text), /behavior: "smooth"|\.animate\(/, name);
});

test("no styling is left over from something that has gone", () => {
  const words = new Set(scripts.flatMap(({ text }) => code(text).match(/[A-Za-z][\w-]*/g) ?? []));
  const classes = new Set([...css.replace(/"[^"]*"/g, "").matchAll(/\.([a-z][a-z0-9-]*)(?=[^{}]*\{)/g)].map((m) => m[1]!));
  assert.deepEqual([...classes].filter((c) => !words.has(c)).sort(), []);
  const tokens = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
  const used = css + scripts.map((s) => s.text).join("\n");
  assert.deepEqual([...tokens].filter((t) => !used.includes(`var(${t})`) && !used.includes(`var(${t},`) && !used.includes(`"${t}"`)).sort(), [], "a token nothing uses");
  assert.deepEqual([...new Set([...used.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]!))].filter((t) => !tokens.has(t)), [], "a token that is not set");
});

test("nothing is exported that nothing else uses", () => {
  const unused: string[] = [];
  const everywhere = [...scripts, ...readdirSync(import.meta.dirname).filter((f) => f.endsWith(".ts")).map((f) => ({ name: f, text: readFileSync(join(import.meta.dirname, f), "utf8") }))];
  // A generated file comes whole: the icons are looked up by name, and not taken one by one.
  for (const { name, text } of scripts.filter((s) => !s.text.startsWith("// Generated by "))) for (const [, what] of code(text).matchAll(/^export (?:async )?(?:function|const|class) (\w+)/gm)) {
    if (!everywhere.some((f) => f.name !== name && new RegExp(`\\b${what}\\b`).test(f.text))) unused.push(`${name}: ${what}`);
  }
  assert.deepEqual(unused, []);
});
