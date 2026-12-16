import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeId } from "../src/domain/node-id.js";
import { agentsReleaseIdOf, personaDigestOf, evaluatePersonaReleaseDrift } from "../src/domain/persona-release-drift.js";

const releaseA = agentsReleaseIdOf("release-a");
const digestA = personaDigestOf("a".repeat(64));
if (!releaseA || !digestA) throw new Error("fixture identities must be valid");
const launched = { kind: "known" as const, releaseId: releaseA, relativePath: "agents/impl/role.md", digest: digestA };
const ports = (current: string | null, digest: string | null) => ({
  launched: { launchedPersonaOf: () => launched },
  deployed: { readCurrentPersona: () => {
    const releaseId = current === null ? null : agentsReleaseIdOf(current);
    const hash = digest === null ? null : personaDigestOf(digest);
    return releaseId && hash ? { kind: "known" as const, releaseId, digest: hash, realpath: "/release/role.md" } : { kind: "unknown" as const, reason: "unreadable" };
  } },
});

describe("seat persona release drift", () => {
  it("classifies only a delivered role anchored to an immutable release path", async () => {
    const { NodePersonaDeliveryEvidence } = await import("../src/adapters/node-persona-delivery-evidence.js");
    const root = mkdtempSync(join(tmpdir(), "persona-delivery-"));
    try {
      const release = join(root, "release-a"), current = join(root, "current");
      mkdirSync(join(release, "agents"), { recursive: true });
      const role = join(release, "agents", "role.md"); writeFileSync(role, "delivered bytes"); symlinkSync(release, current);
      const mapper = new NodePersonaDeliveryEvidence(current);
      const digest = createHash("sha256").update("delivered bytes").digest("hex");
      expect(mapper.fromDelivered({ absolutePath: role, realPath: role, digest })).toEqual({ roleRealpath: role, releaseId: "release-a", relativePath: "agents/role.md", digest });
      expect(mapper.fromDelivered({ absolutePath: join(current, "agents", "role.md"), realPath: join(current, "agents", "role.md"), digest })).toBeNull();
      expect(mapper.fromDelivered({ absolutePath: join(root, "outside.md"), realPath: join(root, "outside.md"), digest })).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("reports drifted only when the delivered and current persona bytes differ", async () => {
    const { evaluatePersonaReleaseDrift } = await import("../src/domain/persona-release-drift.js");
    expect(evaluatePersonaReleaseDrift(nodeId("seat"), ports("release-b", "b".repeat(64)))).toMatchObject({ state: "drifted" });
  });
  it("reports moved_same_bytes when the release moved but the persona did not", async () => {
    const { evaluatePersonaReleaseDrift } = await import("../src/domain/persona-release-drift.js");
    expect(evaluatePersonaReleaseDrift(nodeId("seat"), ports("release-b", "a".repeat(64)))).toMatchObject({ state: "moved_same_bytes" });
    expect(evaluatePersonaReleaseDrift(nodeId("seat"), ports("release-a", "a".repeat(64)))).toMatchObject({ state: "current" });
  });
  it("reports unknown, never current, when a pointer, role, nonce or store is unavailable", async () => {
    const { evaluatePersonaReleaseDrift } = await import("../src/domain/persona-release-drift.js");
    expect(evaluatePersonaReleaseDrift(nodeId("seat"), ports(null, "a".repeat(64)))).toMatchObject({ state: "unknown" });
    expect(evaluatePersonaReleaseDrift(nodeId("seat"), ports("release-b", null))).toMatchObject({ state: "unknown" });
    expect(evaluatePersonaReleaseDrift(nodeId("seat"), { ...ports("release-a", "a".repeat(64)), launched: { launchedPersonaOf: () => null } })).toMatchObject({ state: "unknown" });
    expect(evaluatePersonaReleaseDrift(nodeId("seat"), { ...ports("release-a", "a".repeat(64)), launched: { launchedPersonaOf: () => { throw new Error("unreadable"); } } })).toMatchObject({ state: "unknown" });
  });
  it("keeps release identity and digest from one snapshot when current moves during the read", async () => {
    const { NodeDeployedAgentsRelease } = await import("../src/adapters/node-deployed-agents-release.js");
    const root = mkdtempSync(join(tmpdir(), "persona-switch-"));
    try {
      const a = join(root, "release-a"), b = join(root, "release-b"), current = join(root, "current");
      mkdirSync(join(a, "agents"), { recursive: true }); mkdirSync(join(b, "agents"), { recursive: true });
      writeFileSync(join(a, "agents", "role.md"), "old"); writeFileSync(join(b, "agents", "role.md"), "new");
      symlinkSync(a, current);
      const deployed = new NodeDeployedAgentsRelease(current, {
        realpath: (path) => { const result = realpathSync(path); if (path === current) { unlinkSync(current); symlinkSync(b, current); } return result; },
        readFile: readFileSync,
      });
      const value = deployed.readCurrentPersona("agents/role.md");
      expect(value).toMatchObject({ kind: "known", releaseId: "release-a", digest: createHash("sha256").update("old").digest("hex") });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("the deployment adapter follows current and returns unknown for a missing or escaping role", async () => {
    const { NodeDeployedAgentsRelease } = await import("../src/adapters/node-deployed-agents-release.js");
    const root = mkdtempSync(join(tmpdir(), "persona-release-"));
    try {
      const release = join(root, "release-a"); mkdirSync(join(release, "agents", "impl"), { recursive: true });
      writeFileSync(join(release, "agents", "impl", "role.md"), "role bytes\n");
      const current = join(root, "current"); symlinkSync(release, current);
      const deployed = new NodeDeployedAgentsRelease(current);
      expect(deployed.readCurrentPersona("agents/impl/role.md")).toMatchObject({ kind: "known", releaseId: "release-a", digest: createHash("sha256").update("role bytes\n").digest("hex") });
      expect(deployed.readCurrentPersona("agents/impl/missing.md")).toMatchObject({ kind: "unknown" });
      expect(deployed.readCurrentPersona("../outside.md")).toMatchObject({ kind: "unknown" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("rejects an existing file outside the release root (workspaces-39r49 L200)", async () => {
    const { NodeDeployedAgentsRelease } = await import("../src/adapters/node-deployed-agents-release.js");
    const root = mkdtempSync(join(tmpdir(), "persona-escape-"));
    try {
      const release = join(root, "release-a"); mkdirSync(join(release, "agents", "impl"), { recursive: true });
      writeFileSync(join(release, "agents", "impl", "role.md"), "role bytes\n");
      writeFileSync(join(root, "outside.md"), "outside bytes\n");
      const current = join(root, "current"); symlinkSync(release, current);
      const deployed = new NodeDeployedAgentsRelease(current);
      expect(deployed.readCurrentPersona("../outside.md")).toEqual({ kind: "unknown", reason: "persona path outside release" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("reports drift when distinct raw role bytes decode to the same UTF-8 text", async () => {
    const { NodeDeployedAgentsRelease } = await import("../src/adapters/node-deployed-agents-release.js");
    const root = mkdtempSync(join(tmpdir(), "persona-utf8-"));
    try {
      const release = join(root, "release-a"), current = join(root, "current");
      mkdirSync(release); const bytes = Buffer.from([0x61, 0xff, 0x62]);
      writeFileSync(join(release, "role.md"), bytes); symlinkSync(release, current);
      const deployed = new NodeDeployedAgentsRelease(current);
      expect(deployed.readCurrentPersona("role.md"))
        .toMatchObject({ kind: "known", digest: createHash("sha256").update(bytes).digest("hex") });
      const earlier = Buffer.from([0x61, 0xfe, 0x62]);
      expect(earlier.toString("utf8")).toBe(bytes.toString("utf8"));
      const digest = personaDigestOf(createHash("sha256").update(earlier).digest("hex"));
      if (!digest || !releaseA) throw new Error("fixture digest or release");
      expect(evaluatePersonaReleaseDrift(nodeId("seat"), { launched: { launchedPersonaOf: () => ({ kind: "known", releaseId: releaseA, relativePath: "role.md", digest }) }, deployed })).toMatchObject({ state: "drifted" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("does not mistake an ordinary current directory for a release identity", async () => {
    const { NodeDeployedAgentsRelease } = await import("../src/adapters/node-deployed-agents-release.js");
    const { NodePersonaDeliveryEvidence } = await import("../src/adapters/node-persona-delivery-evidence.js");
    const root = mkdtempSync(join(tmpdir(), "persona-no-pointer-"));
    try {
      const current = join(root, "current"); mkdirSync(current); const role = join(current, "role.md"); writeFileSync(role, "role");
      expect(new NodeDeployedAgentsRelease(current).readCurrentPersona("role.md")).toMatchObject({ kind: "unknown" });
      expect(new NodePersonaDeliveryEvidence(current).fromDelivered({ absolutePath: role, realPath: role, digest: createHash("sha256").update("role").digest("hex") })).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
