// workspaces-egy6.2 (HEX-001, finding F003 of the egy6 review): the domain names no HTTP framework. The three request-timing factories
// (route timing, slow-op request timing, the request-phase observer's Hono edge) are driving-side adapters and live in src/middleware/;
// the domain keeps the recorders and the rules over plain values.
//
// Census (instrument: the TypeScript parser over every file the daemon build compiles under src/domain, helpers/fork-hexagonal-boundary.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DAEMON_ROOT, listDomainFiles, scanImports } from "./helpers/fork-hexagonal-boundary.js";

const HTTP_FRAMEWORKS = (specifier: string): boolean => specifier === "hono" || specifier.startsWith("hono/") || specifier === "node:http" || specifier === "http";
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
        .map((edge) => `${file}:${edge.line} ${edge.specifier}`));
    expect(hits).toEqual([]);
  });

  // The request-phase port speaks the domain's words. Node's own names (fields and events) live only in src/adapters/node-request-arrival.ts.
  // The record schema's own keys and phase names (openrig.request-phase/v1) are published values, so they are named here and removed before the scan.
  const SCHEMA_WORDS = /\b(headersSent|writableFinished|node_arrival|hono_enter|hono_exit)\b/g;
  const NODE_WORDS = /rawHeaders|statusCode|removeListener|\.once\(|\bIncomingMessage\b|\bServerResponse\b|["'](aborted|finish|close)["']|node:http/;
  const nodeNameHits = (text: string): string[] =>
    text.replace(SCHEMA_WORDS, "").split("\n").flatMap((line, i) => (!/^\s*(\/\/|\*|\/\*)/.test(line) && NODE_WORDS.test(line) ? [`${i + 1}: ${line.trim()}`] : []));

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

  it("positive control: each HTTP test file imports hono or boots the app (the scan sees it); the specifier matcher accepts startup and server only", () => {
    for (const file of MIDDLEWARE_TESTS) expect(importsOf(file).length, file).toBeGreaterThan(0);
    expect(["../src/startup.js", "../src/server.js", "../src/startup"].map(BOOTS_THE_APP)).toEqual([true, true, true]);
    expect(["../src/domain/slow-op-recorder.js", "./helpers/wait-timeout.js", "../src/domain/startup-orchestrator.js"].map(BOOTS_THE_APP)).toEqual([false, false, false]);
  });

  it("no recorder behaviour test file imports hono, node:http, or boots the daemon or the app", () => {
    const hits = RECORDER_TESTS.flatMap((file) => importsOf(file).map((edge) => `${file}:${edge.line} ${edge.specifier}`));
    expect(hits).toEqual([]);
  });
});
