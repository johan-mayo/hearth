// The demo household (src/seed-demo.ts) in a throwaway database, as if seeded on a given day.
// It is all made up, and the same day always gives the same household.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEMO_TODAY = "2026-12-14";

/** Seeds the demo and gives back where it is. The folder goes when the tests that asked for it are done. */
export function seedDemo(after: (done: () => void) => void, today = DEMO_TODAY): string {
  const dir = mkdtempSync(join(tmpdir(), "hearth-demo-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "finance.db");
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../../src/seed-demo.ts"), `--today=${today}`], {
    env: { ...process.env, FIN_DB: path, FIN_INBOX: join(dir, "inbox") }, stdio: "ignore",
  });
  return path;
}
