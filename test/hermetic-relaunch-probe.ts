import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("keeps inherited future selectors out of a worker and its child", () => {
  expect(process.env["OPENRIG_ZZ_FUTURE"]).toBeUndefined();
  expect(process.env["HC_ZZ_FUTURE"]).toBeUndefined();
  expect(process.env["RIGGED_ZZ_FUTURE"]).toBeUndefined();
  if (process.env["OPENRIG_TEST_RELAUNCH_CONTROL"] !== undefined) expect(process.env["OPENRIG_TEST_RELAUNCH_CONTROL"]).toBe("kept");
  if (process.env["HERMETIC_PROBE_CONTROL"] !== undefined) expect(process.env["HERMETIC_PROBE_CONTROL"]).toBe("kept");
  const child = execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify([process.env.OPENRIG_ZZ_FUTURE, process.env.HC_ZZ_FUTURE, process.env.RIGGED_ZZ_FUTURE, process.env.HERMETIC_PROBE_CONTROL, process.env.OPENRIG_TEST_RELAUNCH_CONTROL]))"], { encoding: "utf8" });
  expect(JSON.parse(child)).toEqual([null, null, null, process.env["HERMETIC_PROBE_CONTROL"] ?? null, process.env["OPENRIG_TEST_RELAUNCH_CONTROL"] ?? null]);
  expect(process.env["HERMETIC_PROBE_FAIL"]).not.toBe("yes");
});
