import { systemClock } from "../src/adapters/system-clock.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import { NodeContextUsageSources } from "../src/adapters/node-context-usage-sources.js";
import { SqliteContextUsageRecords } from "../src/adapters/sqlite-context-usage-records.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

const opened: ReturnType<typeof createDb>[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readInterfaceProp(relPath: string, interfaceName: string, propName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === propName && member.type) {
          found = member.type.getText(sf);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${propName} not found in ${relPath}`);
  return found;
}

function readInterfaceMethodParam(relPath: string, interfaceName: string, methodName: string, paramName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isMethodSignature(member) && ts.isIdentifier(member.name) && member.name.text === methodName) {
          for (const param of member.parameters) {
            if (ts.isIdentifier(param.name) && param.name.text === paramName && param.type) {
              found = param.type.getText(sf);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${methodName}(${paramName}) not found in ${relPath}`);
  return found;
}

describe("workspaces-pocg.27 Slice 7b: PiUsage Ledger & ContextUsageSources", () => {
  it("pins all 4 Slice 7b port parameters and fields to Instant / TimeText", () => {
    expect(readInterfaceMethodParam("../src/domain/provider/pi/pi-usage-ledger.ts", "PiUsage", "record", "recordedAt")).toBe("Instant");
    expect(readInterfaceMethodParam("../src/domain/provider/pi/pi-usage-ledger.ts", "PiUsage", "recordCharges", "recordedAt")).toBe("Instant");
    expect(readInterfaceProp("../src/domain/context-usage-sources.ts", "SidecarRaw", "sampled_at")).toBe("TimeText");
    expect(readInterfaceProp("../src/domain/context-usage-sources.ts", "CodexTokenCountEvent", "timestamp")).toBe("TimeText");
  });

  it("SqlitePiUsage.record and recordCharges persist canonical Instant recordedAt and tolerate legacy non-canonical recorded_at rows on read", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const ledger = new SqlitePiUsage(db);

    const tRecord = parseInstant("2026-10-14T04:20:00.000Z");
    const tCharge = parseInstant("2026-10-14T04:21:00.000Z");

    const rec = ledger.record({
      seatSession: "pi-seat@rig",
      nodeId: null,
      generation: null,
      piSessionId: "pi-s1",
      facts: [{
        entryId: "e1",
        parentEntryId: null,
        entryTimestamp: timeTextOf("2026-10-14T04:10:00Z"),
        kind: "assistant",
        usageCategory: null,
        provider: "openrouter",
        model: "z-ai/glm-5.2",
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        costTotal: 0.01,
        stopReason: "stop",
        origin: "own",
        api: "openai-completions",
        responseId: "gen-e1",
      }],
    }, tRecord);
    expect(rec).toEqual({ stored: 1, duplicates: 0 });

    const chg = ledger.recordCharges({
      seatSession: "pi-seat@rig",
      piSessionId: "pi-s1",
      charges: [{
        entryId: "e1",
        generationId: "gen-e1",
        status: "charged",
        totalCostUsd: 0.012,
        upstreamInferenceCostUsd: null,
        cacheDiscountUsd: null,
        isByok: false,
        providerName: "Z.AI",
        model: "z-ai/glm-5.2",
        apiType: "completions",
        workspaceId: "ws-1",
        generationCreatedAt: timeTextOf("2026-10-14T04:10:01Z"),
        credentialSource: "OPENROUTER_API_KEY",
        reason: null,
      }],
    }, tCharge);
    expect(chg).toEqual({ stored: 1, unchanged: 0, refused: 0, acknowledged: ["e1"] });

    expect(db.prepare("SELECT recorded_at, entry_timestamp FROM pi_usage_entries WHERE entry_id = 'e1'").get()).toEqual({
      recorded_at: "2026-10-14T04:20:00.000Z",
      entry_timestamp: "2026-10-14T04:10:00Z",
    });
    expect(db.prepare("SELECT recorded_at, generation_created_at FROM pi_usage_charges WHERE entry_id = 'e1'").get()).toEqual({
      recorded_at: "2026-10-14T04:21:00.000Z",
      generation_created_at: "2026-10-14T04:10:01Z",
    });

    // Legacy non-canonical or damaged recorded_at rows already in SQLite still read cleanly without throwing.
    db.prepare("UPDATE pi_usage_entries SET recorded_at = ? WHERE entry_id = 'e1'").run("2026-10-14 04:20:00");
    db.prepare("UPDATE pi_usage_charges SET recorded_at = ? WHERE entry_id = 'e1'").run("not-a-date");
    expect(ledger.latestSessions("pi-seat@rig")).toEqual([{ seatSession: "pi-seat@rig", piSessionId: "pi-s1" }]);
    expect(ledger.sessionEntries("pi-seat@rig", "pi-s1").map((e) => e.entryTimestamp.text)).toEqual(["2026-10-14T04:10:00Z"]);
    expect(ledger.hasChargeOutcome("pi-s1")).toBe(true);
    expect(ledger.openRouterRequests("pi-seat@rig", "pi-s1")[0]?.totalCostUsd).toBe(0.012);
  });

  it("NodeContextUsageSources and ContextUsageStore preserve canonical, non-canonical, empty, damaged, and absent SidecarRaw.sampled_at and CodexTokenCountEvent.timestamp verbatim", () => {
    const root = mkdtempSync(join(tmpdir(), "pocg27-s7b-"));
    dirs.push(root);
    const codex = join(root, "codex");
    mkdirSync(join(root, "state", "context-usage"), { recursive: true });
    mkdirSync(codex, { recursive: true });

    const sources = new NodeContextUsageSources({ host: fixedHostEnvironment(), stateDir: root, codexHome: codex });
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const store = new ContextUsageStore(new SqliteContextUsageRecords(db), { host: fixedHostEnvironment(), stateDir: root, codexHome: codex, clock: systemClock }, sources);

    const seat = mintSessionName("worker@rig");
    const sidecarPath = sources.getSidecarPath(seat);
    const rolloutPath = join(codex, "rollout.jsonl");
    const codexDb = new Database(join(codex, "state_5.sqlite"));
    try {
      codexDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
      codexDb.prepare("INSERT INTO threads VALUES (?, ?)").run("thread-1", rolloutPath);
    } finally {
      codexDb.close();
    }

    const timeCases: (string | undefined)[] = [
      "2026-10-12T12:00:00.000Z",
      "2026-10-12T12:00:00Z",
      "2026-10-12T14:00:00+02:00",
      "",
      "not-a-date",
      undefined,
    ];

    for (const rawTime of timeCases) {
      const sidecarPayload: Record<string, unknown> = {
        session_id: "sess-1",
        session_name: seat,
        context_window: { used_percentage: 42, remaining_percentage: 58, context_window_size: 200000, total_input_tokens: 1000, total_output_tokens: 100 },
        ...(rawTime !== undefined ? { sampled_at: rawTime } : {}),
      };
      writeFileSync(sidecarPath, JSON.stringify(sidecarPayload));
      const read = sources.readSidecar(seat);
      expect(read.ok, JSON.stringify(rawTime)).toBe(true);
      if (read.ok) {
        expect(read.data.sampled_at, JSON.stringify(rawTime)).toBe(rawTime);
      }
      const norm = store.readAndNormalize(seat);
      expect(norm.availability, JSON.stringify(rawTime)).toBe("known");
      expect(norm.sampledAt, JSON.stringify(rawTime)).toBe(rawTime ?? null);
      if (rawTime === "" || rawTime === "not-a-date" || rawTime === undefined) {
        expect(norm.fresh, JSON.stringify(rawTime)).toBe(false);
      }

      const codexEvent: Record<string, unknown> = {
        ...(rawTime !== undefined ? { timestamp: rawTime } : {}),
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000 },
            model_context_window: 10000,
          },
        },
      };
      writeFileSync(rolloutPath, `${JSON.stringify(codexEvent)}\n`);
      const latest = sources.readLatestCodexTokenCount(rolloutPath);
      expect(latest, JSON.stringify(rawTime)).not.toBeNull();
      expect(latest?.timestamp, JSON.stringify(rawTime)).toBe(rawTime);
      const codexNorm = store.readCodexAndNormalize({ threadId: "thread-1", sessionName: seat });
      expect(codexNorm.availability, JSON.stringify(rawTime)).toBe("known");
      expect(codexNorm.sampledAt, JSON.stringify(rawTime)).toBe(rawTime ?? null);
      if (rawTime === "" || rawTime === "not-a-date" || rawTime === undefined) {
        expect(codexNorm.fresh, JSON.stringify(rawTime)).toBe(false);
      }
    }
  });
});
