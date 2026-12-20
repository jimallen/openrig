import { clockReading } from "./helpers/clock-reading.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DispatchBuffer, type DispatchBufferFiles } from "../src/domain/gateway/dispatch-buffer.js";
import { addHumanFragment, loadHumanRegistry, type HumanRegistryFiles } from "../src/domain/gateway/human-registry.js";
import type { OutboundDecision } from "../src/domain/gateway/protocol.js";
import { channelStateDigest } from "../src/domain/gateway/channel-operations.js";
import { DEFAULT_CONFIG } from "../src/domain/gateway/slack/config.js";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { SeenStore, type StateFsOps } from "../src/domain/gateway/slack/state-store.js";

describe("gateway durable persistence ports", () => {
  it("retains a decision until ack through the supplied buffer files", () => {
    let body: string | undefined;
    const files: DispatchBufferFiles = { read: () => body, write: (_path, next) => { body = next; } };
    const decision: OutboundDecision = { kind: "outbound_decision", decisionId: "d1", op: "post_message", entityBindingRef: "mike", payload: {} };
    new DispatchBuffer("/private", files).enqueue(decision);
    expect(new DispatchBuffer("/private", files).pending()).toEqual([decision]);
    new DispatchBuffer("/private", files).ack("d1");
    expect(new DispatchBuffer("/private", files).pending()).toEqual([]);
  });

  it("uses the supplied human files for fragment and projection and reports failed writes", () => {
    const contents: Map<string, string> = new Map();
    const files: HumanRegistryFiles = {
      exists: (p) => contents.has(p) || p === "/private/gateway/humans",
      list: (p) => [...contents.keys()].filter((name) => name.startsWith(`${p}/`)).map((name) => name.slice(p.length + 1)),
      read: (p) => { const body = contents.get(p); if (body === undefined) throw new Error("missing"); return body; },
      writeAtomic: (p, body) => { contents.set(p, body); }, mkdir: () => { return; }, rename: () => { return; },
    };
    const human = { entityId: "mike", class: "human", displayName: "Mike", address: "mike@external", connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "env:TEST", role: "primary" }], prefs: { deliveryClass: "B" } };
    expect(addHumanFragment(human, "/private", files).ok).toBe(true);
    expect(loadHumanRegistry("/private", files)).toMatchObject({ ok: true, entities: [human] });
    const fail = { ...files, writeAtomic: () => { throw new Error("disk refused"); } };
    const result = addHumanFragment({ ...human, displayName: "Mike Renamed" }, "/private", fail, { replace: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("disk refused");
  });

  it("uses the route's supplied audit and human ports", async () => {
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const open = vi.fn(() => { throw missing; });
    const exists = vi.fn(() => false);
    const humans: HumanRegistryFiles = { exists, list: () => [], read: () => "", writeAtomic: () => { return; }, mkdir: () => { return; }, rename: () => { return; } };
    const buffer: DispatchBufferFiles = { read: () => undefined, write: () => { return; } };
    const state: StateFsOps = { readFileSync: () => "", readFileIfPresent: () => null, appendFileSync: () => { return; }, writeFileSync: () => { return; }, rename: () => { return; }, mkdirp: () => { return; } };
    const home = join(tmpdir(), `s4b-absent-${randomUUID()}`);
    expect(existsSync(home)).toBe(false);
    const app = gatewayRoutes({ home, persistence: { audit: { open }, humans, buffer, state } });
    const response = await app.request("/connections");
    expect(response.status).toBe(200);
    expect(open).toHaveBeenCalledOnce();
    expect(exists).toHaveBeenCalled();
  });

  it("reads the bounded audit tail and closes it after projecting a failed verification", async () => {
    const close = vi.fn();
    const record = JSON.stringify({ action: "verify", subject: "slack", before: { digest: channelStateDigest(DEFAULT_CONFIG) }, effect: "observed", after: { ready: false }, at: "2026-01-01T00:00:00Z", actor: "owner" });
    const tail = vi.fn(() => ({ text: `${record}\n`, truncated: false }));
    const humans: HumanRegistryFiles = { exists: () => false, list: () => [], read: () => "", writeAtomic: () => { return; }, mkdir: () => { return; }, rename: () => { return; } };
    const buffer: DispatchBufferFiles = { read: () => undefined, write: () => { return; } };
    const state: StateFsOps = { readFileSync: () => "", readFileIfPresent: () => null, appendFileSync: () => { return; }, writeFileSync: () => { return; }, rename: () => { return; }, mkdirp: () => { return; } };
    const home = join(tmpdir(), `s4b-absent-${randomUUID()}`);
    expect(existsSync(home)).toBe(false);
    const app = gatewayRoutes({ home, persistence: { audit: { open: () => ({ tail, close }) }, humans, buffer, state } });
    const response = await app.request("/connections");
    expect(await response.json()).toMatchObject({ verification: { state: "failed", actor: "owner" } });
    expect(tail).toHaveBeenCalledWith(64 * 1024);
    expect(close).toHaveBeenCalledOnce();
  });

  it("writes seen records through the supplied Slack state port", () => {
    const append = vi.fn();
    const files: StateFsOps = { readFileSync: () => "", readFileIfPresent: () => null, appendFileSync: append, writeFileSync: () => { return; }, rename: () => { return; }, mkdirp: () => { return; } };
    new SeenStore("/private/seen", files, clockReading(() => new Date("2026-01-01T00:00:00Z"))).mark("message-1", "posted");
    expect(append).toHaveBeenCalledWith("/private/seen", expect.stringContaining('"id":"message-1"'));
  });
});
