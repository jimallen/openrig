import { expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import * as seatLostHealth from "../src/domain/seat-lost-health.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import type { PendingRenewal } from "../src/domain/seat-pending-renewal.js";
import { instantOf } from "../src/domain/time-values.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { stubOf } from "./helpers/tmux-stub.js";

function detailOf(row: PendingRenewal | undefined): unknown {
  return row && "detail" in row ? row.detail : undefined;
}

it("a deferred agy handover reaches its guarded cutover after two idle sweeps", async () => {
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  const inventory = vi.spyOn(seatLostHealth, "inventoryOfLiveRigsWithActivity");
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve(""), pluginReleaseClient: null });
  try {
    const { deps, app } = daemon;
    const runner = deps.pendingRenewalRunner;
    const store = deps.pendingRenewals;
    const activity = deps.agentActivityStore;
    if (!runner || !store || !activity) throw new Error("pending renewal dependencies not wired");
    const rig = deps.rigRepo.createRig("renewal-rig");
    const node = deps.rigRepo.addNode(rig.id, logicalId("build.impl"), { runtime: "agy" });
    const seat = sessionName("build-impl@renewal-rig");
    const session = deps.sessionRegistry.registerSession(node.id, seat);
    forceSessionStatus(deps.sessionRegistry, session.id, "running");
    seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: seat });
    const now = instantOf(new Date());
    const idle: AgentActivity = { state: "idle", reason: "Stop", evidenceSource: "runtime_hook", sampledAt: now, eventAt: now, evidence: "Stop", rawEvent: "Stop", runtime: "agy" };
    const entry = stubOf<NodeInventoryEntry>({ nodeId: node.id, rigId: rig.id, rigName: "renewal-rig", logicalId: logicalId("build.impl"), canonicalSessionName: seat, runtime: "agy", sessionStatus: "running", startupStatus: "ready", agentActivity: idle });
    inventory.mockResolvedValue([entry]);
    vi.spyOn(activity, "recentRecorded").mockReturnValue([idle]);
    const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({ ok: await beforeCutover() }));
    runner.bind({ hold: () => Promise.resolve(null), handover });
    const request = () => app.request(`/api/seat/handover/${encodeURIComponent(seat)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "test refresh" }),
    });
    const response = await request();
    expect(response.status).toBe(202);
    await runner.tick();
    expect(handover).not.toHaveBeenCalled();
    expect(store.list(seat)[0]?.state).toBe("pending");
    expect(detailOf(store.list(seat)[0])).toContain("idle once");
    await runner.tick();
    expect(handover).toHaveBeenCalledTimes(1);
    expect(store.list(seat)[0]).toMatchObject({ state: "completed" });

    // An unregistered runtime is unknown evidence, not an unsupported-but-observed adapter.
    handover.mockClear();
    entry.runtime = "missing-runtime";
    expect((await request()).status).toBe(202);
    await runner.tick();
    await runner.tick();
    expect(handover).not.toHaveBeenCalled();
    const missing = store.list(seat).at(-1);
    expect(missing?.state).toBe("pending");
    expect(detailOf(missing)).toContain("background jobs could not be read");
    if (!missing) throw new Error("missing pending request");
    expect(store.cancel(missing.id)).toBe(true);

    // A subsequently registered adapter uses the same conservative two-sweep path.
    const adapters = deps.runtimeAdapters;
    const agy = adapters?.["agy"];
    if (!adapters || !agy) throw new Error("agy adapter not registered");
    adapters["future-runtime"] = agy;
    entry.runtime = "future-runtime";
    expect((await request()).status).toBe(202);
    await runner.tick();
    expect(handover).not.toHaveBeenCalled();
    await runner.tick();
    expect(handover).toHaveBeenCalledTimes(1);
    expect(store.list(seat).at(-1)).toMatchObject({ state: "completed" });

    // A Claude job read without a pane remains failed, not merely unsupported.
    handover.mockClear();
    entry.runtime = "claude-code";
    expect((await request()).status).toBe(202);
    await runner.tick();
    await runner.tick();
    expect(handover).not.toHaveBeenCalled();
    expect(store.list(seat).at(-1)?.state).toBe("pending");
    expect(detailOf(store.list(seat).at(-1))).toContain("background jobs could not be read");
  } finally {
    daemon.db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, 60_000);
