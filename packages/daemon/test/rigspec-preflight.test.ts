import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import nodePath from "node:path";
import os from "node:os";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { RigSpecPreflight } from "../src/domain/rigspec-preflight.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import type { CwdFs, PathKind } from "../src/domain/cwd-resolution.js";
import type { LegacyRigSpec as RigSpec } from "../src/domain/legacy-rigspec-types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";

function setupDb(): Database.Database {
  const db = createDb();
  migrate(db, [coreSchema, bindingsSessionsSchema, nodeSpecFieldsSchema, rigArchiveSchema]);
  return db;
}

function mockTmux(sessionExists: Record<string, boolean> = {}): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    probeSession: probeSessionFromHasSession, hasSession: vi.fn((name: string) => Promise.resolve(sessionExists[name] ?? false)),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: () => Promise.resolve({ ok: true as const }),
    get submitInput() { return submitAlias(this); },
    sendKeys: () => Promise.resolve({ ok: true as const }),
  });
}

function validSpec(overrides?: Partial<RigSpec>): RigSpec {
  return {
    schemaVersion: 1,
    name: "r99",
    version: "1.0.0",
    nodes: [
      { id: "worker", runtime: "claude-code", cwd: "/" },
    ],
    edges: [],
    ...overrides,
  };
}

describe("RigSpecPreflight", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  });

  afterEach(() => {
    db.close();
  });

  function createPreflight(opts?: { tmux?: TmuxAdapter; hostKind?: "tmux" | "hc"; exec?: ExecFn; cwdFs?: CwdFs }) {
    return new RigSpecPreflight({
      rigRepo,
      tmuxAdapter: opts?.tmux ?? mockTmux(),
      host: fixedHostEnvironment({ hostKind: opts?.hostKind ?? "tmux" }),
      cwdFs: opts?.cwdFs ?? nodeCwdFs,
      probeExec: nodeRuntimeProbeExec(opts?.exec ?? (() => Promise.resolve(""))),
    });
  }

  // workspaces-iqdj: the seat cwd look answers in the rule's words; a cwd that is there but is not a folder, or cannot be looked at, is refused.
  it.each<[string, PathKind, string | null]>([
    ["a folder", { kind: "directory" }, null],
    ["a file", { kind: "other" }, "cwd '/seat' is not a directory for node 'worker'"],
    ["unreadable", { kind: "unreadable", reason: "EACCES" }, "cwd '/seat' is not accessible for node 'worker'"],
    ["gone between the two looks", { kind: "absent" }, "cwd '/seat' is not accessible for node 'worker'"],
    ["under a file", { kind: "parent_not_directory" }, "cwd '/seat' is not accessible for node 'worker'"],
  ])("seat cwd that is %s", async (_what, found, error) => {
    const cwdFs: CwdFs = { exists: () => true, kindFollowingLinks: () => found, kindOfEntry: () => found };
    const result = await createPreflight({ cwdFs }).check(validSpec({ nodes: [{ id: "worker", runtime: "claude-code", cwd: "/seat" }] }));
    expect(result.errors.filter((e) => e.startsWith("cwd "))).toEqual(error ? [error] : []);
  });

  it("all checks pass -> { ready: true, warnings: [], errors: [] }", async () => {
    const pf = createPreflight();
    const result = await pf.check(validSpec());
    expect(result.ready).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("rig name collision -> error", async () => {
    rigRepo.createRig("r99"); // collision
    const pf = createPreflight();
    const result = await pf.check(validSpec());
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("r99"))).toBe(true);
  });

  it("M1 A1 — a rig named a virtual-domain token ('external') is REFUSED (rig-slot reserved rail)", async () => {
    const pf = createPreflight();
    const result = await pf.check(validSpec({ name: "external" }));
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("external") && /reserved|virtual-domain/i.test(e))).toBe(true);
  });

  it("tmux session name collision -> error", async () => {
    const tmux = mockTmux({ "r99-worker": true });
    const pf = createPreflight({ tmux });
    const result = await pf.check(validSpec());
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("r99-worker"))).toBe(true);
  });

  it("a seat host that does not answer is NOT 'no such session': preflight refuses to say the name is free (OF-177)", async () => {
    const dark = Object.assign(mockTmux(), { probeSession: () => Promise.resolve({ state: "transport_unavailable" as const, cause: "hc core not reachable" }) });
    const result = await createPreflight({ tmux: dark, hostKind: "hc" }).check(validSpec());
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("r99-worker") && e.includes("did not answer"))).toBe(true);
    expect(result.errors.some((e) => /^tmux session '.*' already exists for node/.test(e))).toBe(false);
  });

  it("control: the same host answering 'absent' lets the name through", async () => {
    const live = Object.assign(mockTmux(), { probeSession: () => Promise.resolve({ state: "absent" as const }) });
    const result = await createPreflight({ tmux: live, hostKind: "hc" }).check(validSpec());
    expect(result.errors).toEqual([]);
  });

  it("derived session name is normalized for ordinary rig names", async () => {
    const spec = validSpec({ name: "badname" });
    const pf = createPreflight();
    const result = await pf.check(spec);
    expect(result.errors.some((e) => e.includes("session name"))).toBe(false);
  });

  it("node cwd doesn't exist -> error", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/nonexistent/path/xyz" }],
    });
    const pf = createPreflight();
    const result = await pf.check(spec);
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("/nonexistent/path/xyz"))).toBe(true);
  });

  it("claude-code probes 'claude --version' (exact command)", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const pf = createPreflight({ exec });
    await pf.check(validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/" }],
    }));
    const claudeCall = exec.mock.calls.find((c: unknown[]) => (c[0] as string).includes("claude"));
    expect(claudeCall).toBeDefined();
    expect(must(claudeCall)[0]).toBe("claude --version");
  });

  it("codex probes 'codex --version' (exact command)", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const pf = createPreflight({ exec });
    await pf.check(validSpec({
      nodes: [{ id: "worker", runtime: "codex", cwd: "/" }],
    }));
    const codexCall = exec.mock.calls.find((c: unknown[]) => (c[0] as string).includes("codex"));
    expect(codexCall).toBeDefined();
    expect(must(codexCall)[0]).toBe("codex --version");
  });

  it("refuses retired OMP runtime for a legacy rig", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const pf = createPreflight({ exec });
    const result = await pf.check(validSpec({ nodes: [{ id: "worker", runtime: "omp", cwd: "/" }] }));
    expect(result.ready).toBe(false);
    expect(exec).not.toHaveBeenCalledWith("omp --version");
    expect(exec).not.toHaveBeenCalledWith("pi --version");
  });

  it("runtime not available -> error", async () => {
    const exec = vi.fn<ExecFn>().mockRejectedValue(new Error("not found"));
    const pf = createPreflight({ exec });
    const result = await pf.check(validSpec());
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("claude-code"))).toBe(true);
  });

  // workspaces-ca02.8: the availability error and the Pi notice are the describer's answers, never a code read in the domain.
  function describedPreflight(described: { detail: string; executableMissing: boolean }) {
    return new RigSpecPreflight({
      rigRepo, tmuxAdapter: mockTmux(), host: fixedHostEnvironment({ hostKind: "tmux" }), cwdFs: nodeCwdFs,
      probeExec: { run: () => Promise.reject(Object.assign(new Error("private-output"), { code: "ENOENT" })), describeFailure: () => ({ ...described, noSuchProgram: false }) },
    });
  }

  it("a runtime that is not available is reported in the describer's words (workspaces-ca02.8)", async () => {
    const result = await describedPreflight({ detail: "described-detail", executableMissing: false }).check(validSpec());
    expect(result.ready).toBe(false);
    expect(result.errors.find((e) => e.includes("claude-code"))).toContain("--version failed: described-detail)");
    expect(result.errors.join("\n")).not.toContain("private-output");
  });

  it("the Pi notice says not found only when the describer says the executable is missing (workspaces-ca02.8)", async () => {
    const pi = validSpec({ nodes: [{ id: "worker", runtime: "pi", cwd: "/" }] });
    const missing = await describedPreflight({ detail: "described-detail", executableMissing: true }).check(pi);
    expect(missing.warnings.join("\n")).toContain("Pi was not found on the daemon's PATH ('pi --version': described-detail)");
    const present = await describedPreflight({ detail: "ENOENT", executableMissing: false }).check(pi);
    expect(present.warnings.join("\n")).toContain("Pi version unknown ('pi --version' failed: ENOENT)");
  });

  it("reports old Pi versions in legacy preflight without blocking", async () => {
    const pf = createPreflight({ exec: () => Promise.resolve("0.73.1") });
    const result = await pf.check(validSpec({ nodes: [{ id: "worker", runtime: "pi", cwd: "/" }] }));
    expect(result.ready).toBe(true);
    expect(result.warnings.join("\n")).toContain("older than OpenRig's tested baseline");
  });

  it("cwd points to a file -> error", async () => {
    // /etc/hosts is a file, not a directory
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/etc/hosts" }],
    });
    const pf = createPreflight();
    const result = await pf.check(spec);
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("/etc/hosts") && e.includes("directory"))).toBe(true);
  });

  it("cwd points to a directory -> passes cwd check", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/tmp" }],
    });
    const pf = createPreflight();
    const result = await pf.check(spec);
    // Should not have a cwd error (may have other errors like session name)
    expect(result.errors.filter((e) => e.includes("cwd") || e.includes("/tmp"))).toHaveLength(0);
  });

  it("multiple errors reported (2 bad cwds -> 2 errors)", async () => {
    const spec = validSpec({
      nodes: [
        { id: "worker-a", runtime: "claude-code", cwd: "/bad/path/a" },
        { id: "worker-b", runtime: "claude-code", cwd: "/bad/path/b" },
      ],
    });
    const pf = createPreflight();
    const result = await pf.check(spec);
    expect(result.errors.filter((e) => e.includes("/bad/path")).length).toBe(2);
  });

  it.each([
    ["surfaceHint", { surfaceHint: "tab:main" }],
    ["workspace", { workspace: "review" }],
  ])("spec with a %s layout hint -> no warning and no error (cmux was removed; the hint is inert)", async (_name, hint) => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/", ...hint }],
    });
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const pf = createPreflight({ exec });
    const result = await pf.check(spec);
    expect(result).toEqual({ ready: true, warnings: [], errors: [] });
    expect(exec).not.toHaveBeenCalledWith(expect.stringContaining("cmux"));
  });

  it("node with no cwd -> no cwd check (passes)", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code" }], // no cwd
    });
    const pf = createPreflight();
    const result = await pf.check(spec);
    expect(result.errors.filter((e) => e.includes("cwd"))).toHaveLength(0);
  });

  it("tmux session name collision detected (derived name exists)", async () => {
    const tmux = mockTmux({ "r99-worker": true });
    const pf = createPreflight({ tmux });
    const result = await pf.check(validSpec());
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("tmux") || e.includes("session"))).toBe(true);
  });

});

// -- Rebooted rig preflight (AgentSpec reboot) --

import { rigPreflight, type RigPreflightInput } from "../src/domain/rigspec-preflight.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { GuardedRigSpecFsOps } from "../src/domain/agent-resolver.js";
import type { RigSpec as PodRigSpec } from "../src/domain/rigspec-types.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

function mockFs(files: Record<string, string>): GuardedRigSpecFsOps {
  return lexicalAgentFs({
    readFile: (p: string) => { if (p in files) return must(files[p]); throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  });
}

function validAgentYaml(name: string, opts?: { profiles?: string }): string {
  const profiles = opts?.profiles ?? "profiles:\n  default:\n    uses:\n      skills: []";
  return `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\n${profiles}`;
}

function makeRigYaml(overrides?: Partial<PodRigSpec>): string {
  const spec: PodRigSpec = {
    version: "0.2", name: "test-rig",
    pods: [{
      id: "dev", label: "Dev",
      members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }],
      edges: [],
    }],
    edges: [],
    ...overrides,
  };
  return RigSpecCodec.serialize(spec);
}

const RIG_ROOT = "/project/rigs/my-rig";
// OF-63: preflight now refuses a seat cwd that is not an existing directory; these fixtures are about other checks, so they launch into one that exists.
const EXISTING_CWD = os.tmpdir();

describe("Rebooted rig preflight", () => {
  it("uses the host's Codex home in profile failure guidance", async () => {
    const files: Record<string, string> = { [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl") };
    const rigSpecYaml = makeRigYaml({ pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "codex", cwd: ".", codexConfigProfile: "private-profile" }], edges: [] }] });
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment({ environment: { CODEX_HOME: "/host-selected-codex" } }), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml, rigRoot: RIG_ROOT, cwdOverride: EXISTING_CWD, fsOps: mockFs(files), probeExec: nodeRuntimeProbeExec(() => Promise.reject(new Error("invalid"))), probeCodexProfile: () => Promise.resolve({ kind: "failed", reason: "invalid" }) });
    expect(result.ready).toBe(false);
    expect(result.errors.join("\n")).toContain("/host-selected-codex/private-profile.config.toml");
  });

  it("resolves a selector-only profile from the configured managed skill catalog", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-preflight-skill-catalog-"));
    try {
      const rigRoot = nodePath.join(root, "rig");
      const catalog = nodePath.join(root, "managed-skills");
      const project = nodePath.join(root, "project");
      fs.mkdirSync(nodePath.join(rigRoot, "agents", "impl"), { recursive: true });
      fs.mkdirSync(nodePath.join(rigRoot, "agents", "shared"), { recursive: true });
      fs.mkdirSync(nodePath.join(catalog, "topology-skill"), { recursive: true });
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(
        nodePath.join(rigRoot, "agents", "impl", "agent.yaml"),
        `name: impl
version: "1.0.0"
imports:
  - ref: local:../shared
resources:
  skills: []
profiles:
  default:
    uses:
      skills: [topology-skill]
  missing:
    uses:
      skills: [absent-skill]
`,
      );
      fs.writeFileSync(
        nodePath.join(rigRoot, "agents", "shared", "agent.yaml"),
        "name: shared\nversion: \"1.0.0\"\nresources:\n  skills: []\nprofiles: {}\n",
      );
      fs.writeFileSync(nodePath.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
      fs.writeFileSync(
        nodePath.join(catalog, "topology-skill", "SKILL.md"),
        "---\nname: topology-skill\ndescription: Use when testing selector-only preflight.\n---\n\n# Topology skill\n",
      );
      const gitEnv = hermeticGitEnv();
      execFileSync("git", ["-C", root, "init", "-q"], { env: gitEnv });
      execFileSync("git", ["-C", root, "config", "user.email", "test@openrig.invalid"], { env: gitEnv });
      execFileSync("git", ["-C", root, "config", "user.name", "OpenRig Test"], { env: gitEnv });
      execFileSync("git", ["-C", root, "add", "."], { env: gitEnv });
      execFileSync("git", ["-C", root, "commit", "-qm", "fixture"], { env: gitEnv });

      const rigSpecYaml = makeRigYaml({
        pods: [{
          id: "dev", label: "Dev",
          members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "codex", cwd: project }],
          edges: [],
        }],
      });
      const input: RigPreflightInput = {
        host: fixedHostEnvironment(),
        catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
        rigSpecYaml,
        rigRoot,
        fsOps: lexicalAgentFs({
          readFile: (path: string) => fs.readFileSync(path, "utf-8"),
          exists: (path: string) => fs.existsSync(path),
        }),
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRoot: catalog,
      };

      const result = await rigPreflight(input);

      expect(result.ready, JSON.stringify(result.errors)).toBe(true);
      expect(result.errors).toEqual([]);

      const missingResult = await rigPreflight({
        ...input,
        rigSpecYaml: makeRigYaml({
          pods: [{
            id: "dev", label: "Dev",
            members: [{ id: "impl", agentRef: "local:agents/impl", profile: "missing", runtime: "codex", cwd: project }],
            edges: [],
          }],
        }),
      });
      expect(missingResult.ready).toBe(false);
      expect(missingResult.errors).toContain('dev.impl: Profile uses skills: "absent-skill" not found in resource pool');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // T5: resolves all agent refs
  it("resolves all agent refs successfully", async () => {
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: makeRigYaml(), rigRoot: RIG_ROOT, cwdOverride: EXISTING_CWD, fsOps: mockFs(files) });
    expect(result.ready).toBe(true);
    expect(result.errors).toEqual([]);
  });

  // T5b: missing profile surfaces in preflight
  it("catches missing profile", async () => {
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const rigYaml = makeRigYaml({
      pods: [{
        id: "dev", label: "Dev",
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "nonexistent", runtime: "claude-code", cwd: "." }],
        edges: [],
      }],
    });
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: rigYaml, rigRoot: RIG_ROOT, fsOps: mockFs(files) });
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("nonexistent") && e.includes("not found"))).toBe(true);
  });

  // T5c: invalid restore-policy narrowing surfaces
  it("catches invalid restore-policy narrowing", async () => {
    const agentYaml = `name: impl\nversion: "1.0.0"\ndefaults:\n  lifecycle:\n    compaction_strategy: harness_native\n    restore_policy: checkpoint_only\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml,
    };
    const rigYaml = makeRigYaml({
      pods: [{
        id: "dev", label: "Dev",
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: ".", restorePolicy: "resume_if_possible" }],
        edges: [],
      }],
    });
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: rigYaml, rigRoot: RIG_ROOT, fsOps: mockFs(files) });
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("broadens"))).toBe(true);
  });

  // T6: unsupported runtime
  it("reports unsupported runtime", async () => {
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const rigYaml = makeRigYaml({
      pods: [{
        id: "dev", label: "Dev",
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "unsupported-runtime", cwd: "." }],
        edges: [],
      }],
    });
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: rigYaml, rigRoot: RIG_ROOT, fsOps: mockFs(files) });
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("unsupported runtime"))).toBe(true);
  });

  // Slice 51-01 stub-runtime — TEST-ONLY RED (undisputed mechanical FACT 1): a modern pod member
  // with runtime: stub + a resolvable agent_ref must be ACCEPTED by preflight. RED now because
  // SUPPORTED_RUNTIMES (rigspec-preflight.ts:133) omits "stub"; green once production adds it there.
  // Encodes NO disputed hook/usage/compaction/packaging surface.
  it("FACT1: accepts a modern pod member with runtime: stub + resolvable agent_ref [RED until SUPPORTED_RUNTIMES adds stub]", async () => {
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const rigYaml = makeRigYaml({
      pods: [{
        id: "dev", label: "Dev",
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "stub", cwd: "." }],
        edges: [],
      }],
    });
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: rigYaml, rigRoot: RIG_ROOT, cwdOverride: EXISTING_CWD, fsOps: mockFs(files) });
    expect(result.ready, `preflight must accept runtime: stub; errors: ${JSON.stringify(result.errors)}`).toBe(true);
    expect(result.errors).toEqual([]);
  });

  // A retired runtime must be refused before any launch.
  it("refuses a modern pod member with the retired pda runtime", async () => {
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const rigYaml = makeRigYaml({
      pods: [{
        id: "dev", label: "Dev",
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "pda", cwd: "." }],
        edges: [],
      }],
    });
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: rigYaml, rigRoot: RIG_ROOT, cwdOverride: EXISTING_CWD, fsOps: mockFs(files) });
    expect(result.errors.some((e) => e.includes("unsupported runtime") && e.includes("pda"))).toBe(true);
    expect(result.ready).toBe(false);
  });

  // T7: missing cwd
  it("reports missing cwd", async () => {
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    // Can't have empty cwd since RigSpec schema requires it — test with RigSpec that has cwd but empty
    // Actually, cwd is required on RigSpecPodMember, so an empty cwd would fail schema validation.
    // Let's verify the schema catches it.
    const rigYaml = `version: "0.2"\nname: test-rig\npods:\n  - id: dev\n    label: Dev\n    members:\n      - id: impl\n        agent_ref: "local:agents/impl"\n        profile: default\n        runtime: claude-code\n    edges: []\nedges: []`;
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: rigYaml, rigRoot: RIG_ROOT, fsOps: mockFs(files) });
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("cwd"))).toBe(true);
  });

  // T8: import collision as warning
  it("rejects invalid session name characters in authored pod/member/rig names with per-component error", async () => {
    const rigYaml = makeRigYaml({
      name: "my rig",
      pods: [{
        id: "dev 1", label: "Dev",
        members: [{ id: "impl!", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }],
        edges: [],
      }],
    });
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: rigYaml, rigRoot: RIG_ROOT, fsOps: mockFs(files) });
    expect(result.ready).toBe(false);
    // Per-component errors for pod, member, and rig name
    expect(result.errors.some((e) => e.includes("pod name") && e.includes("dev 1") && e.includes(" "))).toBe(true);
    expect(result.errors.some((e) => e.includes("member name") && e.includes("impl!") && e.includes("!"))).toBe(true);
    expect(result.errors.some((e) => e.includes("rig name") && e.includes("my rig") && e.includes(" "))).toBe(true);
  });

  it("reports import collision as warning", async () => {
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: `name: impl\nversion: "1.0.0"\nimports:\n  - ref: local:../lib\nresources:\n  skills:\n    - id: shared\n      path: skills/shared\nprofiles:\n  default:\n    uses:\n      skills: [shared]`,
      [`${RIG_ROOT}/agents/lib/agent.yaml`]: `name: lib\nversion: "1.0.0"\nresources:\n  skills:\n    - id: shared\n      path: skills/shared\nprofiles: {}`,
    };
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: makeRigYaml(), rigRoot: RIG_ROOT, cwdOverride: EXISTING_CWD, fsOps: mockFs(files) });
    expect(result.ready).toBe(true);
    expect(result.warnings.some((w) => w.includes("collision"))).toBe(true);
  });

  it("fails honestly when builtin/library cwd resolves inside the OpenRig install without --cwd", async () => {
    const builtinRoot = nodePath.resolve(import.meta.dirname, "../src/../specs");
    const files: Record<string, string> = {
      [`${builtinRoot}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: makeRigYaml(), rigRoot: builtinRoot, fsOps: mockFs(files) });
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => e.includes("inside the OpenRig installation"))).toBe(true);
    expect(result.errors.some((e) => e.includes("--cwd"))).toBe(true);
  });

  it("accepts builtin/library specs when cwdOverride is provided", async () => {
    const builtinRoot = nodePath.resolve(import.meta.dirname, "../src/../specs");
    const files: Record<string, string> = {
      [`${builtinRoot}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const result = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(),
      catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      rigSpecYaml: makeRigYaml(),
      rigRoot: builtinRoot,
      cwdOverride: EXISTING_CWD,
      fsOps: mockFs(files),
    });
    expect(result.ready).toBe(true);
  });
});
