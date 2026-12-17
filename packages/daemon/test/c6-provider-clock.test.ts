// workspaces-43k2.76 C6 (HEX-005 residual — provider usage and auth):
// 1. Fake-clock tests for the 2 F106 no-seam sites:
//    - codex/codex-seat-home.ts moveAsideUnique (Clock from domain/time-values.ts)
//    - provider-service-impl.ts ProviderServiceImpl.refreshClaudeHomeLogins (Clock from domain/time-values.ts)
// 2. TypeScript AST census over all 9 C6 files asserting 0 ambient clock/process reads & 0 hidden defaults,
//    plus positive controls catching re-added `= () => new Date()` and `Date.now()`.
// 3. TypeScript AST wiring verification for C6's startup.ts and routes/provider.ts composition roots.

import { readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { nodeCodexAuthFiles } from "../src/adapters/node-provider-files.js";
import { sqliteProviderSeatClaudeHome } from "../src/adapters/sqlite-provider-seat-homes.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { ensureCodexSeatHome } from "../src/domain/provider/codex/codex-seat-home.js";
import { collectFourBlockReadModel } from "../src/domain/provider/provider-collect.js";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";
import { CodexUsageWindows } from "../src/domain/provider/codex-usage-windows.js";
import { ClaudeUsageWindows } from "../src/domain/provider/claude-usage-windows.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { createFullTestDb } from "./helpers/test-app.js";

const DAEMON_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const C6_FILES: readonly string[] = [
  "src/domain/provider/codex/codex-seat-home.ts",
  "src/domain/provider/provider-collect.ts",
  "src/domain/provider/provider-service-impl.ts",
  "src/domain/provider/claude-auth-status-reader.ts",
  "src/domain/provider/claude-usage-reader.ts",
  "src/domain/provider/claude-usage-windows.ts",
  "src/domain/provider/codex-limit-banner.ts",
  "src/domain/provider/codex-usage-reader.ts",
  "src/domain/provider/usage-across-hosts.ts",
  "src/domain/provider/usage-windows.ts",
];

interface AmbientHit {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
  readonly text: string;
}

function isDateIdentifier(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === "Date") return true;
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "Date") {
    return ts.isIdentifier(expr.expression) && ["globalThis", "global", "self", "window"].includes(expr.expression.text);
  }
  return false;
}

function scanAmbientClockAndProcess(file: string, source: string): AmbientHit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: AmbientHit[] = [];
  const push = (node: ts.Node, kind: string): void => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push({ file, line: line + 1, kind, text: node.getText(sf) });
  };
  const visit = (node: ts.Node): void => {
    // Zero-arg new Date() reads the host wall clock.
    if (ts.isNewExpression(node) && isDateIdentifier(node.expression) && (!node.arguments || node.arguments.length === 0)) {
      push(node, "ambient-new-date");
    }
    // Zero-arg Date() call reads the host wall clock.
    if (ts.isCallExpression(node) && isDateIdentifier(node.expression) && node.arguments.length === 0) {
      push(node, "ambient-date-call");
    }
    // Date.now / Date["now"] reads the host wall clock.
    if (ts.isPropertyAccessExpression(node) && isDateIdentifier(node.expression) && node.name.text === "now") {
      push(node, "ambient-date-now");
    }
    if (
      ts.isElementAccessExpression(node)
      && isDateIdentifier(node.expression)
      && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === "now"
    ) {
      push(node, "ambient-date-now");
    }
    // process.pid / process.stderr / process.stdout / process.env
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "process") {
      if (["pid", "stderr", "stdout", "env"].includes(node.name.text)) {
        push(node, `ambient-process-${node.name.text}`);
      }
    }
    // performance.now
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "performance" && node.name.text === "now") {
      push(node, "ambient-performance-now");
    }
    // Hidden clock defaults & raw clock callbacks: optional `now?` or `clock?`,
    // default parameter initializer on `now` / `clock`, or raw function-typed `now: () => ...`.
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && (node.name.text === "now" || node.name.text === "clock")) {
      if (node.initializer) push(node, "hidden-clock-default-param");
      if (node.questionToken) push(node, "optional-clock-param");
      if (node.type && ts.isFunctionTypeNode(node.type)) push(node, "raw-clock-callback-param");
    }
    if (ts.isPropertySignature(node) && ts.isIdentifier(node.name) && (node.name.text === "now" || node.name.text === "clock")) {
      if (node.questionToken) push(node, "optional-clock-property");
      if (node.type && ts.isFunctionTypeNode(node.type)) push(node, "raw-clock-callback-property");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function formatHit(hit: AmbientHit): string {
  return `${hit.file}:${String(hit.line)} [${hit.kind}] ${hit.text}`;
}

function callNodes(sf: ts.SourceFile, calleeName: string): (ts.NewExpression | ts.CallExpression)[] {
  const found: (ts.NewExpression | ts.CallExpression)[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(sf) === calleeName) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function topLevelPropValueText(arg: ts.Expression | undefined, sf: ts.SourceFile, propName: string): string | null {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return null;
  for (const prop of arg.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === propName) {
      return prop.initializer.getText(sf);
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name.text;
    }
  }
  return null;
}

describe("43k2.76 C6: F106 fake-clock tests for no-seam provider sites", () => {
  const temps: string[] = [];

  afterEach(async () => {
    for (const dir of temps.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("F106 site 1: codex-seat-home moveAsideUnique stamps the moved-aside filename from the injected Clock, not Date.now()", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "c6-codex-seat-home-"));
    temps.push(tmp);
    const openrigHome = path.join(tmp, ".openrig");
    const shared = path.join(tmp, ".codex");
    await fs.mkdir(shared, { recursive: true });
    await fs.writeFile(path.join(shared, "auth.json"), "{}", { mode: 0o600 });
    await fs.writeFile(path.join(shared, "config.toml"), "");
    await fs.writeFile(path.join(shared, "work.config.toml"), 'approval_policy = "never"\n');

    const seat = mintSessionName("c6-seat@r");
    let currentInstant = parseInstant("2025-01-02T03:04:05.678Z");
    const clock: Clock = { now: () => currentInstant };

    // First launch copies the clean profile into the seat home.
    const first = await ensureCodexSeatHome(seat, {
      host: fixedHostEnvironment(),
      openrigHome,
      sharedCodexHome: shared,
      log: () => undefined,
      credentialFiles: TMP_CREDENTIAL_FILES,
      fs: nodeCodexSeatHomeFs,
      clock,
    });
    expect(first.copiedProfiles).toEqual(["work.config.toml"]);

    // Plant a foreign seat identity var into the seat copy so ensureCodexSeatHome calls moveAsideUnique.
    await fs.writeFile(path.join(first.path, "work.config.toml"), 'OPENRIG_NODE_ID = "foreign-seat"\n', { mode: 0o600 });

    const second = await ensureCodexSeatHome(seat, {
      host: fixedHostEnvironment(),
      openrigHome,
      sharedCodexHome: shared,
      log: () => undefined,
      credentialFiles: TMP_CREDENTIAL_FILES,
      fs: nodeCodexSeatHomeFs,
      clock,
    });
    expect(second.refusedProfiles).toEqual(["work.config.toml"]);
    const firstStamp = String(Date.parse("2025-01-02T03:04:05.678Z"));
    const entriesAfterFirstMove = await fs.readdir(first.path);
    expect(entriesAfterFirstMove).toContain(`work.config.toml.refused-openrig-identity-${firstStamp}-0`);

    // Advance the fake clock and trigger moveAsideUnique again to prove each call reads Clock.now().
    currentInstant = parseInstant("2025-01-02T03:05:06.789Z");
    await fs.writeFile(path.join(first.path, "work.config.toml"), 'OPENRIG_NODE_ID = "foreign-seat-2"\n', { mode: 0o600 });
    await ensureCodexSeatHome(seat, {
      host: fixedHostEnvironment(),
      openrigHome,
      sharedCodexHome: shared,
      log: () => undefined,
      credentialFiles: TMP_CREDENTIAL_FILES,
      fs: nodeCodexSeatHomeFs,
      clock,
    });
    const secondStamp = String(Date.parse("2025-01-02T03:05:06.789Z"));
    const entriesAfterSecondMove = await fs.readdir(first.path);
    expect(entriesAfterSecondMove).toContain(`work.config.toml.refused-openrig-identity-${secondStamp}-0`);
  });

  it("F106 site 2: ProviderServiceImpl.refreshClaudeHomeLogins stamps failed read catches from the injected Clock, not new Date()", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "c6-provider-service-"));
    temps.push(tmp);
    const codexHome = path.join(tmp, ".codex");
    const seatClaudeDir = path.join(tmp, "seat-claude-home");
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(seatClaudeDir, { recursive: true });

    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = rigRepo.createRig("rig-c6");
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const session = mintSessionName("claude-seat@rig-c6");
      const node = rigRepo.addNode(rig.id, mintLogicalId("claude.seat"), {
        runtime: "claude-code",
        cwd: tmp,
        claudeConfigDir: seatClaudeDir,
      });
      forceSessionStatus(registry, registry.registerSession(node.id, session).id, "running");

      let currentInstant = parseInstant("2025-02-03T04:05:06.789Z");
      const clock: Clock = { now: () => currentInstant };

      const codexWindows = new CodexUsageWindows({
        read: () => Promise.resolve({ ok: false, at: clock.now(), reason: "binary_not_found", detail: "not used" }),
        clock,
      });
      const claudeWindows = new ClaudeUsageWindows({
        readIdentity: () => Promise.resolve({
          ok: true,
          observedAt: clock.now(),
          auth: { loggedIn: true, authMethod: "claude.ai", email: "daemon@example.test", orgId: "org-1", orgName: "Org", subscriptionType: "max" },
        }),
        listSamples: () => [],
        clock,
      });

      const svc = new ProviderServiceImpl({
        codexAuthFiles: nodeCodexAuthFiles,
        host: fixedHostEnvironment({ homeDir: tmp }),
        seatClaudeHome: sqliteProviderSeatClaudeHome(db),
        inventory: inventoryOver(db),
        listRigs: () => [{ id: rig.id }],
        env: { CODEX_HOME: codexHome, HOME: tmp },
        clock,
        usageWindows: {
          enabled: () => true,
          windows: codexWindows,
          claude: claudeWindows,
        },
        readClaudeHomeIdentity: () => Promise.reject(new Error("claude auth status crashed")),
      });

      await svc.refreshUsage("claude");
      const model = await svc.getReadModel();
      const seatAccount = model.seatAccounts?.find((s) => s.seatSession === session);
      expect(seatAccount?.configured).toEqual({
        source: "seat_home",
        home: seatClaudeDir,
        homeNote: "this seat's own Claude config dir (claude_config_dir / rig seat set-claude-home): its own login, not the daemon's",
        login: {
          at: "2025-02-03T04:05:06.789Z",
          outcome: "failed",
          reason: "auth_status_failed",
          detail: "claude auth status crashed",
        },
      });

      // Advance the fake clock and refresh again to verify dynamic reads of Clock.now().
      currentInstant = parseInstant("2025-02-03T04:06:07.890Z");
      await svc.refreshUsage("claude");
      const model2 = await svc.getReadModel();
      const seatAccount2 = model2.seatAccounts?.find((s) => s.seatSession === session);
      expect(seatAccount2?.configured).toMatchObject({
        source: "seat_home",
        login: { at: "2025-02-03T04:06:07.890Z", outcome: "failed", reason: "auth_status_failed" },
      });
    } finally {
      db.close();
    }
  });

  it("R98 F1: collectFourBlockReadModel takes asOf: Instant and ProviderServiceImpl.getReadModel reads Clock once per snapshot", async () => {
    const fixedAsOf = parseInstant("2025-03-04T05:06:07.890Z");
    const direct = collectFourBlockReadModel({
      readCodexAuth: () => ({ profiles: ["work"], seats: [] }),
      listSeats: () => [],
      asOf: fixedAsOf,
    });
    expect(direct.accounts).toEqual([
      { accountId: "work", label: "work", provider: "codex", authState: "unknown", profileRef: "work", asOf: fixedAsOf },
    ]);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "c6-r98-f1-"));
    temps.push(tmp);
    const codexHome = path.join(tmp, ".codex");
    await fs.mkdir(codexHome, { recursive: true });
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = rigRepo.createRig("rig-c6-r98");
      let reads = 0;
      const instants = [parseInstant("2025-03-04T05:06:07.890Z"), parseInstant("2025-03-04T05:07:08.901Z")];
      const clock: Clock = {
        now: () => {
          const picked = instants[Math.min(reads, instants.length - 1)] ?? fixedAsOf;
          reads++;
          return picked;
        },
      };
      const svc = new ProviderServiceImpl({
        codexAuthFiles: nodeCodexAuthFiles,
        host: fixedHostEnvironment({ homeDir: tmp }),
        seatClaudeHome: sqliteProviderSeatClaudeHome(db),
        inventory: inventoryOver(db),
        listRigs: () => [{ id: rig.id }],
        env: { CODEX_HOME: codexHome, HOME: tmp },
        clock,
      });
      await svc.getReadModel();
      expect(reads).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("43k2.76 C6: TypeScript AST census over all 10 C6 provider domain files", () => {
  it("positive control: catches re-added `= () => new Date()`, `Date.now()`, `?? (() => new Date())`, optional `now?`, and `process.pid`/`process.stderr`", () => {
    const synthetic = [
      "export interface Opts { now?: () => string; clock?: Clock }",
      "export function a(now: () => string = () => new Date().toISOString()) { return now(); }",
      "export function b() { return Date.now(); }",
      "export function c(opts: Opts) { const fn = opts.now ?? (() => new Date().toISOString()); return fn(); }",
      "export function d() { process.stderr.write(String(process.pid)); }",
    ].join("\n");

    const hits = scanAmbientClockAndProcess("synthetic.ts", synthetic).map(formatHit);
    expect(hits).toEqual([
      "synthetic.ts:1 [optional-clock-property] now?: () => string;",
      "synthetic.ts:1 [raw-clock-callback-property] now?: () => string;",
      "synthetic.ts:1 [optional-clock-property] clock?: Clock",
      "synthetic.ts:2 [hidden-clock-default-param] now: () => string = () => new Date().toISOString()",
      "synthetic.ts:2 [raw-clock-callback-param] now: () => string = () => new Date().toISOString()",
      "synthetic.ts:2 [ambient-new-date] new Date()",
      "synthetic.ts:3 [ambient-date-now] Date.now",
      "synthetic.ts:4 [ambient-new-date] new Date()",
      "synthetic.ts:5 [ambient-process-stderr] process.stderr",
      "synthetic.ts:5 [ambient-process-pid] process.pid",
    ]);

    const clean = [
      "// Date.now() and new Date() in a comment must not count",
      'export const note = "= () => new Date().toISOString()";',
      "export function parseEpoch(ms: number) { return new Date(ms).toISOString(); }",
      "export function pure(clock: { now(): string }) { return Date.parse(clock.now()); }",
    ].join("\n");
    expect(scanAmbientClockAndProcess("clean.ts", clean)).toEqual([]);
  });

  it("holds 0 ambient clock/process calls and 0 hidden clock defaults across all 10 C6 files", () => {
    expect(C6_FILES).toHaveLength(10);
    const allHits = C6_FILES.flatMap((rel) =>
      scanAmbientClockAndProcess(rel, readFileSync(path.join(DAEMON_ROOT, rel), "utf8")));
    expect(allHits.map(formatHit)).toEqual([]);
  });
});

describe("43k2.76 C6: composition root AST wiring in startup.ts and routes/provider.ts", () => {
  it("wires systemClock explicitly at every C6 instantiation in src/startup.ts", () => {
    const startupText = readFileSync(path.join(DAEMON_ROOT, "src/startup.ts"), "utf8");
    const sf = ts.createSourceFile("src/startup.ts", startupText, ts.ScriptTarget.Latest, true);

    expect(startupText).toMatch(/import\s*\{[^}]*\bsystemClock\b[^}]*\}\s*from\s*["']\.\/adapters\/system-clock\.js["']/);

    const providerServiceCalls = callNodes(sf, "ProviderServiceImpl");
    expect(providerServiceCalls).toHaveLength(1);
    expect(topLevelPropValueText(providerServiceCalls[0]?.arguments?.[0], sf, "clock")).toBe("systemClock");

    const claudeSignalCalls = callNodes(sf, "collectClaudeSignalsFromProviderUsageDirectory");
    expect(claudeSignalCalls).toHaveLength(2);
    for (const call of claudeSignalCalls) {
      expect(call.arguments?.[2]?.getText(sf)).toBe("systemClock");
    }

    const codexWindowsCalls = callNodes(sf, "CodexUsageWindows");
    expect(codexWindowsCalls).toHaveLength(1);
    expect(topLevelPropValueText(codexWindowsCalls[0]?.arguments?.[0], sf, "clock")).toBe("systemClock");

    const codexReaderCalls = callNodes(sf, "codexUsageReader");
    expect(codexReaderCalls).toHaveLength(1);
    expect(topLevelPropValueText(codexReaderCalls[0]?.arguments?.[1], sf, "clock")).toBe("systemClock");

    const claudeWindowsCalls = callNodes(sf, "ClaudeUsageWindows");
    expect(claudeWindowsCalls).toHaveLength(1);
    expect(topLevelPropValueText(claudeWindowsCalls[0]?.arguments?.[0], sf, "clock")).toBe("systemClock");

    const claudeAuthCalls = callNodes(sf, "claudeAuthStatusReader");
    expect(claudeAuthCalls).toHaveLength(2);
    for (const call of claudeAuthCalls) {
      expect(topLevelPropValueText(call.arguments?.[3], sf, "clock")).toBe("systemClock");
    }

    const bannerCalls = callNodes(sf, "recordCodexLimitBanner");
    expect(bannerCalls).toHaveLength(1);
    expect(topLevelPropValueText(bannerCalls[0]?.arguments?.[0], sf, "clock")).toMatch(/^\{\s*now:\s*\(\)\s*=>\s*instantOf\(observedAt\)\s*\}$/);
  });

  it("wires systemClock explicitly for UsageRefreshLegs and readUsageAcrossHosts in src/routes/provider.ts", () => {
    const routeText = readFileSync(path.join(DAEMON_ROOT, "src/routes/provider.ts"), "utf8");
    const sf = ts.createSourceFile("src/routes/provider.ts", routeText, ts.ScriptTarget.Latest, true);

    expect(routeText).toMatch(/import\s*\{[^}]*\bsystemClock\b[^}]*\}\s*from\s*["']\.\.\/adapters\/system-clock\.js["']/);

    const legsCalls = callNodes(sf, "UsageRefreshLegs");
    expect(legsCalls).toHaveLength(1);
    expect(topLevelPropValueText(legsCalls[0]?.arguments?.[0], sf, "clock")).toBe("clock");

    const readCalls = callNodes(sf, "readUsageAcrossHosts");
    expect(readCalls).toHaveLength(2);

    // No ambient new Date() / Date.now() left in routes/provider.ts either.
    const routeAmbient = scanAmbientClockAndProcess("src/routes/provider.ts", routeText)
      .filter((h) => h.kind.startsWith("ambient-"));
    expect(routeAmbient.map(formatHit)).toEqual([]);
  });
});
