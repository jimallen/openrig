import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { timeTextOf } from "../src/domain/time-values.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { chatMessagesSchema } from "../src/db/migrations/016_chat_messages.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { HistoryQuery } from "../src/domain/history-query.js";
import { searchPortFromExec } from "../src/adapters/node-history-query-search.js";
import { nodeHistoryQueryFiles } from "../src/adapters/node-history-query-files.js";
import { SqliteChatMessages } from "../src/adapters/sqlite-chat-messages.js";
import { chatSearch } from "../src/domain/chat-repository.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

describe("SqliteChatMessages", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let chatRepo: SqliteChatMessages;
  let rigId: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, bindingsSessionsSchema, eventsSchema, chatMessagesSchema]);
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    chatRepo = new SqliteChatMessages(db);
    const rig = rigRepo.createRig("test-rig");
    rigId = rig.id;
  });

  afterEach(() => {
    db.close();
  });

  it.each(["config.json", "function(arg)", "C++", "array[index]"])("history questions find literal chat keyword %s", (keyword) => {
    chatRepo.send(mintRigId(rigId), "alice", `We discussed ${keyword}`);
    chatRepo.send(mintRigId(rigId), "bob", "unrelated subject");
    const history = new HistoryQuery({ host: fixedHostEnvironment(), files: nodeHistoryQueryFiles,
      transcriptsRoot: "/unused-chat-only-fixture",
      search: searchPortFromExec(() => Promise.reject(new Error("chat search must not invoke a process"))),
      chatSearchFn: chatSearch(chatRepo),
    });
    expect(history.searchChat(mintRigId(rigId), `What about ${keyword}?`).map((row) => row.body)).toEqual([`We discussed ${keyword}`]);
    expect(history.searchChat(mintRigId(rigId), "What is the")).toEqual([]);
    expect(history.searchChat(mintRigId(rigId), `unrelated ${keyword}`).length).toBe(2);
  });

  it("same-day ISO since uses UTC chronology including offsets and fractions", () => {
    const early = chatRepo.send(mintRigId(rigId), "alice", "before cutoff");
    const boundary = chatRepo.send(mintRigId(rigId), "alice", "at cutoff");
    const late = chatRepo.send(mintRigId(rigId), "bob", "after cutoff");
    const stamp = db.prepare("UPDATE chat_messages SET created_at = ? WHERE id = ?");
    stamp.run("2026-09-30 10:59:59", early.id);
    stamp.run("2026-09-30 11:00:00", boundary.id);
    stamp.run("2026-09-30 11:00:01", late.id);
    for (const since of ["2026-09-30T11:00:00Z", "2026-09-30 11:00:00", "2026-09-30T07:00:00-04:00"]) {
      expect(chatRepo.history(mintRigId(rigId), { since: timeTextOf(since) }).map(m => m.body)).toEqual(["at cutoff", "after cutoff"]);
    }
    expect(chatRepo.history(mintRigId(rigId), { since: timeTextOf("2026-09-30T11:00:00.500Z") }).map(m => m.body)).toEqual(["after cutoff"]);
    expect(chatRepo.history(mintRigId(rigId), { since: timeTextOf("2026-09-30T11:00:00Z"), sender: "alice", after: early.id, limit: 1 }).map(m => m.body)).toEqual(["at cutoff"]);
  });

  it("send persists with ULID", () => {
    const msg = chatRepo.send(mintRigId(rigId), "alice", "hello world");
    expect(msg.id).toBeTruthy();
    expect(msg.id.length).toBe(26); // ULID is 26 chars
    expect(msg.rigId).toBe(rigId);
    expect(msg.sender).toBe("alice");
    expect(msg.body).toBe("hello world");
    expect(msg.kind).toBe("message");
    expect(msg.createdAt).toBeTruthy();
  });

  it("history returns chronological order", () => {
    chatRepo.send(mintRigId(rigId), "alice", "first");
    chatRepo.send(mintRigId(rigId), "bob", "second");
    chatRepo.send(mintRigId(rigId), "alice", "third");

    const messages = chatRepo.history(mintRigId(rigId));
    expect(messages).toHaveLength(3);
    expect(must(messages[0]).body).toBe("first");
    expect(must(messages[1]).body).toBe("second");
    expect(must(messages[2]).body).toBe("third");
  });

  it("history with a limit and no cursor returns the newest messages in chronological order", () => {
    for (let i = 1; i <= 5; i++) chatRepo.send(mintRigId(rigId), "alice", `msg ${String(i)}`);

    expect(chatRepo.history(mintRigId(rigId), { limit: 2 }).map((m) => m.body)).toEqual(["msg 4", "msg 5"]);
    expect(chatRepo.history(mintRigId(rigId), { sender: "alice", limit: 3 }).map((m) => m.body)).toEqual(["msg 3", "msg 4", "msg 5"]);
  });

  it("history with --after pages forward from the cursor", () => {
    const sent = [1, 2, 3, 4, 5].map((i) => chatRepo.send(mintRigId(rigId), "alice", `msg ${String(i)}`));

    expect(chatRepo.history(mintRigId(rigId), { after: must(sent[0]).id, limit: 2 }).map((m) => m.body)).toEqual(["msg 2", "msg 3"]);
  });

  it("history with --since pages forward from the starting point", () => {
    const sent = [1, 2, 3, 4, 5].map((i) => chatRepo.send(mintRigId(rigId), "alice", `msg ${String(i)}`));
    const stamp = db.prepare("UPDATE chat_messages SET created_at = ? WHERE id = ?");
    sent.forEach((m, i) => stamp.run(`2026-09-30 11:00:0${String(i)}`, m.id));

    expect(chatRepo.history(mintRigId(rigId), { since: timeTextOf("2026-09-30T11:00:01Z"), limit: 2 }).map((m) => m.body)).toEqual(["msg 2", "msg 3"]);
  });

  it("history --topic returns messages between topic marker and next topic marker", () => {
    chatRepo.send(mintRigId(rigId), "alice", "before topic");
    chatRepo.sendTopic(mintRigId(rigId), "alice", "deploy", "starting deploy");
    chatRepo.send(mintRigId(rigId), "bob", "deploy message");
    chatRepo.send(mintRigId(rigId), "alice", "another deploy msg");
    chatRepo.sendTopic(mintRigId(rigId), "bob", "standup", "daily standup");
    chatRepo.send(mintRigId(rigId), "bob", "standup message — should NOT appear");

    const messages = chatRepo.history(mintRigId(rigId), { topic: "deploy" });
    const bodies = messages.map((m) => m.body);
    // Should include the deploy topic marker and messages within that topic
    expect(bodies).toContain("starting deploy");
    expect(bodies).toContain("deploy message");
    expect(bodies).toContain("another deploy msg");
    // Should NOT include messages from the next topic
    expect(bodies).not.toContain("daily standup");
    expect(bodies).not.toContain("standup message — should NOT appear");
  });

  it("sendTopic creates topic-kind message", () => {
    const msg = chatRepo.sendTopic(mintRigId(rigId), "alice", "standup", "daily standup");
    expect(msg.kind).toBe("topic");
    expect(msg.topic).toBe("standup");
    expect(msg.body).toBe("daily standup");
    expect(msg.sender).toBe("alice");
  });

  // Clear tests
  it("clear removes all messages for the target rig", () => {
    chatRepo.send(mintRigId(rigId), "alice", "msg1");
    chatRepo.send(mintRigId(rigId), "bob", "msg2");
    chatRepo.send(mintRigId(rigId), "alice", "msg3");

    const result = chatRepo.clear(mintRigId(rigId));
    expect(result.deleted).toBe(3);
    expect(chatRepo.history(mintRigId(rigId))).toHaveLength(0);
  });

  it("clear returns 0 for empty room", () => {
    const result = chatRepo.clear(mintRigId(rigId));
    expect(result.deleted).toBe(0);
  });

  it("clear leaves other rigs' messages intact", () => {
    const otherRig = rigRepo.createRig("other-rig");
    const otherRigId = otherRig.id;
    chatRepo.send(mintRigId(rigId), "alice", "target rig msg");
    chatRepo.send(otherRigId, "bob", "other rig msg");

    chatRepo.clear(mintRigId(rigId));

    expect(chatRepo.history(mintRigId(rigId))).toHaveLength(0);
    expect(chatRepo.history(otherRigId)).toHaveLength(1);
    expect(must(chatRepo.history(otherRigId)[0]).body).toBe("other rig msg");
  });

  // History filter tests
  it("history --sender returns only matching sender", () => {
    chatRepo.send(mintRigId(rigId), "alice", "alice msg 1");
    chatRepo.send(mintRigId(rigId), "bob", "bob msg 1");
    chatRepo.send(mintRigId(rigId), "alice", "alice msg 2");

    const result = chatRepo.history(mintRigId(rigId), { sender: "alice" });
    expect(result).toHaveLength(2);
    expect(result.every((m) => m.sender === "alice")).toBe(true);
  });

  it("history --since returns only newer messages", () => {
    // Use a past timestamp to ensure messages created "now" are after it
    const pastCutoff = timeTextOf("2020-01-01T00:00:00Z");
    chatRepo.send(mintRigId(rigId), "alice", "msg after cutoff");
    chatRepo.send(mintRigId(rigId), "bob", "also after cutoff");

    const result = chatRepo.history(mintRigId(rigId), { since: pastCutoff });
    expect(result).toHaveLength(2);

    // Use a future timestamp to ensure nothing matches
    const futureCutoff = timeTextOf("2099-01-01T00:00:00Z");
    const futureResult = chatRepo.history(mintRigId(rigId), { since: futureCutoff });
    expect(futureResult).toHaveLength(0);
  });

  it("combined --sender + --after works", () => {
    const m1 = chatRepo.send(mintRigId(rigId), "alice", "alice before");
    chatRepo.send(mintRigId(rigId), "bob", "bob after");
    chatRepo.send(mintRigId(rigId), "alice", "alice after");

    const result = chatRepo.history(mintRigId(rigId), { after: m1.id, sender: "alice" });
    expect(result).toHaveLength(1);
    expect(must(result[0]).body).toBe("alice after");
  });

  it("--topic + --after composable within topic window", () => {
    chatRepo.sendTopic(mintRigId(rigId), "host", "review");
    const m1 = chatRepo.send(mintRigId(rigId), "alice", "first review msg");
    chatRepo.send(mintRigId(rigId), "bob", "second review msg");

    const result = chatRepo.history(mintRigId(rigId), { topic: "review", after: m1.id });
    expect(result).toHaveLength(1);
    expect(must(result[0]).body).toBe("second review msg");
  });

  it("--topic + --sender composable within topic window", () => {
    chatRepo.send(mintRigId(rigId), "alice", "before topic");
    chatRepo.sendTopic(mintRigId(rigId), "host", "review");
    chatRepo.send(mintRigId(rigId), "alice", "alice review msg");
    chatRepo.send(mintRigId(rigId), "bob", "bob review msg");

    const result = chatRepo.history(mintRigId(rigId), { topic: "review", sender: "alice" });
    expect(result).toHaveLength(1);
    expect(must(result[0]).body).toBe("alice review msg");
  });
});
