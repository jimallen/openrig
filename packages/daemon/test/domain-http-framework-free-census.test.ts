// workspaces-egy6.2 (HEX-001, finding F003 of the egy6 review): the domain names no HTTP framework. The three request-timing factories
// (route timing, slow-op request timing, the request-phase observer's Hono edge) are driving-side adapters and live in src/middleware/;
// the domain keeps the recorders and the rules over plain values.
//
// Census (instrument: the TypeScript parser over every file the daemon build compiles under src/domain, helpers/fork-hexagonal-boundary.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DAEMON_ROOT, listDomainFiles, scanImports } from "./helpers/fork-hexagonal-boundary.js";

const HTTP_FRAMEWORKS = (specifier: string): boolean =>
  specifier === "hono" || specifier.startsWith("hono/") || specifier.startsWith("@hono/") || specifier === "node:http" || specifier === "http";
const files = listDomainFiles();

describe("the domain is free of the HTTP framework", () => {
  it("positive control: the census read the whole domain and the middleware folder holds the moved factories", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain("src/domain/route-timing-recorder.ts");
    for (const moved of ["route-timing", "slow-op-request", "request-phase"]) {
      expect(() => readFileSync(path.join(DAEMON_ROOT, "src/middleware", `${moved}.ts`), "utf8"), `src/middleware/${moved}.ts`).not.toThrow();
    }
  });

  it("no file under src/domain imports hono or node:http, by value or by type", () => {
    const hits = files.flatMap((file) =>
      scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")).edges
        .filter((edge) => HTTP_FRAMEWORKS(edge.specifier))
        .map((edge) => `${file}:${String(edge.line)} ${edge.specifier}`));
    expect(hits).toEqual([]);
  });

  // The request-phase port speaks the domain's words. Node's own names (fields and events) live only in src/adapters/node-request-arrival.ts.
  // The record schema's own keys and phase names (openrig.request-phase/v1) are published values, so they are named here and removed before the scan.
  const SCHEMA_WORDS = /\b(headersSent|writableFinished|node_arrival|hono_enter|hono_exit)\b/g;
  const NODE_WORDS = /rawHeaders|statusCode|removeListener|\.once\(|\bIncomingMessage\b|\bServerResponse\b|["'](aborted|finish|close)["']|node:http/;
  const nodeNameHits = (text: string): string[] =>
    text.replace(SCHEMA_WORDS, "").split("\n").flatMap((line, i) => (!/^\s*(\/\/|\*|\/\*)/.test(line) && NODE_WORDS.test(line) ? [`${String(i + 1)}: ${line.trim()}`] : []));

  it("the Node-name scan finds each Node field and event name, and passes the schema's own keys (its own control)", () => {
    for (const sample of ["req.rawHeaders", "res.statusCode", "x.once(e, f)", "x.removeListener(e, f)", 'on("finish", f)', "const r: IncomingMessage", "ServerResponse"]) {
      expect(nodeNameHits(sample), sample).toHaveLength(1);
    }
    expect(nodeNameHits("{ headersSent: true, writableFinished: false } // phase node_arrival")).toEqual([]);
  });

  it("the request-phase observer in the domain names no Node request or response field, event or type", () => {
    const file = "src/domain/request-phase-observer.ts";
    expect(files).toContain(file);
    expect(nodeNameHits(readFileSync(path.join(DAEMON_ROOT, file), "utf8"))).toEqual([]);
  });

  // The recorders' behaviour is proved without the HTTP framework: their test files import neither hono nor node:http. The middleware's own
  // tests are the files that do, and they are the positive control.
  const RECORDER_TESTS = ["test/request-phase-observer.test.ts", "test/route-timing-recorder.test.ts", "test/slow-op-recorder.test.ts"];
  const MIDDLEWARE_TESTS = ["test/request-phase-http.test.ts", "test/route-timing-middleware.test.ts", "test/slow-op-request-middleware.test.ts", "test/slow-op-daemon-site.test.ts"];
  // A test that builds the whole daemon (startup.js) or the app (server.js) is an HTTP test, not a recorder test (exec-cos, 2026-11-26).
  const BOOTS_THE_APP = (specifier: string): boolean => /(^|\/)(startup|server)(\.js)?$/.test(specifier);
  const importsOf = (file: string) => scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")).edges.filter((edge) => HTTP_FRAMEWORKS(edge.specifier) || BOOTS_THE_APP(edge.specifier));

  // The guard follows the recorder tests' LOCAL imports to the end (a helper that imports node:http, or that reaches startup, is as bad as a
  // direct import: exec-cos's ruling said "directly or indirectly", verify-qa 2026-11-26 F2). `read` answers a file's text or undefined when it does not
  // exist, so the walk is exercised on a virtual tree by its own controls. An import the walk cannot follow fails closed: a relative specifier that
  // resolves to no file, and a dynamic import or require whose target is not a literal, are reported, never skipped.
  const resolveLocal = (from: string, specifier: string, read: (file: string) => string | undefined): string | undefined => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
    const stem = base.replace(/\.(js|mjs|cjs)$/, "");
    return [`${stem}.ts`, `${stem}.tsx`, base, `${base}.ts`, `${base}/index.ts`].find((candidate) => read(candidate) !== undefined);
  };
  // A workspace self-import (`@openrig/daemon/<surface>`) is a local file too: its package export names dist/<x>.js, whose source is src/<x>.ts.
  // One that maps to no source, or names no export, fails closed like an unresolved relative import (workspaces-7dm9).
  const SELF = "@openrig/daemon";
  const isSelfImport = (specifier: string): boolean => specifier === SELF || specifier.startsWith(`${SELF}/`);
  const resolveSelfImport = (specifier: string, exportsMap: Record<string, string>, read: (file: string) => string | undefined): string | undefined => {
    const target = exportsMap[specifier === SELF ? "." : `.${specifier.slice(SELF.length)}`];
    const source = target?.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts");
    return source !== undefined && read(source) !== undefined ? source : undefined;
  };
  const reachesHttp = (entry: string, read: (file: string) => string | undefined, exportsMap: Record<string, string> = daemonExports): string[] => {
    const hits: string[] = [];
    const seen: Set<string> = new Set();
    const walk = (file: string, via: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = read(file);
      if (text === undefined) { hits.push(`${via}: ${file} cannot be read`); return; }
      const { edges, unresolved } = scanImports(file, text);
      for (const u of unresolved) hits.push(`${via} -> ${file}:${String(u.line)} ${u.form} with a non-literal target (${u.text})`);
      for (const edge of edges) {
        if (HTTP_FRAMEWORKS(edge.specifier) || BOOTS_THE_APP(edge.specifier)) { hits.push(`${via} -> ${file}:${String(edge.line)} ${edge.specifier}`); continue; }
        if (isSelfImport(edge.specifier)) {
          const source = resolveSelfImport(edge.specifier, exportsMap, read);
          if (source === undefined) hits.push(`${via} -> ${file}:${String(edge.line)} ${edge.specifier} names no export that resolves to a source file`);
          else walk(source, via);
          continue;
        }
        if (!edge.specifier.startsWith(".")) continue; // a package or a node: builtin; the framework and server names were matched above
        if (/\.(json|css|md|txt|sql|yaml|yml)$/.test(edge.specifier)) continue;
        const resolved = resolveLocal(file, edge.specifier, read);
        if (resolved === undefined) hits.push(`${via} -> ${file}:${String(edge.line)} ${edge.specifier} resolves to no file`);
        else walk(resolved, via);
      }
    };
    walk(entry, entry);
    return hits;
  };
  // The package's own export map, flattened to subpath -> import target, read from package.json at its real place.
  const daemonExports: Record<string, string> = Object.fromEntries(
    Object.entries((JSON.parse(readFileSync(path.join(DAEMON_ROOT, "package.json"), "utf8")) as { exports: Record<string, string | { import?: string }> }).exports)
      .flatMap(([key, value]) => { const target = typeof value === "string" ? value : value.import; return target === undefined ? [] : [[key, target] as const]; }),
  );
  const readDisk = (file: string): string | undefined => {
    try { return readFileSync(path.join(DAEMON_ROOT, file), "utf8"); } catch { return undefined; }
  };

  it("the transitive walk finds a helper's node:http, hono, startup and server imports, a missing file and a computed import, and passes a clean tree (its own controls)", () => {
    const tree = (files: Record<string, string>) => (file: string): string | undefined => files[file];
    const clean = tree({ "test/a.test.ts": 'import "./helpers/h.js";', "test/helpers/h.ts": 'import { x } from "../../src/domain/x.js"; export const y = x;', "src/domain/x.ts": "export const x = 1;" });
    expect(reachesHttp("test/a.test.ts", clean)).toEqual([]);
    for (const [name, forbidden] of [["node:http", 'import http from "node:http";'], ["hono", 'import { Hono } from "hono";'], ["startup", 'import { createDaemon } from "../../src/startup.js";'], ["server", 'import { createApp } from "../../src/server.js";']] as const) {
      const hits = reachesHttp("test/a.test.ts", tree({ "test/a.test.ts": 'import "./helpers/h.js";', "test/helpers/h.ts": `import "./deeper.js";`, "test/helpers/deeper.ts": forbidden }));
      expect(hits.length, name).toBe(1);
      expect(hits[0], name).toContain("test/helpers/deeper.ts");
    }
    expect(reachesHttp("test/a.test.ts", tree({ "test/a.test.ts": 'import "./gone.js";' }))).toEqual(["test/a.test.ts -> test/a.test.ts:1 ./gone.js resolves to no file"]);
    expect(reachesHttp("test/a.test.ts", tree({ "test/a.test.ts": "await import(name);" })).length).toBe(1);
    // the whole Hono family is the framework: its Node server adapter and its other scoped packages (verify-qa r3), by value or by type
    for (const spec of ["@hono/node-server", "@hono/node-server/conninfo", "@hono/node-ws", "@hono/zod-validator", "hono/types"]) {
      expect(reachesHttp("test/a.test.ts", tree({ "test/a.test.ts": 'import "./helpers/h.js";', "test/helpers/h.ts": `import { x } from "${spec}"; export const y = x;` })).length, spec).toBe(1);
    }
    // a workspace self-import is followed through the export map to its source (workspaces-7dm9): into Hono, through a second hop, and failing closed when it maps nowhere
    const exportsMap = { "./surf": "./dist/surf-surface.js", "./gone": "./dist/gone-surface.js", ".": "./dist/root.js" };
    const selfTree = (files: Record<string, string>) => tree({ "test/a.test.ts": 'import "./helpers/h.js";', ...files });
    expect(reachesHttp("test/a.test.ts", selfTree({ "test/helpers/h.ts": 'import { x } from "@openrig/daemon/surf";', "src/surf-surface.ts": 'import { Hono } from "hono"; export const x = Hono;' }), exportsMap).length).toBe(1);
    expect(reachesHttp("test/a.test.ts", selfTree({ "test/helpers/h.ts": 'import { x } from "@openrig/daemon/surf";', "src/surf-surface.ts": 'export { x } from "./deep.js";', "src/deep.ts": 'import "node:http"; export const x = 1;' }), exportsMap).length).toBe(1);
    expect(reachesHttp("test/a.test.ts", selfTree({ "test/helpers/h.ts": 'import "@openrig/daemon";', "src/root.ts": 'import "@hono/node-server";' }), exportsMap)).toEqual(["test/a.test.ts -> src/root.ts:1 @hono/node-server"]);
    expect(reachesHttp("test/a.test.ts", selfTree({ "test/helpers/h.ts": 'import "@openrig/daemon/surf";', "src/surf-surface.ts": "export const x = 1;" }), exportsMap)).toEqual([]);
    expect(reachesHttp("test/a.test.ts", selfTree({ "test/helpers/h.ts": 'import "@openrig/daemon/nope";' }), exportsMap)).toEqual(["test/a.test.ts -> test/helpers/h.ts:1 @openrig/daemon/nope names no export that resolves to a source file"]);
    expect(reachesHttp("test/a.test.ts", selfTree({ "test/helpers/h.ts": 'import "@openrig/daemon/gone";' }), exportsMap)).toEqual(["test/a.test.ts -> test/helpers/h.ts:1 @openrig/daemon/gone names no export that resolves to a source file"]);
    expect(isSelfImport("@openrig/daemonx")).toBe(false);
    expect(HTTP_FRAMEWORKS("@honojs/other")).toBe(false);
    expect(HTTP_FRAMEWORKS("honorable")).toBe(false);
    expect(reachesHttp("test/gone.test.ts", tree({}))).toEqual(["test/gone.test.ts: test/gone.test.ts cannot be read"]);
  });

  it("positive control: each HTTP test file imports hono or boots the app (the scan sees it); the specifier matcher accepts startup and server only", () => {
    for (const file of MIDDLEWARE_TESTS) expect(importsOf(file).length, file).toBeGreaterThan(0);
    expect(["../src/startup.js", "../src/server.js", "../src/startup"].map(BOOTS_THE_APP)).toEqual([true, true, true]);
    expect(["../src/domain/slow-op-recorder.js", "./helpers/wait-timeout.js", "../src/domain/startup-orchestrator.js"].map(BOOTS_THE_APP)).toEqual([false, false, false]);
  });

  it("no recorder behaviour test file reaches hono, node:http, the daemon or the app, directly or through any local import", () => {
    const hits = RECORDER_TESTS.flatMap((file) => reachesHttp(file, readDisk));
    expect(hits).toEqual([]);
  });

  it("positive control: the walk from each HTTP test file reaches the framework or the app, so the recorder walk is not vacuous", () => {
    for (const file of MIDDLEWARE_TESTS) expect(reachesHttp(file, readDisk).length, file).toBeGreaterThan(0);
  });
});
