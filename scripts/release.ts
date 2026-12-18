// Builds a release of Hearth from a tagged commit, puts it in place, and switches between releases, so that the
// service runs code that nothing in the development folder can change: not switching branches, not a build, not
// an edit. See README, "Running Hearth as a service".
//
//   build <tag> --out <dir> [--repo <dir>] [--untagged] [--online]   (as you, never root or sudo: makes <dir>, which
//                                                                    must not exist, from a temporary folder beside it)
//   install <built dir> --prefix <dir>                               (as the prefix's owner, root for /opt/hearth)
//   switch <version> --prefix <dir>                                  (points <prefix>/current at that release)
//   list --prefix <dir>
//
// A release is one folder: src/, web/dist/, node_modules/ (what the app needs to run, as real files), package.json,
// LICENSE, README.md and RELEASE.json (version, commit, when built). It has no links in it and names no folder of
// the machine it was built on. Once installed it belongs to the prefix's owner and nobody else can write to it.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

/** What a version may be called: it becomes a folder's name, so no slashes, no dots at the start, nothing odd. */
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
/** What the release keeps of the built tree. Everything else (tests, docs, plans, scripts, the dev tools) stays behind. */
const KEPT = ["src", "web/dist", "package.json", "LICENSE", "README.md"];

export type ReleaseInfo = { version: string; commit: string; tagged: boolean; built_at: string };

const run = (command: string, args: string[], cwd: string) =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });

/** Every path under `root`, folders before what is in them. */
function walk(root: string, at = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, at)).sort()) {
    const rel = at ? `${at}/${name}` : name;
    out.push(rel);
    const stat = lstatSync(join(root, rel));
    if (stat.isDirectory()) out.push(...walk(root, rel));
  }
  return out;
}

/** Throws unless everything under `root` is a plain file or a folder. */
function onlyFilesAndFolders(root: string): void {
  for (const rel of walk(root)) {
    const stat = lstatSync(join(root, rel));
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`The release has ${rel}, which is not a plain file or folder. Nothing was installed.`);
  }
}

/** Folders 0755 and files 0644: anyone may run it, only its owner may change it. */
function plainModes(root: string): void {
  chmodSync(root, 0o755);
  for (const rel of walk(root)) {
    const path = join(root, rel);
    chmodSync(path, lstatSync(path).isDirectory() ? 0o755 : 0o644);
  }
}

function readInfo(dir: string): ReleaseInfo {
  let info: ReleaseInfo;
  try {
    info = JSON.parse(readFileSync(join(dir, "RELEASE.json"), "utf8")) as ReleaseInfo;
  } catch {
    throw new Error(`${dir} is not a release: it has no readable RELEASE.json.`);
  }
  if (typeof info.version !== "string" || !VERSION.test(info.version)) throw new Error(`${dir} has a RELEASE.json without a usable version.`);
  return info;
}

/**
 * Builds the release of `ref` into `out`, which must not exist yet. The commit is taken from git, not from the
 * working folder, so nothing uncommitted goes in. Its dependencies come from the lockfile, without running any
 * package's install scripts, and from the local package store only, unless `online` is given.
 */
export function build(o: { ref: string; out: string; repo?: string; untagged?: boolean; online?: boolean; now?: Date; uid?: number }): ReleaseInfo {
  // Building runs pnpm and the web build, which run code from the package store: never as root.
  if ((o.uid ?? process.getuid?.()) === 0) throw new Error("Build as yourself, not as root or under sudo. Only install and switch need root.");
  const repo = resolve(o.repo ?? ".");
  const out = resolve(o.out);
  if (existsSync(out)) throw new Error(`${out} is already there. Give a folder that doesn't exist yet.`);
  if (!existsSync(dirname(out))) throw new Error(`${dirname(out)} isn't there. Make it first.`);
  const commit = run("git", ["rev-parse", "--verify", "--end-of-options", `${o.ref}^{commit}`], repo).trim();
  let version: string;
  let tagged = true;
  try {
    version = run("git", ["describe", "--tags", "--exact-match", commit], repo).trim();
  } catch {
    if (!o.untagged) throw new Error(`${o.ref} has no tag. Tag the commit to release, or give --untagged to build it anyway.`);
    const base = (JSON.parse(run("git", ["show", `${commit}:package.json`], repo)) as { version: string }).version;
    version = `${base}-${commit.slice(0, 12)}`;
    tagged = false;
  }
  if (!VERSION.test(version)) throw new Error(`"${version}" can't be a release's name: use letters, digits, dots, dashes, underscores and plus signs.`);

  // Beside where it ends up, so that the last step is a rename on one file system, never a copy across two.
  const staging = mkdtempSync(join(dirname(out), ".hearth-build-"));
  try {
    const tree = join(staging, "tree");
    mkdirSync(tree);
    run("git", ["archive", "--format=tar", `--output=${join(staging, "tree.tar")}`, commit], repo);
    run("tar", ["-xf", join(staging, "tree.tar"), "-C", tree], staging);
    const offline = o.online ? [] : ["--offline"];
    run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", ...offline], tree);
    run("pnpm", ["--dir", "web", "build"], tree);
    const deployed = join(staging, "deployed");
    run("pnpm", ["--filter", "home-finance", "deploy", "--prod", "--legacy", ...offline, "--config.node-linker=hoisted", "--config.package-import-method=copy", deployed], tree);

    const made = join(staging, "release");
    mkdirSync(made);
    for (const part of KEPT) {
      if (!existsSync(join(tree, part))) throw new Error(`The build has no ${part}.`);
      mkdirSync(dirname(join(made, part)), { recursive: true });
      cpSync(join(tree, part), join(made, part), { recursive: true, verbatimSymlinks: true });
    }
    renameSync(join(deployed, "node_modules"), join(made, "node_modules"));
    // pnpm's own notes (they name the folder it was deployed to) and its links to the packages' commands go.
    for (const rel of walk(join(made, "node_modules")).reverse()) {
      const name = rel.split("/").at(-1);
      if (name === ".bin" || name === ".pnpm" || name === ".modules.yaml") rmSync(join(made, "node_modules", rel), { recursive: true, force: true });
    }
    const info: ReleaseInfo = { version, commit, tagged, built_at: (o.now ?? new Date()).toISOString() };
    writeFileSync(join(made, "RELEASE.json"), `${JSON.stringify(info, null, 2)}\n`);
    onlyFilesAndFolders(made);
    plainModes(made);
    renameSync(made, out);
    return info;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Throws unless `prefix` is a real folder that only its owner, who is the one running this, can change, and every
 * folder above it is owned by root or by that same user and can't be changed by anyone else (a folder like /tmp,
 * which anyone can add to but nobody can take another's things from, is allowed above it).
 */
export function checkPrefix(prefix: string, uid = process.getuid!()): void {
  const stat = lstatSync(prefix, { throwIfNoEntry: false });
  if (!stat) throw new Error(`${prefix} isn't there. Make it first, owned by the user who installs (root for /opt/hearth), mode 0755.`);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${prefix} is not a plain folder.`);
  if (stat.uid !== uid) throw new Error(`${prefix} belongs to another user. Install as the user who owns it.`);
  if (stat.mode & 0o022) throw new Error(`Others can write to ${prefix}. Make it 0755.`);
  for (let at = dirname(prefix); ; at = dirname(at)) {
    const up = lstatSync(at);
    if (up.uid !== 0 && up.uid !== uid) throw new Error(`${at}, above ${prefix}, belongs to another user.`);
    if (up.mode & 0o022 && !(up.mode & 0o1000)) throw new Error(`Others can write to ${at}, above ${prefix}.`);
    if (at === dirname(at)) break;
  }
}

/** Copies a built release into `<prefix>/<version>`, never over one already there. */
export function install(o: { built: string; prefix: string }): ReleaseInfo {
  const prefix = resolve(o.prefix);
  checkPrefix(prefix);
  const built = resolve(o.built);
  const info = readInfo(built);
  onlyFilesAndFolders(built);
  const target = join(prefix, info.version);
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`${info.version} is already installed in ${prefix}. A release is never changed once it's there.`);
  const part = join(prefix, `.installing-${info.version}-${randomBytes(6).toString("hex")}`);
  try {
    cpSync(built, part, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    onlyFilesAndFolders(part);
    plainModes(part);
    if (readInfo(part).version !== info.version) throw new Error(`The copy of ${info.version} doesn't say it is ${info.version}.`);
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`${info.version} appeared in ${prefix} while it was being copied. Nothing was changed.`);
    renameSync(part, target);
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
  return info;
}

/** The release `<prefix>/current` points at, if it points at one. */
export function current(prefix: string): string | undefined {
  const link = join(resolve(prefix), "current");
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isSymbolicLink()) throw new Error(`${link} is not a link. Move it away; it should only ever point at a release.`);
  return readlinkSync(link);
}

/** Points `<prefix>/current` at `version` in one step: whatever starts next runs that release. */
export function switchTo(o: { version: string; prefix: string }): { from: string | undefined; to: string } {
  const prefix = resolve(o.prefix);
  checkPrefix(prefix);
  if (!VERSION.test(o.version)) throw new Error(`"${o.version}" is not a release's name.`);
  const target = join(prefix, o.version);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${o.version} isn't installed in ${prefix}.`);
  if (readInfo(target).version !== o.version) throw new Error(`${target} says it is another release.`);
  const from = current(prefix);
  const next = join(prefix, `.current-${randomBytes(6).toString("hex")}`);
  symlinkSync(o.version, next);
  try {
    renameSync(next, join(prefix, "current"));
  } finally {
    rmSync(next, { force: true });
  }
  return { from, to: o.version };
}

/** The releases installed in `prefix`, oldest built first. */
export function list(prefix: string): (ReleaseInfo & { current: boolean })[] {
  const dir = resolve(prefix);
  const now = current(dir);
  return readdirSync(dir)
    .filter((name) => VERSION.test(name) && name !== "current" && lstatSync(join(dir, name)).isDirectory())
    .flatMap((name) => { try { return [readInfo(join(dir, name))]; } catch { return []; } })
    .filter((info) => existsSync(join(dir, info.version)))
    .sort((a, b) => a.built_at.localeCompare(b.built_at))
    .map((info) => ({ ...info, current: info.version === now }));
}

const USAGE = `Usage:
  node scripts/release.ts build <tag> --out <dir> [--repo <dir>] [--untagged] [--online]
  node scripts/release.ts install <built dir> --prefix <dir>
  node scripts/release.ts switch <version> --prefix <dir>
  node scripts/release.ts list --prefix <dir>`;

function main(argv: string[]): void {
  const { values: opt, positionals: pos } = parseArgs({
    args: argv, allowPositionals: true,
    options: { out: { type: "string" }, repo: { type: "string" }, prefix: { type: "string" }, untagged: { type: "boolean" }, online: { type: "boolean" } },
  });
  const [command, what, ...extra] = pos;
  const need = (value: string | undefined, name: string) => {
    if (!value) throw new Error(`Missing ${name}.\n${USAGE}`);
    return value;
  };
  if (extra.length) throw new Error(USAGE);
  if (command === "build") {
    const info = build({ ref: need(what, "<tag>"), out: need(opt.out, "--out"), repo: opt.repo, untagged: opt.untagged, online: opt.online });
    console.log(`Built ${info.version} (${info.commit.slice(0, 12)}${info.tagged ? "" : ", untagged"}) in ${resolve(opt.out!)}.`);
    console.log(`Next, as root: node scripts/release.ts install ${resolve(opt.out!)} --prefix /opt/hearth`);
  } else if (command === "install") {
    const info = install({ built: need(what, "<built dir>"), prefix: need(opt.prefix, "--prefix") });
    console.log(`Installed ${info.version} in ${join(resolve(opt.prefix!), info.version)}. Nothing runs it until you switch to it.`);
  } else if (command === "switch") {
    const { from, to } = switchTo({ version: need(what, "<version>"), prefix: need(opt.prefix, "--prefix") });
    console.log(`current now points at ${to}${from ? ` (it was ${from})` : ""}. Restart the service to run it.`);
  } else if (command === "list") {
    for (const r of list(need(opt.prefix, "--prefix"))) console.log(`${r.current ? "*" : " "} ${r.version}  ${r.commit.slice(0, 12)}  built ${r.built_at}`);
  } else {
    throw new Error(USAGE);
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
