// The MCP `query` tool with a clock on it. SQLite here runs on the calling thread and cannot be
// interrupted from it, so a query that never ends would hang the server for good. Each query is
// therefore run by a short-lived copy of this file as a separate process, on a copy of only what it
// may read (mcp-schema.ts), and that process is killed outright if it runs past its time.
import { execFile } from "node:child_process";
import { openCurated } from "./mcp-schema.ts";
import { assertSingleSelect, rawQuery } from "./queries.ts";

export const QUERY_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

type Answer = { ok: true; result: ReturnType<typeof rawQuery> } | { ok: false; error: string };

/** Runs one SELECT against the database at `dbPath`, giving up after `timeoutMs`. */
export function timedQuery(dbPath: string, sql: string, timeoutMs = QUERY_TIMEOUT_MS): Promise<ReturnType<typeof rawQuery>> {
  assertSingleSelect(sql); // refused here first, so nothing is started for a query that is not one
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", import.meta.filename, dbPath],
      { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          const stopped = (err as { killed?: boolean; signal?: string }).killed || (err as { signal?: string }).signal === "SIGKILL";
          const seconds = timeoutMs / 1000;
          return reject(new Error(stopped
            ? `The query was stopped after ${seconds} second${seconds === 1 ? "" : "s"}. Narrow it down (a date range, fewer joins) and try again.`
            : "The query could not be run."));
        }
        let answer: Answer;
        try { answer = JSON.parse(stdout) as Answer; } catch { return reject(new Error("The query could not be run.")); }
        if (answer.ok) resolve(answer.result); else reject(new Error(answer.error));
      },
    );
    child.stdin?.end(sql);
  });
}

// The other half: the process that does the reading. It is given the database's path and the
// query on stdin, and says what it found, or why not, as one line of JSON.
if (import.meta.main) {
  let sql = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) sql += chunk;
  let answer: Answer;
  try {
    answer = { ok: true, result: rawQuery(openCurated(process.argv[2]), sql) };
  } catch (err) {
    answer = { ok: false, error: (err as Error).message };
  }
  process.stdout.write(JSON.stringify(answer));
}
