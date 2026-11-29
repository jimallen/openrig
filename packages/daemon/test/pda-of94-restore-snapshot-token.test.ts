import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OF-94 (reviewer-flagged, uncertain): the OF-92 holder check reads OTHER seats' tokens from the live sessions table,
// while a restore resumes the RESTORING seat from its SNAPSHOT's token. If they differ, could a holder be missed?
//
// Settled here by a real restore (RestoreOrchestrator -> startup orchestrator -> the real PdaRuntimeAdapter, wired as
// startup.ts wires it, over a fake tmux that records keystrokes) in which the snapshot token differs from the live
// sessions row of the restoring seat. Restore launches a seat with its LIVE settings (OF-25), its pod included, so the seat
// has to be in a pod now for the pod-aware door (the harness launch) to run, and in none for the legacy one
// (PdaResumeAdapter). Before OF-25 the rows below that left the live pod cleared ran the pod-aware door anyway, because
// the snapshot's pod won; each row now says which door it runs, and the legacy door has its own rows at the end:
//   - the agent CHECKED is the snapshot token's (the launch target), never the live row's;
//   - the restoring seat's own live row is excluded from the holders, whatever it says;
//   - other seats are read from their live rows, which is right: a seat that is not being restored drives the agent its
//     live row names (the one it was launched on and recorded), and when it is restored later its own check runs.
// Production consequence pinned: a restore that would put a second seat on a held agent must type nothing.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRestoreHarness, type RestoreHarness } from "./helpers/restore-fresh-harness.js";
import { vi } from "vitest";
import { PdaRuntimeAdapter } from "../src/adapters/pda-runtime-adapter.js";
import { PdaResumeAdapter } from "../src/adapters/pda-resume.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { EventBus } from "../src/domain/event-bus.js";
import { pdaSeatPaths } from "../src/adapters/pda-runner-protocol.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

const PORT = "http://127.0.0.1:8150";
const tok = (agent: string) => `${PORT}/agents/${agent}`;

describe("OF-94: a restore whose snapshot token differs from the live sessions row", () => {
  let h: RestoreHarness;
  afterEach(() => h?.cleanup());

  /** The restoring seat: live row says `live`, the snapshot says `snap`. Typed keystrokes are recorded. */
  async function restoringSeat(snap: string, live: string, opts?: { legacy?: boolean }) {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    const snapshotId = await h.down(seat.rigId);
    const stateRoot = path.join(h.root, "pda-state");
    const tokenFile = path.join(h.root, "pda-token");
    fs.writeFileSync(tokenFile, "x".repeat(43), { mode: 0o600 });
    const row = h.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string };
    const data = JSON.parse(row.data);
    for (const s of data.sessions) { s.resumeType = "pda_agent"; s.resumeToken = snap; }
    for (const ctx of Object.values(data.nodeStartupContext ?? {}) as Array<{ runtime?: string }>) ctx.runtime = "pda";
    for (const n of data.nodes ?? []) n.runtime = "pda";
    h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
    h.db.prepare(`UPDATE nodes SET runtime = 'pda'${opts?.legacy ? ", pod_id = NULL" : ""} WHERE id = ?`).run(seat.nodeId);
    // The live rows (what OF-92's holder reads for every OTHER seat) say something else for this seat.
    h.db.prepare("UPDATE sessions SET resume_type = 'pda_agent', resume_token = ? WHERE node_id = ?").run(live, seat.nodeId);
    const typed: string[] = [];
    const adapter = new PdaRuntimeAdapter({
      tmux: {
        sendShellCommand: async (session: string, command: string) => {
          typed.push(command);
          const argv = command.split(" ").map((part) => part.replace(/^'|'$/g, ""));
          const value = (flag: string) => argv[argv.indexOf(flag) + 1]!;
          const paths = pdaSeatPaths(stateRoot, session);
          fs.mkdirSync(paths.seatRoot, { recursive: true });
          const at = new Date().toISOString();
          fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
            ready: true, launchId: value("--launch-id"), updatedAt: at, aliveAt: at, agent: value("--agent"), baseUrl: value("--base-url"),
            connected: true, busy: false, outboxPending: 0,
          }));
          return { ok: true as const };
        },
        hasSession: async () => true, getPaneCommand: async () => "node", capturePaneContent: async () => "",
      } as never,
      fsOps: { readFile: (p) => fs.readFileSync(p, "utf8"), exists: (p) => fs.existsSync(p), lstat: (p) => { try { return { isFile: fs.lstatSync(p).isFile() }; } catch { return null; } } },
      stateRoot, runnerEntryPath: "/opt/openrig/dist/adapters/pda-runner.js", tokenFile: () => tokenFile,
      reserveBinding: (binding, nodeId) => h.rigRepo.reservePdaLaunch(binding, nodeId),
      sleep: async () => {}, pollMs: 1, launchWaitMs: 50,
    });
    return { seat, snapshotId, adapter, typed };
  }

  /** Another seat, in another live rig, whose LIVE token names `agent`. */
  function otherHolder(agent: string) {
    const rig = h.rigRepo.createRig("rig-holder");
    const node = h.rigRepo.addNode(rig.id, mintLogicalId("dev.holder"), { runtime: "pda", pda: { agent: "parked", baseUrl: PORT } });
    const session = h.sessionRegistry.registerSession(node.id, mintSessionName("dev-holder@rig-holder"));
    forceSessionStatus(h.sessionRegistry, session.id, "running");
    // workspaces-dnec: by SQL, not through the registry. Since dnec the registry refuses a token another live node's row holds, so a
    // holder of the restoring seat's own live token can only be data written before the rule or by an operator override; these rows
    // are about restore's reaction to such a holder, so the state is written as it would be found.
    h.db.prepare("UPDATE sessions SET resume_type = 'pda_agent', resume_token = ?, resume_provenance = 'scrape' WHERE id = ?").run(tok(agent), session.id);
    expect(h.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(session.id)).toEqual({ resume_token: tok(agent) });
    return node.id;
  }

  /** The restore orchestrator the daemon builds, with the legacy pda resume door wired to the real adapter. */
  const restoreOnce = async (snapshotId: string, adapter: PdaRuntimeAdapter) => {
    const eventBus = new EventBus(h.db, new SqliteRigEventLog(h.db));
    const restore = new RestoreOrchestrator({ ...testSeatStartupPorts(h.db), seatWriter: new SqliteSeatWriter(h.db, h.sessionRegistry), outboxPorts: testOutboxPorts(h.db), host: fixedHostEnvironment(),
      db: h.db, rigRepo: h.rigRepo, sessionRegistry: h.sessionRegistry, sessionRecords: new SqliteSessionRecords(h.sessionRegistry.db), eventBus, snapshotRepo: h.snapshotRepo,
      snapshotCapture: h.snapshotCapture, checkpointStore: new SqliteCheckpointStore(h.db),
      nodeLauncher: new NodeLauncher({ seatWriter: new SqliteSeatWriter(h.db, h.sessionRegistry), launchGenerations: testLaunchGenerations(h.db, h.sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, db: h.db, rigRepo: h.rigRepo, sessionRegistry: h.sessionRegistry, sessionRecords: new SqliteSessionRecords(h.sessionRegistry.db), eventBus, tmuxAdapter: h.tmux }),
      tmuxAdapter: h.tmux,
      claudeResume: { canResume: () => false, resume: vi.fn() } as never, codexResume: { canResume: () => false, resume: vi.fn() } as never,
      pdaResume: new PdaResumeAdapter(adapter), listProcesses: async () => [],
    } as never);
    const out = await restore.restore(snapshotId, { adapters: { pda: adapter }, fsOps: { exists: (p: string) => fs.existsSync(p) } } as never);
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.result;
  };

  it("the snapshot's agent is held by another seat (its live token), the live row names a free agent: the restore is refused and types nothing", async () => {
    const { seat, snapshotId, adapter, typed } = await restoringSeat(tok("research"), tok("free-live"));
    otherHolder("research");
    const result = await restoreOnce(snapshotId, adapter);
    const node = result.nodes.find((n) => n.nodeId === seat.nodeId)!;
    expect(node.status).not.toBe("resumed");
    expect(node.error).toContain('seat "dev.holder" in rig "rig-holder"');
    expect(node.error).toContain("pda launch refused before anything was typed");
    expect(node.error).not.toContain("/agents/"); // never a token
    expect(typed).toEqual([]);
  });

  it("control: the same restore with nobody holding the snapshot's agent launches it, and it is the SNAPSHOT's agent, not the live row's", async () => {
    const { seat, snapshotId, adapter, typed } = await restoringSeat(tok("research"), tok("free-live"));
    const result = await restoreOnce(snapshotId, adapter);
    expect(result.nodes.find((n) => n.nodeId === seat.nodeId)!.status).toBe("resumed");
    expect(typed).toHaveLength(1);
    expect(typed[0]).toContain("research");
    expect(typed[0]).not.toContain("free-live");
  });

  it("the live row names an agent another seat holds but the snapshot's agent is free: the stale live row blocks nothing", async () => {
    const { seat, snapshotId, adapter, typed } = await restoringSeat(tok("research"), tok("stale-live"));
    otherHolder("stale-live");
    const result = await restoreOnce(snapshotId, adapter);
    expect(result.nodes.find((n) => n.nodeId === seat.nodeId)!.status).toBe("resumed");
    expect(typed).toHaveLength(1);
  });

  it("the restoring seat's OWN live row naming the snapshot's agent is not a holder (it is excluded by seat)", async () => {
    const { seat, snapshotId, adapter, typed } = await restoringSeat(tok("research"), tok("research"));
    const result = await restoreOnce(snapshotId, adapter);
    expect(result.nodes.find((n) => n.nodeId === seat.nodeId)!.status).toBe("resumed");
    expect(typed).toHaveLength(1);
  });

  // The legacy door (a seat in no pod now): PdaResumeAdapter, where the snapshot's token is the launch target. It reports the
  // refusal as an awaiting-decision seat without the holder's name (the failure message is not carried); what is pinned is the
  // production consequence: it types nothing.
  it("legacy door (no pod): the snapshot's agent is held by another seat, the live row names a free agent: the restore does not resume and types nothing", async () => {
    const { seat, snapshotId, adapter, typed } = await restoringSeat(tok("research"), tok("free-live"), { legacy: true });
    otherHolder("research");
    const result = await restoreOnce(snapshotId, adapter);
    const node = result.nodes.find((n) => n.nodeId === seat.nodeId)!;
    expect(node.status).toBe("awaiting-decision");
    expect(node.error).not.toContain(PORT); // never a token (the remedy's `<port>/agents/<agent>` is a placeholder)
    expect(typed).toEqual([]);
  });

  it("legacy door (no pod): nobody holds the snapshot's agent: it is launched, and it is the SNAPSHOT's agent, not the live row's", async () => {
    const { seat, snapshotId, adapter, typed } = await restoringSeat(tok("research"), tok("free-live"), { legacy: true });
    const result = await restoreOnce(snapshotId, adapter);
    expect(result.nodes.find((n) => n.nodeId === seat.nodeId)!.status).toBe("resumed");
    expect(typed).toHaveLength(1);
    expect(typed[0]).toContain("research");
    expect(typed[0]).not.toContain("free-live");
  });
});
