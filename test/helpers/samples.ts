// Files of the kinds Hearth is sent, made up for tests: a bank sync batch, and a pay stub's PDF.
import { BATCH_FORMAT } from "../../src/batch.ts";

export const CHECKING = "acct-checking-0001";
export const CARD = "acct-card-0001";
export const PLAN = "acct-plan-0001";

/** A small batch that is right in every respect; tests bend one thing at a time. */
export function sampleBatch(change: (b: any) => void = () => {}) {
  const b = {
    format: BATCH_FORMAT, version: 1, batch_id: "0b0e6c1e-5a55-4c0e-9c57-1f6f4c1f0a01", source: "testfeed", created_at: "2026-12-10T10:00:00Z",
    accounts: [
      { source_account_id: CHECKING, institution: "Acme CU", name: "Example Checking ...4821", official_name: null, class: "cash", type: "depository", subtype: "checking", currency: "USD" },
      { source_account_id: CARD, institution: "Acme CU", name: "Rewards Pixelcard", official_name: "Rewards Pixelcard x9917", class: "liability", type: "credit", subtype: "credit card", currency: "USD" },
      { source_account_id: PLAN, institution: "Example Brokerage", name: "Sharebox Plan", official_name: null, class: "investment", type: "investment", subtype: "stock plan", currency: "USD" },
    ],
    balances: [
      { source_account_id: CHECKING, as_of: "2026-12-09", current: "4120.5500", available: "4100.0000", currency: "USD" },
      { source_account_id: CARD, as_of: "2026-12-09", current: "612.3400", available: "4387.6600", currency: "USD" },
    ],
    transactions: [
      { source_txn_id: "t-001", source_account_id: CHECKING, date: "2026-12-01", amount: "-54.1200", currency: "USD", description: "PIXELBOX  MARKET #12", merchant_name: "Pixelbox Market", category: "FOOD_AND_DRINK", category_detail: "FOOD_AND_DRINK_GROCERIES", pending: false },
      { source_txn_id: "t-002", source_account_id: CHECKING, date: "2026-12-05", amount: "2500.0000", currency: "USD", description: "PAYROLL NORTHWIND", merchant_name: null, category: "INCOME", category_detail: "INCOME_WAGES" },
      { source_txn_id: "t-003", source_account_id: CARD, date: "2026-12-03", amount: "-19.99", currency: "USD", description: "STREAMCO", merchant_name: "StreamCo", category: "ENTERTAINMENT" },
    ],
    coverage: [
      { source_account_id: CHECKING, kind: "transactions", date_from: "2026-11-10", date_to: "2026-12-09", complete: true },
      { source_account_id: PLAN, kind: "holdings", date_from: "2026-12-09", date_to: "2026-12-09", complete: true },
    ],
    holdings: [
      { source_account_id: PLAN, source_security_id: "sec-1", as_of: "2026-12-09", symbol: "nwnd", security_name: "Northwind Corp", security_type: "equity", quantity: "120.5000000000", price: "41.25000000", value: "4970.6250", cost_basis: null, currency: "USD" },
      { source_account_id: PLAN, source_security_id: "sec-2", as_of: "2026-12-09", symbol: null, security_name: "Example Cash Sweep", security_type: "cash", quantity: "310.12", price: null, value: "310.1200", cost_basis: "310.12", currency: "USD" },
    ],
  };
  change(b);
  return JSON.stringify(b);
}

/** A one-page PDF with each given line of text at its own position, the way a stub prints a label and its figures. */
export function pdf(rows: [number, number, string][]): Buffer {
  const text = rows.map(([x, y, s]) => `BT /F1 10 Tf ${x} ${y} Td (${s.replace(/[()\\]/g, "\\$&")}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
