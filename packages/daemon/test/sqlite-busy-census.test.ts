// workspaces-lchi census: the busy-lock outcome is decided ONCE, at the HTTP edge, for every write route, so the census pins the rule's
// sites instead of listing routes: (1) the app installs the edge middleware before any route, (2) the daemon's one writable connection
// is created observing, (3) no route file and no domain file decides or even names the outcome, (4) the observer reaches the domain only
// through the connection it was handed. Each zero has its positive control printed from the population it filtered.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : entry.name.endsWith(".ts") ? [full] : [];
  });
}

const rel = (file: string) => path.relative(SRC, file).split(path.sep).join("/");
const sources = walk(SRC).map((file) => ({ rel: rel(file), text: fs.readFileSync(file, "utf8") }));
const routeFiles = sources.filter((f) => f.rel.startsWith("routes/"));
const domainFiles = sources.filter((f) => f.rel.startsWith("domain/"));
const WRITE_HANDLER = /\.(post|put|patch|delete)\(/g;
// The observer and the outcome: nothing outside the edge names these. The raw error code is a separate matter: a domain may handle it
// (inbox-handler retries SQLITE_BUSY_SNAPSHOT on a fresh snapshot), but a route file may not decide an answer from it.
const OUTCOME_WORDS = /database_busy|isSqliteBusyError|runInSqliteBusyScope|SqliteBusyScope|sqlite-busy/;
const RAW_BUSY_CODE = /SQLITE_BUSY|database is locked/;

describe("lchi census: the busy outcome has one decider", () => {
  it("population: the write routes this rule covers (positive control for the zeros below)", () => {
    const handlers = routeFiles.reduce((n, f) => n + (f.text.match(WRITE_HANDLER)?.length ?? 0), 0);
    // 178 handlers in 48 route files when this was written (f86ab34e2); the floor only guards against a filter that matches nothing.
    expect(routeFiles.length).toBeGreaterThanOrEqual(40);
    expect(handlers).toBeGreaterThanOrEqual(150);
  });

  it("no route file answers, names or imports the busy outcome: it is not decided per route", () => {
    const deciding = routeFiles.filter((f) => OUTCOME_WORDS.test(f.text) || RAW_BUSY_CODE.test(f.text)).map((f) => f.rel);
    expect(deciding).toEqual([]);
  });

  it("no domain file imports or names the observer or the outcome (the core stays free of the adapter)", () => {
    const naming = domainFiles.filter((f) => OUTCOME_WORDS.test(f.text)).map((f) => f.rel);
    expect(naming, `population: ${String(domainFiles.length)} domain files`).toEqual([]);
    expect(domainFiles.length).toBeGreaterThan(100);
  });

  it("the outcome words appear in exactly the edge files and composition roots (positive control for the two zeros above)", () => {
    const holders = sources.filter((f) => OUTCOME_WORDS.test(f.text)).map((f) => f.rel).sort();
    expect(holders).toEqual(["db/connection.ts", "middleware/sqlite-busy.ts", "server.ts", "startup.ts"]); // the connection, the middleware, the two composition roots
  });

  it("the app installs the edge middleware, outside every route: before the first app.route and app.<method> registration", () => {
    const server = sources.find((f) => f.rel === "server.ts");
    expect(server).toBeDefined();
    const text = server?.text ?? "";
    const install = text.indexOf('app.use("*", upgradeBusyToRetryable)');
    expect(install, "server.ts installs upgradeBusyToRetryable").toBeGreaterThan(-1);
    const firstRoute = text.search(/\bapp\.(route|get|post|put|patch|delete|all|on|notFound)\(/);
    expect(firstRoute, "population: server.ts registers routes and handlers").toBeGreaterThan(-1);
    expect(install).toBeLessThan(firstRoute);
    expect(text.match(/upgradeBusyToRetryable/g)?.length).toBe(2); // the import and the one install
  });

  it("every non-test createDb( call site is classified: the daemon's writable connection observes, the one-off seed tool has no HTTP edge", () => {
    const sites = sources.flatMap((f) => (f.text.match(/\bcreateDb\(/g) ?? []).map(() => f.rel)).sort();
    expect(sites).toEqual(["db/connection.ts", "seed.ts", "startup.ts"]); // the definition, a CLI tool, the daemon
    const startup = sources.find((f) => f.rel === "startup.ts")?.text ?? "";
    expect(startup).toContain("createDb(dbPath, { observeBusy: true, busyCounter: sqliteBusyCounter })"); // observes AND counts (workspaces-eebq)
    expect(startup).toContain("deps.sqliteBusyCounter = sqliteBusyCounter"); // the healthz count is the one the connection feeds
    const seed = sources.find((f) => f.rel === "seed.ts")?.text ?? "";
    expect(seed).not.toMatch(/Hono|app\.route|serve\(/);
  });
});
