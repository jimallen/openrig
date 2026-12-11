import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { workflowRoutes } from "../src/routes/workflow.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { parseSeatCredentialEnforce } from "../src/domain/seat-identity/seat-acting-routes.js";

const routes = [
  { id: "workflow.project", path: "/api/workflow/project", body: { instanceId: "i", currentPacketId: "q", exit: "done", actorSession: "me@rig" } },
  { id: "workflow.route", path: "/api/workflow/i/route", body: { toSession: "other@rig", actorSession: "me@rig" } },
  { id: "workflow.resume", path: "/api/workflow/i/resume", body: { actorSession: "me@rig" } },
  { id: "workflow.abort", path: "/api/workflow/i/abort", body: { reason: "reason", actorSession: "me@rig" } },
  { id: "workflow.instantiate", path: "/api/workflow/instantiate", body: { specPath: "p", rootObjective: "goal", createdBySession: "me@rig" } },
  { id: "workflow.instantiate-lifecycle", path: "/api/workflow/instantiate-lifecycle", body: { missionPath: "p", operationKey: "key", rootObjective: "goal", createdBySession: "me@rig" } },
  { id: "workflow.revision", path: "/api/workflow/i/revision", body: { actorSession: "me@rig", operationKey: "key", reason: "reason", expectedVersion: 1, expectedDigest: "d" } },
  { id: "mission-control.action", path: "/api/mission-control/action", body: { verb: "resolve", qitemId: "q", actorSession: "me@rig", decision: "yes" } },
] as const;

type Route = (typeof routes)[number];
function world(enforce: string, answer: unknown = { kind: "absent" }) {
  const writes: unknown[] = [];
  const write = vi.fn((input: unknown) => { writes.push(input); return Promise.resolve({ ok: true }); });
  const runtime = { project: write, route: write, resume: write, abort: write, instantiate: write, instantiateLifecycle: write, reviseGraph: write };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (key: string, value: unknown) => void;
    set("workflowRuntime", runtime); set("missionControlWriteContract", { act: write });
    set("seatCredentialAnswer", answer); set("seatCredentialEnforce", parseSeatCredentialEnforce(enforce).routes);
    await next();
  });
  app.route("/api/workflow", workflowRoutes());
  app.route("/api/mission-control", missionControlRoutes());
  const call = (route: Route, headers: Record<string, string> = { "X-OpenRig-Session": "me@rig" }, body: Record<string, unknown> = route.body) => app.request(route.path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { call, writes };
}

describe.each(routes)("acting identity before write on $id", (route) => {
  it("refuses an unproven seat without invoking the mutation", async () => {
    const w = world(route.id);
    const res = await w.call(route);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "seat_credential_required" });
    expect(w.writes).toEqual([]);
  });
  it("refuses another seat's credential before the mutation", async () => {
    const w = world(route.id, { kind: "seat", sessionName: "other@rig" });
    const res = await w.call(route);
    expect(res.status).toBe(403);
    expect(w.writes).toEqual([]);
  });
  it("accepts the proven seat and uses its actor", async () => {
    const w = world(route.id, { kind: "seat", sessionName: "me@rig" });
    const res = await w.call(route);
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    expect(w.writes[0]).toMatchObject({ [field]: "me@rig" });
  });
  it("uses the proven header seat when the body names another actor", async () => {
    const w = world(route.id, { kind: "seat", sessionName: "me@rig" });
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    const res = await w.call(route, { "X-OpenRig-Session": "me@rig" }, { ...route.body, [field]: "other@rig" });
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    expect(w.writes[0]).toMatchObject({ [field]: "me@rig" });
  });
  // workspaces-06u5: no header, no credential and no actor in the body: nothing names who acts, so the caller is asked for one.
  it("requires an actor when header, credential and body actor are all absent", async () => {
    const w = world(route.id);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    const bodyWithoutActor = Object.fromEntries(Object.entries(route.body as Record<string, unknown>).filter(([key]) => key !== field));
    const res = await w.call(route, {}, bodyWithoutActor);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "actor_required" });
    expect(w.writes).toEqual([]);
  });
  // workspaces-06u5 (named design point): a headerless body actor from a trusted peer acts as claimed:v1; it needed a held bearer before.
  it("accepts a headerless body actor from a trusted peer, with no bearer", async () => {
    const w = world(route.id);
    const res = await w.call(route, {});
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
  });
  it("label mode does not refuse or replace the body actor with a different header", async () => {
    const w = world("", { kind: "unknown" });
    const res = await w.call(route, { "X-OpenRig-Session": "other@rig" });
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    expect(w.writes[0]).toMatchObject({ [field]: route.id === "mission-control.action" ? "other@rig" : "me@rig" });
  });
  it("label mode preserves a headerless body actor, even with an unknown credential", async () => {
    const w = world("", { kind: "unknown" });
    const res = await w.call(route, {});
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    expect(w.writes[0]).toMatchObject({ [field]: "me@rig" });
  });
  it("a headerless live credential identifies its own actor", async () => {
    const w = world(route.id, { kind: "seat", sessionName: "me@rig" });
    const res = await w.call(route, {});
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
  });
  it("refuses an unknown headerless credential before mutation", async () => {
    const w = world(route.id, { kind: "unknown" });
    const res = await w.call(route, {});
    expect(res.status).toBe(403);
    expect(w.writes).toEqual([]);
  });
  it("refuses a headerless credential naming another actor, before mutation", async () => {
    const w = world(route.id, { kind: "seat", sessionName: "other@rig" });
    const res = await w.call(route, {});
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "seat_credential_mismatch" });
    expect(w.writes).toEqual([]);
  });

});
