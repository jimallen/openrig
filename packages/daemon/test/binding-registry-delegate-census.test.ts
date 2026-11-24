// workspaces-pocg.9.7 U12c-2, TRANSITIONAL: SessionRegistry.getBindingForNode and updateBinding stay (option (a), CoS 2026-11-24 12:03Z) until U12c-6 moves every
// production caller onto SessionRecords.bindingOf and bind and deletes them, with this file. Until then the census only falls: no production file may call either
// method more often than listed below, and a file that calls it fewer times must lower its line (the list is tight), so a caller that moves is recorded the
// commit it moves. A new caller of the registry's binding methods is the wrong direction; it asks the port.
//
// Instrument: the TypeScript AST over every .ts under packages/*/src (declaration files and node_modules/dist skipped), counting call expressions whose callee
// is `x.getBindingForNode` / `x.updateBinding` or a bare identifier of that name. Declarations, comments and strings are not calls. Measured at 5381d04b1 by
// the same instrument and by a text sweep that agreed: 23 getBindingForNode + 5 updateBinding = 28 sites in 13 files, all under packages/daemon/src. The plan's
// figures (14 files, 6 updateBinding) do not reproduce: `git grep` at the plan's own sha f38374ac9 gives the same 23 + 5 in 13 files, so no caller moved between.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));
const NAMES = new Set(["getBindingForNode", "updateBinding"]);

/** Production callers of the registry's binding methods, `file#method: sites`. Only falls. */
const BASELINE: Readonly<Record<string, number>> = {
  "daemon/src/domain/node-launcher.ts#getBindingForNode": 1,
  "daemon/src/domain/node-launcher.ts#updateBinding": 1,
  "daemon/src/domain/restore-orchestrator.ts#getBindingForNode": 2,
  "daemon/src/domain/restore-orchestrator.ts#updateBinding": 1,
  "daemon/src/domain/rig-teardown.ts#getBindingForNode": 2,
  "daemon/src/domain/rigspec-instantiator.ts#getBindingForNode": 1,
  "daemon/src/domain/seat-attention-reconciler.ts#getBindingForNode": 2,
  "daemon/src/domain/seat-attention-reconciler.ts#updateBinding": 1,
  "daemon/src/domain/seat-lifecycle-service.ts#getBindingForNode": 9,
  "daemon/src/domain/session-reconciler.ts#updateBinding": 1,
  "daemon/src/domain/session-transport.ts#getBindingForNode": 1,
  "daemon/src/routes/activity.ts#getBindingForNode": 1,
  "daemon/src/routes/sessions.ts#getBindingForNode": 2,
  "daemon/src/routes/startup.ts#getBindingForNode": 1,
  "daemon/src/seed.ts#updateBinding": 1,
  "daemon/src/startup.ts#getBindingForNode": 1,
};

/** `method -> count` of the calls to the registry's binding methods in one source text. */
function bindingCalls(text: string): Record<string, number> {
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
        for (const [method, n] of Object.entries(bindingCalls(fs.readFileSync(full, "utf8")))) sites[`${path.relative(PACKAGES, full).split(path.sep).join("/")}#${method}`] = n;
      }
    }
  };
  for (const pkg of fs.readdirSync(PACKAGES)) { const src = path.join(PACKAGES, pkg, "src"); if (fs.existsSync(src)) walk(src); }
  return { sites, files };
}

describe("the registry's binding methods have no new production caller (transitional, until U12c-6)", () => {
  const found = census();

  it("positive control: the census read the source tree, and found the baseline's population", () => {
    expect(found.files, "files scanned").toBeGreaterThan(1000);
    expect(Object.keys(found.sites).length, "files#method rows found").toBeGreaterThan(0);
    expect(Object.values(BASELINE).reduce((a, b) => a + b, 0)).toBe(28);
  });

  it("no production file calls getBindingForNode or updateBinding more than the baseline allows (a new caller asks the port)", () => {
    const over = Object.entries(found.sites).filter(([key, n]) => n > (BASELINE[key] ?? 0)).map(([key, n]) => `${key}: ${n} > ${BASELINE[key] ?? 0}`);
    expect(over, "callers above the baseline: move them onto SessionRecords.bindingOf / bind").toEqual([]);
  });

  it("the baseline is tight: a caller that moved lowers its line in the same commit", () => {
    const stale = Object.entries(BASELINE).filter(([key, n]) => (found.sites[key] ?? 0) < n).map(([key, n]) => `${key}: baseline ${n}, found ${found.sites[key] ?? 0}`);
    expect(stale, "lower or delete these lines").toEqual([]);
  });
});

describe("the instrument counts calls, and nothing else", () => {
  it.each([
    ["a property call", "registry.getBindingForNode(id);", { getBindingForNode: 1 }],
    ["a call through this and a field", "this.deps.sessionRegistry.updateBinding(id, { tmuxPane: '%1' });", { updateBinding: 1 }],
    ["an optional call", "registry?.getBindingForNode?.(id);", { getBindingForNode: 1 }],
    ["a bare identifier call", "getBindingForNode(id);", { getBindingForNode: 1 }],
    ["both, twice each", "a.getBindingForNode(1); a.getBindingForNode(2); a.updateBinding(1, {}); a.updateBinding(2, {});", { getBindingForNode: 2, updateBinding: 2 }],
    ["a call nested in an argument", "f(a.getBindingForNode(x)?.tmuxPane, b.updateBinding(y, {}));", { getBindingForNode: 1, updateBinding: 1 }],
  ])("counts %s", (_label, text, expected) => {
    expect(bindingCalls(text)).toEqual(expected);
  });

  it.each([
    ["a declaration", "class R { getBindingForNode(n: string) { return null; } updateBinding(n: string) { return null; } }"],
    ["a comment", "// registry.getBindingForNode(id) and updateBinding(id, {})\n/* a.updateBinding(1) */"],
    ["a string", "const s = 'registry.getBindingForNode(id)'; const t = `updateBinding(${s})`;"],
    ["a reference that is not a call", "const f = registry.getBindingForNode; const g = { updateBinding: 1 };"],
    ["the port's own methods", "records.bindingOf(seat); records.bind(seat, {});"],
  ])("does not count %s", (_label, text) => {
    expect(bindingCalls(text)).toEqual({});
  });
});
