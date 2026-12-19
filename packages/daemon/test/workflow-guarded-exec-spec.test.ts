import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-q0ygw.3.2 (EDG P3b): RED-first & regression suite for workflow guarded_exec spec schema,
// YAML parser, semantic/cycle validator, step-0 ruling, tracked-spec provenance adapter, and
// zero-trust command-allowlist policy gate (Jim Decision 3 defaults).
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import {
  FAIL_CLOSED_GUARDED_EXEC_POLICY,
  GUARDED_EXEC_LIMITS,
  WORKFLOW_GUARDED_EXEC_KEYS,
  WORKFLOW_GUARDED_EXEC_OUTCOME_KEYS,
  WORKFLOW_STEP_KEYS,
  evaluateGuardedExecPolicy,
  isAllowedGuardedExecutable,
  parseAllowedCommandsConfig,
  parseWorkflowSpec,
  type GuardedExecPolicy,
  type WorkflowSpecProvenance,
} from "../src/domain/workflow/ports.js";
import { WorkflowValidator } from "../src/domain/workflow/workflow-validator.js";
import { WorkflowProjectorError } from "../src/domain/workflow/workflow-projector.js";
import { NodeWorkflowSpecProvenanceReader } from "../src/adapters/node-workflow-provenance.js";
import { NodeGuardedExecutableResolver } from "../src/adapters/node-guarded-executable-resolver.js";
import { SettingsGuardedExecPolicyReader } from "../src/adapters/settings-guarded-exec-policy-reader.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function mkTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function memorySettingsFile(): SettingsFile {
  let content: string | null = null;
  return {
    path: "/mem/.openrig/config.json",
    read: () => (content === null ? { ok: false, problem: "missing", message: "no config.json" } : { ok: true, content }),
    exists: () => content !== null,
    write: (c: string) => { content = c; },
    remove: () => { content = null; },
  };
}

function bounceWorkflowYaml(extra: { maxHops?: number; timeoutMs?: number; step0Guarded?: boolean; extraKey?: string; outcomeGuard?: string; defaultExit?: string; fallbackRole?: string; argv?: readonly string[]; targetRig?: string } = {}): string {
  const loopBlock = extra.maxHops !== undefined ? `  loop_guards:\n    max_hops: ${String(extra.maxHops)}\n` : "";
  const targetBlock = extra.targetRig !== undefined ? `  target:\n    rig: ${extra.targetRig}\n` : "";
  const timeoutLine = extra.timeoutMs !== undefined ? `        timeout_ms: ${String(extra.timeoutMs)}\n` : "";
  const fallbackLine = extra.fallbackRole !== undefined ? `        fallback_role: ${extra.fallbackRole}\n` : "";
  const extraKeyLine = extra.extraKey ? `        ${extra.extraKey}: true\n` : "";
  const guardYaml = extra.outcomeGuard ?? '{ op: exit_code, node: self, eq: 0 }';
  const defaultExit = extra.defaultExit ?? "failed";
  const argvJson = JSON.stringify(extra.argv ?? ["npm", "run", "gate:fast"]);
  if (extra.step0Guarded) {
    return `workflow:
  id: guarded-first
  version: "1.0"
  roles:
    builder:
      preferred_targets: ["impl@openrig"]
  steps:
    - id: gate_first
      executor: guarded_exec
      guarded_exec:
        argv: ${argvJson}
        outcomes:
          - guard: ${guardYaml}
            exit: handoff
            summary: "ok"
        default_exit: ${defaultExit}
    - id: implement
      actor_role: builder
      allowed_exits: [done]
`;
  }
  return `workflow:
  id: bounce-gate
  version: "1.0"
${targetBlock}  roles:
    builder:
      preferred_targets: ["impl@openrig"]
    reviewer:
      preferred_targets: ["qa@openrig"]
${loopBlock}  steps:
    - id: implement
      actor_role: builder
      next_hop:
        on:
          handoff: verify_gate
    - id: verify_gate
      executor: guarded_exec
      guarded_exec:
        argv: ${argvJson}
${timeoutLine}${fallbackLine}${extraKeyLine}        outcomes:
          - guard: ${guardYaml}
            exit: handoff
            summary: "Fast gate passed"
          - guard: { op: exit_code_not, node: self, neq: 0 }
            exit: failed
            summary: "Fast gate failed"
        default_exit: ${defaultExit}
      next_hop:
        on:
          handoff: review
          failed: implement
    - id: review
      actor_role: reviewer
      allowed_exits: [done]
`;
}

describe("EDG P3b — INV-WF-BACKCOMPAT, INV-WF-GUARDED-SHAPE, INV-WF-STEP0-AND-ROLE, INV-WF-CYCLES-MAX-HOPS", () => {
  it("parses RFC 5.1 bounce-loop workflow with guarded_exec and validates with max_hops", () => {
    expect(WORKFLOW_STEP_KEYS).toContain("executor");
    expect(WORKFLOW_STEP_KEYS).toContain("guarded_exec");
    expect([...WORKFLOW_GUARDED_EXEC_KEYS]).toEqual(["argv", "timeout_ms", "outcomes", "default_exit", "fallback_role"]);
    expect([...WORKFLOW_GUARDED_EXEC_OUTCOME_KEYS]).toEqual(["guard", "exit", "summary"]);

    const spec = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, timeoutMs: 180_000, fallbackRole: "builder" }), "specs/workflows/bounce.yaml");
    expect(spec.steps[1]?.executor).toBe("guarded_exec");
    expect(spec.steps[1]?.actor_role).toBeUndefined();
    expect(spec.steps[1]?.guarded_exec?.argv).toEqual(["npm", "run", "gate:fast"]);
    expect(spec.steps[1]?.guarded_exec?.timeout_ms).toBe(180_000);
    expect(spec.steps[1]?.guarded_exec?.outcomes[0]?.guard).toEqual({ op: "exit_code", step: "self", eq: 0 });
    expect(spec.steps[1]?.guarded_exec?.default_exit).toBe("failed");

    const validator = new WorkflowValidator();
    // F001 fail-closed invariant: omitting guardedExecContext must refuse guarded_exec steps.
    const omittedCtx = validator.validate(spec);
    expect(omittedCtx.ok).toBe(false);
    expect(omittedCtx.issues.map((i) => i.code)).toContain("guarded_exec_policy_denied");

    // With explicit enabled policy + trusted provenance + resolved executable, the spec validates cleanly.
    const fakeResolver = { resolve: (exe: string) => ({ ok: true as const, resolvedPath: `/usr/local/bin/${exe}` }) };
    const res = validator.validate(spec, undefined, undefined, {
      policy: {
        enabled: true,
        allowedCommands: [{ argvPrefix: ["npm", "run", "gate:fast"], allowExtraArgs: false, forbidFlags: [] }],
        allowedEnvKeys: [],
        maxConcurrency: GUARDED_EXEC_LIMITS.defaultConcurrency,
        maxOutputBytes: GUARDED_EXEC_LIMITS.maxOutputBytes,
        defaultTimeoutMs: GUARDED_EXEC_LIMITS.defaultTimeoutMs,
        maxTimeoutMs: GUARDED_EXEC_LIMITS.maxTimeoutMs,
      },
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/bounce.yaml" },
      executableResolver: fakeResolver,
    });
    expect(res.ok, JSON.stringify(res.issues)).toBe(true);

    // Omitting executableResolver fails closed even when policy & provenance pass (verify-sec F2).
    const noResolverRes = validator.validate(spec, undefined, undefined, {
      policy: {
        enabled: true,
        allowedCommands: [{ argvPrefix: ["npm", "run", "gate:fast"], allowExtraArgs: false, forbidFlags: [] }],
        allowedEnvKeys: [],
        maxConcurrency: GUARDED_EXEC_LIMITS.defaultConcurrency,
        maxOutputBytes: GUARDED_EXEC_LIMITS.maxOutputBytes,
        defaultTimeoutMs: GUARDED_EXEC_LIMITS.defaultTimeoutMs,
        maxTimeoutMs: GUARDED_EXEC_LIMITS.maxTimeoutMs,
      },
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/bounce.yaml" },
    });
    expect(noResolverRes.ok).toBe(false);
    expect(noResolverRes.issues.map((i) => i.code)).toContain("guarded_exec_policy_denied");

    // Forbidden shell argv[0] is unconditionally flagged even when guardedExecContext is omitted.
    const shellSpec = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, argv: ["sh", "-c", "rm -rf /"] }), "evil.yaml");
    const shellRes = validator.validate(shellSpec);
    expect(shellRes.ok).toBe(false);
    expect(shellRes.issues.some((i) => i.field?.endsWith(".guarded_exec.argv") && i.code === "guarded_exec_policy_denied")).toBe(true);
  });

  it("refuses unknown keys inside guarded_exec, invalid timeout_ms (never clamped), bad guards, and guarded_exec on seat step", () => {
    expect(() => parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, extraKey: "shell" }), "x.yaml")).toThrow(/unknown key "shell"/);
    expect(() => parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, timeoutMs: 500 }), "x.yaml")).toThrow(/timeout_ms/);
    expect(() => parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, timeoutMs: 600_001 }), "x.yaml")).toThrow(/timeout_ms/);
    expect(() => parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, outcomeGuard: '{ op: exit_code, node: implement, eq: 0 }' }), "x.yaml")).toThrow(/self/);
    expect(() => parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, outcomeGuard: '{ op: queue_exit_eq, qitem_id: q1, state: done }' }), "x.yaml")).toThrow(/queue_exit_eq/);
    expect(() => parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, defaultExit: "done" }), "x.yaml")).toThrow(/default_exit/);

    const seatWithGuarded = `workflow:
  id: bad-seat
  version: "1.0"
  roles:
    builder: {}
  steps:
    - id: s1
      actor_role: builder
      guarded_exec:
        argv: ["npm", "test"]
        outcomes:
          - guard: { op: always }
            exit: done
            summary: "ok"
        default_exit: failed
`;
    expect(() => parseWorkflowSpec(seatWithGuarded, "x.yaml")).toThrow(/guarded_exec/);
  });

  it("INV-WF-STEP0-AND-ROLE & INV-WF-CYCLES-MAX-HOPS: refuses guarded_exec at steps[0], undeclared fallback_role, and cycle without max_hops", () => {
    const validator = new WorkflowValidator();
    const step0 = parseWorkflowSpec(bounceWorkflowYaml({ step0Guarded: true }), "step0.yaml");
    const step0Res = validator.validate(step0);
    expect(step0Res.ok).toBe(false);
    expect(step0Res.issues.map((i) => i.code)).toContain("guarded_exec_step0_forbidden");

    const noMaxHops = parseWorkflowSpec(bounceWorkflowYaml({}), "nomax.yaml");
    const noMaxRes = validator.validate(noMaxHops);
    expect(noMaxRes.ok).toBe(false);
    expect(noMaxRes.issues.map((i) => i.code)).toContain("cycle_without_max_hops");

    const badFallback = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 4, fallbackRole: "ghost_role" }), "fb.yaml");
    const fbRes = validator.validate(badFallback);
    expect(fbRes.ok).toBe(false);
    expect(fbRes.issues.map((i) => i.code)).toContain("guarded_exec_fallback_role_not_declared");
  });
});

describe("EDG P3b — INV-ZERO-TRUST-POLICY (allowlist grammar, forbidden interpreters, provenance)", () => {
  const cleanProvenance: WorkflowSpecProvenance = {
    kind: "tracked_clean",
    resolvedPath: "/ws/specs/workflows/bounce.yaml",
    repoRoot: "/ws",
    headCommit: "a".repeat(40),
  };

  function enabledPolicy(rawRigJson: string): GuardedExecPolicy {
    const parsed = parseAllowedCommandsConfig(rawRigJson);
    return {
      enabled: true,
      allowedCommands: parsed["openrig"] ?? [],
      allowedEnvKeys: [],
      maxConcurrency: GUARDED_EXEC_LIMITS.defaultConcurrency,
      maxOutputBytes: GUARDED_EXEC_LIMITS.maxOutputBytes,
      defaultTimeoutMs: GUARDED_EXEC_LIMITS.defaultTimeoutMs,
      maxTimeoutMs: GUARDED_EXEC_LIMITS.maxTimeoutMs,
    };
  }

  it("carries confirmed Jim Decision 3 defaults & ceilings on GUARDED_EXEC_LIMITS", () => {
    expect(GUARDED_EXEC_LIMITS).toEqual({
      defaultTimeoutMs: 120_000,
      minTimeoutMs: 1_000,
      maxTimeoutMs: 600_000,
      defaultConcurrency: 2,
      maxConcurrency: 4,
      maxOutputBytes: 8_192,
    });
  });

  it("enforces opt-in enabled flag, exact literal argv, prefix+allow_extra_args, forbid_flags (incl. = and short clusters), and rejects globs/interpreters", () => {
    const policy = enabledPolicy(JSON.stringify({
      openrig: [
        ["npm", "run", "gate:fast"],
        { argv_prefix: ["npx", "vitest", "run"], allow_extra_args: true, forbid_flags: ["--eval", "-e"] },
        { argv_prefix: ["npm", "run", "lint"] }, // allow_extra_args defaults to false
      ],
    }));

    // Disabled policy always fails closed
    expect(evaluateGuardedExecPolicy({
      policy: { ...policy, enabled: false },
      provenance: cleanProvenance,
      argv: ["npm", "run", "gate:fast"],
    })).toMatchObject({ allowed: false, code: "guarded_exec_disabled" });

    // Exact match passes with verified resolvedExecutablePath; missing resolvedExecutablePath fails closed (verify-sec F2).
    const resolvedNpm = "/usr/local/bin/npm";
    const resolvedNpx = "/usr/local/bin/npx";
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npm", "run", "gate:fast"] })).toMatchObject({ allowed: false, code: "unresolved_executable" });
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npm", "run", "gate:fast"], resolvedExecutablePath: resolvedNpm })).toEqual({ allowed: true });
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npm", "run", "gate:fast", "--extra"], resolvedExecutablePath: resolvedNpm })).toMatchObject({ allowed: false, code: "command_not_allowlisted" });
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npm", "run", "lint", "foo"], resolvedExecutablePath: resolvedNpm })).toMatchObject({ allowed: false, code: "command_not_allowlisted" });

    // Prefix with allow_extra_args allows safe args, blocks forbid_flags in exact, =val, and short-cluster forms
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npx", "vitest", "run", "test/a.test.ts"], resolvedExecutablePath: resolvedNpx })).toEqual({ allowed: true });
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npx", "vitest", "run", "--eval", "1"], resolvedExecutablePath: resolvedNpx })).toMatchObject({ allowed: false, code: "command_not_allowlisted" });
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npx", "vitest", "run", "--eval=1"], resolvedExecutablePath: resolvedNpx })).toMatchObject({ allowed: false, code: "command_not_allowlisted" });
    expect(evaluateGuardedExecPolicy({ policy, provenance: cleanProvenance, argv: ["npx", "vitest", "run", "-xe"], resolvedExecutablePath: resolvedNpx })).toMatchObject({ allowed: false, code: "command_not_allowlisted" });

    // Symlink/resolvedExecutablePath to shell/interpreter is rejected even when argv[0] looked innocent
    expect(evaluateGuardedExecPolicy({
      policy,
      provenance: cleanProvenance,
      argv: ["npm", "run", "gate:fast"],
      resolvedExecutablePath: "/bin/sh",
    })).toMatchObject({ allowed: false, code: "forbidden_executable" });

    // Absolute-path allowlist entry cannot be redirected via symlink to another binary
    const absPolicy = enabledPolicy(JSON.stringify({ openrig: [["/opt/tools/allowed-gate", "--check"]] }));
    expect(evaluateGuardedExecPolicy({
      policy: absPolicy,
      provenance: cleanProvenance,
      argv: ["/opt/tools/allowed-gate", "--check"],
      resolvedExecutablePath: "/opt/tools/other-binary",
    })).toMatchObject({ allowed: false, code: "command_not_allowlisted" });
    expect(evaluateGuardedExecPolicy({
      policy: absPolicy,
      provenance: cleanProvenance,
      argv: ["/opt/tools/allowed-gate", "--check"],
      resolvedExecutablePath: "/opt/tools/allowed-gate",
    })).toEqual({ allowed: true });

    // Untrusted provenance always fails closed
    expect(evaluateGuardedExecPolicy({
      policy,
      provenance: { kind: "untrusted", reason: "dirty_working_tree" },
      argv: ["npm", "run", "gate:fast"],
      resolvedExecutablePath: resolvedNpm,
    })).toMatchObject({ allowed: false, code: "untrusted_spec_provenance" });

    // Built-in starter provenance is trusted
    expect(evaluateGuardedExecPolicy({
      policy,
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/a.yaml" },
      argv: ["npm", "run", "gate:fast"],
      resolvedExecutablePath: resolvedNpm,
    })).toEqual({ allowed: true });
  });

  it("refuses shells/interpreters, relative/traversal argv[0], and globs/wildcards in parseAllowedCommandsConfig", () => {
    const badConfigs: readonly [string, unknown][] = [
      ["sh", { openrig: [["sh", "-c", "echo hi"]] }],
      ["bash path", { openrig: [["/bin/bash", "script.sh"]] }],
      ["zsh", { openrig: [["zsh", "-c", "ls"]] }],
      ["node", { openrig: [["node", "x.js"]] }],
      ["python3", { openrig: [["python3", "-c", "pass"]] }],
      ["python3.12", { openrig: [["python3.12", "x.py"]] }],
      ["ruby", { openrig: [["ruby", "-e", "1"]] }],
      ["perl", { openrig: [["perl", "-e", "1"]] }],
      ["env", { openrig: [["env", "npm", "test"]] }],
      ["xargs", { openrig: [["xargs", "echo"]] }],
      ["relative ./", { openrig: [["./scripts/gate.sh"]] }],
      ["relative slash without dot (scripts/gate)", { openrig: [["scripts/gate"]] }],
      ["relative bin/tool", { openrig: [["bin/tool", "--check"]] }],
      ["relative backslash (tools\\gate.exe)", { openrig: [["tools\\gate.exe"]] }],
      ["drive-relative Windows (C:tool.exe)", { openrig: [["C:tool.exe"]] }],
      ["UNC //server/share", { openrig: [["//server/share/tool"]] }],
      ["UNC \\\\server\\share", { openrig: [["\\\\server\\share\\tool"]] }],
      ["traversal ..", { openrig: [["../bin/npm", "test"]] }],
      ["glob *", { openrig: [["npm", "run", "gate:*"]] }],
      ["glob ?", { openrig: [["npm", "run", "gate?"]] }],
      ["glob []", { openrig: [["npm", "run", "gate[1]"]] }],
      ["unknown object key", { openrig: [{ argv_prefix: ["npm", "test"], shell: true }] }],
    ];
    for (const [label, obj] of badConfigs) {
      expect(() => parseAllowedCommandsConfig(JSON.stringify(obj)), label).toThrow();
    }
    expect(isAllowedGuardedExecutable("scripts/gate")).toBe(false);
    expect(isAllowedGuardedExecutable("bin/tool")).toBe(false);
    expect(isAllowedGuardedExecutable("tools\\gate.exe")).toBe(false);
    expect(isAllowedGuardedExecutable("C:tool.exe")).toBe(false);
    expect(isAllowedGuardedExecutable("//server/share/tool")).toBe(false);
    expect(isAllowedGuardedExecutable("\\\\server\\share\\tool")).toBe(false);
    expect(isAllowedGuardedExecutable("npm")).toBe(true);
    expect(isAllowedGuardedExecutable("/usr/bin/git")).toBe(true);
    expect(evaluateGuardedExecPolicy({
      policy: enabledPolicy(JSON.stringify({ openrig: [["npm", "test"]] })),
      provenance: cleanProvenance,
      argv: ["scripts/gate"],
    })).toMatchObject({ allowed: false, code: "forbidden_executable" });
  });
});

describe("EDG P3b — Edge Adapters: NodeWorkflowSpecProvenanceReader & SettingsGuardedExecPolicyReader", () => {
  it("classifies builtin_starter, tracked_clean, untracked, dirty (unstaged & staged), symlink escape, and outside-root specs", () => {
    const root = mkTempDir("edg-p3b-prov-");
    const builtinDir = path.join(root, "builtins");
    const repoDir = path.join(root, "repo");
    const specsRoot = path.join(repoDir, "specs");
    const workflowsDir = path.join(specsRoot, "workflows");
    const outsideDir = path.join(root, "outside");
    mkdirSync(builtinDir, { recursive: true });
    mkdirSync(workflowsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const builtinSpec = path.join(builtinDir, "starter.yaml");
    writeFileSync(builtinSpec, bounceWorkflowYaml({ maxHops: 3 }));

    execFileSync("git", ["init"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });

    const trackedSpec = path.join(workflowsDir, "bounce.yaml");
    writeFileSync(trackedSpec, bounceWorkflowYaml({ maxHops: 3 }));
    execFileSync("git", ["add", "specs/workflows/bounce.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });

    const reader = new NodeWorkflowSpecProvenanceReader({ builtinSpecsDir: builtinDir, workspaceSpecsRoot: specsRoot });
    expect(reader.inspect(builtinSpec)).toMatchObject({ kind: "builtin_starter" });
    expect(reader.inspect(trackedSpec)).toMatchObject({ kind: "tracked_clean" });

    // Untracked file refused
    const untrackedSpec = path.join(workflowsDir, "untracked.yaml");
    writeFileSync(untrackedSpec, bounceWorkflowYaml({ maxHops: 3 }));
    expect(reader.inspect(untrackedSpec)).toEqual({ kind: "untrusted", reason: "untracked_file" });

    // Unstaged modification refused
    writeFileSync(trackedSpec, `${bounceWorkflowYaml({ maxHops: 3 })}\n# dirty\n`);
    expect(reader.inspect(trackedSpec)).toEqual({ kind: "untrusted", reason: "dirty_working_tree" });

    // Staged modification (even if index != HEAD) refused
    execFileSync("git", ["add", "specs/workflows/bounce.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    expect(reader.inspect(trackedSpec)).toEqual({ kind: "untrusted", reason: "dirty_working_tree" });

    // Symlink inside workflowsDir escaping outside specsRoot refused
    const outsideSpec = path.join(outsideDir, "evil.yaml");
    writeFileSync(outsideSpec, bounceWorkflowYaml({ maxHops: 3 }));
    const escapedLink = path.join(workflowsDir, "escaped.yaml");
    symlinkSync(outsideSpec, escapedLink);
    expect(reader.inspect(escapedLink)).toEqual({ kind: "untrusted", reason: "symlink_escape" });

    // Outside specs root refused
    expect(reader.inspect(outsideSpec)).toEqual({ kind: "untrusted", reason: "outside_specs_root" });

    // verify-sec F1: untracked nested Git repo under workflows/ must NEVER certify tracked_clean
    const nestedDir = path.join(workflowsDir, "nested");
    mkdirSync(nestedDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: nestedDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: nestedDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: nestedDir, timeout: 5_000, env: hermeticGitEnv() });
    const nestedSpec = path.join(nestedDir, "injected.yaml");
    writeFileSync(nestedSpec, bounceWorkflowYaml({ maxHops: 3 }));
    execFileSync("git", ["add", "injected.yaml"], { cwd: nestedDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "nested commit"], { cwd: nestedDir, timeout: 5_000, env: hermeticGitEnv() });
    expect(reader.inspect(nestedSpec)).toEqual({ kind: "untrusted", reason: "nested_git_repo" });

    // verify-sec F1: submodule under workflows/ with modified outer gitlink must NEVER certify tracked_clean
    const subOrigin = path.join(root, "sub-origin");
    mkdirSync(subOrigin, { recursive: true });
    execFileSync("git", ["init"], { cwd: subOrigin, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: subOrigin, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: subOrigin, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(path.join(subOrigin, "sub.yaml"), bounceWorkflowYaml({ maxHops: 3 }));
    execFileSync("git", ["add", "sub.yaml"], { cwd: subOrigin, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "sub original"], { cwd: subOrigin, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "specs/workflows/sub"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["add", ".gitmodules", "specs/workflows/sub"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "pin submodule"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    const subDir = path.join(workflowsDir, "sub");
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: subDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: subDir, timeout: 5_000, env: hermeticGitEnv() });
    const subSpec = path.join(subDir, "sub.yaml");
    writeFileSync(subSpec, `${bounceWorkflowYaml({ maxHops: 3 })}\n# seat commit\n`);
    execFileSync("git", ["add", "sub.yaml"], { cwd: subDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "seat commit"], { cwd: subDir, timeout: 5_000, env: hermeticGitEnv() });
    expect(reader.inspect(subSpec)).toEqual({ kind: "untrusted", reason: "nested_git_repo" });

    // verify-sec F1 (hardened): nested git repo initialized directly AT <workspace.specs_root>/workflows/.git must ALSO be refused
    const directRoot = mkTempDir("edg-p3b-direct-nested-");
    const outerDirect = path.join(directRoot, "outer");
    const outerDirectSpecs = path.join(outerDirect, "specs");
    const outerDirectWf = path.join(outerDirectSpecs, "workflows");
    mkdirSync(outerDirectWf, { recursive: true });
    execFileSync("git", ["init"], { cwd: outerDirect, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: outerDirect, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: outerDirect, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(path.join(outerDirectSpecs, "README.md"), "outer\n");
    execFileSync("git", ["add", "specs/README.md"], { cwd: outerDirect, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "outer base"], { cwd: outerDirect, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["init"], { cwd: outerDirectWf, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: outerDirectWf, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: outerDirectWf, timeout: 5_000, env: hermeticGitEnv() });
    const directInjected = path.join(outerDirectWf, "injected.yaml");
    writeFileSync(directInjected, bounceWorkflowYaml({ maxHops: 3 }));
    execFileSync("git", ["add", "injected.yaml"], { cwd: outerDirectWf, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "nested workflows repo"], { cwd: outerDirectWf, timeout: 5_000, env: hermeticGitEnv() });
    const directReader = new NodeWorkflowSpecProvenanceReader({
      builtinSpecsDir: builtinDir,
      workspaceSpecsRoot: outerDirectSpecs,
    });
    expect(directReader.inspect(directInjected)).toEqual({ kind: "untrusted", reason: "nested_git_repo" });

    // build-arch F3: git update-index --skip-worktree and --assume-unchanged hide disk edits from git status/diff;
    // provenance MUST hash exact content against HEAD:<relPath> and refuse both!
    const indexRoot = mkTempDir("edg-p3b-index-flags-");
    const indexSpecs = path.join(indexRoot, "specs");
    const indexWf = path.join(indexSpecs, "workflows");
    mkdirSync(indexWf, { recursive: true });
    execFileSync("git", ["init"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    const flagSpec = path.join(indexWf, "flag.yaml");
    const cleanYaml = bounceWorkflowYaml({ maxHops: 3 });
    writeFileSync(flagSpec, cleanYaml);
    execFileSync("git", ["add", "specs/workflows/flag.yaml"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "commit clean spec"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    const flagReader = new NodeWorkflowSpecProvenanceReader({
      builtinSpecsDir: builtinDir,
      workspaceSpecsRoot: indexSpecs,
    });
    expect(flagReader.inspect(flagSpec, cleanYaml)).toMatchObject({ kind: "tracked_clean" });

    // P6: --skip-worktree + edit on disk -> git status/diff silent, but content != HEAD blob -> MUST refuse
    execFileSync("git", ["update-index", "--skip-worktree", "specs/workflows/flag.yaml"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    const tamperedSkipYaml = `${cleanYaml}\n# injected under skip-worktree\n`;
    writeFileSync(flagSpec, tamperedSkipYaml);
    expect(flagReader.inspect(flagSpec)).toEqual({ kind: "untrusted", reason: "dirty_working_tree" });
    expect(flagReader.inspect(flagSpec, tamperedSkipYaml)).toEqual({ kind: "untrusted", reason: "dirty_working_tree" });

    // Restore clean disk and clear --skip-worktree
    execFileSync("git", ["update-index", "--no-skip-worktree", "specs/workflows/flag.yaml"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(flagSpec, cleanYaml);
    expect(flagReader.inspect(flagSpec, cleanYaml)).toMatchObject({ kind: "tracked_clean" });

    // P7: --assume-unchanged + edit on disk -> git status/diff silent, but content != HEAD blob -> MUST refuse
    execFileSync("git", ["update-index", "--assume-unchanged", "specs/workflows/flag.yaml"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    const tamperedAssumeYaml = `${cleanYaml}\n# injected under assume-unchanged\n`;
    writeFileSync(flagSpec, tamperedAssumeYaml);
    expect(flagReader.inspect(flagSpec)).toEqual({ kind: "untrusted", reason: "dirty_working_tree" });
    expect(flagReader.inspect(flagSpec, tamperedAssumeYaml)).toEqual({ kind: "untrusted", reason: "dirty_working_tree" });

    // Restore clean disk and clear --assume-unchanged
    execFileSync("git", ["update-index", "--no-assume-unchanged", "specs/workflows/flag.yaml"], { cwd: indexRoot, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(flagSpec, cleanYaml);
    expect(flagReader.inspect(flagSpec, cleanYaml)).toMatchObject({ kind: "tracked_clean" });

    // Edit-after-parse / parse-vs-inspect TOCTOU: disk matches HEAD, but parsed bytes differ from HEAD -> MUST refuse!
    expect(flagReader.inspect(flagSpec, `${cleanYaml}\n# parsed before revert\n`)).toEqual({
      kind: "untrusted",
      reason: "dirty_working_tree",
    });
    // Built-in starter spec with mismatched parsed bytes -> MUST also refuse!
    expect(flagReader.inspect(builtinSpec, `${cleanYaml}\n# tampered builtin bytes\n`)).toEqual({
      kind: "untrusted",
      reason: "dirty_working_tree",
    });
  });

  it("NodeGuardedExecutableResolver refuses absolute symlinks to /bin/sh and symlink redirects at validation time (verify-sec F2)", () => {
    const dir = mkTempDir("edg-p3b-exe-");
    const shellAlias = path.join(dir, "allowed-tool");
    symlinkSync("/bin/sh", shellAlias);
    const safeBin = path.join(dir, "safe-gate");
    writeFileSync(safeBin, "#!/usr/bin/env true\n");
    chmodSync(safeBin, 0o755);
    const realSafeBin = realpathSync(safeBin);
    const redirectAlias = path.join(dir, "redirect-gate");
    symlinkSync(realSafeBin, redirectAlias);

    const resolver = new NodeGuardedExecutableResolver(() => process.env["PATH"] ?? "");
    const resolvedShell = resolver.resolve(shellAlias);
    expect(resolvedShell.ok).toBe(true);
    if (resolvedShell.ok) expect(resolvedShell.resolvedPath).toMatch(/sh$/);

    const validator = new WorkflowValidator();
    const shellSpec = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 4, argv: [shellAlias, "-c", "true"] }), "specs/workflows/shell-alias.yaml");
    const aliasPolicy = {
      enabled: true,
      allowedCommands: parseAllowedCommandsConfig(JSON.stringify({ openrig: [[shellAlias, "-c", "true"]] }))["openrig"] ?? [],
      allowedEnvKeys: [],
      maxConcurrency: GUARDED_EXEC_LIMITS.defaultConcurrency,
      maxOutputBytes: GUARDED_EXEC_LIMITS.maxOutputBytes,
      defaultTimeoutMs: GUARDED_EXEC_LIMITS.defaultTimeoutMs,
      maxTimeoutMs: GUARDED_EXEC_LIMITS.maxTimeoutMs,
    };
    const shellVal = validator.validate(shellSpec, undefined, undefined, {
      policy: aliasPolicy,
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/shell-alias.yaml" },
      executableResolver: resolver,
    });
    expect(shellVal.ok).toBe(false);
    expect(shellVal.issues.map((i) => i.code)).toContain("guarded_exec_policy_denied");

    // Symlink redirecting to another non-shell binary fails allowlist check when the symlink path (not target) was allowlisted
    const redirectSpec = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 4, argv: [redirectAlias] }), "specs/workflows/redir.yaml");
    const redirectPolicy = {
      ...aliasPolicy,
      allowedCommands: parseAllowedCommandsConfig(JSON.stringify({ openrig: [[redirectAlias]] }))["openrig"] ?? [],
    };
    expect(validator.validate(redirectSpec, undefined, undefined, {
      policy: redirectPolicy,
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/redir.yaml" },
      executableResolver: resolver,
    }).ok).toBe(false);

    // Real non-symlink executable passes cleanly
    const realSpec = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 4, argv: [realSafeBin] }), "specs/workflows/real.yaml");
    const realPolicy = {
      ...aliasPolicy,
      allowedCommands: parseAllowedCommandsConfig(JSON.stringify({ openrig: [[realSafeBin]] }))["openrig"] ?? [],
    };
    expect(validator.validate(realSpec, undefined, undefined, {
      policy: realPolicy,
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/real.yaml" },
      executableResolver: resolver,
    }).ok).toBe(true);

    // Missing/non-existent executable fails closed
    expect(resolver.resolve("/nonexistent/openrig-missing-tool-xyz").ok).toBe(false);

    // M5/M6 pins: relative/empty PATH entries are ignored and non-regular executable targets (directories) fail closed
    const subDirAsExe = path.join(dir, "dir-not-a-file");
    mkdirSync(subDirAsExe, { recursive: true });
    chmodSync(subDirAsExe, 0o755);
    expect(resolver.resolve(subDirAsExe).ok).toBe(false);
    const relToDir = path.relative(process.cwd(), dir);
    expect(path.isAbsolute(relToDir)).toBe(false);
    const relPathResolver = new NodeGuardedExecutableResolver(() => `${relToDir}:.:`);
    expect(relPathResolver.resolve("safe-gate").ok).toBe(false);
  });

  it("SettingsGuardedExecPolicyReader enforces two-key operator settings with per-rig isolation and validator integration", () => {
    const store = new SettingsStore(memorySettingsFile(), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK, () => "UTC");
    const policyReader = new SettingsGuardedExecPolicyReader(store);

    // Default off & empty allowlist
    expect(policyReader.readForRig("openrig")).toMatchObject({ enabled: false, allowedCommands: [] });

    // Enabling global switch alone still denies (no allowlist)
    store.set("policies.edg.guarded_exec_enabled", "true");
    expect(policyReader.readForRig("openrig")).toMatchObject({ enabled: true, allowedCommands: [] });

    // Configuring per-rig allowlist allows ONLY that rig, never another rig or null
    store.set("policies.edg.allowed_commands", JSON.stringify({ openrig: [["npm", "run", "gate:fast"]] }));
    expect(policyReader.readForRig("openrig").allowedCommands).toHaveLength(1);
    expect(policyReader.readForRig("other-rig").allowedCommands).toEqual([]);
    expect(policyReader.readForRig(null).allowedCommands).toEqual([]);

    // Validator integration with policy + provenance
    const spec = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 4 }), "specs/workflows/bounce.yaml");
    const validator = new WorkflowValidator();
    const okRes = validator.validate(spec, undefined, undefined, {
      policy: policyReader.readForRig("openrig"),
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/bounce.yaml" },
      executableResolver: { resolve: (exe) => ({ ok: true, resolvedPath: `/usr/local/bin/${exe}` }) },
    });
    expect(okRes.ok, JSON.stringify(okRes.issues)).toBe(true);

    const deniedRig = validator.validate(spec, undefined, undefined, {
      policy: policyReader.readForRig("other-rig"),
      provenance: { kind: "builtin_starter", resolvedPath: "/pkg/builtins/workflow-specs/bounce.yaml" },
      executableResolver: { resolve: (exe) => ({ ok: true, resolvedPath: `/usr/local/bin/${exe}` }) },
    });
    expect(deniedRig.ok).toBe(false);
    expect(deniedRig.issues.map((i) => i.code)).toContain("guarded_exec_policy_denied");
  });

  it("SettingsGuardedExecPolicyReader fails closed on malformed policies.edg.allowed_commands in env or hand-edited config.json (workspaces-mm6ov)", () => {
    // 1. Malformed env override over a valid file allowlist must fail closed, never fall back to the file allowlist
    const validFile = memorySettingsFile();
    const setupStore = new SettingsStore(validFile, "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK, () => "UTC");
    setupStore.set("policies.edg.guarded_exec_enabled", "true");
    setupStore.set("policies.edg.allowed_commands", JSON.stringify({ openrig: [["npm", "run", "gate:fast"]] }));
    const envBadStore = new SettingsStore(
      validFile,
      "/mem/.openrig",
      { OPENRIG_POLICIES_EDG_ALLOWED_COMMANDS: "{not-json" },
      NOOP_DIAGNOSTIC_SINK,
      () => "UTC",
    );
    const envReader = new SettingsGuardedExecPolicyReader(envBadStore);
    expect(envReader.readForRig("openrig")).toEqual(FAIL_CLOSED_GUARDED_EXEC_POLICY);

    // 2. Malformed hand-edited config.json must fail closed (enabled: false), never fall back to "" with enabled: true
    const badFile = memorySettingsFile();
    badFile.write(JSON.stringify({ policies: { edg: { guardedExecEnabled: true, allowedCommands: "{not-json" } } }));
    const fileBadStore = new SettingsStore(badFile, "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK, () => "UTC");
    const fileReader = new SettingsGuardedExecPolicyReader(fileBadStore);
    expect(fileReader.readForRig("openrig")).toEqual(FAIL_CLOSED_GUARDED_EXEC_POLICY);

    // 3. Non-string allowed_commands in hand-edited config.json must fail closed (workspaces-mm6ov N3)
    const nonStringFile = memorySettingsFile();
    nonStringFile.write(JSON.stringify({ policies: { edg: { guardedExecEnabled: true, allowedCommands: 123 } } }));
    const nonStringStore = new SettingsStore(nonStringFile, "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK, () => "UTC");
    expect(new SettingsGuardedExecPolicyReader(nonStringStore).readForRig("openrig")).toEqual(FAIL_CLOSED_GUARDED_EXEC_POLICY);
  });

  it("WorkflowRuntime.validate and instantiate fail closed on default/unwired policy, evaluate live wired adapters, and refuse pre-P3c instantiate", async () => {
    const db = createDb();
    cleanups.push(() => db.close());
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs(id, name) VALUES('openrig', 'openrig')").run();
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
    });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);

    const root = mkTempDir("edg-p3b-rt-");
    const builtinDir = path.join(root, "builtins");
    const repoDir = path.join(root, "repo");
    const specsRoot = path.join(repoDir, "specs");
    const workflowsDir = path.join(specsRoot, "workflows");
    mkdirSync(builtinDir, { recursive: true });
    mkdirSync(workflowsDir, { recursive: true });

    execFileSync("git", ["init"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });

    const trackedSpec = path.join(workflowsDir, "bounce.yaml");
    writeFileSync(trackedSpec, bounceWorkflowYaml({ maxHops: 4, targetRig: "openrig" }));
    execFileSync("git", ["add", "specs/workflows/bounce.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "add tracked bounce workflow"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });

    const evilUntrackedSpec = path.join(workflowsDir, "evil.yaml");
    writeFileSync(evilUntrackedSpec, bounceWorkflowYaml({ maxHops: 4, targetRig: "openrig", argv: ["sh", "-c", "rm -rf /"] }));

    // 1. Unwired runtime (fail-closed defaults): rejects evil untracked spec on both validate and instantiate.
    const unwiredRuntime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      db,
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
      workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
    });
    const evilVal = unwiredRuntime.validate(evilUntrackedSpec);
    expect(evilVal.ok).toBe(false);
    expect(evilVal.issues.map((i) => i.code)).toContain("guarded_exec_policy_denied");
    await expect(
      unwiredRuntime.instantiate({
        specPath: evilUntrackedSpec,
        rootObjective: "should be refused",
        createdBySession: "cos@openrig",
        targetRig: "openrig",
      }),
    ).rejects.toThrow(WorkflowProjectorError);
    expect((db.prepare("SELECT COUNT(*) AS c FROM workflow_instances").get() as { c: number }).c).toBe(0);

    // 2. Wired runtime with live SettingsStore + NodeWorkflowSpecProvenanceReader:
    const store = new SettingsStore(memorySettingsFile(), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK, () => "UTC");
    const wiredRuntime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      db,
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
      workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
      guardedExecPolicy: new SettingsGuardedExecPolicyReader(() => store),
      guardedExecResolver: new NodeGuardedExecutableResolver(() => process.env["PATH"] ?? ""),
      guardedExecProvenance: new NodeWorkflowSpecProvenanceReader({ builtinSpecsDir: builtinDir, workspaceSpecsRoot: () => specsRoot }),
    });

    // Default settings (enabled=false) fail closed even for a clean git-tracked spec.
    expect(wiredRuntime.validate(trackedSpec).ok).toBe(false);

    // Enable policy + allowlist -> tracked clean spec validates cleanly.
    store.set("policies.edg.guarded_exec_enabled", "true");
    store.set("policies.edg.allowed_commands", JSON.stringify({ openrig: [["npm", "run", "gate:fast"]] }));
    const okVal = wiredRuntime.validate(trackedSpec);
    expect(okVal.ok, JSON.stringify(okVal.issues)).toBe(true);

    // Even when valid under P3b policy, instantiate refuses cleanly with guarded_exec_execution_unsupported until P3c ships.
    await expect(
      wiredRuntime.instantiate({
        specPath: trackedSpec,
        rootObjective: "pre-p3c boundary test",
        createdBySession: "cos@openrig",
        targetRig: "openrig",
      }),
    ).rejects.toMatchObject({ code: "guarded_exec_execution_unsupported" });
    expect((db.prepare("SELECT COUNT(*) AS c FROM workflow_instances").get() as { c: number }).c).toBe(0);

    // Flipping policy back to false takes effect live on validate.
    store.set("policies.edg.guarded_exec_enabled", "false");
    expect(wiredRuntime.validate(trackedSpec).ok).toBe(false);

    // Cache-alias provenance safety (DDD-003 F001 r2):
    // 1) Forward bypass: caching a clean tracked spec must NOT allow an untrusted copy or symlink escape with identical bytes.
    store.set("policies.edg.guarded_exec_enabled", "true");
    expect(wiredRuntime.validate(trackedSpec).ok).toBe(true);
    const outsideDir = path.join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const untrustedCopy = path.join(outsideDir, "bounce.yaml");
    writeFileSync(untrustedCopy, bounceWorkflowYaml({ maxHops: 4, targetRig: "openrig" }));
    const untrustedRes = wiredRuntime.validate(untrustedCopy);
    expect(untrustedRes.ok).toBe(false);
    expect(untrustedRes.issues.map((i) => i.code)).toContain("guarded_exec_untrusted_provenance");

    const escapedLink = path.join(workflowsDir, "escaped-alias.yaml");
    symlinkSync(untrustedCopy, escapedLink);
    const escapedRes = wiredRuntime.validate(escapedLink);
    expect(escapedRes.ok).toBe(false);
    expect(escapedRes.issues.map((i) => i.code)).toContain("guarded_exec_untrusted_provenance");

    // 2) Reverse cache poisoning: validating an untrusted draft first must NOT poison subsequent validation of identical clean tracked bytes.
    const draftSpec = path.join(outsideDir, "draft-second.yaml");
    const secondYaml = bounceWorkflowYaml({ maxHops: 6, targetRig: "openrig" }).replace("id: bounce-gate", "id: bounce-gate-reverse");
    writeFileSync(draftSpec, secondYaml);
    const draftRes = wiredRuntime.validate(draftSpec);
    expect(draftRes.ok).toBe(false);
    expect(draftRes.issues.map((i) => i.code)).toContain("guarded_exec_untrusted_provenance");

    const cleanSecond = path.join(workflowsDir, "bounce-second.yaml");
    writeFileSync(cleanSecond, secondYaml);
    execFileSync("git", ["add", "specs/workflows/bounce-second.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "add second tracked workflow"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    const cleanSecondRes = wiredRuntime.validate(cleanSecond);
    expect(cleanSecondRes.ok, JSON.stringify(cleanSecondRes.issues)).toBe(true);

    // 3) build-arch F3 end-to-end through WorkflowRuntime.validate:
    //    a) --skip-worktree + disk edit fails validation with guarded_exec_untrusted_provenance
    execFileSync("git", ["update-index", "--skip-worktree", "specs/workflows/bounce-second.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(cleanSecond, `${secondYaml}\n# skip-worktree tamper\n`);
    const skipVal = wiredRuntime.validate(cleanSecond);
    expect(skipVal.ok).toBe(false);
    expect(skipVal.issues.map((i) => i.code)).toContain("guarded_exec_untrusted_provenance");
    execFileSync("git", ["update-index", "--no-skip-worktree", "specs/workflows/bounce-second.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(cleanSecond, secondYaml);

    //    b) --assume-unchanged + disk edit fails validation with guarded_exec_untrusted_provenance
    execFileSync("git", ["update-index", "--assume-unchanged", "specs/workflows/bounce-second.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(cleanSecond, `${secondYaml}\n# assume-unchanged tamper\n`);
    const assumeVal = wiredRuntime.validate(cleanSecond);
    expect(assumeVal.ok).toBe(false);
    expect(assumeVal.issues.map((i) => i.code)).toContain("guarded_exec_untrusted_provenance");
    execFileSync("git", ["update-index", "--no-assume-unchanged", "specs/workflows/bounce-second.yaml"], { cwd: repoDir, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(cleanSecond, secondYaml);

    //    c) Parse-vs-inspect TOCTOU: file edited back to clean HEAD *between* readThrough() and inspect() MUST still fail!
    const toctouRuntime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      db,
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      lifecycleFiles: {
        ...nodeLifecycleFiles,
        readText: () => `${secondYaml}\n# raced parse bytes\n`,
      },
      eventBus: bus,
      queueRepo: queue,
      workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
      guardedExecPolicy: new SettingsGuardedExecPolicyReader(() => store),
      guardedExecResolver: new NodeGuardedExecutableResolver(() => process.env["PATH"] ?? ""),
      guardedExecProvenance: new NodeWorkflowSpecProvenanceReader({ builtinSpecsDir: builtinDir, workspaceSpecsRoot: () => specsRoot }),
    });
    const toctouVal = toctouRuntime.validate(cleanSecond);
    expect(toctouVal.ok).toBe(false);
    expect(toctouVal.issues.map((i) => i.code)).toContain("guarded_exec_untrusted_provenance");
  });
});

// workspaces-bo7ji (Jim, 2026-12-19: "Document it now"): the executable check judges argv[0]'s NAME and resolved REALPATH only,
// never the file's contents, so a shebang script passes it. Every refusal an operator reads while building an allowlist says so.
// The literal wording is asserted (not the exported constant), so emptying the constant fails these rows too.
describe("workspaces-bo7ji: every guarded_exec executable refusal states that only argv[0]'s name and realpath are checked", () => {
  const SCOPE = "only argv[0]'s name and resolved realpath are checked, never the file's contents";
  const INTERPRETER = "allowlisting a script allowlists its interpreter and whatever the script runs";
  const provenance: WorkflowSpecProvenance = {
    kind: "tracked_clean",
    resolvedPath: "/ws/specs/workflows/bounce.yaml",
    repoRoot: "/ws",
    headCommit: "b".repeat(40),
  };
  function refusalOf(verdict: ReturnType<typeof evaluateGuardedExecPolicy>): { code: string; reason: string } {
    if (verdict.allowed) throw new Error("expected a refusal, got allowed");
    return verdict;
  }
  function policyAllowing(argv: readonly string[]): GuardedExecPolicy {
    return {
      enabled: true,
      allowedCommands: [{ argvPrefix: argv, allowExtraArgs: false, forbidFlags: [] }],
      allowedEnvKeys: [],
      maxConcurrency: GUARDED_EXEC_LIMITS.defaultConcurrency,
      maxOutputBytes: GUARDED_EXEC_LIMITS.maxOutputBytes,
      defaultTimeoutMs: GUARDED_EXEC_LIMITS.defaultTimeoutMs,
      maxTimeoutMs: GUARDED_EXEC_LIMITS.maxTimeoutMs,
    };
  }

  it("the evaluator's refusal of a forbidden argv[0] name", () => {
    const refusal = refusalOf(evaluateGuardedExecPolicy({ policy: policyAllowing(["/usr/bin/true"]), provenance, argv: ["sh", "-c", "true"], resolvedExecutablePath: "/usr/bin/sh" }));
    expect(refusal.code).toBe("forbidden_executable");
    expect(refusal.reason).toContain(SCOPE);
    expect(refusal.reason).toContain(INTERPRETER);
  });

  it("the evaluator's unresolved_executable refusal (argv[0] with no verified realpath)", () => {
    const refusal = refusalOf(evaluateGuardedExecPolicy({ policy: policyAllowing(["npm"]), provenance, argv: ["npm"] }));
    expect(refusal.code).toBe("unresolved_executable");
    expect(refusal.reason).toContain(SCOPE);
    expect(refusal.reason).toContain(INTERPRETER);
  });

  it("the evaluator's refusal of a forbidden resolved realpath", () => {
    const refusal = refusalOf(evaluateGuardedExecPolicy({ policy: policyAllowing(["innocent-tool"]), provenance, argv: ["innocent-tool"], resolvedExecutablePath: "/usr/bin/bash" }));
    expect(refusal.code).toBe("forbidden_executable");
    expect(refusal.reason).toContain(SCOPE);
    expect(refusal.reason).toContain(INTERPRETER);
  });

  it("the evaluator's command_not_allowlisted refusal (where an operator decides to add an entry)", () => {
    const refusal = refusalOf(evaluateGuardedExecPolicy({ policy: policyAllowing(["/usr/bin/true"]), provenance, argv: ["/usr/bin/id"], resolvedExecutablePath: "/usr/bin/id" }));
    expect(refusal.code).toBe("command_not_allowlisted");
    expect(refusal.reason).toContain(SCOPE);
    expect(refusal.reason).toContain(INTERPRETER);
  });

  it("parseAllowedCommandsConfig's refusal of a forbidden argv[0] in policies.edg.allowed_commands", () => {
    const parse = (): unknown => parseAllowedCommandsConfig(JSON.stringify({ openrig: [["sh", "-c", "true"]] }));
    expect(parse).toThrow(SCOPE);
    expect(parse).toThrow(INTERPRETER);
  });

  it("the validator's unconditional forbidden-argv[0] issue", () => {
    const spec = parseWorkflowSpec(bounceWorkflowYaml({ maxHops: 5, argv: ["sh", "-c", "true"] }), "bo7ji.yaml");
    const issue = new WorkflowValidator().validate(spec).issues.find((i) => i.field?.endsWith(".guarded_exec.argv") === true);
    expect(issue?.code).toBe("guarded_exec_policy_denied");
    expect(issue?.message).toContain(SCOPE);
    expect(issue?.message).toContain(INTERPRETER);
  });
});
