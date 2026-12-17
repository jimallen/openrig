import { it, expect } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { CodexSeatHop, type CodexHopDeps } from "../src/adapters/seat-hops.js";
import { CodexAppServerSocket } from "../src/adapters/codex-app-server-socket.js";
import { nodeId } from "../src/domain/node-id.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";

type Change = "node" | "occupant" | "lifecycle" | "none";
interface Case { name: string; change: Change; atConnection: number; busy: boolean; urgent: boolean; steerError: boolean; write: "enqueue" | "steer" }
const cases: Case[] = [
  { name: "enqueue control", change: "none", atConnection: 0, busy: false, urgent: false, steerError: false, write: "enqueue" },
  { name: "enqueue node changes during write connection", change: "node", atConnection: 2, busy: false, urgent: false, steerError: false, write: "enqueue" },
  { name: "enqueue occupant changes during write connection", change: "occupant", atConnection: 2, busy: false, urgent: false, steerError: false, write: "enqueue" },
  { name: "enqueue lifecycle becomes busy during write connection", change: "lifecycle", atConnection: 2, busy: false, urgent: false, steerError: false, write: "enqueue" },
  { name: "steer control", change: "none", atConnection: 0, busy: true, urgent: true, steerError: false, write: "steer" },
  { name: "steer node changes during write connection", change: "node", atConnection: 2, busy: true, urgent: true, steerError: false, write: "steer" },
  { name: "fallback enqueue control", change: "none", atConnection: 0, busy: true, urgent: true, steerError: true, write: "enqueue" },
  { name: "fallback enqueue node changes during write connection", change: "node", atConnection: 3, busy: true, urgent: true, steerError: true, write: "enqueue" },
  { name: "node changes during look", change: "node", atConnection: 1, busy: false, urgent: false, steerError: false, write: "enqueue" },
];
it.each(cases)("$name", async (c) => {
  const dir = mkdtempSync(join(tmpdir(), "zylv-guard-")), path = join(dir, "socket"), http = createServer(), ws = new WebSocketServer({ server: http });
  let connections = 0, node = nodeId("A"), occupant = "gen1", clearFlag = true; const writes: string[] = [];
  ws.on("connection", (socket) => {
    const n = ++connections;
    socket.on("message", (raw) => {
      const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      const req = JSON.parse(bytes.toString("utf8")) as { id?: number; method: string };
      if (req.id === undefined) return;
      if (n === c.atConnection && req.method === "initialize") {
        if (c.change === "node") node = nodeId("B");
        if (c.change === "occupant") occupant = "gen2";
        if (c.change === "lifecycle") clearFlag = false;
      }
      let result: unknown = {}; let error: unknown;
      if (req.method === "thread/loaded/list") result = { data: ["thread"], nextCursor: null };
      else if (req.method === "thread/read") result = { thread: { status: { type: c.busy ? "active" : "idle" }, turns: c.busy ? [{ id: "turn1", status: "inProgress" }] : [] } };
      else if (req.method === "thread/queue/list") result = { data: [], nextCursor: null };
      else if (req.method === "thread/queue/add") { writes.push(`enqueue->${node}/${occupant}`); result = { queuedSubmission: { id: "q" } }; }
      else if (req.method === "turn/steer") {
        if (c.steerError) error = { code: -32000, message: "turn ended" };
        else { writes.push(`steer->${node}/${occupant}`); result = { turnId: "turn1" }; }
      }
      socket.send(JSON.stringify(error ? { id: req.id, error } : { id: req.id, result }));
    });
  });
  await new Promise<void>((resolve) => http.listen(path, resolve));
  try {
    const target = () => ({ nodeId: node, session: "dev@rig", occupant, pane: "pane" });
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target, operation: (_s, fn) => fn(), outsideLifecycle: (_s, fn) => fn(() => clearFlag) },
      client: { call: <T,>() => Promise.resolve({} as T) },
      input: { submitText: () => Promise.resolve({ ok: true as const }), sendKeys: () => Promise.resolve({ ok: true as const }) },
      socket: new CodexAppServerSocket(() => path), inRollout: () => false,
    };
    const hop = new CodexSeatHop(deps);
    const message: SeatMessage = { ids: [messageId("m1")], seat: "dev@rig", body: "recorded A", messageClass: "content", lane: 2,
      expectedNodeId: nodeId("A"), nodeAddressed: true, ...(c.urgent ? { urgency: "urgent" as const } : {}) };
    const first = await hop.attempt(message);
    if (c.change === "none") {
      expect(first).toEqual({ kind: "sent", delivery: { path: "native" } });
      expect(writes).toEqual([`${c.write}->A/gen1`]);
    } else {
      expect(first).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(writes).toEqual([]);
      node = nodeId("A"); occupant = "gen1"; clearFlag = true;
      expect(await hop.attempt(message)).toEqual({ kind: "sent", delivery: { path: "native" } });
      expect(writes).toEqual([`${c.write}->A/gen1`]);
    }
  } finally {
    for (const client of ws.clients) client.terminate(); ws.close();
    await new Promise<void>((resolve) => http.close(() => { resolve(); })); rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
