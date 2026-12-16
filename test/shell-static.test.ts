// The page's policy allows scripts only from the app's own address, so the theme has to be set by
// a file, before anything is drawn, and that file must do nothing else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../web/${path}`, import.meta.url), "utf8");

test("the page has no inline script and loads the theme before the app", () => {
  const html = read("index.html");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 2);
  for (const [, attributes, body] of scripts) {
    assert.match(attributes!, /\bsrc="\/[^"/][^"]*"/, "a script without a file of its own, or from somewhere else");
    assert.equal(body!.trim(), "", "a script with code written in the page");
  }
  assert.match(scripts[0]![1]!, /src="\/theme-init\.js"/);
  assert.doesNotMatch(scripts[0]![1]!, /\b(async|defer|type="module")\b/, "the theme must be set before the first paint");
  assert.ok(html.indexOf("theme-init.js") < html.indexOf("</head>"), "the theme script belongs in the head");
  // Nothing else in the page runs code or comes from another place.
  assert.doesNotMatch(html, /\son[a-z]+\s*=|javascript:|<style\b|https?:\/\//i);
});

test("the theme script reads one key and sets one attribute, and nothing else", () => {
  const code = read("public/theme-init.js").replace(/\/\/.*$/gm, "");
  const strings = [...code.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(strings, ["hearth-theme", "light", "dark"]);
  const words = new Set(code.replace(/"[^"]*"/g, "").match(/[A-Za-z_$][\w$]*/g));
  assert.deepEqual([...words].sort(), ["catch", "dataset", "document", "documentElement", "e", "function", "getItem", "if", "localStorage", "theme", "try", "var"]);
  assert.match(code, /try\s*\{[\s\S]*localStorage\.getItem\("hearth-theme"\)[\s\S]*\}\s*catch/, "storage can be blocked: reading it must not stop the page");
  assert.match(code, /document\.documentElement\.dataset\.theme = theme/);
  // The same key and the same two values as the switch in Settings.
  const theme = read("src/theme.ts");
  assert.match(theme, /const KEY = "hearth-theme";/);
  assert.match(theme, /stored === "light" \|\| stored === "dark"/);
  assert.doesNotMatch(theme, /fetch|XMLHttpRequest|sendBeacon|api\//, "the theme is not sent anywhere");
});
