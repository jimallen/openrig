import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const gate = resolve("scripts/lint-python.mjs");
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "python-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  writeFileSync(join(root, "pyproject.toml"), '[tool.mypy]\npython_version = "3.10"\n');
  writeFileSync(join(root, "pyrightconfig.json"), JSON.stringify({ typeCheckingMode: "strict", pythonVersion: "3.9", include: ["plain.py"] }));
  const write = (name, text) => writeFileSync(join(root, name), text);
  const track = (...names) => git("add", "--", ...names);
  const run = (env = process.env) => spawnSync(process.execPath, [gate], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
  return { root, write, track, run };
}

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
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "mypy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  result = f.run({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /reportAssignmentType/);
  unlinkSync(join(bin, "mypy"));
  writeFileSync(join(bin, "pyright"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  result = f.run({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /error:.*incompatible types/i);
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
  const wrapper = resolve("scripts/run-python-lint.mjs");
  const result = spawnSync(process.execPath, [wrapper], { cwd: f.root, env: { ...process.env, PATH: f.root }, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /node scripts\/run-python-lint\.mjs --setup/);
});
