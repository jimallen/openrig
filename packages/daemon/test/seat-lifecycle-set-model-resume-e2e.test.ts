import { systemClock } from "../src/adapters/system-clock.js";
import { getSeatCwdFault } from "../src/domain/cwd-resolution.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// S5 fix round 1, r2-F4 (row 30045f39) — proof item 1's REAL-resume leg: after
// `set-model`, a REAL managed successor (SeatHandoverService + real CodexRuntimeAdapter,
// real codex TUI) runs the CANONICAL (post-set-model) model, with session lineage
// preserved. Modeled on seat-handover-model-fidelity-e2e (isolation: a private hc core of
// the test's own, helpers/hc-scratch.ts, never the host's; opt-in: skips unless OPENRIG_E2E_REAL_CODEX=1, and when
// hc/codex/auth are absent). NOT RUN by the conversion (it drives the signed-in codex account; no go for that was given):
// it type-checks and skips cleanly.
//
// DISCRIMINATOR: the node is CREATED pinned to the runtime default (gpt-5.6-sol) and
// set-model moves it to a valid NON-default (gpt-5.6-luna). A successor footer showing
// luna can only arise from the UPDATED nodes.model threading through the real launcher
// at call time — a reverted or stale read shows sol.
//
// Evidence-class note (honest): this is an EVIDENCE leg, not a defect fix — the
// mechanism was already correct, so there is no RED for it; it strengthens proof
// item 1 from citation+persistence to a driven real resume.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import * as fs from "node:fs";
import * as os from "node:os";
import nodePath from "node:path";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatHandoverService } from "./helpers/seat-services.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { resolveSharedDocsRoot } from "../src/openrig-compat.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanEnv["TMUX"];
delete cleanEnv["TMUX_TMPDIR"];
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
let core: HcScratch | undefined;

const CREATED_MODEL = "gpt-5.6-sol";  // the runtime default — what a stale/reverted read shows
const CANONICAL_MODEL = "gpt-5.6-luna"; // set-model target; footer renders it verbatim only via the updated pin

// Opt-in only: this test drives the codex CLI with whatever account is signed in
// on the host (~/.codex/auth.json), so it never runs unless OPENRIG_E2E_REAL_CODEX=1.
const REAL_CODEX_OPT_IN = process.env["OPENRIG_E2E_REAL_CODEX"] === "1";

function preflightOk(): boolean {
  if (!REAL_CODEX_OPT_IN) return false;
  try {
    if (findHc() === null) return false;
    execFileSync("sh", ["-c", "command -v codex"], { env: cleanEnv, stdio: "ignore" });
    return fs.existsSync(nodePath.join(os.homedir(), ".codex", "auth.json"));
  } catch { return false; }
}

function realFsOps(): NonNullable<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["fsOps"]> {
  return {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    listFiles: (dir: string) => fs.readdirSync(dir),
    statMode: (p: string) => fs.statSync(p).mode,
    chmod: (p: string, m: number) => { fs.chmodSync(p, m); },
    homedir: os.homedir(),
  };
}

afterAll(() => { core?.cleanup(); });

describe("S5 F4: set-model then a REAL managed successor runs the canonical model (real codex, private hc core)", () => {
  it.runIf(preflightOk())(
    "the successor's EFFECTIVE model is the post-set-model canonical pin, and lineage survives",
    async () => {
      core = startHcScratch();
      const realTmux = new HcAdapter(core.client(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      expect(await realTmux.listSessions(), "the private core shows no seat before this run starts one").toEqual([]);

      const SEAT = "dev-impl@s5f4-rig";
      const cwd = fs.mkdtempSync(nodePath.join(os.tmpdir(), "s5f4-e2e-"));
      execFileSync("sh", ["-c", `cd ${q(cwd)} && git init -q`], { env: hermeticGitEnv(cleanEnv) });
      // workspaces-o9o.46: the adapter's --add-dir is this instance's tree (<OPENRIG_HOME>/shared-docs), never the account's
      // ~/.openrig, which in a real-Codex run is the operator's real home.
      const queueRoot = nodePath.join(resolveSharedDocsRoot(), "rigs", "s5f4-rig", "state", "dev");
      fs.mkdirSync(queueRoot, { recursive: true });

      expect(await realTmux.createSession(SEAT, cwd), "the seat's terminal is created").toEqual({ ok: true });
      await sleep(200);
      const pane = must((await realTmux.listPanes(SEAT))[0]).id;

      const db = createDb(); db.pragma("foreign_keys = ON"); migrate(db, ALL_MIGRATIONS);
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const discoveryRepo = new SqliteDiscoveryRepository(db), eventBus = new EventBus(new SqliteRigEventLog(db));
      const rig = rigRepo.createRig("s5f4-rig");
      // Created pinned to the DEFAULT — the value a stale read would thread.
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd, model: CREATED_MODEL });
      const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
      forceSessionStatus(sessionRegistry, session.id, "running");
      forceStartupStatus(sessionRegistry, session.id, "ready", new Date("2026-08-26T07:00:00Z").toISOString());
      seedSeatBinding(sessionRegistry, node.id, { attachmentType: "hc", tmuxSession: SEAT, terminalAddress: pane });

      // THE VERB UNDER PROOF: set-model AFTER creation, BEFORE the managed successor.
      const lifecycle = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: realTmux }));
      const setResult = await lifecycle.setModel({
        seatRef: SEAT, model: CANONICAL_MODEL,
        reason: "F4 real-resume proof: default -> canonical", operator: "dev50-driver@test",
      });
      expect(setResult.ok).toBe(true);
      if (!setResult.ok) throw new Error(setResult.message);
      expect(setResult.from).toBe(CREATED_MODEL);
      expect(setResult.to).toBe(CANONICAL_MODEL);

      const tenuresBefore = (db.prepare("SELECT COUNT(*) AS c FROM occupant_tenures WHERE node_id = ?").get(node.id) as { c: number }).c;

      const codexAdapter = new CodexRuntimeAdapter({ tmux: realTmux, fsOps: realFsOps(), listProcesses: () => [] });
      const service = new SeatHandoverService({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, seatCwdFault: (cwd) => getSeatCwdFault(cwd, nodeCwdFs),  nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
        ...seatPersistence(db), inventory: inventoryOver(db), rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), discoveryRepo, eventBus,
        tmuxAdapter: realTmux, runtimeAdapters: { codex: codexAdapter },
        predecessorRecapResolver: () => ({ unavailableReason: "recap resolver returned no result" }),
        readinessTimeoutMs: 90000, sleep,
      });

      const trustApprover = (async () => {
        for (let i = 0; i < 85; i++) {
          await sleep(1000);
          const c = (await realTmux.capturePaneContent(SEAT, 0).catch(() => null)) ?? "";
          if (c.includes('Do you trust the contents of this directory')) {
            await realTmux.sendKeys(SEAT, ["Enter"], undefined, { blocked: "allow" }).catch(() => { return; });
            return;
          }
        }
      })();

      // THE REAL MANAGED SUCCESSOR — the launch path reads nodes.model at call time.
      const result = await service.handover({ seatRef: SEAT, reason: "F4 real-resume proof", source: "fresh", operator: "dev50-driver@test" });
      await trustApprover.catch(() => { return; });
      await sleep(3000);
      const cap = (await realTmux.capturePaneContent(SEAT, 400)) ?? "";
      const footer = cap.split("\n").reverse().find((l) => /gpt-[\w.-]+ \S+ · \//.test(l) && l.includes(nodePath.basename(cwd)))
        ?? cap.split("\n").reverse().find((l) => /gpt-[\w.-]+ \S+ · \//.test(l));
      console.log("[s5f4-e2e] handover result.ok=" + String(result.ok) + " code=" + ("code" in result ? result.code : "-") + " footer=" + JSON.stringify(footer));

      expect(result.ok, "handover completed (successor became a ready agent)").toBe(true);
      expect(cap, "no invalid-model rejection / fallback in the successor").not.toMatch(/invalid_request_error|model is not|Model metadata for .* not found/);
      expect(footer, "successor rendered an effective-model footer").toBeTruthy();
      // THE EFFECT (F4): the real successor's EFFECTIVE model is the POST-set-model canonical value...
      expect(footer, "successor EFFECTIVE model is the post-set-model canonical pin").toContain(CANONICAL_MODEL);
      // ...not the creation-time value a stale/reverted read would thread.
      expect(footer, "successor did NOT run the creation-time model").not.toContain(CREATED_MODEL);

      // LINEAGE PRESERVED: predecessor session row intact (superseded, not deleted);
      // the tenure ledger GREW by the handover generation with prior rows untouched.
      const rows = db.prepare("SELECT id, session_name, status FROM sessions WHERE node_id = ? ORDER BY id").all(node.id) as { id: string; status: string }[];
      expect(rows.length).toBeGreaterThanOrEqual(2);
      expect(rows.some((r) => r.id === session.id)).toBe(true);
      const tenuresAfter = (db.prepare("SELECT COUNT(*) AS c FROM occupant_tenures WHERE node_id = ?").get(node.id) as { c: number }).c;
      expect(tenuresAfter).toBe(tenuresBefore + 1);
      // The audit event from set-model is durable beside the handover's records.
      const audit = db.prepare("SELECT COUNT(*) AS c FROM events WHERE type='node.model_changed'").get() as { c: number };
      expect(audit.c).toBe(1);

      db.close();
    },
    120_000,
  );
});
