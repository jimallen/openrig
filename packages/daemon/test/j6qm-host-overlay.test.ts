import { hostname } from "node:os";
import { describe, expect, it } from "vitest";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { validateSpecHostKey } from "../src/domain/rigspec-host-overlay.js";
import {
  HOST_OVERRIDE_MEMBER_KEYS,
  RUNTIME_SCOPED_MEMBER_KEYS,
  RigSpecSchema,
  resolveRigSpecForHost,
} from "../src/domain/rigspec-schema.js";
import { must } from "./helpers/must.js";

function kernelSpecWithStuHost(extraHosts: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "0.2",
    name: "kernel",
    pods: [
      {
        id: "operator",
        label: "Operator",
        members: [
          {
            id: "agent",
            agent_ref: "shipped:rigs/launch/kernel/agents/operator/agent",
            profile: "default",
            runtime: "agy",
            model: "gemini-pro",
            effort: "medium",
            cwd: ".",
          },
        ],
        edges: [],
      },
      {
        id: "queue",
        label: "Queue",
        members: [
          {
            id: "worker",
            agent_ref: "shipped:rigs/launch/kernel/agents/queue/worker",
            profile: "default",
            runtime: "agy",
            cwd: ".",
          },
        ],
        edges: [],
      },
    ],
    edges: [],
    hosts: {
      stu: {
        members: {
          "operator.agent": {
            runtime: "pi",
            model: "gemini-app/gemini-neon",
          },
          "queue.worker": {
            runtime: "pi",
            model: "gemini-app/gemini-neon",
          },
        },
      },
      ...extraHosts,
    },
  };
}

function multiRuntimeBaseSpec(hosts?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: "0.2",
    name: "dev-rig",
    pods: [
      {
        id: "build",
        label: "Build",
        members: [
          {
            id: "claude",
            agent_ref: "local:agents/claude",
            profile: "default",
            runtime: "claude-code",
            model: "claude-opus-4-6",
            effort: "high",
            remote_control: true,
            chrome: true,
            claude_config_dir: "~/.claude-seat",
            cwd: ".",
          },
          {
            id: "codex",
            agent_ref: "local:agents/codex",
            profile: "default",
            runtime: "codex",
            model: "gpt-5-codex",
            effort: "medium",
            codex_config_profile: "strict",
            mcp_servers: {
              exa: { command: "/usr/local/bin/exa-mcp", args: ["--stdio"], enabled_tools: ["search"] },
            },
            cwd: ".",
          },
          {
            id: "pi",
            agent_ref: "local:agents/pi",
            profile: "default",
            runtime: "pi",
            model: "gemini-app/gemini-neon",
            env_passthrough: ["TYPESAFE_API_KEY"],
            pi: { link_operator_models: true },
            cwd: ".",
          },
        ],
        edges: [],
      },
      {
        id: "verify",
        label: "Verify",
        members: [
          {
            id: "qa",
            agent_ref: "local:agents/qa",
            profile: "reviewer",
            runtime: "agy",
            cwd: ".",
          },
        ],
        edges: [],
      },
    ],
    edges: [],
    ...(hosts !== undefined ? { hosts } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getRawMember(raw: Record<string, unknown>, podId: string, memberId: string): Record<string, unknown> | undefined {
  const pods = raw["pods"];
  if (!Array.isArray(pods)) return undefined;
  for (const pod of pods) {
    if (!isRecord(pod) || pod["id"] !== podId) continue;
    const members = pod["members"];
    if (!Array.isArray(members)) continue;
    for (const member of members) {
      if (isRecord(member) && member["id"] === memberId) {
        return member;
      }
    }
  }
  return undefined;
}

describe("workspaces-j6qm U1: hosts: allowlist, host keys, and target validation", () => {
  it("pins the exact closed allowlist and runtime-scoped strip set", () => {
    expect([...HOST_OVERRIDE_MEMBER_KEYS].sort()).toEqual([
      "claude_config_dir",
      "code_mode",
      "codex_config_profile",
      "effort",
      "env_passthrough",
      "mcp_servers",
      "model",
      "model_overrides",
      "pi",
      "remote_control",
      "runtime",
    ]);
    expect([...RUNTIME_SCOPED_MEMBER_KEYS].sort()).toEqual(
      [...[...HOST_OVERRIDE_MEMBER_KEYS].filter((k) => k !== "runtime"), "chrome"].sort(),
    );
  });

  it("accepts a valid kernel hosts.stu overlay and preserves base spec when hosts is absent", () => {
    const valid = RigSpecSchema.validate(kernelSpecWithStuHost());
    expect(valid.errors).toEqual([]);
    expect(valid.valid).toBe(true);

    const noHosts = multiRuntimeBaseSpec();
    expect(RigSpecSchema.validate(noHosts).valid).toBe(true);
    const normalized = RigSpecSchema.normalize(noHosts);
    expect(normalized.hosts).toBeUndefined();
    expect(RigSpecCodec.serialize(normalized)).not.toContain("hosts:");
  });

  it.each([
    "localhost",
    "Localhost",
    "local",
    "LOCAL",
    "host",
    "kernel",
    "Kernel",
    "external",
    "EXTERNAL",
    "../stu",
    "stu/1",
    "",
    " stu ",
    "-bad",
  ])("rejects invalid or reserved host key %j", (badHost) => {
    const spec = multiRuntimeBaseSpec({ [badHost]: { members: { "verify.qa": { runtime: "pi" } } } });
    const res = RigSpecSchema.validate(spec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.startsWith(`hosts.${badHost}:`))).toBe(true);
  });

  it("rejects malformed hosts structures and unknown keys in host blocks", () => {
    expect(RigSpecSchema.validate({ ...multiRuntimeBaseSpec(), hosts: null }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...multiRuntimeBaseSpec(), hosts: [] }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...multiRuntimeBaseSpec(), hosts: { stu: null } }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...multiRuntimeBaseSpec(), hosts: { stu: {} } }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...multiRuntimeBaseSpec(), hosts: { stu: { members: [] } } }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...multiRuntimeBaseSpec(), hosts: { stu: { members: { "verify.qa": null } } } }).valid).toBe(false);

    const unknownHostKey = RigSpecSchema.validate({
      ...multiRuntimeBaseSpec(),
      hosts: { stu: { members: {}, pods: [] } },
    });
    expect(unknownHostKey.valid).toBe(false);
    expect(unknownHostKey.errors.some((e) => e.includes('hosts.stu.pods: unknown key "pods"'))).toBe(true);
  });

  it("rejects unknown member targets and surge seat ids (even if passed in externalQualifiedIds)", () => {
    const unknownTarget = RigSpecSchema.validate(
      multiRuntimeBaseSpec({ stu: { members: { "verify.missing": { runtime: "pi" } } } }),
    );
    expect(unknownTarget.valid).toBe(false);
    expect(unknownTarget.errors.some((e) => e.includes('hosts.stu.members.verify.missing: unknown member "verify.missing"'))).toBe(true);

    const surgeTarget = RigSpecSchema.validate(
      multiRuntimeBaseSpec({ stu: { members: { "verify.qa2": { runtime: "pi" } } } }),
      { externalQualifiedIds: ["verify.qa2"] },
    );
    expect(surgeTarget.valid).toBe(false);
    expect(surgeTarget.errors.some((e) => e.includes('hosts.stu.members.verify.qa2: unknown member "verify.qa2"'))).toBe(true);
  });

  it.each([
    ["id", "other"],
    ["agent_ref", "local:agents/other"],
    ["profile", "other"],
    ["permission_policy", "builtin:open"],
    ["ask_in_modal", true],
    ["startup", { files: [], actions: [] }],
    ["edges", []],
    ["pods", []],
    ["restore_policy", "relaunch_fresh"],
    ["compaction_strategy", "harness_native"],
    ["mechanic", "mech@dev-rig"],
    ["role", "reviewer"],
    ["starter_ref", { name: "foo" }],
    ["cwd", "/tmp"],
    ["label", "Renamed"],
    ["session_source", { mode: "fork", ref: { kind: "native_id", value: "abc" } }],
    ["relaunch_checks", {}],
    ["modle", "typo"],
  ])("rejects disallowed host override key %s", (key, value) => {
    const spec = multiRuntimeBaseSpec({
      stu: { members: { "verify.qa": { [key]: value } } },
    });
    const res = RigSpecSchema.validate(spec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes(`hosts.stu.members.verify.qa.${key}:`))).toBe(true);
  });
});

describe("workspaces-j6qm U1: clean-slate strip, same-runtime merge, and whole-matrix validation", () => {
  it("clean-slate strips all base runtime-scoped fields on runtime switch (claude->pi, codex->agy, pi->agy)", () => {
    const raw = multiRuntimeBaseSpec({
      stu: {
        members: {
          "build.claude": { runtime: "pi", model: "gemini-app/gemini-neon", env_passthrough: ["TYPESAFE_API_KEY"] },
          "build.codex": { runtime: "agy", model: "gemini-pro" },
          "build.pi": { runtime: "agy" },
        },
      },
    });
    const validation = RigSpecSchema.validate(raw);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);

    const resolved = resolveRigSpecForHost(raw, { hostName: "stu" });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.matchedHost).toBe("stu");

    // Claude -> Pi: remote_control, claude_config_dir, effort stripped; Pi fields applied.
    const claudeMember = getRawMember(resolved.raw, "build", "claude");
    expect(claudeMember).toMatchObject({
      id: "claude",
      agent_ref: "local:agents/claude",
      runtime: "pi",
      model: "gemini-app/gemini-neon",
      env_passthrough: ["TYPESAFE_API_KEY"],
    });
    expect(claudeMember).not.toHaveProperty("remote_control");
    expect(claudeMember).not.toHaveProperty("chrome");
    expect(claudeMember).not.toHaveProperty("claude_config_dir");
    expect(claudeMember).not.toHaveProperty("effort");

    // Codex -> Agy: codex_config_profile, mcp_servers, effort stripped.
    const codexMember = getRawMember(resolved.raw, "build", "codex");
    expect(codexMember).toMatchObject({ runtime: "agy", model: "gemini-pro" });
    expect(codexMember).not.toHaveProperty("codex_config_profile");
    expect(codexMember).not.toHaveProperty("mcp_servers");
    expect(codexMember).not.toHaveProperty("effort");

    // Pi -> Agy: env_passthrough, pi, model stripped.
    const piMember = getRawMember(resolved.raw, "build", "pi");
    expect(piMember).toMatchObject({ runtime: "agy" });
    expect(piMember).not.toHaveProperty("env_passthrough");
    expect(piMember).not.toHaveProperty("pi");
    expect(piMember).not.toHaveProperty("model");

    // Input raw was NOT mutated.
    expect(getRawMember(raw, "build", "claude")?.["runtime"]).toBe("claude-code");
    expect(getRawMember(raw, "build", "claude")?.["remote_control"]).toBe(true);
  });

  it("same-runtime override merges fields and allows explicit null to clear optional fields (but never runtime: null)", () => {
    const raw = multiRuntimeBaseSpec({
      stu: {
        members: {
          "build.pi": { model: null, effort: "low" },
          "build.codex": { runtime: "codex", effort: null },
        },
      },
    });
    expect(RigSpecSchema.validate(raw).errors).toEqual([]);

    const resolved = resolveRigSpecForHost(raw, { hostName: "stu" });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const piMember = getRawMember(resolved.raw, "build", "pi");
    expect(piMember).toMatchObject({
      runtime: "pi",
      effort: "low",
      env_passthrough: ["TYPESAFE_API_KEY"],
      pi: { link_operator_models: true },
    });
    expect(piMember).not.toHaveProperty("model");

    const codexMember = getRawMember(resolved.raw, "build", "codex");
    expect(codexMember).toMatchObject({ runtime: "codex", codex_config_profile: "strict", model: "gpt-5-codex" });
    expect(codexMember).not.toHaveProperty("effort");

    const nullRuntime = multiRuntimeBaseSpec({ stu: { members: { "verify.qa": { runtime: null } } } });
    const bad = RigSpecSchema.validate(nullRuntime);
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.includes("hosts.stu.members.verify.qa.runtime:"))).toBe(true);
  });

  it("validates the whole matrix of every declared host at RigSpecSchema.validate() time", () => {
    // Valid stu + invalid sparky (Pi-only env_passthrough on agy runtime) -> rejected!
    const piFieldOnAgy = kernelSpecWithStuHost({
      sparky: {
        members: {
          "operator.agent": { env_passthrough: ["TYPESAFE_API_KEY"] },
        },
      },
    });
    const r1 = RigSpecSchema.validate(piFieldOnAgy);
    expect(r1.valid).toBe(false);
    expect(r1.errors.some((e) => e.includes("hosts.sparky.members.operator.agent.env_passthrough:"))).toBe(true);

    // Pi conflict (pi.link_operator_models: true + model_overrides) inside stu block -> rejected!
    const piConflict = multiRuntimeBaseSpec({
      stu: {
        members: {
          "build.pi": {
            model_overrides: { "gemini-app": { "gemini-neon": { contextWindow: 128000 } } },
          },
        },
      },
    });
    const r2 = RigSpecSchema.validate(piConflict);
    expect(r2.valid).toBe(false);
    expect(r2.errors.some((e) => e.includes("hosts.stu.members.build.pi") && e.includes("conflict"))).toBe(true);

    // Claude code_mode: true without claude_config_dir after runtime switch -> rejected!
    const codeModeNoDir = multiRuntimeBaseSpec({
      stu: {
        members: {
          "verify.qa": { runtime: "claude-code", code_mode: true },
        },
      },
    });
    const r3 = RigSpecSchema.validate(codeModeNoDir);
    expect(r3.valid).toBe(false);
    expect(r3.errors.some((e) => e.includes("hosts.stu.members.verify.qa.code_mode:"))).toBe(true);

    // Non-overridable base ask_in_modal: true on a Claude seat switched to pi -> rejected (never silently stripped)!
    const baseWithAskInModal = multiRuntimeBaseSpec({
      stu: { members: { "build.claude": { runtime: "pi" } } },
    });
    const claudeBase = getRawMember(baseWithAskInModal, "build", "claude");
    if (claudeBase) claudeBase["ask_in_modal"] = true;
    const r4 = RigSpecSchema.validate(baseWithAskInModal);
    expect(r4.valid).toBe(false);
    expect(r4.errors.some((e) => e.includes("hosts.stu.members.build.claude.ask_in_modal:"))).toBe(true);

    // Unsupported runtime in host block -> rejected!
    const unsupported = multiRuntimeBaseSpec({
      stu: { members: { "verify.qa": { runtime: "pda" } } },
    });
    const r5 = RigSpecSchema.validate(unsupported);
    expect(r5.valid).toBe(false);
    expect(r5.errors.some((e) => e.includes("hosts.stu.members.verify.qa.runtime: unsupported runtime 'pda'"))).toBe(true);
  });
});

describe("workspaces-j6qm U1: resolveRigSpecForHost selector rules and codec round-trip", () => {
  it("matches hostName alone, selfHostId alone, or equal pair; ignores reserved tokens and prototype keys", () => {
    const raw = kernelSpecWithStuHost();

    // hostName = "stu", selfHostId = auto-minted "host-e7df0828" (not in hosts) -> matches "stu"
    const byName = resolveRigSpecForHost(raw, { hostName: "stu", selfHostId: "host-e7df0828" });
    expect(byName.ok).toBe(true);
    if (byName.ok) {
      expect(byName.matchedHost).toBe("stu");
      expect(must(must(byName.spec.pods[0]).members[0]).runtime).toBe("pi");
      expect(must(must(byName.spec.pods[0]).members[0]).model).toBe("gemini-app/gemini-neon");
      expect(must(must(byName.spec.pods[1]).members[0]).runtime).toBe("pi");
    }

    // hostName = "localhost" (reserved default, ignored!), selfHostId = "stu" -> matches "stu"
    const bySelfId = resolveRigSpecForHost(raw, { hostName: "localhost", selfHostId: "stu" });
    expect(bySelfId.ok).toBe(true);
    if (bySelfId.ok) {
      expect(bySelfId.matchedHost).toBe("stu");
      expect(must(must(bySelfId.spec.pods[0]).members[0]).runtime).toBe("pi");
    }

    // Both equal "stu" -> not ambiguous
    const sameBoth = resolveRigSpecForHost(raw, { hostName: " stu ", selfHostId: "stu" });
    expect(sameBoth.ok).toBe(true);
    if (sameBoth.ok) expect(sameBoth.matchedHost).toBe("stu");

    // Neither matches (Sparky) -> base spec unchanged, matchedHost: null
    const unmatched = resolveRigSpecForHost(raw, { hostName: "localhost", selfHostId: "host-e7df0828" });
    expect(unmatched.ok).toBe(true);
    if (unmatched.ok) {
      expect(unmatched.matchedHost).toBeNull();
      expect(must(must(unmatched.spec.pods[0]).members[0]).runtime).toBe("agy");
      expect(must(must(unmatched.spec.pods[0]).members[0]).model).toBe("gemini-pro");
    }

    // Prototype property names never match
    for (const proto of ["toString", "constructor", "__proto__"]) {
      const res = resolveRigSpecForHost(raw, { hostName: proto, selfHostId: proto });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.matchedHost).toBeNull();
    }
  });

  it("resolves a spec without hosts: byte-identically through resolveRigSpecForHost", () => {
    const raw = kernelSpecWithStuHost();
    delete raw["hosts"];
    const snapshot = structuredClone(raw);
    const baselineSpec = RigSpecSchema.normalize(raw);
    const baselineYaml = RigSpecCodec.serialize(baselineSpec);

    for (const selector of [
      { hostName: "stu", selfHostId: "sparky" },
      { hostName: "localhost" },
      {},
    ]) {
      const res = resolveRigSpecForHost(raw, selector);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.matchedHost).toBeNull();
        expect(res.raw).toEqual(snapshot);
        expect(res.spec).toEqual(baselineSpec);
        expect(res.spec.hosts).toBeUndefined();
        expect(RigSpecCodec.serialize(res.spec)).toBe(baselineYaml);
      }
    }
    expect(raw).toEqual(snapshot);
  });

  it("never falls back to os.hostname() when neither hostName nor selfHostId matches a declared host", () => {
    const osHost = hostname().trim();
    const extraHosts: Record<string, unknown> = validateSpecHostKey(osHost) === null
      ? {
          [osHost]: {
            members: {
              "operator.agent": { runtime: "pi", model: "gemini-app/gemini-neon" },
            },
          },
        }
      : {};
    const raw = kernelSpecWithStuHost(extraHosts);
    expect(RigSpecSchema.validate(raw).errors).toEqual([]);
    const res = resolveRigSpecForHost(raw, { hostName: "localhost", selfHostId: "host-e7df0828" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.matchedHost).toBeNull();
      expect(must(must(res.spec.pods[0]).members[0]).runtime).toBe("agy");
      expect(must(must(res.spec.pods[0]).members[0]).model).toBe("gemini-pro");
    }
  });

  it("fails closed with spec_host_ambiguous naming both keys when hostName and selfHostId match distinct hosts", () => {
    const raw = kernelSpecWithStuHost({
      sparky: {
        members: {
          "operator.agent": { model: "gemini-2.5-pro" },
        },
      },
    });
    const res = resolveRigSpecForHost(raw, { hostName: "stu", selfHostId: "sparky" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe("spec_host_ambiguous");
      if (res.error === "spec_host_ambiguous") {
        expect(res.candidates).toEqual(["stu", "sparky"]);
      }
      expect(res.message).toContain("stu");
      expect(res.message).toContain("sparky");
    }
  });

  it("round-trips all 11 allowlisted host override fields (including null clears and false booleans) through RigSpecCodec", () => {
    const raw = multiRuntimeBaseSpec({
      stu: {
        members: {
          "build.claude": {
            runtime: "claude-code",
            model: null,
            effort: "low",
            remote_control: false,
            code_mode: true,
            claude_config_dir: "~/.claude-stu",
          },
          "build.codex": {
            codex_config_profile: "fast",
            mcp_servers: {
              context7: { command: "/usr/local/bin/context7-mcp", args: ["--stdio"], enabled_tools: ["query"] },
            },
          },
          "build.pi": {
            env_passthrough: ["TYPESAFE_API_KEY", "CUSTOM_TOKEN"],
            pi: { link_operator_models: false },
            model_overrides: {
              "gemini-app": { "gemini-neon": { contextWindow: 200000 } },
            },
          },
          "verify.qa": {
            runtime: "pi",
            model: "gemini-app/gemini-neon",
          },
        },
      },
    });
    expect(RigSpecSchema.validate(raw).errors).toEqual([]);

    const normalized1 = RigSpecSchema.normalize(raw);
    const yaml = RigSpecCodec.serialize(normalized1);
    const reparsed = RigSpecCodec.parse(yaml);
    expect(RigSpecSchema.validate(reparsed).errors).toEqual([]);
    expect(isRecord(reparsed)).toBe(true);
    if (!isRecord(reparsed)) return;
    const normalized2 = RigSpecSchema.normalize(reparsed);
    expect(normalized2.hosts).toEqual(normalized1.hosts);

    // Resolving after round-trip produces the exact same host-effective spec.
    const r1 = resolveRigSpecForHost(raw, { hostName: "stu" });
    const r2 = resolveRigSpecForHost(reparsed, { hostName: "stu" });
    expect(r1.ok && r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      expect(r2.spec).toEqual(r1.spec);
    }
  });
});
