// workspaces-43k2.65 r1 F1 (verify-qa): Mission Control's operator seat goes through the same rule as every other reader of
// workspace.operator_seat_name (configuredOperatorSeat: trimmed, a blank is no seat; then the single registered human). At 12848d0a0 the
// daemon read the setting raw at boot (settings-store resolveConfig -> startup.ts -> MissionControlReadLayer) and judged it by bare
// truthiness: "   " was a seat (skipping the single-human fallback) and " op@kernel " stayed untrimmed.
//
// Real composition (createDaemon), the setting given the way the daemon reads it (OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME, env first), one
// human registered through the gateway's own fragment writer. Only tmux is stubbed.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon } from "../src/startup.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
import { must } from "./helpers/must.js";

const ENV_KEYS = ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL", "OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME"] as const;
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) must(cleanups.pop())();
});

/** A daemon booted with the operator seat setting `configured` and one registered human, mike@external. Its Mission Control default seat. */
async function defaultOperatorSeat(configured: string): Promise<string> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "k65-mc-"));
  const saved: Map<string, string | undefined> = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const home = path.join(scratch, "home");
  fs.mkdirSync(home, { recursive: true });
  process.env["OPENRIG_HOME"] = home;
  process.env["OPENRIG_DB"] = path.join(scratch, "k65.sqlite");
  delete process.env["OPENRIG_URL"];
  delete process.env["OPENRIG_PORT"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  process.env["OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME"] = configured;
  const seeded = addHumanFragment({ entityId: "mike", class: "human", displayName: "Mike", address: "mike@external",
    connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "vault://slack/mike", role: "primary" }], prefs: { deliveryClass: "B" } },
  home, nodeHumanRegistryFiles);
  if (!seeded.ok) throw new Error(`seed failed: ${seeded.error}`);
  const tmuxExec: ExecFn = () => Promise.resolve("");
  const result = await createDaemon({ tmuxExec, dbPath: process.env["OPENRIG_DB"] });
  cleanups.push(() => {
    result.deps.modelDivergenceMonitor?.stop();
    result.db.close();
    restoreDaemonFixtureEnvironment(saved);
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  const readLayer = result.deps.missionControlReadLayer;
  if (!readLayer) throw new Error("the daemon composed no Mission Control read layer");
  return readLayer.getDefaultOperatorSession();
}

describe("43k2.65 F1: Mission Control's default operator seat follows the one operator-seat rule", () => {
  it("positive control: a set operator seat is that seat", async () => {
    expect(await defaultOperatorSeat("op@kernel")).toBe("op@kernel");
  }, 60_000);

  it("a padded setting names the trimmed seat", async () => {
    expect(await defaultOperatorSeat(" op@kernel ")).toBe("op@kernel");
  }, 60_000);

  it("a blank setting is no seat: the single registered human is the default", async () => {
    expect(await defaultOperatorSeat("   ")).toBe("mike@external");
  }, 60_000);
});
