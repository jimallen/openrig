// workspaces-oa25: the tests that run a resume through a real Claude or Codex resume adapter without testing its settle window name a short one.
//
// holdResumedPoll waits RESUME_SETTLE_MS (2.5 s, OF-167) in REAL time after a poll calls a resume "resumed": the adapters take `settleMs` (and
// `sleep`) for that. Measured alone on release-7 914116046: 19 tests of 8 files paid the 2.5 s without testing anything about it, and a test that
// costs 2.5 s alone fails its 20 s default at a slowdown of 8x, which a starved host reaches. These files build the adapter to test something
// else (the launch line, Remote Control, Code Mode, permissions, the environment), so every construction names `settleMs` or `sleep`.
// Not covered here: claude-resume.test.ts, codex-resume.test.ts and legacy-resume-settle.test.ts TEST the settle; and the tests that reach the
// settle through RestoreOrchestrator's inline StartupOrchestrator (startup-orchestrator.ts: `this.sleep(RESUME_SETTLE_MS)`), which has no
// `sleep` pass-through: 52 more tests still pay it (restore-orchestrator.test 40, rotation-restore 4, full-restore 3, code-mode-plumb 2,
// remote-control-lifecycle 2, and one more), a product seam this test-only unit does not add.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const FILES = [
  "claude-code-mode-launch", "claude-remote-control-launch", "claude-resume-rotation-restore", "claude-full-restore", "code-mode-plumb",
  "remote-control-lifecycle-census", "s03-bound-launch", "seat-launch-environment", "s03-native-permissions",
];

/** Every `new ClaudeResumeAdapter(` / `new CodexResumeAdapter(` call in a file's code, with its argument text up to the matching close paren. */
function constructions(text: string): string[] {
  const out: string[] = [];
  const re = /new (?:Claude|Codex)ResumeAdapter\(/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    let depth = 1, i = m.index + m[0].length;
    const start = i;
    let quote = "";
    for (; i < text.length && depth > 0; i++) {
      const c = must(text[i]);
      if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    const line = text.slice(lineStart, !text.includes("\n", m.index) ? text.length : text.indexOf("\n", m.index));
    if (/toContain\(|toMatch\(/.test(line)) continue;   // quoted source in a pin (`toContain("new ClaudeResumeAdapter(...")`), not a call
    out.push(text.slice(start, i - 1));
  }
  return out;
}

describe("the tests that do not test the resume settle name a short one", () => {
  it("the reader finds a construction and reads its arguments (positive controls)", () => {
    expect(constructions("a(new ClaudeResumeAdapter(tmux, { settleMs: 1 }))")).toEqual(["tmux, { settleMs: 1 }"]);
    expect(constructions("new CodexResumeAdapter(f.tmux, { launchPath: p(\")\") })")).toEqual(["f.tmux, { launchPath: p(\")\") }"]);
    expect(constructions("no adapter here")).toEqual([]);
    expect(constructions('expect(startup).toContain("new ClaudeResumeAdapter(tmux, { a })");'), "quoted source in a pin is not a call").toEqual([]);
  });

  it("every construction in these files names settleMs or sleep (population printed)", () => {
    const seen: { file: string; call: string }[] = [];
    for (const f of FILES) {
      const text = readFileSync(fileURLToPath(new URL(`./${f}.test.ts`, import.meta.url)), "utf8");
      for (const call of constructions(text)) seen.push({ file: f, call });
    }
    expect(seen.length, `constructions scanned: ${String(seen.length)}`).toBeGreaterThanOrEqual(15);
    expect(seen.filter((c) => !/\b(?:settleMs|sleep)\b/.test(c.call)).map((c) => `${c.file}: new …ResumeAdapter(${c.call.slice(0, 70)})`)).toEqual([]);
  });
});
