// workspaces-egy6.3 (F004, HEX-001): the view module render.ts reaches no runtime I/O. It takes what it draws as data (the Start screen's state, a launch's
// facts); the code that spawns, reads a file or calls the daemon sits behind main.ts's wiring.
// threat: in scope ordinary code that makes render.ts import (directly or through any module it reaches) a module that spawns a process, touches the
// file system or network, or reads the daemon; out of scope an adversary editing this guard, and runtime reads by string (a dynamic specifier built at run time).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../src");

/** Node modules that do I/O. node:path and node:string_decoder are pure and are not here. */
const IO_BUILTINS = /^node:(child_process|fs|fs\/promises|net|http|https|http2|dgram|dns|tls|worker_threads|cluster)$|^(child_process|fs|net|http|https)$/;
/** The TUI's own modules that run I/O: the daemon client, the process runners, the controllers that drive them, the entry. */
const IO_MODULES = ["daemon-client.ts", "startup.ts", "local-reading.ts", "specs/launch.ts", "main.ts"];

/** The specifiers a source text imports as VALUES (what the module loader follows): `import type` and an import whose every name is `type` are erased. */
export function valueSpecifiers(text: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of text.matchAll(re)) {
    if (m[4] !== undefined) {
      if (m[2]) continue;
      const names = /^\{([^}]*)\}$/.exec((m[3] ?? "").trim());
      if (names && names[1]!.split(",").map((n) => n.trim()).filter(Boolean).every((n) => /^type\s/.test(n))) continue;
      out.push(m[4]);
    } else out.push((m[5] ?? m[6])!);
  }
  return out;
}

export interface Reach { modules: string[]; hits: string[] }

/** Every module `entry` reaches by value imports, and every I/O reach on the way (a builtin, or one of IO_MODULES), each with its first chain. */
export function reachIo(entry: string, read: (rel: string) => string): Reach {
  const seen = new Map<string, string>();
  const hits: string[] = [];
  const walk = (rel: string, chain: string): void => {
    if (seen.has(rel)) return;
    seen.set(rel, chain);
    for (const spec of valueSpecifiers(read(rel))) {
      if (!spec.startsWith(".")) {
        if (IO_BUILTINS.test(spec)) hits.push(`${chain} -> ${rel} -> ${spec}`);
        continue;
      }
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec.replace(/\.js$/, ".ts")));
      if (IO_MODULES.includes(next)) { hits.push(`${chain} -> ${rel} -> ${next}`); continue; }
      walk(next, `${chain} -> ${rel}`);
    }
  };
  walk(entry, "entry");
  return { modules: [...seen.keys()], hits };
}

const readSrc = (rel: string): string => readFileSync(path.join(SRC, rel), "utf8");

describe("render.ts reaches no runtime I/O (workspaces-egy6.3, HEX-001)", () => {
  it("matcher controls: type-only imports are erased, value imports and a mixed import are followed", () => {
    expect(valueSpecifiers('import type { A } from "./a.js";')).toEqual([]);
    expect(valueSpecifiers('import { type A, type B } from "./a.js";')).toEqual([]);
    expect(valueSpecifiers('import { type A, b } from "./a.js";')).toEqual(["./a.js"]);
    expect(valueSpecifiers('import { execFile } from "node:child_process";')).toEqual(["node:child_process"]);
    expect(valueSpecifiers('export { x } from "./x.js";\nconst m = import("./lazy.js");')).toEqual(["./x.js", "./lazy.js"]);
    expect(valueSpecifiers('export type { T } from "./t.js";')).toEqual([]);
  });

  it("walk controls: a synthetic tree reports a builtin, an I/O module of ours, and a deep chain", () => {
    const tree: Record<string, string> = {
      "e.ts": 'import { a } from "./a.js";',
      "a.ts": 'import { b } from "./b.js";\nimport type { T } from "./startup.js";',
      "b.ts": 'import { spawn } from "node:child_process";\nimport { s } from "./startup.js";\nimport { p } from "node:path";',
    };
    const r = reachIo("e.ts", (rel) => tree[rel] ?? "");
    expect(r.hits).toEqual(["entry -> e.ts -> a.ts -> b.ts -> node:child_process", "entry -> e.ts -> a.ts -> b.ts -> startup.ts"]);
    expect(reachIo("e.ts", (rel) => (rel === "e.ts" ? 'import type { T } from "./startup.js";' : "")).hits).toEqual([]);
  });

  it("the walk of the real render.ts sees its tree (population) and finds no runtime I/O", () => {
    const r = reachIo("render.ts", readSrc);
    expect(r.modules.length, "positive control: the walk reaches the view's modules").toBeGreaterThanOrEqual(40);
    for (const needed of ["words.ts", "startup-lines.ts", "local-reading-lines.ts", "specs/launch-command.ts", "time.ts"]) {
      expect(r.modules, `positive control: render.ts reaches ${needed}`).toContain(needed);
    }
    expect(r.hits).toEqual([]);
  });
});
