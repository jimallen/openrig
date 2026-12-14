// POST /api/bundles/create: every refusal's exact status and body, and the order in which they win (workspaces-43k2.50.9, F320).
//
// The create decision moved out of routes/bundles.ts into domain/bundle/bundle-create-decision.ts. These pins were written green at
// the base (fe55b1e46) before any code moved, so they hold the HTTP contract the move must keep: same status, same body, same
// precedence when a request is wrong in more than one way, and no artifact on disk after any refusal.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createTestApp } from "./helpers/test-app.js";

const BAD_SOURCE = { repository: "https://example.com/not-github", folder: ".", requestedRef: "main", resolvedCommit: "0".repeat(40), canonicalUrl: "x" };

describe("bundle create: refusal bodies and precedence are the HTTP contract", () => {
  let db: Database.Database;
  let app: ReturnType<typeof createTestApp>["app"];
  let tmpDir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-create-parity-"));
    app = createTestApp(db).app;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedLiveRig(name: string, logicalIds: string[]): void {
    const rigId = `rig-${name}`;
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?,?,datetime('now'),datetime('now'))").run(rigId, name);
    for (const [i, lid] of logicalIds.entries()) {
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?,?,?)").run(`${rigId}-n${String(i)}`, rigId, lid);
    }
  }

  function writePodSpec(name: string, memberIds: string[]): string {
    const agentsDir = path.join(tmpDir, "agents", "impl");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, "agent.yaml"), [
      "name: impl-agent", 'version: "1.0.0"', "resources:", "  skills: []", "profiles:", "  default:", "    uses:", "      skills: []",
    ].join("\n"));
    const lines = ['version: "0.2"', `name: ${name}`, "pods:", "  - id: dev", "    label: dev", "    members:"];
    for (const member of memberIds) {
      lines.push(`      - id: ${member}`, '        agent_ref: "local:agents/impl"', "        profile: default", "        runtime: claude-code", "        cwd: .");
    }
    lines.push("    edges: []", "edges: []");
    const specPath = path.join(tmpDir, `${name}.yaml`);
    fs.writeFileSync(specPath, lines.join("\n"));
    return specPath;
  }

  function writeLegacySpec(name: string, nodes: { id: string; refs?: string[] }[]): string {
    const lines = ["schema_version: 1", `name: ${name}`, 'version: "1.0"', "nodes:"];
    for (const node of nodes) {
      lines.push(`  - id: ${node.id}`, "    runtime: claude-code");
      if (node.refs) lines.push(`    package_refs: [${node.refs.map((r) => JSON.stringify(r)).join(", ")}]`);
    }
    const specPath = path.join(tmpDir, `${name}.yaml`);
    fs.writeFileSync(specPath, lines.join("\n"));
    return specPath;
  }

  async function create(body: Record<string, unknown>): Promise<{ status: number; body: unknown; artifact: boolean }> {
    const outputPath = path.join(tmpDir, "out.rigbundle");
    const res = await app.request("/api/bundles/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundleName: "parity", bundleVersion: "0.1.0", outputPath, ...body }),
    });
    return { status: res.status, body: await res.json(), artifact: fs.existsSync(outputPath) };
  }

  it("a malformed source identity wins over every other refusal, including missing required fields", async () => {
    const res = await create({ specPath: "", provenance: { source: BAD_SOURCE } });
    expect(res).toEqual({ status: 400, body: { error: "Invalid GitHub bundle source identity" }, artifact: false });
  });

  it("a missing required field is refused before the spec is read", async () => {
    const res = await create({ specPath: path.join(tmpDir, "does-not-exist.yaml"), bundleVersion: "" });
    expect(res).toEqual({ status: 400, body: { error: "specPath, bundleName, bundleVersion, and outputPath are required" }, artifact: false });
  });

  it("an unreadable spec is a 500 carrying the read error", async () => {
    const res = await create({ specPath: path.join(tmpDir, "does-not-exist.yaml") });
    expect(res.status).toBe(500);
    expect((res.body as { error: string }).error).toContain("does-not-exist.yaml");
    expect(res.artifact).toBe(false);
  });

  it("an invalid pod-aware spec is a 400 with its errors, ahead of a drift refusal", async () => {
    seedLiveRig("pod-parity", ["dev.a", "dev.b"]);
    const specPath = path.join(tmpDir, "bad-pod.yaml");
    fs.writeFileSync(specPath, ['version: "0.2"', "name: pod-parity", "pods:", "  - id: dev", "    members: []"].join("\n"));
    const res = await create({ specPath });
    expect(res.status).toBe(400);
    const body = res.body as { error: string; errors: unknown };
    expect(Object.keys(body).sort()).toEqual(["error", "errors"]);
    expect(body.error).toBe("Invalid pod-aware rig spec");
    expect(Array.isArray(body.errors) && body.errors.length > 0).toBe(true);
    expect(res.artifact).toBe(false);
  });

  it("an invalid legacy spec is a 400 with its errors, ahead of a drift refusal", async () => {
    seedLiveRig("legacy-parity", ["a", "b"]);
    const specPath = path.join(tmpDir, "bad-legacy.yaml");
    fs.writeFileSync(specPath, ["schema_version: 1", "name: legacy-parity", 'version: "1.0"', "nodes: 7"].join("\n"));
    const res = await create({ specPath });
    expect(res.status).toBe(400);
    const body = res.body as { error: string; errors: unknown };
    expect(Object.keys(body).sort()).toEqual(["error", "errors"]);
    expect(body.error).toBe("Invalid rig spec");
    expect(Array.isArray(body.errors) && body.errors.length > 0).toBe(true);
  });

  it("a pod-aware drift refusal is a 409 whose body is the refusal sentence and nothing else", async () => {
    seedLiveRig("pod-drift", ["dev.a", "dev.b"]);
    const res = await create({ specPath: writePodSpec("pod-drift", ["a"]) });
    expect(res.status).toBe(409);
    const body = res.body as { error: string };
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error.startsWith("Refusing to bundle: this spec does not describe the rig it names — ")).toBe(true);
    expect(body.error).toContain("The bundle would instantiate 1 pods/1 seats, which is not the topology on record for this rig.");
    expect(body.error.endsWith("stamped into the bundle's provenance so the artifact carries its own caveat).")).toBe(true);
    expect(res.artifact).toBe(false);
  });

  it("a legacy drift refusal wins over the legacy-only refusals (--context-pack, --project-dir, uncovered packages)", async () => {
    seedLiveRig("legacy-drift", ["a", "b"]);
    const specPath = writeLegacySpec("legacy-drift", [{ id: "a", refs: ["local:pkg"] }]);
    const res = await create({ specPath, contextPackDirs: [tmpDir], projectDir: tmpDir, includePackages: [] });
    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error.startsWith("Refusing to bundle:")).toBe(true);
  });

  it("legacy: --context-pack is refused first, then --project-dir, then uncovered package_refs", async () => {
    const specPath = writeLegacySpec("legacy-order", [{ id: "a", refs: ["local:pkg-a"] }, { id: "b", refs: ["local:pkg-b", "local:pkg-a"] }]);
    expect(await create({ specPath, contextPackDirs: [tmpDir], projectDir: tmpDir, includePackages: [] }))
      .toEqual({ status: 400, body: { error: "--context-pack needs a pod-aware rig spec (one with pods:)" }, artifact: false });
    expect(await create({ specPath, contextPackDirs: ["", 7], projectDir: tmpDir, includePackages: [] }))
      .toEqual({ status: 400, body: { error: "--project-dir needs a pod-aware rig spec (one with pods:)" }, artifact: false });
    expect(await create({ specPath, projectDir: "", includePackages: ["local:pkg-b"] }))
      .toEqual({ status: 400, body: { error: "Provided packages do not cover all rig spec package_refs", missing: ["local:pkg-a"] }, artifact: false });
  });

  it("legacy: an unresolvable package is a 400 naming the ref as written", async () => {
    const specPath = writeLegacySpec("legacy-resolve", [{ id: "a", refs: ["local:missing-pkg"] }]);
    const res = await create({ specPath });
    expect(res.status).toBe(400);
    const body = res.body as { error: string };
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error.startsWith("Failed to resolve package 'local:missing-pkg': ")).toBe(true);
    expect(res.artifact).toBe(false);
  });

  it("pod-aware: a configuration id that does not match the packaged spec is a 400 with no artifact", async () => {
    const res = await create({ specPath: writePodSpec("pod-config", ["a"]), configuration: { id: "cfg-not-this-one", preset: "p" } });
    expect(res).toEqual({ status: 400, body: { error: "Configuration ID does not match the packaged rig spec" }, artifact: false });
  });

  it("pod-aware: --context-pack and --project-dir are not legacy refusals on a pod-aware spec", async () => {
    const res = await create({ specPath: writePodSpec("pod-ok", ["a"]) });
    expect(res.status).toBe(201);
    expect((res.body as { schemaVersion: number; agents: number }).schemaVersion).toBe(2);
    expect(res.artifact).toBe(true);
  });
});
