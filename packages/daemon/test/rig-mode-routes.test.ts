// Slice 09 — rig-mode HTTP route tests.
//
// HG-4 + HG-SAFE anchored at the route layer:
//   - PUT/DELETE need no bearer (workspaces-06u5, Jim 2026-12-03: "writes and
//     reads need no token"; the operator bearer that kept the agent path from
//     mutating, HG-4, is gone; the /api peer-trust gate is the only check).
//   - PUT validates the record through the same store validator; an
//     auto-accept posture is rejected (HG-SAFE runtime defense).
//   - GET endpoints are open (within the daemon's existing posture).
//   - resolveEffective returns more-specific binding (HG-3).
//   - source grep: route file contains no permission-allowlist / auth
//     / tmux / lifecycle identifier (HG-SAFE source-level).
//
// BLOCKING-1 fix (guard verdict qitem-20260518043346): PUT body shape
// is `{ mode, record }`; record itself is the 10-field schema with no
// `mode` inside.
//
// BLOCKING-2 fix (guard verdict qitem-20260518043346): the route
// REJECTS `global_host` with a non-empty qualifier as
// `qualifier_forbidden` on GET / PUT / DELETE. No hidden scope
// inference; no global-host mutation via a stray path segment.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigModeStore } from "../src/domain/rig-mode/rig-mode-store.js";
import { rigModeRoutes } from "../src/routes/rig-mode.js";
import type { OperatorContextMode, OperatorContextModeRecord } from "../src/domain/rig-mode/rig-mode-types.js";
import { SqliteRigModeBindingStore } from "../src/adapters/sqlite-rig-mode-binding-store.js";
import { objectOf, objectsOf } from "./helpers/json-values.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

function makeRecord(overrides?: Partial<OperatorContextModeRecord>): OperatorContextModeRecord {
  return {
    autonomy_scope: "bounded_continuation",
    heartbeat_cadence: "fast",
    inspection_depth: "forensic",
    update_detail: "verbose",
    escalation_threshold: "low",
    concurrency_limit: "serial",
    permission_prompt_posture: "normal",
    scope: "qitem",
    expiry_or_stale_rule: "re_confirm_on_long_gap",
    evidence_citation: "operator confirmed debug",
    ...overrides,
  };
}

function putBody(mode: OperatorContextMode, recordOverrides?: Partial<OperatorContextModeRecord>): unknown {
  return { mode, record: makeRecord(recordOverrides) };
}

function buildApp(db: Database.Database): { app: Hono; store: RigModeStore } {
  const store = new RigModeStore(new SqliteRigModeBindingStore(db), systemClock);
  const app = new Hono();
  app.use("*", async (c, next) => {
    setContextValue(c, "rigModeStore", store);
    await next();
  });
  app.route("/api/rig-mode", rigModeRoutes());
  return { app, store };
}

describe("rig-mode HTTP routes — slice 09", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createFullTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it("delegates scope and qualifier policy to the rig-mode domain", async () => {
    const fs = await import("node:fs");
    const route = fs.readFileSync(new URL("../src/routes/rig-mode.ts", import.meta.url), "utf8");
    expect(route).toContain("decideScopeQualifier");
    expect(route).not.toContain("function parseScopeAndQualifier");
  });

  it("preserves exact scope refusals and their precedence at all three verbs", async () => {
    const { app } = buildApp(db);
    const cases = [
      { url: "/api/rig-mode/bindings/banana/x", body: { error: "scope_invalid", hint: "Unknown scope. Allowed: global_host, rig, project, mission, workstream, qitem." } },
      { url: "/api/rig-mode/bindings/global_host/unexpected", body: { error: "qualifier_forbidden", hint: "Global-host bindings cannot carry a qualifier. Use /api/rig-mode/bindings/global_host with no trailing path segment." } },
      { url: "/api/rig-mode/bindings/rig", body: { error: "qualifier_required", hint: "Scope rig requires a qualifier (rig/project/qitem ID or project/mission[/slice-id])." } },
    ];
    for (const method of ["GET", "PUT", "DELETE"]) {
      for (const testCase of cases) {
        const res = await app.request(testCase.url, { method });
        expect(res.status, `${method} ${testCase.url}`).toBe(400);
        expect(await res.json(), `${method} ${testCase.url}`).toEqual(testCase.body);
      }
    }
  });

  it("checks store availability before scope validation for every binding verb", async () => {
    const app = new Hono();
    app.route("/api/rig-mode", rigModeRoutes());
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await app.request("/api/rig-mode/bindings/banana/x", { method });
      expect(res.status, method).toBe(503);
      expect(await res.json(), method).toEqual({ error: "rig_policy_store_unavailable" });
    }
  });

  it("preserves exact binding success and not-found bodies across the three verbs", async () => {
    const { app, store } = buildApp(db);
    const url = "/api/rig-mode/bindings/qitem/q-exact";
    const absent = await app.request(url);
    expect(absent.status).toBe(404);
    expect(await absent.json()).toEqual({ error: "not_found" });
    const put = await app.request(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(putBody("debug")) });
    const binding = store.getBinding("qitem", "q-exact");
    expect(binding).not.toBeNull();
    if (!binding) throw new Error("binding was not stored");
    const expected = { id: "qitem:q-exact", mode: "debug", record: makeRecord(), qualifier: "q-exact", setAt: binding.setAt.text, setBy: "operator" };
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ binding: expected });
    const get = await app.request(url);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ binding: expected });
    const removed = await app.request(url, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ removed: true });
    const repeated = await app.request(url, { method: "DELETE" });
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual({ removed: false });
  });

  it("GET /defaults returns the 6×7 + default-scope + DEFAULT_STALE_RULE", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/defaults");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      recommendedModeDefaults: Record<string, unknown>;
      recommendedDefaultScope: Record<string, string>;
      defaultStaleRule: string;
    };
    expect(Object.keys(body.recommendedModeDefaults).sort()).toEqual(["away", "debug", "delegated", "desk", "focus", "human-led", "mobile", "sleep"]);
    expect(body.recommendedDefaultScope["debug"]).toBe("qitem");
    expect(body.defaultStaleRule).toBe("re_confirm_on_long_gap");
  });

  it("HG-4 (BLOCKING-1): PUT accepts { mode, record } and round-trips via GET", async () => {
    const { app } = buildApp(db);
    const put = await app.request("/api/rig-mode/bindings/qitem/q-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(putBody("debug")),
    });
    expect(put.status).toBe(200);
    const putBodyResp = (await put.json()) as { binding: { mode: string; setBy: string; record: Record<string, unknown> } };
    expect(putBodyResp.binding.setBy).toBe("operator");
    expect(putBodyResp.binding.mode).toBe("debug");
    // The record itself does NOT carry `mode`.
    expect(putBodyResp.binding.record["mode"]).toBeUndefined();

    const get = await app.request("/api/rig-mode/bindings/qitem/q-1");
    expect(get.status).toBe(200);
    const getBody = (await get.json()) as { binding: { mode: string; record: Record<string, unknown> } };
    expect(getBody.binding.mode).toBe("debug");
    expect(getBody.binding.record["mode"]).toBeUndefined();
  });

  it("BLOCKING-1: PUT body missing `mode` is rejected with body_shape_invalid", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/bindings/qitem/q-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ record: makeRecord() }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("body_shape_invalid");
  });

  it("BLOCKING-1: PUT body that smuggles `mode` inside record is rejected as Unknown field", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/bindings/qitem/q-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "debug", record: { ...makeRecord(), mode: "debug" } }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; errors?: string[] };
    expect(body.error).toBe("validation_failed");
    expect(body.errors?.some((e) => e.includes(`Unknown field "mode"`))).toBe(true);
  });

  it("HG-SAFE: PUT with permission_prompt_posture='auto_accept' is rejected (runtime defense)", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/bindings/qitem/q-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "debug",
        record: { ...makeRecord(), permission_prompt_posture: "auto_accept" },
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; errors?: string[] };
    expect(body.error).toBe("validation_failed");
    expect(body.errors?.some((e) => e.includes("permission_prompt_posture"))).toBe(true);
  });

  it("HG-3 effective-resolution: qitem wins over global_host", async () => {
    const { app, store } = buildApp(db);
    store.setBinding("global_host", null, "sleep", makeRecord({ scope: "global_host" }));
    store.setBinding("qitem", "q-1", "debug", makeRecord({ scope: "qitem" }));

    const r1 = await app.request("/api/rig-mode/effective?qitem=q-1");
    expect(r1.status).toBe(200);
    const r1body = (await r1.json()) as { effective: { resolvedScope: string; binding: { mode: string } }; posture: string };
    expect(r1body.effective.resolvedScope).toBe("qitem");
    expect(r1body.effective.binding.mode).toBe("debug");
    expect(r1body.posture).toBe("known");

    const r2 = await app.request("/api/rig-mode/effective?qitem=q-other");
    const r2body = (await r2.json()) as { effective: { resolvedScope: string; binding: { mode: string } } };
    expect(r2body.effective.resolvedScope).toBe("global_host");
    expect(r2body.effective.binding.mode).toBe("sleep");
  });

  it("Q6 unknown_posture: GET /effective with no matching binding returns null + unknown_posture", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/effective?qitem=q-1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { effective: unknown; posture: string };
    expect(body.effective).toBeNull();
    expect(body.posture).toBe("unknown_posture");
  });

  it("GET /bindings returns all bindings", async () => {
    const { app, store } = buildApp(db);
    store.setBinding("global_host", null, "sleep", makeRecord({ scope: "global_host" }));
    store.setBinding("rig", "rig-a", "focus", makeRecord({ scope: "rig" }));
    const res = await app.request("/api/rig-mode/bindings");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bindings: { id: string }[] };
    expect(body.bindings.map((b) => b.id).sort()).toEqual(["global_host:host", "rig:rig-a"]);
  });

  it("serves a binding's time as the text the store holds, in its own position, on every read route (workspaces-pocg.15)", async () => {
    const { app, store } = buildApp(db);
    store.setBinding("rig", "rig-a", "focus", makeRecord({ scope: "rig" }));
    db.prepare("UPDATE operator_context_mode_bindings SET set_at = ? WHERE id = 'rig:rig-a'").run("2026-05-04 01:00:00");
    const keys = Object.keys(must(store.getBinding("rig", "rig-a")));
    const listed = objectsOf(objectOf(await (await app.request("/api/rig-mode/bindings")).json(), "list")["bindings"], "bindings")[0];
    const one = objectOf(objectOf(await (await app.request("/api/rig-mode/bindings/rig/rig-a")).json(), "one")["binding"], "binding");
    const effective = objectOf(objectOf(await (await app.request("/api/rig-mode/effective?rig=rig-a")).json(), "effective")["effective"], "effective");
    for (const served of [must(listed), one, objectOf(effective["binding"], "effective binding")]) {
      expect(served["setAt"]).toBe("2026-05-04 01:00:00");
      expect(Object.keys(served)).toEqual(keys);
    }
  });

  it("DELETE needs no bearer (workspaces-06u5)", async () => {
    const { app, store } = buildApp(db);
    store.setBinding("rig", "rig-a", "focus", makeRecord({ scope: "rig" }));
    const auth = await app.request("/api/rig-mode/bindings/rig/rig-a", { method: "DELETE" });
    expect(auth.status).toBe(200);
    const body = (await auth.json()) as { removed: boolean };
    expect(body.removed).toBe(true);
  });

  it("scope_invalid rejects unknown scope at the route layer", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/bindings/banana/x", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(putBody("debug")),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("scope_invalid");
  });

  it("qualifier_required: GET /bindings/rig (no qualifier) returns 400", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/bindings/rig");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("qualifier_required");
  });

  it("GET /bindings/global_host (no qualifier) reads the host binding", async () => {
    const { app, store } = buildApp(db);
    store.setBinding("global_host", null, "sleep", makeRecord({ scope: "global_host" }));
    const res = await app.request("/api/rig-mode/bindings/global_host");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { binding: { mode: string } };
    expect(body.binding.mode).toBe("sleep");
  });

  it("404 on a missing binding", async () => {
    const { app } = buildApp(db);
    const res = await app.request("/api/rig-mode/bindings/rig/rig-not-there");
    expect(res.status).toBe(404);
  });

  // BLOCKING-2 — global_host with a non-empty qualifier MUST be
  // rejected at every verb. The route does NOT silently drop the
  // qualifier into null (that would be hidden scope inference + a
  // write/delete path against the host binding via a typo'd URL).
  describe("BLOCKING-2: global_host + non-empty qualifier rejected (no hidden inference)", () => {
    it("GET /bindings/global_host/unexpected → 400 qualifier_forbidden", async () => {
      const { app } = buildApp(db);
      const res = await app.request("/api/rig-mode/bindings/global_host/unexpected");
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("qualifier_forbidden");
    });

    it("PUT /bindings/global_host/unexpected → 400 qualifier_forbidden; the global-host row does NOT mutate", async () => {
      const { app, store } = buildApp(db);
      store.setBinding("global_host", null, "sleep", makeRecord({ scope: "global_host" }));
      const before = must(store.getBinding("global_host", null));
      const res = await app.request("/api/rig-mode/bindings/global_host/unexpected", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(putBody("debug", { scope: "global_host" })),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("qualifier_forbidden");
      const after = must(store.getBinding("global_host", null));
      expect(after.mode).toBe("sleep");
      expect(after.setAt.text).toBe(before.setAt.text);
    });

    it("DELETE /bindings/global_host/unexpected → 400 qualifier_forbidden; the global-host row is NOT removed", async () => {
      const { app, store } = buildApp(db);
      store.setBinding("global_host", null, "sleep", makeRecord({ scope: "global_host" }));
      const res = await app.request("/api/rig-mode/bindings/global_host/unexpected", {
        method: "DELETE",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("qualifier_forbidden");
      expect(store.getBinding("global_host", null)).not.toBeNull();
    });
  });

  // HG-SAFE source-level — the route file does NOT reference permission
  // allowlist / runtime config / tmux / lifecycle identifiers. The route
  // is purely a binding-related surface (HG-SAFE).
  it("HG-SAFE: rig-mode route source contains no permission / auth-token / tmux / lifecycle identifiers", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const url = await import("node:url");
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    const src = fs.readFileSync(
      path.join(here, "..", "src", "routes", "rig-mode.ts"),
      "utf-8",
    );
    for (const forbidden of [
      "permissionAllowlist",
      "permission_allowlist",
      "runtimeConfig",
      "runtime_config",
      "tmuxAdapter",
      "tmux_session",
      "session_transport",
      "auth_token",
    ]) {
      expect(src.includes(forbidden)).toBe(false);
    }
  });
});
