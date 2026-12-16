// Reads the colour tokens out of web/src/styles.css, as the tests need them: the light theme's
// block, and the dark theme's two (a dark system with nothing chosen, and Dark chosen in Settings).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const css = readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the first rule with exactly this selector, as written. */
export function block(selector: string, from = css): Map<string, string> {
  const rule = new RegExp(`(?:^|[}{;\\s])${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^{}]*)\\}`).exec(from);
  assert.ok(rule, `no rule for ${selector}`);
  const found = new Map<string, string>();
  for (const declaration of rule[1]!.split(";")) {
    const at = declaration.indexOf(":");
    if (at > 0) found.set(declaration.slice(0, at).trim(), declaration.slice(at + 1).trim());
  }
  return found;
}

/** What is inside the one `@media (prefers-color-scheme: dark)` that sets tokens. */
export function darkMedia(): string {
  const start = css.indexOf("@media (prefers-color-scheme: dark)");
  assert.ok(start >= 0, "no dark media query");
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(css.indexOf("{", start) + 1, i);
  }
  throw new Error("the dark media query never closes");
}

export const light = block(":root");
export const darkAuto = block(`:root:where(:not([data-theme="light"]))`, darkMedia());
export const darkChosen = block(`:root[data-theme="dark"]`);
export const themes = { light, "dark (system)": darkAuto, "dark (chosen)": darkChosen };
