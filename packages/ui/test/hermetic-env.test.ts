import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLANTED_HOME = "/tmp/planted-live-openrig-home-1hkf5";

describe("packages/ui hermetic test environment (workspaces-1hkf5)", () => {
  it("loads a fixture-scoped OPENRIG_HOME and scrubs live selectors", () => {
    const home = process.env["OPENRIG_HOME"];
    expect(home).toBeTruthy();
    expect(home).not.toBe(PLANTED_HOME);
    expect(fs.existsSync(path.join(requirePresent(home), ".openrig-fixture"))).toBe(true);
    expect(process.env["OPENRIG_URL"]).toBeUndefined();
    expect(process.env["OPENRIG_PORT"]).toBeUndefined();
    expect(process.env["OPENRIG_HOST"]).toBeUndefined();
    expect(process.env["HC_SOCKET"]).toBeUndefined();
  });

  it("scrubs a planted OPENRIG_HOME before any UI test runs", () => {
    const res = spawnSync(
      process.execPath,
      [
        path.resolve(UI_DIR, "../../node_modules/vitest/vitest.mjs"),
        "run",
        "test/hermetic-env.test.ts",
        "-t",
        "loads a fixture-scoped OPENRIG_HOME and scrubs live selectors",
      ],
      {
        cwd: UI_DIR,
        env: {
          ...process.env,
          OPENRIG_HOME: PLANTED_HOME,
          OPENRIG_URL: "http://127.0.0.1:7433",
          NO_COLOR: "1",
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(res.status, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
  }, 60_000);
});

function requirePresent<T>(value: T): NonNullable<T> {
  if (value === undefined || value === null) throw new Error("Expected fixture value to be present");
  return value;
}
