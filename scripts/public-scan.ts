// Does a tree, or a whole history, hold anything that has no business in the public repository?
//
//   pnpm scan:public tree <dir>         the files there now (at the top of a git repository, what git tracks or would add)
//   pnpm scan:public history <gitdir>   every file in every commit of every branch and tag
//
// Says the path and the rule it breaks, never what is in the file, and exits 1. The rules are the
// security reviewer's; see `rulesFor`. A fixture has to say it is made up, with the same words the demo
// seeder leaves in its database. That is asked of the files as they are, and not of old commits.
//
// Keys and tokens are looked for by gitleaks or trufflehog, whichever is installed (both, if both are).
// With neither that part was not done, and not done is a failure unless --allow-missing-secret-scanner is given.
import { spawnSync } from "node:child_process";
import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DEMO_MARKER } from "../src/demo-path.ts";
import { type Entry, entriesOf, filesIn, git, readObjects, Refused } from "./hooks/real-identifiers.mts";

export interface Finding { path: string; rule: string; commit?: string }
export interface Report { looked: string; findings: Finding[]; scanners: string[] }

const MAX_BYTES = 1_000_000;
const SECRET_SCANNERS = ["gitleaks", "trufflehog"];

/** The only JSON outside a fixtures folder. A new build config is added here by name. */
const BUILD_CONFIG = [/^package\.json$/, /^web\/package\.json$/, /^tsconfig(\.[a-z]+)?\.json$/, /^web\/tsconfig(\.[a-z]+)?\.json$/];
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico|svg|hei[cf]|avif|tiff?)$/;
const FIXTURE = /(^|\/)fixtures\//i;

const BY_NAME: [RegExp, string][] = [
  [/\.db$|\.db-journal$|\.sqlite|-wal$|-shm$/, "a database file"],
  [/\.(csv|ofx|qfx|qbo|pdf)$/, "a bank export or PDF"],
  [/^\.env|\.(xlsx?|age|bundle)$/, "a file this project keeps out of git (.env, spreadsheet, backup or bundle)"],
];
/** The same files under another name, by how they begin. */
const BY_CONTENT: [RegExp, string][] = [
  [/^SQLite format 3\0/, "a database, going by what is in it"],
  [/^%PDF-/, "a PDF, going by what is in it"],
  [/^\s*(OFXHEADER|<\?xml[^>]*>\s*<\?OFX|<OFX>)/i, "a bank export, going by what is in it"],
  [/^PK\x03\x04/, "a zip or spreadsheet, going by what is in it"],
];
const IMAGE_CONTENT = /^(\x89PNG|\xff\xd8\xff|GIF8|RIFF[\s\S]{4}WEBP)/;

/** Every rule a file breaks by its path, its size, its kind and how it begins. */
function rulesFor(path: string, { size, regular, start }: { size: number; regular: boolean; start: string }): string[] {
  const name = basename(path).toLowerCase();
  const image = IMAGE.test(name) ? "an image" : IMAGE_CONTENT.test(start) ? "an image, going by what is in it," : undefined;
  return [
    ...(regular ? [] : ["a link or a submodule, not a file"]),
    ...[...BY_NAME.filter(([fits]) => fits.test(name)), ...BY_CONTENT.filter(([fits]) => fits.test(start))].map(([, rule]) => rule),
    ...(image && !path.startsWith("docs/assets/") ? [`${image} outside docs/assets/`] : []),
    ...(name.endsWith(".json") && !FIXTURE.test(path) && !BUILD_CONFIG.some((fits) => fits.test(path)) ? ["JSON outside fixtures/ and the build config"] : []),
    ...(size > MAX_BYTES ? ["larger than 1 MB"] : []),
  ];
}

function hasMarker(path: string, body: Buffer): boolean {
  const text = body.toString("utf8");
  if (!path.toLowerCase().endsWith(".json")) return text.includes(`${DEMO_MARKER.key}=${DEMO_MARKER.value}`);
  try {
    return (JSON.parse(text) as Record<string, unknown> | null)?.[DEMO_MARKER.key] === DEMO_MARKER.value;
  } catch {
    return false;
  }
}

const startOf = (body: Buffer) => body.subarray(0, 512).toString("latin1");

const onPath = (tool: string): boolean => (process.env.PATH ?? "").split(delimiter).some((dir) => {
  try {
    accessSync(join(dir, tool), constants.X_OK);
    return isAbsolute(dir) && statSync(join(dir, tool)).isFile();
  } catch {
    return false;
  }
});

/** Runs the secret scanners there are on `target`. Their own output can quote what they found, so it is read here and never passed on. */
function secrets(mode: "tree" | "history", target: string): Pick<Report, "findings" | "scanners"> {
  const findings: Finding[] = [];
  const scanners = SECRET_SCANNERS.filter(onPath);
  const add = (tool: string, what: unknown, path: unknown, commit: unknown) => findings.push({
    path: typeof path !== "string" || path === "" ? "(no path given)" : isAbsolute(path) ? relative(target, path) : path,
    rule: `${tool}: ${typeof what === "string" ? what : "a secret"}`, ...(typeof commit === "string" && commit !== "" ? { commit } : {}),
  });
  const root = mkdtempSync(join(tmpdir(), "hearth-secrets-"));
  try {
    for (const tool of scanners) {
      const report = join(root, "gitleaks.json");
      const [args, found] = tool === "gitleaks"
        ? [[mode === "history" ? "git" : "dir", target, "--redact", "--no-banner", "--ignore-gitleaks-allow", "--exit-code", "42", "--report-format", "json", "--report-path", report], 42]
        // Never verified: that would send each candidate to the service it belongs to.
        : [[...(mode === "history" ? ["git", `file://${target}`] : ["filesystem", target]), "--json", "--no-update", "--no-verification", "--fail"], 183];
      const { status, stdout } = spawnSync(tool, args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
      const before = findings.length;
      try {
        if (status === found && tool === "gitleaks") {
          for (const f of JSON.parse(readFileSync(report, "utf8")) as Record<string, unknown>[]) add(tool, f.RuleID, f.File, f.Commit);
        } else if (status === found) {
          for (const line of stdout.split("\n").filter(Boolean)) {
            const f = JSON.parse(line) as { DetectorName?: unknown; SourceMetadata?: { Data?: Record<string, { file?: unknown; commit?: unknown }> } };
            if (f.DetectorName === undefined) continue;
            const at = Object.values(f.SourceMetadata?.Data ?? {})[0];
            add(tool, f.DetectorName, at?.file, at?.commit);
          }
        }
      } catch { /* said below */ }
      if (status === found && findings.length === before) findings.push({ path: "(not known)", rule: `${tool}: found something, but its report could not be read` });
      if (status !== 0 && status !== found) findings.push({ path: "(the whole scan)", rule: `${tool} did not finish` });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return { findings, scanners };
}

/** The files in a folder as they are. */
export function scanTree(dir: string): Report {
  const files = filesIn(dir);
  if (files.length === 0) throw new Refused("There are no files there. Nothing was checked.");
  const findings: Finding[] = [];
  // The secret scanners read every file they are given, so they get a copy of only these.
  const copy = mkdtempSync(join(tmpdir(), "hearth-scan-"));
  try {
    for (const path of files) {
      const on = lstatSync(join(dir, path), { throwIfNoEntry: false });
      const body = on?.isFile() ? readFileSync(join(dir, path)) : Buffer.alloc(0);
      // Deleted here but still tracked: there is a name to go by, and nothing else.
      const rules = rulesFor(path, { size: body.length, regular: on === undefined || on.isFile(), start: startOf(body) });
      if (on?.isFile() && FIXTURE.test(path) && !hasMarker(path, body)) rules.push(`a fixture without the marker ${DEMO_MARKER.key}=${DEMO_MARKER.value}`);
      findings.push(...rules.map((rule) => ({ path, rule })));
      if (on?.isFile()) {
        mkdirSync(dirname(join(copy, path)), { recursive: true });
        copyFileSync(join(dir, path), join(copy, path));
      }
    }
    const secret = secrets("tree", copy);
    return { looked: `${files.length} files`, findings: [...findings, ...secret.findings], scanners: secret.scanners };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/** Every file in every commit, by its path, size, kind and how it begins. */
export function scanHistory(gitDir: string): Report {
  const repo = realpathSync(gitDir);
  let commits: string[];
  try {
    commits = git(repo, ["rev-list", "--reverse", "--all", "HEAD"]).toString("latin1").split("\n").filter(Boolean);
  } catch {
    throw new Refused("That is not a git repository with commits in it. Nothing was checked.");
  }
  if (git(repo, ["rev-parse", "--is-shallow-repository"]).toString("latin1").trim() !== "false") throw new Refused("That is a shallow copy, without its whole history. Fetch all of it first. Nothing was checked.");
  // Each version of a file is judged once, and put down to the first commit that had it.
  const versions = new Map<string, Entry & { commit: string }>();
  for (const commit of commits) for (const entry of entriesOf(repo, commit)) {
    const key = `${entry.mode} ${entry.oid} ${entry.path}`;
    if (!versions.has(key)) versions.set(key, { ...entry, commit });
  }
  const bodies = readObjects(repo, [...versions.values()].filter((v) => v.type === "blob").map((v) => v.oid));
  const found = new Map<string, Finding>();
  for (const { path, size, mode, oid, commit } of versions.values()) {
    const body = bodies.get(oid)?.body;
    for (const rule of rulesFor(path, { size, regular: mode.startsWith("100"), start: body ? startOf(body) : "" })) {
      if (!found.has(`${path}\0${rule}`)) found.set(`${path}\0${rule}`, { path, rule, commit });
    }
  }
  const secret = secrets("history", repo);
  return { looked: `${versions.size} versions of files in ${commits.length} ${commits.length === 1 ? "commit" : "commits"}`, findings: [...found.values(), ...secret.findings], scanners: secret.scanners };
}

/** A report as lines to show, and whether it passes. */
export function verdict(report: Report, allowMissing: boolean): { passed: boolean; lines: string[] } {
  const missing = report.scanners.length === 0;
  const passed = report.findings.length === 0 && (allowMissing || !missing);
  const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "?");
  return {
    passed,
    lines: [
      `${passed ? "PASS" : "FAIL"}: looked at ${report.looked}, ${report.findings.length} ${report.findings.length === 1 ? "finding" : "findings"}`,
      ...report.findings.map(({ path, rule, commit }) => `  ${plain(path)}: ${plain(rule)}${commit ? ` (in commit ${plain(commit).slice(0, 12)})` : ""}`),
      missing
        ? `SECRET SCAN: ${SECRET_SCANNERS.join("/")} NOT INSTALLED – secret scan skipped${allowMissing ? " (allowed for this run)" : ", which counts as a failure"}`
        : `SECRET SCAN: done with ${report.scanners.join(" and ")}`,
    ],
  };
}

function main(args: string[]): number {
  const allowMissing = args.includes("--allow-missing-secret-scanner");
  const [mode, target, ...rest] = args.filter((a) => a !== "--allow-missing-secret-scanner");
  try {
    if ((mode !== "tree" && mode !== "history") || !target || target.startsWith("-") || rest.length > 0) throw new Refused("Usage: public-scan.ts tree <dir> | history <gitdir> [--allow-missing-secret-scanner]");
    const { passed, lines } = verdict(mode === "tree" ? scanTree(resolve(target)) : scanHistory(resolve(target)), allowMissing);
    console.log(lines.join("\n"));
    return passed ? 0 : 1;
  } catch (err) {
    console.error(`STOPPED: ${err instanceof Refused ? err.message : `the scan did not finish (${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "unknown"}).`}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
