import { clockReading } from "./helpers/clock-reading.js";
// workspaces-43k2.76 C8: the gateway and mission-control files read no ambient clock, pid or stdio, and the three sites that had no
// seam (the channel-operation receipt, the archived human fragment, the recently-active row with no timestamp) read the injected clock.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runChannelOperation } from "../src/domain/gateway/channel-operations.js";
import { MissionControlReadLayer } from "../src/domain/mission-control/mission-control-read-layer.js";
import type { MissionControlFleetCliCapability } from "../src/domain/mission-control/mission-control-fleet-cli-capability.js";
import type { QueueRepository } from "../src/domain/queue-repository.js";
import type { ViewProjector, ViewQueryResult } from "../src/domain/view-projector.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";

const DOMAIN = join(dirname(fileURLToPath(import.meta.url)), "../src/domain");
const C8_FILES = [
  "gateway/channel-operations.ts",
  "gateway/gateway-subsystem.ts",
  "gateway/human-readiness.ts",
  "gateway/human-registry.ts",
  "gateway/slack/state-store.ts",
  "gateway/slack/thread-seat-map.ts",
  "mission-control/mission-control-fleet-cli-capability.ts",
  "mission-control/mission-control-read-layer.ts",
  "mission-control/mission-control-write-contract.ts",
  "mission-control/notification-dispatcher.ts"
] as const;
const AMBIENT = /Date\.now\(\)|new Date\(\)|\bprocess\.pid\b|\bprocess\.std(?:err|out)\.write\b/g;
const ambientReads = (text: string): string[] => [...text.matchAll(AMBIENT)].map((m) => m[0]);
const FIXED = "2031-01-02T03:04:05.000Z";
const fixedClock: Clock = { now: () => parseInstant(FIXED) };
const RECENT: ViewQueryResult = { viewName: "recently-active", generatedAt: FIXED, rows: [{ destination_session: "a@rig" }], rowCount: 1 };
function show(viewName: "execution"): Promise<ViewQueryResult>;
function show(viewName: string): ViewQueryResult;
function show(viewName: string): ViewQueryResult | Promise<ViewQueryResult> {
  return viewName === "execution" ? Promise.resolve(RECENT) : RECENT;
}

describe("C8 files read no ambient clock, pid or stdio", () => {
  it("the detector finds each kind of ambient read (positive control)", () => {
    const planted = "Date.now(); new Date(); process.pid; process.stderr.write(x); process.stdout.write(y); new Date(0);";
    expect(ambientReads(planted)).toEqual(["Date.now()", "new Date()", "process.pid", "process.stderr.write", "process.stdout.write"]);
  });
  it.each(C8_FILES)("%s holds none", (file) => {
    expect(ambientReads(readFileSync(join(DOMAIN, file), "utf8"))).toEqual([]);
  });
});

describe("the no-seam sites read the injected clock", () => {
  it("a channel-operation receipt is stamped by the clock it is given", async () => {
    const lines: string[] = [];
    const { receipt } = await runChannelOperation({
      actor: "owner@rig", provenance: "claimed:v1", reason: "pin", action: "verify", subject: "slack", before: {},
      run: () => Promise.resolve({ value: 1, after: {}, effect: "observed" as const }),
    }, "/nonexistent-home", { appendLine: (_file, line) => { lines.push(line); } }, fixedClock);
    expect(receipt.at).toBe(FIXED);
    expect(lines.map((l) => (JSON.parse(l) as { at: string }).at)).toEqual([FIXED, FIXED]);
  });

  it("a recently-active row with no timestamp falls back to the injected clock, not the host's", async () => {
    const layer = new MissionControlReadLayer({
      clock: clockReading(() => new Date(FIXED)),
      queueRepo: stubOf<QueueRepository>({}),
      viewProjector: stubOf<ViewProjector>({ show }),
      fleetCliCapability: stubOf<MissionControlFleetCliCapability>({}),
    });
    const result = await layer.readView("recently-active");
    expect(result.rows.map((r) => r.lastUpdate)).toEqual([FIXED]);
  });
});

// CoS ruling (R90 F1, 2026-12-17): a time that escapes comes through the shared Clock port, never a raw () => Date or () => Instant callback.
const RAW_TIME_CALLBACK = /\(\)\s*(?::\s*(?:Date|Instant)\s*)?=>\s*(?:Date|Instant)\b|\(\)\s*:\s*(?:Date|Instant)\s*=>/g;
const rawTimeCallbacks = (text: string): string[] => [...text.matchAll(RAW_TIME_CALLBACK)].map((m) => m[0]);
const C8_THREADING_FILES = ["gateway/slack/slack-subsystem.ts", "gateway/human-readiness-query.ts", "gateway/slack-enable-operation.ts"] as const;

describe("C8 files take wall-clock time through the shared Clock port", () => {
  it("the detector finds each raw callback shape (positive control)", () => {
    const planted = "now: () => Date; clock: () => Instant; const f = (): Instant => i; clock: Clock; at: (x: number) => Date;";
    expect(rawTimeCallbacks(planted)).toEqual(["() => Date", "() => Instant", "(): Instant =>"]);
  });
  it.each([...C8_FILES, ...C8_THREADING_FILES])("%s declares no raw time callback", (file) => {
    expect(rawTimeCallbacks(readFileSync(join(DOMAIN, file), "utf8"))).toEqual([]);
  });
});
