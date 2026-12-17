import { systemClock } from "../src/adapters/system-clock.js";
// V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
//
// GET /api/kernel/status route tests. Verifies the route surfaces the
// tracker's state via a stable JSON envelope and 503s cleanly when no
// tracker is wired.

import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { kernelStatusRoutes } from "../src/routes/kernel-status.js";
import { KernelBootTracker } from "../src/domain/kernel-boot-tracker.js";
import type { EventBus } from "../src/domain/event-bus.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

type RigRow = ReturnType<RigRepository["listRigs"]>[number];
type NodeRow = NonNullable<ReturnType<RigRepository["getRig"]>>["nodes"][number];
type SessionRow = ReturnType<SessionRecords["sessionsOfRig"]>[number];

function mountWithTracker(tracker: KernelBootTracker | undefined) {
  const app: Hono<{ Variables: { kernelBootTracker: KernelBootTracker | undefined } }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("kernelBootTracker", tracker);
    await next();
  });
  app.route("/api/kernel", kernelStatusRoutes);
  return app;
}

function makeTracker(opts: {
  rigs?: { id: string; name: string }[];
  sessionsByRig?: Record<string, { sessionName: string; runtime: string; startupStatus: string; logicalId?: string }[]>;
} = {}) {
  const eventBus = stubOf<EventBus>({ emit: () => stubOf<ReturnType<EventBus["emit"]>>({}) });
  // One node per session name; the runtime and the spec's `pod.member` (logicalId) live on the node row.
  const sessionRecords = stubOf<SessionRecords>({
    sessionsOfRig: (rigId: string) => (opts.sessionsByRig?.[rigId] ?? []).map((s, i) => stubOf<SessionRow>({
      sessionName: mintSessionName(s.sessionName),
      startupStatus: s.startupStatus as SessionRow["startupStatus"],
      nodeId: mintNodeId(s.sessionName),
      id: `session-${String(i)}`,
      createdAt: timeTextOf(`2026-10-08T00:00:0${String(i)}Z`),
    })),
  });
  const toRig = (r: { id: string; name: string }) => stubOf<RigRow>({ id: mintRigId(r.id), name: r.name });
  const rigRepo = stubOf<RigRepository>({
    listRigs: () => (opts.rigs ?? []).map(toRig),
    findRigsByName: (name: string) => (opts.rigs ?? []).filter((r) => r.name === name).map(toRig),
    findUnarchivedRigsByName: (name: string) => (opts.rigs ?? []).filter((r) => r.name === name).map(toRig),
    getRig: (rigId: string) => {
      const found = (opts.rigs ?? []).find((r) => r.id === rigId);
      return found ? {
        rig: toRig(found),
        nodes: (opts.sessionsByRig?.[rigId] ?? []).map((s) => stubOf<NodeRow>({ id: mintNodeId(s.sessionName), logicalId: mintLogicalId(s.logicalId ?? s.sessionName), runtime: s.runtime })),
        edges: [],
      } : null;
    },
  });
  return new KernelBootTracker({ clock: systemClock, eventBus, sessionRecords, rigRepo, degradedTimeoutMs: 0 });
}

interface KernelStatusBody {
  error?: string;
  message?: string;
  kernel_state?: string;
  agents?: { session_name: string; runtime: string; startup_status: string }[];
  first_unready_since?: string | null;
  variant?: string | null;
  detail?: string | null;
  last_boot_failure?: { state: string; detail: string } | null;
}

describe("GET /api/kernel/status", () => {
  it("returns 503 with a clear error when no tracker is wired", async () => {
    const app = mountWithTracker(undefined);
    const res = await app.request("/api/kernel/status");
    expect(res.status).toBe(503);
    const body = (await res.json()) as KernelStatusBody;
    expect(body.error).toBe("kernel_boot_tracker_unavailable");
    expect(body.message).toContain("Kernel-boot tracker not wired");
  });

  it("returns 200 with skipped envelope for a fresh tracker", async () => {
    const app = mountWithTracker(makeTracker());
    const res = await app.request("/api/kernel/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as KernelStatusBody;
    expect(body.kernel_state).toBe("skipped");
    expect(body.agents).toEqual([]);
    expect(body.first_unready_since).toBeNull();
    expect(body.variant).toBeNull();
    expect(body.detail).toBeNull();
    expect(body.last_boot_failure).toBeNull();
  });

  it("returns 200 with auth_blocked envelope when tracker is auth-blocked", async () => {
    const tracker = makeTracker();
    tracker.setAuthBlocked("Error: ...\nReason: ...\nFix: ...");
    const app = mountWithTracker(tracker);
    const res = await app.request("/api/kernel/status");
    const body = (await res.json()) as KernelStatusBody;
    expect(body.kernel_state).toBe("auth_blocked");
    expect(body.detail).toContain("Error:");
  });

  it("projects agents[] with snake_case keys from tracker getStatus()", async () => {
    const rigId = "rig-kernel-route-1";
    const tracker = makeTracker({
      rigs: [{ id: rigId, name: "kernel" }],
      sessionsByRig: {
        [rigId]: [
          { sessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "ready" },
          { sessionName: "operator-agent@kernel", runtime: "codex", startupStatus: "pending" },
        ],
      },
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "completed", stages: [], errors: [], warnings: [],
    }));
    await new Promise<void>((r) => setImmediate(r));
    const app = mountWithTracker(tracker);
    const res = await app.request("/api/kernel/status");
    const body = (await res.json()) as KernelStatusBody;
    expect(body.kernel_state).toBe("partial_ready");
    expect(body.variant).toBe("rig.yaml");
    expect(body.agents).toHaveLength(2);
    expect(must(body.agents)[0]).toMatchObject({
      session_name: "advisor-lead@kernel",
      runtime: "claude-code",
      startup_status: "ready",
    });
    expect(body.first_unready_since).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    tracker.stop();
  });

  it("reports ready with last_boot_failure once a failed boot's expected seats are all ready (#1042)", async () => {
    const rigId = "rig-kernel-route-recovered";
    const sessions = [
      { sessionName: "operator-agent@kernel", runtime: "claude-code", startupStatus: "ready", logicalId: "operator.agent" },
      { sessionName: "queue-worker@kernel", runtime: "codex", startupStatus: "ready", logicalId: "queue.worker" },
    ];
    const tracker = makeTracker({ rigs: [{ id: rigId, name: "kernel" }], sessionsByRig: { [rigId]: sessions } });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "failed", stages: [], errors: ["startup gate timed out after 30s"], warnings: [],
    }), ["operator.agent", "queue.worker"]);
    await new Promise<void>((r) => setImmediate(r));
    const body = (await (await mountWithTracker(tracker).request("/api/kernel/status")).json()) as KernelStatusBody;
    expect(body.kernel_state).toBe("ready");
    expect(body.detail).toBeNull();
    expect(body.last_boot_failure).toMatchObject({ state: "bootstrap_failed", detail: "startup gate timed out after 30s" });
    tracker.stop();
  });
});
