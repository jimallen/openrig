import { describe, expect, it } from "vitest";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeHealthCheckpointFiles, nodeHealthEvidenceFiles, nodeHealthPolicyFiles } from "../src/adapters/node-health-files.js";
import { mergeProtectedPaths, NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { userLoginPaths } from "../src/domain/user-login-paths.js";
import { instanceCredentialPaths } from "../src/domain/instance-credential-paths.js";
import { DEFAULT_HEALTH_POLICY, HealthPolicyStore } from "../src/domain/health/health-policy.js";
import { healthSelectedContext, readHealthArtifact } from "../src/domain/health/health-context.js";
import type { HealthEvidenceFiles, HealthPolicyFiles } from "../src/domain/health/health-files.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

describe("health file ports", () => {
  it("wires the routes' protected paths into every production health evidence consumer", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup).toContain("const healthEvidenceFiles = nodeHealthEvidenceFiles(protectedPaths)");
    expect(startup).toContain("    protectedPaths,\n");
    expect(startup).toContain("return mergeProtectedPaths(instancePaths, userLoginPaths({");
    expect(startup).toContain("nodeHealthCheckpointFiles(OPENRIG_HOME), healthEvidenceFiles");
    expect(startup).toContain("new PassiveCeremonySource(healthEvidenceFiles,");
    expect(startup).toContain("healthAuthority(healthEvidenceFiles,");
    expect(startup).toContain("readHealthArtifact(healthEvidenceFiles,");
    const safety = readFileSync(new URL("../src/domain/files/path-safety.ts", import.meta.url), "utf8");
    expect(safety).not.toMatch(/export function resolveAllowed(?:Path|File|Directory)\s*\(/);
  });
  it("refuses user login files for embedded and hash-only evidence", () => {
    const workspace = mkdtempSync(join(tmpdir(), "health-login-"));
    try {
      const codexHome = join(workspace, ".codex");
      mkdirSync(codexHome);
      writeFileSync(join(codexHome, "auth.json"), "fake login");
      const instancePaths = instanceCredentialPaths(join(workspace, "instance"), { dbPath: null, transcriptsRoots: [], legacyRiggedHome: join(workspace, "legacy") });
      const protectedPaths = { current: () => mergeProtectedPaths(instancePaths, userLoginPaths({ userHome: workspace, codexHomes: [codexHome], claudeHomes: [], piOperatorLoginDir: null, xdgConfigHome: undefined })) };
      const files = nodeHealthEvidenceFiles(protectedPaths);
      expect(readHealthArtifact(files, workspace, ".codex/auth.json")).toEqual({ path: ".codex/auth.json", state: "unavailable" });
      expect(readHealthArtifact(files, workspace, ".codex/auth.json", 100, true)).toEqual({ path: ".codex/auth.json", state: "unavailable" });
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  });
  it("refuses instance credentials for embedded and hash-only evidence", () => {
    const workspace = mkdtempSync(join(tmpdir(), "health-protected-"));
    try {
      const home = join(workspace, "instance");
      mkdirSync(home);
      writeFileSync(join(home, "terminal-token"), "private fixture credential");
      mkdirSync(join(home, "secrets"));
      writeFileSync(join(home, "secrets", "host-fixture.token"), "host fixture credential");
      symlinkSync(join(home, "terminal-token"), join(workspace, "credential-alias"));
      writeFileSync(join(workspace, "ordinary.md"), "ordinary evidence");
      writeFileSync(join(workspace, "project.yaml"), "install:\n  context:\n    - instance/terminal-token\n");
      const files = nodeHealthEvidenceFiles(instanceCredentialPaths(home, { dbPath: null, transcriptsRoots: [], legacyRiggedHome: join(workspace, "legacy") }));
      expect(readHealthArtifact(files, workspace, "ordinary.md", 100, true)).toMatchObject({ state: "available", content: "ordinary evidence", sha256: "134f889064d2be8000ada89a19038cd8df87bcaa3500473f74a5ce95acff630b" });
      expect.soft(readHealthArtifact(files, workspace, "instance/terminal-token", 100, true)).toEqual({ path: "instance/terminal-token", state: "unavailable" });
      expect.soft(readHealthArtifact(files, workspace, "instance/terminal-token")).toEqual({ path: "instance/terminal-token", state: "unavailable" });
      expect.soft(readHealthArtifact(files, home, "terminal-token", 100, true)).toEqual({ path: "terminal-token", state: "unavailable" });
      expect.soft(readHealthArtifact(files, workspace, "credential-alias", 100, true)).toEqual({ path: "credential-alias", state: "unavailable" });
      expect.soft(readHealthArtifact(files, workspace, "instance/secrets/host-fixture.token", 100, true)).toEqual({ path: "instance/secrets/host-fixture.token", state: "unavailable" });
      expect(healthSelectedContext(files, workspace)).toContainEqual(expect.objectContaining({ state: "unavailable", role: "selected context" }));
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  });
  it("resolves checkpoint names inside the adapter's own home", () => {
    const home = mkdtempSync(join(tmpdir(), "health-checkpoint-port-"));
    try {
      const files = nodeHealthCheckpointFiles(home);
      files.publish("change", "checkpoint.json", "history", "current");
      expect(files.exists("checkpoint.json")).toBe(true);
      expect(files.read("checkpoint.json")).toBe("current");
      expect(readFileSync(join(home, "health", "checkpoints", "history", "change.json"), "utf8")).toBe("history");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it("keeps validation and no-op policy changes in the domain, publishing the history and replacement together", () => {
    let current: string | undefined;
    const writes: { history: string; policy: string }[] = [];
    const files: HealthPolicyFiles = {
      read: () => current,
      publish: (_id, history, policy) => { writes.push({ history, policy }); current = policy; },
    };
    const store = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), files, { now: () => parseInstant("2026-01-01T00:00:00.000Z") });
    const before = store.read();
    expect(store.apply(DEFAULT_HEALTH_POLICY, "actor@rig")).toEqual(before);
    expect(writes).toHaveLength(0);
    expect(() => store.apply({ schema: "invalid" }, "actor@rig")).toThrow();
    expect(writes).toHaveLength(0);
    const changed = structuredClone(DEFAULT_HEALTH_POLICY);
    changed.thresholds.ceremonyTransitions += 1;
    expect(store.apply(changed, "actor@rig").policy).toEqual(changed);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(must(writes[0]).history)).toMatchObject({ actor: "actor@rig", previous: before, policy: changed });
    expect(JSON.parse(must(writes[0]).policy)).toEqual(changed);
  });

  it("refuses an evidence path resolved outside the workspace without reading its bytes", () => {
    let reads = 0;
    const files: HealthEvidenceFiles = {
      protectedPaths: NO_PROTECTED_PATHS,
      resolution: {
        realPath: (p) => p === "/workspace/link" ? "/outside/secret" : p,
        facts: () => ({ kind: "file", size: 6, mode: 0o600, mtime: parseInstant("2026-01-01T00:00:00.000Z") }),
      },
      exists: () => true,
      isSymbolicLink: () => false,
      realPath: (p) => p,
      size: () => 6,
      read: () => { reads++; return Buffer.from("secret"); },
      proofEntries: () => [],
    };
    expect(readHealthArtifact(files, "/workspace", "link")).toEqual({ path: "link", state: "unavailable" });
    expect(reads).toBe(0);
    expect(readHealthArtifact(files, "/workspace", "ordinary")).toMatchObject({ state: "available" });
    expect(reads).toBe(1);
    const unavailable = { ...files, read: () => { throw new Error("read refused"); } };
    expect(readHealthArtifact(unavailable, "/workspace", "ordinary")).toEqual({ path: "ordinary", state: "unavailable" });
  });

  it("propagates a failed policy publication instead of claiming the change succeeded", () => {
    const files: HealthPolicyFiles = {
      read: () => undefined,
      publish: () => { throw new Error("history unavailable"); },
    };
    const store = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), files, { now: () => parseInstant("2026-01-01T00:00:00.000Z") });
    const changed = structuredClone(DEFAULT_HEALTH_POLICY);
    changed.thresholds.ceremonyTransitions += 1;
    expect(() => store.apply(changed, "actor@rig")).toThrow("history unavailable");
    expect(store.read().policy).toEqual(DEFAULT_HEALTH_POLICY);
  });

  it("decodes evidence bytes without discarding a leading UTF-8 byte order mark", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x78]);
    const files: HealthEvidenceFiles = {
      protectedPaths: NO_PROTECTED_PATHS,
      resolution: {
        realPath: (p) => p,
        facts: () => ({ kind: "file", size: bytes.length, mode: 0o600, mtime: parseInstant("2026-01-01T00:00:00.000Z") }),
      },
      exists: () => true,
      isSymbolicLink: () => false,
      realPath: (p) => p,
      size: () => bytes.length,
      read: () => bytes,
      proofEntries: () => [],
    };
    expect(readHealthArtifact(files, "/workspace", "bom.md", 100, true)).toMatchObject({ state: "available", content: "\ufeffx" });
  });

  it("writes policy history before replacing policy.json so a history failure leaves policy.json intact", () => {
    const home = mkdtempSync(join(tmpdir(), "health-policy-order-"));
    try {
      const historyDir = join(home, "health", "policy-history");
      const policyFile = join(home, "health", "policy.json");
      mkdirSync(historyDir, { recursive: true });
      writeFileSync(policyFile, "old-policy");
      writeFileSync(join(historyDir, "dup.json"), "existing-history");
      const files = nodeHealthPolicyFiles(home);
      expect(() => { files.publish("dup", "new-history", "new-policy"); }).toThrow(/EEXIST/);
      expect(readFileSync(policyFile, "utf8")).toBe("old-policy");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("writes checkpoint history before replacing the checkpoint so a history failure leaves the checkpoint intact", () => {
    const home = mkdtempSync(join(tmpdir(), "health-checkpoint-order-"));
    try {
      const checkpointsDir = join(home, "health", "checkpoints");
      const historyDir = join(checkpointsDir, "history");
      const checkpointFile = join(checkpointsDir, "checkpoint.json");
      mkdirSync(historyDir, { recursive: true });
      writeFileSync(checkpointFile, "old-checkpoint");
      writeFileSync(join(historyDir, "dup.json"), "existing-history");
      const files = nodeHealthCheckpointFiles(home);
      expect(() => { files.publish("dup", "checkpoint.json", "new-history", "new-checkpoint"); }).toThrow(/EEXIST/);
      expect(readFileSync(checkpointFile, "utf8")).toBe("old-checkpoint");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("replaces policy.json atomically via rename rather than writing through a symlink", () => {
    const home = mkdtempSync(join(tmpdir(), "health-policy-atomic-"));
    try {
      const healthDir = join(home, "health");
      const policyFile = join(healthDir, "policy.json");
      const outside = join(home, "outside.json");
      mkdirSync(healthDir, { recursive: true });
      writeFileSync(outside, "outside-before");
      symlinkSync(outside, policyFile);
      const files = nodeHealthPolicyFiles(home);
      files.publish("c1", "hist", "new-policy");
      expect(lstatSync(policyFile).isSymbolicLink()).toBe(false);
      expect(readFileSync(policyFile, "utf8")).toBe("new-policy");
      expect(readFileSync(outside, "utf8")).toBe("outside-before");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("propagates policy.json read errors instead of treating them as absent", () => {
    const home = mkdtempSync(join(tmpdir(), "health-policy-read-err-"));
    try {
      const files = nodeHealthPolicyFiles(home);
      expect(files.read()).toBeUndefined();
      mkdirSync(join(home, "health", "policy.json"), { recursive: true });
      expect(() => files.read()).toThrow(/EISDIR/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
