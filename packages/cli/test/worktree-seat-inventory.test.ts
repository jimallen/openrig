import { describe, expect, it, vi } from "vitest";
import { worktreeSeatInventory, type WorktreeSeatInventoryDeps } from "../src/worktree-seat-inventory.js";

function fixture(over: Partial<WorktreeSeatInventoryDeps> = {}) {
  const request = vi.fn(() => Promise.resolve({ status: 200, data: { sessions: ["stopped@rig"], nodeIds: ["01M8NX6AYH5V8XB1ZQJ356XVAN"] } }));
  return { request, inventory: worktreeSeatInventory({ recordedUrl: () => "http://127.0.0.1:7433", localAddresses: () => [], request, ...over }) };
}

describe("GC seat inventory adapter", () => {
  it("reads the recorded local daemon on every call", async () => {
    const { request, inventory } = fixture();
    expect(await inventory.read()).toEqual({ ok: true, value: { sessions: ["stopped@rig"], nodeIds: ["01M8NX6AYH5V8XB1ZQJ356XVAN"] } });
    await inventory.read();
    expect(request.mock.calls).toEqual([["http://127.0.0.1:7433"], ["http://127.0.0.1:7433"]]);
  });
  it("refuses an unrecorded or remote daemon without a request", async () => {
    for (const recordedUrl of [() => undefined, () => "http://192.0.2.1:7433"]) {
      const { request, inventory } = fixture({ recordedUrl });
      expect((await inventory.read()).ok).toBe(false);
      expect(request).not.toHaveBeenCalled();
    }
  });
  it.each([
    { status: 404, data: {} }, { status: 200, data: {} }, { status: 200, data: { sessions: [1], nodeIds: [] } },
  ])("fails closed on an unavailable or malformed response", async (response) => {
    const { inventory } = fixture({ request: () => Promise.resolve(response) });
    expect((await inventory.read()).ok).toBe(false);
  });
  it("keeps the existing status-only error when no guidance is present", async () => {
    const { inventory } = fixture({ request: () => Promise.resolve({ status: 403, data: { error: "unavailable" } }) });
    expect(await inventory.read()).toEqual({ ok: false, error: "seat inventory unavailable (HTTP 403)" });
  });
  it("fails closed when the daemon request throws", async () => {
    const { inventory } = fixture({ request: () => Promise.reject(new Error("offline")) });
    expect(await inventory.read()).toEqual({ ok: false, error: "offline" });
  });
  it("parses optional verified and unverified caller fields and fails closed on malformed caller", async () => {
    const verified = fixture({
      request: () => Promise.resolve({
        status: 200,
        data: { sessions: ["a@rig"], nodeIds: ["01J00000000000000000000001"], caller: { verified: true, session: "a@rig", nodeId: "01J00000000000000000000001" } },
      }),
    });
    expect(await verified.inventory.read()).toEqual({
      ok: true,
      value: { sessions: ["a@rig"], nodeIds: ["01J00000000000000000000001"], caller: { verified: true, session: "a@rig", nodeId: "01J00000000000000000000001" } },
    });

    const unverified = fixture({
      request: () => Promise.resolve({
        status: 200,
        data: { sessions: ["a@rig"], nodeIds: ["01J00000000000000000000001"], caller: { verified: false, reason: "revoked" } },
      }),
    });
    expect(await unverified.inventory.read()).toEqual({
      ok: true,
      value: { sessions: ["a@rig"], nodeIds: ["01J00000000000000000000001"], caller: { verified: false, reason: "revoked" } },
    });

    for (const badCaller of [null, "bad", { verified: true }, { verified: false }, { verified: "yes" }]) {
      const bad = fixture({
        request: () => Promise.resolve({ status: 200, data: { sessions: [], nodeIds: [], caller: badCaller } }),
      });
      expect((await bad.inventory.read()).ok).toBe(false);
    }
  });
  it("workspaces-cbpmh: passes activeRigSessions through when sent, omits it when not, and fails closed when it is malformed", async () => {
    const sent = fixture({ request: () => Promise.resolve({ status: 200, data: { sessions: ["a@rig", "b@rig"], nodeIds: [], activeRigSessions: ["b@rig"] } }) });
    expect(await sent.inventory.read()).toEqual({ ok: true, value: { sessions: ["a@rig", "b@rig"], nodeIds: [], activeRigSessions: ["b@rig"] } });
    const older = fixture({ request: () => Promise.resolve({ status: 200, data: { sessions: ["a@rig"], nodeIds: [] } }) });
    expect(await older.inventory.read()).toEqual({ ok: true, value: { sessions: ["a@rig"], nodeIds: [] } });
    for (const bad of [null, "b@rig", [1], {}]) {
      const malformed = fixture({ request: () => Promise.resolve({ status: 200, data: { sessions: [], nodeIds: [], activeRigSessions: bad } }) });
      expect(await malformed.inventory.read()).toEqual({ ok: false, error: "seat inventory response is malformed" });
    }
  });
});
