// workspaces-pocg.28 (HEX-002): Characterization of HTTP status codes, JSON bodies, refusal texts and ordering
// across routes using project-read / source-watch, plus hexagonal boundary pins ensuring domain/proof/source-watch.ts
// and domain/workspace/project-read.ts take plain domain inputs and never touch Hono Context or build HTTP Responses.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Hono } from "hono";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { NodeSettingsFile } from "../src/adapters/node-settings-file.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { scopesRoutes } from "../src/routes/scopes.js";
import { proofRoutes } from "../src/routes/proof.js";
import { viewsRoutes } from "../src/routes/views.js";
import { proofSourceObservation, type ProofSourceObservation, type ProofSourceWatch } from "../src/domain/proof/source-watch.js";
import {
  listProjects,
  projectById,
  projectCatalogPaths,
  projectReadRefusal,
  selectedProject,
} from "../src/domain/workspace/project-read.js";
import { ProjectReadError } from "../src/domain/workspace/project-catalog.js";
import { projectByIdFromContext, projectReadResponse, type ProjectReadRouteContext } from "../src/routes/project-read-http.js";
import * as projectReadModule from "../src/domain/workspace/project-read.js";
import type { FileIo } from "../src/domain/files/files-ports.js";
import type { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import type { ViewProjector } from "../src/domain/view-projector.js";

function makeSettingsStore(dir: string, workspaceRoot: string | null): SettingsStore {
  const cfgPath = join(dir, "config.json");
  if (workspaceRoot !== null) {
    writeFileSync(cfgPath, JSON.stringify({ workspace: { root: workspaceRoot } }));
  }
  return new SettingsStore(new NodeSettingsFile(cfgPath), dir, {}, NOOP_DIAGNOSTIC_SINK);
}

function mountApp(opts: {
  fileIo?: FileIo | { reader: Record<string, never> } | undefined;
  settingsStore?: SettingsStore;
  proofSourceWatch?: ProofSourceWatch;
  sliceIndexer?: Pick<SliceIndexer, "isReady" | "slicesRoot">;
  viewProjector?: Pick<ViewProjector, "bindsLimit" | "show">;
}) {
  const app: Hono<{
    Variables: {
      fileIo?: FileIo | { reader: Record<string, never> };
      settingsStore?: SettingsStore;
      proofSourceWatch?: ProofSourceWatch;
      sliceIndexer?: Pick<SliceIndexer, "isReady" | "slicesRoot">;
      viewProjector?: Pick<ViewProjector, "bindsLimit" | "show">;
    };
  }> = new Hono();
  app.use("*", async (c, next) => {
    if (opts.fileIo !== undefined) c.set("fileIo", opts.fileIo);
    if (opts.settingsStore !== undefined) c.set("settingsStore", opts.settingsStore);
    if (opts.proofSourceWatch !== undefined) c.set("proofSourceWatch", opts.proofSourceWatch);
    if (opts.sliceIndexer !== undefined) c.set("sliceIndexer", opts.sliceIndexer);
    if (opts.viewProjector !== undefined) c.set("viewProjector", opts.viewProjector);
    await next();
  });
  app.route("/api/scopes", scopesRoutes());
  app.route("/api/proof", proofRoutes());
  app.route("/api/views", viewsRoutes());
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
        proofSourceWatch: { close() { return; }, observation: () => wiredObservation },
      });
      const wiredRes = await wiredApp.request("/api/scopes");
      expect(wiredRes.status).toBe(200);
      expect(((await wiredRes.json()) as { sourceObservation: ProofSourceObservation }).sourceObservation).toEqual(wiredObservation);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F2: projectById reports source_unavailable first across all 8 unwired/wrong-shaped fileIo cases and /api/proof?project=<invalid>", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocg28-f2-order-"));
    try {
      const ws = join(dir, "ws");
      mkdirSync(join(ws, "alpha", "missions"), { recursive: true });
      writeFileSync(join(ws, "alpha", "project.yaml"), "kind: project\nmetadata:\n  name: alpha\n");
      writeFileSync(join(ws, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n");
      const okSettings = makeSettingsStore(dir, ws);
      const expectedMessage = "the file system is not wired into this app (createApp needs fileIo)";

      const eightCases: readonly {
        label: string;
        fileIo: unknown;
        settingsStore: SettingsStore | undefined;
        id: string;
      }[] = [
        { label: "io absent | settings absent | id=alpha", fileIo: undefined, settingsStore: undefined, id: "alpha" },
        { label: "io absent | settings absent | id=bad id!", fileIo: undefined, settingsStore: undefined, id: "bad id!" },
        { label: "io absent | settings absent | id=missing", fileIo: undefined, settingsStore: undefined, id: "missing" },
        { label: "io absent | settings ok | id=bad id!", fileIo: undefined, settingsStore: okSettings, id: "bad id!" },
        { label: "io wrong shape | settings absent | id=alpha", fileIo: { reader: {} }, settingsStore: undefined, id: "alpha" },
        { label: "io wrong shape | settings absent | id=bad id!", fileIo: { reader: {} }, settingsStore: undefined, id: "bad id!" },
        { label: "io wrong shape | settings absent | id=missing", fileIo: { reader: {} }, settingsStore: undefined, id: "missing" },
        { label: "io wrong shape | settings ok | id=bad id!", fileIo: { reader: {} }, settingsStore: okSettings, id: "bad id!" },
      ];

      function makeFakeContext(fileIo: unknown, settingsStore: SettingsStore | undefined): Pick<ProjectReadRouteContext, "get"> {
        function get(key: "fileIo"): unknown;
        function get(key: "settingsStore"): SettingsStore | undefined;
        function get(key: "fileIo" | "settingsStore"): unknown {
          return key === "fileIo" ? fileIo : settingsStore;
        }
        return { get };
      }

      for (const tc of eightCases) {
        let caught: unknown;
        try {
          projectByIdFromContext(makeFakeContext(tc.fileIo, tc.settingsStore), tc.id);
        } catch (err) {
          caught = err;
        }
        expect(caught, tc.label).toBeInstanceOf(ProjectReadError);
        const refusal = caught instanceof ProjectReadError ? { code: caught.code, message: caught.message } : null;
        expect(refusal, tc.label).toEqual({ code: "source_unavailable", message: expectedMessage });
      }

      for (const badIo of [undefined, { reader: {} }] as const) {
        const app = mountApp({ fileIo: badIo, settingsStore: okSettings });
        const invalidRes = await app.request("/api/proof?project=bad%20id!");
        expect(invalidRes.status).toBe(409);
        expect(await invalidRes.json()).toEqual({ error: "source_unavailable", message: expectedMessage });

        const qualifiedRes = await app.request("/api/proof?scope=alpha:m1&project=bad%20id!");
        expect(qualifiedRes.status).toBe(409);
        expect(await qualifiedRes.json()).toEqual({ error: "source_unavailable", message: expectedMessage });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F2: projectReadResponse preserves base non-Error throw semantics (string, object, null, undefined)", async () => {
    const strRes = projectReadResponse("boom");
    expect(strRes.status).toBe(409);
    expect(await strRes.text()).toBe('{"error":"project_source_unavailable"}');

    const objRes = projectReadResponse({ message: "m" });
    expect(objRes.status).toBe(409);
    expect(await objRes.text()).toBe('{"error":"project_source_unavailable","message":"m"}');

    expect(() => projectReadResponse(null)).toThrow(TypeError);
    expect(() => projectReadResponse(null)).toThrow(/Cannot read properties of null \(reading 'message'\)/);
    expect(() => projectReadResponse(undefined)).toThrow(TypeError);
    expect(() => projectReadResponse(undefined)).toThrow(/Cannot read properties of undefined \(reading 'message'\)/);
  });

  it("M4: GET /api/views/execution enforces projectRoot and returns 409 project_changed when root differs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocg28-views-m4-"));
    try {
      const ws = join(dir, "ws");
      const alpha = join(ws, "alpha");
      mkdirSync(join(alpha, "missions"), { recursive: true });
      writeFileSync(join(alpha, "README.md"), "# Alpha\n");
      writeFileSync(join(ws, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n");
      const app = mountApp({
        fileIo: createNodeFileIo(),
        settingsStore: makeSettingsStore(dir, ws),
        viewProjector: {
          bindsLimit: () => false,
          show: () => {
            throw new Error("viewProjector.show must not run when projectRoot mismatches");
          },
        },
      });
      const res = await app.request("/api/views/execution?project=alpha&projectRoot=/wrong/root");
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "project_changed",
        message: "Project alpha root changed; choose it again",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const DOMAIN_ROOT = resolve(new URL("../src/domain", import.meta.url).pathname);

const ALLOWED_EXTERNAL_IMPORTS = {
  sourceWatch: new Set(["node:path", "node:crypto"]),
  projectRead: new Set(["node:path", "yaml"]),
} as const;

const FORBIDDEN_TYPE_NAMES = new Set(["Response", "Request", "Context", "HonoRequest", "Hono"]);
const FORBIDDEN_NEW_TARGETS = new Set(["Response", "Request", "Hono"]);
const FORBIDDEN_REQ_METHODS = new Set(["query", "queries", "param", "header", "json", "text", "raw"]);

function scanSourceTextForFrameworkShapes(
  filePath: string,
  text: string,
  allowedExternal: ReadonlySet<string>,
): string[] {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const paramScopes: Set<string>[] = [];

  const isParam = (name: string): boolean => paramScopes.some((scope) => scope.has(name));

  const checkModuleSpecifier = (spec: string, kind: string): void => {
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = resolve(dirname(filePath), spec);
      const rel = relative(DOMAIN_ROOT, target);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
        hits.push(`${kind}-outside-domain:${spec}`);
      }
      return;
    }
    if (!allowedExternal.has(spec)) {
      hits.push(`${kind}-disallowed:${spec}`);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        checkModuleSpecifier(node.moduleSpecifier.text, "import");
      }
      const raw = node.getText(sf);
      if (/\bisFileIo\b/.test(raw)) hits.push(`import:isFileIo:${raw}`);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkModuleSpecifier(node.moduleSpecifier.text, "reexport");
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      checkModuleSpecifier(node.argument.literal.text, "import-type");
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      hits.push(`dynamic-import:${node.getText(sf)}`);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      hits.push(`require-call:${node.getText(sf)}`);
    }
    if (ts.isTypeReferenceNode(node)) {
      const typeName = ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text;
      if (FORBIDDEN_TYPE_NAMES.has(typeName)) hits.push(`type:${typeName}`);
    }
    if (ts.isNewExpression(node)) {
      const target = ts.isIdentifier(node.expression) ? node.expression.text : node.expression.getText(sf);
      if (FORBIDDEN_NEW_TARGETS.has(target)) hits.push(`new:${target}`);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "Response") {
        hits.push(`Response-member:Response.${node.name.text}`);
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "req" &&
        FORBIDDEN_REQ_METHODS.has(node.name.text)
      ) {
        hits.push(`req-access:${node.getText(sf)}`);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "get" &&
      ts.isIdentifier(node.expression.expression) &&
      isParam(node.expression.expression.text)
    ) {
      hits.push(`context-get:${node.getText(sf)}`);
    }
    if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      const name = node.name.getText(sf);
      if (name === "get" || name === "req" || name === "query") {
        hits.push(`context-shape:${name}:${node.getText(sf)}`);
      }
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const scope: Set<string> = new Set();
      for (const param of node.parameters) {
        if (ts.isIdentifier(param.name)) scope.add(param.name.text);
      }
      paramScopes.push(scope);
      ts.forEachChild(node, visit);
      paramScopes.pop();
      return;
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function scanForFrameworkShapes(filePath: string, allowedExternal: ReadonlySet<string>): string[] {
  return scanSourceTextForFrameworkShapes(filePath, readFileSync(filePath, "utf8"), allowedExternal);
}

describe("workspaces-pocg.28: HEX-002 domain boundary pins (RED at base -> GREEN at tip)", () => {
  it("domain/proof/source-watch.ts and domain/workspace/project-read.ts stay within the import allowlist and contain zero Hono/HTTP/context shapes", () => {
    const sourceWatchPath = new URL("../src/domain/proof/source-watch.ts", import.meta.url).pathname;
    const projectReadPath = new URL("../src/domain/workspace/project-read.ts", import.meta.url).pathname;
    expect(scanForFrameworkShapes(sourceWatchPath, ALLOWED_EXTERNAL_IMPORTS.sourceWatch)).toEqual([]);
    expect(scanForFrameworkShapes(projectReadPath, ALLOWED_EXTERNAL_IMPORTS.projectRead)).toEqual([]);
  });

  it("F1: boundary scanner catches B1 (hono Context + c.req.query + c.get), B2 (new Response), B3 (Response.json), B4 (inline context shape), and outside-domain imports", () => {
    const swPath = new URL("../src/domain/proof/source-watch.ts", import.meta.url).pathname;
    const prPath = new URL("../src/domain/workspace/project-read.ts", import.meta.url).pathname;

    const b1Hits = scanSourceTextForFrameworkShapes(
      swPath,
      'import type { Context } from "hono";\nexport function f(c: Context) { return c.req.query("x") ?? String(c.get("proofSourceWatch")); }',
      ALLOWED_EXTERNAL_IMPORTS.sourceWatch,
    );
    expect(b1Hits).toEqual(
      expect.arrayContaining([
        "import-disallowed:hono",
        "type:Context",
        "req-access:c.req.query",
        'context-get:c.get("proofSourceWatch")',
      ]),
    );

    const b2Hits = scanSourceTextForFrameworkShapes(
      prPath,
      'export function f() { return new Response("x", { status: 409 }); }',
      ALLOWED_EXTERNAL_IMPORTS.projectRead,
    );
    expect(b2Hits).toEqual(expect.arrayContaining(["new:Response"]));

    const b3Hits = scanSourceTextForFrameworkShapes(
      prPath,
      "export function f() { return Response.json({}, { status: 409 }); }",
      ALLOWED_EXTERNAL_IMPORTS.projectRead,
    );
    expect(b3Hits).toEqual(expect.arrayContaining(["Response-member:Response.json"]));

    const b4Hits = scanSourceTextForFrameworkShapes(
      prPath,
      'export function f(c: { get(key: string): unknown }) { return c.get("fileIo"); }',
      ALLOWED_EXTERNAL_IMPORTS.projectRead,
    );
    expect(b4Hits).toEqual(
      expect.arrayContaining([
        "context-shape:get:get(key: string): unknown",
        'context-get:c.get("fileIo")',
      ]),
    );

    const escapeHits = scanSourceTextForFrameworkShapes(
      prPath,
      'import { projectReadResponse } from "../../routes/project-read-http.js";\nexport const x = projectReadResponse;',
      ALLOWED_EXTERNAL_IMPORTS.projectRead,
    );
    expect(escapeHits).toEqual(expect.arrayContaining(["import-outside-domain:../../routes/project-read-http.js"]));
  });

  it("domain functions accept plain domain values and return plain domain results/refusals", async () => {
    expect(proofSourceObservation(undefined)).toEqual({ state: "unavailable", revision: "unverified" });
    const watch: ProofSourceWatch = { close() { return; }, observation: () => ({ state: "watching", revision: "abc", verified: true }) };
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
