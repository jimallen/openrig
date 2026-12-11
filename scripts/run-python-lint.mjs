import { spawnSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";

// pyproject.toml is the single source of versions for both setup and lint.
const setup = String.raw`
import pathlib, subprocess, sys, tomllib, venv
root = pathlib.Path.cwd()
config = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
groups = config["dependency-groups"]
requirements = groups["dev"] + groups["lint"]
if not requirements or any("==" not in item for item in requirements):
    raise SystemExit("Python lint dependency groups must contain pinned versions")
env = root / ".cache" / "python-lint"
python = env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
if not python.exists():
    venv.create(env, with_pip=True)
check = """
import importlib.metadata, sys
try:
    matched = all(importlib.metadata.version(name) == version for name, version in (entry.split("==", 1) for entry in sys.argv[1:]))
except importlib.metadata.PackageNotFoundError:
    matched = False
sys.exit(0 if matched else 1)
"""
result = subprocess.run([str(python), "-c", check, *requirements], check=False)
tools = [python.parent / (name + (".exe" if sys.platform == "win32" else "")) for name in ("ruff", "pyright", "mypy")]
if result.returncode or not all(tool.is_file() for tool in tools):
    subprocess.run([str(python), "-m", "pip", "install", "--disable-pip-version-check", "--force-reinstall", *requirements], check=True)
    subprocess.run([str(python), "-c", check, *requirements], check=True)
    if not all(tool.is_file() for tool in tools):
        raise SystemExit("Python lint tools missing after installation")
`;
const envPath = resolve(".cache/python-lint");
const bin = join(envPath, process.platform === "win32" ? "Scripts" : "bin");
const prepared = spawnSync("python3", ["-c", setup], { stdio: "inherit" });
if (prepared.status !== 0) {
  console.error("lint:python: setup failed; install Python 3.11+ with venv and pip, then run node scripts/run-python-lint.mjs --setup");
  process.exit(prepared.status ?? 1);
}
if (!process.argv.includes("--setup")) {
  const result = spawnSync(process.execPath, ["scripts/lint-python.mjs"], {
    stdio: "inherit",
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, VIRTUAL_ENV: envPath },
  });
  process.exit(result.status ?? 1);
}
