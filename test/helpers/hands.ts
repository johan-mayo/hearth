// The app in a browser, on a database of the test's own, with the ways a person has of using it: pressing a button by its
// words, the keyboard, and reading what is on the page.
import { openReadOnly, type Db } from "../../src/db.ts";
import { type Page, findChromium, openPage } from "./browser.ts";
import { openSite } from "./site.ts";

const chromium = findChromium();
export const noBrowser = chromium ? false : "no Chromium on this machine (HEARTH_TEST_CHROMIUM can name one)";
const KEYS = { Tab: 9, Enter: 13, Escape: 27 };

/** Opens `hash` once `ready` is there, and shuts everything again however the test goes. */
export async function withApp(path: string, hash: string, ready: string, use: (app: ReturnType<typeof hands>) => Promise<void>, width = 1280) {
  let site: Awaited<ReturnType<typeof openSite>> | undefined;
  let page: Page | undefined;
  try {
    site = await openSite(path, process.env.HEARTH_TEST_WEB, true);
    page = await openPage(chromium!);
    await page.cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 700 });
    const app = hands(page, path, site.url);
    await app.go(hash, ready);
    await use(app);
  } finally {
    await page?.close();
    await site?.close();
  }
}

function hands(p: Page, path: string, url: string) {
  const one = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
  // By its whole text, what is only read aloud included: "Looks right: Sample Bistro".
  const button = (within: string, name: string) => `[...document.querySelectorAll(${JSON.stringify(within)})].flatMap((x) => [...x.querySelectorAll('button, main a, nav a')]).find((b) => b.textContent.trim().startsWith(${JSON.stringify(name)}))`;
  const text = (selector: string) => p.run<string>(`${one(selector)}?.textContent ?? ''`);
  return {
    p, text,
    go: async (hash: string, ready: string) => {
      await p.cdp("Page.navigate", { url: `${url}/${hash}` });
      await p.until(`location.hash === ${JSON.stringify(hash)} && !!${one(ready)}`, `${ready} at ${hash}`);
    },
    press: async (within: string, name: string) => {
      await p.until(`!!${button(within, name)} && !${button(within, name)}.disabled`, `a button ${name}`);
      const at = await p.run<{ x: number; y: number }>(`(() => { const b = ${button(within, name)}; b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await p.cdp("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    },
    has: (within: string, name: string) => p.run<boolean>(`!!${button(within, name)}`),
    key: async (key: keyof typeof KEYS) => {
      await p.cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: KEYS[key], ...(key === "Enter" && { text: "\r" }) });
      await p.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: KEYS[key] });
    },
    /** Puts the keyboard on a button, as Tab would in the end. */
    onto: (within: string, name: string) => p.run(`${button(within, name)}.focus()`),
    type: (selector: string, value: string) => p.run(`(() => {
      const el = ${one(selector)};
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    })()`),
    says: (selector: string, words: string) => p.until(`(${one(selector)}?.textContent ?? '').includes(${JSON.stringify(words)})`, `"${words}" in ${selector}`),
    gone: (selector: string) => p.until(`!${one(selector)}`, `${selector} to go`),
    all: (selector: string) => p.run<string[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((x) => x.textContent.trim())`),
    focused: () => p.run<string>("document.activeElement.textContent"),
    /** Whether the page, and everything in `within`, is inside the screen from side to side. */
    fits: (within: string) => p.run<boolean>(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll(${JSON.stringify(`${within} *`)})].every((x) => !x.checkVisibility() || x.closest('.sr') || x.getBoundingClientRect().right <= innerWidth + 0.5)`),
    stored: <T>(look: (db: Db) => T): T => { const db = openReadOnly(path); try { return look(db); } finally { db.close(); } },
  };
}
