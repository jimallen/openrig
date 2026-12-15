import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { postureFor } from "../src/domain/permission-policy/ports.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const TEAM_ROOTS = ["/configured/work space", "/configured/shared/rigs/workshop/state/dev"] as const;
const SESSION = mintSessionName("dev-builder@workshop");
const SHARED_DOCS_ROOT = "/inert/shared-docs";
const FALLBACK_STATE_ADD_DIR = " --add-dir '/inert/shared-docs/rigs/workshop/state/dev'";
const TEAM_ADD_DIRS = " --add-dir '/configured/work space' --add-dir '/configured/shared/rigs/workshop/state/dev'";
const CODEX_BASE_OP = " '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false'";
const CODEX_KERNEL_OP = `${CODEX_BASE_OP} '-c' 'notice.hide_full_access_warning=true' '-c' 'notice.hide_gpt5_1_migration_prompt=true'`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeTransport() {
  const send = vi.fn<(target: string, text: string, ...rest: unknown[]) => Promise<{ ok: false; code: string; message: string }>>(
    () => Promise.resolve({ ok: false as const, code: "inert", message: "inert boundary" }),
  );
  const tmux = stubOf<TmuxAdapter>({ sendShellCommand: send, sendText: send });
  const fsOps = {
    readFile: () => { throw new Error("missing"); },
    exists: () => false,
    writeFile: vi.fn(() => { throw new Error("unexpected write"); }),
    mkdirp: vi.fn(),
    copyFile: vi.fn(),
  };
  const prepareTeamWorkspace = vi.fn(() => [...TEAM_ROOTS]);
  return { send, tmux, fsOps, prepareTeamWorkspace };
}

function makeBinding(overrides: Partial<NodeBinding>): NodeBinding {
  return {
    id: "binding-1",
    nodeId: mintNodeId("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    cwd: "/inert/project",
    tmuxSession: SESSION,
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-15T00:00:00Z"),
    ...overrides,
  };
}

interface DifferentialCase {
  readonly label: string;
  readonly envYolo: "0" | "1";
  readonly binding: Partial<NodeBinding>;
  readonly expectedFreshArgv: string;
  readonly expectedAdapterResumeArgv: string;
  readonly expectedForkArgv: string;
  readonly expectedCodexResumeArgv: string;
  readonly expectsGrant: boolean;
}

const DIFFERENTIAL_CASES: readonly DifferentialCase[] = [
  {
    label: "team default + unset posture (YOLO off)",
    envYolo: "0",
    binding: { teamPermissionDefault: true },
    expectedFreshArgv: `codex -s workspace-write${CODEX_BASE_OP} -C '/inert/project'${TEAM_ADD_DIRS}`,
    expectedAdapterResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedForkArgv: `codex -s workspace-write${CODEX_BASE_OP} fork${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectsGrant: true,
  },
  {
    label: "team default + floor posture (YOLO off)",
    envYolo: "0",
    binding: { teamPermissionDefault: true, launchPosture: "floor" },
    expectedFreshArgv: `codex -s workspace-write${CODEX_BASE_OP} -C '/inert/project'${TEAM_ADD_DIRS}`,
    expectedAdapterResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedForkArgv: `codex -s workspace-write${CODEX_BASE_OP} fork${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectsGrant: true,
  },
  {
    label: "team default + floor posture (YOLO on -> floor overrides YOLO)",
    envYolo: "1",
    binding: { teamPermissionDefault: true, launchPosture: "floor" },
    expectedFreshArgv: `codex -s workspace-write${CODEX_BASE_OP} -C '/inert/project'${TEAM_ADD_DIRS}`,
    expectedAdapterResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedForkArgv: `codex -s workspace-write${CODEX_BASE_OP} fork${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectsGrant: true,
  },
  {
    label: "team default + auto posture (YOLO off)",
    envYolo: "0",
    binding: { teamPermissionDefault: true, launchPosture: "auto" },
    expectedFreshArgv: `codex -s workspace-write${CODEX_BASE_OP} -C '/inert/project'${TEAM_ADD_DIRS}`,
    expectedAdapterResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedForkArgv: `codex -s workspace-write${CODEX_BASE_OP} fork${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectsGrant: true,
  },
  {
    label: "team default + auto posture (YOLO on -> auto overrides YOLO)",
    envYolo: "1",
    binding: { teamPermissionDefault: true, launchPosture: "auto" },
    expectedFreshArgv: `codex -s workspace-write${CODEX_BASE_OP} -C '/inert/project'${TEAM_ADD_DIRS}`,
    expectedAdapterResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedForkArgv: `codex -s workspace-write${CODEX_BASE_OP} fork${TEAM_ADD_DIRS} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${TEAM_ADD_DIRS} 'orig-tok'`,
    expectsGrant: true,
  },
  {
    label: "team default + unset posture (YOLO on -> danger-full-access, NO grant)",
    envYolo: "1",
    binding: { teamPermissionDefault: true },
    expectedFreshArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} -C '/inert/project'${FALLBACK_STATE_ADD_DIR}`,
    expectedAdapterResumeArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} resume${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedForkArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} fork${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} resume 'orig-tok'`,
    expectsGrant: false,
  },
  {
    label: "team default + full_bypass (NO grant)",
    envYolo: "0",
    binding: { teamPermissionDefault: true, launchPosture: "full_bypass" },
    expectedFreshArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} -C '/inert/project'${FALLBACK_STATE_ADD_DIR}`,
    expectedAdapterResumeArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} resume${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedForkArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} fork${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s danger-full-access -a never${CODEX_BASE_OP} resume 'orig-tok'`,
    expectsGrant: false,
  },
  {
    label: "team default + named profile (NO grant)",
    envYolo: "0",
    binding: { teamPermissionDefault: true, launchPosture: "floor", codexConfigProfile: "custom" },
    expectedFreshArgv: `codex -p 'custom'${CODEX_BASE_OP} -C '/inert/project'${FALLBACK_STATE_ADD_DIR}`,
    expectedAdapterResumeArgv: `codex -p 'custom'${CODEX_BASE_OP} resume${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedForkArgv: `codex -p 'custom'${CODEX_BASE_OP} fork${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -p 'custom'${CODEX_BASE_OP} resume 'orig-tok'`,
    expectsGrant: false,
  },
  {
    label: "non-team floor (NO grant)",
    envYolo: "0",
    binding: { teamPermissionDefault: false, launchPosture: "floor" },
    expectedFreshArgv: `codex -s workspace-write${CODEX_BASE_OP} -C '/inert/project'${FALLBACK_STATE_ADD_DIR}`,
    expectedAdapterResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedForkArgv: `codex -s workspace-write${CODEX_BASE_OP} fork${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s workspace-write${CODEX_BASE_OP} resume 'orig-tok'`,
    expectsGrant: false,
  },
  {
    label: "kernel authority (forced full_bypass + notices, NO grant)",
    envYolo: "0",
    binding: { kernelAuthority: true, teamPermissionDefault: false, launchPosture: "full_bypass" },
    expectedFreshArgv: `codex -s danger-full-access -a never${CODEX_KERNEL_OP} -C '/inert/project'${FALLBACK_STATE_ADD_DIR}`,
    expectedAdapterResumeArgv: `codex -s danger-full-access -a never${CODEX_KERNEL_OP} resume${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedForkArgv: `codex -s danger-full-access -a never${CODEX_KERNEL_OP} fork${FALLBACK_STATE_ADD_DIR} 'orig-tok'`,
    expectedCodexResumeArgv: `codex -s danger-full-access -a never${CODEX_KERNEL_OP} resume 'orig-tok'`,
    expectsGrant: false,
  },
];

describe("Codex launched argv differential parity (byte-identical to base 82d30448f)", () => {
  it.each(DIFFERENTIAL_CASES)("$label", async (c) => {
    vi.stubEnv("OPENRIG_YOLO", c.envYolo);
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", SHARED_DOCS_ROOT);
    const binding = makeBinding(c.binding);

    // 1. CodexRuntimeAdapter: fresh, resume, fork
    for (const [mode, expected] of [
      ["fresh", c.expectedFreshArgv],
      ["resume", c.expectedAdapterResumeArgv],
      ["fork", c.expectedForkArgv],
    ] as const) {
      const t = makeTransport();
      const adapter = new CodexRuntimeAdapter({
        ...t,
        resolveGitAddDirs: () => Promise.resolve([]),
        verifyProfilePreflight: (profile) => Promise.resolve({ ok: true, profile }),
      });
      await adapter.launchHarness(binding, {
        name: SESSION,
        ...(mode === "resume" ? { resumeToken: "orig-tok" } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "orig-tok" } } : {}),
      });
      expect(t.send, `${mode} send`).toHaveBeenCalledTimes(1);
      expect(t.send.mock.calls[0]?.[1], `${mode} argv`).toBe(expected);
      if (c.expectsGrant) {
        expect(t.prepareTeamWorkspace).toHaveBeenCalledTimes(1);
      } else {
        expect(t.prepareTeamWorkspace).not.toHaveBeenCalled();
      }
    }

    // 2. CodexResumeAdapter
    const t2 = makeTransport();
    const resumeAdapter = new CodexResumeAdapter(t2.tmux, {
      prepareTeamWorkspace: t2.prepareTeamWorkspace,
      exec: () => Promise.resolve(""),
    });
    await resumeAdapter.resume(
      SESSION,
      "codex_id",
      "orig-tok",
      "/inert/project",
      c.binding.codexConfigProfile,
      c.binding.launchPosture,
      undefined,
      undefined,
      c.binding.nonInterruptive,
      c.binding.kernelAuthority,
      c.binding.teamPermissionDefault,
    );
    expect(t2.send, "CodexResumeAdapter send").toHaveBeenCalledTimes(1);
    expect(t2.send.mock.calls[0]?.[1], "CodexResumeAdapter argv").toBe(c.expectedCodexResumeArgv);
    if (c.expectsGrant) {
      expect(t2.prepareTeamWorkspace).toHaveBeenCalledTimes(1);
    } else {
      expect(t2.prepareTeamWorkspace).not.toHaveBeenCalled();
    }
  });
});

describe("workspaces-pocg.45 domain ownership and positional shape census (O1)", () => {
  it("domain postureFor decides codexWorkspaceRootsGrant for every runtime x rig kind x posture", () => {
    // Granted ONLY for Codex team default at workspace-write floor with no named profile and !kernelAuthority
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true }).codexWorkspaceRootsGrant).toBe(true);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, launchPosture: "floor" }).codexWorkspaceRootsGrant).toBe(true);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, launchPosture: "floor", env: { OPENRIG_YOLO: "1" } }).codexWorkspaceRootsGrant).toBe(true);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, launchPosture: "auto" }).codexWorkspaceRootsGrant).toBe(true);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, launchPosture: "auto", env: { OPENRIG_YOLO: "1" } }).codexWorkspaceRootsGrant).toBe(true);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, codexProfile: "   " }).codexWorkspaceRootsGrant).toBe(true);

    // Denied for YOLO, full_bypass, named profile, non-team, kernelAuthority, and non-Codex runtimes
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, env: { OPENRIG_YOLO: "1" } }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, launchPosture: "full_bypass" }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: true, launchPosture: "floor", codexProfile: "custom" }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "codex", teamPermissionDefault: false, launchPosture: "floor" }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "codex", kernelAuthority: true, teamPermissionDefault: true }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "claude-code", teamPermissionDefault: true, launchPosture: "floor" }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "agy", teamPermissionDefault: true, launchPosture: "floor" }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "pi", teamPermissionDefault: true, launchPosture: "floor" }).codexWorkspaceRootsGrant).toBe(false);
    expect(postureFor({ runtime: "custom-harness", teamPermissionDefault: true, launchPosture: "floor" }).codexWorkspaceRootsGrant).toBe(false);
  });

  it("positional shape census: zero adapter files decide the Codex team workspace-roots grant", () => {
    const adaptersDir = path.join(SRC, "adapters");
    const adapterFiles = readdirSync(adaptersDir).filter((f) => f.endsWith(".ts")).sort();
    const offending: string[] = [];
    for (const file of adapterFiles) {
      const content = readFileSync(path.join(adaptersDir, file), "utf8");
      if (/teamPermissionDefault\s*&&[\s\S]{0,200}codexTeamWorkspace/.test(content)) {
        offending.push(`${file}: combines teamPermissionDefault with codexTeamWorkspace decision`);
      }
      if (/appliedLaunch\.value\s*===\s*["']workspace-write["'][\s\S]{0,120}codexTeamWorkspace/.test(content)) {
        offending.push(`${file}: checks appliedLaunch.value === "workspace-write" to decide codexTeamWorkspace`);
      }
    }
    expect(offending).toEqual([]);

    for (const file of ["codex-runtime-adapter.ts", "codex-resume.ts"]) {
      const content = readFileSync(path.join(adaptersDir, file), "utf8");
      expect(content, `${file} must delegate to domain postureFor`).toContain("postureFor(");
      expect(content, `${file} must map permissionPosture.codexWorkspaceRootsGrant`).toContain(".codexWorkspaceRootsGrant");
    }
  });
});
