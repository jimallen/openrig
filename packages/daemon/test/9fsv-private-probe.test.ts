import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { findHc } from "./helpers/hc-scratch.js";
import { ulid } from "ulid";
import { prepareHermeticEnv } from "./helpers/hermetic-env.js";
import { spawnScenarioDaemon } from "./helpers/scenario-daemon.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { logicalId } from "../src/domain/logical-id.js";

describe("private duplicate-image fork probe", () => {
  it("refuses an ambiguous image without leaving a partial fork", async () => {
    const hcBin = findHc();
    const hcDir = hcBin ? dirname(hcBin) : join(homedir(), ".local", "bin");
    const basePath = process.env["PATH"] ? `${hcDir}:${process.env["PATH"]}` : `${hcDir}:/usr/bin:/bin`;
    const scaffold = prepareHermeticEnv({ baseEnv: { HOME: "/nonexistent", PATH: basePath, TERM: "xterm" } });
    let daemon: Awaited<ReturnType<typeof spawnScenarioDaemon>> | undefined;
    try {
      const workspaceRoot = join(scaffold.openrigHome, "workspace");
      const userRoot = join(scaffold.openrigHome, "agent-images");
      const workspaceImages = join(workspaceRoot, ".openrig", "agent-images");
      const rigRoot = join(scaffold.root, "rig");
      mkdirSync(join(workspaceImages, "collision"), { recursive: true });
      mkdirSync(join(rigRoot, "agents", "impl"), { recursive: true });
      writeFileSync(join(workspaceImages, "collision", "manifest.yaml"), 'name: collision\nversion: "1"\nruntime: claude-code\nsource_seat: old@rig\nsource_session_id: old\nsource_resume_token: old\ncreated_at: "2026-01-01T00:00:00.000Z"\nfiles: []\n');
      writeFileSync(join(rigRoot, "agents", "impl", "agent.yaml"), 'name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n');
      writeFileSync(join(scaffold.root, "bin", "claude"), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const d = createDb(join(scaffold.stateDir, "scenario.db"));
      migrate(d, ALL_MIGRATIONS);
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(d));
      const src = rigs.createRig("src-rig");
      const node = rigs.addNode(src.id, logicalId("dev.impl"), { runtime: "claude-code", cwd: rigRoot, agentRef: "local:agents/impl", profile: "default" });
      d.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at, resume_token, resume_type) VALUES (?, ?, ?, 'live', ?, ?, 'claude_id')")
        .run(ulid(), node.id, "dev-impl@src-rig", new Date().toISOString(), "fixture-token");
      const dest = rigs.createRig("dst-rig");
      new SqlitePodRepository(d).createPod(dest.id, "dev", "Dev");
      d.close();
      scaffold.startHcCore();
      daemon = await spawnScenarioDaemon(scaffold, { rigBin: resolve("../cli/dist/bin-wrapper.js"), timeoutMs: 120_000 });
      const response = await fetch(`${daemon.baseUrl}/api/agent-images/fork`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceSession: "dev-impl@src-rig", rigId: dest.id, pod: "dev", member: "forked", keepImage: true, imageName: "collision", rigRoot, task: "fixture-task" }), signal: AbortSignal.timeout(120_000) });
      const body = await response.text();
      const inspect = createDb(join(scaffold.stateDir, "scenario.db"));
      const nodes = inspect.prepare("SELECT logical_id FROM nodes WHERE rig_id = ? ORDER BY logical_id").all(dest.id);
      const sessions = inspect.prepare("SELECT session_name FROM sessions WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?) ORDER BY session_name").all(dest.id);
      inspect.close();
      const observation = { status: response.status, body, nodes, sessions, userImage: existsSync(join(userRoot, "collision")), userPin: existsSync(join(userRoot, "collision", ".pinned")), workspaceImage: existsSync(join(workspaceImages, "collision")), workspacePin: existsSync(join(workspaceImages, "collision", ".pinned")), userRoot, workspaceImages };
      console.log("9fsv-private-observation", JSON.stringify(observation));
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(body).toContain("image_ambiguous");
      expect(body).toContain(userRoot);
      expect(body).toContain(workspaceImages);
      const parsed: unknown = JSON.parse(body);
      expect(parsed).toMatchObject({ ok: false, error: "image_ambiguous", details: { roots: [userRoot, workspaceImages] } });
      expect(nodes).toEqual([]);
      expect(sessions).toEqual([]);
      expect(observation.userImage).toBe(false);
      expect(observation.workspaceImage).toBe(true);
      expect(observation.workspacePin).toBe(false);
    } finally {
      if (daemon) await daemon.stop(); else scaffold.cleanup();
    }
  }, 240_000);
});
