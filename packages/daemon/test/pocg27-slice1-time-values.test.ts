import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteSeatQuestionStore } from "../src/adapters/seat-question-store.js";
import { SqliteSeatDeliveryGuardStorage } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SqlitePluginCopyClaims } from "../src/adapters/sqlite-plugin-copy-claims.js";
import {
  settleQuestionsOnActivity,
  type SeatQuestionRepository,
} from "../src/domain/seat-question-policy.js";
import { SeatQuestionHealthSource } from "../src/domain/seat-question-health.js";
import { pruneDroppedPluginFiles } from "../src/domain/plugin-copy-prune.js";
import { activityTimeOf, instantOf, InvalidTimeValueError, parseInstant, type Instant } from "../src/domain/time-values.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";

const DOMAIN_DIR = fileURLToPath(new URL("../src/domain", import.meta.url));

function paramTypesOf(relFile: string, ifaceName: string): Map<string, string> {
  const full = path.join(DOMAIN_DIR, relFile);
  const sf = ts.createSourceFile(full, fs.readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true);
  const found: Map<string, string> = new Map();
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === ifaceName) {
      for (const member of node.members) {
        if (ts.isMethodSignature(member)) {
          const methodName = member.name.getText(sf);
          for (const param of member.parameters) {
            const paramName = param.name.getText(sf);
            found.set(`${methodName}.${paramName}`, param.type ? param.type.getText(sf) : "any");
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("workspaces-pocg.27 Slice 1 — port time parameters use Instant", () => {
  it("pins all 10 port method time parameters across SeatQuestionRepository, SeatDeliveryGuardStorage, and PluginCopyClaims to Instant", () => {
    const sq = paramTypesOf("seat-question-policy.ts", "SeatQuestionRepository");
    expect(sq.get("claimAutoAnswer.atIso")).toBe("Instant");
    expect(sq.get("settle.atIso")).toBe("Instant");
    expect(sq.get("settleFromActivity.atIso")).toBe("Instant");
    expect(sq.get("markLogged.atIso")).toBe("Instant");
    expect(sq.get("markNoted.atIso")).toBe("Instant");
    expect(sq.get("autoAnsweredSince.sinceIso")).toBe("Instant");

    const sdg = paramTypesOf("seat-delivery-guard.ts", "SeatDeliveryGuardStorage");
    expect(sdg.get("recoverActivation.effectiveAt")).toBe("Instant");
    expect(sdg.get("recordPreferenceChange.at")).toBe("Instant");
    expect(sdg.get("activatePreferenceChange.effectiveAt")).toBe("Instant");

    const pcp = paramTypesOf("plugin-copy-prune.ts", "PluginCopyClaims");
    expect(pcp.get("setClaims.at")).toBe("Instant");
  });

  it("rejects empty, unparseable, non-canonical ISO, SQLite UTC, and offset spellings at parseInstant", () => {
    for (const bad of [
      "",
      "not-a-date",
      "2031-03-04T10:01:00Z",
      "2031-03-04 10:01:00",
      "2031-03-04T10:01:00.000+02:00",
    ]) {
      expect(() => parseInstant(bad), `expected InvalidTimeValueError for ${JSON.stringify(bad)}`).toThrow(InvalidTimeValueError);
    }
  });
});

describe("workspaces-pocg.27 Slice 1 — settleQuestionsOnActivity damaged-time normalization and fallback", () => {
  const fixedNow = new Date("2031-03-04T12:00:00.000Z");
  const fixedNowInstant = instantOf(fixedNow);

  function activityWith(eventAt: string | undefined): AgentActivity {
    return {
      state: "idle",
      reason: "hook",
      evidenceSource: "runtime_hook",
      sampledAt: parseInstant("2031-03-04T12:00:00.000Z"),
      evidence: null,
      runtime: "claude-code",
      rawEvent: "PostToolUse",
      rawSubtype: "AskUserQuestion",
      ...(eventAt !== undefined ? { eventAt: activityTimeOf(eventAt) } : {}),
    };
  }

  it("passes valid canonical eventAt byte-identically", () => {
    const calls: { atIso: Instant }[] = [];
    const store: Pick<SeatQuestionRepository, "settleFromActivity"> = {
      settleFromActivity: (_nodeId, _rawEvent, _rawSubtype, atIso) => {
        calls.push({ atIso: parseInstant(atIso) });
        return 1;
      },
    };
    const listener = settleQuestionsOnActivity(store, { now: () => c1InstantOf((() => fixedNow)()) });
    listener(activityWith("2031-03-04T10:01:00.250Z"), { nodeId: mintNodeId("n1") });
    expect(calls).toEqual([{ atIso: parseInstant("2031-03-04T10:01:00.250Z") }]);
  });

  it.each([
    ["non-canonical ISO without milliseconds", "2031-03-04T10:01:00Z", "2031-03-04T10:01:00.000Z"],
    ["SQLite UTC datetime text", "2031-03-04 10:01:00", "2031-03-04T10:01:00.000Z"],
  ])("normalizes %s to canonical Instant instead of forwarding raw non-canonical text", (_label, raw, expected) => {
    const received: string[] = [];
    const store: Pick<SeatQuestionRepository, "settleFromActivity"> = {
      settleFromActivity: (_nodeId, _rawEvent, _rawSubtype, atIso) => {
        received.push(atIso);
        return 1;
      },
    };
    const listener = settleQuestionsOnActivity(store, { now: () => c1InstantOf((() => fixedNow)()) });
    listener(activityWith(raw), { nodeId: mintNodeId("n1") });
    expect(received).toEqual([expected]);
  });

  it.each([
    ["missing (undefined)", undefined],
    ["empty string", ""],
    ["unparseable text", "not-a-date"],
    ["offset spelling", "2031-03-04T10:01:00.000+02:00"],
  ])("falls back to instantOf(now()) without throwing on %s eventAt", (_label, raw) => {
    const received: string[] = [];
    const store: Pick<SeatQuestionRepository, "settleFromActivity"> = {
      settleFromActivity: (_nodeId, _rawEvent, _rawSubtype, atIso) => {
        received.push(atIso);
        return 1;
      },
    };
    const listener = settleQuestionsOnActivity(store, { now: () => c1InstantOf((() => fixedNow)()) });
    listener(activityWith(raw), { nodeId: mintNodeId("n1") });
    expect(received).toEqual([fixedNowInstant]);
  });
});

describe("workspaces-pocg.27 Slice 1 — SQLite adapters stay byte-identical on canonical Instants", () => {
  function openDb() {
    const db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n1', 'rig-1', 'worker')").run();
    return db;
  }

  it("SqliteSeatQuestionStore persists and queries byte-identical canonical ISO timestamps", () => {
    const db = openDb();
    try {
      const store = new SqliteSeatQuestionStore(db);
      const asked = parseInstant("2031-03-04T10:00:00.000Z");
      const due = parseInstant("2031-03-04T10:15:00.000Z");
      const claimed = parseInstant("2031-03-04T10:15:00.123Z");
      const logged = parseInstant("2031-03-04T10:15:01.456Z");
      const noted = parseInstant("2031-03-04T10:15:02.789Z");
      const since = parseInstant("2031-03-04T09:00:00.000Z");

      expect(store.insert({
        id: "q-1",
        rigId: mintRigId("rig-1"),
        nodeId: mintNodeId("n1"),
        sessionName: mintSessionName("worker@rig"),
        generation: null,
        state: "waiting",
        toolInput: { questions: [{ question: "Go?", options: [{ label: "Yes (Recommended)" }] }] },
        askedAt: asked,
        dueAt: due,
        note: null,
      })).toBe(true);
      expect(store.claimAutoAnswer("q-1", claimed, { "Go?": "Yes (Recommended)" })).toBe(true);
      expect(store.markLogged("q-1", logged)).toBe(true);
      expect(store.markNoted("q-1", noted)).toBe(true);

      const saved = store.get("q-1");
      expect(saved?.settledAt?.text).toBe("2031-03-04T10:15:00.123Z");
      expect(saved?.loggedAt?.text).toBe("2031-03-04T10:15:01.456Z");
      expect(saved?.notedAt?.text).toBe("2031-03-04T10:15:02.789Z");
      expect(store.autoAnsweredSince(since)).toEqual([
        { id: "q-1", sessionName: mintSessionName("worker@rig"), state: "answered_auto", logged: true, noted: true },
      ]);
    } finally {
      db.close();
    }
  });

  it("SeatQuestionHealthSource throws InvalidTimeValueError (not RangeError) when clock returns Invalid Date", () => {
    const db = openDb();
    try {
      const store = new SqliteSeatQuestionStore(db);
      const source = new SeatQuestionHealthSource(store, () => null, { now: () => c1InstantOf((() => new Date(Number.NaN))()) });
      expect(() => source.coverage()).toThrow(InvalidTimeValueError);
    } finally {
      db.close();
    }
  });

  it("SqliteSeatDeliveryGuardStorage persists byte-identical canonical ISO timestamps", () => {
    const db = openDb();
    try {
      const storage = new SqliteSeatDeliveryGuardStorage(db);
      const requestedAt = parseInstant("2031-03-04T11:00:00.100Z");
      const activatedAt = parseInstant("2031-03-04T11:00:01.200Z");
      const recoveredAt = parseInstant("2031-03-04T11:05:00.300Z");

      const firstId = storage.recordPreferenceChange(mintNodeId("n1"), true, "human", "focus", requestedAt);
      storage.activatePreferenceChange(mintNodeId("n1"), true, firstId, activatedAt);
      const secondId = storage.recordPreferenceChange(mintNodeId("n1"), false, "human", "done", requestedAt);
      storage.recoverActivation(recoveredAt);

      const guardRow = db.prepare("SELECT changed_at FROM seat_delivery_guards WHERE node_id = ?").get("n1");
      expect(guardRow).toEqual({ changed_at: "2031-03-04T11:00:00.100Z" });
      const firstChange = db.prepare("SELECT requested_at, effective_at FROM seat_delivery_guard_changes WHERE id = ?").get(firstId);
      expect(firstChange).toEqual({ requested_at: "2031-03-04T11:00:00.100Z", effective_at: "2031-03-04T11:00:01.200Z" });
      const secondChange = db.prepare("SELECT requested_at, effective_at FROM seat_delivery_guard_changes WHERE id = ?").get(secondId);
      expect(secondChange).toEqual({ requested_at: "2031-03-04T11:00:00.100Z", effective_at: "2031-03-04T11:05:00.300Z" });
    } finally {
      db.close();
    }
  });

  it("SqlitePluginCopyClaims and pruneDroppedPluginFiles persist byte-identical canonical ISO timestamps", () => {
    const db = openDb();
    try {
      const claims = new SqlitePluginCopyClaims(db);
      const at = parseInstant("2031-03-04T12:34:56.789Z");
      const target = "/seat/.claude/plugins/p/a.txt";
      claims.setClaims("/seat/.claude/plugins/p", "n1", new Set([target]), at);
      const row = db.prepare("SELECT claimed_at FROM plugin_copy_claims WHERE target_path = ? AND owner_node_id = ?").get(target, "n1");
      expect(row).toEqual({ claimed_at: "2031-03-04T12:34:56.789Z" });

      const spy = vi.spyOn(claims, "setClaims");
      pruneDroppedPluginFiles({
        cwd: "/seat",
        targetDir: "/seat/.claude/plugins/p",
        wanted: new Set([target]),
        owner: "n1",
        ledger: { lastHash: () => null, forget: () => { return; } },
        claims,
        fs: { readFile: () => "", lstat: () => "file", removeFile: () => { return; } },
        clock: { now: () => at },
      });
      expect(spy).toHaveBeenCalledWith("/seat/.claude/plugins/p", "n1", new Set([target]), at);
    } finally {
      db.close();
    }
  });
});
