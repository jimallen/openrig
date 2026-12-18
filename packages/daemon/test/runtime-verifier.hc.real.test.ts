// @gate-subprocess-targets: none
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
// The seat-host check against a private hc core (own HOME, HC_SESSION and XDG paths; never the machine's core).
// Skipped where hc is absent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { HcClient, resolveHcSocket } from "../src/adapters/hc-client.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { HC_TESTED_VERSION, HC_TESTED_VERSIONS, judgeHcVersion } from "../src/adapters/hc-version.js";
import { mkHcTestRoot, hcServerUntilUp } from "./helpers/hc-scratch.js";
import { PrivateCoreGuard } from "./helpers/private-core-guard.js";
import { must } from "./helpers/must.js";

const HC = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8" }).stdout.trim();
const run = promisify(execFile);

describe.skipIf(!HC)("RuntimeVerifier.verifyHc against a private hc core", () => {
  const root = mkHcTestRoot("rvhc-");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"], HOME: join(root, "h"), HC_SESSION: `v${String(process.pid)}`,
    XDG_CONFIG_HOME: join(root, "c"), XDG_DATA_HOME: join(root, "d"), XDG_STATE_HOME: join(root, "s"), XDG_RUNTIME_DIR: join(root, "r"),
  };
  // workspaces-wzl: reaps this core if the worker dies before afterAll (o9o.163's owner-death guard, helpers/private-core-guard.ts).
  const guard = new PrivateCoreGuard(env, root, "runtime-verifier.hc.real", HC);
  const socket = resolveHcSocket(env, env["HOME"]);
  const installed = /(\d+\.\d+\.\d+)/.exec(spawnSync(HC, ["--version"], { encoding: "utf8" }).stdout)?.[1];
  const accepted = installed !== undefined && judgeHcVersion(installed).verdict !== "refused";
  let db: Database.Database;
  let started = false;
  // hc runs under the private env, as the probe would find it; the hello goes to the private socket.
  const verifier = () => new RuntimeVerifier({ clock: systemClock,
    exec: async (cmd) => (await run("sh", ["-c", cmd], { env })).stdout,
    verifications: new SqliteRuntimeVerifications(db),
    hcHello: () => new HcClient(socket).hello(),
  });

  beforeAll(() => {
    for (const d of ["h", "c", "d", "s", "r"]) mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
  });
  afterAll(() => {
    db.close();
    if (started) spawnSync(HC, ["server", "stop"], { env, stdio: "ignore" });
    guard.releaseWhenStopped(); // a core not seen stopped keeps its guard, which reaps it when the worker ends
    rmSync(root, { recursive: true, force: true });
  });

  it("with no core: degraded, and verifying started none", async () => {
    const result = await verifier().verifyHc();
    expect(result.status).toBe(accepted ? "degraded" : "error");
    expect(existsSync(socket)).toBe(false);
  });

  it("with a core: verified (silently at any tested version, with a warning at an untested one), naming the generation it answered", async () => {
    guard.arm();
    hcServerUntilUp(HC, env, "start");
    started = true;
    const result = await verifier().verifyHc();
    if (installed !== undefined && (HC_TESTED_VERSIONS as readonly string[]).includes(installed)) {
      // Any tested release is silent, not only the newest (OF-262: a host on an older tested hc failed this row when it compared with HC_TESTED_VERSION alone).
      expect(result.status).toBe("verified");
      expect(JSON.parse(must(result.capabilitiesJson))).toEqual({ generation: 1, coreVersion: installed });
      expect(result.error).toBeNull();
    } else if (accepted) {
      // Accepted by the version rule (same minor, at or above the floor) and not the tested one: verified, with the warning naming both.
      expect(result.status).toBe("verified");
      expect(JSON.parse(must(result.capabilitiesJson))).toEqual({ generation: 1, coreVersion: installed, testedVersion: HC_TESTED_VERSION, untested: true });
      expect(result.error).toContain(installed);
      expect(result.error).toContain(HC_TESTED_VERSION);
    } else {
      expect(result.status).toBe("error");  // an hc outside the accepted band is refused whatever the core says
      expect(result.error).toContain(HC_TESTED_VERSION);
    }
  });
});
