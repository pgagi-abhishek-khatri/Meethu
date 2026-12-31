// A connected folder is someone else's: its own .git/config can name programs that git runs while only reading
// (fsmonitor, diff and filter drivers, hooks). Every git and gh call takes its environment from here, which blanks them.
const { execFileSync } = require("child_process");

const FIXED = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", process.platform === "win32" ? "NUL" : "/dev/null"],
  ["core.sshCommand", "false"],
  ["log.showSignature", "false"],
];
const RUNS_A_PROGRAM =
  /^(?:diff\.external|diff\..+\.(?:command|textconv)|filter\..+\.(?:clean|smudge|process)|gpg\.(?:.+\.)?program|credential\.(?:.+\.)?helper|alias\..+)$/i;
const TTL_MS = 5000;
const cache = new Map(); // folder -> { at, env }

const base = () => ({
  ...process.env,
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GH_PROMPT_DISABLED: "1",
  NO_COLOR: "1",
});

const withConfig = (pairs) => {
  const env = base();
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_EXTERNAL_DIFF;
  env.GIT_CONFIG_COUNT = String(pairs.length);
  pairs.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
};

function gitEnv(cwd) {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.env;
  let names;
  try {
    // Listing the settings runs none of them.
    names = execFileSync("git", ["config", "--includes", "--list", "--name-only", "-z"], {
      cwd,
      env: withConfig(FIXED),
      timeout: 3000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\0");
  } catch {
    names = []; // no git, or not a repository: the fixed list is enough
  }
  const env = withConfig([
    ...FIXED,
    ...[...new Set(names)].filter((n) => RUNS_A_PROGRAM.test(n)).map((n) => [n, ""]),
  ]);
  cache.set(cwd, { at: Date.now(), env });
  return env;
}

// `show` and `log -p` still try an emptied driver, so they are told to use none.
const gitArgs = (args) =>
  ["show", "log", "diff"].includes(args?.[0])
    ? [args[0], "--no-ext-diff", "--no-textconv", ...args.slice(1)]
    : args;

module.exports = { gitEnv, gitArgs };
