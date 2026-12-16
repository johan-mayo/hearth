// Is anything on a private list of real names, employers, banks or numbers about to be published?
//
//   node real-identifiers.mts check <dir>     the files in a folder
//   node real-identifiers.mts push            as git's pre-push hook, with what is pushed on standard input
//
// The list is ~/.config/hearth/real-identifiers.txt, one term a line, with # for a comment line. It is in
// no repository, and only its owner may read it (0600). With no list, an empty one, or one that others can
// read, nothing is checked and the answer is no.
//
// A term matches whatever its capitals, anywhere in a word, and with anything but letters and digits
// between its words: "Acme Test Bank" is also found as acme-test-bank, AcmeTestBank, and broken over two
// lines. So a very short term will match by chance; write names in full. What the public files have to say
// (the name on the license, for one) can't be on the list.
//
// Some phrase may be on the list and also be something the code has to say. real-identifiers-allow.txt, beside
// the list and as private (no file means nothing is allowed), names the files where it may be said:
//
//     # A line for each phrase, then every file it is allowed in. Paths are whole: no patterns, no folders.
//     salt 64 random hex digits, from: openssl rand -hex 32
//     Acme Test Bank | src/example.ts | test/example.test.ts
//
// It is allowed only in what those files say. In any other file, a file's name, a commit, a tag or a branch
// name it still stops everything, and so does every other term in those same files. The file's SHA-256 is
// shown, so that a review can be tied to it; without the salt, so short a file could be guessed from that.
//
// What is said is where, as file:line, and never the term or the text around it. Line 0 is the file's own
// name, and a folder or file whose name holds a term is written ***.
//
// This file has no imports of Hearth's, because a copy of it lives in .git/hooks.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** A reason to stop. Its message holds nothing from the list or from a file, so it can be shown. */
export class Refused extends Error {}

/** Git on one repository and no other, as it is on disk: whatever the caller's environment says, and with nothing swapped in by `git replace`. */
export function git(repo: string, args: string[], input?: string): Buffer {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))), GIT_NO_REPLACE_OBJECTS: "1" };
  return execFileSync("git", ["-C", repo, ...args], { input, env, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "ignore"] });
}

export interface Entry { mode: string; type: string; oid: string; size: number; path: string }

/** Every file in a commit. */
export function entriesOf(repo: string, commit: string): Entry[] {
  return git(repo, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]).toString("utf8").split("\0").filter(Boolean).map((line) => {
    const [, mode, type, oid, size, path] = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(line) as string[] as [string, string, string, string, string, string];
    return { mode, type, oid, size: Number(size) || 0, path };
  });
}

/** What these objects hold, by id. */
export function readObjects(repo: string, oids: Iterable<string>): Map<string, { type: string; body: Buffer }> {
  const found = new Map<string, { type: string; body: Buffer }>();
  const wanted = [...new Set(oids)];
  if (wanted.length === 0) return found;
  const all = git(repo, ["cat-file", "--batch"], wanted.map((oid) => `${oid}\n`).join(""));
  for (let at = 0; at < all.length;) {
    const end = all.indexOf(10, at);
    const [oid, type, size] = all.subarray(at, end).toString("latin1").split(" ") as [string, string, string?];
    if (size === undefined) throw new Refused("Git could not read something it should have. Nothing was concluded.");
    found.set(oid, { type, body: all.subarray(end + 1, end + 1 + Number(size)) });
    at = end + 2 + Number(size);
  }
  return found;
}

/** The files in a folder, by path from it. At the top of a git repository: what git tracks or would offer to add. Anywhere else: everything but a .git. */
export function filesIn(dir: string): string[] {
  let top: string | undefined;
  try { top = git(dir, ["rev-parse", "--show-toplevel"]).toString("utf8").replace(/\n$/, ""); } catch { /* not a repository */ }
  if (top && realpathSync(top) === realpathSync(dir)) {
    return [...new Set(git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).toString("utf8").split("\0").filter(Boolean))];
  }
  const walk = (at: string): string[] => readdirSync(join(dir, at), { withFileTypes: true })
    .filter((e) => at !== "" || e.name !== ".git")
    .flatMap((e) => (e.isDirectory() ? walk(join(at, e.name)) : [join(at, e.name)]));
  return walk("").sort();
}

/** What to look for, and the files whose contents may have it. */
export interface Term { pattern: RegExp; allowedIn: ReadonlySet<string> }
/** The exceptions: how many, the SHA-256 of their file, and for each phrase (its words, one space between) the files. */
export interface Allowed { entries: number; digest: string; files: Map<string, Set<string>> }

const listPath = (): string => process.env.HEARTH_REAL_IDS || join(homedir(), ".config", "hearth", "real-identifiers.txt");

const wordsOf = (text: string): string[] => text.normalize("NFKC").match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
const keyOf = (words: string[]): string => words.join(" ").toLowerCase();

/** A file that is its owner's alone to read, in a folder that is too. Undefined if there is none. */
function readPrivate(path: string, what: string): Buffer | undefined {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const on = fstatSync(file);
    if (!on.isFile()) throw new Refused(`The ${what} is not a file. Nothing was checked.`);
    if ((on.mode & 0o177) !== 0 || on.uid !== process.getuid?.()) throw new Refused(`The ${what} must be yours alone to read (chmod 600). Nothing was checked.`);
    if ((statSync(dirname(path)).mode & 0o077) !== 0) throw new Refused(`The folder the ${what} is in must be yours alone (chmod 700). Nothing was checked.`);
    return readFileSync(file);
  } catch (err) {
    if (err instanceof Refused) throw err;
    const code = (err as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") return undefined;
    throw new Refused(`The ${what} could not be read (${code}). Nothing was checked.`);
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/** The lines of a private file that say something, with their numbers. */
const linesOf = (body: Buffer) => body.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/).map((line, i) => ({ line: line.trim(), n: i + 1 })).filter(({ line }) => line !== "" && !line.startsWith("#"));

/** The exceptions beside the list. With no file there are none. */
export function readAllowed(path = join(dirname(listPath()), "real-identifiers-allow.txt")): Allowed | undefined {
  const body = readPrivate(path, "list of allowed exceptions");
  if (!body) return undefined;
  const files: Allowed["files"] = new Map();
  let [salted, entries] = [false, 0];
  for (const { line, n } of linesOf(body)) {
    if (/^salt [0-9a-f]{64}$/.test(line)) { salted = true; continue; }
    const [phrase, ...paths] = line.split("|").map((part) => part.trim()) as [string, ...string[]];
    const key = keyOf(wordsOf(phrase));
    const isPath = (p: string) => !/[*?[\]{}\\]/.test(p) && p.split("/").every((part) => part !== "" && part !== "." && part !== "..");
    if (key === "" || paths.length === 0 || !paths.every(isPath)) throw new Refused(`Line ${n} of the list of allowed exceptions is not a phrase and the exact path of each file. Nothing was checked.`);
    files.set(key, new Set([...(files.get(key) ?? []), ...paths]));
    entries++;
  }
  if (!salted) throw new Refused("The list of allowed exceptions needs a line with its salt. Nothing was checked.");
  return { entries, digest: createHash("sha256").update(body).digest("hex"), files };
}

/** One line on the exceptions, to show with any result. */
export const allowedLine = (allowed: Allowed | undefined): string =>
  `Allowed exceptions: ${allowed ? `${allowed.entries} ${allowed.entries === 1 ? "entry" : "entries"}, sha256 ${allowed.digest}` : "none"}`;

/** The list, as what to look for, with the exceptions in place. */
export function readTerms(allowed: Allowed | undefined, path = listPath()): Term[] {
  const body = readPrivate(path, "list of real identifiers");
  if (!body) throw new Refused("The list of real identifiers could not be read (ENOENT). It belongs at ~/.config/hearth/real-identifiers.txt. Nothing was checked.");
  const terms = linesOf(body).map(({ line, n }) => {
    const words = wordsOf(line);
    if (words.length === 0) throw new Refused(`Line ${n} of the list of real identifiers has no letters or digits. Nothing was checked.`);
    return { pattern: new RegExp(words.join("[^\\p{L}\\p{N}\\p{M}]{0,40}"), "giu"), allowedIn: allowed?.files.get(keyOf(words)) ?? new Set<string>() };
  });
  if (terms.length === 0) throw new Refused("The list of real identifiers is empty. Nothing was checked.");
  return terms;
}

/** The lines a term starts on. A file that isn't text is read as if it were, with its zero bytes left out, which is enough to find plain words in it. */
function linesWith(terms: Term[], body: Buffer | string): number[] {
  const text = (typeof body === "string" ? body : body.toString("utf8")).replaceAll("\0", "").normalize("NFKC");
  const at = [...new Set(terms.flatMap((term) => [...text.matchAll(term.pattern)].map((m) => m.index)))].sort((a, b) => a - b);
  const lines = new Set<number>();
  let [line, seen] = [1, 0];
  for (const index of at) {
    for (; seen < index; seen++) if (text.charCodeAt(seen) === 10) line++;
    lines.add(line);
  }
  return [...lines];
}

/** A path that can be shown: without control characters, and with *** for whatever holds a term. */
function shown(terms: Term[], path: string): string {
  const has = (text: string) => linesWith(terms, text).length > 0;
  const masked = path.split("/").map((part) => (has(part) ? "***" : part)).join("/");
  return has(masked) ? "***" : masked.replace(/[\p{Cc}\p{Cf}]/gu, "?");
}

function placesIn(terms: Term[], path: string, body: Buffer | string): string[] {
  const name = shown(terms, path);
  const stopping = terms.filter((term) => !term.allowedIn.has(path));
  return [...(linesWith(terms, path).length > 0 ? [0] : []), ...linesWith(stopping, body)].map((line) => `${name}:${line}`);
}

/** Where in the files of a folder a term is. */
export function checkDir(dir: string, terms: Term[]): { files: number; places: string[] } {
  const files = filesIn(dir);
  if (files.length === 0) throw new Refused("There are no files there. Nothing was checked.");
  const places = files.flatMap((path) => {
    const on = lstatSync(join(dir, path), { throwIfNoEntry: false });
    return placesIn(terms, path, on?.isSymbolicLink() ? readlinkSync(join(dir, path)) : on?.isFile() ? readFileSync(join(dir, path)) : "");
  });
  return { files: files.length, places };
}

/** Where a term is in anything these tips bring: every file in every commit that is not at the remote yet, and in each tip whole; and what commits and tags say. */
export function checkCommits(repo: string, tips: string[], terms: Term[], remote?: string): string[] {
  const places = new Set<string>();
  const seen = new Set<string>();
  const said = (oid: string, what: string, body: Buffer) => { for (const line of linesWith(terms, body)) places.add(`(${what} ${oid.slice(0, 12)}):${line}`); };
  for (let tip of tips) {
    for (;;) {
      const { type, body } = readObjects(repo, [tip]).get(tip)!;
      if (type === "commit") break;
      if (type !== "tag") throw new Refused("Something other than a commit or a tag is being pushed. Nothing was checked.");
      said(tip, "tag", body);
      tip = /^object ([0-9a-f]+)$/m.exec(body.toString("latin1"))![1]!;
    }
    const fresh = git(repo, ["rev-list", tip, ...(remote ? ["--not", `--remotes=${remote}`] : [])]).toString("latin1").split("\n").filter(Boolean);
    for (const [oid, { body }] of readObjects(repo, fresh)) said(oid, "commit", body);
    for (const commit of new Set([tip, ...fresh])) {
      const entries = entriesOf(repo, commit).filter((e) => !seen.has(`${e.oid} ${e.path}`));
      const bodies = readObjects(repo, entries.filter((e) => e.type === "blob").map((e) => e.oid));
      for (const { oid, path } of entries) {
        seen.add(`${oid} ${path}`);
        for (const place of placesIn(terms, path, bodies.get(oid)?.body ?? "")) places.add(commit === tip ? place : `${place} (in commit ${commit.slice(0, 12)})`);
      }
    }
  }
  return [...places];
}

/** What git tells a pre-push hook: a line for each branch or tag, with its name and commit here and there. */
function checkPush(repo: string, remote: string | undefined, input: string, terms: Term[]): string[] {
  const refs = input.split("\n").filter(Boolean).map((line) => {
    const parts = line.split(" ");
    if (parts.length !== 4 || !/^[0-9a-f]{40,64}$/.test(parts[1]!)) throw new Refused("What git said is being pushed could not be read. Nothing was checked.");
    return { tip: parts[1]!, names: `${parts[0]} ${parts[2]}` };
  });
  // Taking a branch away sends no files, and its commit is given as zeros.
  const sent = refs.filter(({ tip }) => !/^0+$/.test(tip));
  return [...sent.filter(({ names }) => linesWith(terms, names).length > 0).map(() => "(a branch or tag name):0"), ...checkCommits(repo, [...new Set(sent.map((r) => r.tip))], terms, remote)];
}

function main([mode, ...rest]: string[]): number {
  try {
    if (mode !== "push" && !(mode === "check" && rest.length === 1)) throw new Refused("Usage: real-identifiers.mts check <dir>, or as a pre-push hook: real-identifiers.mts push <remote> <url>");
    const allowed = readAllowed();
    const terms = readTerms(allowed);
    console.error(allowedLine(allowed));
    const places = mode === "check" ? checkDir(rest[0]!, terms).places : checkPush(process.env.GIT_DIR ?? ".", rest[0], readFileSync(0, "utf8"), terms);
    if (places.length === 0) {
      console.error("Real identifiers: none found.");
      return 0;
    }
    console.error(`${mode === "push" ? "PUSH REFUSED" : "FAIL"}: something on the private list is in ${places.length} ${places.length === 1 ? "place" : "places"}. What it is isn't shown.`);
    for (const place of places) console.error(`  ${place}`);
    return 1;
  } catch (err) {
    // Any other error is told by its kind alone, since its message could quote the list or a file.
    console.error(`${mode === "push" ? "PUSH REFUSED" : "STOPPED"}: ${err instanceof Refused ? err.message : `the check did not finish (${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "unknown"}).`}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
