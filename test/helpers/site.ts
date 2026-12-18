// The app as a browser gets it, for a test: the page built from the source as it is now, and the
// real server behind it on a database the test names. The build goes to a throwaway folder and never
// to web/dist, which may be what a running Hearth is serving.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { startServer } from "../../src/server.ts";

const WEB = resolve(import.meta.dirname, "../../web");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

/** Builds the page into `to`. Two test files may build at once: Vite's lock against that is for builds that share a folder, and each of these has its own. */
export const buildPage = (to: string, web = WEB): void => void execFileSync(process.execPath, [join(web, "node_modules/vite/bin/vite.js"), "build", "--outDir", to, "--emptyOutDir", "--bypass-lock", "--logLevel", "error"], { cwd: web, stdio: ["ignore", "ignore", "inherit"] });

export async function openSite(dbPath: string, web = WEB, writes = false): Promise<{ url: string; close: () => Promise<void> }> {
  const built = mkdtempSync(join(tmpdir(), "hearth-site-"));
  let api: Awaited<ReturnType<typeof startServer>>;
  try {
    buildPage(built, web);
    api = await startServer({ port: 0, dbPath });
  } catch (err) {
    rmSync(built, { recursive: true, force: true });
    throw err;
  }
  // Reads only, unless the test is about something the page changes.
  const site = createServer(async (req, res) => {
    const { pathname, search } = new URL(req.url!, "http://127.0.0.1");
    if (pathname.startsWith("/api/")) {
      let sent = "";
      for await (const chunk of req) sent += chunk;
      const answer = req.method === "GET" ? await fetch(`${api.url}${pathname}${search}`)
        : writes ? await fetch(`${api.url}${pathname}`, { method: req.method!, headers: { "content-type": req.headers["content-type"] ?? "" }, body: sent })
        : new Response("{}", { status: 405 });
      res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
      return;
    }
    try {
      const file = join(built, pathname === "/" ? "index.html" : pathname.slice(1));
      const body = readFileSync(file);
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(site.address() as AddressInfo).port}`,
    close: async () => {
      site.closeAllConnections();
      await new Promise((done) => site.close(done));
      await api.close();
      rmSync(built, { recursive: true, force: true });
    },
  };
}
