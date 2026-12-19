// OPR.0.3.4.7 / workspaces-43k2.87 (F202) — Codex profile-v2 preflight probe tests.
// Covers:
//   1. Pure domain policy (`verifyCodexProfileLoads`, `interpretCodexProfileLoadOutcome`, `verifyCodexProfiles`)
//      exercising typed `CodexProfileLoadOutcome` variants with no shell strings or stderr regexes.
//   2. Node/CLI adapter (`createNodeCodexProfileProbe`, `buildCodexProfileProbeCommand`,
//      `classifyCodexProfileProbeError`) owning shell quoting, timeout bounding, and stderr regexes.
//   3. Domain + adapter composition preserving byte-identical verdicts and guidance.

import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_CODEX_PROFILE_PROBE_TIMEOUT_MS,
  interpretCodexProfileLoadOutcome,
  verifyCodexProfileLoads,
  type CodexProfileLoadOutcome,
  type CodexProfileProbe,
} from "../src/domain/provider/codex/codex-profile-preflight.js";
import {
  buildCodexProfileProbeCommand,
  classifyCodexProfileProbeError,
  createNodeCodexProfileProbe,
} from "../src/adapters/node-codex-profile-probe.js";
import { verifyCodexProfiles } from "../src/domain/rigspec-preflight.js";
import type { RigSpec as PodRigSpec } from "../src/domain/rigspec-types.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

describe("verifyCodexProfileLoads (domain policy over typed CodexProfileProbe port)", () => {
  it("PASS: loaded outcome returns ok=true with profile and passes default timeout", async () => {
    const probe = vi.fn<CodexProfileProbe>(() => Promise.resolve({ kind: "loaded" }));
    const result = await verifyCodexProfileLoads("openrig_pm", probe, undefined, "~/.codex");
    expect(result).toEqual({ ok: true, profile: "openrig_pm" });
    expect(probe).toHaveBeenCalledWith("openrig_pm", DEFAULT_CODEX_PROFILE_PROBE_TIMEOUT_MS);
  });

  it("FAIL: legacy_table outcome formats legacy migration guidance with codexHome", async () => {
    const probe = vi.fn<CodexProfileProbe>(() =>
      Promise.resolve({ kind: "legacy_table", reason: "legacy [profiles.openrig_pm] found" }),
    );
    const result = await verifyCodexProfileLoads("openrig_pm", probe, undefined, "/custom/codex");
    expect(result).toEqual({
      ok: false,
      profile: "openrig_pm",
      error: "Codex profile 'openrig_pm' failed to load: legacy [profiles.openrig_pm] found",
      migrationHint: "Move the profile settings into /custom/codex/openrig_pm.config.toml and remove the legacy [profiles.openrig_pm] table/selector from config.toml.",
    });
  });

  it("FAIL: failed outcome formats valid-TOML hint with manual phrasing for default ~/.codex", () => {
    const result = interpretCodexProfileLoadOutcome(
      "qa_invalid",
      { kind: "failed", reason: "expected newline" },
      "~/.codex",
    );
    expect(result).toEqual({
      ok: false,
      profile: "qa_invalid",
      error: "Codex profile 'qa_invalid' failed to load: expected newline",
      migrationHint: "Check ~/.codex/qa_invalid.config.toml is valid TOML (an absent file is OK — Codex default-layers it). Run 'codex -p qa_invalid mcp list' manually to diagnose.",
    });
  });

  it("FAIL: failed outcome uses CODEX_HOME phrasing when codexHome is non-default", () => {
    const result = interpretCodexProfileLoadOutcome(
      "qa_invalid",
      { kind: "failed", reason: "bad toml" },
      "/srv/codex",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.migrationHint).toContain("with the same CODEX_HOME to diagnose.");
      expect(result.migrationHint).not.toContain("manually to diagnose");
    }
  });

  it("FAIL: timed_out outcome formats timeout duration and diagnostic hint", async () => {
    const probe = vi.fn<CodexProfileProbe>((_profile, timeoutMs) =>
      Promise.resolve({ kind: "timed_out", timeoutMs }),
    );
    const result = await verifyCodexProfileLoads("stuck", probe, 75, "~/.codex");
    expect(probe).toHaveBeenCalledWith("stuck", 75);
    expect(result).toEqual({
      ok: false,
      profile: "stuck",
      error: "Codex profile 'stuck' failed to load: Codex profile probe timed out after 75ms",
      migrationHint: "Check ~/.codex/stuck.config.toml is valid TOML (an absent file is OK — Codex default-layers it). Run 'codex -p stuck mcp list' manually to diagnose.",
    });
  });

  it("domain module holds no shell-quoting, Buffer, stderr property reads, or CLI legacy regexes (F202)", () => {
    const domainSource = readFileSync(
      new URL("../src/domain/provider/codex/codex-profile-preflight.ts", import.meta.url),
      "utf8",
    );
    expect(domainSource).not.toMatch(/\bshellQuote\b/);
    expect(domainSource).not.toMatch(/\bBuffer\b/);
    expect(domainSource).not.toMatch(/\.stderr\b/);
    expect(domainSource).not.toMatch(/cannot be used while/);
    expect(domainSource).not.toMatch(/legacy profile selector/);
    expect(domainSource).not.toMatch(/\bsetTimeout\b/);
  });
});

describe("createNodeCodexProfileProbe (Node/CLI adapter)", () => {
  it("PASS: valid profile invokes codex -p <profile> mcp list and returns loaded", async () => {
    const exec = vi.fn(() => Promise.resolve(""));
    const outcome = await createNodeCodexProfileProbe(exec)("openrig_pm", 10_000);
    expect(outcome).toEqual({ kind: "loaded" });
    expect(exec).toHaveBeenCalledWith("codex -p openrig_pm mcp list");
  });

  it("PASS: missing profile file (Codex treats absent .config.toml as valid default-config layering)", async () => {
    // Advisor ruling Option B: Codex 0.139+ exits 0 for an absent profile file
    // (default-config layering). Failing preflight on this would be a false
    // negative — preflight rejecting a config that launch ACCEPTS.
    const exec = vi.fn(() => Promise.resolve(""));
    const result = await verifyCodexProfileLoads("missing", createNodeCodexProfileProbe(exec), undefined, "~/.codex");
    expect(result.ok).toBe(true);
    expect(result.profile).toBe("missing");
  });

  it("FAIL: legacy [profiles.<name>] table blocks loading (all 4 legacy stderr matchers)", async () => {
    const legacyMessages = [
      "Error: failed to load configuration: --profile openrig_pm cannot be used while config.toml contains legacy [profiles.openrig_pm] config; move those settings into ~/.codex/openrig_pm.config.toml and remove the legacy selector/table.",
      "legacy profiles.dev detected",
      "cannot be used while config contains legacy settings",
      "found [profiles.qa] in config",
      "remove legacy profile selector from config.toml",
    ];
    for (const msg of legacyMessages) {
      const outcome = classifyCodexProfileProbeError(new Error(msg));
      expect(outcome.kind, msg).toBe("legacy_table");
    }

    const exec = vi.fn(() => Promise.reject(new Error(must(legacyMessages[0]))));
    const result = await verifyCodexProfileLoads("openrig_pm", createNodeCodexProfileProbe(exec), undefined, "~/.codex");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("failed to load");
    expect(result.migrationHint).toContain("Move the profile settings");
    expect(result.migrationHint).toContain("openrig_pm.config.toml");
    expect(result.migrationHint).toContain("[profiles.openrig_pm]");
  });

  it("FAIL: captures string and Buffer stderr from execSync-style errors (err.stderr)", async () => {
    const stringErr = Object.assign(new Error("Command failed"), {
      stderr: "Error: failed to load configuration: --profile test cannot be used while config.toml contains legacy [profiles.test] config",
    });
    const execStr = vi.fn(() => Promise.reject(stringErr));
    const resStr = await verifyCodexProfileLoads("test", createNodeCodexProfileProbe(execStr), undefined, "~/.codex");
    expect(resStr.ok).toBe(false);
    expect(resStr.error).toContain("failed to load");
    expect(resStr.migrationHint).toContain("Move the profile settings");

    const bufErr = Object.assign(new Error("Command failed"), {
      stderr: Buffer.from("line 1\n\nline 2\nline 3\nline 4 ignored"),
    });
    expect(classifyCodexProfileProbeError(bufErr)).toEqual({
      kind: "failed",
      reason: "line 1; line 2; line 3",
    });

    const emptyStrErr = Object.assign(new Error("fallback message"), { stderr: "" });
    expect(classifyCodexProfileProbeError(emptyStrErr)).toEqual({
      kind: "failed",
      reason: "fallback message",
    });
  });

  it("FAIL: invalid TOML stderr is NOT misclassified as legacy migration (surfaces parse reason)", async () => {
    const err = Object.assign(new Error("Command failed"), {
      stderr: "Error: failed to load configuration\nexpected newline, found a period at line 3 column 12\n  in /Users/x/.codex/qa_invalid.config.toml",
    });
    const exec = vi.fn(() => Promise.reject(err));
    const result = await verifyCodexProfileLoads("qa_invalid", createNodeCodexProfileProbe(exec), undefined, "~/.codex");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("expected newline");
    expect(result.migrationHint).not.toContain("[profiles.qa_invalid]");
    expect(result.migrationHint).toContain("valid TOML");
  });

  it("honest failure: unknown error carries generic hint", async () => {
    const exec = vi.fn(() => Promise.reject(new Error("permission denied")));
    const result = await verifyCodexProfileLoads("test", createNodeCodexProfileProbe(exec), undefined, "~/.codex");
    expect(result.ok).toBe(false);
    expect(result.migrationHint).toContain("manually to diagnose");
  });

  it("FAIL: probe is bounded by timeout (never hangs indefinitely)", async () => {
    const exec = vi.fn(() => new Promise<string>(() => { return; }));
    const outcome = await createNodeCodexProfileProbe(exec)("stuck", 50);
    expect(outcome).toEqual({ kind: "timed_out", timeoutMs: 50 });

    const result = await verifyCodexProfileLoads("stuck", createNodeCodexProfileProbe(exec), 50, "~/.codex");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("timed out");
  });

  it("profile name with special characters is shell-quoted", async () => {
    expect(buildCodexProfileProbeCommand("openrig_pm")).toBe("codex -p openrig_pm mcp list");
    expect(buildCodexProfileProbeCommand("my profile")).toBe("codex -p 'my profile' mcp list");
    expect(buildCodexProfileProbeCommand("it's")).toBe("codex -p 'it'\\''s' mcp list");

    const exec = vi.fn(() => Promise.resolve(""));
    await verifyCodexProfileLoads("my profile", createNodeCodexProfileProbe(exec), undefined, "~/.codex");
    expect(exec).toHaveBeenCalledWith("codex -p 'my profile' mcp list");
  });
});

describe("verifyCodexProfiles (rigspec integration)", () => {
  function makeSpec(members: { id: string; runtime: string; codexConfigProfile?: string }[]): PodRigSpec {
    return stubOf<PodRigSpec>({
      name: "test-rig",
      version: "0.2",
      pods: [{
        id: "dev",
        label: "Dev",
        members: members.map((m) => stubOf<PodRigSpec["pods"][number]["members"][number]>({
          id: m.id,
          runtime: m.runtime,
          agentRef: "local:agents/test",
          cwd: ".",
          codexConfigProfile: m.codexConfigProfile,
        })),
        edges: [],
      }],
      edges: [],
    });
  }

  const loadedProbe = () => vi.fn<CodexProfileProbe>(() => Promise.resolve<CodexProfileLoadOutcome>({ kind: "loaded" }));

  it("reads the injected profile home for each profile instead of the process environment", async () => {
    const homes = ["/first-home", "/second-home"];
    const readHome = vi.fn(() => must(homes.shift()));
    const probe = vi.fn<CodexProfileProbe>(() => Promise.resolve({ kind: "failed", reason: "invalid" }));
    const errors = await verifyCodexProfiles(makeSpec([
      { id: "one", runtime: "codex", codexConfigProfile: "one" },
      { id: "two", runtime: "codex", codexConfigProfile: "two" },
    ]), probe, readHome);
    expect(readHome).toHaveBeenCalledTimes(2);
    expect(errors[0]).toContain("/first-home/one.config.toml");
    expect(errors[1]).toContain("/second-home/two.config.toml");
  });

  it("skips non-codex members", async () => {
    const probe = loadedProbe();
    const errors = await verifyCodexProfiles(
      makeSpec([{ id: "impl", runtime: "claude-code" }]),
      probe,
      () => "~/.codex",
    );
    expect(errors).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("skips codex members without a profile", async () => {
    const probe = loadedProbe();
    const errors = await verifyCodexProfiles(
      makeSpec([{ id: "impl", runtime: "codex" }]),
      probe,
      () => "~/.codex",
    );
    expect(errors).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("probes codex member with a profile", async () => {
    const probe = loadedProbe();
    const errors = await verifyCodexProfiles(
      makeSpec([{ id: "impl", runtime: "codex", codexConfigProfile: "openrig_pm" }]),
      probe,
      () => "~/.codex",
    );
    expect(errors).toHaveLength(0);
    expect(probe).toHaveBeenCalledWith("openrig_pm", DEFAULT_CODEX_PROFILE_PROBE_TIMEOUT_MS);
  });

  it("dedupes same profile across multiple members", async () => {
    const probe = loadedProbe();
    const errors = await verifyCodexProfiles(
      makeSpec([
        { id: "qa", runtime: "codex", codexConfigProfile: "shared" },
        { id: "ops", runtime: "codex", codexConfigProfile: "shared" },
      ]),
      probe,
      () => "~/.codex",
    );
    expect(errors).toHaveLength(0);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("returns error for a failing profile", async () => {
    const probe = vi.fn<CodexProfileProbe>(() =>
      Promise.resolve({ kind: "failed", reason: "failed to load configuration" }),
    );
    const errors = await verifyCodexProfiles(
      makeSpec([{ id: "impl", runtime: "codex", codexConfigProfile: "broken" }]),
      probe,
      () => "~/.codex",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("dev.impl");
    expect(errors[0]).toContain("broken");
  });
});
