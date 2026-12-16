// Money is stored as integer cents everywhere so sums never pick up float error.

/** Parses "$1,234.56", "-12.3", "(45.00)" or a plain number of dollars into cents. */
export function toCents(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input)) throw new Error(`Invalid amount: ${input}`);
    return Math.round(input * 100);
  }
  let s = input.trim();
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[$,\s]/g, "");
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (!m[1] && !m[2])) throw new Error(`Invalid amount: "${input}"`);
  const frac = m[2] ?? "";
  const cents =
    Number(m[1] || "0") * 100 +
    Number((frac + "00").slice(0, 2)) +
    (Number(frac[2] ?? "0") >= 5 ? 1 : 0);
  return negative && cents !== 0 ? -cents : cents;
}

export function formatCents(cents: number): string {
  const abs = Math.abs(cents);
  const whole = Math.trunc(abs / 100).toLocaleString("en-US");
  return `${cents < 0 ? "-" : ""}$${whole}.${String(abs % 100).padStart(2, "0")}`;
}

/** Today's date in local time as YYYY-MM-DD. */
export function today(): string {
  return new Date().toLocaleDateString("en-CA");
}

/** Accepts YYYY-MM-DD or US-style M/D/YYYY (or M/D/YY) and returns YYYY-MM-DD. */
export function parseDate(input: string): string {
  const s = input.trim();
  let y: number, mo: number, d: number;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) {
    [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s))) {
    [mo, d, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (y < 100) y += 2000;
  } else {
    throw new Error(`Unrecognised date: "${input}" (use YYYY-MM-DD or M/D/YYYY)`);
  }
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw new Error(`Not a real date: "${input}"`);
  }
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
