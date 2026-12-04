// workspaces-egy6.14 (egy6 F016): the seat context answers which seat holds a name and whether it is pane-bound, by a pure rule
// (answeringAttachment) over what its SQLite adapter reads; the queue's terminal-transport rule (terminalTransportFor) reads only that answer.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answeringAttachment, type NameAttachment } from "../src/domain/seat/name-attachment.js";
import { terminalTransportFor } from "../src/domain/gateway/destination-resolver.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { createFullTestDb } from "./helpers/test-app.js";

describe("answeringAttachment: live before archived", () => {
  it("no candidate is unanswered", () => {
    expect(answeringAttachment([])).toEqual({ kind: "unanswered" });
  });
  it("a live paneless seat is not pane-bound over an archived pane-bound predecessor", () => {
    expect(answeringAttachment([{ archived: true, paneBound: true }, { archived: false, paneBound: false }])).toEqual({ kind: "answered", paneBound: false });
  });
  it("archived seats decide only when no live seat answers", () => {
    expect(answeringAttachment([{ archived: true, paneBound: false }, { archived: true, paneBound: true }])).toEqual({ kind: "answered", paneBound: true });
    expect(answeringAttachment([{ archived: true, paneBound: false }])).toEqual({ kind: "answered", paneBound: false });
  });
  it("among the deciding seats, any pane binds", () => {
    expect(answeringAttachment([{ archived: false, paneBound: false }, { archived: false, paneBound: true }])).toEqual({ kind: "answered", paneBound: true });
  });
});

describe("terminalTransportFor: the queue's rule over the seat answer", () => {
  const answering = (answer: NameAttachment) => {
    const asked: string[] = [];
    return { asked, seats: { attachmentAnswering: (name: string) => { asked.push(name); return answer; } } };
  };
  it("a name with no rig part keeps the pane path without asking", () => {
    for (const name of ["legacy-name", "@kernel"]) {
      const { asked, seats } = answering({ kind: "answered", paneBound: false });
      expect(terminalTransportFor(name, seats)).toBe(true);
      expect(asked).toEqual([]);
    }
  });
  it("fails open where the store carries no evidence, and otherwise follows the answer", () => {
    expect(terminalTransportFor("a@r", answering({ kind: "no-seats" }).seats)).toBe(true);
    expect(terminalTransportFor("a@r", answering({ kind: "unreadable" }).seats)).toBe(true);
    expect(terminalTransportFor("a@r", answering({ kind: "unanswered" }).seats)).toBe(false);
    expect(terminalTransportFor("a@r", answering({ kind: "answered", paneBound: true }).seats)).toBe(true);
    expect(terminalTransportFor("a@r", answering({ kind: "answered", paneBound: false }).seats)).toBe(false);
  });
});

describe("SqliteSeatReader.attachmentAnswering", () => {
  let db: Database.Database;
  let reader: SqliteSeatReader;
  beforeEach(() => { db = createFullTestDb(); reader = new SqliteSeatReader(db); });
  afterEach(() => db.close());

  let n = 0;
  function seat(rig: { id: string; name: string; archived?: boolean }, logical: string, opts: { session?: string; attachment?: string; tmuxSession?: string | null } = {}): void {
    if (!db.prepare("SELECT 1 FROM rigs WHERE id = ?").get(rig.id)) {
      db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run(rig.id, rig.name, rig.archived ? "2026-11-01T00:00:00Z" : null);
    }
    const node = `N-${rig.id}-${logical}`;
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(node, rig.id, logical, "claude-code");
    if (opts.session) db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, ?)").run(`S${String(++n).padStart(25, "0")}`, node, opts.session, "running");
    if (opts.attachment) {
      db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES (?, ?, ?, ?)").run(`B-${node}`, node, opts.tmuxSession ?? null, opts.attachment);
    }
  }
  const LIVE = { id: "R-LIVE", name: "team" };
  const OLD = { id: "R-OLD", name: "team", archived: true };

  it("an empty store has no seats", () => {
    expect(reader.attachmentAnswering("dev-impl@team")).toEqual({ kind: "no-seats" });
  });
  it("a store without a bindings table is unreadable", () => {
    seat(LIVE, "dev.impl", { session: "dev-impl@team" });
    db.exec("DROP TABLE bindings");
    expect(reader.attachmentAnswering("dev-impl@team")).toEqual({ kind: "unreadable" });
  });
  it("a minimal binding schema with only the fields needed for pane classification still answers", () => {
    seat(LIVE, "dev.impl", { session: "dev-impl@team" });
    db.exec("DROP TABLE bindings; CREATE TABLE bindings (node_id TEXT, tmux_session TEXT, attachment_type TEXT)");
    db.prepare("INSERT INTO bindings VALUES (?, ?, ?)").run("N-R-LIVE-dev.impl", "dev-impl@team", "external_cli");
    db.prepare("INSERT INTO bindings VALUES (?, ?, ?)").run("N-R-LIVE-dev.impl", "dev-impl@team", "tmux");
    expect(reader.attachmentAnswering("dev-impl@team")).toEqual({ kind: "answered", paneBound: true });
  });
  it("tmux and hc bindings with a session are panes; external_cli and a binding without a session are not", () => {
    seat(LIVE, "dev.tmux", { attachment: "tmux", tmuxSession: "dev-tmux@team" });
    seat(LIVE, "dev.hc", { attachment: "hc", tmuxSession: "dev-hc@team" });
    seat(LIVE, "dev.ext", { attachment: "external_cli", tmuxSession: "dev-ext@team" });
    seat(LIVE, "dev.none", { attachment: "tmux", tmuxSession: null });
    expect(["dev-tmux@team", "dev-hc@team", "dev-ext@team", "dev-none@team"].map((name) => reader.attachmentAnswering(name))).toEqual([
      { kind: "answered", paneBound: true }, { kind: "answered", paneBound: true },
      { kind: "answered", paneBound: false }, { kind: "answered", paneBound: false },
    ]);
  });
  it("a bound seat does not answer its different composed name", () => {
    seat(LIVE, "dev.impl", { attachment: "tmux", tmuxSession: "x" });
    expect(reader.attachmentAnswering("dev-impl@team")).toEqual({ kind: "unanswered" });
    expect(reader.attachmentAnswering("dev-impl@other")).toEqual({ kind: "unanswered" });
  });
  it("an unbound seat answers its composed name without claiming a pane", () => {
    seat(LIVE, "dev.impl");
    expect(reader.attachmentAnswering("dev-impl@team")).toEqual({ kind: "answered", paneBound: false });
  });
  it("a live paneless seat is not pane-bound because a same-named archived predecessor had a pane", () => {
    seat(OLD, "dev.impl", { session: "dev-impl@team", attachment: "tmux", tmuxSession: "dev-impl@team" });
    seat(LIVE, "dev.impl", { session: "dev-impl@team", attachment: "external_cli", tmuxSession: null });
    expect(reader.attachmentAnswering("dev-impl@team")).toEqual({ kind: "answered", paneBound: false });
  });
  it("an archived seat answers when no live seat does", () => {
    seat(OLD, "dev.impl", { session: "dev-impl@team", attachment: "tmux", tmuxSession: "dev-impl@team" });
    expect(reader.attachmentAnswering("dev-impl@team")).toEqual({ kind: "answered", paneBound: true });
  });
  it("a session name with no rig part answers by its session row", () => {
    seat(LIVE, "dev.impl", { session: "legacy-name", attachment: "tmux", tmuxSession: "legacy-name" });
    expect(reader.attachmentAnswering("legacy-name")).toEqual({ kind: "answered", paneBound: true });
  });
});
