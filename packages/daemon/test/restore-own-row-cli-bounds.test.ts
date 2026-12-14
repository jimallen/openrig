// workspaces-rorc: restore-own-row-cli.integration's process bounds and test timeouts are KILL CEILINGS at the shared load cap, never a bare number.
//
// The failure it closes: a loaded host killed `rig up` at the file's fixed 180 s and the helper reported `{"code":1}` with empty output, indistinguishable from a command that failed
// (the cid9 row 1 shape). The product cause of the other symptom in that file, "painted nothing, so its paste mode is unknown", was the first-paint clock counting the attach handshake
// (workspaces-jd09, merged). This pin is structural: it reads the file's code lines and does not prove the behaviour of a starved host.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const FILE = fileURLToPath(new URL("./restore-own-row-cli.integration.test.ts", import.meta.url));

/** Code lines only: whole-line and trailing `//` comments dropped, so a comment that names the old shape cannot satisfy the pin. */
const code = (text: string): string[] => text.split("\n").map((l) => l.replace(/^\s*\/\/.*$/, "").replace(/\s\/\/.*$/, "")).filter((l) => l.trim() !== "");

/** Every duration literal in the code that is a bound: `timeout: N`, a default `t = N`, or a trailing `}, N);` of an it/hook. */
function bounds(lines: string[]): { line: string; text: string }[] {
  return lines.flatMap((line) => [...line.matchAll(/(?:timeout: |\bt = |^\s*\}, )(\d[\d_]*)(?![\d_])( \* MAX_LOAD_SCALE)?/g)].map((m) => ({ line: line.trim(), text: m[0] + "" })));
}

describe("restore-own-row-cli.integration's bounds", () => {
  const lines = code(readFileSync(FILE, "utf8"));
  const found = bounds(lines);

  it("the reader finds a bare bound and a scaled one (positive and negative control), and the population is printed", () => {
    expect(bounds(["    }, 400_000);"]).map((b) => b.text)).toEqual(["    }, 400_000"]);
    expect(bounds(["    }, 400_000 * MAX_LOAD_SCALE);"]).every((b) => b.text.includes("MAX_LOAD_SCALE"))).toBe(true);
    expect(found.length, `bounds found: ${String(found.length)}`).toBeGreaterThanOrEqual(14);
  });

  it("every bound takes MAX_LOAD_SCALE", () => {
    expect(found.filter((b) => !b.text.includes("MAX_LOAD_SCALE")).map((b) => b.line), `bounds scanned: ${String(found.length)}`).toEqual([]);
  });

  it("a process killed by its bound says so (`timedOut`), beside the code 1 and empty output a failed command shows", () => {
    expect(lines.some((l) => l.includes('timedOut: true as const'))).toBe(true);
  });
});
