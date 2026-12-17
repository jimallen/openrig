import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerSocket } from "../src/adapters/codex-app-server-socket.js";
import { conversationId, turnId } from "../src/domain/seat-messaging/codex-seat-server.js";
import { must } from "./helpers/must.js";

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => { resolve(); }))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fake(respond: (method: string, params: Record<string, unknown>) => unknown): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "codex-socket-test-")); roots.push(root);
  const path = join(root, "socket"); const server = createServer(); servers.push(server);
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => ws.on("message", (raw) => {
    const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
    const request = JSON.parse(bytes.toString("utf8")) as { id?: number; method: string; params: Record<string, unknown> };
    if (request.id === undefined) return;
    const result = request.method === "initialize" ? {} : respond(request.method, request.params);
    if (result === "disconnect") { ws.terminate(); return; }
    if (result === "error") { ws.send(JSON.stringify({ id: request.id, error: { code: -32601, message: "not supported" } })); return; }
    ws.send(JSON.stringify({ id: request.id, result }));
  }));
  await new Promise<void>((resolve) => server.listen(path, resolve)); return path;
}
describe("Codex app server socket", () => {
  it("reads the loaded thread, active turn and queued message through the protocol", async () => {
    const calls: string[] = [];
    const path = await fake((method) => {
      calls.push(method);
      if (method === "thread/loaded/list") return { data: ["t"], nextCursor: null };
      if (method === "thread/read") return { thread: { turns: [{ id: "turn", status: "inProgress" }] } };
      if (method === "thread/queue/list") return { data: [{ input: [{ type: "text", text: "hello" }] }], nextCursor: null };
      return {};
    });
    const server = new CodexAppServerSocket(() => path);
    expect(await server.look("a@b")).toEqual({ kind: "open", conversation: { id: "t", runningTurn: "turn", queued: ["hello"], atInputPoint: false } });
    expect(calls).toEqual(["thread/loaded/list", "thread/read", "thread/queue/list", "thread/read", "thread/read"]);
  });
  it("refuses a missing socket and multiple loaded threads", async () => {
    expect((await new CodexAppServerSocket(() => "/tmp/no-such-hfdb-socket").look("x")).kind).toBe("unreachable");
    const path = await fake((method) => method === "thread/loaded/list" ? { data: ["a", "b"], nextCursor: null } : { thread: { ephemeral: false, threadSource: "user", path: "/rollout" } });
    expect((await new CodexAppServerSocket(() => path).look("x")).kind).toBe("unreachable");
  });
  it("ignores only positively identified ephemeral title threads", async () => {
    const path = await fake((method, params) => {
      if (method === "thread/loaded/list") return { data: ["t", "title"], nextCursor: null };
      if (method === "thread/read" && params["threadId"] === "title") return { thread: { ephemeral: true, threadSource: "thread_title", path: null } };
      if (method === "thread/read") return { thread: { turns: [] } };
      if (method === "thread/queue/list") return { data: [], nextCursor: null };
      return {};
    });
    expect(await new CodexAppServerSocket(() => path).look("seat")).toEqual({ kind: "open", conversation: { id: "t", runningTurn: null, queued: [], atInputPoint: false } });
  });
  it("does not filter a thread whose metadata cannot be read", async () => {
    const path = await fake((method, params) => {
      if (method === "thread/loaded/list") return { data: ["t", "unknown"], nextCursor: null };
      if (method === "thread/read" && params["threadId"] === "unknown") return "error";
      if (method === "thread/read") return { thread: { turns: [] } };
      return {};
    });
    expect((await new CodexAppServerSocket(() => path).look("seat")).kind).toBe("unreachable");
  });
  it("sends queue and steer with their required protocol fields", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const path = await fake((method, params) => {
      calls.push({ method, params });
      return method === "thread/queue/add" ? { queuedSubmission: { id: "queued" } } : { turnId: "turn" };
    });
    const socket = new CodexAppServerSocket(() => path);
    expect(await socket.enqueue("seat", conversationId("thread"), "body")).toBe("written");
    expect(await socket.steer("seat", conversationId("thread"), turnId("turn"), "urgent")).toBe("written");
    expect(calls[0]).toMatchObject({ method: "thread/queue/add", params: { threadId: "thread", input: [{ type: "text", text: "body" }] } });
    expect(typeof must(calls[0]).params["clientUserMessageId"]).toBe("string");
    expect(calls[1]).toEqual({ method: "turn/steer", params: { threadId: "thread", expectedTurnId: "turn", input: [{ type: "text", text: "urgent" }] } });
  });
  it("refuses both write methods at the initialized connection when the target changes", async () => {
    const calls: string[] = [];
    const path = await fake((method) => { calls.push(method); return {}; });
    const socket = new CodexAppServerSocket(() => path);
    expect(await socket.enqueue("seat", conversationId("thread"), "body", () => false)).toBe("target_changed");
    expect(await socket.steer("seat", conversationId("thread"), turnId("turn"), "body", () => false)).toBe("target_changed");
    expect(await socket.enqueue("seat", conversationId("thread"), "body", () => { throw new Error("target unavailable"); })).toBe("target_changed");
    expect(calls).toEqual([]);
  });
  it("reports a lost reply after a queue write as uncertain", async () => {
    const path = await fake((method) => method === "thread/queue/add" ? "disconnect" : {});
    expect(await new CodexAppServerSocket(() => path).enqueue("seat", conversationId("thread"), "body")).toBe("outcome_unknown");
  });
  it("reports a malformed write acknowledgment as uncertain", async () => {
    const path = await fake(() => ({}));
    expect(await new CodexAppServerSocket(() => path).enqueue("seat", conversationId("thread"), "body")).toBe("outcome_unknown");
  });
  it("falls back when a fresh thread has no readable turns", async () => {
    const path = await fake((method) => method === "thread/loaded/list" ? { data: ["t"], nextCursor: null } : "error");
    expect((await new CodexAppServerSocket(() => path).look("seat")).kind).toBe("unreachable");
  });
  it("can enqueue for an idle fresh thread without asking for unsaved turn history", async () => {
    const calls: string[] = [];
    const path = await fake((method, params) => {
      calls.push(`${method}:${params["includeTurns"] === true ? "true" : params["includeTurns"] === false ? "false" : "none"}`);
      if (method === "thread/loaded/list") return { data: ["t"], nextCursor: null };
      if (method === "thread/read" && params["includeTurns"] === false) return { thread: { status: { type: "idle" } } };
      if (method === "thread/read") return "error";
      if (method === "thread/queue/list") return { data: [], nextCursor: null };
      return {};
    });
    expect(await new CodexAppServerSocket(() => path).look("seat")).toEqual({ kind: "open", conversation: { id: "t", runningTurn: null, queued: [], atInputPoint: true } });
    expect(calls).not.toContain("thread/read:true");
  });
  it("reads every page of the queue before deciding it is empty", async () => {
    const path = await fake((method, params) => {
      if (method === "thread/loaded/list") return { data: ["t"], nextCursor: null };
      if (method === "thread/read") return { thread: { turns: [] } };
      if (method === "thread/queue/list") return params["cursor"] === null
        ? { data: [], nextCursor: "next" } : { data: [{ input: [{ type: "text", text: "later" }] }], nextCursor: null };
      return {};
    });
    expect(await new CodexAppServerSocket(() => path).look("seat")).toEqual({ kind: "open", conversation: { id: "t", runningTurn: null, queued: ["later"], atInputPoint: false } });
  });
});
