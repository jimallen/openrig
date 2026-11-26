// workspaces-pocg.9.7.4 (U12c-6c, commit 1, build-arch condition (a)): the composition root hands SqliteSessionRecords the watchdog observer as a thunk, and the
// thunk answers the observer once the daemon has booted. A thunk that still returns undefined would make every registration through the records skip the
// watchdog silently, so this boots the real startup composition and registers a canonical session through the records the daemon built.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon } from "../src/startup.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

/** createDaemon attaches the observer to deps after building it (Object.assign), so AppDeps does not name it; narrow by shape, with no cast. */
function hasWatchdog(deps: object): deps is { watchdogAutoRegistration: { ensure: (...a: unknown[]) => unknown; assertCoverage: (...a: unknown[]) => unknown } } {
  return "watchdogAutoRegistration" in deps;
}

describe("startup hands the records adapter the watchdog observer (workspaces-pocg.9.7.4, condition a)", () => {
  let home: string;
  let priorHome: string | undefined;

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "wd-observer-wiring-"));
    priorHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
  });

  afterAll(() => {
    if (priorHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = priorHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("a registration through the booted records reaches the observer's ensure and its coverage check", async () => {
    const { db, deps } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      if (!hasWatchdog(deps)) throw new Error("createDaemon did not put the watchdog auto-registration on deps");
      const watchdog = deps.watchdogAutoRegistration;
      const rig = deps.rigRepo.createRig("wd-wiring");
      const node = deps.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"));
      const ensure = vi.spyOn(watchdog, "ensure").mockImplementation(() => undefined);
      const coverage = vi.spyOn(watchdog, "assertCoverage").mockImplementation(() => undefined);
      const name = mintSessionName("dev-impl@wd-wiring");
      deps.sessionRecords.registerSession(node.id, name);
      expect(ensure, "the thunk returned undefined: the records adapter never told the observer").toHaveBeenCalledWith(node.id, name);
      expect(coverage).toHaveBeenCalledWith(node.id, name);
    } finally {
      db.close();
    }
  });
});
