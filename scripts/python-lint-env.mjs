import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(root, ".cache", "python-lint");
const bin = join(envPath, process.platform === "win32" ? "Scripts" : "bin");

// Tool-specific settings and user configuration cannot choose a different checker or suppress diagnostics.
export function pythonLintEnvironment(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(?:PYTHON|PYRIGHT_|MYPY|RUFF_|PIP_|NODE_|NPM_CONFIG_|npm_config_|CONDA_|VIRTUAL_ENV|XDG_|GIT_)/i.test(key) || key === "HOME") continue;
    env[key] = value;
  }
  env.HOME = join(envPath, "home");
  env.XDG_CONFIG_HOME = join(envPath, "config");
  env.XDG_CACHE_HOME = join(envPath, "cache");
  env.PIP_CONFIG_FILE = process.platform === "win32" ? "NUL" : "/dev/null";
  env.PYTHONNOUSERSITE = "1";
  env.PYTHONDONTWRITEBYTECODE = "1";
  // The Python wrapper's version-notice check calls PyPI; checker diagnostics remain enabled.
  env.PYRIGHT_PYTHON_IGNORE_WARNINGS = "1";
  env.VIRTUAL_ENV = envPath;
  env.PATH = [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
  return env;
}

const setup = String.raw`
import hashlib, json, os, pathlib, re, subprocess, sys, tempfile, tomllib, venv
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
if not python.exists():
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
  mkdirSync(env.HOME, { recursive: true });
  mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
  mkdirSync(env.XDG_CACHE_HOME, { recursive: true });
  // Use the caller's Python discovery for setup, but none of its Python-specific configuration.
  const prepared = spawnSync("python3", ["-I", "-B", "-c", setup, root, explicitSetup ? "setup" : "check"], { stdio: "inherit", env: { ...env, PATH: process.env.PATH ?? env.PATH } });
  if (prepared.status !== 0) {
    console.error("lint:python: setup failed; install Python 3.11+ with venv and pip, then run node scripts/run-python-lint.mjs --setup");
    process.exit(prepared.status ?? 1);
  }
  return { env, bin };
}
