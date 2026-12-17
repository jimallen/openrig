// workspaces-pocg.9.22: the startup route's seat-consent, seat-startup-revision and startup-exclusion reads go through the instance's
// startup bundle (StartupReadPorts, composed once at src/startup.ts and set on the context by server.ts), never through the raw
// database handle. Each row drives the real app and replaces one bundle member, so a route that went back to the handle fails it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { consentRevision, type ConsentState } from "../src/domain/seat/seat-start-consent.js";
import { defaultProbeRuntimes } from "../src/domain/kernel-boot.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

vi.mock("../src/domain/kernel-boot.js", async (original) => ({ ...await original<typeof import("../src/domain/kernel-boot.js")>(), defaultProbeRuntimes: vi.fn(() => Promise.resolve({ codex: "ok", claudeCode: "ok" })) }));

/** A consent state no database row could produce, so a revision derived from it can only have come from the injected reader. */
const INJECTED: ConsentState = { node: { injected: "pocg.9.22" }, history: [], context: null };

describe("startup route reads consent, revision and exclusion from the instance's startup bundle (workspaces-pocg.9.22)", () => {
  let db: ReturnType<typeof createFullTestDb>;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "ok" }); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function seat() {
    const rig = setup.rigRepo.createRig("selected");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), { runtime: "codex", model: "configured-model" });
    setup.tmuxAdapter.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
    return { rig, node };
  }
  /** The bundle's members by name; the objects are the bundle's own, so a spy on one is the one the route reads. */
  const bundle = (): Record<string, unknown> => Object.fromEntries(Object.entries(setup.restoreOrchestrator.startupStore));
  function injectConsent() {
    const reader = bundle()["consentState"] as { read: (nodeId: string) => ConsentState } | undefined;
    expect(reader, "the startup bundle carries the consent reader").toBeDefined();
    return vi.spyOn(must(reader), "read").mockReturnValue(INJECTED);
  }
  function post(rigId: string, body: Record<string, unknown>) {
    return setup.app.request(`/api/startup/${rigId}/operator.agent`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }

  it("GET /:rigId derives each seat's revision from the injected consent reader", async () => {
    const { rig, node } = seat();
    const read = injectConsent();
    const res = await setup.app.request(`/api/startup/${rig.id}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { seats: { nodeId: string; revision: string }[] };
    expect(body.seats.find((s) => s.nodeId === node.id)?.revision).toBe(consentRevision(INJECTED));
    expect(read).toHaveBeenCalledWith(node.id);
  });

  it("POST /:rigId/:logicalId judges the displayed revision against the injected consent reader", async () => {
    const { rig, node } = seat();
    const read = injectConsent();
    const stale = await (await post(rig.id, { action: "fresh", revision: "a revision nobody displayed" })).json() as Record<string, unknown>;
    expect(stale).toMatchObject({ ok: false, code: "selection_changed" });
    const current = await (await post(rig.id, { action: "fresh", revision: consentRevision(INJECTED) })).json() as Record<string, unknown>;
    expect(current["code"]).not.toBe("selection_changed");
    expect(read).toHaveBeenCalledWith(node.id);
  });

  it("an operation held in the instance's startup operations makes the same seat's POST answer operation_in_progress", async () => {
    const { rig, node } = seat();
    const operations = bundle()["operations"] as { exclusive: <T>(key: string, action: () => Promise<T>) => Promise<unknown> } | undefined;
    expect(operations, "the startup bundle carries the startup operations").toBeDefined();
    let release!: () => void;
    const held = must(operations).exclusive(node.id, () => new Promise<void>((resolve) => { release = resolve; }));
    const busy = await post(rig.id, { action: "fresh", revision: "any" });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ ok: false, code: "operation_in_progress", message: "This operation is already running. Refresh to reconcile its result." });
    release();
    await held;
    const after = await post(rig.id, { action: "fresh", revision: "any" });
    expect((await after.json() as Record<string, unknown>)["code"]).not.toBe("operation_in_progress");
  });
});
