import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { rigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

function createRealFsTestApp() {
  return createTestApp(createFullTestDb(), {
    upRouterFsOps: {
      exists: (p: string) => fs.existsSync(p),
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      readHead: (p: string, n: number) => {
        const fd = fs.openSync(p, "r");
        try {
          const buf = Buffer.alloc(n);
          const read = fs.readSync(fd, buf, 0, n, 0);
          return buf.subarray(0, read);
        } finally { fs.closeSync(fd); }
      },
    },
    podInstantiatorFsOps: {
      exists: (p: string) => fs.existsSync(p),
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    },
  });
}

describe("HarnessTax U7 — /api/up & BootstrapOrchestrator declared configuration invariants (F1, F2, F3, U4)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function writeFixture(opts: { projectRig?: boolean; pinnedModelWithoutDecl?: boolean } = {}) {
    const tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7-boot-")));
    dirs.push(tmp);
    const agentDir = nodePath.join(tmp, "agents", "dev");
    const subA = nodePath.join(tmp, "sub-a");
    const subB = nodePath.join(tmp, "sub-b");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.writeFileSync(nodePath.join(agentDir, "agent.yaml"), `name: dev
version: "1.0"
description: Test agent
defaults:
  runtime: claude-code
profiles:
  default:
    uses:
      skills: []
      guidance: []
      subagents: []
      plugins: []
      runtime_resources: []
`, "utf-8");
    const rigPath = nodePath.join(tmp, "rig.yaml");
    fs.writeFileSync(rigPath, `version: "0.2"
name: ${opts.projectRig ? "proj-rig" : "cfg-team"}
${opts.projectRig ? "project_rig: true\n" : ""}pods:
  - id: dev
    label: Dev
    members:
      - id: build
        agent_ref: "local:agents/dev"
        runtime: claude-code
        ${opts.pinnedModelWithoutDecl ? "model: claude-opus-4-6\n        " : ""}profile: default
        cwd: "./sub-a"
      - id: review
        agent_ref: "local:agents/dev"
        runtime: codex
        profile: default
        cwd: "./sub-b"
    edges: []
edges: []
`, "utf-8");
    fs.writeFileSync(nodePath.join(tmp, "configurations.yaml"), `schema: openrig.bundle-configurations/v1
recommended: recommended
seats:
  dev.build:
    runtimes: { claude-code: default, codex: default }
  dev.review:
    runtimes: { codex: default, claude-code: default }
presets:
  recommended: { dev.build: claude-code, dev.review: codex }
  all-codex: { dev.build: codex, dev.review: codex }
`, "utf-8");
    return { tmp, rigPath, subA, subB };
  }

  it("F2 + F3 + U4: --plan and apply via POST /api/up agree on chosen runtimes, preserve authored per-member cwd, and record the real spec_source_path", async () => {
    const { rigPath, subA, subB } = writeFixture();
    const ctx = createRealFsTestApp();
    try {
      const planHttp = await ctx.app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceRef: rigPath,
          plan: true,
          configuration: { preset: "all-codex" },
        }),
      });
      const planRes = await planHttp.json() as {
        status: string;
        preset?: string;
        configurationId?: string;
        stages: { stage: string; detail?: { members?: { logicalId: string; runtime: string }[] } }[];
      };
      expect(planHttp.status, JSON.stringify(planRes)).toBe(200);
      expect(planRes.status).toBe("planned");
      expect(planRes.preset).toBe("all-codex");
      expect(planRes.configurationId).toBe("dev.build=codex,dev.review=codex");
      const planMembers = planRes.stages.find((s) => s.stage === "resolve_spec")?.detail?.members ?? [];
      expect(planMembers.map((m) => [m.logicalId, m.runtime])).toEqual([
        ["dev.build", "codex"],
        ["dev.review", "codex"],
      ]);

      const applyHttp = await ctx.app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceRef: rigPath,
          plan: false,
          configuration: { preset: "all-codex" },
        }),
      });
      expect(applyHttp.status).toBe(201);
      const applyRes = await applyHttp.json() as {
        status: string;
        rigId: string;
        preset?: string;
        configurationId?: string;
      };
      expect(applyRes.status).toBe("completed");
      expect(applyRes.preset).toBe("all-codex");
      expect(applyRes.configurationId).toBe(planRes.configurationId);

      // U4: real created nodes match planned runtimes exactly
      const rig = must(ctx.rigRepo.getRig(rigId(applyRes.rigId)));
      expect(rig.nodes.map((n) => [n.logicalId, n.runtime])).toEqual([
        ["dev.build", "codex"],
        ["dev.review", "codex"],
      ]);
      // F3: authored per-member cwds are preserved untouched (never overridden to rigDir)
      expect(rig.nodes.map((n) => [n.logicalId, n.cwd])).toEqual([
        ["dev.build", subA],
        ["dev.review", subB],
      ]);
      // F2: recorded spec_source_path in SQLite is the REAL rig.yaml path (still exists on disk, never a temp copy)
      const row = ctx.db.prepare("SELECT spec_source_path FROM rigs WHERE id = ?").get(applyRes.rigId) as { spec_source_path: string | null };
      expect(row.spec_source_path).toBe(rigPath);
      expect(fs.existsSync(must(row.spec_source_path))).toBe(true);
    } finally {
      ctx.db.close();
    }
  });

  it("F3: project_rig without --cwd is refused identically with and without a configuration choice", async () => {
    const { rigPath } = writeFixture({ projectRig: true });
    const ctx = createRealFsTestApp();
    try {
      const withoutChoice = await ctx.bootstrapOrchestrator.bootstrap({
        mode: "plan",
        sourceRef: rigPath,
        sourceKind: "rig_spec",
      });
      const withChoice = await ctx.bootstrapOrchestrator.bootstrap({
        mode: "plan",
        sourceRef: rigPath,
        sourceKind: "rig_spec",
        configuration: { preset: "all-codex" },
      });
      expect(withoutChoice.status).toBe("failed");
      expect(withChoice.status).toBe("failed");
      expect(withChoice.stages[0]?.detail).toEqual(withoutChoice.stages[0]?.detail);
      expect(withChoice.errors[0]).toContain("project rig");
    } finally {
      ctx.db.close();
    }
  });

  it("F1: POST /api/up refuses with HTTP 400 invalid_configuration when switching runtime on a seat with an undeclared authored model pin", async () => {
    const { rigPath } = writeFixture({ pinnedModelWithoutDecl: true });
    const ctx = createRealFsTestApp();
    try {
      const res = await ctx.app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceRef: rigPath,
          plan: true,
          configuration: { preset: "all-codex" },
        }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { errors: string[] };
      expect(body.errors[0]).toMatch(/dev\.build.*claude-opus-4-6.*codex/);
    } finally {
      ctx.db.close();
    }
  });
});
