// workspaces-pocg.9 U9b: an in-memory WorkflowSpecs. The cache's decisions are driven over it with no database and no SQL; `asked` records each port call so a
// test can say which question the cache put to the store. The adapter's own answers are checked against real SQLite in workflow-specs-store.test.ts.
import type {
  StoredWorkflowSpec, WorkflowSpecDiagnostic, WorkflowSpecScanMark, WorkflowSpecs, WorkflowSpecUnderFolder, WorkflowSpecWrite,
} from "../../src/domain/workflow-specs.js";
import { RETAINED_STATUS } from "../../src/domain/workflow-specs.js";

export interface FakeWorkflowSpecs extends WorkflowSpecs {
  readonly asked: string[];
  readonly rows: Map<string, StoredWorkflowSpec>;
  seed(row: StoredWorkflowSpec): void;
}

const fromWrite = (specId: string, w: WorkflowSpecWrite, status = "valid"): StoredWorkflowSpec => ({
  specId, name: w.name, version: w.version, purpose: w.purpose, targetRig: w.targetRig, rolesJson: w.rolesJson, stepsJson: w.stepsJson,
  coordinationTerminalTurnRule: w.coordinationTerminalTurnRule, sourcePath: w.sourcePath, sourceHash: w.sourceHash, cachedAt: w.cachedAt, cachedAtText: w.cachedAt,
  status, errorMessage: null, specJson: w.specJson,
});

export function fakeWorkflowSpecs(seed: StoredWorkflowSpec[] = []): FakeWorkflowSpecs {
  const rows = new Map<string, StoredWorkflowSpec>();
  const asked: string[] = [];
  for (const r of seed) rows.set(r.specId, r);
  const all = () => [...rows.values()];
  const ordered = (list: StoredWorkflowSpec[]) => [...list].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const note = (q: string) => { asked.push(q); };
  return {
    asked, rows,
    seed: (r) => { rows.set(r.specId, r); },
    findByNameVersion: (name, version) => { note(`findByNameVersion ${name}@${version}`); return all().find((r) => r.name === name && r.version === version); },
    findByNameVersionIfStored: (name, version) => { note(`findByNameVersionIfStored ${name}@${version}`); return all().find((r) => r.name === name && r.version === version); },
    findById: (id) => { note(`findById ${id}`); return rows.get(id); },
    findDiagnosticOnlyBySourcePath: (p) => { note(`findDiagnosticOnlyBySourcePath ${p}`); return all().find((r) => r.sourcePath === p && r.status === "error" && !r.specJson); },
    clearDiagnosticOnly: (p, keep) => {
      note(`clearDiagnosticOnly ${p} keep=${keep}`);
      const gone = all().filter((r) => r.sourcePath === p && r.status === "error" && !r.specJson && r.version === "" && r.specId !== keep);
      for (const r of gone) rows.delete(r.specId);
      return gone.length;
    },
    recordRepair: (id, at) => { note(`recordRepair ${id}`); const r = rows.get(id); if (r) rows.set(id, { ...r, cachedAt: at }); },
    backfillSpecJson: (id, json) => { note(`backfillSpecJson ${id}`); const r = rows.get(id); if (r) rows.set(id, { ...r, specJson: json }); },
    replace: (id, w) => { note(`replace ${id}`); rows.set(id, fromWrite(id, w)); },
    add: (id, w) => { note(`add ${id}`); rows.set(id, fromWrite(id, w)); },
    resolveSourcePathByName: (name) => { note(`resolveSourcePathByName ${name}`); return ordered(all().filter((r) => r.name === name && r.status === "valid")).at(-1)?.sourcePath ?? null; },
    listDiscoverable: () => { note("listDiscoverable"); return ordered(all().filter((r) => r.status === "valid")); },
    recordDiagnostic: (d: WorkflowSpecDiagnostic) => {
      note(`recordDiagnostic ${d.sourcePath}`);
      const existing = all().find((r) => r.sourcePath === d.sourcePath && r.status === "error");
      const id = existing?.specId ?? `diag-${d.sourcePath}`;
      rows.set(id, { ...(existing ?? { specId: id, name: d.sourcePath, version: "0", purpose: null, targetRig: null, rolesJson: "{}", stepsJson: "[]", coordinationTerminalTurnRule: "", sourcePath: d.sourcePath }), sourceHash: d.sourceHash, cachedAt: d.cachedAt, cachedAtText: d.cachedAt, status: "error", errorMessage: d.errorMessage });
    },
    isPinnedByUnfinishedWork: () => false,
    retain: (id) => { note(`retain ${id}`); const r = rows.get(id); if (r) rows.set(id, { ...r, status: RETAINED_STATUS }); },
    removeBySpecId: (id) => { note(`removeBySpecId ${id}`); return rows.delete(id) ? 1 : 0; },
    removeBySourcePath: (p) => { note(`removeBySourcePath ${p}`); const gone = all().filter((r) => r.sourcePath === p); for (const r of gone) rows.delete(r.specId); return gone.length; },
    pruneNoiseDirRows: () => 0,
    newestScanMark: (p): WorkflowSpecScanMark | undefined => {
      note(`newestScanMark ${p}`);
      const r = all().filter((x) => x.sourcePath === p && x.status !== RETAINED_STATUS).sort((a, b) => a.cachedAtText.localeCompare(b.cachedAtText)).at(-1);
      return r ? { cachedAt: r.cachedAt, sourceHash: r.sourceHash } : undefined;
    },
    listUnderFolder: (prefix): WorkflowSpecUnderFolder[] => { note(`listUnderFolder ${prefix}`); return all().filter((r) => r.sourcePath.startsWith(prefix)).map((r) => ({ sourcePath: r.sourcePath, specId: r.specId, name: r.name, version: r.version })); },
    listForLibrary: () => { note("listForLibrary"); return ordered(all()); },
    findForLibrary: (name, version) => { note(`findForLibrary ${name}@${version}`); return all().find((r) => r.name === name && r.version === version); },
    sharesConnectionWith: () => false,
  };
}
