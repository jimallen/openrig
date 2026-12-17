import { describe, expect, it } from "vitest";
import { resolveClaudeExecutable } from "../src/domain/provider/claude-auth-status-reader.js";
import { readCodexAuthMetadata } from "../src/domain/provider/codex-auth-reader.js";
import { collectClaudeSignalsFromProviderUsageDirectory } from "../src/domain/provider/claude-usage-reader.js";
import { parseInstant } from "../src/domain/time-values.js";

describe("provider filesystem ports", () => {
  it("looks for the first executable on the reader's PATH", () => {
    const candidates: string[] = [];
    const resolved = resolveClaudeExecutable({ PATH: "/missing:/found:/later" }, {
      isExecutableFile: (path) => { candidates.push(path); return path === "/found/claude"; },
    });
    expect(resolved).toBe("/found/claude");
    expect(candidates).toEqual(["/missing/claude", "/found/claude"]);
  });

  it("only reads the Codex seat registry and profile names through the port", () => {
    const reads: string[] = [];
    const result = readCodexAuthMetadata({
      listProfileNames: (path) => { expect(path).toBe("/codex/auth-profiles"); return { kind: "read", value: ["b.json", "a.json", "ignore.txt"] }; },
      readSeatRegistry: (path) => { reads.push(path); return { kind: "read", value: "seat\trig\truntime\tcwd\tauth_profile\tupdated_ts\ns\tr\tcodex\t/w\ta\tt\n" }; },
    }, { CODEX_HOME: "/codex" });
    expect(result.profiles).toEqual(["a", "b"]);
    expect(result.seats[0]?.authProfile).toBe("a");
    expect(reads).toEqual(["/codex/auth-seat-registry.tsv"]);
  });

  it("distinguishes an absent registry from an unreadable one", () => {
    const result = readCodexAuthMetadata({
      listProfileNames: () => ({ kind: "unreadable", absent: true, code: "ENOENT", message: "missing" }),
      readSeatRegistry: () => ({ kind: "unreadable", absent: false, code: "EACCES", message: "denied" }),
    }, { CODEX_HOME: "/codex" });
    expect(result.profilesRead).toEqual({ status: "absent" });
    expect(result.registry).toEqual({ status: "unreadable", code: "EACCES", malformedRows: 0 });
  });

  it("names an unreadable answer without a code 'unknown', and an unknown code by itself", () => {
    const result = readCodexAuthMetadata({
      listProfileNames: () => ({ kind: "unreadable", absent: false, message: "no code" }),
      readSeatRegistry: () => ({ kind: "unreadable", absent: false, code: "EWHATEVER", message: "odd" }),
    }, { CODEX_HOME: "/codex" });
    expect(result.profilesRead).toEqual({ status: "unreadable", code: "unknown" });
    expect(result.registry).toEqual({ status: "unreadable", code: "EWHATEVER", malformedRows: 0 });
  });

  it("discovers usage and reads the canonical seat cache through the port", () => {
    const data = JSON.stringify({ seatSession: "a@rig", accountKind: "subscription", asOf: "2026-01-01T00:00:00Z", rateLimits: { five_hour: { usedPercent: 23, resetsAt: "2026-01-01T02:00:00Z" } } });
    const reads: string[] = [];
    const signals = collectClaudeSignalsFromProviderUsageDirectory({
      list: () => ["a@rig.json"],
      read: (path) => { reads.push(path); return data; },
      readResult: (path) => { reads.push(path); return { kind: "read", value: data }; },
    }, "/cache", { now: () => parseInstant("2026-01-01T00:00:00.000Z") });
    expect(signals.find((s) => s.seatSession === "a@rig")?.usedPercent).toBe(23);
    expect(reads.length).toBe(2);
  });
});
