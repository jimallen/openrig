// workspaces-q0ygw.3.4 (EDG P3e): positional census for cross-host --on-receipt continuation polling and origin-polls-only invariants.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";

const DAEMON_SRC = path.resolve(import.meta.dirname, "../src");

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkTs(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("EDG P3e positional census — origin-polls-only, single remote poll owner, and port purity", () => {
  it("read-far-queue-item operation is exchanged ONLY by CrossHostContinuationObserver and mapped ONLY by remote-daemon-http", () => {
    const files = walkTs(DAEMON_SRC);
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      if (text.includes('"read-far-queue-item"')) {
        hits.push(path.relative(DAEMON_SRC, f).split(path.sep).join("/"));
      }
    }
    expect(hits.sort()).toEqual([
      "adapters/remote-daemon-http.ts",
      "domain/edg-continuation/cross-host-continuation-observer.ts",
      "domain/hosts/remote-daemon-client.ts",
    ]);
  });

  it("domain/edg-continuation never uses raw fetch, Hono, or adapters/remote-daemon-http directly", () => {
    const dir = path.join(DAEMON_SRC, "domain/edg-continuation");
    const files = walkTs(dir);
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      const rel = path.relative(DAEMON_SRC, f);
      expect(text, rel).not.toMatch(/(^|[^.\w])fetch\(/);
      expect(text, rel).not.toMatch(/adapters\/remote-daemon-http/);
      expect(text, rel).not.toMatch(/from\s+["']hono/);
    }
  });

  it("INV-ORIGIN-POLLS-ONLY: no inbound cross-host continuation callback route exists under routes/", () => {
    const routesDir = path.join(DAEMON_SRC, "routes");
    const files = walkTs(routesDir);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      const rel = path.relative(DAEMON_SRC, f);
      expect(text, rel).not.toMatch(/on-receipt-callback|continuation-callback|remote-receipt-push/i);
    }
  });
});
