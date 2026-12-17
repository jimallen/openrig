// hc cutover W37: the deployed wiring of `rig terminal open`. createDaemon builds the TerminalService whose `herdr` provider the
// route resolves; production consequence of the old wiring (HerdrAdapter on the old multiplexer's socket): against the Herdr app
// every open and every `rig terminal status` answered "herdr control socket is not answering ping". Here the daemon is built with
// an injected tmuxExec (so it never contacts an hc core) and a FAKE `herdr-app` first on PATH; no app is started.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { must } from "./helpers/must.js";

describe("startup wires the herdr provider to the herdr-app channel", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("`rig terminal status` is alive when a herdr-app on PATH answers ls, and that ls is what was asked", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "w37-wiring-"));
    dirs.push(dir);
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(path.join(dir, "herdr-app"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "ls") process.stdout.write('{"spaces":[]}'); else process.exit(1);
`, { mode: 0o700 });
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env["PATH"] ?? ""}`);
    const { deps, db } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      const status = await must(deps.terminalService).status("herdr");
      expect(status.providers).toHaveLength(1);
      expect(status.providers[0]).toMatchObject({ name: "herdr", liveness: { alive: true }, status: { available: true } });
      expect(fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[])).toContainEqual(["ls"]);
    } finally {
      db.close();
    }
  });

  it("startup bounds deps.seatPlacement's herdr-app ls read to 5000 ms", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rang-m20-wiring-"));
    dirs.push(dir);
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(path.join(dir, "herdr-app"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
setTimeout(() => { process.stdout.write('{"spaces":[]}'); process.exit(0); }, 8000);
`, { mode: 0o700 });
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env["PATH"] ?? ""}`);
    const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      const { deps } = daemon;
      if (!deps.seatPlacement) throw new Error("startup did not wire seatPlacement");
      const rig = deps.rigRepo.createRig("place-rig");
      const node = deps.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "terminal" });
      const session = deps.sessionRegistry.registerSession(node.id, sessionName("dev-impl@place-rig"));
      forceSessionStatus(deps.sessionRegistry, session.id, "running");

      const rows = await deps.seatPlacement.read("place-rig");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        seat: { rigName: "place-rig", sessionName: "dev-impl@place-rig" },
        placement: { state: "unknown", reason: "the app: herdr-app ls did not answer within 5000 ms" },
      });
      expect(fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[])).toContainEqual(["ls"]);
    } finally {
      daemon.contextMonitor.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
    }
  }, 25_000);
});
