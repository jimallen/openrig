import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { classifyDeliveredRoleEvidence } from "../src/domain/startup-role-delivery.js";
import { handoverStartupKind } from "../src/domain/seat-handover-service.js";
import { handoverTextId } from "../src/domain/seat-messaging/message-ids.js";
import { committedHandoverRole } from "../src/domain/seat-handover-persistence.js";

const delivered = { absolutePath: "/release/current/role.md", realPath: "/release/a/role.md", digest: "a".repeat(64) };
const single = { kind: "single" as const, delivered };

describe("handover role evidence", () => {
  it("requires one matching delivered role with byte evidence and complete adapter reports", () => {
    expect(classifyDeliveredRoleEvidence([{ delivered: 0, failed: [], deliveredRoleFiles: [] }])).toEqual({ kind: "none" });
    expect(classifyDeliveredRoleEvidence([{ delivered: 1, failed: [], deliveredRoleFiles: [delivered.absolutePath], deliveredFiles: [delivered] }])).toEqual(single);
    expect(classifyDeliveredRoleEvidence([{ delivered: 1, failed: [], deliveredRoleFiles: [delivered.absolutePath] }])).toEqual({ kind: "incomplete" });
    expect(classifyDeliveredRoleEvidence([{ delivered: 1, failed: [], deliveredFiles: [delivered] }])).toEqual({ kind: "incomplete" });
    expect(classifyDeliveredRoleEvidence([{ delivered: 2, failed: [], deliveredRoleFiles: [delivered.absolutePath, "/other"], deliveredFiles: [delivered] }])).toEqual({ kind: "ambiguous" });
    expect(classifyDeliveredRoleEvidence([{ delivered: 1, failed: [], deliveredRoleFiles: ["/other"], deliveredFiles: [delivered] }])).toEqual({ kind: "incomplete" });
  });

  it("records only a single role for the freshly committed reserved generation", () => {
    expect(committedHandoverRole("fresh", "new", "new", single)).toEqual(delivered);
    expect(committedHandoverRole("fresh", "new", "other", single)).toBeNull();
    expect(committedHandoverRole("fresh", null, null, single)).toBeNull();
    expect(committedHandoverRole("fresh", "new", "new", { kind: "none" })).toBeNull();
    expect(committedHandoverRole("fresh", "new", "new", { kind: "ambiguous" })).toBeNull();
    expect(committedHandoverRole("fresh", "new", "new", { kind: "incomplete" })).toBeNull();
    expect(committedHandoverRole("fork", "new", "new", single)).toBeNull();
    expect(committedHandoverRole("discovered", "new", "new", single)).toBeNull();
    expect(committedHandoverRole("rebuild", "new", "new", single)).toBeNull();
  });
  it("uses stable ids for the same declaration and separate ids for different files", () => {
    const first = handoverTextId("reserved", handoverStartupKind("role.md"));
    expect(handoverTextId("reserved", handoverStartupKind("role.md"))).toBe(first);
    expect(handoverTextId("reserved", handoverStartupKind("extra.md"))).not.toBe(first);
    expect(handoverTextId("different", handoverStartupKind("role.md"))).not.toBe(first);
    expect(handoverStartupKind("\ud800")).not.toBe(handoverStartupKind("\ufffd"));
  });

  // workspaces-39r49 L604: handoverStartupKind pins the exact 32-hex-char SHA-256 prefix over JSON.stringify(path).
  it("formats handoverStartupKind with the exact 32-character sha256 hex digest prefix", () => {
    const expected = `startup-${createHash("sha256").update(JSON.stringify("role.md")).digest("hex").slice(0, 32)}`;
    expect(handoverStartupKind("role.md")).toBe(expected);
  });

});
