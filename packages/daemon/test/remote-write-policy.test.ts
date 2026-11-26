// workspaces-annq review F1: the pure write rule behind the tailnet write gate (domain/remote-write-policy.ts), in domain terms, and
// the adapter step that turns an HTTP method and path into its action (middleware/auth-bearer-token.ts requestAction).
import { describe, expect, it } from "vitest";
import { writeVerdict } from "../src/domain/remote-write-policy.js";
import { requestAction } from "../src/middleware/auth-bearer-token.js";

describe("writeVerdict (the pure rule)", () => {
  const base = { action: "write" as const, peer: "remote" as const, heldTokens: 1, bearer: "matches" as const };
  it("a read passes on every listener; loopback and in-process writes pass; a remote write needs a held token's bearer", () => {
    expect(writeVerdict({ ...base, action: "read", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
    expect(writeVerdict(base)).toEqual({ allow: true });
    expect(writeVerdict({ ...base, bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
    expect(writeVerdict({ ...base, bearer: "mismatch" })).toEqual({ allow: false, reason: "bearer_mismatch" });
    expect(writeVerdict({ ...base, heldTokens: 0 })).toEqual({ allow: false, reason: "no_token_held" });
    expect(writeVerdict({ ...base, peer: "loopback", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
    expect(writeVerdict({ ...base, peer: "in-process", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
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
    expect(requestAction("GET", "/api/hosts/pair-request/x")).toBe("read");
  });
});
