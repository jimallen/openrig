// workspaces-annq review F1: the pure write rule behind the tailnet write gate (domain/remote-write-policy.ts), in domain terms, and
// the adapter step that turns an HTTP method and path into its action (middleware/auth-bearer-token.ts requestAction).
import { describe, expect, it } from "vitest";
import { writeVerdict } from "../src/domain/remote-write-policy.js";
import { requestAction } from "../src/middleware/auth-bearer-token.js";
import { HOOK_CHECKED_POST_ROUTES } from "../src/domain/hook-checked-post-routes.js";
import { activityRoutes } from "../src/routes/activity.js";

describe("writeVerdict (the pure rule)", () => {
  const base = { action: "write" as const, peer: "remote" as const, heldTokens: 1, bearer: "matches" as const };
  it("listener reads and writes require a held bearer; in-process writes pass", () => {
    expect(writeVerdict({ ...base, action: "read", bearer: "absent", heldTokens: 0 })).toEqual({ allow: false, reason: "no_token_held" });
    expect(writeVerdict({ ...base, action: "read" })).toEqual({ allow: true });
    expect(writeVerdict(base)).toEqual({ allow: true });
    expect(writeVerdict({ ...base, bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
    expect(writeVerdict({ ...base, bearer: "mismatch" })).toEqual({ allow: false, reason: "bearer_mismatch" });
    expect(writeVerdict({ ...base, heldTokens: 0 })).toEqual({ allow: false, reason: "no_token_held" });
    expect(writeVerdict({ ...base, peer: "in-process", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
  });
  it("workspaces-lxf5 (option C): a loopback write is judged as a remote one; a loopback peer is not trusted", () => {
    const loop = { ...base, peer: "loopback" as const };
    expect(writeVerdict(loop)).toEqual({ allow: true });
    expect(writeVerdict({ ...loop, bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
    expect(writeVerdict({ ...loop, bearer: "mismatch" })).toEqual({ allow: false, reason: "bearer_mismatch" });
    expect(writeVerdict({ ...loop, heldTokens: 0, bearer: "absent" })).toEqual({ allow: false, reason: "no_token_held" });
  });
  it("a credential read is gated like a write from loopback and beyond; in-process passes (workspaces-annq F2, workspaces-lxf5 F1)", () => {
    const read = { ...base, action: "credential-read" as const };
    for (const peer of ["remote", "loopback"] as const) {
      expect(writeVerdict({ ...read, peer })).toEqual({ allow: true });
      expect(writeVerdict({ ...read, peer, bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
      expect(writeVerdict({ ...read, peer, bearer: "mismatch" })).toEqual({ allow: false, reason: "bearer_mismatch" });
      expect(writeVerdict({ ...read, peer, heldTokens: 0 })).toEqual({ allow: false, reason: "no_token_held" });
    }
    expect(writeVerdict({ ...read, peer: "in-process", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
  });
  it("a hook-checked write passes from loopback and in-process to its handler's own hook-token check; beyond loopback it is a write", () => {
    const hook = { ...base, action: "hook-checked-write" as const, bearer: "absent" as const };
    expect(writeVerdict({ ...hook, peer: "loopback" })).toEqual({ allow: true });
    expect(writeVerdict({ ...hook, peer: "loopback", heldTokens: 0 })).toEqual({ allow: true });
    expect(writeVerdict({ ...hook, peer: "in-process" })).toEqual({ allow: true });
    expect(writeVerdict({ ...hook, peer: "remote" })).toEqual({ allow: false, reason: "missing_bearer" });
    expect(writeVerdict({ ...hook, peer: "remote", bearer: "mismatch" })).toEqual({ allow: false, reason: "bearer_mismatch" });
    expect(writeVerdict({ ...hook, peer: "remote", heldTokens: 0 })).toEqual({ allow: false, reason: "no_token_held" });
    expect(writeVerdict({ ...hook, peer: "remote", bearer: "matches" })).toEqual({ allow: true });
  });
  it("the pairing request passes with no token, even on a daemon holding none", () => {
    expect(writeVerdict({ ...base, action: "pairing-request", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
  });
});

describe("requestAction (the adapter's translation)", () => {
  it("GET, HEAD and OPTIONS read, in any case; every other method writes", () => {
    for (const method of ["GET", "head", "OPTIONS"]) expect(requestAction(method, "/api/queue/create")).toBe("read");
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(requestAction(method, "/api/queue/create")).toBe("write");
  });
  it("only POST /api/hosts/pair-request (trailing slash folded) is the pairing request", () => {
    expect(requestAction("POST", "/api/hosts/pair-request")).toBe("pairing-request");
    expect(requestAction("post", "/api/hosts/pair-request/")).toBe("pairing-request");
    expect(requestAction("PUT", "/api/hosts/pair-request")).toBe("write");
    expect(requestAction("POST", "/api/hosts/pair")).toBe("write");
    expect(requestAction("POST", "/api/hosts/pair-request/x")).toBe("write");
    expect(requestAction("GET", "/api/hosts/pair-request/x")).toBe("pairing-poll");
  });
  it("a POST to a read-only route is a read, or a credential read; another method on it writes (workspaces-annq review F2)", () => {
    expect(requestAction("POST", "/api/agents/validate")).toBe("read");
    expect(requestAction("post", "/api/workspace/doctor/")).toBe("read");
    expect(requestAction("POST", "/api/wake-resolve")).toBe("credential-read");
    expect(requestAction("POST", "/api/wake-resolve/")).toBe("credential-read");
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(requestAction(method, "/api/agents/validate")).toBe("write");
    expect(requestAction("POST", "/api/agents/validate/x")).toBe("write");
    expect(requestAction("POST", "/api/agents")).toBe("write");
  });
  it("a POST to a hook-checked activity route is a hook-checked write; another method on it writes (workspaces-lxf5)", () => {
    for (const route of HOOK_CHECKED_POST_ROUTES) {
      expect(requestAction("POST", route)).toBe("hook-checked-write");
      expect(requestAction("post", `${route}/`)).toBe("hook-checked-write");
      expect(requestAction("PUT", route)).toBe("write");
      expect(requestAction("POST", `${route}/x`)).toBe("write");
    }
    expect(requestAction("POST", "/api/activity")).toBe("write");
  });
});

// workspaces-lxf5: the hook-checked list is exactly the POST routes the activity router registers, each of which checks the local hook
// token in its handler. A new activity POST that is not listed meets the write gate from loopback; one listed that is gone is stale.
describe("HOOK_CHECKED_POST_ROUTES (census against routes/activity.ts)", () => {
  it("equals the set of POST routes registered on activityRoutes, mounted at /api/activity", () => {
    const registered = activityRoutes.routes.filter((r) => r.method === "POST").map((r) => `/api/activity${r.path}`).sort();
    expect(registered.length).toBeGreaterThan(0);
    expect([...HOOK_CHECKED_POST_ROUTES].sort()).toEqual(registered);
  });
});
