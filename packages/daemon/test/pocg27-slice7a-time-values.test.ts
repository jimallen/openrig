import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { nodeCodexAuthFiles } from "../src/adapters/node-provider-files.js";
import { sqliteProviderSeatClaudeHome } from "../src/adapters/sqlite-provider-seat-homes.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { claudeAuthStatusReader, type ClaudeAuthAnswer, type ClaudeAuthReader } from "../src/domain/provider/claude-auth-status-reader.js";
import { ClaudeUsageWindows, type ClaudeWindowSample } from "../src/domain/provider/claude-usage-windows.js";
import { CodexUsageWindows } from "../src/domain/provider/codex-usage-windows.js";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";
import type { UsageReadOutcome } from "../src/domain/provider/usage-windows.js";
import { providerRoutes } from "../src/routes/provider.js";
import { parseInstant, storedTimeOf, timeTextOf } from "../src/domain/time-values.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { setContextValue } from "./helpers/context.js";
import { must } from "./helpers/must.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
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

describe("workspaces-pocg.27 Slice 7a: UsageSamples & ClaudeUsageWindows", () => {
  it("pins all 5 Slice 7a fields and port parameters to TimeText / Instant", () => {
    expect(readInterfaceProp("../src/domain/usage-samples.ts", "UsageSeriesQuery", "sinceIso")).toBe("TimeText | undefined");
    expect(readInterfaceProp("../src/domain/usage-samples.ts", "UsageSeriesQuery", "untilIso")).toBe("TimeText | undefined");
    expect(readInterfaceMethodParam("../src/domain/usage-samples.ts", "UsageSamples", "appendContextSample", "capturedAt")).toBe("Instant");
    expect(readInterfaceMethodParam("../src/domain/usage-samples.ts", "UsageSamples", "appendProviderWindowSample", "capturedAt")).toBe("Instant");
    expect(readInterfaceProp("../src/domain/provider/claude-usage-windows.ts", "Snapshot", "at")).toBe("Instant");
  });

  it("SqliteUsageSamples writes canonical Instant capturedAt and preserves capturedAtBound semantics across TimeText offset, sub-ms, and invalid bounds", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const store = new SqliteUsageSamples(db);

    const t1 = parseInstant("2026-08-07T10:00:00.000Z");
    const t2 = parseInstant("2026-08-07T10:00:00.001Z");
    expect(store.appendContextSample({
      nodeId: mintNodeId("node-1"),
      seatSession: "a@r",
      source: "claude_statusline_json",
      sampledAt: timeTextOf(t1),
      totalInputTokens: 100,
      totalOutputTokens: 10,
      usedPercentage: 5,
    }, t1)).toBe(true);
    expect(store.appendContextSample({
      nodeId: mintNodeId("node-1"),
      seatSession: "a@r",
      source: "claude_statusline_json",
      sampledAt: timeTextOf(t2),
      totalInputTokens: 200,
      totalOutputTokens: 20,
      usedPercentage: 10,
    }, t2)).toBe(true);
    expect(store.appendProviderWindowSample({
      seatSession: "a@r",
      window: "five_hour",
      usedPercent: 25,
      resetsAt: timeTextOf("2026-08-07T15:00:00.000Z"),
      asOf: t2,
    }, t2)).toBe(true);

    // Offset & sub-millisecond bounds stay identical to base capturedAtBound behavior.
    expect(store.series({ seatSession: "a@r", lane: "context", sinceIso: timeTextOf("2026-08-07T11:00:00+01:00") }).map((r) => r.totalInputTokens)).toEqual([100, 200]);
    expect(store.series({ seatSession: "a@r", lane: "context", sinceIso: timeTextOf("2026-08-07T11:00:00.0001+01:00") }).map((r) => r.totalInputTokens)).toEqual([200]);
    expect(store.series({ seatSession: "a@r", lane: "context", untilIso: timeTextOf("2026-08-07T11:00:00.0001+01:00") }).map((r) => r.totalInputTokens)).toEqual([100]);
    // Unsupported invalid calendar bound stays raw string comparison (never throws).
    expect(store.series({ seatSession: "a@r", lane: "context", sinceIso: timeTextOf("2026-02-30T10:00:00Z") }).map((r) => r.totalInputTokens)).toEqual([100, 200]);
  });

  it("ClaudeUsageWindows.refresh accepts canonical, no-ms Z, offset ISO, and SQLite UTC observedAt as canonical Instant", async () => {
    const sample: ClaudeWindowSample = {
      seatSession: "a@r",
      window: "five_hour",
      usedPercent: 30,
      resetsAt: storedTimeOf("2026-10-12T17:00:00.000Z"),
      sampledAt: storedTimeOf("2026-10-12T11:59:00.000Z"),
    };
    const authA: ClaudeAuthAnswer["auth"] = {
      loggedIn: true, authMethod: "claude.ai", email: "a@example.test", orgId: "org-1", orgName: "Org 1", subscriptionType: "team",
    };
    const authB: ClaudeAuthAnswer["auth"] = {
      loggedIn: true, authMethod: "claude.ai", email: "b@example.test", orgId: "org-2", orgName: "Org 2", subscriptionType: "team",
    };

    // Valid spellings: canonical, no-ms Z, positive/negative UTC offsets, and SQLite UTC (read as UTC regardless of host TZ).
    const validCases: { input: string; canonical: string; tz?: string }[] = [
      { input: "2026-10-12T12:00:00.000Z", canonical: "2026-10-12T12:00:00.000Z" },
      { input: "2026-10-12T12:00:00Z", canonical: "2026-10-12T12:00:00.000Z" },
      { input: "2026-10-12T14:00:00+02:00", canonical: "2026-10-12T12:00:00.000Z" },
      { input: "2026-10-12T08:00:00.25-04:00", canonical: "2026-10-12T12:00:00.250Z" },
      { input: "2026-10-12 12:00:00", canonical: "2026-10-12T12:00:00.000Z", tz: "America/New_York" },
      { input: "2026-10-12 12:00:00", canonical: "2026-10-12T12:00:00.000Z", tz: "Europe/Berlin" },
    ];

    const savedTz = process.env["TZ"];
    try {
      for (const { input, canonical, tz } of validCases) {
        if (tz) process.env["TZ"] = tz;
        const windows = new ClaudeUsageWindows({
          readIdentity: () => Promise.resolve({ ok: true, observedAt: input, auth: authA }),
          listSamples: () => [sample],
          clock: { now: () => parseInstant("2026-10-12T12:05:00.000Z") },
        });
        const res = await windows.refresh();
        expect(res.refresh, input).toEqual({ at: canonical, outcome: "ok", coalesced: false });
        const projected = windows.project("2026-10-12T12:05:00.000Z");
        expect(projected[0]?.identityNote, input).toContain(`refresh at ${canonical}`);
      }
    } finally {
      if (savedTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = savedTz;
    }

    // Superseded snapshot carries canonical Instant for both Snapshot.at and supersededAt.
    const outcomes: UsageReadOutcome<ClaudeAuthAnswer>[] = [
      { ok: true, observedAt: "2026-10-12T12:00:00Z", auth: authA },
      { ok: true, observedAt: "2026-10-12T14:05:00+02:00", auth: authB },
    ];
    let idx = 0;
    const windows = new ClaudeUsageWindows({
      readIdentity: () => Promise.resolve(must(outcomes[idx++])),
      listSamples: () => [sample],
      clock: { now: () => parseInstant("2026-10-12T12:05:00.000Z") },
    });
    await windows.refresh();
    await windows.refresh();
    const projected = windows.project("2026-10-12T12:05:00.000Z");
    expect(projected[0]?.identityNote).toContain("refresh at 2026-10-12T12:05:00.000Z");
    expect(projected[1]?.identityNote).toContain("refresh at 2026-10-12T12:00:00.000Z");
    expect(projected[1]?.identityNote).toContain("a refresh at 2026-10-12T12:05:00.000Z reported another login");
  });

  it("empty or unparseable observedAt records a failed refresh without crashing ClaudeUsageWindows, ProviderServiceImpl, or provider HTTP routes", async () => {
    const sample: ClaudeWindowSample = {
      seatSession: "a@r",
      window: "five_hour",
      usedPercent: 30,
      resetsAt: storedTimeOf("2026-10-12T17:00:00.000Z"),
      sampledAt: storedTimeOf("2026-10-12T11:59:00.000Z"),
    };
    const authJson = JSON.stringify({
      loggedIn: true, authMethod: "claude.ai", email: "a@example.test", orgId: "org-1", orgName: "Org 1", subscriptionType: "team",
    });

    const timestamps = [
      "2026-10-12T12:00:00.000Z",
      "",
      "not-a-date",
      "2026-02-30T12:00:00Z",
      "2026-02-30 12:00:00",
      "2026-10-12T12:00:00+25:00",
    ];
    let call = 0;
    const baseReader = claudeAuthStatusReader(
      () => Promise.resolve({ code: 0, signal: null, stdout: authJson, stderr: "", timedOut: false }),
      fixedHostEnvironment({ environment: { PATH: "/fake/bin" } }),
      { isExecutableFile: (p) => p === "/fake/bin/claude" },
      { clock: { now: () => parseInstant("2026-10-12T12:00:00.000Z") } },
    );
    const reader: ClaudeAuthReader = async () => {
      const res = await baseReader();
      return res.ok ? { ...res, observedAt: timestamps[call++] ?? "not-a-date" } : res;
    };

    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);

    const fixedClock = { now: () => parseInstant("2026-10-12T12:05:00.000Z") };
    const claude = new ClaudeUsageWindows({
      readIdentity: reader,
      listSamples: () => [sample],
      clock: fixedClock,
    });
    const codex = new CodexUsageWindows({
      read: () => Promise.resolve({ ok: false, at: "2026-10-12T12:05:00.000Z", reason: "binary_not_found", detail: "unused" }),
      clock: fixedClock,
    });
    const svc = new ProviderServiceImpl({
      codexAuthFiles: nodeCodexAuthFiles,
      host: fixedHostEnvironment(),
      seatClaudeHome: sqliteProviderSeatClaudeHome(db),
      inventory: inventoryOver(db),
      listRigs: () => [],
      env: {},
      clock: fixedClock,
      usageWindows: { enabled: () => true, windows: codex, claude },
    });

    const app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "providerService", svc);
      await next();
    });
    app.route("/api/provider", providerRoutes());

    const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
    const readJsonRecord = async (res: Response): Promise<Record<string, unknown>> => {
      const parsed: unknown = await res.json();
      expect(isRecord(parsed)).toBe(true);
      return isRecord(parsed) ? parsed : {};
    };

    // First refresh succeeds and seeds the current snapshot.
    const okRes = await app.request("/api/provider/usage/refresh", {
      method: "POST",
      body: JSON.stringify({ provider: "claude" }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await readJsonRecord(okRes);
    expect(okBody["refresh"]).toEqual({ at: "2026-10-12T12:00:00.000Z", outcome: "ok", coalesced: false });
    expect(Array.isArray(okBody["usage"]) && okBody["usage"].length).toBe(1);

    // Subsequent refreshes with empty / unparseable observedAt never throw or 500;
    // they return HTTP 200 with outcome="failed" and keep the prior valid snapshot.
    for (const bad of timestamps.slice(1)) {
      const res = await app.request("/api/provider/usage/refresh", {
        method: "POST",
        body: JSON.stringify({ provider: "claude" }),
      });
      expect(res.status, JSON.stringify(bad)).toBe(200);
      const body = await readJsonRecord(res);
      expect(isRecord(body["refresh"]), JSON.stringify(bad)).toBe(true);
      if (isRecord(body["refresh"])) {
        expect(body["refresh"]["at"], JSON.stringify(bad)).toBe("2026-10-12T12:05:00.000Z");
        expect(body["refresh"]["outcome"], JSON.stringify(bad)).toBe("failed");
        expect(body["refresh"]["reason"], JSON.stringify(bad)).toBe("auth_status_failed");
        expect(body["refresh"]["coalesced"], JSON.stringify(bad)).toBe(false);
        expect(typeof body["refresh"]["detail"] === "string" && body["refresh"]["detail"].includes("invalid observedAt timestamp"), JSON.stringify(bad)).toBe(true);
      }
      const usage: unknown[] = Array.isArray(body["usage"]) ? body["usage"] : [];
      expect(usage.length, JSON.stringify(bad)).toBe(1);
      const row: unknown = usage[0];
      expect(isRecord(row) && row["provider"] === "claude" && typeof row["identityNote"] === "string" && row["identityNote"].includes("refresh at 2026-10-12T12:00:00.000Z"), JSON.stringify(bad)).toBe(true);
    }

    // Status read continues to serve HTTP 200 with the preserved reading.
    const statusRes = await app.request("/api/provider/status");
    expect(statusRes.status).toBe(200);
    const statusBody = await readJsonRecord(statusRes);
    const statusUsage: unknown[] = Array.isArray(statusBody["usage"]) ? statusBody["usage"] : [];
    const claudeRow: unknown = statusUsage.find((r) => isRecord(r) && r["provider"] === "claude");
    expect(isRecord(claudeRow) && typeof claudeRow["identityNote"] === "string" && claudeRow["identityNote"].includes("refresh at 2026-10-12T12:00:00.000Z")).toBe(true);
  });
});
