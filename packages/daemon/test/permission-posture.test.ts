import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  KERNEL_CLAUDE_ALLOW,
  TEAM_CLAUDE_ALLOW,
  TEAM_CLAUDE_ASK,
  postureFor,
  type PermissionPosture,
  type PermissionPostureInput,
} from "../src/domain/permission-policy/ports.js";
import {
  agyPosture,
  claudePostureFlag,
  codexPostureDecision,
  piTrust,
} from "../src/domain/yolo-mode.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import { resolveAgyPosture } from "../src/adapters/agy-protocol.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSettingsArg(args: readonly string[]): Record<string, unknown> {
  const idx = args.indexOf("--settings");
  expect(idx, "expected --settings flag in args").toBeGreaterThanOrEqual(0);
  const raw = args[idx + 1];
  expect(typeof raw, "expected JSON payload after --settings").toBe("string");
  const parsed: unknown = JSON.parse(raw ?? "");
  if (!isRecord(parsed)) {
    throw new Error("Expected --settings payload to parse to an object");
  }
  return parsed;
}

function allowListFromSettings(settings: Record<string, unknown>): readonly string[] {
  const permissions = settings["permissions"];
  if (!isRecord(permissions)) return [];
  const allow = permissions["allow"];
  return Array.isArray(allow) ? allow.filter((item): item is string => typeof item === "string") : [];
}

function hasStopHook(settings: Record<string, unknown>): boolean {
  const hooks = settings["hooks"];
  if (!isRecord(hooks)) return false;
  return hooks["Stop"] !== undefined;
}

describe("domain PermissionPosture — single decision for every runtime and rig kind (F612 + F618)", () => {
  interface PostureCase {
    readonly label: string;
    readonly input: PermissionPostureInput;
    readonly expected: PermissionPosture;
  }

  const cases: readonly PostureCase[] = [
    // ── claude-code ──
    {
      label: "claude-code unset",
      input: { runtime: "claude-code" },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode acceptEdits" },
      },
    },
    {
      label: "claude-code global YOLO",
      input: { runtime: "claude-code", env: { OPENRIG_YOLO: "1" } },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--dangerously-skip-permissions" },
      },
    },
    {
      label: "claude-code explicit floor overrides YOLO",
      input: { runtime: "claude-code", env: { OPENRIG_YOLO: "1" }, launchPosture: "floor" },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: "floor",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode acceptEdits" },
      },
    },
    {
      label: "claude-code explicit auto",
      input: { runtime: "claude-code", launchPosture: "auto" },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: "auto",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode auto" },
      },
    },
    {
      label: "claude-code explicit full_bypass + nonInterruptive",
      input: { runtime: "claude-code", launchPosture: "full_bypass", nonInterruptive: true },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: "full_bypass",
        effectiveNonInterruptive: true,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--dangerously-skip-permissions" },
      },
    },
    {
      label: "claude-code explicit permissionMode overrides full_bypass + YOLO",
      input: { runtime: "claude-code", env: { OPENRIG_YOLO: "1" }, launchPosture: "full_bypass", permissionMode: "plan" },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: "full_bypass",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode plan" },
      },
    },
    {
      label: "claude-code team default at unset posture receives TEAM_CLAUDE_ALLOW/ASK",
      input: { runtime: "claude-code", teamPermissionDefault: true, askInModal: true },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: true,
        claudeCommands: { kind: "team", allow: TEAM_CLAUDE_ALLOW, ask: TEAM_CLAUDE_ASK },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode acceptEdits" },
      },
    },
    {
      label: "claude-code team default at floor receives TEAM_CLAUDE_ALLOW/ASK",
      input: { runtime: "claude-code", teamPermissionDefault: true, launchPosture: "floor", askInModal: true },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: "floor",
        effectiveNonInterruptive: false,
        askInModal: true,
        claudeCommands: { kind: "team", allow: TEAM_CLAUDE_ALLOW, ask: TEAM_CLAUDE_ASK },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode acceptEdits" },
      },
    },
    {
      label: "claude-code team default yields to explicit full_bypass",
      input: { runtime: "claude-code", teamPermissionDefault: true, launchPosture: "full_bypass", nonInterruptive: true },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: "full_bypass",
        effectiveNonInterruptive: true,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--dangerously-skip-permissions" },
      },
    },
    {
      label: "claude-code team default yields to explicit permissionMode",
      input: { runtime: "claude-code", teamPermissionDefault: true, permissionMode: "default" },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode default" },
      },
    },
    {
      label: "claude-code kernelAuthority receives KERNEL_CLAUDE_ALLOW, refuses askInModal, refuses nonInterruptive",
      input: { runtime: "claude-code", kernelAuthority: true, teamPermissionDefault: true, askInModal: true, nonInterruptive: true },
      expected: {
        runtime: "claude-code",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "kernel", allow: KERNEL_CLAUDE_ALLOW, ask: [] },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "claude-code", flag: "--permission-mode acceptEdits" },
      },
    },

    // ── codex ──
    {
      label: "codex unset",
      input: { runtime: "codex" },
      expected: {
        runtime: "codex",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "codex", decision: { profile: null, sandbox: "workspace-write", approval: null } },
      },
    },
    {
      label: "codex named profile without YOLO",
      input: { runtime: "codex", codexProfile: "p1" },
      expected: {
        runtime: "codex",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "codex", decision: { profile: "p1", sandbox: null, approval: null } },
      },
    },
    {
      label: "codex global YOLO keeps profile and lifts sandbox/approval",
      input: { runtime: "codex", codexProfile: "p1", env: { OPENRIG_YOLO: "1" } },
      expected: {
        runtime: "codex",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "codex", decision: { profile: "p1", sandbox: "danger-full-access", approval: "never" } },
      },
    },
    {
      label: "codex explicit full_bypass drops profile",
      input: { runtime: "codex", codexProfile: "p1", launchPosture: "full_bypass", nonInterruptive: true },
      expected: {
        runtime: "codex",
        effectiveLaunchPosture: "full_bypass",
        effectiveNonInterruptive: true,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "codex", decision: { profile: null, sandbox: "danger-full-access", approval: "never" } },
      },
    },
    {
      label: "codex team default at floor keeps workspace-write",
      input: { runtime: "codex", teamPermissionDefault: true, launchPosture: "floor", askInModal: true },
      expected: {
        runtime: "codex",
        effectiveLaunchPosture: "floor",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: true,
        harness: { runtime: "codex", decision: { profile: null, sandbox: "workspace-write", approval: null } },
      },
    },
    {
      label: "codex kernelAuthority forces full_bypass + nonInterruptive and refuses askInModal",
      input: { runtime: "codex", kernelAuthority: true, codexProfile: "p1", launchPosture: "floor", askInModal: true },
      expected: {
        runtime: "codex",
        effectiveLaunchPosture: "full_bypass",
        effectiveNonInterruptive: true,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "codex", decision: { profile: null, sandbox: "danger-full-access", approval: "never" } },
      },
    },

    // ── agy ──
    {
      label: "agy unset -> accept_edits",
      input: { runtime: "agy" },
      expected: {
        runtime: "agy",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "agy", posture: "accept_edits" },
      },
    },
    {
      label: "agy global YOLO -> full_bypass",
      input: { runtime: "agy", env: { OPENRIG_YOLO: "1" } },
      expected: {
        runtime: "agy",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "agy", posture: "full_bypass" },
      },
    },
    {
      label: "agy explicit floor overrides YOLO",
      input: { runtime: "agy", env: { OPENRIG_YOLO: "1" }, launchPosture: "floor" },
      expected: {
        runtime: "agy",
        effectiveLaunchPosture: "floor",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "agy", posture: "floor" },
      },
    },
    {
      label: "agy explicit auto",
      input: { runtime: "agy", launchPosture: "auto" },
      expected: {
        runtime: "agy",
        effectiveLaunchPosture: "auto",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "agy", posture: "auto" },
      },
    },
    {
      label: "agy explicit full_bypass",
      input: { runtime: "agy", launchPosture: "full_bypass" },
      expected: {
        runtime: "agy",
        effectiveLaunchPosture: "full_bypass",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "agy", posture: "full_bypass" },
      },
    },
    {
      label: "agy team default stays accept_edits",
      input: { runtime: "agy", teamPermissionDefault: true, askInModal: true },
      expected: {
        runtime: "agy",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "agy", posture: "accept_edits" },
      },
    },
    {
      label: "agy kernelAuthority stays accept_edits (never widens), refuses nonInterruptive + askInModal",
      input: { runtime: "agy", kernelAuthority: true, nonInterruptive: true, askInModal: true },
      expected: {
        runtime: "agy",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "agy", posture: "accept_edits" },
      },
    },

    // ── pi ──
    {
      label: "pi unset -> no-approve resource trust",
      input: { runtime: "pi" },
      expected: {
        runtime: "pi",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "pi", trust: "no-approve" },
      },
    },
    {
      label: "pi configured approve",
      input: { runtime: "pi", piTrustConfigured: "approve" },
      expected: {
        runtime: "pi",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "pi", trust: "approve" },
      },
    },
    {
      label: "pi global YOLO -> approve",
      input: { runtime: "pi", piTrustConfigured: "no-approve", env: { OPENRIG_YOLO: "1" } },
      expected: {
        runtime: "pi",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "pi", trust: "approve" },
      },
    },
    {
      label: "pi explicit floor overrides YOLO",
      input: { runtime: "pi", piTrustConfigured: "no-approve", env: { OPENRIG_YOLO: "1" }, launchPosture: "floor" },
      expected: {
        runtime: "pi",
        effectiveLaunchPosture: "floor",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "pi", trust: "no-approve" },
      },
    },
    {
      label: "pi explicit full_bypass -> approve",
      input: { runtime: "pi", piTrustConfigured: "no-approve", launchPosture: "full_bypass" },
      expected: {
        runtime: "pi",
        effectiveLaunchPosture: "full_bypass",
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "pi", trust: "approve" },
      },
    },
    {
      label: "pi team default stays no-approve",
      input: { runtime: "pi", teamPermissionDefault: true, askInModal: true },
      expected: {
        runtime: "pi",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "pi", trust: "no-approve" },
      },
    },
    {
      label: "pi kernelAuthority stays no-approve, refuses nonInterruptive + askInModal",
      input: { runtime: "pi", kernelAuthority: true, nonInterruptive: true, askInModal: true },
      expected: {
        runtime: "pi",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "pi", trust: "no-approve" },
      },
    },

    // ── unknown runtime ──
    {
      label: "unknown runtime resolves to harness=other with no Claude commands",
      input: { runtime: "custom-harness", kernelAuthority: true, askInModal: true },
      expected: {
        runtime: "custom-harness",
        effectiveLaunchPosture: undefined,
        effectiveNonInterruptive: false,
        askInModal: false,
        claudeCommands: { kind: "none" },
        codexWorkspaceRootsGrant: false,
        harness: { runtime: "other" },
      },
    },
  ];

  it.each(cases)("$label", ({ input, expected }) => {
    expect(postureFor(input)).toEqual(expected);
  });
});

describe("adapter rendering parity with domain PermissionPosture", () => {
  it("operationalLaunchArgs renders domain decisions for claude-code, codex, agy, and pi identically to base", () => {
    // Claude kernel: KERNEL_CLAUDE_ALLOW present, askInModal refused even when requested
    const claudeKernelSettings = parseSettingsArg(operationalLaunchArgs("claude-code", { kernelAuthority: true, askInModal: true }));
    expect(allowListFromSettings(claudeKernelSettings)).toContain("Bash(tmux:*)");
    expect(hasStopHook(claudeKernelSettings)).toBe(false);

    // Claude team: TEAM_CLAUDE_ALLOW present, no tmux, askInModal allowed
    const claudeTeamSettings = parseSettingsArg(operationalLaunchArgs("claude-code", { teamPermissionDefault: true, launchPosture: "floor", askInModal: true }));
    expect(allowListFromSettings(claudeTeamSettings)).toContain("Bash(npm test:*)");
    expect(allowListFromSettings(claudeTeamSettings)).not.toContain("Bash(tmux:*)");
    expect(hasStopHook(claudeTeamSettings)).toBe(true);

    // Codex kernel: forced full_bypass + nonInterruptive notices
    expect(operationalLaunchArgs("codex", { kernelAuthority: true })).toEqual([
      "-c", "check_for_update_on_startup=false",
      "-c", "allow_login_shell=false",
      "-c", "notice.hide_full_access_warning=true",
      "-c", "notice.hide_gpt5_1_migration_prompt=true",
    ]);

    // Codex team floor: startup flags only
    expect(operationalLaunchArgs("codex", { teamPermissionDefault: true, launchPosture: "floor" })).toEqual([
      "-c", "check_for_update_on_startup=false",
      "-c", "allow_login_shell=false",
    ]);

    // Agy & Pi: no Claude/Codex operational args
    expect(operationalLaunchArgs("agy", { kernelAuthority: true })).toEqual([]);
    expect(operationalLaunchArgs("pi", { kernelAuthority: true })).toEqual([]);
  });

  it("operationalLaunchArgs forwards permissionMode on Claude full_bypass + nonInterruptive so non-bypass modes suppress skipDangerousModePermissionPrompt (pocg.36 M14)", () => {
    for (const permissionMode of ["plan", "acceptEdits", "default"] as const) {
      const settings = parseSettingsArg(operationalLaunchArgs("claude-code", {
        launchPosture: "full_bypass",
        nonInterruptive: true,
        permissionMode,
      }));
      expect(settings["skipDangerousModePermissionPrompt"], `permissionMode=${permissionMode}`).toBeUndefined();
    }
    for (const permissionMode of [undefined, "bypassPermissions"] as const) {
      const settings = parseSettingsArg(operationalLaunchArgs("claude-code", {
        launchPosture: "full_bypass",
        nonInterruptive: true,
        ...(permissionMode !== undefined ? { permissionMode } : {}),
      }));
      expect(settings["skipDangerousModePermissionPrompt"], `permissionMode=${String(permissionMode)}`).toBe(true);
    }
  });

  it("resolveAgyPosture and agyPosture stay in exact lockstep with domain postureFor", () => {
    const agyCases: readonly {
      opts: Parameters<typeof resolveAgyPosture>[0];
      env: NodeJS.ProcessEnv;
      expected: "floor" | "accept_edits" | "auto" | "full_bypass";
    }[] = [
      { opts: {}, env: {}, expected: "accept_edits" },
      { opts: { kernelAuthority: true }, env: {}, expected: "accept_edits" },
      { opts: { teamPermissionDefault: true }, env: {}, expected: "accept_edits" },
      { opts: { yolo: true }, env: { OPENRIG_YOLO: "1" }, expected: "full_bypass" },
      { opts: { launchPosture: "floor", yolo: true }, env: { OPENRIG_YOLO: "1" }, expected: "floor" },
      { opts: { launchPosture: "auto" }, env: {}, expected: "auto" },
      { opts: { launchPosture: "full_bypass" }, env: {}, expected: "full_bypass" },
    ];
    for (const c of agyCases) {
      expect(resolveAgyPosture(c.opts)).toBe(c.expected);
      expect(agyPosture(c.env, c.opts.launchPosture)).toBe(c.expected);
    }
  });

  it("direct domain/yolo-mode helpers match domain postureFor for claude-code, codex, and pi", () => {
    expect(claudePostureFlag({})).toBe("--permission-mode acceptEdits");
    expect(claudePostureFlag({ OPENRIG_YOLO: "1" })).toBe("--dangerously-skip-permissions");
    expect(codexPostureDecision(null, {})).toEqual({ profile: null, sandbox: "workspace-write", approval: null });
    expect(piTrust(undefined, {})).toBe("no-approve");
  });
});

describe("F612 + F618 structural boundary censuses", () => {
  it("adapters/kernel-authority.ts owns zero command lists and delegates posture decisions to postureFor", () => {
    const src = readFileSync(`${SRC}adapters/kernel-authority.ts`, "utf8");
    expect(src).toContain("postureFor(");
    expect(src).not.toMatch(/KERNEL_CLAUDE_ALLOW\s*[:=]/);
    expect(src).not.toMatch(/TEAM_CLAUDE_ALLOW\s*[:=]/);
    expect(src).not.toMatch(/TEAM_CLAUDE_ASK\s*[:=]/);
    expect(src).not.toContain("Bash(tmux:*)");
    expect(src).not.toContain("Bash(npm test:*)");
  });

  it("adapters/agy-protocol.ts delegates resolveAgyPosture to domain postureFor and re-exports domain AgyPermissionPosture", () => {
    const src = readFileSync(`${SRC}adapters/agy-protocol.ts`, "utf8");
    expect(src).toContain("postureFor(");
    expect(src).not.toMatch(/export type AgyPermissionPosture\s*=/);
  });

  it("domain/yolo-mode.ts and domain/permission-policy/permission-posture.ts read zero ambient process.env and import zero adapters or node:*", () => {
    const yoloSrc = readFileSync(`${SRC}domain/yolo-mode.ts`, "utf8");
    expect(yoloSrc).toContain("export function agyPosture");
    expect(yoloSrc.match(/process\.env/g) ?? []).toEqual([]);

    const postureSrc = readFileSync(`${SRC}domain/permission-policy/permission-posture.ts`, "utf8");
    expect(postureSrc.match(/process\.env/g) ?? []).toEqual([]);
    expect(postureSrc).not.toMatch(/from\s+["']node:/);
    expect(postureSrc).not.toMatch(/from\s+["']\.\.\/\.\.\/adapters\//);
  });
});
