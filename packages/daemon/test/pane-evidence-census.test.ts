// workspaces-o9o.3 review (verify-sec, attempt 2): attention evidence is stored (restore.completed), redacted downstream, and
// must be read with soft wraps joined, or a token tmux wrapped across two rows is stored as two fragments the redactor
// misses. lifecycle-scenario-matrix.test.ts drives the Claude and Codex resume adapters end to end; this file pins the
// helper and, as a census, every evidence site in src.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { joinedPaneEvidence } from "../src/domain/terminal/pane-evidence.js";

const SRC = path.resolve(import.meta.dirname, "../src");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : e.name.endsWith(".ts") ? [p] : [];
  });
}

describe("pane evidence is read with soft wraps joined (workspaces-o9o.3)", () => {
  it("asks for joined lines and keeps the last 12", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${String(i)}`);
    const capturePaneContent = vi.fn(() => Promise.resolve(lines.join("\n")));
    expect(await joinedPaneEvidence({ capturePaneContent }, "s@r")).toBe(lines.slice(-12).join("\n"));
    expect(capturePaneContent).toHaveBeenCalledWith("s@r", 40, { joinWrappedLines: true });
  });

  it("an empty capture is empty evidence", async () => {
    expect(await joinedPaneEvidence({ capturePaneContent: () => Promise.resolve(null) }, "s@r")).toBe("");
  });

  // Census every .ts file in src: no adapter may build a 12-line evidence tail directly. Positive control: the
  // helper's exact call sites are counted, so a census that read no files cannot pass, and a new site fails this test.
  it("every evidence site in src reads through the helper", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(100);
    const tails = files.flatMap((f) => fs.readFileSync(f, "utf8").split("\n")
      .map((line, i) => ({ at: `${path.relative(SRC, f)}:${String(i + 1)}`, line }))
      .filter(({ line }) => line.includes('.slice(-12)')));
    expect(tails).toEqual([]);
    const calls = files.flatMap((f) => (fs.readFileSync(f, "utf8").match(/\bjoinedPaneEvidence\(/g) ?? []).map(() => path.relative(SRC, f)));
    expect(calls.filter((f) => f !== "domain/terminal/pane-evidence.ts").sort()).toEqual([
      // workspaces-siv6.5: ended-terminal resume helpers delegate to classifyEndedResumeTerminal and read evidence once.
      "adapters/claude-code-adapter.ts", "adapters/claude-code-adapter.ts", "adapters/claude-code-adapter.ts",
      // The shell timeout also retains launch evidence (workspaces-ihum).
      "adapters/claude-resume.ts", "adapters/claude-resume.ts", "adapters/claude-resume.ts", "adapters/claude-resume.ts", "adapters/claude-resume.ts", "adapters/claude-resume.ts",
      "adapters/codex-resume.ts", "adapters/codex-resume.ts", "adapters/codex-resume.ts",
      "adapters/codex-runtime-adapter.ts", "adapters/codex-runtime-adapter.ts", "adapters/codex-runtime-adapter.ts", "adapters/codex-runtime-adapter.ts",
      "adapters/pi-resume.ts",
      "domain/resume-settle.ts",
    ]);
  });
});
