import { instantOf } from "../src/domain/time-values.js";
import { describe, expect, it, vi } from "vitest";
import { createSlackLifecycleOperation } from "../src/domain/gateway/ports.js";
import { DEFAULT_CONFIG, type SlackConnectorConfig } from "../src/domain/gateway/slack/config.js";

const actor = { actor: "operator@rig", provenance: "transport:v1" as const, reason: "maintenance", home: "/test-home" };
function fixture(enabled = false) {
  let config: SlackConnectorConfig = { ...DEFAULT_CONFIG, enabled };
  const events: string[] = [];
  const ports = {
    clock: { now: () => instantOf(new Date()) },
    loadConfig: () => { events.push("load"); return config; },
    state: () => { events.push("state"); return { enabled: config.enabled, active: config.enabled }; },
    seedBacklog: vi.fn(() => { events.push("seed"); return Promise.resolve({ seeded: 2, onlineStatus: "seeded" }); }),
    saveConfig: (next: SlackConnectorConfig) => { events.push("save"); config = next; },
    restart: vi.fn(() => { events.push("restart"); }),
    ledger: { appendLine: (_file: string, line: string) => {
      const receipt: unknown = JSON.parse(line);
      if (!receipt || typeof receipt !== "object") throw new Error("invalid receipt");
      events.push(`receipt:${String(Reflect.get(receipt, "effect"))}`);
    } },
  };
  return { ports, events };
}

describe("Slack lifecycle operation", () => {
  it("seeds before saving and restarting, inside start and applied receipts", async () => {
    const f = fixture();
    const result = await createSlackLifecycleOperation()({ ...actor, operation: "enable" }, f.ports);
    expect(result.value).toEqual({ seeded: 2, onlineStatus: "seeded" });
    expect(f.events).toEqual(["load", "state", "receipt:started", "seed", "save", "restart", "state", "receipt:applied"]);
  });
  it("does not seed, save or restart when the requested state is already set", async () => {
    const f = fixture(true);
    const result = await createSlackLifecycleOperation()({ ...actor, operation: "enable" }, f.ports);
    expect(result.value).toEqual({ seeded: 0, onlineStatus: "slack connector already enabled; no change" });
    expect(f.events).toEqual(["load", "state", "receipt:started", "state", "receipt:no-op"]);
  });
  it("disables without seeding", async () => {
    const f = fixture(true);
    const result = await createSlackLifecycleOperation()({ ...actor, operation: "disable" }, f.ports);
    expect(result.value).toEqual({ seeded: 0, onlineStatus: "slack connector disabled" });
    expect(f.events).toEqual(["load", "state", "receipt:started", "save", "restart", "state", "receipt:applied"]);
  });
  it("records a failed seed without changing config and allows the next operation", async () => {
    const f = fixture(); const run = createSlackLifecycleOperation();
    f.ports.seedBacklog.mockImplementationOnce(() => { f.events.push("seed"); return Promise.reject(new Error("registry unavailable")); });
    await expect(run({ ...actor, operation: "enable" }, f.ports)).rejects.toThrow("registry unavailable");
    expect(f.events).toEqual(["load", "state", "receipt:started", "seed", "receipt:failed"]);
    expect((await run({ ...actor, operation: "enable" }, f.ports)).receipt.effect).toBe("applied");
  });
  it("refuses before any effect if the start receipt cannot be written", async () => {
    const f = fixture();
    f.ports.ledger.appendLine = () => { throw new Error("ledger unavailable"); };
    await expect(createSlackLifecycleOperation()({ ...actor, operation: "enable" }, f.ports)).rejects.toThrow("ledger unavailable");
    expect(f.ports.seedBacklog).not.toHaveBeenCalled();
    expect(f.ports.restart).not.toHaveBeenCalled();
    expect(f.events).toEqual(["load", "state"]);
  });
  it("serializes concurrent enables so the second is a no-op", async () => {
    const f = fixture(); const run = createSlackLifecycleOperation();
    const [first, second] = await Promise.all([run({ ...actor, operation: "enable" }, f.ports), run({ ...actor, operation: "enable" }, f.ports)]);
    expect([first.receipt.effect, second.receipt.effect]).toEqual(["applied", "no-op"]);
    expect(f.ports.seedBacklog).toHaveBeenCalledTimes(1);
    expect(f.ports.restart).toHaveBeenCalledTimes(1);
  });
});
