import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import {
  authoredMapping,
  checkDeclaredConfigurations,
  ConfigurationError,
  readDeclaredConfigurations,
  resolveConfiguration,
  stageConfiguration,
} from "../src/lib/bundle-configuration.js";
import { removeOwnedTemp } from "@openrig/daemon/owned-temp";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const STARTER_DIR = nodePath.join(REPO_ROOT, "packages", "daemon", "specs", "rigs", "launch", "starter");
const STARTER_RIG = nodePath.join(STARTER_DIR, "rig.yaml");

describe("HarnessTax 3B.1 — Declared configurations (--preset / --seat / --runtime) for all spec sources", () => {
  it("starter ships a valid configurations.yaml supporting recommended, all-claude, all-codex, and all-pi", () => {
    const declared = readDeclaredConfigurations(STARTER_DIR);
    expect(declared).not.toBeNull();
    const authored = authoredMapping(STARTER_RIG);
    expect(() => checkDeclaredConfigurations(declared!, authored)).not.toThrow();

    const allPi = resolveConfiguration(declared!, authored, { runtime: "pi" });
    expect(allPi.preset).toBe("all-pi");
    expect(allPi.mapping).toEqual({ "dev.build": "pi", "dev.review": "pi" });
  });

  it("--runtime maps all non-terminal seats, keeps terminal seats intact, and refuses undeclared runtimes loudly", () => {
    const declared = {
      recommended: "default",
      seats: {
        "dev.lead": { runtimes: { "claude-code": "default", pi: "default" } },
        "dev.qa": { runtimes: { codex: "default", "claude-code": "default" } },
      },
      presets: {
        default: { "dev.lead": "claude-code", "dev.qa": "codex", "ops.shell": "terminal" },
      },
    };
    const authored = { "dev.lead": "claude-code", "dev.qa": "codex", "ops.shell": "terminal" };

    const allClaude = resolveConfiguration(declared, authored, { runtime: "claude-code" });
    expect(allClaude.mapping).toEqual({ "dev.lead": "claude-code", "dev.qa": "claude-code", "ops.shell": "terminal" });

    // dev.qa does not declare pi -> loud refusal naming allowed runtimes
    expect(() => resolveConfiguration(declared, authored, { runtime: "pi" })).toThrow(ConfigurationError);
    expect(() => resolveConfiguration(declared, authored, { runtime: "pi" })).toThrow(/dev\.qa.*can't use 'pi'.*codex, claude-code/);

    // Combining --preset and --runtime refuses loudly
    expect(() => resolveConfiguration(declared, authored, { preset: "default", runtime: "claude-code" })).toThrow(/cannot combine --preset and --runtime/);
  });

  it("stageConfiguration clears stale authored model on runtime switch and anchors escaping local: agent_refs when requested", () => {
    const declared = readDeclaredConfigurations(STARTER_DIR)!;
    const authored = authoredMapping(STARTER_RIG);
    const chosen = resolveConfiguration(declared, authored, { preset: "all-pi" });

    const { stagingDir, rigSpecPath } = stageConfiguration(STARTER_DIR, STARTER_RIG, declared, chosen, { anchorEscapingLocalRefs: true });
    try {
      const staged = parseYaml(fs.readFileSync(rigSpecPath, "utf-8")) as {
        pods: Array<{ members: Array<{ id: string; runtime: string; model?: string; agent_ref: string }> }>;
      };
      const members = staged.pods[0]!.members;
      expect(members[0]!.runtime).toBe("pi");
      expect(members[1]!.runtime).toBe("pi");
      // Codex-specific model gpt-6-astra was cleared when dev.review switched to pi
      expect(members[1]!.model).toBeUndefined();
      // Escaping local:../../../agents/... refs were anchored as path:<abs> so staged spec resolves cleanly
      expect(members[0]!.agent_ref).toMatch(/^path:.*agents\/development\/implementer$/);
      expect(members[1]!.agent_ref).toMatch(/^path:.*agents\/development\/qa$/);
      expect(fs.existsSync(members[0]!.agent_ref.slice("path:".length))).toBe(true);
    } finally {
      removeOwnedTemp(stagingDir);
    }
  });

  it("stageConfiguration preserves authored model when a seat stays on its authored runtime", () => {
    const declared = readDeclaredConfigurations(STARTER_DIR)!;
    const authored = authoredMapping(STARTER_RIG);
    const chosen = resolveConfiguration(declared, authored, { seats: ["dev.build=pi"] });

    const { stagingDir, rigSpecPath } = stageConfiguration(STARTER_DIR, STARTER_RIG, declared, chosen, { anchorEscapingLocalRefs: true });
    try {
      const staged = parseYaml(fs.readFileSync(rigSpecPath, "utf-8")) as {
        pods: Array<{ members: Array<{ id: string; runtime: string; model?: string }> }>;
      };
      const review = staged.pods[0]!.members.find((m) => m.id === "review")!;
      expect(review.runtime).toBe("codex");
      expect(review.model).toBe("gpt-6-astra");
    } finally {
      removeOwnedTemp(stagingDir);
    }
  });
});
