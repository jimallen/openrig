// workspaces-pocg.12 (verify-screen nit N3): restore-packet's runtime guard accepts the daemon's native runtimes ("claude-code", "codex") and NOTHING else; the vendor spelling "claude" is not a runtime.
// The guard was pinned by no row: a guard that also accepted "claude" survived every restore-packet test, at the base and at the pocg.12 tip alike.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProgram } from "../src/index.js";

describe("restore-packet write: the runtime guard is the native-runtime set", () => {
  let tmpRoot: string;
  let src: string;
  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "restore-packet-runtime-guard-"));
    src = path.join(tmpRoot, "claude.jsonl");
    fs.writeFileSync(src, JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "checking now" }] },
      cwd: "/Users/example/code/projects/openrig-hub",
      sessionId: "claude-final@openrig-velocity-claude",
    }), "utf8");
  });
  afterEach(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

  async function write(extra: string[]): Promise<{ target: string; stderr: string; exitCode: typeof process.exitCode }> {
    const target = path.join(tmpRoot, `packet-${Math.random().toString(36).slice(2)}`);
    const errors: string[] = [];
    const origError = console.error;
    const origExit = process.exitCode;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    process.exitCode = undefined;
    let exitCode: typeof process.exitCode;
    try {
      const program = createProgram();
      program.exitOverride();
      await program.parseAsync([
        "node", "rig", "restore-packet", "write",
        "--source-jsonl", src, "--target", target, "--target-rig", "openrig-velocity-claude",
        "--current-work-summary", "runtime guard pin.", "--authority-boundaries", "runtime guard pin only.",
        ...extra,
      ]);
      exitCode = process.exitCode;
    } finally {
      console.error = origError;
      process.exitCode = origExit;
    }
    return { target, stderr: errors.join("\n"), exitCode };
  }
  const targetRuntimeOf = (target: string): unknown => {
    const summary: unknown = JSON.parse(fs.readFileSync(path.join(target, "restore-summary.json"), "utf8"));
    return typeof summary === "object" && summary !== null && "target_runtime" in summary ? summary.target_runtime : undefined;
  };

  it("--target-runtime accepts codex and claude-code as given; the vendor spelling 'claude' falls back to claude-code", async () => {
    expect(targetRuntimeOf((await write(["--target-runtime", "codex", "--source-runtime", "claude-code"])).target)).toBe("codex");
    expect(targetRuntimeOf((await write(["--target-runtime", "claude-code", "--source-runtime", "claude-code"])).target)).toBe("claude-code");
    expect(targetRuntimeOf((await write(["--target-runtime", "claude", "--source-runtime", "claude-code"])).target)).toBe("claude-code");
  });

  it("--source-runtime 'claude' is refused with the flag's own message and exit 2, and writes no packet", async () => {
    const refused = await write(["--target-runtime", "claude-code", "--source-runtime", "claude"]);
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--source-runtime must be 'codex' or 'claude-code'; got 'claude'.");
    expect(fs.existsSync(refused.target)).toBe(false);
  });
});
