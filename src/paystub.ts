// Reads a pay stub PDF into the handful of figures an income event holds.
//
// The text comes out of the PDF with `pdftotext` (poppler), on this machine. Nothing is kept:
// not the file, not its text. Social Security numbers and account numbers are taken out of the
// text before anything else looks at it, so they never reach the form, the database, or anything
// the text might later be handed to. The figures are found by the label on their line, which
// works across the common payroll layouts but is a first reading, not a verdict: the form shows
// what was found for you to confirm, and checks it against the bank deposit.

import { execFile } from "node:child_process";
import { looseDate } from "./import-vesting.ts";
import { toCents } from "./money.ts";

export const STUB_FIELDS = ["gross", "federal", "state", "social_security", "medicare", "sdi", "pretax_401k", "hsa", "net"] as const;
export type StubField = (typeof STUB_FIELDS)[number];
/** Also on a stub, and bound for an account rather than withheld as tax: the employer's side, Roth money, vested stock. */
export const STUB_EXTRAS = ["match_401k", "roth_401k", "hsa_employer", "rsu"] as const;
export type StubExtra = (typeof STUB_EXTRAS)[number];

/** How long pdftotext may take over one file, and how much text it may give back. */
const PDF_TIME_MS = 15_000, PDF_TEXT_BYTES = 4 * 1024 * 1024;
/** Hearth's own limit, past Node's: a pdftotext that leaves something of its own holding the pipe open can't keep the stub waiting. */
const PDF_BACKSTOP_MS = 16_000;

/**
 * The PDF's text with its layout kept, so a label and its figures stay on one line. Fails with a message fit to show.
 * The file goes in through a pipe and the text comes back through another: no shell, and no file on disk. Hearth answers
 * other requests while it waits, and a pdftotext that takes too long, or says too much, is killed outright.
 */
export function pdfText(file: Buffer): Promise<string> {
  if (file.subarray(0, 5).toString("latin1") !== "%PDF-") return Promise.reject(new Error("That isn't a PDF. Download the pay stub as a PDF, or type the figures in"));
  return new Promise((done, failed) => {
    const unread = () => new Error("That PDF couldn't be read. Type the figures in instead");
    const child = execFile("pdftotext", ["-layout", "-", "-"], { encoding: "buffer", timeout: PDF_TIME_MS, killSignal: "SIGKILL", maxBuffer: PDF_TEXT_BYTES }, (err, text) => {
      clearTimeout(backstop);
      if (!err) return done(text.toString("utf8"));
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return failed(new Error("Reading a PDF needs the pdftotext tool (the poppler-utils package), which isn't installed. Type the figures in instead"));
      // Too much text is ended with the signal Node is given for a time out, so it is killed outright either way.
      failed(unread());
    });
    const backstop = setTimeout(() => {
      child.kill("SIGKILL");
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy();
      failed(unread());
    }, PDF_BACKSTOP_MS);
    // One that stops reading early, as when it is killed, leaves the rest of the file unwritten: that is no error of ours.
    child.stdin?.on("error", () => {});
    child.stdin?.end(file);
  });
}

/** Takes out anything shaped like a Social Security number or an account number, masked or not. */
export function redact(text: string): { text: string; removed: number } {
  let removed = 0;
  const clean = text
    .replace(/(?<![\d-])(?:\d{3}|[Xx*#]{3})[- ](?:\d{2}|[Xx*#]{2})[- ]\d{4}(?![\d-])/g, () => (removed++, "[removed]"))
    .replace(/[Xx*#]{2,}[- ]?\d{2,}/g, () => (removed++, "[removed]"))
    // A long run of digits is an account, routing or ID number. Money has a decimal point and commas.
    .replace(/(?<![\d.,$])\d{7,}(?![\d]|[.,]\d)/g, () => (removed++, "[removed]"));
  return { text: clean, removed };
}

const AMOUNT = /\$?\d[\d,]*\.\d{2}(?!\d)/g;
const AMOUNT_WORD = /^[($*-]*\d[\d,]*\.\d{2}\)?-?$/;
const DATE = /\b(\d{1,2}\/\d{1,2}\/(?:\d{4}|\d{2})|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\.? \d{1,2},? \d{4})\b/;
const amounts = (line: string) => (line.match(AMOUNT) ?? []).map((a) => Math.abs(toCents(a)));

/** A label and the figures that follow it, with the column each figure ends in. */
interface Segment { label: string; figures: { cents: number; end: number }[] }

/**
 * Splits a line into label-and-figures runs. A stub often prints two tables side by side, so
 * one line of text can hold "Gross Pay 4,000.00 40,000.00" and, further right, an unrelated
 * "401(k) 200.00 2,000.00"; each label keeps only the figures up to the next label.
 */
function segments(line: string): Segment[] {
  const found: Segment[] = [];
  let open: Segment | null = null;
  for (const word of line.matchAll(/\S+/g)) {
    if (AMOUNT_WORD.test(word[0])) {
      open ??= { label: "", figures: [] };
      // Where the last digit sits: a trailing minus or bracket must not shift the column.
      open.figures.push({ cents: toCents(word[0].replace(/[^\d.,]/g, "")), end: word.index + word[0].search(/\d\D*$/) });
    } else if (!open || open.figures.length > 0) {
      if (open) found.push(open);
      open = { label: word[0], figures: [] };
    } else open.label += ` ${word[0]}`;
  }
  if (open) found.push(open);
  return found;
}

// Checked in this order, and a label feeds only the first field it fits: "Fed Med/EE" is Medicare, not federal tax.
const LABELS: [Exclude<StubField, "net"> | StubExtra, RegExp, RegExp?][] = [
  ["match_401k", /401 ?\(?k\)?.*(match|employer|\ber\b)|(match|employer|\ber\b).*401 ?\(?k\)?/i, /loan/i],
  ["roth_401k", /roth.*401|401.*roth/i, /match|employer|\ber\b|loan/i],
  ["hsa_employer", /(\bhsa\b|health savings).*(employer|\ber\b|seed|match)|(employer|\ber\b).*(\bhsa\b|health savings)/i],
  ["rsu", /\brsus?\b|\bpsus?\b|restricted stock/i, /memo|tax|offset|refund/i],
  ["medicare", /medicare|\bfed med\b|\bmed ?ee\b/i, /taxable|wage|employer|\ber\b/i],
  ["social_security", /social security|soc\.? ?sec|oasdi|\bfica\b|\bss tax\b/i, /taxable|wage|employer|\ber\b/i],
  ["sdi", /\bsdi\b|\bvdi\b|\bvpdi\b|disabilit/i, /taxable|wage|employer|insur|\bltd\b|\bstd\b|long|short|plan/i],
  ["federal", /\bfed(eral)?\b.*(tax|withh|w\/h|income)|\bfitw?\b/i, /taxable|wage|unemploy|ytd/i],
  ["state", /\bstate\b.*(tax|withh|w\/h|income)|\bsitw?\b|\b[a-z]{2} (income tax|withholding|w\/h)/i, /taxable|wage|unemploy|disab/i],
  ["pretax_401k", /401 ?\(?k\)?/i, /roth|match|employer|\ber\b|loan/i],
  ["hsa", /\bhsa\b|health savings/i, /employer|\ber\b/i],
  ["gross", /gross (pay|earnings|wages)|total gross|total earnings|^\W*gross\b/i, /taxable/i],
];
/** "Net Pay", not "Net Pay Advance" or "Net Pay Distribution": the label has to end there. */
const NET = /^\W*(total )?net (pay|check|amount)\W*$/i;
const NET_LOOSE = /net (pay|check|amount)|take.?home|total net/i;
/** A tax line that doesn't say whose tax it is; the heading above it does. */
const UNNAMED_TAX = /^\W*(ee )?(withholding|income)( tax)?\W*$/i;
const TAX_HEADING = /(?:tax(?:es)?(?: deductions?)?|withholdings?)\s*[:–-]\s*([A-Za-z][A-Za-z .]*)/i;

/**
 * Finds the pay date and this period's figures in a stub's text. A figure it can't find is
 * left out rather than guessed. `found` lists what it did find. `depositCents`, the amount that
 * reached the bank, settles which figure is the take-home pay when more than one line could be.
 */
export function readPayStub(text: string, depositCents?: number): { paid_on: string | null; cents: Partial<Record<StubField, number>>; extra: Partial<Record<StubExtra, number>>; found: StubField[] } {
  const lines = text.split(/\r?\n/);
  const cents: Partial<Record<StubField | StubExtra, number>> = {};
  const net: { cents: number; exact: boolean }[] = [];
  let paidOn: string | null = null;

  const fieldOf = (label: string, section: "federal" | "state" | null) =>
    LABELS.find(([, fits, not]) => fits.test(label) && !not?.test(label))?.[0] ?? (section && UNNAMED_TAX.test(label) ? section : NET.test(label) ? "net" : undefined);

  // A stub prints this period beside the year to date. Where a line has both, the columns they end in
  // say which is which, so a line with only a year-to-date figure isn't mistaken for this period's.
  // Only lines whose label is recognised are trusted for this: an earnings line's rate and hours are not a pair.
  const parsed = lines.map(segments);
  const periodColumns = new Set<number>();
  const yearColumns = new Set<number>();
  let heading: "federal" | "state" | null = null;
  const headings = lines.map((line, i) => {
    if (parsed[i]!.every((s) => s.figures.length === 0) && /[a-z]/i.test(line)) {
      const tax = TAX_HEADING.exec(line);
      // A heading out in a right-hand table says nothing about the left one.
      if (tax) heading = /fed/i.test(tax[1]!) ? "federal" : "state";
      else if (line.search(/\S/) <= 12) heading = null;
    }
    return heading;
  });
  parsed.forEach((line, i) => line.forEach((s) => {
    if (s.figures.length < 2 || !fieldOf(s.label, headings[i]!)) return;
    const [a, b] = s.figures.slice(-2) as [Segment["figures"][number], Segment["figures"][number]];
    if (a.cents === b.cents) return;
    periodColumns.add((a.cents < b.cents ? a : b).end);
    yearColumns.add((a.cents < b.cents ? b : a).end);
  }));
  const near = (columns: Set<number>, at: number) => [...columns].some((c) => Math.abs(c - at) <= 2);
  /** This period's figure: the smaller of the last two, or a lone figure unless it sits in the year-to-date column. */
  const current = (s: Segment): number | null => {
    if (s.figures.length >= 2) return Math.min(...s.figures.slice(-2).map((f) => f.cents));
    const only = s.figures[0];
    return !only || (near(yearColumns, only.end) && !near(periodColumns, only.end)) ? null : only.cents;
  };

  lines.forEach((line, i) => {
    if (paidOn === null && /\b(pay|check|payment|advice|deposit) ?date\b/i.test(line)) {
      // The date sits after its label, or under it when the labels are a row of column headings.
      const after = DATE.exec(line.slice(line.search(/\b(pay|check|payment|advice|deposit) ?date\b/i)));
      const found = after?.[1] ?? [...(lines[i + 1] ?? "").matchAll(new RegExp(DATE, "g"))].at(-1)?.[1];
      paidOn = found ? looseDate(found) : null;
    }
    // A summary laid out as a table: the labels in one row, "Current" and its figures in the next.
    if (amounts(line).length === 0 && /gross (pay|earnings)/i.test(line) && /net pay/i.test(line)) {
      const columns = line.trim().split(/\s{2,}/);
      const row = lines.slice(i + 1, i + 4).find((l) => /^\s*current\b/i.test(l)) ?? lines[i + 1] ?? "";
      const figures = amounts(row);
      const labelled = columns.filter((c) => !/^(current|ytd)?$/i.test(c));
      if (figures.length === labelled.length) {
        labelled.forEach((c, at) => {
          if (/gross/i.test(c)) cents.gross ??= figures[at]!;
          if (/net pay/i.test(c)) net.push({ cents: figures[at]!, exact: true });
        });
      }
      return;
    }
    for (const s of parsed[i]!) {
      const figure = current(s);
      if (figure === null) continue;
      const field = fieldOf(s.label, headings[i]!);
      if (field === "net") net.push({ cents: figure, exact: true });
      else if (field) cents[field] ??= figure;
      else if (NET_LOOSE.test(s.label)) net.push({ cents: figure, exact: false });
    }
  });
  // Take-home pay: the figure that matches what reached the bank if there is one, else the line labelled exactly so.
  const taken = net.find((n) => n.cents === depositCents) ?? net.find((n) => n.exact) ?? net[0];
  if (taken) cents.net = taken.cents;
  const pick = <K extends StubField | StubExtra>(keys: readonly K[]) => Object.fromEntries(keys.filter((k) => cents[k] !== undefined).map((k) => [k, cents[k]])) as Partial<Record<K, number>>;
  return { paid_on: paidOn, cents: pick(STUB_FIELDS), extra: pick(STUB_EXTRAS), found: STUB_FIELDS.filter((f) => cents[f] !== undefined) };
}
