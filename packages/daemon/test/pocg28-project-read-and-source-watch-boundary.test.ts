// workspaces-pocg.28 (HEX-002): Characterization of HTTP status codes, JSON bodies, refusal texts and ordering
// across routes using project-read / source-watch, plus hexagonal boundary pins ensuring domain/proof/source-watch.ts
// and domain/workspace/project-read.ts take plain domain inputs and never touch Hono Context or build HTTP Responses.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { NodeSettingsFile } from "../src/adapters/node-settings-file.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { scopesRoutes } from "../src/routes/scopes.js";
import { proofRoutes } from "../src/routes/proof.js";
import { proofSourceObservation, type ProofSourceObservation, type ProofSourceWatch } from "../src/domain/proof/source-watch.js";
import {
  listProjects,
  projectById,
  projectCatalogPaths,
  projectReadRefusal,
  selectedProject,
} from "../src/domain/workspace/project-read.js";
import { ProjectReadError } from "../src/domain/workspace/project-catalog.js";
import { projectReadResponse } from "../src/routes/project-read-http.js";
import * as projectReadModule from "../src/domain/workspace/project-read.js";
import type { FileIo } from "../src/domain/files/files-ports.js";
import type { SliceIndexer } from "../src/domain/slices/slice-indexer.js";

function makeSettingsStore(dir: string, workspaceRoot: string | null): SettingsStore {
  const cfgPath = join(dir, "config.json");
  if (workspaceRoot !== null) {
    writeFileSync(cfgPath, JSON.stringify({ workspace: { root: workspaceRoot } }));
  }
  return new SettingsStore(new NodeSettingsFile(cfgPath), dir, {});
}

function mountApp(opts: {
  fileIo?: FileIo;
  settingsStore?: SettingsStore;
  proofSourceWatch?: ProofSourceWatch;
  sliceIndexer?: Pick<SliceIndexer, "isReady" | "slicesRoot">;
}) {
  const app = new Hono<{
    Variables: {
      fileIo?: FileIo;
      settingsStore?: SettingsStore;
      proofSourceWatch?: ProofSourceWatch;
      sliceIndexer?: Pick<SliceIndexer, "isReady" | "slicesRoot">;
    };
  }>();
  app.use("*", async (c, next) => {
    if (opts.fileIo !== undefined) c.set("fileIo", opts.fileIo);
    if (opts.settingsStore !== undefined) c.set("settingsStore", opts.settingsStore);
    if (opts.proofSourceWatch !== undefined) c.set("proofSourceWatch", opts.proofSourceWatch);
    if (opts.sliceIndexer !== undefined) c.set("sliceIndexer", opts.sliceIndexer);
    await next();
  });
  app.route("/api/scopes", scopesRoutes());
  app.route("/api/proof", proofRoutes());
  return app;
}

describe("workspaces-pocg.28: HTTP characterization (status codes, bodies, refusal texts & order)", () => {
  it("GET /api/scopes/projects returns 409 workspace_root_missing when settingsStore is unwired", async () => {
    const app = mountApp({});
    const res = await app.request("/api/scopes/projects");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "workspace_root_missing",
      message: "Workspace root is not configured",
    });
  });

  it("GET /api/scopes/projects returns 409 source_unavailable when workspace.root is set but fileIo is unwired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocg28-char-"));
    try {
      const app = mountApp({ settingsStore: makeSettingsStore(dir, dir) });
      const res = await app.request("/api/scopes/projects");
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "source_unavailable",
        message: "the file system is not wired into this app (createApp needs fileIo)",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refusal order: ?project=../bad fails with 409 invalid_project before workspace_root_missing or source_unavailable", async () => {
    const app = mountApp({});
    const res = await app.request("/api/scopes?project=../bad");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "invalid_project",
      message: "Invalid project ID",
    });
  });

  it("absent ?project= does not require fileIo (reaches slices_indexer_unavailable 503)", async () => {
    const app = mountApp({});
    const res = await app.request("/api/scopes");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "slices_indexer_unavailable" });
  });

  it("GET /api/scopes/ reports 409 project_not_found, project_changed, and missions_unavailable with exact messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocg28-proj-"));
    try {
      const ws = join(dir, "ws");
      const alpha = join(ws, "alpha");
      const broken = join(ws, "broken");
      mkdirSync(join(alpha, "missions"), { recursive: true });
      writeFileSync(join(alpha, "README.md"), "# Alpha\n");
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, "README.md"), "# Broken\n");
      writeFileSync(
        join(ws, "workspace.yaml"),
        `projects:\n  - id: alpha\n    root: alpha\n  - id: broken\n    root: broken\n`,
      );
      const app = mountApp({
        fileIo: createNodeFileIo(),
        settingsStore: makeSettingsStore(dir, ws),
      });

      const notFound = await app.request("/api/scopes?project=missing");
      expect(notFound.status).toBe(409);
      expect(await notFound.json()).toEqual({
        error: "project_not_found",
        message: `project 'missing' is not declared in ${join(ws, "workspace.yaml")}`,
      });

      const changed = await app.request("/api/scopes?project=alpha&projectRoot=/wrong/root");
      expect(changed.status).toBe(409);
      expect(await changed.json()).toEqual({
        error: "project_changed",
        message: "Project alpha root changed; choose it again",
      });

      const noMissions = await app.request("/api/scopes?project=broken");
      expect(noMissions.status).toBe(409);
      const noMissionsBody = (await noMissions.json()) as { error: string; message: string };
      expect(noMissionsBody.error).toBe("missions_unavailable");
      expect(noMissionsBody.message).toMatch(/^broken: missions root is unavailable: /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("GET /api/proof maps project_not_found -> 404 and invalid_project -> 400", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocg28-proof-"));
    try {
      const ws = join(dir, "ws");
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, "workspace.yaml"), "projects: []\n");
      const app = mountApp({
        fileIo: createNodeFileIo(),
        settingsStore: makeSettingsStore(dir, ws),
      });

      const bad = await app.request("/api/proof?project=../bad");
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({
        error: "invalid_project",
        message: "Invalid project ID",
      });

      const missing = await app.request("/api/proof?project=missing");
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({
        error: "project_not_found",
        message: `project 'missing' is not declared in ${join(ws, "workspace.yaml")}`,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("GET /api/scopes/ echoes proofSourceWatch observation when wired and unavailable/unverified when absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocg28-watch-"));
    try {
      const missionsRoot = join(dir, "missions");
      mkdirSync(missionsRoot, { recursive: true });
      const fakeIndexer = { isReady: () => true, slicesRoot: missionsRoot };

      const unwiredApp = mountApp({ sliceIndexer: fakeIndexer });
      const unwiredRes = await unwiredApp.request("/api/scopes");
      expect(unwiredRes.status).toBe(200);
      expect(((await unwiredRes.json()) as { sourceObservation: ProofSourceObservation }).sourceObservation).toEqual({
        state: "unavailable",
        revision: "unverified",
      });

      const wiredObservation: ProofSourceObservation = { state: "watching", revision: "rev-123", verified: true };
      const wiredApp = mountApp({
        sliceIndexer: fakeIndexer,
        proofSourceWatch: { close() {}, observation: () => wiredObservation },
      });
      const wiredRes = await wiredApp.request("/api/scopes");
      expect(wiredRes.status).toBe(200);
      expect(((await wiredRes.json()) as { sourceObservation: ProofSourceObservation }).sourceObservation).toEqual(wiredObservation);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function scanForFrameworkShapes(filePath: string): string[] {
  const text = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const spec = node.getText(sf);
      if (/\bisFileIo\b/.test(spec)) hits.push(`import:isFileIo:${spec}`);
    }
    if (ts.isTypeReferenceNode(node) && node.typeName.getText(sf) === "Response") {
      hits.push(`type:Response`);
    }
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(sf) === "Response" && node.name.text === "json") {
      hits.push(`call:Response.json`);
    }
    if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      const name = node.name.getText(sf);
      if (name === "get" || name === "req" || name === "query") {
        hits.push(`context-shape:${name}:${node.getText(sf)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("workspaces-pocg.28: HEX-002 domain boundary pins (RED at base 482ac8114 -> GREEN at tip)", () => {
  it("domain/proof/source-watch.ts and domain/workspace/project-read.ts have zero Hono-shaped context, Response.json, or isFileIo", () => {
    const sourceWatchPath = new URL("../src/domain/proof/source-watch.ts", import.meta.url).pathname;
    const projectReadPath = new URL("../src/domain/workspace/project-read.ts", import.meta.url).pathname;
    expect(scanForFrameworkShapes(sourceWatchPath)).toEqual([]);
    expect(scanForFrameworkShapes(projectReadPath)).toEqual([]);
  });

  it("domain functions accept plain domain values and return plain domain results/refusals", async () => {
    expect(proofSourceObservation(undefined)).toEqual({ state: "unavailable", revision: "unverified" });
    const watch: ProofSourceWatch = { close() {}, observation: () => ({ state: "watching", revision: "abc", verified: true }) };
    expect(proofSourceObservation(watch)).toEqual({ state: "watching", revision: "abc", verified: true });

    expect("projectReadRefusal" in projectReadModule).toBe(true);
    expect("projectReadResponse" in projectReadModule).toBe(false);

    expect(projectReadRefusal(new ProjectReadError("project_changed", "changed"))).toEqual({
      code: "project_changed",
      message: "changed",
    });
    expect(projectReadRefusal(new Error("boom"))).toEqual({
      code: "project_source_unavailable",
      message: "boom",
    });

    const resp1 = projectReadResponse(new ProjectReadError("invalid_project", "Invalid project ID"));
    expect(resp1.status).toBe(409);
    expect(await resp1.json()).toEqual({ error: "invalid_project", message: "Invalid project ID" });
    const resp2 = projectReadResponse(new Error("disk fault"));
    expect(resp2.status).toBe(409);
    expect(await resp2.json()).toEqual({ error: "project_source_unavailable", message: "disk fault" });

    const dir = mkdtempSync(join(tmpdir(), "pocg28-plain-"));
    try {
      const ws = join(dir, "ws");
      const alpha = join(ws, "alpha");
      mkdirSync(join(alpha, "missions"), { recursive: true });
      writeFileSync(join(alpha, "README.md"), "# Alpha\n");
      writeFileSync(join(ws, "workspace.yaml"), `projects:\n  - id: alpha\n    root: alpha\n`);

      const settings = makeSettingsStore(dir, ws);
      const reader = createNodeFileIo().reader;
      expect(projectCatalogPaths(settings)).toEqual({ workspace: ws, catalog: join(ws, "workspace.yaml") });

      const listed = listProjects({ reader, settingsStore: settings });
      expect(listed.projects.map((p) => p.id)).toEqual(["alpha"]);

      const byId = projectById({ reader, settingsStore: settings }, "alpha");
      expect(byId.id).toBe("alpha");

      expect(selectedProject({ reader, settingsStore: settings }, { projectId: undefined })).toBeNull();
      expect(selectedProject({ reader, settingsStore: settings }, { projectId: "alpha" })?.id).toBe("alpha");
      expect(() =>
        selectedProject({ reader, settingsStore: settings }, { projectId: "alpha", expectedRoot: "/wrong" }),
      ).toThrow(/root changed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
