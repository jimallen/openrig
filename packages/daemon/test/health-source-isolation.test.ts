import { expect, it, vi } from "vitest";
import { Hono } from "hono";
import { HealthProjectionService, type HealthObservationSource } from "../src/domain/health/health-detectors.js";
import { DEFAULT_HEALTH_POLICY } from "../src/domain/health/health-policy.js";
import { boundHealthEvidence, deriveHealthSourceFreshness } from "../src/domain/health/health-projection.js";
import { healthRoutes } from "../src/routes/health.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { setContextValue } from "./helpers/context.js";
import { must } from "./helpers/must.js";
import { parseInstant } from "../src/domain/time-values.js";

const at = "2026-10-03T12:00:00.000Z";
const clock = { now: () => parseInstant(at) };
const working: HealthObservationSource = {
  name: "context", detectors: ["context.pressure"],
  read: () => [{ kind: "context-pressure", scope: { type: "seat", rigId: mintRigId("rig"), seatId: "seat" },
    episodeStartedAt: at, lastObservedAt: at, sourceName: "test", continuity: "same",
    source: boundHealthEvidence([{ type: "context-usage", sourceOrder: 0, observedAt: at,
      nodeId: mintNodeId("seat"), sessionId: "session", usedPercentage: 99, available: true, fresh: true }],
      { source: "context-usage", startedAt: at, endedAt: at, limit: 1, retentionSeconds: 600 },
      deriveHealthSourceFreshness({ evaluatedAt: at, newestSourceAt: at, maxAgeSeconds: 600, available: true })) }],
};
it("serves the remaining sources over HTTP and names a failed source without invented counts", async () => {
  const broken = { name: "checkpoints", read: () => { throw new Error("broken checkpoint JSON"); } };
  const service = new HealthProjectionService([broken, working], undefined, undefined, clock);
  const app = new Hono();
  app.use("*", async (c, next) => { setContextValue(c, "healthProjection", service); await next(); });
  app.route("/", healthRoutes());
  const response = await app.request("/");
  expect(response.status).toBe(200);
  const body = (await response.json()) as { records: unknown[]; coverage: unknown[] };
  expect(body.records).toHaveLength(1);
  expect(body.records[0]).toMatchObject({ detector: "context.pressure", status: "active" });
  expect(body.coverage).toEqual([{ source: "checkpoints", status: "unavailable", partial: true,
    evaluatedAt: expect.any(String) as unknown, reason: "broken checkpoint JSON" }]);
  expect((await app.request("/?limit=201")).status).toBe(400);
});
it("names the missing scope id when a source's finding has none (OF-78)", () => {
  const [finding] = working.read();
  const scope = JSON.parse('{"type":"instance"}') as NonNullable<typeof finding>["scope"];
  const malformed = { ...working, name: "telemetry", read: () => [must(finding), { ...must(finding), scope }] };
  const result = new HealthProjectionService([malformed, working], undefined, undefined, clock).list();
  expect(result.records).toHaveLength(1);
  expect(result.coverage).toEqual([{ source: "telemetry", status: "unavailable", partial: true,
    evaluatedAt: expect.any(String) as unknown, reason: "scope.instanceId must be a non-empty string" }]);
});
// review-w6 F1: a record served with `scope: undefined` made every FILTERED list throw, losing every source's records.
it.each([
  ['{"type":"bogus"}', "scope.type must be one of instance, rig, seat, mission, slice"],
  ["null", "scope must be an object"],
])("a finding with scope %s is refused by name and a filtered list still serves the healthy source", (scopeJson, refusal) => {
  const [finding] = working.read();
  const scope = JSON.parse(scopeJson) as NonNullable<typeof finding>["scope"];
  const malformed = { ...working, name: "telemetry", read: () => [must(finding), { ...must(finding), scope }] };
  const service = new HealthProjectionService([malformed, working], undefined, undefined, clock);
  for (const query of [{}, { scopeType: "seat" as const }, { scopeType: "seat" as const, scopeId: "seat" }]) {
    const result = service.list(query);
    expect(result.records).toHaveLength(1);
    expect(must(result.records[0]).scope).toEqual({ type: "seat", rigId: "rig", seatId: "seat" });
    expect(result.coverage).toEqual([{ source: "telemetry", status: "unavailable", partial: true,
      evaluatedAt: expect.any(String) as unknown, reason: refusal }]);
  }
});
it("isolates a coverage-read error and discards the failed source's records", () => {
  const service = new HealthProjectionService([{ ...working, name: "broken-coverage", coverage: () => { throw new Error("coverage unavailable"); } }, working], undefined, undefined, clock);
  const result = service.list();
  expect(result.records).toHaveLength(1);
  expect(result.coverage?.[0]).toMatchObject({ source: "broken-coverage", status: "unavailable", reason: "coverage unavailable" });
});
it("never executes disabled context or checkpoint readers and clears prior failures", () => {
  let disabledDetectors: string[] = [];
  const read = vi.fn(() => { throw new Error("source offline"); });
  const sources = ["context.pressure", "process.ceremony-amplification"].map(detector => ({ name: detector, detectors: [detector], read }));
  const service = new HealthProjectionService(sources, () => ({
    version: "test",
    policy: { ...DEFAULT_HEALTH_POLICY, disabledDetectors },
    contextPressure: { warningPercent: 75, criticalPercent: 90 },
  }), undefined, clock);
  expect(service.list().coverage).toHaveLength(2);
  read.mockClear();
  disabledDetectors = sources.map(s => s.name);
  expect(service.list().records).toEqual([]);
  expect(service.coverage()).toEqual([]);
  expect(read).not.toHaveBeenCalled();
});
it("does not hide a global policy error as a successful source read", () => {
  const service = new HealthProjectionService(working, () => { throw new Error("policy corrupted"); }, undefined, clock);
  expect(() => service.list()).toThrow("policy corrupted");
});
