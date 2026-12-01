import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeHealthCheckpointFiles } from "../src/adapters/node-health-files.js";
import { DEFAULT_HEALTH_POLICY, HealthPolicyStore } from "../src/domain/health/health-policy.js";
import { readHealthArtifact } from "../src/domain/health/health-context.js";
import type { HealthEvidenceFiles, HealthPolicyFiles } from "../src/domain/health/health-files.js";

describe("health file ports", () => {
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
    const writes: Array<{ history: string; policy: string }> = [];
    const files: HealthPolicyFiles = {
      read: () => current,
      publish: (_id, history, policy) => { writes.push({ history, policy }); current = policy; },
    };
    const store = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), files);
    const before = store.read();
    expect(store.apply(DEFAULT_HEALTH_POLICY, "actor@rig")).toEqual(before);
    expect(writes).toHaveLength(0);
    expect(() => store.apply({ schema: "invalid" }, "actor@rig")).toThrow();
    expect(writes).toHaveLength(0);
    const changed = structuredClone(DEFAULT_HEALTH_POLICY);
    changed.thresholds.ceremonyTransitions += 1;
    expect(store.apply(changed, "actor@rig").policy).toEqual(changed);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]!.history)).toMatchObject({ actor: "actor@rig", previous: before, policy: changed });
    expect(JSON.parse(writes[0]!.policy)).toEqual(changed);
  });

  it("refuses an evidence path resolved outside the workspace without reading its bytes", () => {
    let reads = 0;
    const files: HealthEvidenceFiles = {
      resolution: {
        realPath: (p) => p === "/workspace/link" ? "/outside/secret" : p,
        facts: () => ({ kind: "file", size: 6, mode: 0o600, mtime: "2026-01-01T00:00:00.000Z" }),
      },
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
    const store = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), files);
    const changed = structuredClone(DEFAULT_HEALTH_POLICY);
    changed.thresholds.ceremonyTransitions += 1;
    expect(() => store.apply(changed, "actor@rig")).toThrow("history unavailable");
    expect(store.read().policy).toEqual(DEFAULT_HEALTH_POLICY);
  });

  it("decodes evidence bytes without discarding a leading UTF-8 byte order mark", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x78]);
    const files: HealthEvidenceFiles = {
      resolution: {
        realPath: (p) => p,
        facts: () => ({ kind: "file", size: bytes.length, mode: 0o600, mtime: "2026-01-01T00:00:00.000Z" }),
      },
      realPath: (p) => p,
      size: () => bytes.length,
      read: () => bytes,
      proofEntries: () => [],
    };
    expect(readHealthArtifact(files, "/workspace", "bom.md", 100, true)).toMatchObject({ state: "available", content: "\ufeffx" });
  });
});
