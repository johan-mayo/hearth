// Local web server: JSON for the UI under /api, and the built UI (web/dist) for everything else.
// One origin for both, and the place to add a proxy later. Binds to this machine only.
// Reading uses a handle SQLite refuses writes on. The few routes that set accounts up open a
// second, writable handle for the length of one request. Every request, reading or writing, passes
// one gate first (`admit`): that is where a login check would go if this is ever reached from elsewhere.
// Routes: GET /api/month[/YYYY-MM] (everything the page shows for a month; its `home` is what the Overview leads with,
// worked out from the rest and only ever read), GET /api/transactions (a read, and only ever a GET), POST /api/accounts, PATCH /api/accounts/:id, POST /api/accounts/:id/import (transactions),
// POST /api/accounts/:id/positions (holdings), GET /api/budgets (the budgets, what each category usually comes to, and the
// categories there are to choose from; it saves nothing) and POST /api/budgets (sets one category's budget, or removes it),
// POST /api/needs (confirms new deposits as guessed, or marks an unusual charge as fine, and undoes either),
// GET /api/recurring (the bills and subscriptions that are kept, and what is suggested for them) and POST /api/recurring
// (one change to that list).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { budgetsRequest, changeBudget } from "./budgets.ts";
import { type Db, inTransaction, openDb, openReadOnly } from "./db.ts";
import { faultForLog } from "./fault.ts";
import { today } from "./money.ts";
import { changeNeeds } from "./needs.ts";
import { monthOverview } from "./overview.ts";
import { people } from "./queries.ts";
import { changeRecurring } from "./recurring-actions.ts";
import { recurringRequest } from "./recurring.ts";
import { applyInbox, changeSync, syncState } from "./setup.ts";
import { inboxDir } from "./sync.ts";
import { transactionsRequest } from "./transactions.ts";
import { RequestError, changeAccount, changeMerchant, changeVesting, merchantDetail, createAccount, createAccounts, importAccountCsv, importAccountPositions, importAccountVesting, payStub, saveHousehold } from "./setup.ts";

const STATIC_ROOT = resolve(import.meta.dirname, "../web/dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2",
};
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Addresses to listen on that only this machine can reach. */
const isLoopbackAddress = (host: string) => host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);

/**
 * Sent with every response. The page may load scripts, styles and data only from this server,
 * may not be framed by another site, and no other site may embed what is served here.
 */
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
};
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_CSV_BYTES = 8 * 1024 * 1024; // a few years of one account's transactions
/** How much more of a body that was too large is let in, to be thrown away, before the connection is dropped. */
const MAX_DISCARDED_BYTES = 64 * 1024 * 1024;

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "cache-control": "no-store" });
  res.end(body);
}
const sendJson = (res: ServerResponse, status: number, body: unknown) => send(res, status, JSON.stringify(body), TYPES[".json"]);

/**
 * The one gate every request passes, before anything is routed or read. A page on some other
 * site can make your browser send requests here, so:
 *
 *   - The address asked for must be this machine's own. A look-alike domain pointed at
 *     127.0.0.1 (DNS rebinding) arrives with its own name in Host, and is refused for reads as
 *     well as writes: otherwise that site's script could read everything this server shows.
 *   - A request that changes something, if it comes from a browser, must come from the UI this
 *     server served: by its Origin, and by what the browser itself reports in Sec-Fetch-Site.
 *
 * It is called from exactly one place. Checking who is asking (a session, a login) belongs here too.
 */
function admit(req: IncomingMessage): void {
  const host = (req.headers.host ?? "").toLowerCase();
  if (!LOOPBACK.has(host.replace(/:\d+$/, ""))) throw new RequestError(403, "This app only answers at this machine's own address.");
  if (req.method === "GET" || req.method === "HEAD") return;
  const refuse = () => { throw new RequestError(403, "Changes are only accepted from the app running on this machine."); };
  const origin = req.headers.origin;
  if (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== host)) refuse();
  // A browser also says where a request was made from, and a page cannot forge it. It covers a
  // write that arrives with no Origin. Only this app's own pages ("same-origin") and requests no
  // page made ("none") may change anything: another site is out, and so is another program's
  // page on a different port of this machine ("same-site"). Tools that are not browsers send
  // nothing here, and are held to the checks above.
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") refuse();
}

/**
 * The request's body, up to `limit` bytes. One that is larger is refused as soon as it goes over, and
 * nothing more of it is kept; what is still arriving is let in and thrown away, so that the browser
 * reads the refusal and the connection is ready for its next request. (Walking away from a half-read
 * body instead left that next request waiting behind it for seconds.) A body with no end to it is cut
 * off, along with its connection.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((done, refuse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) return void chunks.push(chunk);
      chunks.length = 0;
      refuse(new RequestError(413, "That file is too large to send in one go."));
      if (size > limit + MAX_DISCARDED_BYTES) req.socket.destroy();
    });
    req.on("end", () => done(Buffer.concat(chunks)));
    // Gone before it was all sent: there is no one left to answer, and the request still ends here.
    for (const gone of ["close", "error"]) req.on(gone, () => refuse(new RequestError(400, "The request stopped before it was all sent.")));
  });
}

/** The request body as a JSON object. Insisting on JSON also rules out plain cross-site form posts. */
async function readJson(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new RequestError(415, "Send the request as JSON.");
  const sent = await readBody(req, limit);
  let body: unknown;
  try {
    body = JSON.parse(sent.toString("utf8"));
  } catch {
    throw new RequestError(400, "The request was not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RequestError(400, "The request must be a JSON object.");
  return body as Record<string, unknown>;
}

export function startServer(opts: { port?: number; host?: string; dbPath?: string } = {}) {
  const host = opts.host || "127.0.0.1";
  // There is no login. Listening anywhere but this machine hands everything to whoever can reach it.
  // TODO(auth): once a login exists, HEARTH_ALLOW_NON_LOOPBACK=1 on its own must no longer be
  // enough: refuse to start on a non-loopback address unless the login is switched on as well.
  // The test for that is waiting as a todo in test/setup.test.ts.
  if (!isLoopbackAddress(host)) {
    if (process.env.HEARTH_ALLOW_NON_LOOPBACK !== "1") {
      throw new Error(`Refusing to listen on ${host}: this app has no login, so it only listens on this machine (127.0.0.1). Set HEARTH_ALLOW_NON_LOOPBACK=1 to override.`);
    }
    console.warn(`WARNING: listening on ${host}. There is no login: anyone who can reach this address can read and change everything.`);
  }
  openDb(opts.dbPath).close(); // create and migrate, then keep only a read-only handle
  const db = openReadOnly(opts.dbPath);

  /** One change, all or nothing, on a writable handle that is closed again straight after. */
  const write = <T>(change: (db: Db) => T): T => {
    const writable = openDb(opts.dbPath);
    try {
      return inTransaction(writable, () => change(writable));
    } finally {
      writable.close();
    }
  };

  // The one folder bank sync reads from: the inbox that goes with this server's database. It is
  // fixed here, when the server starts; no request can name another.
  const inbox = inboxDir(opts.dbPath);
  /** A writable handle with no transaction around the work, for work that commits in steps of its own. */
  const stepwise = <T>(work: (db: Db) => T): T => {
    const writable = openDb(opts.dbPath);
    try {
      return work(writable);
    } finally {
      writable.close();
    }
  };

  async function api(req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams): Promise<void> {
    /** Whose view is asked for, as the household spells the name; everyone's if it is left out. */
    const viewOf = (key: string): string | undefined => {
      const asked = query.get(key);
      const found = asked === null ? undefined : people(db).find((p) => p.name.toLowerCase() === asked.toLowerCase())?.name;
      // Said without repeating the name: what was asked for is never written back into an answer.
      if (asked !== null && found === undefined) throw new RequestError(404, "No one by that name is in the household.");
      return found;
    };

    const month = /^\/api\/month(?:\/(\d{4}-(?:0[1-9]|1[0-2])))?$/.exec(pathname);
    if (month && req.method === "GET") {
      // ?owner=Name narrows everything to one person's accounts and income.
      return sendJson(res, 200, monthOverview(db, month[1] ?? today().slice(0, 7), today(), viewOf("owner")));
    }

    // One month's transactions, a page at a time. A read on the handle that cannot write; any other method is a 405 below.
    if (pathname === "/api/transactions" && req.method === "GET") return sendJson(res, 200, transactionsRequest(db, query, today().slice(0, 7)));

    // Budgets: what the editor opens on, and one change at a time, made by someone pressing Save, Remove or Undo in it.
    if (pathname === "/api/budgets" && req.method === "GET") return sendJson(res, 200, budgetsRequest(db, query, today().slice(0, 7)));
    if (pathname === "/api/budgets" && req.method === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, write((w) => changeBudget(w, body)));
    }

    // What can be settled in one press from what needs you, and taken back: rows of its own, never a change to a transaction.
    if (pathname === "/api/needs" && req.method === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, write((w) => changeNeeds(w, body)));
    }

    // The Recurring list. ?who=Name is one person's view of it: what is theirs and what is joint.
    if (pathname === "/api/recurring" && req.method === "GET") return sendJson(res, 200, recurringRequest(db, today(), viewOf("who")));
    if (pathname === "/api/recurring" && req.method === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, write((w) => changeRecurring(w, body)));
    }

    // One merchant or payer: its history to look at, and how it should be classified from now on.
    if (pathname === "/api/merchant" && req.method === "GET") return sendJson(res, 200, merchantDetail(db, query.get("key"), query.get("flow")));
    if (pathname === "/api/merchant" && req.method === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, write((w) => changeMerchant(w, body)));
    }

    // A pay stub for one deposit: a PDF to read, the confirmed figures to record, or a stub to skip or take back.
    if (pathname === "/api/paystub" && req.method === "POST") {
      const body = await readJson(req, MAX_CSV_BYTES);
      // Reading a PDF writes nothing, so it stays on the handle that cannot write.
      return sendJson(res, 200, body.file !== undefined && body.commit !== true ? payStub(db, body) : write((w) => payStub(w, body)));
    }

    // Bank sync: what is waiting in the inbox, and the request to apply it or change how it runs.
    // Like every write, the POST has passed the gate above (this machine's address, this app's own page).
    if (pathname === "/api/sync" && req.method === "GET") return sendJson(res, 200, syncState(db, inbox));
    if (pathname === "/api/sync" && req.method === "POST") {
      const body = await readJson(req);
      // Applying the inbox commits batch by batch and moves each file as it goes, exactly as `fin sync` does,
      // so it is not wrapped in one transaction: a refused batch must not undo the ones before it.
      return sendJson(res, 200, body.apply !== undefined || body.auto !== undefined ? stepwise((w) => applyInbox(w, body, inbox)) : write((w) => changeSync(w, body, inbox)));
    }

    if (pathname === "/api/people" && req.method === "POST") {
      const body = await readJson(req);
      return sendJson(res, 200, write((w) => saveHousehold(w, body)));
    }

    const account = /^\/api\/accounts(?:\/(\d+))?$/.exec(pathname);
    if (account && !account[1] && req.method === "POST") {
      const body = await readJson(req);
      return sendJson(res, 201, write((w) => (body.accounts === undefined ? createAccount(w, body) : createAccounts(w, body.accounts))));
    }
    if (account?.[1] && req.method === "PATCH") {
      const body = await readJson(req);
      return sendJson(res, 200, write((w) => changeAccount(w, Number(account[1]), body)));
    }

    const importing = /^\/api\/accounts\/(\d+)\/(import|positions)$/.exec(pathname);
    if (importing && req.method === "POST") {
      const body = await readJson(req, MAX_CSV_BYTES);
      const id = Number(importing[1]);
      const run = importing[2] === "positions" ? importAccountPositions : importAccountCsv;
      // A preview only reads, so it stays on the handle that cannot write.
      return sendJson(res, 200, body.commit === true ? write((w) => run(w, id, body)) : run(db, id, body));
    }

    // Unvested shares: a file to preview or import, or a change typed in by hand.
    const vesting = /^\/api\/accounts\/(\d+)\/vesting$/.exec(pathname);
    if (vesting && req.method === "POST") {
      const body = await readJson(req, MAX_CSV_BYTES);
      const id = Number(vesting[1]);
      if (body.file === undefined) return sendJson(res, 200, write((w) => changeVesting(w, id, body)));
      return sendJson(res, 200, body.commit === true ? write((w) => importAccountVesting(w, id, body)) : importAccountVesting(db, id, body));
    }

    if (month || account || importing || vesting || pathname === "/api/transactions" || pathname === "/api/budgets" || pathname === "/api/needs" || pathname === "/api/recurring" || pathname === "/api/people" || pathname === "/api/merchant" || pathname === "/api/paystub" || pathname === "/api/sync") return sendJson(res, 405, { error: "That address doesn't accept this kind of request." });
    sendJson(res, 404, { error: "Not found" });
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Only GET is served here.");
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new RequestError(400, "That address is not valid.");
    }
    if (decoded.includes("\0")) throw new RequestError(400, "That address is not valid.");
    if (!existsSync(STATIC_ROOT)) return send(res, 503, "The UI has not been built yet. Run: pnpm build");
    let file = resolve(join(STATIC_ROOT, decoded));
    const inside = file === STATIC_ROOT || file.startsWith(STATIC_ROOT + sep);
    if (!inside || !existsSync(file) || statSync(file).isDirectory()) file = join(STATIC_ROOT, "index.html");
    send(res, 200, readFileSync(file), TYPES[extname(file)] ?? "application/octet-stream");
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    admit(req);
    if (!URL.canParse(req.url ?? "/", "http://localhost")) throw new RequestError(400, "That address is not valid.");
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    if (pathname.startsWith("/api/")) return api(req, res, pathname, searchParams);
    serveStatic(req, res, pathname);
  }

  /** Whatever goes wrong with one request ends here, and never takes the server down with it. */
  function fail(res: ServerResponse, err: unknown): void {
    if (res.headersSent) return void res.end();
    if (err instanceof RequestError) return sendJson(res, err.status, { error: err.message, ...err.details });
    // A fault of our own. The browser is told nothing about it, and the log gets the kind of error and
    // where in the code it came from. Its message is left out: the ledger's and the importers' can hold a
    // payer's or a person's name, an amount, or a line of the file they were reading.
    console.error(`Request failed: ${faultForLog(err)}`);
    sendJson(res, 500, { error: "Something went wrong on this machine. The server's log says what kind of error it was and where in the code." });
  }

  // Node looks for requests that are past their time every so often, so one is ended within 5 seconds of it.
  const server = createServer({ connectionsCheckingInterval: 5000 }, (req, res) => {
    handle(req, res).catch((err: unknown) => fail(res, err));
  });
  // How long a request may take to arrive, all of it and its headers. How long the answer takes is not counted.
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  // A request too malformed to parse, or too slow to arrive, gets a plain refusal instead of an unhandled error.
  server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
    const headers = Object.entries({ ...SECURITY_HEADERS, "cache-control": "no-store", "content-length": "0", connection: "close" }).map(([name, value]) => `${name}: ${value}\r\n`).join("");
    if (socket.writable) socket.end(`HTTP/1.1 ${err.code === "ERR_HTTP_REQUEST_TIMEOUT" ? "408 Request Timeout" : "400 Bad Request"}\r\n${headers}\r\n`);
    else socket.destroy();
  });

  return new Promise<{ url: string; close: () => void }>((ready) => {
    server.listen(opts.port ?? 4780, host, () => {
      const address = server.address() as { address: string; port: number };
      ready({ url: `http://${address.address}:${address.port}`, close: () => { server.close(); db.close(); } });
    });
  });
}

if (import.meta.main) {
  const { url } = await startServer({ port: process.env.PORT ? Number(process.env.PORT) : undefined, host: process.env.HOST });
  console.log(`Home finance running at ${url}`);
}
