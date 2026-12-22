import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { preparePythonLint } from "./python-lint-env.mjs";

/** @import { SpawnSyncReturns } from "node:child_process" */

export const MYPY_ENABLED_ERROR_CODES = [
  "truthy-bool",
  "truthy-iterable",
  "ignore-without-code",
  "unused-awaitable",
  "redundant-self",
  "unimported-reveal",
  "mutable-override",
  "exhaustive-match",
  "deprecated",
];

/**
 * @param {string} script
 * @returns {string[]}
 */
export function mypyArgs(script) {
  return [
    "--strict",
    "--warn-unreachable",
    ...MYPY_ENABLED_ERROR_CODES.flatMap((code) => ["--enable-error-code", code]),
    "--cache-dir",
    "/dev/null",
    script,
  ];
}

/**
 * @param {string} line
 * @returns {boolean}
 */
function pythonShebang(line) {
  if (!line.startsWith("#!")) return false;
  /** @type {string[]} */
  const rawWords = line.slice(2).trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const words = rawWords.map((word) => word.replace(/(["'])(.*?)\1/g, "$2"));
  /** @param {string | undefined} word */
  const isPython = (word) => /^(?:.*\/)?python(?:\d+(?:\.\d+)*)?$/.test(word ?? "");
  const interpreter = words.shift();
  if (isPython(interpreter)) return true;
  if (!/^(?:.*\/)?env$/.test(interpreter ?? "")) return false;
  while (words.length) {
    const word = words.shift();
    if (word === "--") break;
    if (word?.startsWith("--split-string=")) {
      words.unshift(word.slice("--split-string=".length));
      continue;
    }
    if (word?.startsWith("-S") && word !== "-S") {
      words.unshift(word.slice(2));
      continue;
    }
    if (word === "-u" || word === "--unset" || word === "-C" || word === "--chdir") {
      words.shift();
      continue;
    }
    if (word === "-S" || word === "--split-string" || word === "-i" || word === "--ignore-environment" || word === "-" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word ?? "") || /^--(?:unset|chdir)=/.test(word ?? "")) continue;
    return isPython(word);
  }
  return isPython(words.shift());
}

function main() {
  const { env } = preparePythonLint();
  const tracked = spawnSync("git", ["ls-files", "--cached", "-z"], { encoding: "utf8", env });
  if (tracked.error || tracked.status !== 0) {
    console.error("lint:python: cannot enumerate tracked files", tracked.error ?? tracked.stderr);
    process.exit(tracked.status || 1);
  }
  const scripts = tracked.stdout.split("\0").filter(Boolean).filter((file) => {
    if (file.endsWith(".py")) return true;
    const fd = openSync(file, "r");
    const buffer = Buffer.alloc(1024);
    let length;
    try { length = readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
    const firstLine = buffer.toString("utf8", 0, length).split("\n", 1)[0] ?? "";
    return pythonShebang(firstLine);
  });
  if (!scripts.length) {
    console.error("lint:python: no tracked Python scripts found");
    process.exit(1);
  }
  console.log(`lint:python: checking ${scripts.length} tracked Python files`);
  /**
   * @param {SpawnSyncReturns<string | Buffer>} result
   * @param {string} command
   */
  function check(result, command) {
    if (result.error) console.error(`lint:python: cannot run ${command}: ${result.error.message}`);
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  const directiveScan = String.raw`
import re, sys, tokenize
pattern = re.compile(r"#\s*(?:type:\s*ignore\b|(?:pyright|mypy):(?!\s*strict\s*$)|noqa\b|ruff:\s*noqa\b|fmt:\s*(?:off|skip)\b|isort:\s*(?:off|skip(?:_file)?)\b)", re.IGNORECASE)
failed = False
for path in sys.argv[1:]:
    try:
        with tokenize.open(path) as file:
            for token in tokenize.generate_tokens(file.readline):
                if token.type == tokenize.COMMENT and pattern.search(token.string):
                    print(f"{path}:{token.start[0]}: Python suppression directive is not allowed", file=sys.stderr)
                    failed = True
    except (OSError, SyntaxError, tokenize.TokenError) as error:
        print(f"{path}: cannot scan Python directives: {error}", file=sys.stderr)
        failed = True
sys.exit(1 if failed else 0)
`;
  check(spawnSync("python3", ["-I", "-c", directiveScan, ...scripts], { stdio: "inherit", env }), "python3");
  check(spawnSync("ruff", ["format", "--check", "--no-cache", ...scripts], { stdio: "inherit", env }), "ruff");
  check(spawnSync("ruff", ["check", "--no-cache", "--ignore-noqa", ...scripts], { stdio: "inherit", env }), "ruff");
  check(spawnSync("pyright", ["--project", ".", "--warnings", ...scripts], { stdio: "inherit", env }), "pyright");
  for (const script of scripts) {
    check(spawnSync("mypy", mypyArgs(script), { stdio: "inherit", env }), "mypy");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
