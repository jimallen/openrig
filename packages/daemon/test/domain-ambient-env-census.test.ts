import { readFileSync, readdirSync, statSync } from "node:fs";
import { seatAttachCommand } from "../src/adapters/tmux-server.js";
import path from "node:path";
import os from "node:os";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNodeHostEnvironment } from "../src/adapters/node-host-environment.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { logicalId } from "../src/domain/logical-id.js";
import { buildCodexResumeCore, buildNativeResumeCommand } from "../src/domain/native-resume-probe.js";
import { SeatInventoryService } from "../src/domain/node-inventory.js";
import { rigId } from "../src/domain/rig-id.js";
import { seatRestartEnv } from "../src/domain/seat-restart-env.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

/**
 * workspaces-egy6.13 (F015, HEX-005): the domain does not read the process environment for the OpenRig home or the ambient switches the finding named.
 * The home is one rule, in one place (the node host adapter); the other values are read once at the composition root and handed in.
 */
afterEach(() => { vi.unstubAllEnvs(); });

const DOMAIN = path.resolve(import.meta.dirname, "../src/domain");

function domainFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? domainFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}
/** Strip line comments and block comments so prose naming an env var is not a read of it. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => line.replace(/(^|\s)\/\/.*$/, "")).join("\n");
}
function code(file: string): string {
  return stripComments(readFileSync(file, "utf8"));
}
const PROCESS_SPECIFIERS = new Set(["node:process", "process"]);

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(cur)
      || ts.isNonNullExpression(cur)
      || ts.isAsExpression(cur)
      || ts.isSatisfiesExpression(cur)
      || ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

function propertyKeyName(expr: ts.PropertyName): string | null {
  if (ts.isIdentifier(expr) || ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isComputedPropertyName(expr)) {
    const inner = unwrapExpression(expr.expression);
    return ts.isStringLiteralLike(inner) ? inner.text : null;
  }
  return null;
}

function isStringLiteralKey(expr: ts.Expression | undefined, target: string): boolean {
  if (expr === undefined) return false;
  const inner = unwrapExpression(expr);
  return ts.isStringLiteralLike(inner) && inner.text === target;
}

function isProcessModuleCall(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isAwaitExpression(inner)) return isProcessModuleCall(inner.expression);
  if (!ts.isCallExpression(inner)) return false;
  const arg = inner.arguments[0];
  if (arg === undefined) return false;
  const unwrappedArg = unwrapExpression(arg);
  if (!ts.isStringLiteralLike(unwrappedArg) || !PROCESS_SPECIFIERS.has(unwrappedArg.text)) return false;
  if (inner.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  return ts.isIdentifier(inner.expression) && inner.expression.text === "require";
}

function isProcessExpression(expr: ts.Expression, processAliases: ReadonlySet<string>): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner)) return inner.text === "process" || processAliases.has(inner.text);
  if (isProcessModuleCall(inner)) return true;
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "process") {
    const host = unwrapExpression(inner.expression);
    return ts.isIdentifier(host) && (host.text === "globalThis" || host.text === "global");
  }
  if (ts.isElementAccessExpression(inner) && isStringLiteralKey(inner.argumentExpression, "process")) {
    const host = unwrapExpression(inner.expression);
    return ts.isIdentifier(host) && (host.text === "globalThis" || host.text === "global");
  }
  return false;
}

/** workspaces-3q47: TypeScript AST scan for ambient process-env reads (replaces regex scan). */
function countProcessEnvReads(source: string, fileName = "domain.ts"): number {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const processAliases: Set<string> = new Set();
  let count = 0;

  const collectAliases = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node)
      && !(node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword)
      && ts.isStringLiteral(node.moduleSpecifier)
      && PROCESS_SPECIFIERS.has(node.moduleSpecifier.text)
    ) {
      const clause = node.importClause;
      if (clause?.name) processAliases.add(clause.name.text);
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        processAliases.add(clause.namedBindings.name.text);
      }
    } else if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer !== undefined
      && isProcessExpression(node.initializer, processAliases)
    ) {
      processAliases.add(node.name.text);
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(sf);

  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isImportDeclaration(node)) {
      if (
        !(node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword)
        && ts.isStringLiteral(node.moduleSpecifier)
        && PROCESS_SPECIFIERS.has(node.moduleSpecifier.text)
      ) {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            if (!spec.isTypeOnly && (spec.propertyName ?? spec.name).text === "env") count += 1;
          }
        }
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (
        !node.isTypeOnly
        && node.moduleSpecifier !== undefined
        && ts.isStringLiteral(node.moduleSpecifier)
        && PROCESS_SPECIFIERS.has(node.moduleSpecifier.text)
        && node.exportClause !== undefined
        && ts.isNamedExports(node.exportClause)
      ) {
        for (const spec of node.exportClause.elements) {
          if (!spec.isTypeOnly && (spec.propertyName ?? spec.name).text === "env") count += 1;
        }
      }
      return;
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "env" && isProcessExpression(node.expression, processAliases)) {
      count += 1;
    } else if (ts.isElementAccessExpression(node) && isProcessExpression(node.expression, processAliases) && isStringLiteralKey(node.argumentExpression, "env")) {
      count += 1;
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer !== undefined && isProcessExpression(node.initializer, processAliases)) {
      for (const el of node.name.elements) {
        const prop = el.propertyName !== undefined
          ? propertyKeyName(el.propertyName)
          : ts.isIdentifier(el.name) ? el.name.text : null;
        if (prop === "env") count += 1;
      }
    } else if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isObjectLiteralExpression(node.left)
      && isProcessExpression(node.right, processAliases)
    ) {
      for (const prop of node.left.properties) {
        if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") count += 1;
        else if (ts.isPropertyAssignment(prop) && propertyKeyName(prop.name) === "env") count += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}
const reads = (file: string) => countProcessEnvReads(readFileSync(file, "utf8"), file);

it("normal daemon tests resolve the Codex default under a fixture home (real-Codex opt-in is the stated exception)", () => {
  if (process.env["OPENRIG_E2E_REAL_CODEX"] === "1") return;
  const openrigHome = process.env["OPENRIG_HOME"];
  if (openrigHome === undefined) throw new Error("fixture OPENRIG_HOME is missing");
  expect(os.homedir()).toBe(`${openrigHome}-user-home`);
  expect(process.env["CODEX_HOME"]).toBeUndefined();
});

describe("the node host adapter is the one OpenRig-home rule", () => {
  const home = () => createNodeHostEnvironment(() => "tmux").openrigHome();
  it("OPENRIG_HOME wins", () => {
    vi.stubEnv("OPENRIG_HOME", "/from/openrig-home"); vi.stubEnv("RIGGED_HOME", "/from/rigged-home");
    expect(home()).toBe("/from/openrig-home");
  });
  it("RIGGED_HOME is the legacy name, used when OPENRIG_HOME is empty", () => {
    vi.stubEnv("OPENRIG_HOME", ""); vi.stubEnv("RIGGED_HOME", "/from/rigged-home");
    expect(home()).toBe("/from/rigged-home");
  });
  it("neither set: <home>/.openrig", () => {
    vi.stubEnv("OPENRIG_HOME", ""); vi.stubEnv("RIGGED_HOME", "");
    expect(home()).toMatch(/\.openrig$/);
  });
});

describe("a home-dependent domain operation answers the host's home, whatever the process environment names", () => {
  it("seatRestartEnv puts the shim under the host's home, with OPENRIG_HOME and RIGGED_HOME naming other places", () => {
    vi.stubEnv("OPENRIG_HOME", "/env-only/openrig"); vi.stubEnv("RIGGED_HOME", "/env-only/rigged");
    const env = seatRestartEnv({}, { sessionEnv: { PATH: "/usr/bin" }, runtimeSessionEnv: {}, runtimeOf: () => undefined, host: fixedHostEnvironment({ openrigHome: "/host/openrig-home" }) });
    expect(env["PATH"] ?? "").toContain("/host/openrig-home");
    expect(env["PATH"] ?? "").not.toContain("/env-only");
  });
  it("a seat's own OPENRIG_HOME still wins over the host's", () => {
    const env = seatRestartEnv({}, { sessionEnv: { PATH: "/usr/bin", OPENRIG_HOME: "/seat/own-home" }, runtimeSessionEnv: {}, runtimeOf: () => undefined, host: fixedHostEnvironment({ openrigHome: "/host/openrig-home" }) });
    expect(env["PATH"] ?? "").toContain("/seat/own-home");
  });
});

describe("the named domain sites read no process environment", () => {
  const SITES = [
    "projection-planner.ts", "claude-compaction-enforcer.ts", "node-launcher.ts", "seat-restart-env.ts",
    "workflow/workflow-guidance.ts", "workflow/workflow-projector.ts", "queue-wake-ladder.ts", "view-projector.ts",
    // workspaces-ilu0, group C: the cwd resolution and the file write service ask the host (or are handed their values).
    "cwd-resolution.ts", "rigspec-preflight.ts", "profile-resolver.ts", "files/file-write-service.ts",
    // workspaces-ilu0, group C: the settings store is handed the environment its overrides are read from.
    "user-settings/settings-store.ts",
    // workspaces-ilu0, slice 2: the three Claude files ask the host.
    "provider/claude-auth-status-reader.ts", "provider/claude/claude-config-dir.ts", "provider/claude/native-claude-setting.ts",
    // workspaces-ilu0, slice 3: the three env-parsing helpers are handed the environment; none defaults to the process.
    "steering/steering-composer.ts", "progress/progress-indexer.ts", "files/path-safety.ts",
    // workspaces-ilu0, slice 4: the bearer env is handed in (the adapter and the route hand process.env).
    "hosts/remote-daemon-client.ts",
    // workspaces-ilu0, group B: handed the environment they read (the codex-home and native-resume reads are a later group).
    "kernel-boot.ts", "permission-drift-observer.ts", "restore-check-service.ts", "seat-restart-in-place.ts", "whoami-service.ts",
    // workspaces-ilu0, slice E: the Claude config directory is supplied by the composition root.
    "resume-metadata-refresher.ts", "provider/codex/codex-seat-home.ts", "provider/codex-auth-reader.ts",
    // workspaces-ilu0 codex group: host environment is supplied to each probe.
    "provider/codex/codex-daemon-support.ts", "provider/codex/codex-network-default.ts", "provider/codex/codex-profile-preflight.ts", "provider/codex-usage-reader.ts",
    // workspaces-ilu0, slice 5: the Slack secrets are resolved from the environment the caller hands in.
    "gateway/slack/secrets.ts", "gateway/slack/slack-subsystem.ts", "gateway/connections-projection.ts", "health/health-context.ts", "user-settings/settings-browser.ts",
    // workspaces-ilu0.1, slice D: Codex resume posture env is handed in from the composition root.
    "native-resume-probe.ts",
  ];
  it.each(SITES)("%s", (name) => { expect(reads(path.join(DOMAIN, name))).toBe(0); });

  // The positional census: every domain file with a process.env read, with its count. Now 0 across the whole domain tree (workspaces-ilu0.1).
  const READ_SITES: Record<string, number> = {};
  it("census: the exact set of domain files that read process.env, with the population printed", () => {
    const files = domainFiles(DOMAIN);
    const found: Record<string, number> = {};
    for (const f of files) {
      const n = reads(f);
      if (n > 0) found[path.relative(DOMAIN, f).split(path.sep).join("/")] = n;
    }
    const occurrences = Object.values(found).reduce((a: number, n: number) => a + n, 0);
    console.log(`domain-ambient-env census: ${String(files.length)} domain .ts files, ${String(Object.keys(found).length)} with a process.env read, ${String(occurrences)} occurrences`);
    const sorted = (r: Record<string, number>) => Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)));
    expect(sorted(found)).toEqual(sorted(READ_SITES));
    // positive control: the filter sees real reads and ignores comments even when READ_SITES is empty, and the tree is the whole domain.
    expect(countProcessEnvReads("const v = process.env.OPENRIG_YOLO;")).toBe(1);
    expect(countProcessEnvReads("// process.env.OPENRIG_YOLO\n/* process.env.OTHER */")).toBe(0);
    expect(files.length).toBeGreaterThan(200);
    expect(Object.keys(found).length).toBe(Object.keys(READ_SITES).length);
  });

  describe("workspaces-3q47: AST census positive and negative controls", () => {
    it("counts process.env property access", () => {
      expect(countProcessEnvReads("const v = process.env.OPENRIG_YOLO;")).toBe(1);
    });
    it("counts process?.env optional chaining", () => {
      expect(countProcessEnvReads("const v = process?.env?.OPENRIG_YOLO;")).toBe(1);
    });
    it('counts process["env"] and template-key element access', () => {
      expect(countProcessEnvReads('const v = process["env"].OPENRIG_YOLO;')).toBe(1);
      expect(countProcessEnvReads("const v = process?.['env']?.OPENRIG_YOLO;")).toBe(1);
      expect(countProcessEnvReads("const v = process[`env`].OPENRIG_YOLO;")).toBe(1);
    });
    it("counts destructuring env from process (declaration and assignment)", () => {
      expect(countProcessEnvReads("const { env } = process;")).toBe(1);
      expect(countProcessEnvReads("const { env: e } = process;")).toBe(1);
      expect(countProcessEnvReads('const { ["env"]: e } = process;')).toBe(1);
      expect(countProcessEnvReads("let env; ({ env } = process);")).toBe(1);
    });
    it('counts import { env } from "node:process" and "process"', () => {
      expect(countProcessEnvReads('import { env } from "node:process";')).toBe(1);
      expect(countProcessEnvReads('import { env as e } from "process";')).toBe(1);
      expect(countProcessEnvReads('import proc from "node:process"; const x = proc.env.FOO;')).toBe(1);
      expect(countProcessEnvReads('import * as proc from "node:process"; const x = proc["env"].FOO;')).toBe(1);
    });
    it("counts real process.env read even when surrounded by string literals containing /* and */", () => {
      expect(countProcessEnvReads('const a = "/*"; const v = process.env.OPENRIG_YOLO; const b = "*/";')).toBe(1);
    });
    it("ignores process.env mentions inside line and block comments (negative control)", () => {
      expect(countProcessEnvReads("// process.env.OPENRIG_YOLO\n/* process?.env; const { env } = process; */\nconst x = 1;")).toBe(0);
    });
    it("ignores process.env mentions inside string and template literals (negative control)", () => {
      expect(countProcessEnvReads('const a = "process.env.OPENRIG_YOLO";\nconst b = \'process["env"]\';\nconst c = `import { env } from "node:process"`;')).toBe(0);
    });
  });

  it("no named site imports the frozen-at-load OPENRIG_HOME constant", () => {
    // restore-check-service.ts names `${OPENRIG_HOME}/` in an authored-path rule and its messages (string text, not the constant).
    for (const name of SITES.filter((site) => site !== "restore-check-service.ts")) expect(code(path.join(DOMAIN, name)), name).not.toMatch(/\bOPENRIG_HOME\b\s*[,}]/);
  });
});

describe("the composition roots read each ambient switch once and hand it in", () => {
  /** The text of each argument list of `new <name>(...)` / `<name>(...)` in the file, and the text of every object literal property of that name inside it. */
  function argumentTexts(file: string, name: string): string[] {
    const source = ts.createSourceFile(file, readFileSync(path.resolve(import.meta.dirname, "../src", file), "utf8"), ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(source) === name) found.push((node.arguments ?? []).map((a) => a.getText(source)).join(", "));
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }
  it("startup.ts hands the wake-suspend override to the queue repository", () => {
    const calls = argumentTexts("startup.ts", "composeQueueRepositoryFromPorts");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("wakeSuspendOverride: process.env[WAKE_SUSPEND_OVERRIDE_ENV]");
  });
  it("startup.ts hands the process environment to the steering composer's option reader", () => {
    const calls = argumentTexts("startup.ts", "steeringOptsFromSettings");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/,\s*process\.env$/);
  });
  it("startup supplies the durable gateway adapters to the wire", () => {
    const wire = argumentTexts("startup.ts", "buildSlackGatewayWire");
    expect(wire).toHaveLength(1);
    expect(wire[0]).toContain("bufferFiles: nodeDispatchBufferFiles");
    expect(wire[0]).toContain("humanFiles: nodeHumanRegistryFiles");
    expect(wire[0]).toContain("stateFiles: nodeStateFs");
    const startup = code(path.resolve(import.meta.dirname, "../src/startup.ts"));
    expect(startup).toContain("gatewayPersistence: { audit: nodeConnectionAuditLog, humans: nodeHumanRegistryFiles, buffer: nodeDispatchBufferFiles, state: nodeStateFs }");
    for (const route of ["gatewayRoutes", "configRoutes"]) {
      const calls = argumentTexts("server.ts", route);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("persistence: deps.gatewayPersistence");
    }
  });
  it("startup.ts hands the process environment to the Slack gateway wire and to the human-readiness check", () => {
    const wire = argumentTexts("startup.ts", "buildSlackGatewayWire");
    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatch(/\benv:\s*process\.env\b/);
    const readiness = argumentTexts("startup.ts", "healthHumanReadiness");
    expect(readiness).toHaveLength(1);
    expect(readiness[0]).toMatch(/credentialFiles:\s*nodeCredentialFileReader,\s*env:\s*process\.env\b/);
  });
  it("the routes hand the process environment to the Gateway readiness query, connections projection and settings browser", () => {
    const projection = argumentTexts("routes/gateway.ts", "connectionsProjection");
    expect(projection).toHaveLength(1);
    expect(projection[0]).toMatch(/^audit,\s*humans,\s*nodeCredentialFileReader,\s*nodeSlackConfigFiles,\s*process\.env,/);
    const readiness = argumentTexts("routes/gateway.ts", "makeHumanReadinessQuery");
    expect(readiness).toHaveLength(1);
    expect(readiness[0]).toMatch(/credentialFiles:\s*nodeCredentialFileReader,\s*env:\s*process\.env\b/);
    const browser = argumentTexts("routes/config.ts", "settingsBrowser");
    expect(browser).toHaveLength(1);
    expect(browser[0]).toMatch(/^opts\.persistence\?\.audit \?\? nodeConnectionAuditLog,\s*opts\.persistence\?\.humans \?\? nodeHumanRegistryFiles,\s*nodeCredentialFileReader,\s*nodeSlackConfigFiles,\s*process\.env,/);
  });
  it("startup.ts hands the fixtures switch to the view projector", () => {
    // Since workspaces-pocg.9.59 startup composes the projector at the adapter edge (composeViewProjector), which forwards opts.
    const calls = argumentTexts("startup.ts", "composeViewProjector");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('includeFixtures: process.env["OPENRIG_VIEW_INCLUDE_FIXTURES"] === "1"');
  });
  it("startup.ts hands the OpenRig home and the step-advance hold to the workflow runtime", () => {
    // Since workspaces-pocg.9.52 startup composes the runtime at the adapter edge (composeWorkflowRuntime), which forwards these deps.
    const calls = argumentTexts("startup.ts", "composeWorkflowRuntime");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("ambient: { openrigHome: process.env[\"OPENRIG_HOME\"]");
    expect(calls[0]).toContain("txnHoldMs: Number(process.env[\"OPENRIG_TEST_WF_TXN_HOLD_MS\"] ?? 0)");
  });
  it("startup.ts hands the process environment to the kernel boot, the permission-drift observer, the whoami service and the seat inventory", () => {
    for (const name of ["bootKernelIfNeeded", "PermissionDriftObserver", "WhoamiService", "SeatInventoryService"]) {
      const calls = argumentTexts("startup.ts", name);
      expect(calls, name).toHaveLength(1);
      expect(calls[0], name).toContain("env: process.env");
    }
  });
  it("server.ts hands the process environment to its fallback permission-drift observer", () => {
    const calls = argumentTexts("server.ts", "PermissionDriftObserver");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("env: process.env");
  });
  it("the restore-check route hands the process environment to the service, and the startup routes to the runtime probe", () => {
    const text = (f: string) => readFileSync(path.resolve(import.meta.dirname, "../src", f), "utf8");
    expect(text("adapters/restore-check-composition.ts")).toMatch(/const serviceDeps: RestoreCheckDeps = \{\s*host,\s*env: process\.env,/);
    const probes = argumentTexts("routes/startup.ts", "defaultProbeRuntimes");
    expect(probes).toHaveLength(4);
    for (const call of probes) expect(call).toContain("process.env");
  });
  it("the node settings adapter hands the process environment to the settings store", () => {
    const calls = argumentTexts("adapters/node-settings-file.ts", "SettingsStore");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("process.env");
  });
  it("the wake tick in index.ts hands the override to the ladder on every tick", () => {
    const text = readFileSync(path.resolve(import.meta.dirname, "../src/index.ts"), "utf8");
    expect(text).toContain("wakeSuspendOverride: process.env[WAKE_SUSPEND_OVERRIDE_ENV]");
  });
});

describe("workspaces-ilu0.1: Codex resume commands and SeatInventoryService ignore ambient OPENRIG_YOLO and honor injected env", () => {
  it("buildCodexResumeCore and buildNativeResumeCommand ignore ambient OPENRIG_YOLO and honor explicit env", () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    expect(buildCodexResumeCore("tok-1", null, false)).toBe("codex -s workspace-write resume 'tok-1'");
    expect(buildNativeResumeCommand("codex", "tok-1")).toBe("codex -s workspace-write resume 'tok-1'");

    const explicitCore = buildCodexResumeCore("tok-1", null, false, undefined, undefined, undefined, undefined, undefined, undefined, { OPENRIG_YOLO: "1" });
    expect(explicitCore).toBe("codex -s danger-full-access -a never resume 'tok-1'");
    const explicitNative = buildNativeResumeCommand("codex", "tok-1", null, null, undefined, null, { OPENRIG_YOLO: "1" });
    expect(explicitNative).toBe("codex -s danger-full-access -a never resume 'tok-1'");
  });

  it("SeatInventoryService threads its injected env into ofRig().resumeCommand and detail().recoveryGuidance without leaking ambient process.env", () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      db.exec(`
        INSERT INTO rigs (id, name, created_at, updated_at) VALUES ('rig-1', 'demo', '2020-01-01 00:00:00', '2020-01-01 00:00:00');
        INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, created_at)
          VALUES ('n1', 'rig-1', 'dev.one', 'worker', 'codex', '/project', '2020-01-01 00:00:01'),
                 ('n2', 'rig-1', 'dev.two', 'worker', 'codex', '/project', '2020-01-01 00:00:02');
        INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at, resume_token)
          VALUES ('s1', 'n1', 'dev-one@demo', 'running', 'ready', '2020-01-01 00:00:03', 'tok-1'),
                 ('s2', 'n2', 'dev-two@demo', 'running', 'ready', '2020-01-01 00:00:04', NULL);
      `);
      const facts = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
      const clean = new SeatInventoryService({ attachCommand: seatAttachCommand, facts, env: {} });
      const yolo = new SeatInventoryService({ attachCommand: seatAttachCommand, facts, env: { OPENRIG_YOLO: "1" } });

      const cleanRig = clean.ofRig(rigId("rig-1"));
      const yoloRig = yolo.ofRig(rigId("rig-1"));
      expect(cleanRig.find((n) => n.nodeId === "n1")?.resumeCommand).toBe("codex -s workspace-write resume 'tok-1'");
      expect(yoloRig.find((n) => n.nodeId === "n1")?.resumeCommand).toBe("codex -s danger-full-access -a never resume 'tok-1'");

      const cleanWithTok = clean.detail(rigId("rig-1"), logicalId("dev.one"));
      const yoloWithTok = yolo.detail(rigId("rig-1"), logicalId("dev.one"));
      expect(cleanWithTok?.recoveryGuidance?.commands[0]).toBe("codex -s workspace-write resume 'tok-1'");
      expect(yoloWithTok?.recoveryGuidance?.commands[0]).toBe("codex -s danger-full-access -a never resume 'tok-1'");

      const cleanLast = clean.detail(rigId("rig-1"), logicalId("dev.two"));
      const yoloLast = yolo.detail(rigId("rig-1"), logicalId("dev.two"));
      expect(cleanLast?.recoveryGuidance?.commands).toContain("codex -s workspace-write resume --last");
      expect(yoloLast?.recoveryGuidance?.commands).toContain("codex -s danger-full-access -a never resume --last");
    } finally {
      db.close();
    }
  });

  function seedInventoryDb() {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.exec(`
      INSERT INTO rigs (id, name, created_at, updated_at)
        VALUES ('rig-1', 'demo', '2020-01-01 00:00:00', '2020-01-01 00:00:00'),
               ('rig-2', 'other', '2020-01-01 00:00:00', '2020-01-01 00:00:00');
      INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, created_at)
        VALUES ('n1', 'rig-1', 'dev.one', 'worker', 'codex', '/project', '2020-01-01 00:00:01'),
               ('n2', 'rig-2', 'dev.two', 'worker', 'codex', '/project', '2020-01-01 00:00:02');
      INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at, resume_token)
        VALUES ('s1', 'n1', 'dev-one@demo', 'running', 'ready', '2020-01-01 00:00:03', 'tok-1'),
               ('s2', 'n2', 'dev-two@other', 'running', 'ready', '2020-01-01 00:00:04', 'tok-2');
    `);
    return db;
  }

  it("workspaces-3q47: SeatInventoryService.ofAllRigs() threads injected env through inventoryByRig without leaking ambient process.env", () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    const db = seedInventoryDb();
    try {
      const facts = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
      const clean = new SeatInventoryService({ attachCommand: seatAttachCommand, facts, env: {} });
      const yolo = new SeatInventoryService({ attachCommand: seatAttachCommand, facts, env: { OPENRIG_YOLO: "1" } });

      expect(clean.ofAllRigs().get("rig-1")?.find((n) => n.nodeId === "n1")?.resumeCommand).toBe("codex -s workspace-write resume 'tok-1'");
      expect(yolo.ofAllRigs().get("rig-1")?.find((n) => n.nodeId === "n1")?.resumeCommand).toBe("codex -s danger-full-access -a never resume 'tok-1'");
      expect(clean.ofAllRigs().get("rig-2")?.find((n) => n.nodeId === "n2")?.resumeCommand).toBe("codex -s workspace-write resume 'tok-2'");
      expect(yolo.ofAllRigs().get("rig-2")?.find((n) => n.nodeId === "n2")?.resumeCommand).toBe("codex -s danger-full-access -a never resume 'tok-2'");
    } finally {
      db.close();
    }
  });

  it("workspaces-3q47: SeatInventoryService.ofRigs() threads injected env through inventoryByRig without leaking ambient process.env", () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    const db = seedInventoryDb();
    try {
      const facts = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
      const clean = new SeatInventoryService({ attachCommand: seatAttachCommand, facts, env: {} });
      const yolo = new SeatInventoryService({ attachCommand: seatAttachCommand, facts, env: { OPENRIG_YOLO: "1" } });

      const rigSet = new Set(["rig-1"]);
      expect(clean.ofRigs(rigSet).get("rig-1")?.find((n) => n.nodeId === "n1")?.resumeCommand).toBe("codex -s workspace-write resume 'tok-1'");
      expect(yolo.ofRigs(rigSet).get("rig-1")?.find((n) => n.nodeId === "n1")?.resumeCommand).toBe("codex -s danger-full-access -a never resume 'tok-1'");
    } finally {
      db.close();
    }
  });
});
