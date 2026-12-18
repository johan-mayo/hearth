// Local web server: JSON for the UI under /api, and the built UI (web/dist) for everything else. It binds to this
// machine only: at one port for this machine, with no sign-in, and, if one is set up, at a second for other devices,
// which Tailscale Serve passes on. Every request at either passes one gate first (`admit`, src/gate.ts).
// Reading uses a handle SQLite refuses writes on. The few routes that change something open a second, writable handle
// for the length of one request. What is answered under /api, and by which method, is in src/routes.ts.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { type Access, AccessRefused, cantListen, type Listen, lastLook, readAccess, refuseUnbuilt, type Remote } from "./access.ts";
import { OLD_AFTER_MS, newestBackup } from "./backup.ts";
import { budgetsRequest, changeBudget } from "./budgets.ts";
import { type Db, SchemaNewer, dbPath, inTransaction, openDb, openReadOnly } from "./db.ts";
import { DEMO_MARKER } from "./demo-path.ts";
import { faultForLog } from "./fault.ts";
import { checkServe, TAILSCALE } from "./funnel.ts";
import { admit, refusalLog } from "./gate.ts";
import { checkOnlyHere } from "./only-here.ts";
import { today } from "./money.ts";
import { changeNeeds } from "./needs.ts";
import { monthOverview } from "./overview.ts";
import { people } from "./queries.ts";
import { changeRecurring } from "./recurring-actions.ts";
import { recurringRequest } from "./recurring.ts";
import { applyInbox, changeSync, syncState } from "./setup.ts";
import { type RouteName, routeFor } from "./routes.ts";
import { inboxDir } from "./sync.ts";
import { transactionsRequest } from "./transactions.ts";
import { RequestError, changeAccount, changeMerchant, changeVesting, merchantDetail, createAccount, createAccounts, importAccountCsv, importAccountPositions, importAccountVesting, payStub, previewPayStub, saveHousehold } from "./setup.ts";

const STATIC_ROOT = resolve(import.meta.dirname, "../web/dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2",
};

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
/**
 * How long a request may take to arrive. Its headers have 30 seconds, or 10 at the remote entrance, where they decide who
 * is asking and so come from anybody. Then a body has 30 seconds in all, except for a file: that may take 120 seconds in
 * all, as long as it never stops for 30. Node has one limit for the whole of a request, so that is the longest of them,
 * and Hearth times each body itself.
 */
export interface Timing { headers: number; remoteHeaders: number; body: number; fileIdle: number; fileTotal: number }
const TIMING: Timing = { headers: 30_000, remoteHeaders: 10_000, body: 30_000, fileIdle: 30_000, fileTotal: 120_000 };
/** Tailscale Serve keeps a connection it isn't using for 90 seconds. Hearth keeps it for longer, so that it never closes one just as a request is put on it. */
const KEPT_FOR_A_PROXY_MS = 120_000;
/** Everything a browser on Hearth's own page ever sends. The rest, OPTIONS above all, is turned down alike wherever it is sent, so no other site is told it may send more. */
const METHODS = new Set(["GET", "HEAD", "POST", "PATCH"]);
const MAX_BODY_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024; // a few years of one account's transactions, or a PDF of up to 6 MB as base64
/** How much more of a body that was too large is let in, to be thrown away, before the connection is dropped. */
const MAX_DISCARDED_BYTES = 64 * 1024 * 1024;

/** All the log says when a bank sync setting is changed: not which, to what, from where or by whom. */
const SYNC_CHANGED = "A bank sync setting was changed.";

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(body);
}
const sendJson = (res: ServerResponse, status: number, body: unknown) => send(res, status, JSON.stringify(body), TYPES[".json"]);

/**
 * The request's body, up to `limit` bytes. One that is larger is refused as soon as it goes over, and
 * nothing more of it is kept: the refusal is sent and the connection closed behind it, at either
 * entrance, so Node reads no more of it. (The page checks a file's size before sending it, since a
 * browser cut off half way may show no reason.) One too slow to arrive is cut off the same way.
 */
export function readBody(req: IncomingMessage, limit: number, time: { idle: number; total: number }): Promise<Buffer> {
  return new Promise((done, refuse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const stop = () => { settled = true; clearTimeout(total); clearTimeout(idle); };
    // Too slow, or stopped: what has come is thrown away, and so is the connection, since the rest may still come.
    const late = () => { stop(); refuse(new RequestError(408, "That took too long to arrive. Nothing was changed.", undefined, true)); };
    const total = setTimeout(late, time.total);
    let idle = setTimeout(late, time.idle);
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // Answered already: what still comes is let in and thrown away, with no timer set again for it.
      if (settled) return void (size > limit + MAX_DISCARDED_BYTES && req.socket.destroy());
      clearTimeout(idle);
      idle = setTimeout(late, time.idle);
      if (size <= limit) return void chunks.push(chunk);
      chunks.length = 0;
      stop();
      refuse(new RequestError(413, "That file is too large to send in one go.", undefined, true));
      if (size > limit + MAX_DISCARDED_BYTES) req.socket.destroy();
    });
    req.on("end", () => { stop(); done(Buffer.concat(chunks)); });
    // Gone before it was all sent: there is no one left to answer, and the request still ends here.
    for (const gone of ["close", "error"]) req.on(gone, () => { stop(); refuse(new RequestError(400, "The request stopped before it was all sent.")); });
  });
}

/** The request body as a JSON object. Insisting on JSON also rules out plain cross-site form posts. */
async function readJson(req: IncomingMessage, limit: number, time: { idle: number; total: number }): Promise<Record<string, unknown>> {
  const sent = await readBody(req, limit, time);
  let body: unknown;
  try {
    body = JSON.parse(sent.toString("utf8"));
  } catch {
    throw new RequestError(400, "The request was not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RequestError(400, "The request must be a JSON object.");
  return body as Record<string, unknown>;
}

/**
 * Starts Hearth as the settings in the environment ask, or throws an AccessRefused before anything is opened.
 */
export function startServer(opts: { port?: number | string; host?: string; dbPath?: string } = {}) {
  const access = readAccess({ ...process.env, HOST: opts.host, PORT: opts.port === undefined ? undefined : String(opts.port) });
  refuseUnbuilt(access);
  return serve(access, opts);
}

/** What a request asks of an address: its body (empty for a GET), its query, and the month or number in the address. */
interface Asked { body: Record<string, unknown>; query: URLSearchParams; part: string | undefined; remote: boolean }

/** The server itself, for settings that have been checked. Only `startServer` and tests call it. `web` is the built page, if it is not the usual one. */
export function serve(access: Access, opts: { dbPath?: string; web?: string; timing?: Partial<Timing> } = {}) {
  lastLook(access);
  const timing = { ...TIMING, ...opts.timing };
  const root = opts.web ?? STATIC_ROOT;
  openDb(opts.dbPath).close(); // create and migrate, then keep only a read-only handle
  const db = openReadOnly(opts.dbPath);

  /** One change, all or nothing, on a writable handle that is closed again straight after. */
  const write = <T>(change: (db: Db) => T): T => {
    const writable = openDb(opts.dbPath);
    try {
      return inTransaction(writable, () => change(writable));
    } finally {
      if (writable.isOpen) writable.close(); // see `notUndone`
    }
  };

  // The one folder bank sync reads from: the inbox that goes with this server's database. It is
  // fixed here, when the server starts; no request can name another.
  const inbox = inboxDir(opts.dbPath);
  /** The time only, never where the backups are. The demo's made-up household has none and is never told so. */
  const backupState = () => {
    const demo = (db.prepare("SELECT value FROM settings WHERE key = ?").get(DEMO_MARKER.key) as { value: string } | undefined)?.value === DEMO_MARKER.value;
    const newest = newestBackup(opts.dbPath ?? dbPath());
    return { newest_at: newest?.toISOString() ?? null, old: !demo && (newest === null || Date.now() - newest.getTime() > OLD_AFTER_MS) };
  };
  /** A writable handle with no transaction around the work, for work that commits in steps of its own. */
  const stepwise = <T>(work: (db: Db) => T): T => {
    const writable = openDb(opts.dbPath);
    try {
      return work(writable);
    } finally {
      if (writable.isOpen) writable.close(); // see `notUndone`
    }
  };

  /**
   * Whose view is asked for, as the household spells the name; everyone's if it is left out. It narrows what is
   * shown and is not a permission: whoever may ask for one view may ask for any, and may change everything.
   */
  const viewOf = (query: URLSearchParams, key: string): string | undefined => {
    const asked = query.get(key);
    const found = asked === null ? undefined : people(db).find((p) => p.name.toLowerCase() === asked.toLowerCase())?.name;
    // Said without repeating the name: what was asked for is never written back into an answer.
    if (asked !== null && found === undefined) throw new RequestError(404, "No one by that name is in the household.");
    return found;
  };
  const oneMonth = ({ query, part }: Asked) => monthOverview(db, part ?? today().slice(0, 7), today(), viewOf(query, "owner"));
  /** A preview only reads, so it stays on the handle that cannot write. */
  const imported = (run: typeof importAccountCsv | typeof importAccountPositions | typeof importAccountVesting) => ({ body, part }: Asked) =>
    (body.commit === true ? write((w) => run(w, Number(part), body)) : run(db, Number(part), body));

  /** What each address does (src/routes.ts says what they are for). A GET is handed nothing it could write with. */
  const answers: Record<RouteName, (asked: Asked) => unknown> = {
    "GET /api/month": oneMonth,
    "GET /api/month/:month": oneMonth,
    "GET /api/transactions": ({ query }) => transactionsRequest(db, query, today().slice(0, 7)),
    "GET /api/budgets": ({ query }) => budgetsRequest(db, query, today().slice(0, 7)),
    "POST /api/budgets": ({ body }) => write((w) => changeBudget(w, body)),
    // Rows of its own, never a change to a transaction.
    "POST /api/needs": ({ body }) => write((w) => changeNeeds(w, body)),
    "GET /api/recurring": ({ query }) => recurringRequest(db, today(), viewOf(query, "who")),
    "POST /api/recurring": ({ body }) => write((w) => changeRecurring(w, body)),
    "GET /api/merchant": ({ query }) => merchantDetail(db, query.get("key"), query.get("flow")),
    "POST /api/merchant": ({ body }) => write((w) => changeMerchant(w, body)),
    // Reading a PDF writes nothing, so it stays on the handle that cannot write.
    "POST /api/paystub": ({ body }) => (body.file !== undefined && body.commit !== true ? previewPayStub(db, body) : write((w) => payStub(w, body))),
    "GET /api/sync": () => syncState(db, inbox),
    "GET /api/backup": () => backupState(),
    // Applying the inbox commits batch by batch and moves each file as it goes, exactly as `fin sync` does,
    // so it is not wrapped in one transaction: a refused batch must not undo the ones before it.
    "POST /api/sync": ({ body, remote }) => {
      if (body.apply !== undefined || body.auto !== undefined) return stepwise((w) => applyInbox(w, body, inbox));
      // From another device, a change to how sync runs or what it feeds has to say it was asked about first.
      const changed = write((w) => changeSync(w, body, inbox, remote));
      if (body.dismiss === undefined) console.log(SYNC_CHANGED);
      return changed;
    },
    "POST /api/people": ({ body }) => write((w) => saveHousehold(w, body)),
    "POST /api/accounts": ({ body }) => write((w) => (body.accounts === undefined ? createAccount(w, body) : createAccounts(w, body.accounts))),
    "PATCH /api/accounts/:id": ({ body, part }) => write((w) => changeAccount(w, Number(part), body)),
    "POST /api/accounts/:id/import": imported(importAccountCsv),
    "POST /api/accounts/:id/positions": imported(importAccountPositions),
    "POST /api/accounts/:id/vesting": (asked) => (asked.body.file === undefined ? write((w) => changeVesting(w, Number(asked.part), asked.body)) : imported(importAccountVesting)(asked)),
  };

  /** Whether a file is on its way in, at either entrance. */
  let sending = false;

  function api(req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams, remote: Remote | null): Promise<void> {
    const route = routeFor(req.method, pathname);
    if (route === undefined) throw new RequestError(404, "Not found");
    if (route === "other method") throw new RequestError(405, "That address doesn't accept this kind of request.");
    if (req.method === "GET") return (async () => sendJson(res, 200, await answers[route.name]({ body: {}, query, part: route.part, remote: remote !== null })))();

    // All that can be said from the headers is said before any of the body is read.
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new RequestError(415, "Send the request as JSON.");
    const limit = route.rule.file ? MAX_FILE_BYTES : MAX_BODY_BYTES;
    const length = req.headers["content-length"];
    // Turned down before the body: the connection is closed after the answer, at either entrance, so Node doesn't read the body to be ready for another.
    if (length !== undefined && Number(length) > limit) throw new RequestError(413, route.rule.file ? "That file is too large to send in one go." : "That request is too large.", undefined, true);
    if (route.rule.file && sending) throw new RequestError(429, "Another file is being sent to Hearth. Try again when it is in.", undefined, true);
    // A file has the whole of Hearth to itself, from either entrance, until it is answered or given up on.
    if (route.rule.file) sending = true;
    return (async () => {
      try {
        const body = await readJson(req, limit, route.rule.file ? { idle: timing.fileIdle, total: timing.fileTotal } : { idle: timing.body, total: timing.body });
        sendJson(res, route.rule.status ?? 200, await answers[route.name]({ body, query, part: route.part, remote: remote !== null }));
      } finally {
        if (route.rule.file) sending = false;
      }
    })();
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    if (req.method !== "GET" && req.method !== "HEAD") throw new RequestError(405, "Only GET is served here.");
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new RequestError(400, "That address is not valid.");
    }
    if (decoded.includes("\0")) throw new RequestError(400, "That address is not valid.");
    if (!existsSync(root)) return send(res, 503, "The UI has not been built yet. Run: pnpm build");
    let file = resolve(join(root, decoded));
    const inside = file === root || file.startsWith(root + sep);
    if (!inside || !existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    send(res, 200, readFileSync(file), TYPES[extname(file)] ?? "application/octet-stream");
  }

  const note = refusalLog();
  /** What can be settled from the headers is, at once: only a request that is let in and has somewhere to go is waited for. */
  function handle(req: IncomingMessage, res: ServerResponse, remote: Remote | null): Promise<void> | void {
    const url = URL.canParse(req.url ?? "/", "http://localhost") ? new URL(req.url ?? "/", "http://localhost") : undefined;
    admit(req, url?.pathname, remote, note);
    if (!METHODS.has(req.method ?? "")) throw new RequestError(405, "That address doesn't accept this kind of request.");
    if (!url) throw new RequestError(400, "That address is not valid.");
    if (url.pathname.startsWith("/api/")) return api(req, res, url.pathname, url.searchParams, remote);
    serveStatic(req, res, url.pathname);
  }

  /** Whatever goes wrong with one request ends here, and never takes the server down with it. */
  function fail(req: IncomingMessage, res: ServerResponse, err: unknown, remote: Remote | null): void {
    if (res.headersSent) return void res.end();
    // Nobody from elsewhere goes on sending once they are turned down: Node would read all of the body first, however
    // large, to be ready for the next request. (The page on this machine is let finish: see `readBody`.) Nor does anybody
    // whose body was too slow: the rest of it may still be on the way.
    if (remote !== null || (err instanceof RequestError && err.hangUp)) {
      const { socket } = req;
      res.setHeader("connection", "close");
      res.once("finish", () => socket.destroy()); // as Node does after a "close", which isn't left to rest on that
    }
    if (err instanceof RequestError) return sendJson(res, err.status, { error: err.message, ...err.details });
    // A fault of our own. The browser is told nothing about it, and the log gets the kind of error and
    // where in the code it came from. Its message is left out: the ledger's and the importers' can hold a
    // payer's or a person's name, an amount, or a line of the file they were reading.
    console.error(`Request failed: ${faultForLog(err)}`);
    sendJson(res, 500, { error: "Something went wrong on this machine. The server's log says what kind of error it was and where in the code." });
  }

  /** One entrance: the local one, or the remote one that is handed here. They answer the same, and differ in who is let in. */
  function entrance(remote: Remote | null): Server {
    const answer = (req: IncomingMessage, res: ServerResponse): void => {
      const failed = (err: unknown) => fail(req, res, err, remote);
      try {
        handle(req, res, remote)?.catch(failed);
      } catch (err) {
        failed(err);
      }
    };
    // Node looks for requests that are past their time every so often, so one is ended within 5 seconds of it, or 1 at the remote entrance.
    const server = createServer({ connectionsCheckingInterval: remote === null ? 5000 : 1000 }, answer);
    // How long a request may take to arrive, all of it and its headers. How long the answer takes is not counted.
    server.requestTimeout = timing.fileTotal;
    server.headersTimeout = timing.headers;
    if (remote !== null) {
      server.headersTimeout = timing.remoteHeaders;
      server.keepAliveTimeout = KEPT_FOR_A_PROXY_MS;
      // Left to itself, Node answers a request that has Expect before anybody has looked at who sent it.
      for (const asking of ["checkContinue", "checkExpectation"]) server.on(asking, answer);
    }
    // A request too malformed to parse, or too slow to arrive, gets a plain refusal instead of an unhandled error.
    server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
      const headers = Object.entries({ ...SECURITY_HEADERS, "cache-control": "no-store", "content-length": "0", connection: "close" }).map(([name, value]) => `${name}: ${value}\r\n`).join("");
      if (socket.writable) socket.end(`HTTP/1.1 ${err.code === "ERR_HTTP_REQUEST_TIMEOUT" ? "408 Request Timeout" : "400 Bad Request"}\r\n${headers}\r\n`);
      else socket.destroy();
    });
    return server;
  }

  const open: Server[] = [];
  const close = () => { for (const server of open) server.close(); db.close(); };
  const listen = (remote: Remote | null, at: Listen, settings: string) => new Promise<string>((ready, failed) => {
    const server = entrance(remote);
    server.once("error", () => failed(cantListen(settings)));
    server.listen(at.port, at.host, () => {
      open.push(server);
      const { address, port } = server.address() as { address: string; port: number };
      ready(`http://${address.includes(":") ? `[${address}]` : address}:${port}`);
    });
  });
  /** Both entrances or neither: a Hearth that was told to have a sign-in doesn't run without it. */
  return (async () => {
    try {
      const remoteUrl = access.remote && await listen(access.remote, access.remote.listen, "HEARTH_REMOTE_LISTEN");
      return { url: await listen(null, access.local, "HOST and PORT"), remoteUrl, tailscale: access.remote?.mode === "tailscale", close };
    } catch (err) {
      close();
      throw err;
    }
  })();
}

type Said = { warn: boolean; text: string }[];
/**
 * The checks made once Hearth is answering: that it answers on no other address of this computer, and in `tailscale`
 * mode what Serve and Funnel are doing. Each is said when it is done, nothing waits on them, and neither can take Hearth
 * down: one that fails says so. `with` is for tests.
 */
export function afterStart(started: { url: string; remoteUrl: string | null; tailscale: boolean }, with_: {
  say?: { log: (text: string) => void; error: (text: string) => void }; onlyHere?: (ports: number[]) => Promise<Said>; serve?: typeof checkServe; tailscale?: string;
} = {}): Promise<void> {
  const say = with_.say ?? console;
  const tell = (said: Said) => { for (const { warn, text } of said) (warn ? say.error : say.log)(text); };
  const { url, remoteUrl, tailscale } = started;
  const port = (u: string) => Number(new URL(u).port);
  const checks = [(with_.onlyHere ?? checkOnlyHere)([url, remoteUrl].flatMap((u) => (u ? [port(u)] : []))).then(tell).catch(() => say.error("Couldn't finish checking that Hearth answers on no other address of this computer."))];
  if (remoteUrl && tailscale) {
    checks.push((with_.serve ?? checkServe)({ local: port(url), remote: port(remoteUrl) }, with_.tailscale ?? TAILSCALE).then(tell).catch(() => say.error("Couldn't finish checking Tailscale Serve and Funnel. Check with `tailscale serve status`: Funnel must be off.")));
  }
  return Promise.all(checks).then(() => {});
}

if (import.meta.main) {
  try {
    const started = await startServer({ port: process.env.PORT, host: process.env.HOST });
    console.log(`Home finance running at ${started.url}`);
    if (started.remoteUrl) console.log(`Other devices sign in through Tailscale Serve, which is to pass them on to ${started.remoteUrl}`);
    void afterStart(started);
  } catch (err) {
    if (!(err instanceof AccessRefused) && !(err instanceof SchemaNewer)) throw err;
    console.error(err.message);
    // 3 for a database from a later release: starting again won't help (RestartPreventExitStatus=3 in the unit).
    process.exitCode = err instanceof SchemaNewer ? 3 : 1;
  }
}
