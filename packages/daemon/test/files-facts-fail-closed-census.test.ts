// workspaces-egy6.1 (build-arch's condition for PathFacts `kind: "unreadable"`): no consumer may treat "unreadable" as "exists".
// Every call to a reader's `facts(` or `snapshot(` in src (outside the port and its adapter) must, within the lines that use its answer, either name
// `"unreadable"` (and refuse, skip or report) or demand a positive kind (`=== "directory"` / `=== "file"` / `!== "file"`), which an
// unreadable answer cannot satisfy. A consumer that read only `.mtime` or `.size` without either would not compile (the union), so the
// scan covers the one remaining hole: a bare `.kind !== "directory"`-style negative that lets `unreadable` through as "exists".
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "src");
const EXEMPT = new Set(["domain/files/files-ports.ts", "adapters/node-file-io.ts"]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

export function factsCalls(text: string): { line: number; window: string }[] {
  const lines = text.split("\n");
  const found: { line: number; window: string }[] = [];
  lines.forEach((l, i) => {
    if (l.includes('.facts(') || /\breader\.snapshot\(/.test(l)) found.push({ line: i + 1, window: lines.slice(i, i + 8).join("\n") });
  });
  return found;
}

// `if (v.kind === "file") throw ...` rejects the one kind and lets `unreadable` through as "fine" (verify-sec2 F001, mutant M1): a positive kind
// counts only where it accepts, so a rejecting use is cut out of the window before the match.
const rejectsOnPositiveKind = (v: string): RegExp => new RegExp(`if\\s*\\(\\s*${v}\\.kind\\s*===\\s*"(directory|file)"\\s*\\)\\s*(\\{\\s*)?(throw|return null|continue)`, "g");

// The check must be on the variable the facts() answer is bound to (another answer's `.kind` in the same window, such as a readBytes result's, does not count).
// A call whose answer is not bound to a `const` is reported by name, never passed.
export const failsClosed = (window: string): boolean => {
  // An answer used in place must demand a positive kind: `.facts(p).kind === "directory"` cannot be satisfied by an unreadable answer.
  if (/^[^\n]*\.facts\([^)]*\)\.kind\s*===\s*"(directory|file)"/.test(window)) return true;
  // The same demand as an exclusion guard: `if (r.facts(p).kind !== "file") continue;` lets only a file through.
  if (/^\s*if \([^\n]*\.facts\([^)]*\)\.kind\s*!==\s*"file"\)\s*(continue|return)/.test(window)) return true;
  const bound = /^\s*(?:const|let)\s+(\w+)\s*=\s*[^;\n]*\.(?:facts|snapshot)\(/.exec(window);
  if (!bound) return false;
  const v = bound[1] ?? "";
  return ((window.split("\n")[0] ?? "").includes('.snapshot(') && new RegExp(`\\b${v}\\.kind\\s*!==\\s*"read"`).test(window))
    || new RegExp(`\\b${v}\\.kind\\s*(===|!==)\\s*"unreadable"`).test(window)
    || new RegExp(`\\b${v}\\.kind\\s*===\\s*"(directory|file)"`).test(window.replace(rejectsOnPositiveKind(v), ""))
    || new RegExp(`\\b${v}\\.kind\\s*!==\\s*"file"`).test(window);
};

describe("a facts() answer of `unreadable` is never read as `exists` (workspaces-egy6.1)", () => {
  const calls = sources(SRC)
    .filter((p) => !EXEMPT.has(relative(SRC, p)))
    .flatMap((p) => factsCalls(readFileSync(p, "utf8")).map((c) => ({ file: relative(SRC, p), ...c })))
    // the health-context interim resolution only forwards the answer (it is a producer, not a consumer)
    .filter((c) => !c.file.endsWith("health-context.ts"));

  it("positive control: the scan sees the known consumers", () => {
    expect(calls.length).toBeGreaterThanOrEqual(9);
    expect(new Set(calls.map((c) => c.file))).toContain("domain/files/path-safety.ts");
  });

  it("its matcher accepts a refusal and rejects a bare negative", () => {
    expect(failsClosed('const f = r.facts(p);\nif (f.kind === "unreadable") throw new Error();')).toBe(true);
    expect(failsClosed('const s = r.snapshot(p);\nif (s.kind === "unreadable") throw new Error();')).toBe(true);
    expect(failsClosed('const s = r.snapshot(p);\nif (s.kind !== "read") throw new Error();')).toBe(true);
    expect(failsClosed('const f = r.facts(p);\nreturn f.kind === "directory" ? p : null;')).toBe(true);
    // the M1 shape: only one kind is rejected, so an unreadable answer is accepted
    expect(failsClosed('const f = r.facts(p);\nif (f.kind === "file") throw new Error("not a directory");\nreturn p;')).toBe(false);
    expect(failsClosed('const f = r.facts(p);\nif (f.kind === "directory") { throw new Error("not a file"); }\nreturn p;')).toBe(false);
    expect(failsClosed('const f = r.facts(p);\nif (f.kind !== "directory") return null; use(f);')).toBe(false);
    // another answer's kind check in the same window does not count (the mutation that first survived)
    expect(failsClosed('const f = r.facts(p);\nconst read = r.readBytes(p);\nif (read.kind === "unreadable") throw new Error();')).toBe(false);
    expect(failsClosed('r.facts(p);\nif (f.kind === "unreadable") throw new Error();')).toBe(false);
    expect(failsClosed('return r.facts(c).kind === "directory" ? c : null;')).toBe(true);
    expect(failsClosed('return r.facts(c).kind !== "directory" ? c : null;')).toBe(false);
    expect(failsClosed('if (r.facts(c).kind !== "file") continue;')).toBe(true);
    expect(failsClosed('if (r.facts(c).kind !== "directory") continue;')).toBe(false);
    expect(failsClosed('const f = ok ? r.facts(p) : undefined;\nif (f === undefined || f.kind === "unreadable") return;')).toBe(true);
  });

  it("every consumer refuses, skips or reports an unreadable answer", () => {
    expect(calls.filter((c) => !failsClosed(c.window)).map((c) => `${c.file}:${String(c.line)}`)).toEqual([]);
  });
});
