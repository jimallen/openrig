import { searchPortFromExec } from "../src/adapters/node-history-query-search.js";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { chatMessagesSchema } from "../src/db/migrations/016_chat_messages.js";
import { SqliteChatMessages } from "../src/adapters/sqlite-chat-messages.js";
import { chatSearch, type ChatMessage, type ChatMessages, type HistoryOptions } from "../src/domain/chat-repository.js";
import { storedTimeOf, timeTextOf } from "../src/domain/time-values.js";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import { HistoryQuery } from "../src/domain/history-query.js";
import { nodeHistoryQueryFiles } from "../src/adapters/node-history-query-files.js";
import { AskService } from "../src/domain/ask-service.js";
import { chatRoutes } from "../src/routes/chat.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

/** An in-memory test double for the bounded contract rows below, not a SQLite parser. */
class FakeChat implements ChatMessages {
  rows: ChatMessage[] = [];
  send(r: RigId, sender: string, body: string): ChatMessage { return this.add(r, sender, "message", body, null); }
  sendTopic(r: RigId, sender: string, topic: string, body = ""): ChatMessage { return this.add(r, sender, "topic", body, topic); }
  private add(r: RigId, sender: string, kind: string, body: string, topic: string | null): ChatMessage {
    const row = { id: String(this.rows.length + 1).padStart(4, "0"), rigId: r, sender, kind, body, topic, createdAt: storedTimeOf("2026-01-01 10:00:00") };
    this.rows.push(row); return row;
  }
  topicStarted(r: RigId, topic: string): boolean { return this.rows.some(m => m.rigId === r && m.kind === "topic" && m.topic === topic); }
  history(r: RigId, opts: HistoryOptions = {}): ChatMessage[] {
    let rows = this.rows.filter(m => m.rigId === r);
    if (opts.topic) {
      let marker = -1;
      for (let i = 0; i < rows.length; i++) if (rows[i]?.kind === "topic" && rows[i]?.topic === opts.topic) marker = i;
      if (marker < 0) return [];
      const next = rows.findIndex((m, i) => i > marker && m.kind === "topic");
      rows = rows.slice(marker, next < 0 ? undefined : next);
    }
    const after = opts.after, since = opts.since;
    if (after) rows = rows.filter(m => m.id > after);
    if (since) rows = rows.filter(m => Date.parse(m.createdAt.text + "Z") >= Date.parse(since));
    if (opts.sender) rows = rows.filter(m => m.sender === opts.sender);
    const limit = opts.limit ?? 100;
    return opts.after || opts.since ? rows.slice(0, limit) : limit === 0 ? [] : rows.slice(-limit);
  }
  timestampParses(value: string): boolean { return !Number.isNaN(Date.parse(value)); }
  latest(r: RigId, count: number): ChatMessage[] { return count === 0 ? [] : this.rows.filter(m => m.rigId === r).slice(-count); }
  searchChat(r: RigId, pattern: string): ChatMessage[] {
    const words = pattern.split("|").map(x => x.trim().toLowerCase()).filter(Boolean);
    return this.rows.filter(m => m.rigId === r && words.some(w => m.body.toLowerCase().includes(w))).slice(0, 50);
  }
  clear(r: RigId): { deleted: number } { const before = this.rows.length; this.rows = this.rows.filter(m => m.rigId !== r); return { deleted: before - this.rows.length }; }
}

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });

describe.each(["sqlite", "fake"] as const)("chat messages contract (%s)", (kind) => {
  it("scopes rigs, topic windows, ordering, search and clear", () => {
    const a = rigId("rig-a"), b = rigId("rig-b");
    let chat: ChatMessages;
    let sqlite: ReturnType<typeof createDb> | undefined;
    if (kind === "sqlite") {
      const db = createDb(); sqlite = db; opened.push(db); migrate(db, [coreSchema, chatMessagesSchema]);
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(a, "a");
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(b, "b");
      chat = new SqliteChatMessages(db);
    } else chat = new FakeChat();
    const topic = chat.sendTopic(a, "alice", "first");
    const entry = chat.send(a, "bob", "needle one");
    chat.send(b, "alice", "needle other rig");
    chat.sendTopic(a, "alice", "second");
    chat.send(a, "bob", "needle two");
    if (sqlite) sqlite.prepare("UPDATE chat_messages SET created_at = ?").run("2026-01-01 10:00:00");
    expect(chat.timestampParses("2026-01-01T11:00:00+01:00")).toBe(true);
    expect(chat.timestampParses("not-a-date")).toBe(false);
    expect(chat.history(a, { since: timeTextOf("2026-01-01T11:00:00+01:00") })).toHaveLength(4);
    expect(chat.topicStarted(a, "first")).toBe(true);
    expect(chat.history(a, { topic: "first" }).map(m => m.id)).toEqual([topic.id, entry.id]);
    expect(chat.history(a, { after: entry.id, limit: 1 }).map(m => m.topic)).toEqual(["second"]);
    expect(chat.latest(a, 1).map(m => m.body)).toEqual(["needle two"]);
    expect(chat.searchChat(a, "needle").map(m => m.body)).toEqual(["needle one", "needle two"]);
    expect(chat.clear(a)).toEqual({ deleted: 4 });
    expect(chat.history(b)).toHaveLength(1);
  });
});

it("uses an injected chat port in the route and history search", async () => {
  const chat = new FakeChat(); const r = rigId("rig-a"); chat.send(r, "alice", "needle report");
  const search = vi.spyOn(chat, "searchChat"); const history = vi.spyOn(chat, "history");
  const app: Hono<{ Variables: { chatRepo: ChatMessages } }> = new Hono();
  app.use("*", async (c, next) => { c.set("chatRepo", chat); await next(); });
  app.route("/api/rigs/:rigId/chat", chatRoutes());
  const response = await app.request("/api/rigs/rig-a/chat/history");
  expect(response.status).toBe(200); expect(await response.json()).toHaveLength(1); expect(history).toHaveBeenCalled();
  const query = new HistoryQuery({ host: fixedHostEnvironment(), files: nodeHistoryQueryFiles, transcriptsRoot: "/unused", search: searchPortFromExec(() => Promise.reject(new Error("unexpected exec"))), chatSearchFn: chatSearch(chat) });
  vi.spyOn(query, "search").mockResolvedValue({ backend: "none", excerpts: [], insufficient: true });
  const ask = new AskService({
    psProjectionService: { getEntries: () => [] },
    rigRepo: { findRigById: () => null, findUnarchivedRigsByName: () => [{ id: r, name: "rig-a", createdAt: timeTextOf("2026-01-01"), updatedAt: timeTextOf("2026-01-01") }] },
    historyQuery: query,
    transcriptsEnabled: true,
  });
  const answer = await ask.ask("rig-a", "needle");
  expect(answer.evidence.chatExcerpts).toEqual([expect.stringContaining("[alice] needle report")]);
  expect(search).toHaveBeenCalledWith(r, "needle");
});
