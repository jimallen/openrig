import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


test("package report treats an absent optional directory as zero files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "openrig-package-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = readFileSync("scripts/build-package.sh", "utf8");
  const fn = source.match(/^report_count\(\) \{[\s\S]*?^\}/m);
  assert.ok(fn, "the package report function is present");
  const result = spawnSync("bash", ["-c", `set -euo pipefail\n${fn[0]}\nreport_count 'Optional:' "$1" files -type f`, "report-probe", join(root, "missing")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Optional:\s+0 files/);
});


test("package report preserves partial counts when find reports an error", (t) => {
  const root = mkdtempSync(join(tmpdir(), "openrig-package-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const find = join(bin, "find");
  writeFileSync(find, '#!/bin/sh\nprintf "one\\n"\nexit 1\n');
  chmodSync(find, 0o755);
  const fn = readFileSync("scripts/build-package.sh", "utf8").match(/^report_count\(\) \{[\s\S]*?^\}/m);
  assert.ok(fn);
  const result = spawnSync("bash", ["-c", `set -euo pipefail\n${fn[0]}\nreport_count 'Optional:' "$1" files -type f`, "report-probe", root], {
    encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Optional:\s+1 files/);
});


test("packaged hook keeps transport bytes and excludes source-only type files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "openrig-package-transport-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const daemon = join(root, "daemon");
  const cli = join(root, "cli");
  const hook = "plugins/openrig-core/hooks/scripts";
  const source = join("packages/daemon/assets", hook);
  const fixture = join(daemon, "assets", hook);
  const packaged = join(cli, "daemon/assets", hook);
  mkdirSync(fixture, { recursive: true });
  mkdirSync(join(cli, "daemon"), { recursive: true });
  for (const name of ["credential-transport.mjs", "credential-transport.d.mts", "tsconfig.json"]) {
    copyFileSync(join(source, name), join(fixture, name));
  }
  writeFileSync(join(fixture, "other.d.mts"), "export {};\n");
  const script = readFileSync("scripts/build-package.sh", "utf8");
  const assembly = script.match(/^if \[\[ -d "\$\{DAEMON_DIR\}\/assets" \]\]; then\n[\s\S]*?^fi/m);
  assert.ok(assembly, "the daemon asset assembly branch is present");
  const result = spawnSync("bash", ["-c", `set -euo pipefail\nDAEMON_DIR=$1\nCLI_DIR=$2\nSUBSTANCE_SURFACE_ROOTS=()\n${assembly[0]}`, "package-probe", daemon, cli], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(packaged, "credential-transport.mjs")), readFileSync(join(source, "credential-transport.mjs")));
  assert.equal(existsSync(join(packaged, "credential-transport.d.mts")), false);
  assert.equal(existsSync(join(packaged, "tsconfig.json")), false);
  assert.equal(existsSync(join(packaged, "other.d.mts")), true);
});
