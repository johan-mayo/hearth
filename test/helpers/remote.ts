// Asking Hearth's remote entrance as Tailscale Serve would, for tests: who is asking, exactly the headers that are sent,
// and a stand-in for Serve itself that a real browser can be pointed at. Made-up names and logins only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { join } from "node:path";
import type { Access, Remote } from "../../src/access.ts";

export const HOST = "den.example.ts.net";
export const ORIGIN = `https://${HOST}`;
export const ROBIN = "robin@example.org";
export const remote = (changes: Partial<Remote> = {}): Remote => ({ mode: "tailscale", listen: { host: "127.0.0.1", port: 0 }, origin: ORIGIN, logins: new Set([ROBIN, "sam@github"]), proxy: null, ...changes });
export const access = (changes: Partial<Remote> = {}): Access => ({ local: { host: "127.0.0.1", port: 0 }, remote: remote(changes) });

export type Headers = Record<string, string | string[]>;
export interface Answer { status: number; headers: Record<string, string>; body: string; closed: boolean }

/** Sends exactly these headers and no others, some of them twice if they are given as a list. Every answer, to anything, is looked at for permission to another site. */
export function ask(port: number, method: string, path: string, headers: Headers, body = ""): Promise<Answer> {
  return new Promise((done, fail) => {
    const lines = Object.entries(headers).flatMap(([name, value]) => [value].flat().map((one) => `${name}: ${one}\r\n`));
    const socket = connect(port, "127.0.0.1", () => socket.write(`${method} ${path} HTTP/1.1\r\n${lines.join("")}${body ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ""}\r\n${body}`));
    let text = "", closed = false;
    const finish = () => {
      const [head = "", ...rest] = text.split("\r\n\r\n");
      const [first = "", ...fields] = head.split("\r\n");
      const answer: Answer = { status: Number(first.split(" ")[1]), closed, body: rest.join("\r\n\r\n"), headers: Object.fromEntries(fields.map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()])) };
      socket.destroy();
      try {
        assert.ok(answer.status >= 200, `${method} ${path}: ${first || "no answer"}`);
        assert.deepEqual(Object.keys(answer.headers).filter((name) => name.startsWith("access-control-")), [], `${method} ${path}`);
        done(answer);
      } catch (err) { fail(err); }
    };
    socket.setEncoding("latin1").on("data", (chunk: string) => {
      text += chunk;
      const length = /\r\ncontent-length: (\d+)/i.exec(text), end = text.indexOf("\r\n\r\n");
      // Answered in full, and the connection left open for the next one.
      if (end >= 0 && !/\r\nconnection: close/i.test(text) && (method === "HEAD" || (length && text.length >= end + 4 + Number(length[1])))) finish();
    });
    socket.on("close", () => { closed = true; finish(); }).on("error", () => {});
  });
}

/** What Tailscale Serve sends for a request from one of Robin's devices. */
export const SERVE: Headers = { Host: HOST, "X-Forwarded-Host": HOST, "X-Forwarded-Proto": "https", "X-Forwarded-For": "100.101.102.103", "Tailscale-User-Login": ROBIN, "Tailscale-User-Name": "Robin Example", "Tailscale-User-Profile-Pic": "https://example.org/robin.png", "Tailscale-Headers-Info": "https://tailscale.com/s/serve-headers" };
/** And what Hearth's own page adds, for a change. */
export const PAGE: Headers = { ...SERVE, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" };
export const without = (headers: Headers, ...names: string[]): Headers => Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name)));

/** Why a test that needs a certificate of its own can't run here, if it can't. */
export function withoutTls(): string | false {
  try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return false; } catch { return "no openssl on this machine to make a certificate with"; }
}

/**
 * Does as Serve does, over https on this machine: takes out whatever login was claimed, puts in the device's own (Robin's),
 * and passes on the rest, Host included, to the remote entrance it is told of. A page asked for under evil.example is
 * another site's. Its certificate and key go in `dir`. `passed` is every request it passed on, and what came of it.
 */
export async function standInForServe(dir: string) {
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", `/CN=${HOST}`], { stdio: "ignore" });

  let back = 0;
  const passed: { method: string; path: string; from: string; status: number }[] = [];
  // It does as Serve does: takes out whatever login was claimed, puts in the device's own, and passes on the rest, Host included.
  const proxy = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.headers.host!.startsWith("evil.example")) return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Another site</title>");
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.startsWith("tailscale-") && !name.startsWith("x-forwarded-")));
    const on = request({ host: "127.0.0.1", port: back, method: req.method, path: req.url, headers: { ...headers, "x-forwarded-host": req.headers.host, "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.1", "tailscale-user-login": ROBIN, "tailscale-user-name": "Robin" } }, (answer) => {
      passed.push({ method: req.method!, path: req.url!, from: String(req.headers["sec-fetch-site"]), status: answer.statusCode! });
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    on.on("error", () => res.destroy());
    req.pipe(on);
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const { port } = proxy.address() as AddressInfo;
  return {
    port, passed,
    /** Hearth's address through it: what HEARTH_ORIGIN is to be. */
    origin: `${ORIGIN}:${port}`,
    passTo: (to: number) => { back = to; },
    close: () => { proxy.closeAllConnections(); proxy.close(); },
  };
}
