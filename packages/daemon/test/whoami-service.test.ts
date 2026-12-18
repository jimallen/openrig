import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { WhoamiService } from "../src/domain/whoami-service.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { workspacePrimitiveSchema } from "../src/db/migrations/038_workspace_primitive.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import type { SeatIdentityVerdict } from "../src/domain/seat/seat-identity-verdict.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { parseInstant } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";
function setupDb(): Database.Database {
  return createFullTestDb();
}

describe("WhoamiService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let transcriptStore: TranscriptStore;
  let svc: WhoamiService;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: "/tmp/transcripts", enabled: true, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
    svc = new WhoamiService({ sessionNames: new SqliteSessionNameLookup(db), env: {}, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db) });
  });

  afterEach(() => { db.close(); });

  function seedRig() {
    const rig = rigRepo.createRig("my-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-dev", rig.id, "dev", "Development");
    const nodeA = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code", label: "Implementer", podId: "pod-dev" });
    const nodeB = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { role: "reviewer", runtime: "codex", label: "QA", podId: "pod-dev" });
    rigRepo.addEdge(rig.id, nodeA.id, nodeB.id, "delegates_to");

    const sessA = sessionRegistry.registerSession(nodeA.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, sessA.id, "running");
    seedSeatBinding(sessionRegistry, nodeA.id, { tmuxSession: "dev-impl@my-rig" });

    const sessB = sessionRegistry.registerSession(nodeB.id, mintSessionName("dev-qa@my-rig"));
    forceSessionStatus(sessionRegistry, sessB.id, "running");
    seedSeatBinding(sessionRegistry, nodeB.id, { tmuxSession: "dev-qa@my-rig" });

    return { rig, nodeA, nodeB, sessA, sessB };
  }

  it("resolve by nodeId returns full identity including memberLabel, peers, edges", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    expect(result).not.toBeNull();
    expect(must(result).resolvedBy).toBe("node_id");
    expect(must(result).identity.logicalId).toBe("dev.impl");
    expect(must(result).identity.memberId).toBe("impl");
    expect(must(result).identity.memberLabel).toBe("Implementer");
    expect(must(result).identity.podNamespace).toBe("dev");
    expect(must(result).identity.sessionName).toBe("dev-impl@my-rig");
    expect(must(result).transcript.tailCommand).toBe("rig transcript dev-impl@my-rig --tail 100");
    expect(must(result).transcript.grepCommand).toBe("rig transcript dev-impl@my-rig --grep <pattern>");
    expect(must(result).identity.runtime).toBe("claude-code");
    expect(must(result).identity.rigName).toBe("my-rig");
  });

  it("resolve by sessionName returns same result", () => {
    seedRig();
    const result = svc.resolve({ sessionName: "dev-impl@my-rig" });

    expect(result).not.toBeNull();
    expect(must(result).resolvedBy).toBe("session_name");
    expect(must(result).identity.logicalId).toBe("dev.impl");
  });

  it("edges classified correctly as outgoing/incoming relative to queried node", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    // nodeA delegates_to nodeB → outgoing from A's perspective
    expect(must(result).edges.outgoing).toHaveLength(1);
    expect(must(must(result).edges.outgoing[0]).kind).toBe("delegates_to");
    expect(must(must(result).edges.outgoing[0]).to.logicalId).toBe("dev.qa");
    expect(must(result).edges.incoming).toHaveLength(0);
  });

  it("peers list excludes the queried node itself, uses current sessions", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    expect(must(result).peers).toHaveLength(1);
    expect(must(must(result).peers[0]).logicalId).toBe("dev.qa");
    expect(must(must(result).peers[0]).sessionName).toBe("dev-qa@my-rig");
    expect(must(must(result).peers[0]).podNamespace).toBe("dev");
    // Should NOT include self
    expect(must(result).peers.find((p) => p.logicalId === "dev.impl")).toBeUndefined();
  });

  // OPR.99.0.6.1 — the peers[] roster contract, stated and asserted.
  it("peers[] is the same-rig roster excluding self, independent of directional edges (the contract)", () => {
    const { rig, nodeA } = seedRig();
    // A third node with NO edge to/from the queried node: still a peer.
    rigRepo.addNode(rig.id, mintLogicalId("dev.unedged"), { role: "worker", runtime: "terminal", podId: "pod-dev" });

    const result = svc.resolve({ nodeId: nodeA.id });

    const peerIds = must(result).peers.map((p) => p.logicalId).sort();
    expect(peerIds).toEqual(["dev.qa", "dev.unedged"]);
    // dev.unedged has no directional relationship to dev.impl - membership in
    // peers[] is roster-based, not edge-based.
    expect(must(result).edges.outgoing.find((e) => e.to.logicalId === "dev.unedged")).toBeUndefined();
    expect(must(result).edges.incoming.find((e) => e.from.logicalId === "dev.unedged")).toBeUndefined();
    // Shape compat: the peer entry keys are unchanged (no rename/removal).
    expect(Object.keys(must(must(result).peers[0])).sort()).toEqual(
      ["logicalId", "memberId", "podId", "podNamespace", "reachable", "runtime", "sessionName"],
    );
  });

  describe("a peer whose session is not running is not offered as reachable", () => {
    // A peer mid-start (session row registered, never marked running), a peer whose session exited, and a
    // peer whose binding still names an exited session all carry a session NAME. Handing that name to
    // `rig send` / `rig capture` as a ready example points the agent at a seat that cannot answer.
    function seedPeer(logicalId: string, rigId: string, rows: { name: string; status: string }[], bindTmux?: string) {
      const node = rigRepo.addNode(mintRigId(rigId), mintLogicalId(logicalId), { role: "worker", runtime: "claude-code", podId: "pod-dev" });
      for (const row of rows) {
        const sess = sessionRegistry.registerSession(node.id, mintSessionName(row.name));
        forceSessionStatus(sessionRegistry, sess.id, row.status);
      }
      if (bindTmux) seedSeatBinding(sessionRegistry, node.id, { tmuxSession: bindTmux });
      return node;
    }

    function seedSelfWithRig() {
      const rig = rigRepo.createRig("my-rig");
      db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-dev", rig.id, "dev", "Development");
      const self = seedPeer("dev.impl", rig.id, [{ name: "dev-impl@my-rig", status: "running" }], "dev-impl@my-rig");
      return { rig, self };
    }

    it("a peer registered but never started (status unknown) is flagged and kept out of the command examples", () => {
      const { rig, self } = seedSelfWithRig();
      seedPeer("dev.starting", rig.id, [{ name: "dev-starting@my-rig", status: "unknown" }]);

      const result = must(svc.resolve({ nodeId: self.id }));

      expect(result.commands.sendExamples).toEqual([]);
      expect(result.commands.captureExamples).toEqual([]);
      const peer = must(result.peers.find((p) => p.logicalId === "dev.starting"));
      expect(peer.sessionName).toBe("dev-starting@my-rig");
      expect(peer.reachable).toBe(false);
    });

    it("a peer whose newest session exited is flagged and kept out of the command examples", () => {
      const { rig, self } = seedSelfWithRig();
      seedPeer("dev.gone", rig.id, [{ name: "dev-gone@my-rig", status: "exited" }]);

      const result = must(svc.resolve({ nodeId: self.id }));

      expect(result.commands.sendExamples).toEqual([]);
      expect(result.commands.captureExamples).toEqual([]);
      expect(must(result.peers.find((p) => p.logicalId === "dev.gone")).reachable).toBe(false);
    });

    it("a peer whose binding still names a session that has exited is flagged and kept out of the command examples", () => {
      const { rig, self } = seedSelfWithRig();
      seedPeer("dev.stale", rig.id, [{ name: "dev-stale@my-rig", status: "exited" }], "dev-stale@my-rig");

      const result = must(svc.resolve({ nodeId: self.id }));

      expect(result.commands.sendExamples).toEqual([]);
      expect(must(result.peers.find((p) => p.logicalId === "dev.stale")).reachable).toBe(false);
    });

    it("a running peer stays reachable and is the only one offered when others are not running", () => {
      const { rig, self } = seedSelfWithRig();
      seedPeer("dev.starting", rig.id, [{ name: "dev-starting@my-rig", status: "unknown" }]);
      seedPeer("dev.live", rig.id, [{ name: "dev-live@my-rig", status: "running" }], "dev-live@my-rig");

      const result = must(svc.resolve({ nodeId: self.id }));

      expect(must(result.peers.find((p) => p.logicalId === "dev.live")).reachable).toBe(true);
      expect(result.commands.sendExamples).toEqual(["rig send dev-live@my-rig 'message' --verify"]);
      expect(result.commands.captureExamples).toEqual(["rig capture dev-live@my-rig"]);
    });

    it("a peer with no session at all is not reachable", () => {
      const { rig, self } = seedSelfWithRig();
      rigRepo.addNode(rig.id, mintLogicalId("dev.unlaunched"), { role: "worker", runtime: "claude-code", podId: "pod-dev" });

      const result = must(svc.resolve({ nodeId: self.id }));

      const peer = must(result.peers.find((p) => p.logicalId === "dev.unlaunched"));
      expect(peer.sessionName).toBeNull();
      expect(peer.reachable).toBe(false);
    });

    it("a bound peer with no session row is not judged unreachable (no evidence it is down)", () => {
      const { rig, self } = seedSelfWithRig();
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.adopted"), { role: "worker", runtime: "claude-code", podId: "pod-dev" });
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-adopted@my-rig" });

      const result = must(svc.resolve({ nodeId: self.id }));

      expect(must(result.peers.find((p) => p.logicalId === "dev.adopted")).reachable).toBe(true);
      expect(result.commands.sendExamples).toEqual(["rig send dev-adopted@my-rig 'message' --verify"]);
    });

    it("a peer is judged by the session its binding names, not by a newer row of another name", () => {
      const { rig, self } = seedSelfWithRig();
      // Bound to a running session; a later row under a different name exited. The advertised name is live.
      seedPeer("dev.renamed", rig.id, [
        { name: "dev-renamed@my-rig", status: "running" },
        { name: "dev-renamed-old@my-rig", status: "exited" },
      ], "dev-renamed@my-rig");

      const result = must(svc.resolve({ nodeId: self.id }));

      const peer = must(result.peers.find((p) => p.logicalId === "dev.renamed"));
      expect(peer.sessionName).toBe("dev-renamed@my-rig");
      expect(peer.reachable).toBe(true);
    });

    it("a peer is judged by its own node's session row, not by another node's newer row under the same name", () => {
      const { rig, self } = seedSelfWithRig();
      // Two nodes share one session name. The peer's own row is running; a later row of the same name on
      // another node exited. Looking the name up without the node would read that other node's row.
      const peer = seedPeer("dev.shared", rig.id, [{ name: "dev-shared@my-rig", status: "running" }], "dev-shared@my-rig");
      seedPeer("dev.other", rig.id, [{ name: "dev-shared@my-rig", status: "exited" }]);

      const result = must(svc.resolve({ nodeId: self.id }));

      expect(peer.id).not.toBe(self.id);
      expect(must(result.peers.find((p) => p.logicalId === "dev.shared")).reachable).toBe(true);
    });

    describe("a running row whose tmux session is gone (killed out-of-band)", () => {
      // The seat identity reconciler (5s poll, one `tmux list-sessions`) persists verdicts; whoami reads that
      // table instead of shelling out to tmux. These rows seed the verdicts the reconciler would write.
      function verdict(nodeId: string, sessionName: string, over: Partial<SeatIdentityVerdict>): SeatIdentityVerdict {
        return {
          nodeId: mintNodeId(nodeId), sessionName, verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
          // Far-future observedAt: newer than any session row created by the fixture (never wall clock).
          evidence: { registeredPane: null, observedPid: null, observedCommand: null, matchedLayer: null },
          observedAt: parseInstant("2099-01-01T00:00:00.000Z"), ...over,
        };
      }

      it("is not reachable and not offered in command examples when the reconciler confirmed session_missing", () => {
        const { rig, self } = seedSelfWithRig();
        const dead = seedPeer("dev.killed", rig.id, [{ name: "dev-killed@my-rig", status: "running" }], "dev-killed@my-rig");
        seedPeer("dev.live", rig.id, [{ name: "dev-live@my-rig", status: "running" }], "dev-live@my-rig");
        new SeededSeatIdentityStore(db).upsert(verdict(dead.id, "dev-killed@my-rig", {}));

        const result = must(svc.resolve({ nodeId: self.id }));

        expect(must(result.peers.find((p) => p.logicalId === "dev.killed")).reachable).toBe(false);
        expect(must(result.peers.find((p) => p.logicalId === "dev.live")).reachable).toBe(true);
        expect(result.commands.sendExamples).toEqual(["rig send dev-live@my-rig 'message' --verify"]);
      });

      it("an hc-bound peer whose terminal the reconciler confirmed gone is not reachable (its verdict names the terminal address, its tmux_pane is NULL)", () => {
        const { rig, self } = seedSelfWithRig();
        const dead = seedPeer("dev.killed", rig.id, [{ name: "dev-killed@my-rig", status: "running" }], "dev-killed@my-rig");
        seedSeatBinding(sessionRegistry, dead.id, { attachmentType: "hc", terminalAddress: "t7" });
        seedPeer("dev.live", rig.id, [{ name: "dev-live@my-rig", status: "running" }], "dev-live@my-rig");
        new SeededSeatIdentityStore(db).upsert(verdict(dead.id, "dev-killed@my-rig", { evidence: { registeredPane: "t7", observedPid: null, observedCommand: null, matchedLayer: null } }));

        const result = must(svc.resolve({ nodeId: self.id }));

        expect(db.prepare("SELECT tmux_pane FROM bindings WHERE node_id = ?").get(dead.id)).toEqual({ tmux_pane: null });
        expect(must(result.peers.find((p) => p.logicalId === "dev.killed")).reachable).toBe(false);
        expect(must(result.peers.find((p) => p.logicalId === "dev.live")).reachable).toBe(true);
      });

      it("stays reachable on verdicts that do not prove the session gone (verified, tmux_unavailable, mismatch)", () => {
        const { rig, self } = seedSelfWithRig();
        const kinds: [string, Partial<SeatIdentityVerdict>][] = [
          ["ok", { verdict: "verified", reason: null, evidenceSource: null }],
          ["blip", { verdict: "tmux_unavailable", reason: "tmux_unavailable", evidenceSource: null }],
          ["squat", { verdict: "mismatch", reason: "process_identity_mismatch", evidenceSource: "pane_process" }],
        ];
        for (const [name, over] of kinds) {
          const node = seedPeer(`dev.${name}`, rig.id, [{ name: `dev-${name}@my-rig`, status: "running" }], `dev-${name}@my-rig`);
          new SeededSeatIdentityStore(db).upsert(verdict(node.id, `dev-${name}@my-rig`, over));
        }

        const result = must(svc.resolve({ nodeId: self.id }));

        for (const [name] of kinds) expect(must(result.peers.find((p) => p.logicalId === `dev.${name}`)).reachable).toBe(true);
      });

      it("ignores a session_missing verdict recorded for a different session name than the one advertised", () => {
        const { rig, self } = seedSelfWithRig();
        const node = seedPeer("dev.relaunched", rig.id, [{ name: "dev-relaunched-2@my-rig", status: "running" }], "dev-relaunched-2@my-rig");
        new SeededSeatIdentityStore(db).upsert(verdict(node.id, "dev-relaunched-1@my-rig", {}));

        const result = must(svc.resolve({ nodeId: self.id }));

        expect(must(result.peers.find((p) => p.logicalId === "dev.relaunched")).reachable).toBe(true);
      });

      it("a session_missing verdict for the newest row's session does not hide the peer when the binding advertises a different, running session", () => {
        const { rig, self } = seedSelfWithRig();
        const node = seedPeer("dev.split", rig.id, [
          { name: "dev-split@my-rig", status: "running" },
          { name: "dev-split-old@my-rig", status: "running" },
        ], "dev-split@my-rig");
        new SeededSeatIdentityStore(db).upsert(verdict(node.id, "dev-split-old@my-rig", {}));

        const peer = must(must(svc.resolve({ nodeId: self.id })).peers.find((p) => p.logicalId === "dev.split"));

        expect(peer.sessionName).toBe("dev-split@my-rig");
        expect(peer.reachable).toBe(true);
      });

      it("stays reachable on every pane-level verdict that leaves the session alive (pane_pid_gone, binding_pane_missing, pane_ambiguous)", () => {
        const { rig, self } = seedSelfWithRig();
        const kinds: [string, Partial<SeatIdentityVerdict>][] = [
          ["pidgone", { verdict: "pane_missing", reason: "pane_pid_gone", evidenceSource: "pane_process" }],
          ["nobind", { verdict: "binding_absent", reason: "binding_pane_missing" }],
          ["ambig", { verdict: "mismatch", reason: "pane_ambiguous", evidenceSource: "pane_process" }],
        ];
        for (const [name, over] of kinds) {
          const node = seedPeer(`dev.${name}`, rig.id, [{ name: `dev-${name}@my-rig`, status: "running" }], `dev-${name}@my-rig`);
          new SeededSeatIdentityStore(db).upsert(verdict(node.id, `dev-${name}@my-rig`, over));
        }

        const result = must(svc.resolve({ nodeId: self.id }));

        for (const [name] of kinds) expect(must(result.peers.find((p) => p.logicalId === `dev.${name}`)).reachable).toBe(true);
      });

      it("a session_missing verdict older than the current session (killed, then relaunched under the same name) does not hide the peer", () => {
        const { rig, self } = seedSelfWithRig();
        const node = seedPeer("dev.relaunch", rig.id, [
          { name: "dev-relaunch@my-rig", status: "exited" },
          { name: "dev-relaunch@my-rig", status: "running" },
        ], "dev-relaunch@my-rig");
        new SeededSeatIdentityStore(db).upsert(verdict(node.id, "dev-relaunch@my-rig", { observedAt: parseInstant("2020-01-01T00:00:00.000Z") }));

        const result = must(svc.resolve({ nodeId: self.id }));

        expect(must(result.peers.find((p) => p.logicalId === "dev.relaunch")).reachable).toBe(true);
        expect(result.commands.sendExamples).toContain("rig send dev-relaunch@my-rig 'message' --verify");
      });

      it("a session_missing verdict recorded against a different registered pane than the current binding's does not hide the peer", () => {
        const { rig, self } = seedSelfWithRig();
        const node = seedPeer("dev.repaned", rig.id, [{ name: "dev-repaned@my-rig", status: "running" }], "dev-repaned@my-rig");
        db.prepare("UPDATE bindings SET tmux_pane = '%7' WHERE node_id = ?").run(node.id);
        new SeededSeatIdentityStore(db).upsert(verdict(node.id, "dev-repaned@my-rig", {
          evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
        }));

        expect(must(must(svc.resolve({ nodeId: self.id })).peers.find((p) => p.logicalId === "dev.repaned")).reachable).toBe(true);

        // Control: the same verdict against the matching pane does hide it.
        new SeededSeatIdentityStore(db).upsert(verdict(node.id, "dev-repaned@my-rig", {
          evidence: { registeredPane: "%7", observedPid: null, observedCommand: null, matchedLayer: null },
        }));
        expect(must(must(svc.resolve({ nodeId: self.id })).peers.find((p) => p.logicalId === "dev.repaned")).reachable).toBe(false);
      });

      it("a session_missing verdict observed before the seat's handover does not hide the peer", () => {
        const { rig, self } = seedSelfWithRig();
        const node = seedPeer("dev.handed", rig.id, [{ name: "dev-handed@my-rig", status: "running" }], "dev-handed@my-rig");
        db.prepare("UPDATE nodes SET handover_at = ? WHERE id = ?").run("2098-06-01T00:00:00.000Z", node.id);
        new SeededSeatIdentityStore(db).upsert(verdict(node.id, "dev-handed@my-rig", { observedAt: parseInstant("2098-01-01T00:00:00.000Z") }));

        expect(must(must(svc.resolve({ nodeId: self.id })).peers.find((p) => p.logicalId === "dev.handed")).reachable).toBe(true);
      });

      it("peersNote states that running-but-missing is judged from the reconciler's last verdict, not a live probe", () => {
        const { self } = seedSelfWithRig();
        const note = must(svc.resolve({ nodeId: self.id })).peersNote;
        expect(note).toContain("reachable");
        expect(note).toContain("seat identity reconciler");
        expect(note).toContain("refreshed every ~5s, not a live tmux probe");
        expect(note).toContain("killed within the last ~5s can still read true");
        expect(note).toContain("a stale verdict");
      });
    });

    it("a relaunched seat is judged by the session it now names, not by the exited one before it", () => {
      const { rig, self } = seedSelfWithRig();
      seedPeer("dev.back", rig.id, [
        { name: "dev-back@my-rig", status: "exited" },
        { name: "dev-back@my-rig", status: "running" },
      ]);

      const result = must(svc.resolve({ nodeId: self.id }));

      expect(must(result.peers.find((p) => p.logicalId === "dev.back")).reachable).toBe(true);
    });
  });

  it("result carries the additive peersNote stating the corrected meaning", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    expect(must(result).peersNote).toContain("roster excluding self");
    expect(must(result).peersNote).toContain("edges");
    expect(must(result).peersNote).toContain("rig ps --nodes");
  });

  it("emits NO roster/podRoster field (advisor ruling: peers[] already IS the roster)", () => {
    const { nodeA } = seedRig();
    const result = svc.resolve({ nodeId: nodeA.id });

    expect(Reflect.get(must(result), "roster")).toBeUndefined();
    expect(Reflect.get(must(result), "podRoster")).toBeUndefined();
  });

  it("unknown nodeId returns null", () => {
    seedRig();
    const result = svc.resolve({ nodeId: mintNodeId("nonexistent") });
    expect(result).toBeNull();
  });

  it("session name matching multiple rigs returns ambiguous error", () => {
    // Create two rigs with same session name
    const rig1 = rigRepo.createRig("rig-a");
    const node1 = rigRepo.addNode(rig1.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node1.id, mintSessionName("dev-impl@shared"));

    const rig2 = rigRepo.createRig("rig-b");
    const node2 = rigRepo.addNode(rig2.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node2.id, mintSessionName("dev-impl@shared"));

    expect(() => svc.resolve({ sessionName: "dev-impl@shared" })).toThrow("Session 'dev-impl@shared' is ambiguous — found in 2 rigs. Use --node-id instead.");
  });

  describe("archived rigs do not compete with a live rig for a session name", () => {
    const NAME = "exec-cos@eztrack";

    function seatIn(rigName: string, archive: boolean) {
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(node.id, mintSessionName(NAME));
      if (archive) expect(rigRepo.archiveRig(rig.id)).toBe(true);
      return { rig, node };
    }

    it("resolves to the live rig when an older archived rig has the same session name", () => {
      const archived = seatIn("eztrack-old", true);
      const live = seatIn("eztrack", false);

      const result = svc.resolve({ sessionName: NAME });

      expect(must(result).identity.nodeId).toBe(live.node.id);
      expect(must(result).identity.rigId).toBe(live.rig.id);
      expect(must(result).identity.nodeId).not.toBe(archived.node.id);
    });

    it("resolves to the live rig when the archived rig's session row is the newest", () => {
      const live = seatIn("eztrack", false);
      const archived = seatIn("eztrack-old", true);

      const result = svc.resolve({ sessionName: NAME });

      expect(must(result).identity.nodeId).toBe(live.node.id);
      expect(must(result).identity.nodeId).not.toBe(archived.node.id);
    });

    it("still reports ambiguity when two live rigs share the name alongside an archived one", () => {
      seatIn("eztrack-old", true);
      seatIn("eztrack-a", false);
      seatIn("eztrack-b", false);

      expect(() => svc.resolve({ sessionName: NAME })).toThrow(/ambiguous — found in 2 rigs/);
    });

    it("keeps resolving the archived seat when it is the only match", () => {
      const archived = seatIn("eztrack-old", true);

      const result = svc.resolve({ sessionName: NAME });

      expect(must(result).identity.nodeId).toBe(archived.node.id);
    });

    it("keeps reporting ambiguity when the only matches are in two archived rigs", () => {
      seatIn("eztrack-old-1", true);
      seatIn("eztrack-old-2", true);

      expect(() => svc.resolve({ sessionName: NAME })).toThrow(/ambiguous — found in 2 rigs/);
    });

    // A session row whose node or rig row is gone belongs to no rig, so it neither answers for
    // the name nor counts toward ambiguity. Its id sorts newest so ordering cannot hide it.
    it.each(["node", "rig"] as const)("ignores a session whose %s row is gone beside an archived rig", (gone) => {
      const archived = seatIn("eztrack-old", true);
      const ghostRig = rigRepo.createRig("ghost");
      const ghostNode = rigRepo.addNode(ghostRig.id, mintLogicalId("exec.ghost"), { role: "orchestrator", runtime: "claude-code" });
      db.pragma("foreign_keys = OFF");
      db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)").run("ZZZZZZZZZZZZZZZZZZZZZZZZZZ", ghostNode.id, NAME);
      if (gone === "node") db.prepare("DELETE FROM nodes WHERE id = ?").run(ghostNode.id);
      else db.prepare("DELETE FROM rigs WHERE id = ?").run(ghostRig.id);
      db.pragma("foreign_keys = ON");

      const result = svc.resolve({ sessionName: NAME });

      expect(must(result).identity.nodeId).toBe(archived.node.id);
    });

    // Two nodes in one rig are ambiguous regardless of their session-row order.
    // Ids are written explicitly: ulid() is not ordered within a millisecond.
    it.each([
      ["the later-created node holds the newest session row", true],
      ["the earlier-created node holds the newest session row", false],
    ] as const)("refuses the ambiguous nodes when %s", (_label, laterIsNewest) => {
      const rig = rigRepo.createRig("eztrack");
      const first = rigRepo.addNode(rig.id, mintLogicalId("exec.cos-a"), { role: "orchestrator", runtime: "claude-code" });
      const second = rigRepo.addNode(rig.id, mintLogicalId("exec.cos-b"), { role: "orchestrator", runtime: "claude-code" });
      const [older, newer] = laterIsNewest ? [first, second] : [second, first];
      const insert = db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)");
      insert.run("00000000000000000000000001", older.id, NAME);
      insert.run("00000000000000000000000002", newer.id, NAME);

      expect(() => svc.resolve({ sessionName: NAME })).toThrow(/ambiguous.*2 seats/);
    });
  });

  it("resolve surfaces external_cli attachment type and external session name", () => {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, mintLogicalId("orch1.lead"), { role: "orchestrator", runtime: "claude-code" });
    sessionRegistry.registerClaimedSession(node.id, "orch1-lead@rigged-buildout");
    seedSeatBinding(sessionRegistry, node.id, {
      attachmentType: "external_cli",
      externalSessionName: mintSessionName("orch1-lead@rigged-buildout"),
    });

    const result = svc.resolve({ nodeId: node.id });

    expect(result).not.toBeNull();
    expect(must(result).identity.attachmentType).toBe("external_cli");
    expect(must(result).identity.sessionName).toBe("orch1-lead@rigged-buildout");
  });

  it("resolve returns null session and no transcript affordances for an unbound node", () => {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      role: "worker",
      runtime: "claude-code",
    });

    const result = svc.resolve({ nodeId: node.id });

    expect(result).not.toBeNull();
    expect(must(result).identity.sessionName).toBeNull();
    expect(must(result).transcript.enabled).toBe(false);
    expect(must(result).transcript.path).toBeNull();
    expect(must(result).transcript.tailCommand).toBeNull();
    expect(must(result).transcript.grepCommand).toBeNull();
    expect(must(result).commands.sendExamples).toEqual([]);
    expect(must(result).commands.captureExamples).toEqual([]);
  });

  // --- PL-012 Token / Context Usage Surface v0: runtimeContext block ---

  it("PL-012: claude-code seat surfaces runtimeContext with resumeToken from sessions table", () => {
    const { nodeA, sessA } = seedRig();
    db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("claude-resume-abc", sessA.id);
    const result = svc.resolve({ nodeId: nodeA.id });
    expect(result).not.toBeNull();
    const ctx = must(result).runtimeContext;
    expect(ctx).not.toBeNull();
    expect(ctx?.runtime).toBe("claude-code");
    if (ctx?.runtime === "claude-code") {
      expect(ctx.resumeToken).toBe("claude-resume-abc");
    }
  });

  it("PL-012: codex seat with no captured thread surfaces threadId null", () => {
    const { nodeB } = seedRig();
    const result = svc.resolve({ nodeId: nodeB.id });
    expect(result).not.toBeNull();
    const ctx = must(result).runtimeContext;
    expect(ctx?.runtime).toBe("codex");
    if (ctx?.runtime === "codex") {
      expect(ctx.threadId).toBeNull();
      expect(ctx.conversationId).toBeNull();
    }
  });

  it("#122: codex seat surfaces its captured thread id from the stored resume token", () => {
    const { nodeB, sessB } = seedRig();
    updateResumeToken(sessionRegistry, sessB.id, "codex_id", "019a-codex-thread");
    const result = svc.resolve({ nodeId: nodeB.id });
    const ctx = must(result).runtimeContext;
    expect(ctx?.runtime).toBe("codex");
    if (ctx?.runtime === "codex") {
      expect(ctx.threadId).toBe("019a-codex-thread");
      expect(ctx.conversationId).toBeNull();
    }
  });

  it("#122: codex seat keeps threadId null for an unverified resume attempt or a failed probe", () => {
    const { nodeB, sessB } = seedRig();
    sessionRegistry.recordResumeAttempt(sessB.id, "codex_id", "019a-attempted");
    const attempted = svc.resolve({ nodeId: nodeB.id });
    const attemptedCtx = must(attempted).runtimeContext;
    expect(attemptedCtx?.runtime).toBe("codex");
    if (attemptedCtx?.runtime === "codex") {
      expect(attemptedCtx.threadId).toBeNull();
    }

    sessionRegistry.markResumeProbeResult(sessB.id, "not_resumable");
    const failed = svc.resolve({ nodeId: nodeB.id });
    const failedCtx = must(failed).runtimeContext;
    if (failedCtx?.runtime === "codex") {
      expect(failedCtx.threadId).toBeNull();
    }
  });

  it("PL-012: terminal runtime surfaces null runtimeContext (no conversation)", () => {
    const rig = rigRepo.createRig("term-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("tools.shell"), { role: "worker", runtime: "terminal", label: "Shell" });
    const result = svc.resolve({ nodeId: node.id });
    expect(result).not.toBeNull();
    expect(must(result).runtimeContext).toBeNull();
  });

  it("PL-012: unknown runtime surfaces null runtimeContext (honest degradation)", () => {
    const rig = rigRepo.createRig("future-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("future.experimental"), { role: "worker", runtime: "future-runtime-xyz", label: "Future" });
    const result = svc.resolve({ nodeId: node.id });
    expect(result).not.toBeNull();
    expect(must(result).runtimeContext).toBeNull();
  });

  // --- OPR.0.4.0.27 AC-4: compact skips the contextUsage/runtimeContext compute ---

  const sampleContextUsage = {
    availability: "known" as const,
    totalInputTokens: 10,
    totalOutputTokens: 5,
    sampledAt: "2026-06-20T00:00:00Z",
  };

  it("AC-4: compact resolve does NOT call the contextUsageStore lookup and omits contextUsage/runtimeContext", () => {
    const getForNode = vi.fn<ContextUsageStore["getForNode"]>(() => stubOf<ReturnType<ContextUsageStore["getForNode"]>>(sampleContextUsage));
    const svcWithCtx = new WhoamiService({ sessionNames: new SqliteSessionNameLookup(db), env: {}, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db), contextUsageStore: stubOf<ContextUsageStore>({ getForNode }) });
    const { nodeA } = seedRig();

    const result = svcWithCtx.resolve({ nodeId: nodeA.id, compact: true });

    expect(result).not.toBeNull();
    // The look-above win: the per-call contextUsageStore lookup is never performed.
    expect(getForNode).not.toHaveBeenCalled();
    expect(must(result).contextUsage).toBeUndefined();
    expect(must(result).runtimeContext).toBeUndefined();
  });

  it("AC-4 back-compat: full (no compact) performs the contextUsage lookup and builds runtimeContext", () => {
    const getForNode = vi.fn<ContextUsageStore["getForNode"]>(() => stubOf<ReturnType<ContextUsageStore["getForNode"]>>(sampleContextUsage));
    const svcWithCtx = new WhoamiService({ sessionNames: new SqliteSessionNameLookup(db), env: {}, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db), contextUsageStore: stubOf<ContextUsageStore>({ getForNode }) });
    const { nodeA } = seedRig();

    const result = svcWithCtx.resolve({ nodeId: nodeA.id });

    expect(result).not.toBeNull();
    expect(getForNode).toHaveBeenCalledTimes(1);
    expect(must(result).contextUsage).toEqual(sampleContextUsage);
    // nodeA is claude-code -> runtimeContext is built (not skipped).
    expect(must(result).runtimeContext).not.toBeNull();
    expect(must(result).runtimeContext?.runtime).toBe("claude-code");
  });
});

describe("WhoamiService: the injected OPENRIG_TARGET_REPO picks the active repo", () => {
  function activeRepoWith(env: Record<string, string>): string | null | undefined {
    const db = setupDb();
    migrate(db, [workspacePrimitiveSchema]);
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigRepo.createRig("repo-rig");
      new SqliteRigRepositoryRecords(db).setRigWorkspace(rig.id, {
        workspaceRoot: "/workspace",
        repos: [{ name: "app", path: "/workspace/app", kind: "project" }, { name: "docs", path: "/workspace/docs", kind: "knowledge" }],
        defaultRepo: "app",
      });
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code", cwd: "/workspace/app" });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@repo-rig"));
      forceSessionStatus(sessionRegistry, sess.id, "running");
      const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: "/tmp/transcripts", enabled: true, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
      const svc = new WhoamiService({ sessionNames: new SqliteSessionNameLookup(db), env, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db) });
      return svc.resolve({ nodeId: node.id })?.workspace?.activeRepo;
    } finally {
      db.close();
    }
  }
  it("a non-empty injected OPENRIG_TARGET_REPO wins over the rig's default repo", () => {
    expect(activeRepoWith({ OPENRIG_TARGET_REPO: "docs" })).toBe("docs");
  });
  it("with no injected value the rig's default repo is the active one", () => {
    expect(activeRepoWith({})).toBe("app");
  });
});
