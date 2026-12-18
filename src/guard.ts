// `fin` and the MCP server can be run for the owner as Hearth's own user, through sudo and a fixed root-owned script
// (README, "Running Hearth as a service", and deploy/). What gets through must be Hearth's code and nothing else, so
// these refuse to go on if Node was told anything beyond the one option the script gives it, if NODE_OPTIONS is set,
// or if what they are given looks like an option for Node rather than for them. Each refusal happens before anything
// is opened, and says only which rule it was.

/** The only option Node may be started with: the wrapper gives it, to keep SQLite's notice off the screen. */
const ALLOWED_NODE = new Set(["--disable-warning=ExperimentalWarning"]);

/** Node's options that run or load code, or change how it runs, by name or by the start of it. None of fin's own options is among them. */
const NODE_ONES = new Set(["-e", "-p", "-r", "-i", "-c", "-C", "--eval", "--print", "--require", "--import", "--loader", "--interactive", "--check", "--input-type", "--run", "--conditions", "--title", "--permission", "--expose-gc", "--preserve-symlinks", "--preserve-symlinks-main", "--enable-source-maps", "--abort-on-uncaught-exception", "--frozen-intrinsics", "--icu-data-dir", "--openssl-config", "--redirect-warnings", "--report-on-signal", "--secure-heap", "--zero-fill-buffers", "--jitless"]);
const NODE_STARTS = ["--inspect", "--debug", "--experimental", "--env-file", "--allow-", "--no-", "--max-", "--heap", "--cpu-prof", "--trace", "--watch", "--test", "--snapshot", "--build-snapshot", "--stack", "--v8", "--use-", "--tls", "--diagnostic", "--report", "--disable-", "--unhandled-rejections", "--localstorage", "--network-family"];

const isNodeOption = (arg: string) => {
  const name = arg.split("=")[0]!;
  // Node's short options can be run together ("-pe"); a note such as "-rent" is not one of them.
  return NODE_ONES.has(name) || NODE_STARTS.some((start) => name.startsWith(start)) || /^-[epricC]+$/.test(name);
};

/** Why `fin` or the MCP server won't run as it was started, or null if it may. */
export function refusal(what: "fin" | "the MCP server", o: { execArgv: string[]; env: Record<string, string | undefined>; args: string[]; anyArgs: boolean }): string | null {
  if (o.execArgv.some((arg) => !ALLOWED_NODE.has(arg))) return `${what} was started with Node options it doesn't take. It runs with none but --disable-warning=ExperimentalWarning. Nothing was done.`;
  if (o.env.NODE_OPTIONS) return `NODE_OPTIONS is set, and ${what} runs with no Node options. Unset it. Nothing was done.`;
  if (!o.anyArgs && o.args.length) return `${what} takes no arguments. Nothing was done.`;
  const bad = o.args.find((arg) => arg.startsWith("-") && isNodeOption(arg));
  if (bad !== undefined) return `${what} doesn't take Node's options, such as ${bad.split("=")[0]}. Nothing was done.`;
  return null;
}

/** Ends the process at once, with the reason on standard error, if `refusal` gives one. */
export function refuseUnlessPlain(what: "fin" | "the MCP server", anyArgs: boolean): void {
  const why = refusal(what, { execArgv: process.execArgv, env: process.env, args: process.argv.slice(2), anyArgs });
  if (why === null) return;
  process.stderr.write(`Error: ${why}\n`);
  process.exit(1);
}
