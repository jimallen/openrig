// workspaces-q0ygw.1.2: the EDG domain imports no I/O. It lists src/domain/edg (a src walk, so it is in the census set by name and runs at
// every hand-back): every file there imports only EDG modules, the context's ports, the domain's time values and node:crypto.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("EDG domain import set", () => {
  it("the EDG domain imports no I/O: only its own modules, the domain's time values, and node:crypto (every file in the folder)", () => {
    const files = readdirSync(new URL("../src/domain/edg/", import.meta.url)).filter((f) => f.endsWith(".ts")).sort();
    expect(files).toEqual(["edg-certificate.ts", "edg-fallback-cause.ts", "edg-graph-store.ts", "edg-guards.ts", "edg-hash.ts", "edg-receipt-cap.ts", "edg-run.ts", "edg-runner.ts", "edg-scheduler.ts", "edg-snapshot-record.ts", "edg-snapshot.ts",
      "edg-summary.ts", "edg-types.ts", "edg-validator.ts", "in-memory-edg-graph-store.ts", "ports.ts"]);
    for (const file of files) {
      const text = readFileSync(new URL(`../src/domain/edg/${file}`, import.meta.url), "utf8");
      const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1] ?? "");
      for (const target of imports) expect(["node:crypto", "../time-values.js", "./ports.js"].includes(target) || target.startsWith("./edg-"), `${file} imports ${target}`).toBe(true);
    }
  });
});
