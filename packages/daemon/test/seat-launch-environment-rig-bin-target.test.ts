import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeSeatLaunchEnvironmentFiles } from "../src/adapters/node-seat-launch-environment-files.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";

// workspaces-39r49 L506 M12: SeatLaunchEnvironment.rigBin must refuse an existing `rig` link
// that points at another binary instead of silently accepting or retargeting it.
describe("SeatLaunchEnvironment rigBin wrong-target refusal (39r49 L506 M12)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0).reverse()) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupSeatBin(existingTarget: "expected" | "wrong") {
    const root = mkdtempSync(path.join(tmpdir(), "seat-rig-bin-target-"));
    tempDirs.push(root);
    const openrigHome = path.join(root, "instance");
    const expectedCli = path.join(root, "expected-rig");
    const wrongCli = path.join(root, "wrong-rig");
    writeFileSync(expectedCli, "#!/bin/sh\necho expected\n", { mode: 0o700 });
    writeFileSync(wrongCli, "#!/bin/sh\necho wrong\n", { mode: 0o700 });

    const realExpected = realpathSync(expectedCli);
    const realWrong = realpathSync(wrongCli);
    const seatBin = path.resolve(
      root,
      openrigHome,
      "run",
      "seat-bin",
      createHash("sha256").update(realExpected).digest("hex"),
    );
    mkdirSync(seatBin, { recursive: true });
    const linkPath = path.join(seatBin, "rig");
    const linkTarget = existingTarget === "expected" ? realExpected : realWrong;
    symlinkSync(linkTarget, linkPath);

    const tmux = new TmuxAdapter(() => Promise.reject(new Error("unexpected tmux call")));
    const env = new SeatLaunchEnvironment(
      nodeMonotonicClock,
      tmux,
      { OPENRIG_HOME: openrigHome },
      root,
      nodeSeatLaunchEnvironmentFiles,
      expectedCli,
    );
    return { env, openrigHome, seatBin, linkPath, realExpected, realWrong };
  }

  it("refuses an existing rig symlink pointing at another binary without retargeting it", () => {
    const { env, linkPath, realWrong } = setupSeatBin("wrong");

    expect(() => env.pathHead()).toThrow("Seat bin is not rig-only");
    expect(readlinkSync(linkPath)).toBe(realWrong);
  });

  it("accepts an existing rig symlink when it points at the expected CLI and bin is rig-only", () => {
    const { env, openrigHome, seatBin, linkPath, realExpected } = setupSeatBin("expected");

    expect(env.pathHead()).toEqual([seatBin, path.join(openrigHome, "rig-bin")]);
    expect(readlinkSync(linkPath)).toBe(realExpected);
  });
});
