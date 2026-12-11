// workspaces-3lrr (nzmp F011, DDD-005): a seat's session rows are written only by the Seat aggregate's writer.
// SEAT-INV-2 and SEAT-INV-3 hold by the root, not by each caller's convention, only when no other module reaches the session-row writes.
// This census reads every daemon source file and finds each use (a call, or the method taken as a value, by name, by a literal computed key, or
// destructured) of a session-row write method.
//
// The session-row writes that stay outside SeatWriter, by name (the brief's TRANSITIONAL exception and the store's other columns):
//   - domain/session-registry.ts: SessionRegistry's delegates of the store's writes (TRANSITIONAL); the seat writer is their only src caller
//     (session-writes-registry-census.test.ts counts those calls).
//   - adapters/sqlite-session-records.ts: the store itself, whose named writes delegate to its own transition.
//   - The store's attribute writes that are not a row's status or its registration (restore policy, the resume ledger, the launched Claude home
//     and code mode): the Session's own columns, not the seat's occupancy, so not in this set.
//   - Migrations 014 and 109 (raw SQL on sessions, run once at schema upgrade).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** The session-row status and registration writes of SessionRecords (domain/session-records.ts) and SessionRegistry's delegates of them. */
const SESSION_ROW_WRITES = new Set([
  "registerSession", "registerClaimedSession", "transition", "markDetached", "markSuperseded", "markIntentionallyStopped", "restoreStatus", "transitionStartup",
  "supersedeLiveSessions",
]);

/** Where a session-row write may appear, and why. Anything else is a write around the seat writer. */
const ALLOWED: Record<string, string> = {
  "adapters/sqlite-seat-writer.ts": "the Seat aggregate's writer: every command plans in the root (domain/seat/seat.ts) and then writes",
  "adapters/sqlite-session-records.ts": "the store itself: its named writes delegate to its own transition",
  "domain/session-registry.ts": "TRANSITIONAL (seat.ts): SessionRegistry's delegates of the store's writes; its only src caller is the seat writer",
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

/** A call of the method, or the method taken as a value (passed as an argument, or held in a variable or a property); a field that only
 *  shares a name (`notice.transition === ...`) is not a write. */
function isWriteUse(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
  const parent = node.parent;
  if (ts.isCallExpression(parent)) return true; // the callee, or an argument
  return (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.initializer === node;
}

function writeUses(file: string): Array<{ line: number; method: string }> {
  return writeUsesOf(file, readFileSync(file, "utf8"));
}

function writeUsesOf(file: string, text: string): Array<{ line: number; method: string }> {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: Array<{ line: number; method: string }> = [];
  const visit = (node: ts.Node): void => {
    const at = (n: ts.Node, method: string): void => { hits.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, method }); };
    if (ts.isPropertyAccessExpression(node) && SESSION_ROW_WRITES.has(node.name.text) && isWriteUse(node)) at(node.name, node.name.text);
    // `records["markDetached"](...)`: a literal key is the same method, in the same positions.
    if (ts.isElementAccessExpression(node) && isWriteUse(node)) {
      const key = node.argumentExpression;
      if ((ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) && SESSION_ROW_WRITES.has(key.text)) at(key, key.text);
    }
    // `const { markDetached } = records`: the method taken out by name.
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const name = node.propertyName ?? node.name;
      if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && SESSION_ROW_WRITES.has(name.text)) at(name, name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("seat session-row writes go through the seat writer (workspaces-3lrr)", () => {
  const files = sourceFiles(SRC);
  const byFile = new Map<string, string[]>();
  for (const file of files) {
    const uses = writeUses(file);
    if (uses.length > 0) byFile.set(relative(SRC, file), uses.map((u) => `${u.line}:${u.method}`));
  }

  it("no daemon module but the seat writer, the store and the registry's delegates uses a session-row write", () => {
    const outside = Object.fromEntries([...byFile].filter(([file]) => !(file in ALLOWED)));
    expect(outside).toEqual({});
  });

  it("the instrument: each form of use is found, and a same-named field that is only read is not", () => {
    const probe = (code: string): string[] => {
      return writeUsesOf(join(SRC, "__census_probe__.ts"), code).map((u) => u.method);
    };
    expect(probe("records.markDetached(id); const f = records.restoreStatus; const o = { w: records.transition };")).toEqual(["markDetached", "restoreStatus", "transition"]);
    expect(probe("records[\"markIntentionallyStopped\"](id); records[`supersedeLiveSessions`](n); const k = records[\"transition\"];")).toEqual(["markIntentionallyStopped", "supersedeLiveSessions", "transition"]);
    expect(probe("const { registerSession, transitionStartup: t } = records;")).toEqual(["registerSession", "transitionStartup"]);
    expect(probe("if (state.notice.transition === 1) {} if (r[\"restoreStatus\"] === undefined) {} other.markDetachedCount(1);")).toEqual([]);
  });

  it("positive controls: the census reads the whole source tree and finds the seat writer's writes", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(byFile.get("adapters/sqlite-seat-writer.ts")?.length ?? 0).toBeGreaterThan(0);
    for (const file of Object.keys(ALLOWED)) expect(byFile.has(file), file).toBe(true);
    // Negative control: a queue-wait field named `transition`, read and compared, is not a session-row write.
    expect(readFileSync(join(SRC, "domain/queue/queue-wait-backoff.ts"), "utf8")).toContain("state.notice.transition ===");
    expect(byFile.has("domain/queue/queue-wait-backoff.ts")).toBe(false);
  });
});
