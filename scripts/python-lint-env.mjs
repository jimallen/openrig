import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(root, ".cache", "python-lint");
const bin = join(envPath, process.platform === "win32" ? "Scripts" : "bin");
// The pinned PyYAML wheel lock covers these CPython minors; 3.15 has no wheel.
// Literal executable names also keep the subprocess inventory bounded and auditable.
/**
 * @import { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process"
 * @typedef {(args: string[], options: SpawnSyncOptions) => SpawnSyncReturns<string | Buffer>} PythonRunner
 * @typedef {{ minor: number, run: PythonRunner }} VersionedPython
 * @typedef {{ [key: string]: string, HOME: string, XDG_CONFIG_HOME: string, XDG_CACHE_HOME: string, PIP_CONFIG_FILE: string, PYTHONNOUSERSITE: string, PYTHONDONTWRITEBYTECODE: string, PYRIGHT_PYTHON_IGNORE_WARNINGS: string, VIRTUAL_ENV: string, PATH: string }} PythonLintEnv
 */
/** @type {VersionedPython[]} */
const versionedPythons = [
  { minor: 11, run: (args, options) => spawnSync("python3.11", args, options) },
  { minor: 12, run: (args, options) => spawnSync("python3.12", args, options) },
  { minor: 13, run: (args, options) => spawnSync("python3.13", args, options) },
  { minor: 14, run: (args, options) => spawnSync("python3.14", args, options) },
];
/** @type {PythonRunner} */
const unversionedPython = (args, options) => spawnSync("python3", args, options);

// Tool-specific settings and user configuration cannot choose a different checker or suppress diagnostics.
/**
 * @param {NodeJS.ProcessEnv} [source]
 * @returns {PythonLintEnv}
 */
export function pythonLintEnvironment(source = process.env) {
  /** @type {Record<string, string>} */
  const inherited = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(?:PYTHON|PYRIGHT_|MYPY|RUFF_|PIP_|NODE_|NPM_CONFIG_|npm_config_|CONDA_|VIRTUAL_ENV|XDG_|GIT_)/i.test(key) || key === "HOME") continue;
    if (value === undefined) continue;
    inherited[key] = value;
  }
  return {
    ...inherited,
    HOME: join(envPath, "home"),
    XDG_CONFIG_HOME: join(envPath, "config"),
    XDG_CACHE_HOME: join(envPath, "cache"),
    PIP_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null",
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    // The Python wrapper's version-notice check calls PyPI; checker diagnostics remain enabled.
    PYRIGHT_PYTHON_IGNORE_WARNINGS: "1",
    VIRTUAL_ENV: envPath,
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
  };
}

const setup = String.raw`
import hashlib, json, os, pathlib, re, shutil, subprocess, sys, tempfile, tomllib, venv
root = pathlib.Path(sys.argv[1])
config = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
groups = config["dependency-groups"]
lock = config["tool"]["openrig-python-lint"]["lock"]
direct = groups["dev"] + groups["lint"]
if not direct or any(item not in lock for item in direct):
    raise SystemExit("Python lint dependency groups do not match the hash lock")
if not lock or any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9][A-Za-z0-9._+-]*", item) or not hashes or any(len(h) != 64 or any(c not in "0123456789abcdef" for c in h) for h in hashes) for item, hashes in lock.items()):
    raise SystemExit("Python lint lock must contain pinned requirements with SHA-256 hashes")
normalized = [re.sub(r"[-_.]+", "-", item.split("==", 1)[0]).lower() for item in lock]
if len(normalized) != len(set(normalized)):
    raise SystemExit("Python lint lock has duplicate distribution names")
# Never provision or refresh a wheelhouse during an ordinary check.
lock_digest = hashlib.sha256(json.dumps(lock, sort_keys=True).encode("utf-8")).hexdigest()
wheelhouse = root / ".cache" / "python-lint-wheels"
wheel_stamp = wheelhouse / ".openrig-lock-sha256"
cached_lock = wheel_stamp.read_text(encoding="utf-8") if wheel_stamp.is_file() else None
explicit_setup = sys.argv[2] == "setup"
lock_changed = cached_lock is not None and cached_lock != lock_digest
if cached_lock is None and not explicit_setup:
    raise SystemExit("Python lint wheel cache is missing; run node scripts/run-python-lint.mjs --setup")
if lock_changed and not explicit_setup:
    raise SystemExit("Python lint lock changed; run node scripts/run-python-lint.mjs --setup")
env = root / ".cache" / "python-lint"
python = env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
supported_minors = {int(minor) for minor in sys.argv[3].split(",")}
if python.exists():
    try:
        probe = subprocess.run([str(python), "-I", "-B", "-c", 'import sys; print(f"{sys.implementation.name} {sys.version_info.major}.{sys.version_info.minor}")'], capture_output=True, text=True, timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise SystemExit("Cannot inspect .cache/python-lint; remove it and run node scripts/run-python-lint.mjs --setup")
    observed = re.fullmatch(r"([A-Za-z0-9_]+) (\d+)\.(\d+)\s*", probe.stdout)
    if probe.returncode != 0 or observed is None:
        raise SystemExit("Cannot inspect .cache/python-lint; remove it and run node scripts/run-python-lint.mjs --setup")
    if observed.group(1) != "cpython" or int(observed.group(2)) != 3 or int(observed.group(3)) not in supported_minors:
        if not explicit_setup:
            raise SystemExit("Python lint environment uses unsupported Python; run node scripts/run-python-lint.mjs --setup")
        if env.is_symlink() or env.parent.is_symlink():
            raise SystemExit("Refusing to rebuild a symlinked .cache/python-lint environment")
        shutil.rmtree(env)
        venv.create(env, with_pip=True)
        for directory in ("home", "config", "cache"):
            (env / directory).mkdir(exist_ok=True)
else:
    venv.create(env, with_pip=True)
check = """
import base64, hashlib, importlib.metadata as metadata, pathlib, sys
try:
    for requirement in sys.argv[1:]:
        name, version = requirement.split("==", 1)
        dist = metadata.distribution(name)
        if dist.version != version or dist.files is None:
            sys.exit(1)
        for entry in dist.files:
            if entry.hash is None:
                continue
            if entry.hash.mode != "sha256":
                sys.exit(1)
            path = pathlib.Path(dist.locate_file(entry))
            digest = base64.urlsafe_b64encode(hashlib.sha256(path.read_bytes()).digest()).decode().rstrip("=")
            if digest != entry.hash.value:
                sys.exit(1)
except (metadata.PackageNotFoundError, OSError):
    sys.exit(1)
"""
def verified():
    return subprocess.run([str(python), "-I", "-B", "-c", check, *lock], check=False).returncode == 0
executables = [python.parent / (name + (".exe" if sys.platform == "win32" else "")) for name in ("ruff", "pyright", "mypy")]
stamp = env / ".openrig-lock-sha256"
installed_lock = stamp.read_text(encoding="utf-8") if stamp.is_file() else ""
requirements = "\n".join(requirement + " " + " ".join("--hash=sha256:" + digest for digest in hashes) for requirement, hashes in lock.items()) + "\n"
with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", suffix=".txt", dir=env) as locked:
    locked.write(requirements)
    locked.flush()
    common = [str(python), "-I", "-B", "-m", "pip", "--isolated"]
    def offline_args(directory):
        return ["--no-index", "--find-links", str(directory), "--only-binary=:all:", "--require-hashes", "-r", locked.name]
    def check_wheels(directory):
        return subprocess.run(common + ["install", "--dry-run", "--ignore-installed", "--disable-pip-version-check", *offline_args(directory)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode == 0
    def install_if_needed(directory):
        if installed_lock != lock_digest or not verified() or not all(path.is_file() for path in executables):
            subprocess.run(common + ["install", "--no-compile", "--disable-pip-version-check", "--force-reinstall", *offline_args(directory)], check=True)
            subprocess.run(common + ["check"], check=True)
            if not verified() or not all(path.is_file() for path in executables):
                raise SystemExit("Python lint environment failed integrity verification")
    if lock_changed or cached_lock is None:
        # Download and verify in a sibling directory. The old cache stays in
        # place until the new wheels and installation have both succeeded.
        with tempfile.TemporaryDirectory(prefix="python-lint-wheel-refresh-", dir=wheelhouse.parent) as temp:
            fresh = pathlib.Path(temp) / "wheels"
            fresh.mkdir()
            subprocess.run(common + ["download", "--disable-pip-version-check", "--index-url", "https://pypi.org/simple", "--only-binary=:all:", "--require-hashes", "--dest", str(fresh), "-r", locked.name], check=True)
            if not check_wheels(fresh):
                raise SystemExit("Python lint downloaded wheels do not match the hashes in the lock")
            install_if_needed(fresh)
            (fresh / ".openrig-lock-sha256").write_text(lock_digest, encoding="utf-8")
            stamp.write_text(lock_digest, encoding="utf-8")
            backup = pathlib.Path(temp) / "old-wheels"
            had_old = wheelhouse.exists()
            if had_old:
                os.replace(wheelhouse, backup)
            try:
                os.replace(fresh, wheelhouse)
            except BaseException:
                if had_old:
                    os.replace(backup, wheelhouse)
                raise
    else:
        if not check_wheels(wheelhouse):
            raise SystemExit("Python lint wheel cache is incomplete or wheels do not match the hashes in the lock; remove .cache/python-lint-wheels and run node scripts/run-python-lint.mjs --setup")
        install_if_needed(wheelhouse)
        stamp.write_text(lock_digest, encoding="utf-8")
`;

export function preparePythonLint({ explicitSetup = false } = {}) {
  const env = pythonLintEnvironment();
  for (const directory of [join(root, ".cache"), envPath]) {
    if (lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) {
      console.error("lint:python: refusing symlinked .cache or .cache/python-lint; use a real directory before setup");
      process.exit(1);
    }
  }
  mkdirSync(env.HOME, { recursive: true });
  mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
  mkdirSync(env.XDG_CACHE_HOME, { recursive: true });
  // Use the caller's PATH for discovery, but none of its Python-specific configuration.
  const discoveryEnv = { ...env, PATH: process.env["PATH"] ?? env.PATH };
  const candidates = [unversionedPython, ...versionedPythons.map(({ run }) => run)];
  const python = candidates.find((run) => {
    const probe = run(["-I", "-B", "-c", 'import sys; print(f"{sys.implementation.name} {sys.version_info.major}.{sys.version_info.minor}")'], { encoding: "utf8", env: discoveryEnv });
    const match = /^cpython 3\.(\d+)\s*$/.exec(typeof probe.stdout === "string" ? probe.stdout : "");
    const minor = match ? Number(match[1]) : NaN;
    return probe.status === 0 && versionedPythons.some((supported) => supported.minor === minor);
  });
  const supportedMinors = versionedPythons.map(({ minor }) => minor);
  const supportedRange = `CPython 3.${Math.min(...supportedMinors)} through 3.${Math.max(...supportedMinors)}`;
  if (!python) {
    console.error(`lint:python: install ${supportedRange} with venv and pip and put its python3.X command on PATH, then run node scripts/run-python-lint.mjs --setup`);
    process.exit(1);
  }
  const prepared = python(["-I", "-B", "-c", setup, root, explicitSetup ? "setup" : "check", versionedPythons.map(({ minor }) => minor).join(",")], { stdio: "inherit", env: discoveryEnv });
  if (prepared.status !== 0) {
    console.error(`lint:python: setup failed; use ${supportedRange} with venv and pip, then run node scripts/run-python-lint.mjs --setup`);
    process.exit(prepared.status ?? 1);
  }
  return { env, bin };
}
