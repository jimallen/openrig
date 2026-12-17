// workspaces-43k2.76.12 (C11): HEX-005 residual — small single-file contexts.
//
// Proves that all 9 C11 domain files (11 sites: 8 F110 no-seam + 3 dropped-default)
// read time exclusively through the shared Clock (escaping wall time) or
// MonotonicClock (elapsed / TTL / rate-limit window) port, with zero ambient
// clock calls, zero hidden defaults, zero raw clock callbacks, and explicit
// composition-root wiring in startup.ts, routes, and adapters.

import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ts from "typescript";
import YAML from "yaml";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";
import { ModelDivergenceMonitor, type PinnedSeat } from "../src/domain/model-divergence/model-divergence-monitor.js";
import { readSliceReadiness, recordJudgment } from "../src/domain/proof/judgments.js";
import { nodeProofFs } from "../src/adapters/node-proof-fs.js";
import { ScopeApproveService } from "../src/domain/scope/scope-approve.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { SliceIndexer, type SliceIndexerFiles } from "../src/domain/slices/slice-indexer.js";
import { settingsBrowser } from "../src/domain/user-settings/settings-browser.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { readNodeSettingsSourceFile } from "../src/adapters/node-settings-source-file.js";
import { nodeConnectionAuditLog } from "../src/adapters/node-connection-audit-log.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { nodeCredentialFileReader } from "../src/adapters/node-credential-file-reader.js";
import { nodeSlackConfigFiles } from "../src/adapters/node-slack-config-files.js";
import { runWorkspaceDoctor } from "../src/domain/workspace/workspace-doctor.js";
import { PreviewRateLimiter } from "../src/domain/preview/preview-rate-limiter.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { RigModeStore, type RigModeBindingStore } from "../src/domain/rig-mode/rig-mode-store.js";
import type { OperatorContextModeBinding } from "../src/domain/rig-mode/rig-mode-types.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

const DAEMON_ROOT = path.resolve(import.meta.dirname, "..");

const FIXED_ISO = "2026-06-15T12:34:56.789Z";
const FIXED_INSTANT = parseInstant(FIXED_ISO);
const fakeWallClock: Clock = { now: () => FIXED_INSTANT };

const C11_DOMAIN_FILES = [
  "src/domain/model-divergence/model-divergence-monitor.ts",
  "src/domain/proof/judgments.ts",
  "src/domain/scope/scope-approve.ts",
  "src/domain/slices/slice-indexer.ts",
  "src/domain/user-settings/settings-browser.ts",
  "src/domain/workspace/workspace-doctor.ts",
  "src/domain/preview/preview-rate-limiter.ts",
  "src/domain/review/gather.ts",
  "src/domain/rig-mode/rig-mode-store.ts",
] as const;

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Helpers for SliceIndexer fake-clock tests (sites 4, 5, 6)
// ---------------------------------------------------------------------------

function makeInMemorySliceFiles(initial: { missionStatus: string; sliceTitle: string }): {
  files: SliceIndexerFiles;
  state: { missionStatus: string; sliceTitle: string };
} {
  const state = { ...initial };
  const root = "/virtual/missions";
  const missionDir = path.join(root, "m1");
  const slicesDir = path.join(missionDir, "slices");
  const sliceDir = path.join(slicesDir, "01-alpha");
  const missionSpec = path.join(missionDir, "SPEC.md");
  const sliceSpec = path.join(sliceDir, "SPEC.md");

  const dirs = new Set([root, missionDir, slicesDir, sliceDir]);
  const files: SliceIndexerFiles = {
    exists: (p) => dirs.has(p) || p === missionSpec || p === sliceSpec,
    isDirectory: (p) => dirs.has(p),
    statMtimeMs: () => 1_700_000_000_000,
    readText: (p) => {
      if (p === missionSpec) return `---\nstatus: ${state.missionStatus}\n---\n# Mission 1\n`;
      if (p === sliceSpec) return `---\ntitle: ${state.sliceTitle}\nstatus: active\n---\n# ${state.sliceTitle}\n`;
      throw new Error(`unexpected readText: ${p}`);
    },
    listEntries: (p) => {
      if (p === root) return [{ name: "m1", isDirectory: true, isFile: false }];
      if (p === missionDir) {
        return [
          { name: "SPEC.md", isDirectory: false, isFile: true },
          { name: "slices", isDirectory: true, isFile: false },
        ];
      }
      if (p === slicesDir) return [{ name: "01-alpha", isDirectory: true, isFile: false }];
      if (p === sliceDir) return [{ name: "SPEC.md", isDirectory: false, isFile: true }];
      return [];
    },
    listNames: (p) => files.listEntries(p).map((e) => e.name),
  };
  return { files, state };
}

const EMPTY_QUEUE_ITEMS = {
  sliceMemberCreatedTimes: () => [],
  sliceMemberLatestUpdate: () => null,
  sliceMembershipShape: () => ({ tablePresent: false, tagsPresent: false }),
  sliceTaggedMembership: () => [],
  sliceFallbackMembership: () => [],
};

// ---------------------------------------------------------------------------
// 1. Fake-clock behavioral proofs for all 8 F110 no-seam sites + 3 dropped-default sites
// ---------------------------------------------------------------------------

describe("C11 fake-clock behavioral proofs (8 F110 no-seam sites)", () => {
  it("Site 1 — ModelDivergenceMonitor.proclaim stamps detectedAt from injected Clock", async () => {
    const seat: PinnedSeat = {
      nodeId: mintNodeId("n1"),
      sessionName: mintSessionName("dev@r"),
      rigId: mintRigId("rig-1"),
      rigName: "r",
      runtime: "codex",
      pinnedModel: "gpt-5.1-codex-mini",
      generation: "gen-1",
    };
    const recorded: { detectedAt: string }[] = [];
    const monitor = new ModelDivergenceMonitor({
      listPinnedSeats: () => [seat],
      readEffectiveModel: () => ({ ok: true, model: "gpt-5.4-mini" }),
      sendToSession: () => Promise.resolve({ ok: true }),
      resolveOrchSeats: () => ["orch-lead@r"],
      resolveOperatorSeat: () => "operator@kernel",
      resolveOversightSeat: () => null,
      recordProclamation: (p) => { recorded.push(p); },
      warn: () => { return; },
      clock: fakeWallClock,
    });

    const fired = await monitor.checkOnce();
    expect(fired).toHaveLength(1);
    expect(must(fired[0]).detectedAt).toBe(FIXED_ISO);
    expect(must(recorded[0]).detectedAt).toBe(FIXED_ISO);
  });

  it("Site 2 — recordJudgment stamps judgment.at from injected Clock", () => {
    const root = makeTempDir("c11-proof-");
    const missions = path.join(root, "missions");
    const sliceDir = path.join(missions, "trial", "slices", "01-alpha");
    fs.mkdirSync(path.join(sliceDir, "proof"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "project.yaml"),
      YAML.stringify({ kind: "project", metadata: { id: "trial" }, proofPolicy: { judges: ["judge@trial"] }, missions: { root: "missions" } }),
    );
    fs.writeFileSync(
      path.join(sliceDir, "SPEC.md"),
      "---\nid: 01-alpha\nstatus: done\n---\n# 01-alpha\n\n## Proof contract\n- [x] Prove alpha.\n",
    );
    fs.writeFileSync(path.join(sliceDir, "proof", "evidence.md"), "Observed proof.\n");

    const item = must(readSliceReadiness(sliceDir, nodeProofFs).items[0]);
    const res = recordJudgment(
      missions,
      {
        scope: "trial/slices/01-alpha",
        item: item.id,
        verdict: "accept",
        reason: "Verified with fake clock",
        evidence: ["proof/evidence.md"],
        expectedRevision: item.revision,
        expectedPrevious: null,
      },
      "judge@trial",
      "transport:v1",
      undefined,
      nodeProofFs,
      fakeWallClock,
    );

    expect(res.judgment.at).toBe(FIXED_ISO);
  });

  it("Site 3 — ScopeApproveService.approve stamps approvedAt from injected Clock", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, queueItemsSchema, missionControlActionsSchema]);
      const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
      const missionsRoot = makeTempDir("c11-scope-approve-");
      const sliceDir = path.join(missionsRoot, "release-x", "slices", "01-alpha");
      fs.mkdirSync(sliceDir, { recursive: true });
      const specPath = path.join(sliceDir, "SPEC.md");
      fs.writeFileSync(specPath, "---\nid: OPR.X.01\nstatus: building\n---\n\n# Alpha\n");

      const service = new ScopeApproveService({
        missionsRoot: () => missionsRoot,
        actionLog,
        fileIo: createNodeFileIo(),
        clock: fakeWallClock,
      });

      const result = service.approve({
        scopeTier: "slice",
        scopePath: "release-x/slices/01-alpha",
        approvalScope: "delivery",
        actorSession: "human-review@kernel",
      });

      expect(result.approvedAt).toBe(FIXED_ISO);
      expect(fs.readFileSync(specPath, "utf8")).toContain(`approved-at: ${FIXED_ISO}`);
    } finally {
      db.close();
    }
  });

  it("Site 4 — SliceIndexer.missionAuthoredStatuses expires sidecar cache from injected MonotonicClock", () => {
    let monoMs = 1000;
    const monoClock: MonotonicClock = { nowMs: () => monoMs };
    const { files, state } = makeInMemorySliceFiles({ missionStatus: "active", sliceTitle: "Alpha v1" });

    const indexer = new SliceIndexer({
      slicesRoot: "/virtual/missions",
      dogfoodEvidenceRoot: null,
      queueItems: EMPTY_QUEUE_ITEMS,
      files,
      cacheTtlMs: 5000,
      clock: monoClock,
    });

    expect(indexer.missionAuthoredStatuses()["m1"]?.authoredStatus).toBe("active");

    state.missionStatus = "complete";
    monoMs = 2000; // within TTL -> still cached
    expect(indexer.missionAuthoredStatuses()["m1"]?.authoredStatus).toBe("active");

    monoMs = 6000; // expired -> re-reads updated status
    expect(indexer.missionAuthoredStatuses()["m1"]?.authoredStatus).toBe("complete");
  });

  it("Site 5 — SliceIndexer.list expires listing cache from injected MonotonicClock", () => {
    let monoMs = 1000;
    const monoClock: MonotonicClock = { nowMs: () => monoMs };
    const { files, state } = makeInMemorySliceFiles({ missionStatus: "active", sliceTitle: "Alpha v1" });

    const indexer = new SliceIndexer({
      slicesRoot: "/virtual/missions",
      dogfoodEvidenceRoot: null,
      queueItems: EMPTY_QUEUE_ITEMS,
      files,
      cacheTtlMs: 5000,
      clock: monoClock,
    });

    expect(must(indexer.list()[0]).displayName).toBe("Alpha v1");

    state.sliceTitle = "Alpha v2";
    monoMs = 2000; // within TTL -> still cached
    expect(must(indexer.list()[0]).displayName).toBe("Alpha v1");

    monoMs = 6000; // expired -> re-reads updated title
    expect(must(indexer.list()[0]).displayName).toBe("Alpha v2");
  });

  it("Site 6 — SliceIndexer.get expires detail cache from injected MonotonicClock", () => {
    let monoMs = 1000;
    const monoClock: MonotonicClock = { nowMs: () => monoMs };
    const { files, state } = makeInMemorySliceFiles({ missionStatus: "active", sliceTitle: "Alpha v1" });

    const indexer = new SliceIndexer({
      slicesRoot: "/virtual/missions",
      dogfoodEvidenceRoot: null,
      queueItems: EMPTY_QUEUE_ITEMS,
      files,
      cacheTtlMs: 5000,
      clock: monoClock,
    });

    expect(must(indexer.get("01-alpha", "m1")).displayName).toBe("Alpha v1");

    state.sliceTitle = "Alpha v2";
    monoMs = 2000; // within TTL -> still cached
    expect(must(indexer.get("01-alpha", "m1")).displayName).toBe("Alpha v1");

    monoMs = 6000; // expired -> re-reads updated title
    expect(must(indexer.get("01-alpha", "m1")).displayName).toBe("Alpha v2");
  });

  it("Site 7 — settingsBrowser stamps observedAt from injected Clock", () => {
    const home = makeTempDir("c11-settings-browser-");
    const store = openSettingsStore(path.join(home, "config.json"));
    const view = settingsBrowser(
      nodeConnectionAuditLog,
      nodeHumanRegistryFiles,
      nodeCredentialFileReader,
      nodeSlackConfigFiles,
      {},
      store,
      null,
      home,
      readNodeSettingsSourceFile,
      fakeWallClock,
      { pid: 1, now: () => Date.parse(FIXED_ISO) },
    );

    expect(view.observedAt).toBe(FIXED_ISO);
  });

  it("Site 8 — runWorkspaceDoctor stamps daemonResolvedAt from injected Clock", () => {
    const ws = makeTempDir("c11-doctor-");
    const missions = path.join(ws, "missions");
    fs.mkdirSync(missions, { recursive: true });
    const report = runWorkspaceDoctor({
      reader: createNodeFileIo().reader,
      workspaceRoot: ws,
      workspaceRootSource: "default",
      slicesRoot: missions,
      defaultSlicesRoot: missions,
      allowlistValue: `workspace:${ws}`,
      allowlistSource: "default",
      daemonResolvedWorkspaceRoot: ws,
      configFilePath: path.join(ws, "nonexistent-config.json"),
      daemonStartTime: new Date("2026-06-15T12:00:00.000Z"),
      clock: fakeWallClock,
    });

    expect(report.daemonResolvedAt).toBe(FIXED_ISO);
  });
});

describe("C11 fake-clock behavioral proofs (3 dropped-default sites)", () => {
  it("Site 9 — PreviewRateLimiter measures rate-limit window from injected MonotonicClock", () => {
    let monoMs = 1000;
    const limiter: PreviewRateLimiter<string> = new PreviewRateLimiter(500, { nowMs: () => monoMs });
    limiter.set("seat@r:50", "pane-1");
    monoMs = 1499;
    expect(limiter.get("seat@r:50")?.payload).toBe("pane-1");
    monoMs = 1501;
    expect(limiter.get("seat@r:50")).toBeNull();
  });

  it("Site 10 — ReviewGatherer stamps composedAt from injected Clock", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema, queueItemSummarySchema]);
      const ws = makeTempDir("c11-review-gather-");
      const indexer = new SliceIndexer({
        slicesRoot: ws,
        dogfoodEvidenceRoot: null,
        queueItems: new SqliteQueueItems(db),
        files: makeInMemorySliceFiles({ missionStatus: "active", sliceTitle: "Alpha" }).files,
        clock: { nowMs: () => 0 },
      });
      const gatherer = new ReviewGatherer({
        files: nodeReviewFiles,
        records: new SqliteReviewRecords(db),
        queueItems: new SqliteQueueItems(db),
        queueTransitions: new SqliteQueueTransitions(db),
        indexer,
        actionQuestions: new SqliteMissionControlAuditSearch(db),
        gitRepoPath: null,
        repository: createNodeWorkspaceRepository(),
        clock: fakeWallClock,
      });

      const composed = gatherer.composeRig();
      expect(composed.composedAt).toBe(FIXED_ISO);
    } finally {
      db.close();
    }
  });

  it("Site 11 — RigModeStore stamps setAt from injected Clock", () => {
    const rows: Map<string, OperatorContextModeBinding> = new Map();
    const bindings: RigModeBindingStore = {
      upsert: (b) => {
        rows.set(b.id, {
          id: b.id,
          mode: b.mode,
          record: b.record,
          qualifier: b.qualifier,
          setAt: { at: b.setAt, text: b.setAt },
          setBy: "operator",
        });
      },
      get: (id) => rows.get(id) ?? null,
      list: () => [...rows.values()],
      delete: (id) => rows.delete(id),
    };

    const store = new RigModeStore(bindings, fakeWallClock);
    const res = store.setBinding("global_host", null, "focus", {
      autonomy_scope: "bounded_continuation",
      heartbeat_cadence: "fast",
      inspection_depth: "forensic",
      update_detail: "verbose",
      escalation_threshold: "low",
      concurrency_limit: "serial",
      permission_prompt_posture: "normal",
      scope: "global_host",
      expiry_or_stale_rule: "re_confirm_on_long_gap",
      evidence_citation: "operator confirmed focus",
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.binding.setAt).toBe(FIXED_ISO);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. TypeScript AST census over all 9 C11 domain files
// ---------------------------------------------------------------------------

interface ClockAstFinding {
  file: string;
  line: number;
  kind: "ambient-clock" | "hidden-default" | "raw-clock-callback";
  detail: string;
}

function isDateIdentifier(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === "Date") return true;
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "Date") {
    return ts.isIdentifier(expr.expression) && ["globalThis", "global", "self", "window"].includes(expr.expression.text);
  }
  return false;
}

function isAmbientClockNode(node: ts.Node): string | null {
  if (ts.isNewExpression(node) && isDateIdentifier(node.expression)) {
    const args = node.arguments;
    if (!args || args.length === 0) return "new Date()";
  }
  if (ts.isCallExpression(node)) {
    if (isDateIdentifier(node.expression) && node.arguments.length === 0) return "Date()";
    if (ts.isPropertyAccessExpression(node.expression)) {
      const target = node.expression.expression;
      const prop = node.expression.name.text;
      if (isDateIdentifier(target) && prop === "now") return "Date.now()";
      if (ts.isIdentifier(target) && target.text === "performance" && prop === "now") return "performance.now()";
      if (ts.isIdentifier(target) && target.text === "process" && prop === "hrtime") return "process.hrtime()";
    }
    if (
      ts.isElementAccessExpression(node.expression) &&
      isDateIdentifier(node.expression.expression) &&
      ts.isStringLiteral(node.expression.argumentExpression) &&
      node.expression.argumentExpression.text === "now"
    ) {
      return 'Date["now"]()';
    }
  }
  return null;
}

function subtreeContainsAmbientClock(root: ts.Node): string | null {
  let found: string | null = null;
  const walk = (n: ts.Node): void => {
    if (found) return;
    const hit = isAmbientClockNode(n);
    if (hit) {
      found = hit;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

function isClockFieldName(name: ts.PropertyName | ts.BindingName): string | null {
  if (ts.isIdentifier(name) && (name.text === "now" || name.text === "clock")) return name.text;
  return null;
}

function scanSourceForClockViolations(file: string, sourceText: string): ClockAstFinding[] {
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const findings: ClockAstFinding[] = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const visit = (node: ts.Node): void => {
    // 1. Ambient clock reads
    const ambient = isAmbientClockNode(node);
    if (ambient) {
      findings.push({ file, line: lineOf(node), kind: "ambient-clock", detail: ambient });
    }

    // 2. Hidden clock defaults: parameter initializer `= ...` or fallback `?? ...` / `|| ...` containing ambient clock
    if (ts.isParameter(node) && node.initializer) {
      const hit = subtreeContainsAmbientClock(node.initializer);
      if (hit) {
        findings.push({ file, line: lineOf(node), kind: "hidden-default", detail: `parameter default uses ${hit}` });
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      const hit = subtreeContainsAmbientClock(node.right);
      if (hit) {
        findings.push({ file, line: lineOf(node), kind: "hidden-default", detail: `fallback default uses ${hit}` });
      }
    }

    // 3. Raw clock callbacks on `now` / `clock` parameters, properties, or interface members
    if (
      (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node) || ts.isParameter(node)) &&
      node.type &&
      ts.isFunctionTypeNode(node.type)
    ) {
      const name = isClockFieldName(node.name);
      if (name) {
        findings.push({
          file,
          line: lineOf(node),
          kind: "raw-clock-callback",
          detail: `${name}: ${node.type.getText(sf)}`,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

describe("C11 AST census over all 9 domain files", () => {
  it("finds 0 ambient clock calls, 0 hidden defaults, and 0 raw clock callbacks across all 9 C11 files", () => {
    const allFindings: ClockAstFinding[] = [];
    for (const rel of C11_DOMAIN_FILES) {
      const abs = path.join(DAEMON_ROOT, rel);
      const source = fs.readFileSync(abs, "utf8");
      allFindings.push(...scanSourceForClockViolations(rel, source));
    }
    expect(allFindings).toEqual([]);
  });

  it("positive controls: catches re-added ambient clocks, hidden defaults, and raw clock callbacks, while allowing Date(ms) & Clock/MonotonicClock", () => {
    const defaultParam = scanSourceForClockViolations(
      "probe.ts",
      "export class A { constructor(now: () => Date = () => new Date()) { void now; } }\n",
    );
    expect(defaultParam.map((f) => f.kind)).toEqual(["hidden-default", "raw-clock-callback", "ambient-clock"]);

    const dateNow = scanSourceForClockViolations("probe.ts", "export const f = () => Date.now();\n");
    expect(dateNow.map((f) => f.kind)).toEqual(["ambient-clock"]);

    const fallback = scanSourceForClockViolations(
      "probe.ts",
      "interface D { now?: () => string }\nexport const g = (d: D) => (d.now ?? (() => new Date().toISOString()))();\n",
    );
    expect(fallback.map((f) => f.kind)).toEqual(["raw-clock-callback", "hidden-default", "ambient-clock"]);

    const clean = scanSourceForClockViolations(
      "probe.ts",
      [
        'import type { Clock } from "../time-values.js";',
        'import type { MonotonicClock } from "../monotonic-clock.js";',
        "// Date.now() and new Date() in comments are ignored",
        'const text = "Date.now() new Date()";',
        "export function ok(clock: Clock, mono: MonotonicClock, ms: number) {",
        "  return { at: clock.now(), elapsed: mono.nowMs(), parsed: new Date(ms).toISOString(), ts: Date.parse(text) };",
        "}",
      ].join("\n"),
    );
    expect(clean).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. AST composition-root wiring verification for startup.ts, routes, adapters
// ---------------------------------------------------------------------------

function findConstructorCalls(sf: ts.SourceFile, className: string): ts.NewExpression[] {
  const out: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === className) {
      out.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function findFunctionCalls(sf: ts.SourceFile, fnName: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === fnName) {
      out.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function objectPropText(expr: ts.Expression | undefined, propName: string, sf: ts.SourceFile): string | null {
  if (!expr || !ts.isObjectLiteralExpression(expr)) return null;
  for (const prop of expr.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === propName) {
      return prop.initializer.getText(sf);
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name.text;
    }
  }
  return null;
}

function parseDaemonFile(rel: string): ts.SourceFile {
  const abs = path.join(DAEMON_ROOT, rel);
  return ts.createSourceFile(rel, fs.readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
}

describe("C11 composition-root AST wiring verification", () => {
  it("startup.ts wires systemClock / nodeMonotonicClock into all 5 C11 classes", () => {
    const sf = parseDaemonFile("src/startup.ts");

    const rigModeCalls = findConstructorCalls(sf, "RigModeStore");
    expect(rigModeCalls).toHaveLength(1);
    expect(must(rigModeCalls[0]).arguments?.[1]?.getText(sf)).toBe("systemClock");

    const sliceIndexerCalls = findConstructorCalls(sf, "SliceIndexer");
    expect(sliceIndexerCalls).toHaveLength(1);
    expect(objectPropText(must(sliceIndexerCalls[0]).arguments?.[0], "clock", sf)).toBe("nodeMonotonicClock");

    const reviewGathererCalls = findConstructorCalls(sf, "ReviewGatherer");
    expect(reviewGathererCalls).toHaveLength(1);
    expect(objectPropText(must(reviewGathererCalls[0]).arguments?.[0], "clock", sf)).toBe("systemClock");

    const previewLimiterCalls = findConstructorCalls(sf, "PreviewRateLimiter");
    expect(previewLimiterCalls).toHaveLength(1);
    expect(must(previewLimiterCalls[0]).arguments?.[1]?.getText(sf)).toBe("nodeMonotonicClock");

    const divergenceCalls = findConstructorCalls(sf, "ModelDivergenceMonitor");
    expect(divergenceCalls).toHaveLength(1);
    expect(objectPropText(must(divergenceCalls[0]).arguments?.[0], "clock", sf)).toBe("systemClock");
  });

  it("routes and adapters wire systemClock / MonotonicClock into the remaining C11 entrypoints", () => {
    const proofRoute = parseDaemonFile("src/routes/proof.ts");
    const proofCalls = findFunctionCalls(proofRoute, "recordJudgment");
    expect(proofCalls).toHaveLength(1);
    expect(must(proofCalls[0]).arguments[6]?.getText(proofRoute)).toBe("systemClock");

    const nodeProofFsSf = parseDaemonFile("src/adapters/node-proof-fs.ts");
    const adapterProofCalls = findFunctionCalls(nodeProofFsSf, "recordJudgment");
    expect(adapterProofCalls).toHaveLength(1);
    expect(must(adapterProofCalls[0]).arguments[6]?.getText(nodeProofFsSf)).toBe("clock");

    const scopeApproveRoute = parseDaemonFile("src/routes/scope-approve.ts");
    const scopeApproveCalls = findConstructorCalls(scopeApproveRoute, "ScopeApproveService");
    expect(scopeApproveCalls).toHaveLength(1);
    expect(objectPropText(must(scopeApproveCalls[0]).arguments?.[0], "clock", scopeApproveRoute)).toBe("systemClock");

    const sqliteSliceIndexesSf = parseDaemonFile("src/adapters/sqlite-slice-indexes.ts");
    const adapterSliceIndexerCalls = findConstructorCalls(sqliteSliceIndexesSf, "SliceIndexer");
    expect(adapterSliceIndexerCalls).toHaveLength(1);
    expect(objectPropText(must(adapterSliceIndexerCalls[0]).arguments?.[0], "clock", sqliteSliceIndexesSf)).toBe("this.clock");

    const configRoute = parseDaemonFile("src/routes/config.ts");
    const browserCalls = findFunctionCalls(configRoute, "settingsBrowser");
    expect(browserCalls).toHaveLength(1);
    expect(must(browserCalls[0]).arguments[9]?.getText(configRoute)).toBe("systemClock");

    const workspaceRoute = parseDaemonFile("src/routes/workspace.ts");
    const doctorCalls = findFunctionCalls(workspaceRoute, "runWorkspaceDoctor");
    expect(doctorCalls).toHaveLength(1);
    expect(objectPropText(must(doctorCalls[0]).arguments[0], "clock", workspaceRoute)).toBe("systemClock");
  });
});
