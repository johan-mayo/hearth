// What the server's log says of a fault of its own: the kind of error and where in the code it came from,
// and never its message, which can hold a name, an amount or a line of a file.
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const MOST_FRAMES = 3;
// "at ", what was called if it has a name, and a file, line and column. Anything else is not a frame.
const FRAME = /^ {4}at (?:((?:async |new )*[\w$.<>]+)(?: \[as [\w$.]+\])? \()?((?:file:\/\/|node:|\/)[^()]*):(\d+):(\d+)\)?$/;

/** A file as the log names it: from the top of the repository, or Node's own. Undefined for one that is anywhere else. */
function placed(file: string): string | undefined {
  if (file.startsWith("node:")) return /^node:[\w/]+$/.test(file) ? file : undefined;
  let path: string;
  try {
    path = relative(ROOT, file.startsWith("file:") ? fileURLToPath(file) : file);
  } catch {
    return undefined;
  }
  return path && !isAbsolute(path) && !path.startsWith("..") && /^[\w@+./-]+$/.test(path) ? path : undefined;
}

/**
 * The first few stack frames. A stack starts with the message, which can be several lines long and can
 * itself have a line that looks like a frame, so all of it is cut away first. If it is not there to be cut
 * away (it was changed after the error was made), nothing says where it ends, and no frame is given.
 */
function frames(err: { message?: unknown; stack?: unknown }): string[] {
  const { message, stack } = err;
  if (typeof stack !== "string" || typeof message !== "string") return [];
  const start = stack.indexOf(message);
  if (start < 0) return [];
  const found: string[] = [];
  for (const line of stack.slice(start + message.length).split("\n").slice(1)) {
    const [, called, file, row, column] = FRAME.exec(line) ?? [];
    const path = file && placed(file);
    if (path) found.push(`    at ${called ? `${called} (${path}:${row}:${column})` : `${path}:${row}:${column}`}`);
    if (found.length === MOST_FRAMES) break;
  }
  return found;
}

/** An error as it goes into the log: its name, and up to three lines of where it came from. */
export function faultForLog(err: unknown): string {
  const e = (typeof err === "object" && err !== null ? err : {}) as { name?: unknown; message?: unknown; stack?: unknown };
  return [typeof e.name === "string" && /^[A-Za-z]\w{0,39}$/.test(e.name) ? e.name : "Error", ...frames(e)].join("\n");
}
