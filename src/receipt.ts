// What lets an undo take back the one change it belongs to, and nothing else. The server makes a receipt
// when it makes a change, keeps it beside the change and hands it to whoever asked. An undo sends it back.
// The next change to the same thing puts another in its place, or none, so a receipt is good once at most.
//
// A receipt is never logged, never in what a read answers, and never reachable over MCP: the tables that
// hold them are not on its list (src/mcp-schema.ts).
import { randomBytes, timingSafeEqual } from "node:crypto";

const BYTES = 32;
const WRITTEN = /^[A-Za-z0-9_-]{43}$/;

/** A new one: 256 bits from the operating system, as 43 letters, digits, "-" and "_". */
export const newReceipt = (): string => randomBytes(BYTES).toString("base64url");
/** Whether what was sent is written as a receipt is. It says nothing about whether it is anybody's. */
export const isReceipt = (value: unknown): value is string => typeof value === "string" && WRITTEN.test(value);
/** Whether two receipts are the same one, in a time that says nothing about how alike they are. */
export const sameReceipt = (a: string, b: string): boolean => isReceipt(a) && isReceipt(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** What an undo is told when its receipt is not, or is no longer, the one that is kept. */
export const TOO_LATE = "That can't be undone any more.";
