// workspaces-sa8q: every producer of an arbitrated `needsInput` serves a count of 0 with a null reason; only a positive count carries one.
// deriveSeatStatus relies on it (seat-status.ts, the hook branch reads the hook's reason alone, as pinned in seat-status.test.ts).
// The census is positional: every `needsInput: { count: <0>, reason: <x> }` literal in src, with the total printed by the positive control.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DAEMON_ROOT } from "./helpers/fork-hexagonal-boundary.js";

const literals = (): { file: string; line: number; text: string }[] =>
  execFileSync("git", ["grep", "-n", "-E", "needsInput: \\{ count:", "--", "src"], { cwd: DAEMON_ROOT, encoding: "utf8" })
    .split("\n").filter((l) => l !== "")
    .map((l) => { const [file = "", line = "0", ...rest] = l.split(":"); return { file, line: Number(line), text: rest.join(":") }; });

const isCountZero = (text: string): boolean => /needsInput: \{ count: 0\b/.test(text);
const reasonIsNull = (text: string): boolean => /count: 0\s*,\s*reason: null\s*\}/.test(text);

describe("a count-0 needsInput never carries a reason (workspaces-sa8q)", () => {
  it("positive control: the scan sees the producers (count-0 and positive-count literals), and its predicates tell them apart", () => {
    const all = literals();
    expect(all.length).toBeGreaterThanOrEqual(10);
    expect(all.filter((l) => isCountZero(l.text)).length).toBeGreaterThanOrEqual(6);
    expect(all.some((l) => !isCountZero(l.text))).toBe(true);
    expect(reasonIsNull("needsInput: { count: 0, reason: null }")).toBe(true);
    expect(reasonIsNull('needsInput: { count: 0, reason: "x" }')).toBe(false);
  });

  it("every count-0 literal in src has a null reason", () => {
    const offenders = literals().filter((l) => isCountZero(l.text) && !reasonIsNull(l.text)).map((l) => `${path.posix.join("src", l.file.replace(/^src\//, ""))}:${String(l.line)}`);
    expect(offenders).toEqual([]);
  });
});
