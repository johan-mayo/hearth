// A real browser for the few things only layout can answer: a Chromium already on this machine,
// headless, driven over its DevTools protocol. Nothing is installed for it. It gets a throwaway
// profile, and it can look up no name and reach nothing but this machine.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome"];
const ELSEWHERE = ["/snap/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];

/** The Chromium to use, or undefined where there is none: HEARTH_TEST_CHROMIUM if it is set, otherwise the first found. */
export function findChromium(): string | undefined {
  if (process.env.HEARTH_TEST_CHROMIUM) return process.env.HEARTH_TEST_CHROMIUM;
  return [...(process.env.PATH ?? "").split(delimiter).flatMap((dir) => NAMES.map((name) => join(dir, name))), ...ELSEWHERE].find((path) => existsSync(path));
}

export interface Page {
  cdp: (method: string, params?: Record<string, unknown>) => Promise<any>;
  /** Runs an expression in the page and gives back its value. */
  run: <T>(expression: string) => Promise<T>;
  /** Runs an expression until it is true. */
  until: (expression: string, what: string) => Promise<void>;
  close: () => Promise<void>;
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** `names` are made-up host names that are to be found on this machine, for a test that serves something under them. Their certificates are the test's own, so none is checked then. */
export async function openPage(path: string, names: string[] = []): Promise<Page> {
  const profile = mkdtempSync(join(tmpdir(), "hearth-browser-"));
  const browser = spawn(path, [
    "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    `--host-resolver-rules=${names.map((name) => `MAP ${name} 127.0.0.1, `).join("")}MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, ...(names.length ? ["--ignore-certificate-errors"] : []), `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    // Chromium will not start as root with its sandbox on; the only pages it opens are this test's own.
    ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "about:blank",
    // What it puts in the temporary folder goes in its profile instead, to be removed with it.
  ], { stdio: "ignore", env: { ...process.env, TMPDIR: profile } });
  const gone = new Promise<void>((done) => { browser.once("exit", () => done()); browser.once("error", () => done()); });
  const close = async () => {
    browser.kill();
    await Promise.race([gone, pause(5000)]);
    // Its helper processes outlive it by a moment and go on writing to the profile, and one of them
    // will make the folder again after it has gone. So it is done once it has stayed gone for a while.
    for (let i = 0, gone = 0; gone < 5; i++) {
      try { rmSync(profile, { recursive: true, force: true }); } catch (err) { if (i >= 50) throw err; }
      await pause(100);
      gone = existsSync(profile) ? 0 : gone + 1;
    }
  };
  try {
    const where = join(profile, "DevToolsActivePort");
    let page: { webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 150 && !page; i++) {
      await pause(100);
      if (!existsSync(where)) continue;
      const port = readFileSync(where, "utf8").split("\n")[0];
      const open = await fetch(`http://127.0.0.1:${port}/json`).then((res) => res.json(), () => []) as { type: string; webSocketDebuggerUrl: string }[];
      page = open.find((t) => t.type === "page");
    }
    if (!page) throw new Error(`${path} did not start`);
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((done, failed) => { socket.onopen = done; socket.onerror = failed; });
    const waiting = new Map<number, { done: (value: any) => void; failed: (err: Error) => void }>();
    let last = 0;
    socket.onmessage = ({ data }) => {
      const answer = JSON.parse(String(data)) as { id?: number; result?: unknown; error?: { message: string } };
      const asked = answer.id === undefined ? undefined : waiting.get(answer.id);
      if (!asked) return;
      waiting.delete(answer.id!);
      if (answer.error) asked.failed(new Error(answer.error.message)); else asked.done(answer.result);
    };
    // A browser that has gone answers nothing: say so, and do not wait for it.
    let lost = false;
    socket.onclose = () => { lost = true; for (const { failed } of waiting.values()) failed(new Error("The browser closed")); waiting.clear(); };
    const cdp: Page["cdp"] = (method, params = {}) => new Promise((done, failed) => {
      if (lost) return failed(new Error("The browser closed"));
      waiting.set(++last, { done, failed });
      socket.send(JSON.stringify({ id: last, method, params }));
    });
    const run: Page["run"] = async (expression) => {
      const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    const until: Page["until"] = async (expression, what) => {
      for (let i = 0; i < 200; i++) { if (await run(expression)) return; await pause(50); }
      throw new Error(`Waited ten seconds for ${what}`);
    };
    await cdp("Page.enable");
    return { cdp, run, until, close: async () => { socket.close(); await close(); } };
  } catch (err) {
    await close();
    throw err;
  }
}
