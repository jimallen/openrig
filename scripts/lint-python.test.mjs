import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { pythonLintEnvironment } from "./python-lint-env.mjs";
import { MYPY_ENABLED_ERROR_CODES, mypyArgs } from "./lint-python.mjs";

scrubInheritedGitEnv();

// Every subprocess uses a private tool root; the checkout wheelhouse is read only.
const toolsRoot = mkdtempSync(join(tmpdir(), "python-gate-tools-"));
after(() => rmSync(toolsRoot, { recursive: true, force: true }));
const checkoutWheels = resolve(".cache/python-lint-wheels");
try {
  assert.ok(existsSync(join(checkoutWheels, ".openrig-lock-sha256")),
    "Python lint wheel cache is missing; run node scripts/run-python-lint.mjs --setup");
  mkdirSync(join(toolsRoot, "scripts"));
  mkdirSync(join(toolsRoot, ".cache"));
  for (const name of ["lint-python.mjs", "python-lint-env.mjs", "run-python-lint.mjs"]) {
    copyFileSync(resolve("scripts", name), join(toolsRoot, "scripts", name));
  }
  copyFileSync(resolve("pyproject.toml"), join(toolsRoot, "pyproject.toml"));
  cpSync(checkoutWheels, join(toolsRoot, ".cache/python-lint-wheels"), { recursive: true });
  // Ordinary preparation refuses a stale lock and never refreshes it.
  const prepare = spawnSync(process.execPath, ["--input-type=module", "-e", 'import { preparePythonLint } from "./scripts/python-lint-env.mjs"; preparePythonLint();'],
    { cwd: toolsRoot, encoding: "utf8", timeout: 180_000 });
  assert.equal(prepare.status, 0, prepare.stdout + prepare.stderr);
} catch (error) {
  rmSync(toolsRoot, { recursive: true, force: true });
  throw error;
}
/** @import { TestContext } from "node:test" */

const gate = join(toolsRoot, "scripts/lint-python.mjs");
/** @param {TestContext} t */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "python-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @param {...string} args */
  const git = (...args) => {
    const result = spawnSync("git", args, { env: hermeticGitEnv(), cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  writeFileSync(join(root, "pyproject.toml"), '[tool.mypy]\npython_version = "3.10"\n');
  writeFileSync(join(root, "pyrightconfig.json"), JSON.stringify({ typeCheckingMode: "strict", pythonVersion: "3.9", include: ["plain.py"] }));
  /**
   * @param {string} name
   * @param {string} text
   */
  const write = (name, text) => writeFileSync(join(root, name), text);
  /** @param {...string} names */
  const track = (...names) => git("add", "--", ...names);
  const run = (env = process.env) => spawnSync(process.execPath, [gate], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
  return { root, write, track, run };
}

test("the repository Python policy keeps only the approved Ruff exclusions", () => {
  const bin = join(toolsRoot, ".cache/python-lint", process.platform === "win32" ? "Scripts" : "bin");
  const env = { ...process.env, PATH: [bin, process.env["PATH"]].join(delimiter) };
  const args = ["-I", "-c", "import json, sys, tomllib; print(json.dumps(tomllib.load(open(sys.argv[1], 'rb'))))", resolve("ruff.toml")];
  const parsed = process.platform === "win32" ? spawnSync("python", args, { encoding: "utf8", env }) : spawnSync("python3", args, { encoding: "utf8", env });
  assert.equal(parsed.status, 0, parsed.stderr);
  const config = JSON.parse(parsed.stdout);
  assert.equal(config["line-length"], 100);
  assert.equal(config.lint.preview, true);
  assert.deepEqual(config.lint.select, ["ALL"]);
  assert.deepEqual([...config.lint.ignore].sort(), [
    "COM812", "CPY", "incorrect-blank-line-before-class", "multi-line-summary-second-line",
    "start-process-with-no-shell", "subprocess-without-shell-equals-true", "suspicious-subprocess-import",
  ].sort());
  assert.equal(Object.hasOwn(config.lint, "per-file-ignores"), false);
  const pyright = JSON.parse(readFileSync(resolve("pyrightconfig.json"), "utf8"));
  assert.equal(pyright.typeCheckingMode, "strict");
  const lintScript = readFileSync(resolve("scripts/lint-python.mjs"), "utf8");
  assert.match(lintScript, /spawnSync\("mypy",\s*mypyArgs\(script\),\s*\{\s*stdio:\s*"inherit",\s*env\s*\}\)/);
  const expectedCodes = [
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
  assert.deepEqual(MYPY_ENABLED_ERROR_CODES, expectedCodes);
  assert.deepEqual(mypyArgs("sample.py"), [
    "--strict",
    "--warn-unreachable",
    ...expectedCodes.flatMap((code) => ["--enable-error-code", code]),
    "--cache-dir",
    "/dev/null",
    "sample.py",
  ]);
});

test("oi4t.23.451: all eight optional mypy error codes reject their scratch defect and fail the gate", (t) => {
  const bin = join(toolsRoot, ".cache/python-lint", process.platform === "win32" ? "Scripts" : "bin");
  const env = { ...process.env, PATH: [bin, process.env["PATH"]].join(delimiter) };
  const root = mkdtempSync(join(tmpdir(), "python-mypy-optional-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "pyproject.toml"), '[tool.mypy]\npython_version = "3.10"\n');

  const cases = [
    {
      code: "truthy-iterable",
      fullGateReachesMypy: true,
      source: "from collections.abc import Iterable\n\n\ndef count_flag(items: Iterable[int]) -> int:\n    if items:\n        return 1\n    return 0\n",
    },
    {
      code: "ignore-without-code",
      fullGateReachesMypy: false,
      source: 'value: int = "wrong"  # type: ignore\n',
    },
    {
      code: "unused-awaitable",
      fullGateReachesMypy: true,
      source: "from collections.abc import Awaitable\n\n\ndef make(task: Awaitable[int]) -> Awaitable[int]:\n    return task\n\n\ndef run(task: Awaitable[int]) -> None:\n    make(task)\n",
    },
    {
      code: "redundant-self",
      fullGateReachesMypy: false,
      source: "from typing_extensions import Self\n\n\nclass Box:\n    def keep(self: Self) -> Self:\n        return self\n",
    },
    {
      code: "unimported-reveal",
      fullGateReachesMypy: false,
      source: "def inspect_value(value: int) -> int:\n    reveal_type(value)\n    return value\n",
    },
    {
      code: "mutable-override",
      fullGateReachesMypy: false,
      source: "class Base:\n    value: int | str = 1\n\n\nclass Child(Base):\n    value: int = 2\n",
    },
    {
      code: "exhaustive-match",
      fullGateReachesMypy: false,
      source: 'from enum import Enum\n\n\nclass Color(Enum):\n    RED = 1\n    BLUE = 2\n\n\ndef describe(color: Color) -> str:\n    match color:\n        case Color.RED:\n            return "red"\n    return "other"\n',
    },
    {
      code: "deprecated",
      fullGateReachesMypy: false,
      source: 'from typing_extensions import deprecated\n\n\n@deprecated("use new_fn")\ndef old_fn() -> int:\n    return 1\n\n\ndef caller() -> int:\n    return old_fn()\n',
    },
  ];

  /**
   * @param {string[]} args
   * @param {string} codeToDrop
   */
  const dropSingleCode = (args, codeToDrop) => {
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === undefined) continue;
      if (arg === "--enable-error-code" && args[i + 1] === codeToDrop) {
        i += 1;
        continue;
      }
      out.push(arg);
    }
    return out;
  };

  for (const entry of cases) {
    const file = join(root, `${entry.code.replaceAll("-", "_")}.py`);
    writeFileSync(file, entry.source);
    const fullArgs = mypyArgs(file);
    const withCode = spawnSync("mypy", fullArgs, { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(withCode.status, 0, `${entry.code}: expected mypy to fail with configured mypyArgs`);
    assert.match(withCode.stdout + withCode.stderr, new RegExp(`\\[${entry.code}\\]`), `${entry.code}: expected [${entry.code}] in mypy output`);

    // Control: removing ONLY this single code lets the exact same scratch file pass mypy cleanly.
    const withoutCode = spawnSync("mypy", dropSingleCode(fullArgs, entry.code), { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    assert.equal(withoutCode.status, 0, `${entry.code}: control must pass mypy when only ${entry.code} is removed: ${withoutCode.stdout}${withoutCode.stderr}`);
  }

  // End-to-end gate proof: every scratch defect fails the full lint-python gate, and defects that pass
  // directiveScan, Ruff, and Pyright fail specifically at mypy with [<code>].
  const f = fixture(t);
  f.write("plain.py", "value: int = 1\n");
  f.track("plain.py");
  for (const entry of cases) {
    f.write("plain.py", entry.source);
    const gateResult = f.run();
    assert.notEqual(gateResult.status, 0, `${entry.code}: expected full lint-python gate to reject scratch defect`);
    if (entry.fullGateReachesMypy) {
      assert.match(gateResult.stdout + gateResult.stderr, new RegExp(`\\[${entry.code}\\]`), `${entry.code}: expected [${entry.code}] from full lint-python gate`);
    }
  }
});

test("the repository Ruff policy enables PT, Q, INP, and non-conflicting COM findings", (t) => {
  const root = mkdtempSync(join(tmpdir(), "python-ruff-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "sample.py");
  writeFileSync(file, "import unittest\n\nclass TestExample(unittest.TestCase):\n    def test_equal(self):\n        self.assertEqual('ok', 'ok')\n\nvalues = (1, 2, 3,)\n");
  const bin = join(toolsRoot, ".cache/python-lint", process.platform === "win32" ? "Scripts" : "bin");
  const env = { ...process.env, PATH: [bin, process.env["PATH"]].join(delimiter) };
  const result = spawnSync("ruff", ["check", "--config", resolve("ruff.toml"), "--no-cache", "--output-format", "json", file], { encoding: "utf8", env });
  assert.equal(result.status, 1, result.stderr);
  /** @type {{ code: string }[]} */
  const findings = JSON.parse(result.stdout);
  for (const code of ["PT009", "Q000", "INP001", "COM819"]) {
    assert.ok(findings.some((finding) => finding.code === code), `${code} must be enabled`);
  }
});

test("Python gate discovers new tracked extensionless scripts and fails on a finding", (t) => {
  const f = fixture(t);
  f.write("plain.py", "value: int = 1\n");
  f.write("shell-helper", "#!/bin/sh # python3 is mentioned, not executed\nexit 0\n");
  chmodSync(join(f.root, "shell-helper"), 0o755);
  f.track("plain.py", "shell-helper");
  let result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /checking 1 tracked Python files/);
  f.write("new launcher", "#!/usr/bin/env -S python3 -I\nvalue: int = 2\n");
  chmodSync(join(f.root, "new launcher"), 0o755);
  f.track("new launcher");
  result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /checking 2 tracked Python files/);
  f.write("new launcher", '#!/usr/bin/env -S "python3" -I\nvalue: int = 2\n');
  result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /checking 2 tracked Python files/);
  f.write("new launcher", "#!/usr/bin/env -S PYTHONUTF8=1 python3 -I\nvalue: int = 2\n");
  result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /checking 2 tracked Python files/);
  f.write("new launcher", "#!/usr/bin/python3\nvalue: int = 2\n");
  result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /checking 2 tracked Python files/);
  f.write("new launcher", "#!/usr/bin/env -S python3 -I\nimport os\n\nvalue: int = 2\n");
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /unused-import|imported but unused|F401/);
  f.write("new launcher", "#!/usr/bin/env -S python3 -I\nvalue:int=2\n");
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /would be reformatted/);
  f.write("new launcher", '#!/usr/bin/env -S python3 -I\nvalue: int = "wrong"\n');
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /error:.*(?:assign|type)/i);
  // These independent defects make each type checker necessary, with no executable shims.
  f.write("new launcher", "#!/usr/bin/env python3\ndef check(value: str) -> bool:\n    return isinstance(value, str)\n");
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /reportUnnecessaryIsInstance/);
  f.write("new launcher", "#!/usr/bin/env python3\nimport json\n\n\ndef parse() -> str:\n    return json.loads('\"ok\"')\n");
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /no-any-return/);
  f.write("new launcher", "#!/usr/bin/env python3\ndef dead() -> int:\n    return 1\n    return 2\n");
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /Statement is unreachable.*\[unreachable\]/);
  f.write("new launcher", "#!/usr/bin/env python3\nfrom pathlib import Path\n\n\ndef label(node: Path) -> Path:\n    return node or Path()\n");
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /\[truthy-bool\]/);
  f.write("new launcher", '#!/usr/bin/env -S python3 -I\nvalue: int = "wrong"  # type: ignore[assignment]\n');
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /suppression/i);
  f.write("new launcher", '#!/usr/bin/env -S python3 -I\nvalue: str = "# type: ignore[assignment]"\n');
  result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  f.write("new launcher", "#!/usr/bin/env -S python3 -I\n# pyright: strict\nvalue: int = 2\n");
  result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const directive of ["# noqa: F401", "# pyright: reportAssignmentType=none", "# mypy: disable-error-code=assignment", "# fmt: off", "# isort: skip_file"]) {
    f.write("new launcher", `#!/usr/bin/env -S python3 -I\n${directive}\nvalue: int = 2\n`);
    result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /suppression/i);
  }
});

test("Python gate fails closed when there are no tracked Python files", (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no tracked Python scripts found/);
});

test("Python lint bootstrap fails closed with its setup command when Python is missing", (t) => {
  const f = fixture(t);
  const wrapper = join(toolsRoot, "scripts/run-python-lint.mjs");
  const result = spawnSync(process.execPath, [wrapper], { cwd: f.root, env: { ...process.env, PATH: f.root }, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /node scripts\/run-python-lint\.mjs --setup/);
});

test("Python lint selects a supported version when unsupported python3 is first", (t) => {
  const root = mkdtempSync(join(tmpdir(), "python-version-choice-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".cache"));
  mkdirSync(join(root, "path-bin"));
  for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  copyFileSync(resolve("pyproject.toml"), join(root, "pyproject.toml"));
  cpSync(join(toolsRoot, ".cache/python-lint-wheels"), join(root, ".cache/python-lint-wheels"), { recursive: true });
  const wheelhouse = join(root, ".cache/python-lint-wheels");
  const wheelFingerprint = () => readdirSync(wheelhouse).sort().map((name) => [name, createHash("sha256").update(readFileSync(join(wheelhouse, name))).digest("hex")]);
  const wheelsBefore = wheelFingerprint();
  const fake = join(root, "path-bin/python3");
  writeFileSync(fake, '#!/bin/sh\ncase "$*" in *sys.version_info*) printf "cpython 3.15\\n"; exit 0;; esac\nexit 71\n', { mode: 0o755 });
  const wrapper = join(root, "scripts/run-python-lint.mjs");
  const env = { ...process.env, PATH: join(root, "path-bin"), HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "", no_proxy: "" };
  const python = realpathSync(join(toolsRoot, ".cache/python-lint/bin/python"));
  const versionMatch = /^version\s*=\s*(3\.\d+)\./m.exec(readFileSync(join(toolsRoot, ".cache/python-lint/pyvenv.cfg"), "utf8"));
  assert.ok(versionMatch, "expected the prepared environment to record its Python version");
  const version = versionMatch[1];
  assert.ok(version, "expected the prepared environment to record its Python minor version");
  symlinkSync(python, join(root, `path-bin/python${version}`));
  const supported = spawnSync(process.execPath, [wrapper, "--setup"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  assert.equal(supported.status, 0, supported.stdout + supported.stderr);
  const venvPython = join(root, ".cache/python-lint/bin/python");
  rmSync(venvPython);
  copyFileSync(fake, venvPython);
  writeFileSync(join(root, ".cache/python-lint/stale-marker"), "unsupported venv");
  const ordinary = spawnSync(process.execPath, [wrapper], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  assert.notEqual(ordinary.status, 0);
  assert.ok(existsSync(join(root, ".cache/python-lint/stale-marker")), "ordinary lint must not rebuild the venv");
  assert.match(ordinary.stderr, /node scripts\/run-python-lint\.mjs --setup/);
  const repaired = spawnSync(process.execPath, [wrapper, "--setup"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  assert.deepEqual(wheelFingerprint(), wheelsBefore, "venv recovery must preserve every cached wheel byte");
  assert.equal(existsSync(join(root, ".cache/python-lint/stale-marker")), false);
  assert.match(readFileSync(join(root, ".cache/python-lint/pyvenv.cfg"), "utf8"), new RegExp(`^version\\s*=\\s*${version.replaceAll(".", "\\.")}\\.`, "m"));
  const savedPython = join(root, ".cache/python-lint/bin/python.saved");
  renameSync(venvPython, savedPython);
  writeFileSync(venvPython, "#!/bin/sh\nexit 71\n", { mode: 0o755 });
  writeFileSync(join(root, ".cache/python-lint/uninspectable-marker"), "keep");
  const broken = spawnSync(process.execPath, [wrapper, "--setup"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /Cannot inspect \.cache\/python-lint; remove it and run node scripts\/run-python-lint\.mjs --setup/);
  assert.ok(existsSync(join(root, ".cache/python-lint/uninspectable-marker")));
  rmSync(venvPython);
  renameSync(savedPython, venvPython);
  rmSync(join(root, ".cache/python-lint/uninspectable-marker"));
  rmSync(fake);
  rmSync(join(root, `path-bin/python${version}`));
  symlinkSync(python, fake);
  const plain = spawnSync(process.execPath, [wrapper, "--setup"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  rmSync(fake);
  writeFileSync(fake, '#!/bin/sh\ncase "$*" in *sys.version_info*) printf "cpython 3.15\\n"; exit 0;; esac\nexit 71\n', { mode: 0o755 });
  symlinkSync(fake, join(root, `path-bin/python${version}`));
  for (const reported of ["cpython 3.10", "cpython 3.15", "pypy 3.12"]) {
    writeFileSync(fake, `#!/bin/sh\ncase "$*" in *sys.version_info*) printf '${reported}\\n'; exit 0;; esac\nexit 71\n`);
    const unsupported = spawnSync(process.execPath, [wrapper, "--setup"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
    assert.notEqual(unsupported.status, 0, reported);
    assert.match(unsupported.stderr, /Python 3\.11.*3\.14/);
    assert.match(unsupported.stderr, /PATH/);
  }
});

test("Python lint refuses symlinked cache paths without touching their targets", (t) => {
  for (const link of [".cache", ".cache/python-lint"]) {
    const root = mkdtempSync(join(tmpdir(), "python-env-symlink-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "scripts"));
    if (link !== ".cache") mkdirSync(join(root, ".cache"));
    mkdirSync(join(root, "external"));
    for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
    writeFileSync(join(root, "external/sentinel"), "keep");
    symlinkSync(join(root, "external"), join(root, link));
    const result = spawnSync(process.execPath, [join(root, "scripts/run-python-lint.mjs"), "--setup"], { cwd: root, encoding: "utf8" });
    assert.notEqual(result.status, 0, link);
    assert.deepEqual(readdirSync(join(root, "external")), ["sentinel"]);
    assert.equal(readFileSync(join(root, "external/sentinel"), "utf8"), "keep");
    assert.match(result.stderr, /refusing symlinked/);
  }
});

const forbiddenVariables = [
  "PYTHONPATH", "PYTHONHOME", "PYTHONUSERBASE", "PYTHONSTARTUP", "PYTHONSAFEPATH",
  "PYRIGHT_PYTHON_CACHE_DIR", "PYRIGHT_PYTHON_DEBUG", "PYRIGHT_PYTHON_ENV_DIR",
  "PYRIGHT_PYTHON_FORCE_VERSION", "PYRIGHT_PYTHON_GLOBAL_NODE",
  "PYRIGHT_PYTHON_NODEJS_WHEEL", "PYRIGHT_PYTHON_NODE_VERSION", "PYRIGHT_PYTHON_PYLANCE_VERSION",
  "PYRIGHT_PYTHON_USE_BUNDLED_PYRIGHT", "PYRIGHT_PYTHON_VERBOSE", "PYRIGHT_TMPDIR",
  "MYPYPATH", "MYPY_ALT_LIB_PATH", "MYPY_CACHE_DIR", "MYPY_CONFIG_FILE_DIR",
  "MYPY_FORCE_COLOR", "MYPY_FORCE_TERMINAL_WIDTH", "MYPY_NUM_WORKERS", "MYPY_TEST_PREFIX", "MYPYC_NATIVE_INT_NAMES",
  "RUFF_CACHE_DIR", "RUFF_NO_CACHE", "RUFF_OUTPUT_FORMAT", "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL",
  "NODE_OPTIONS", "NODE_PATH", "NPM_CONFIG_REGISTRY", "npm_config_registry", "GIT_INDEX_FILE",
];
for (const name of forbiddenVariables) test(`Python lint strips ${name}`, () => {
  const env = pythonLintEnvironment({ [name]: "untrusted" });
  assert.equal(env[name], undefined);
});

test("Python lint disables only Pyright's wrapper update check", () => {
  const env = pythonLintEnvironment({ PYRIGHT_PYTHON_IGNORE_WARNINGS: "0" });
  assert.equal(env.PYRIGHT_PYTHON_IGNORE_WARNINGS, "1");
});

test("Python lint still fails on Pyright diagnostic warnings", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "pyrightconfig.json"), JSON.stringify({
    typeCheckingMode: "strict", pythonVersion: "3.9", include: ["plain.py"], reportUnnecessaryIsInstance: "warning",
  }));
  f.write("plain.py", "def check(value: str) -> bool:\n    return isinstance(value, str)\n");
  f.track("plain.py");
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /warning:.*reportUnnecessaryIsInstance/i);
});

test("Python lint ignores a foreign mypy module and a forced Pyright version", (t) => {
  const f = fixture(t);
  const poison = join(f.root, "poison");
  mkdirSync(join(poison, "mypy"), { recursive: true });
  const marker = join(poison, "ran");
  writeFileSync(join(poison, "mypy", "__init__.py"), "");
  writeFileSync(join(poison, "mypy", "__main__.py"), `from pathlib import Path\nPath(${JSON.stringify(marker)}).touch()\n`);
  f.write("plain.py", "import json\n\n\ndef parse() -> str:\n    return json.loads('\"ok\"')\n");
  f.track("plain.py");
  let result = f.run({ ...process.env, PYTHONPATH: poison });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /no-any-return/);
  assert.equal(existsSync(marker), false);
  const poisonBin = join(f.root, "poison-bin");
  mkdirSync(poisonBin);
  for (const name of ["ruff", "pyright", "mypy"]) {
    writeFileSync(join(poisonBin, name), `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
  }
  result = f.run({ ...process.env, PATH: `${poisonBin}:/usr/bin:/bin` });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /no-any-return/);
  assert.equal(existsSync(marker), false);
  f.write("plain.py", "value: int = 1\n");
  result = f.run({ ...process.env, PYRIGHT_PYTHON_FORCE_VERSION: "0.0.0" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "PIP_CONFIG_FILE", "VIRTUAL_ENV", "PATH", "PYTHONNOUSERSITE", "PYTHONDONTWRITEBYTECODE"]) test(`Python lint controls ${name}`, () => {
  const env = pythonLintEnvironment({ [name]: "untrusted" });
  assert.notEqual(env[name], "untrusted");
  assert.ok(env[name]);
});


test("hash-locked setup repairs a modified executable and refuses altered hashes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "python-locked-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  const config = readFileSync(resolve("pyproject.toml"), "utf8");
  writeFileSync(join(root, "pyproject.toml"), config);
  mkdirSync(join(root, ".cache"));
  cpSync(join(toolsRoot, ".cache/python-lint-wheels"), join(root, ".cache/python-lint-wheels"), { recursive: true });
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
  assert.ok(python, "Python 3.11+ is required for the setup fixture");
  const pathBin = join(root, "path-bin");
  mkdirSync(pathBin);
  symlinkSync(python, join(pathBin, "python3"));
  const run = (args = ["--setup"]) => spawnSync(process.execPath, [join(root, "scripts/run-python-lint.mjs"), ...args], { cwd: root, env: { ...process.env, PATH: `${pathBin}:/usr/bin:/bin` }, encoding: "utf8", timeout: 180_000 });
  let result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const ruff = join(root, ".cache/python-lint/bin/ruff");
  const stale = String.raw`
import base64, csv, hashlib, importlib.metadata as metadata
package = metadata.distribution("ruff")
files = list(package.files or [])
meta = next(item for item in files if str(item).endswith(".dist-info/METADATA"))
record = next(item for item in files if str(item).endswith(".dist-info/RECORD"))
meta_path = package.locate_file(meta)
changed = meta_path.read_bytes().replace(b"Version: 0.17.1\n", b"Version: 0.17.0\n")
meta_path.write_bytes(changed)
record_path = package.locate_file(record)
with record_path.open(newline="", encoding="utf-8") as source:
    rows = list(csv.reader(source))
for row in rows:
    if row[0] == str(meta):
        row[1] = "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(changed).digest()).decode().rstrip("=")
        row[2] = str(len(changed))
with record_path.open("w", newline="", encoding="utf-8") as output:
    csv.writer(output).writerows(rows)
`;
  const fixtureEnv = { ...process.env, PATH: `${join(root, ".cache/python-lint/bin")}:/usr/bin:/bin` };
  const mutate = spawnSync("python3", ["-I", "-c", stale], { encoding: "utf8", env: fixtureEnv });
  assert.equal(mutate.status, 0, mutate.stdout + mutate.stderr);
  result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /ruff-0\.17\.1/);
  writeFileSync(ruff, "#!/bin/sh\necho poisoned\n", { mode: 0o755 });
  result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const version = spawnSync("ruff", ["--version"], { encoding: "utf8", env: fixtureEnv });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /ruff 0\.17\.1/);
  const altered = config.replace(/"[a-f0-9]{64}"/g, '"' + "0".repeat(64) + '"');
  assert.notEqual(altered, config);
  writeFileSync(join(root, "pyproject.toml"), altered);
  result = run([]);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /lock changed/i);
});

test("a changed lock cannot make the test suite refresh its checkout wheel cache", (t) => {
  const root = mkdtempSync(join(tmpdir(), "python-test-isolation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".cache"));
  for (const name of ["lint-python.test.mjs", "lint-python.mjs", "python-lint-env.mjs", "run-python-lint.mjs", "hermetic-fixture-git-env.mjs"]) {
    copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  }
  const config = readFileSync(resolve("pyproject.toml"), "utf8");
  const changed = config.replace(/("[a-f0-9]{64}")/, "$1, $1");
  assert.notEqual(changed, config);
  writeFileSync(join(root, "pyproject.toml"), changed);
  const cache = join(root, ".cache/python-lint-wheels");
  cpSync(checkoutWheels, cache, { recursive: true });
  const fingerprint = () => readdirSync(cache).sort().map((name) => [name, createHash("sha256").update(readFileSync(join(cache, name))).digest("hex")]);
  const before = fingerprint();
  // A local index lets the old, unsafe test refresh successfully: no public network is used.
  const index = join(root, "index");
  mkdirSync(index);
  for (const wheel of readdirSync(cache).filter((name) => name.endsWith(".whl"))) {
    const directory = join(index, (wheel.split("-")[0] ?? "").replace(/[-_.]+/g, "-").toLowerCase());
    mkdirSync(directory, { recursive: true });
    appendFileSync(join(directory, "index.html"), `<a href="${pathToFileURL(join(cache, wheel)).href}">${wheel}</a>\n`);
  }
  const provider = join(root, "scripts/python-lint-env.mjs");
  const original = readFileSync(provider, "utf8");
  const local = original.replace("https://pypi.org/simple", pathToFileURL(index + "/").href);
  assert.notEqual(local, original);
  writeFileSync(provider, local);
  const childEnv = { ...process.env };
  delete childEnv["NODE_TEST_CONTEXT"];
  const result = spawnSync(process.execPath, ["--test", "--test-name-pattern=a primed checkout supplies", "scripts/lint-python.test.mjs"],
    { cwd: root, env: childEnv, encoding: "utf8", timeout: 240_000 });
  assert.notEqual(result.status, 0, `a stale lock must be refused: ${result.stdout}${result.stderr}`);
  assert.match(result.stdout + result.stderr, /lock changed/i);
  assert.deepEqual(fingerprint(), before, "a test run must not modify the checkout wheel cache");
});

test("ordinary Python installs use only the verified offline wheelhouse", (t) => {
  const root = mkdtempSync(join(tmpdir(), "python-offline-commands-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".cache"));
  for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  copyFileSync(resolve("pyproject.toml"), join(root, "pyproject.toml"));
  const cache = join(root, ".cache/python-lint-wheels");
  cpSync(join(toolsRoot, ".cache/python-lint-wheels"), cache, { recursive: true });
  const calls = join(root, "pip-calls.jsonl");
  const probe = String.raw`
original_run = subprocess.run
def recording_run(args, *positional, **kwargs):
    if "-m" in args and "pip" in args:
        if "download" in args:
            raise RuntimeError("ordinary lint must not download")
        if "install" in args:
            if "--no-index" not in args or "--find-links" not in args:
                raise RuntimeError("ordinary pip install must use --no-index and --find-links")
            if pathlib.Path(args[args.index("--find-links") + 1]) != wheelhouse:
                raise RuntimeError("ordinary pip install must use the verified wheelhouse")
            with pathlib.Path(PIP_CALLS_PATH).open("a", encoding="utf-8") as log:
                log.write(json.dumps(args) + "\n")
    return original_run(args, *positional, **kwargs)
subprocess.run = recording_run
`;
  const provider = join(root, "scripts/python-lint-env.mjs");
  const original = readFileSync(provider, "utf8");
  const injection = 'with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", suffix=".txt", dir=env) as locked:';
  assert.ok(original.includes(injection));
  writeFileSync(provider, original.replace(injection, `PIP_CALLS_PATH = ${JSON.stringify(calls)}\n${probe}\n${injection}`));
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", 'import { preparePythonLint } from "./scripts/python-lint-env.mjs"; preparePythonLint();'],
    { cwd: root, encoding: "utf8", timeout: 180_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const observed = readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(observed.length >= 2, "expected the wheel check and installation");
  assert.ok(observed.some((args) => args.includes("--dry-run")));
  assert.ok(observed.some((args) => !args.includes("--dry-run")));
});

test("an ordinary run refuses an empty cache without fetching", (t) => {
  const root = mkdtempSync(join(tmpdir(), "python-empty-wheel-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  copyFileSync(resolve("pyproject.toml"), join(root, "pyproject.toml"));
  const index = join(root, "index");
  mkdirSync(index);
  const wheels = join(toolsRoot, ".cache/python-lint-wheels");
  for (const wheel of readdirSync(wheels).filter((name) => name.endsWith(".whl"))) {
    const directory = join(index, (wheel.split("-")[0] ?? "").replace(/[-_.]+/g, "-").toLowerCase());
    mkdirSync(directory, { recursive: true });
    appendFileSync(join(directory, "index.html"), `<a href="${pathToFileURL(join(wheels, wheel)).href}">${wheel}</a>\n`);
  }
  const provider = join(root, "scripts/python-lint-env.mjs");
  const original = readFileSync(provider, "utf8");
  const local = original.replace("https://pypi.org/simple", pathToFileURL(index + "/").href);
  assert.notEqual(local, original);
  writeFileSync(provider, local);
  const result = spawnSync(process.execPath, [join(root, "scripts/run-python-lint.mjs")], { cwd: root, encoding: "utf8", timeout: 180_000 });
  assert.equal(existsSync(join(root, ".cache/python-lint-wheels")), false, "an ordinary run must not populate the wheel cache");
  assert.notEqual(result.status, 0, "an ordinary empty-cache run must refuse before fetching");
  assert.match(result.stderr, /node scripts\/run-python-lint\.mjs --setup/);
});

test("a primed checkout supplies hash-locked wheels to a fresh offline setup", (t) => {
  const wheelhouse = join(toolsRoot, ".cache/python-lint-wheels");
  assert.ok(existsSync(wheelhouse), "setup must retain the verified wheel cache for offline reuse");
  const root = mkdtempSync(join(tmpdir(), "python-offline-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".cache"));
  for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  copyFileSync(resolve("pyproject.toml"), join(root, "pyproject.toml"));
  cpSync(wheelhouse, join(root, ".cache/python-lint-wheels"), { recursive: true });
  const env = { ...process.env, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "", no_proxy: "" };
  const run = () => spawnSync(process.execPath, [join(root, "scripts/run-python-lint.mjs"), "--setup"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  const offline = run();
  assert.equal(offline.status, 0, offline.stdout + offline.stderr);
  const cachedWheels = join(root, ".cache/python-lint-wheels");
  const wheel = readdirSync(cachedWheels).find((name) => name.endsWith(".whl"));
  assert.ok(wheel, "expected a cached wheel");
  appendFileSync(join(cachedWheels, wheel), "corrupt");
  const corrupted = run();
  assert.notEqual(corrupted.status, 0);
  assert.match(corrupted.stderr, /^Python lint wheel cache .*do not match the hashes.*\.cache\/python-lint-wheels.*run node scripts\/run-python-lint\.mjs --setup$/m);
  rmSync(join(root, ".cache/python-lint"), { recursive: true, force: true });
  rmSync(join(root, ".cache/python-lint-wheels"), { recursive: true, force: true });
  const empty = run();
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /node scripts\/run-python-lint\.mjs --setup/);
});

test("a changed wheel lock requires explicit setup and failed refresh preserves the cache", (t) => {
  const root = mkdtempSync(join(tmpdir(), "python-wheel-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".cache"));
  for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  const config = readFileSync(resolve("pyproject.toml"), "utf8");
  const configFile = join(root, "pyproject.toml");
  writeFileSync(configFile, config);
  cpSync(join(toolsRoot, ".cache/python-lint-wheels"), join(root, ".cache/python-lint-wheels"), { recursive: true });
  const env = { ...process.env, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "", no_proxy: "" };
  /** @param {string[]} [args] */
  const run = (args = []) => spawnSync(process.execPath, [join(root, "scripts/run-python-lint.mjs"), ...args], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  let result = run(["--setup"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const changed = config.replace(/("[a-f0-9]{64}")/, "$1, $1");
  assert.notEqual(changed, config);
  writeFileSync(configFile, changed);
  result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /lock changed/i);
  assert.match(result.stderr, /node scripts\/run-python-lint\.mjs --setup/);

  const cache = join(root, ".cache/python-lint-wheels");
  const fingerprint = () => readdirSync(cache).sort().map((name) => [name, createHash("sha256").update(readFileSync(join(cache, name))).digest("hex")]);
  const before = fingerprint();
  const index = join(root, "index");
  mkdirSync(index);
  for (const wheel of readdirSync(cache).filter((name) => name.endsWith(".whl"))) {
    const project = (wheel.split("-")[0] ?? "").replace(/[-_.]+/g, "-").toLowerCase();
    const directory = join(index, project);
    mkdirSync(directory, { recursive: true });
    const link = pathToFileURL(join(cache, wheel)).href;
    appendFileSync(join(directory, "index.html"), `<a href="${link}">${wheel}</a>\n`);
  }
  const provider = join(root, "scripts/python-lint-env.mjs");
  const original = readFileSync(provider, "utf8");
  const endpoint = pathToFileURL(index + "/").href;
  const local = original.replace("https://pypi.org/simple", endpoint);
  assert.notEqual(local, original);
  const injection = '            if not check_wheels(fresh):';
  assert.ok(local.includes(injection));
  writeFileSync(provider, local.replace(injection, '            raise RuntimeError("injected refresh failure after download")\n' + injection));
  result = run(["--setup"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /injected refresh failure after download/);
  assert.deepEqual(fingerprint(), before, "failed refresh must preserve every cached byte");
  result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /lock changed/i);

  // Fail after the old wheelhouse was moved aside, at the new-cache rename.
  const swap = "                os.replace(fresh, wheelhouse)";
  assert.ok(local.includes(swap));
  writeFileSync(provider, local.replace(swap, '                raise OSError("injected wheelhouse swap failure")'));
  result = run(["--setup"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /injected wheelhouse swap failure/);
  assert.deepEqual(fingerprint(), before, "a failed swap must restore every cached byte");
  result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /lock changed/i);

  writeFileSync(provider, local);
  result = run(["--setup"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.notDeepEqual(fingerprint(), before, "successful refresh must record the new lock");
  // A matching cache must never reach even an unreachable package index.
  writeFileSync(provider, original.replace("https://pypi.org/simple", "http://127.0.0.1:9/simple"));
  result = run(["--setup"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
/**
 * @param {TestContext} t
 * @param {{ createVenv?: boolean }} [options]
 */
function staleProbeFixture(t, { createVenv = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "python-stale-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".cache"), { recursive: true });
  if (createVenv) mkdirSync(join(root, ".cache/python-lint/bin"), { recursive: true });
  for (const name of ["python-lint-env.mjs", "run-python-lint.mjs"]) copyFileSync(resolve("scripts", name), join(root, "scripts", name));
  copyFileSync(resolve("pyproject.toml"), join(root, "pyproject.toml"));
  cpSync(join(toolsRoot, ".cache/python-lint-wheels"), join(root, ".cache/python-lint-wheels"), { recursive: true });
  return {
    root,
    python: join(root, ".cache/python-lint/bin/python"),
    /**
     * @param {string[]} [args]
     * @param {Record<string, string>} [extraEnv]
     */
    run: (args = [], extraEnv = {}) => spawnSync(process.execPath, [join(root, "scripts/run-python-lint.mjs"), ...args], {
      cwd: root, env: { ...process.env, ...extraEnv }, encoding: "utf8", timeout: 30_000,
    }),
  };
}

test("Python lint refuses an existing non-CPython interpreter", (t) => {
  const f = staleProbeFixture(t);
  writeFileSync(f.python, "#!/bin/sh\nprintf 'pypy 3.12\\n'\n", { mode: 0o755 });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Python lint environment uses unsupported Python/);
});

test("Python lint refuses a venv interpreter that cannot be executed", (t) => {
  const f = staleProbeFixture(t);
  writeFileSync(f.python, "not an executable format\n", { mode: 0o755 });
  const result = f.run(["--setup"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot inspect \.cache\/python-lint/);
});

test("Python lint times out when a venv interpreter never answers", (t) => {
  const f = staleProbeFixture(t);
  const node = `'${process.execPath.replaceAll("'", "'\\''")}'`;
  writeFileSync(f.python, `#!/bin/sh\ncase "$*" in *sys.version_info*) exec ${node} -e 'setTimeout(() => console.log("cpython 3.12"), 12000)' ;; esac\nexit 0\n`, { mode: 0o755 });
  const result = f.run(["--setup"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot inspect \.cache\/python-lint/);
});

test("Python lint's rebuild refuses a symlink after the JS check", (t) => {
  const f = staleProbeFixture(t, { createVenv: false });
  const link = join(f.root, ".cache/python-lint");
  const external = join(f.root, "external");
  mkdirSync(join(external, "bin"), { recursive: true });
  writeFileSync(join(external, "sentinel"), "keep");
  writeFileSync(join(external, "bin/python"), "#!/bin/sh\nprintf 'cpython 3.15\\n'\n", { mode: 0o755 });
  symlinkSync(external, link);
  const preload = join(f.root, "hide-link.cjs");
  writeFileSync(preload, `const fs = require('node:fs');
const original = fs.lstatSync;
fs.lstatSync = function (p, ...args) {
  if (String(p) === process.env.TEST_HIDDEN_LINK) return { isSymbolicLink: () => false };
  return original.call(this, p, ...args);
};
require('node:module').syncBuiltinESMExports();\n`);
  const result = f.run(["--setup"], { NODE_OPTIONS: `--require=${preload}`, TEST_HIDDEN_LINK: link });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to rebuild a symlinked \.cache\/python-lint environment/);
  assert.equal(readFileSync(join(external, "sentinel"), "utf8"), "keep");
});
