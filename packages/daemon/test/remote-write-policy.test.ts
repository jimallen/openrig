// workspaces-annq review F1: the pure write rule behind the tailnet write gate (domain/remote-write-policy.ts).
import { describe, expect, it } from "vitest";
import { writeVerdict } from "../src/domain/remote-write-policy.js";

describe("writeVerdict (the pure rule)", () => {
  const base = { method: "POST", path: "/api/queue/create", peer: "remote" as const, heldTokens: 1, bearer: "matches" as const };
  it("reads pass on every listener; loopback and in-process writes pass; a remote write needs a held token's bearer", () => {
    for (const method of ["GET", "head", "OPTIONS"]) expect(writeVerdict({ ...base, method, bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(writeVerdict({ ...base, method })).toEqual({ allow: true });
      expect(writeVerdict({ ...base, method, bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
      expect(writeVerdict({ ...base, method, bearer: "mismatch" })).toEqual({ allow: false, reason: "bearer_mismatch" });
      expect(writeVerdict({ ...base, method, heldTokens: 0 })).toEqual({ allow: false, reason: "no_token_held" });
      expect(writeVerdict({ ...base, method, peer: "loopback", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
      expect(writeVerdict({ ...base, method, peer: "in-process", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
    }
  });
  it("only POST /api/hosts/pair-request (trailing slash aside) is the tokenless bootstrap", () => {
    expect(writeVerdict({ ...base, path: "/api/hosts/pair-request", bearer: "absent", heldTokens: 0 })).toEqual({ allow: true });
    expect(writeVerdict({ ...base, path: "/api/hosts/pair-request/", bearer: "absent" })).toEqual({ allow: true });
    expect(writeVerdict({ ...base, method: "PUT", path: "/api/hosts/pair-request", bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
    expect(writeVerdict({ ...base, path: "/api/hosts/pair", bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
    expect(writeVerdict({ ...base, path: "/api/hosts/pair-request/x", bearer: "absent" })).toEqual({ allow: false, reason: "missing_bearer" });
  });
});
