import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const guard = require(join(here, "../assets/plugins/openrig-core/hooks/scripts/rig-body-guard.cjs")) as {
  check(command: string): { block: boolean; reason: string };
};
const cli = resolve(here, "../../cli/src/index.ts");

const bodyCommands = ["create", "handoff", "handoff-and-complete", "inbox-drop", "outbox-record"] as const;
function help(subcommand: string): string {
  const result = spawnSync(process.execPath, ["--import", "tsx", cli, "queue", subcommand, "--help"], { encoding: "utf8", timeout: 60_000 * MAX_LOAD_SCALE });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe("queue refusal advice agrees with actual CLI help", () => {
  for (const subcommand of bodyCommands) {
    it(`${subcommand}: names the supported body-file flag`, () => {
      expect(help(subcommand)).toContain("--body-file");
      const result = guard.check(`rig queue ${subcommand} --body "literal $(id)"`);
      expect(result.block).toBe(true);
      expect(result.reason).toContain("accept --body-file - <<'EOF'");
      expect(result.reason).toMatch(new RegExp(`(?<![a-z-])${subcommand}(?![a-z-])`));
    }, 60_000 * MAX_LOAD_SCALE);
  }
  it("update: names the supported note flag and does not advise body-file for update", () => {
    const text = help("update");
    expect(text).toContain("--note");
    expect(text).not.toContain("--body-file");
    const result = guard.check('rig queue update qitem --note "literal $(id)"');
    expect(result.block).toBe(true);
    expect(result.reason).toContain("rig queue update <qitem-id> --note");
    expect(result.reason).toContain("update has no --body-file");
    expect(result.reason).not.toContain("queue create/update/handoff");
  }, 60_000 * MAX_LOAD_SCALE);
});


it("send advice names a flag in rig send --help", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", cli, "send", "--help"], { encoding: "utf8", timeout: 60_000 * MAX_LOAD_SCALE });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("--file");
  const verdict = guard.check('rig send seat "literal $(id)"');
  expect(verdict.block).toBe(true);
  expect(verdict.reason).toContain("--file - <<'EOF'");
}, 60_000 * MAX_LOAD_SCALE);
