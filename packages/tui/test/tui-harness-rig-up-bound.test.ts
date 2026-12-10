// workspaces-oa25: the harness's `rig up` kill is a CEILING at the load cap, and the daemon-poll phase reads the load when the CLI is done.
//
// The failure it closes (CoS gate b36, tui-real-terminal-blocked): "rig up ran out of its bound after 219418 ms (bound 180000 ms x 1.00;
// 1-minute load 7.14 at the start)". The bound was read ONCE, at the start, at a load of 7 (x1.00); the load then rose to about 200 and the CLI was
// killed at 180 s on a run a loaded host needed 219 s for. A real run cannot be forced to take 220 s here, so these rows are STRUCTURAL: they read
// the harness's code lines (comments dropped) and pin the shape of the one call. What they do not prove is the behaviour under a load of 200.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HARNESS = fileURLToPath(new URL("./helpers/tui-harness.ts", import.meta.url));

/** The file's code lines: block comments, line comments and blank lines dropped, so a comment that names the old shape cannot satisfy a pin. */
function codeLines(text: string): string[] {
  const lines: string[] = [];
  let inBlock = false;
  for (const raw of text.split("\n")) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      inBlock = false;
      line = line.slice(end + 2);
    }
    for (;;) {
      const start = line.indexOf("/*");
      if (start === -1) break;
      const end = line.indexOf("*/", start + 2);
      if (end === -1) { inBlock = true; line = line.slice(0, start); break; }
      line = line.slice(0, start) + line.slice(end + 2);
    }
    const cut = line.replace(/\s\/\/.*$/, "").replace(/^\s*\/\/.*$/, "").trimEnd();
    if (cut.trim() !== "") lines.push(cut);
  }
  return lines;
}

const lines = codeLines(readFileSync(HARNESS, "utf8"));
const indexOf = (needle: RegExp): number => lines.findIndex((l) => needle.test(l));

describe("the harness's rig up bound (workspaces-oa25)", () => {
  it("the code-line reader drops comments (positive and negative control)", () => {
    expect(codeLines("a // b\n/* c\n d */ e\n// f\n  g")).toEqual(["a", " e", "  g"]);
    expect(codeLines("x /* y */ z")).toEqual(["x  z"]);
  });

  it("the CLI's kill bound is the ceiling RIG_UP_MS x MAX_LOAD_SCALE, never a load reading taken at the start", () => {
    const call = lines.filter((l) => l.includes('runRig(["up", stagedSpec'));
    expect(call, "the harness makes exactly one `rig up` call of the staged spec").toHaveLength(1);
    expect(call[0]).toContain("RIG_UP_MS * MAX_LOAD_SCALE");
    expect(call[0], "not the scaled bound of a reading taken before the wait").not.toMatch(/\bbound\.ms\b|waitBound\(/);
  });

  it("the load-scaled bound that judges the rest is made AFTER the CLI returned, so it reads the load as it is then", () => {
    const up = indexOf(/runRig\(\["up", stagedSpec/);
    const bound = indexOf(/const bound = waitBound\(RIG_UP_MS\)/);
    expect(up, "the rig up call is in the harness").toBeGreaterThan(-1);
    expect(bound, "the bound is made in the harness").toBeGreaterThan(-1);
    expect(bound).toBeGreaterThan(up);
    expect(lines.filter((l) => l.includes('const bound = waitBound(RIG_UP_MS)')), "and made once").toHaveLength(1);
  });

  it("a CLI killed by its ceiling says so (RigResult.timedOut), instead of reading as a failed command", () => {
    expect(lines.some((l) => /\bup\.timedOut\b/.test(l))).toBe(true);
  });
});
