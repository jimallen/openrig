import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { conversationId, turnId, type CodexSeatServer, type ConversationId, type TurnId, type SocketWrite, type SocketWriteGuard } from "../domain/seat-messaging/codex-seat-server.js";

type JsonObject = Record<string, unknown> & Partial<Record<"data" | "ephemeral" | "error" | "expectedTurnId" | "id" | "input" | "nextCursor" | "path" | "queuedSubmission" | "result" | "status" | "text" | "thread" | "threadSource" | "turnId" | "turns" | "type", unknown>>;
const object = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
class RpcError extends Error {}

/** A connection is confined to one operation. A failed reply after a write is not evidence that the write failed. */
class Rpc {
  private readonly ws: WebSocket;
  private next = 1;
  private readonly pending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }> = new Map();
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data) => {
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      let msg: unknown; try { msg = JSON.parse(bytes.toString("utf8")); } catch { return; }
      if (!object(msg) || typeof msg.id !== "number") return;
      const p = this.pending.get(msg.id); if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) p.reject(new RpcError("server rejected request")); else p.resolve(msg.result);
    });
    const fail = () => { for (const p of this.pending.values()) p.reject(new Error("connection closed")); this.pending.clear(); };
    ws.on("error", fail); ws.on("close", fail);
  }
  static async connect(path: string): Promise<Rpc> {
    const ws = new WebSocket(`ws+unix://${path}:/`, { handshakeTimeout: 3000 });
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const rpc = new Rpc(ws);
    try {
      await rpc.call("initialize", { clientInfo: { name: "openrig", version: "1" }, capabilities: { experimentalApi: true } });
      ws.send(JSON.stringify({ method: "initialized", params: {} }));
      return rpc;
    } catch (error) { rpc.close(); throw error; }
  }
  call(method: string, params: JsonObject): Promise<unknown> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("request timed out")); }, 3000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }), (err) => { if (err) { const p = this.pending.get(id); this.pending.delete(id); p?.reject(err); } });
    });
  }
  close(): void { this.ws.close(); }
}

export class CodexAppServerSocket implements CodexSeatServer {
  private readonly pathOf: (seat: string) => string;
  constructor(pathOf: (seat: string) => string) {
    this.pathOf = pathOf;
  }
  async look(seat: string): ReturnType<CodexSeatServer["look"]> {
    let rpc: Rpc | undefined;
    try {
      rpc = await Rpc.connect(this.pathOf(seat));
      const loaded = await rpc.call("thread/loaded/list", {});
      if (!object(loaded) || !Array.isArray(loaded.data) || loaded.data.length === 0 || !loaded.data.every((id: unknown) => typeof id === "string") || loaded.nextCursor != null) throw new Error("ambiguous loaded threads");
      const candidates: { id: string; metadata: JsonObject }[] = [];
      for (const id of loaded.data) {
        // A title-generator thread can remain loaded alongside the TUI. Exclude it only with all three positive identifiers.
        const metadata = await rpc.call("thread/read", { threadId: id, includeTurns: false });
        if (!object(metadata) || !object(metadata.thread)) throw new Error("thread metadata unavailable");
        if (metadata.thread.ephemeral === true && metadata.thread.threadSource === "thread_title" && metadata.thread.path === null) continue;
        candidates.push({ id, metadata: metadata.thread });
      }
      const candidate = candidates[0];
      if (candidates.length !== 1 || candidate === undefined) throw new Error("ambiguous loaded threads");
      const { id } = candidate;
      const queued: string[] = []; let cursor: string | null = null; const seen: Set<string> = new Set();
      do {
        if (seen.size >= 256) throw new Error("queue exceeds page limit");
        const page = await rpc.call("thread/queue/list", { threadId: id, cursor });
        if (!object(page) || !Array.isArray(page.data) || (page.nextCursor != null && typeof page.nextCursor !== "string")) throw new Error("queue unavailable");
        for (const item of page.data) {
          if (!object(item) || !Array.isArray(item.input)) throw new Error("queue malformed");
          for (const part of item.input) if (object(part) && part.type === "text" && typeof part.text === "string") queued.push(part.text);
        }
        cursor = page.nextCursor as string | null ?? null;
        if (cursor !== null) { if (seen.has(cursor)) throw new Error("queue cursor repeated"); seen.add(cursor); }
      } while (cursor !== null);
      const current = await rpc.call("thread/read", { threadId: id, includeTurns: false });
      if (!object(current) || !object(current.thread)) throw new Error("thread unavailable");
      const idle = object(current.thread.status) && current.thread.status.type === "idle";
      let running: unknown[] = [];
      if (!idle) {
        const read = await rpc.call("thread/read", { threadId: id, includeTurns: true });
        if (!object(read) || !object(read.thread) || !Array.isArray(read.thread.turns)) throw new Error("thread unavailable");
        running = read.thread.turns.filter((t: unknown) => object(t) && t.status === "inProgress");
      }
      if (running.length > 1 || (running.length === 1 && (!object(running[0]) || typeof running[0].id !== "string"))) throw new Error("ambiguous turn");
      return { kind: "open", conversation: { id: conversationId(id), runningTurn: running.length ? turnId((running[0] as JsonObject).id as string) : null, queued, atInputPoint: idle && queued.length === 0 } };
    } catch { return { kind: "unreachable", reason: "server_unavailable" }; } finally { rpc?.close(); }
  }
  private async write(seat: string, method: string, params: JsonObject, beforeWrite?: SocketWriteGuard): Promise<SocketWrite> {
    let rpc: Rpc;
    try { rpc = await Rpc.connect(this.pathOf(seat)); } catch { return "nothing_written"; }
    try {
      try { if (beforeWrite && !beforeWrite()) return "target_changed"; } catch { return "target_changed"; }
      const result = await rpc.call(method, params);
      if (!object(result)) return "outcome_unknown";
      if (method === "thread/queue/add" && (!object(result.queuedSubmission) || typeof result.queuedSubmission.id !== "string")) return "outcome_unknown";
      if (method === "turn/steer" && result.turnId !== params.expectedTurnId) return "outcome_unknown";
      return "written";
    }
    catch (error) { return error instanceof RpcError ? "nothing_written" : "outcome_unknown"; }
    finally { rpc.close(); }
  }
  enqueue(seat: string, conversation: ConversationId, text: string, beforeWrite?: SocketWriteGuard): Promise<SocketWrite> {
    return this.write(seat, "thread/queue/add", { threadId: conversation, clientUserMessageId: randomUUID(), input: [{ type: "text", text }] }, beforeWrite);
  }
  steer(seat: string, conversation: ConversationId, turn: TurnId, text: string, beforeWrite?: SocketWriteGuard): Promise<SocketWrite> {
    return this.write(seat, "turn/steer", { threadId: conversation, expectedTurnId: turn, input: [{ type: "text", text }] }, beforeWrite);
  }
}
