// workspaces-pocg.9.7 U12c-5b, TRANSITIONAL: `findLatestSessionNameMatch(db, name)` (latest-session-name-match.ts) takes the raw database and joins sessions with nodes and rigs for the
// archive rule. SessionRecords.sessionByName answers the same question (U12c-5b); the production callers below still hold a `db` and not the port (SeatAttentionReconciler,
// whose caller at :581 the unit names, among them), and they move when U12c-6 makes `sessionRecords` required. The join across rigs and nodes is U12d's. Until then the census
// only falls: no production file may call it more often than listed, and a file that calls it fewer times must lower its line. A new caller asks the port.
//
// Instrument: the TypeScript AST over every .ts under packages/*/src (declaration files and node_modules/dist skipped), counting call expressions whose callee is the name as a bare
// identifier or as `x.name`. Declarations, imports, comments and strings are not calls. latest-session-name-match.ts itself holds one internal call (isSessionNameRunning).
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));
const NAMES = new Set(["findLatestSessionNameMatch"]);

/** Production callers, `file#function: sites`. Only falls. */
// adapters/sqlite-session-records.ts is the port's own implementation of sessionByName and of currentGenerationOfSessionName (U12c-3): three calls of the shared function (sessionByName, currentGenerationOfSessionName, and U12c-4a's findResumeContextByName) until U12d moves the rigs/nodes join. The registry's own call in currentOccupantGenerationForSession is unchanged.
// adapters/sqlite-seat-reader.ts is the queue's former call (workspaces-egy6.14): QueueRepository.hasTerminalTransport moved behind the seat port SeatAttachmentQuery, whose SQLite adapter carries the same one call until U12d moves the join; the queue-repository.ts line is deleted.
const BASELINE: Readonly<Record<string, number>> = {
  "daemon/src/adapters/sqlite-outbox-entries.ts#findLatestSessionNameMatch": 2,
  "daemon/src/adapters/sqlite-seat-reader.ts#findLatestSessionNameMatch": 1,
  "daemon/src/adapters/sqlite-session-records.ts#findLatestSessionNameMatch": 3,
  "daemon/src/domain/agent-activity-store.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/agent-images/resume-token-discovery.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/latest-session-name-match.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/queue-owner.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/rig-lifecycle-service.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/rig-mode/operating-posture.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/seat-attention-reconciler.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/session-reconciler.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/session-registry.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/session-transport.ts#findLatestSessionNameMatch": 2,
  "daemon/src/domain/workflow-projector.ts#findLatestSessionNameMatch": 1,
  "daemon/src/domain/workflow-runtime.ts#findLatestSessionNameMatch": 1,
  "daemon/src/routes/agent-images.ts#findLatestSessionNameMatch": 1,
  "daemon/src/routes/compaction.ts#findLatestSessionNameMatch": 1,
  "daemon/src/startup.ts#findLatestSessionNameMatch": 1,
};

/** `function -> count` of the calls to the three functions in one source text. */
function nameMatchCalls(text: string): Record<string, number> {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const counts: Record<string, number> = {};
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
      if (name && NAMES.has(name)) counts[name] = (counts[name] ?? 0) + 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return counts;
}

function census(): { sites: Record<string, number>; files: number } {
  const sites: Record<string, number> = {};
  let files = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") walk(full); }
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        files++;
        for (const [fn, n] of Object.entries(nameMatchCalls(fs.readFileSync(full, "utf8")))) sites[`${path.relative(PACKAGES, full).split(path.sep).join("/")}#${fn}`] = n;
      }
    }
  };
  for (const pkg of fs.readdirSync(PACKAGES)) { const src = path.join(PACKAGES, pkg, "src"); if (fs.existsSync(src)) walk(src); }
  return { sites, files };
}

describe("findLatestSessionNameMatch has no new production caller (transitional, until U12c-6)", () => {
  const found = census();

  it("positive control: the census read the source tree, and found the baseline's population", () => {
    expect(found.files, "files scanned").toBeGreaterThan(1000);
    expect(Object.values(found.sites).reduce((a, b) => a + b, 0), "total sites").toBe(Object.values(BASELINE).reduce((a, b) => a + b, 0));
  });

  it("no production file calls it more than the baseline allows (a new caller asks the port)", () => {
    const over = Object.entries(found.sites).filter(([key, n]) => n > (BASELINE[key] ?? 0)).map(([key, n]) => `${key}: ${n} > ${BASELINE[key] ?? 0}`);
    expect(over, "callers above the baseline: ask SessionRecords.sessionByName").toEqual([]);
  });

  it("the baseline is tight: a caller that moved lowers its line in the same commit", () => {
    const stale = Object.entries(BASELINE).filter(([key, n]) => (found.sites[key] ?? 0) < n).map(([key, n]) => `${key}: baseline ${n}, found ${found.sites[key] ?? 0}`);
    expect(stale, "lower or delete these lines").toEqual([]);
  });
});

describe("the instrument counts calls, and nothing else", () => {
  it.each([
    ["a bare call", "findLatestSessionNameMatch(db, 'x');", { findLatestSessionNameMatch: 1 }],
    ["a property call", "m.findLatestSessionNameMatch(this.db, n)?.node_id;", { findLatestSessionNameMatch: 1 }],
    ["twice in one expression", "same(findLatestSessionNameMatch(db, a)?.rig_id, findLatestSessionNameMatch(db, b)?.rig_id);", { findLatestSessionNameMatch: 2 }],
  ])("counts %s", (_label, text, expected) => {
    expect(nameMatchCalls(text)).toEqual(expected);
  });

  it.each([
    ["a declaration", "export function findLatestSessionNameMatch(db: unknown) { return null; }"],
    ["an import", "import { findLatestSessionNameMatch } from './latest-session-name-match.js';"],
    ["a comment", "// findLatestSessionNameMatch(db, name)"],
    ["a string", "const s = 'findLatestSessionNameMatch(db)';"],
    ["the port's method", "records.sessionByName('x');"],
  ])("does not count %s", (_label, text) => {
    expect(nameMatchCalls(text)).toEqual({});
  });
});
