import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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
    encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Optional:\s+1 files/);
});
