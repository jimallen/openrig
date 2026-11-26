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
});
