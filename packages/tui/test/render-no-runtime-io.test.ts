// workspaces-egy6.3 (F004, HEX-001): the view module render.ts reaches no runtime I/O. It takes what it draws as data (the Start screen's state, a launch's
// facts); the code that spawns, reads a file or calls the daemon sits behind main.ts's wiring.
// threat: in scope ordinary code that makes render.ts import (directly or through any module it reaches) a module that spawns a process, touches the
// file system or network, or reads the daemon; out of scope an adversary editing this guard, and runtime reads by string (a dynamic specifier built at run time).
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../src");

/** Node builtins that do no I/O, by name without the `node:` prefix. Every other builtin counts as I/O (a positional rule: a builtin added to Node, or one the
 *  guard never heard of, is reached-I/O until it is named here). */
const PURE_BUILTINS = new Set(["path", "path/posix", "path/win32", "string_decoder", "util", "url", "crypto"]); // crypto: hashing and random ids compute, they touch no file or socket (render reaches it through the daemon health projection)
export function isIoBuiltin(spec: string): boolean {
  const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
  const isBuiltin = spec.startsWith("node:") || builtinModules.includes(bare);
  return isBuiltin && !PURE_BUILTINS.has(bare);
}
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
      if (names?.[1] !== undefined && names[1].split(",").map((n) => n.trim()).filter(Boolean).every((n) => /^type\s/.test(n))) continue;
      out.push(m[4]);
    } else {
      const spec = m[5] ?? m[6];
      if (spec !== undefined) out.push(spec);
    }
  }
  return out;
}

export interface Reach { modules: string[]; hits: string[] }

/** `@openrig/<pkg>[/<sub>]` through the package's `exports` map, to the source file the build compiles it from (dist/x.js -> src/x.ts), as a key relative to SRC;
 *  null when the spec is not a workspace package or its exports name no such entry. */
export function workspaceSource(spec: string, read: (rel: string) => string): string | null {
  const m = /^@openrig\/([^/]+)(\/.+)?$/.exec(spec);
  if (!m) return null;
  const [, pkg = "", subpath] = m;
  const sub = subpath ? `.${subpath}` : ".";
  const exportsMap = (JSON.parse(read(`../../${pkg}/package.json`)) as { exports?: Record<string, { import?: string } | string> }).exports ?? {};
  const entry = exportsMap[sub];
  const target = typeof entry === "string" ? entry : entry?.import;
  if (!target) return null;
  return `../../${pkg}/${target.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts")}`;
}

/** Every module `entry` reaches by value imports (the TUI's own, and the workspace packages' sources behind `@openrig/*`), and every I/O reach on the way (a
 *  builtin that is not on the pure list, or one of IO_MODULES), each with its first chain. */
export function reachIo(entry: string, read: (rel: string) => string): Reach {
  const seen: Map<string, string> = new Map();
  const hits: string[] = [];
  const walk = (rel: string, chain: string): void => {
    if (seen.has(rel)) return;
    seen.set(rel, chain);
    for (const spec of valueSpecifiers(read(rel))) {
      if (spec.startsWith("@openrig/")) {
        const src = workspaceSource(spec, read);
        if (src === null) hits.push(`${chain} -> ${rel} -> ${spec} (no source resolved)`);
        else walk(path.posix.normalize(src), `${chain} -> ${rel}`);
        continue;
      }
      if (!spec.startsWith(".")) {
        if (isIoBuiltin(spec)) hits.push(`${chain} -> ${rel} -> ${spec}`);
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

  it("builtin controls: every builtin is I/O except the named pure ones (fs/promises, dns, http2, tls, sqlite, readline included)", () => {
    for (const spec of ["fs", "node:fs", "fs/promises", "node:fs/promises", "dns", "http2", "tls", "node:sqlite", "node:readline", "readline", "child_process", "os", "net"]) {
      expect(isIoBuiltin(spec), spec).toBe(true);
    }
    for (const spec of ["path", "node:path", "node:path/posix", "string_decoder", "node:util", "node:url", "react", "./x.js", "@openrig/daemon/attention"]) {
      expect(isIoBuiltin(spec), spec).toBe(false);
    }
  });

  it("workspace controls: an @openrig/* import is followed through the package exports into that package's source", () => {
    const tree: Record<string, string> = {
      "e.ts": 'import { a } from "@openrig/pkg/sub";',
      "../../pkg/package.json": JSON.stringify({ exports: { "./sub": { types: "./dist/sub-surface.d.ts", import: "./dist/sub-surface.js" } } }),
      "../../pkg/src/sub-surface.ts": 'import { b } from "./inner.js";',
      "../../pkg/src/inner.ts": 'import { readFileSync } from "node:fs";',
    };
    const read = (rel: string): string => tree[rel] ?? "";
    expect(workspaceSource("@openrig/pkg/sub", read)).toBe("../../pkg/src/sub-surface.ts");
    expect(workspaceSource("react", read)).toBeNull();
    expect(reachIo("e.ts", read).hits).toEqual(["entry -> e.ts -> ../../pkg/src/sub-surface.ts -> ../../pkg/src/inner.ts -> node:fs"]);
    expect(reachIo("e.ts", (rel) => (rel === "e.ts" ? 'import { a } from "@openrig/pkg/nope";' : read(rel))).hits).toEqual(["entry -> e.ts -> @openrig/pkg/nope (no source resolved)"]);
  });

  it("the walk of the real render.ts sees its tree (population) and finds no runtime I/O", () => {
    const r = reachIo("render.ts", readSrc);
    expect(r.modules.length, "positive control: the walk reaches the view's modules").toBeGreaterThanOrEqual(40);
    expect(r.modules, "positive control: render.ts's edge into @openrig/daemon/attention is walked").toContain("../../daemon/src/attention-surface.ts");
    for (const needed of ["words.ts", "startup-lines.ts", "local-reading-lines.ts", "specs/launch-command.ts", "time.ts"]) {
      expect(r.modules, `positive control: render.ts reaches ${needed}`).toContain(needed);
    }
    expect(r.hits).toEqual([]);
  });
});
