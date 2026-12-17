import { clockFrom } from "./helpers/clock-from.js";
// workspaces-pocg.9 U9b: the spec cache decides over the WorkflowSpecs port, not SQLite. These rows drive readThrough over an in-memory store
// (helpers/workflow-specs-fake.ts): no database, no SQL. The adapter's own answers are checked against real SQLite in workflow-specs-store.test.ts.
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { fakeWorkflowSpecs } from "./helpers/workflow-specs-fake.js";
import { must } from "./helpers/must.js";

const spec = (extra = "") => `workflow:
  id: port-spec
  version: 1
  objective: A fixture${extra}
  target:
    rig: workflow-fixture
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@workflow-fixture
  steps:
    - id: produce
      actor_role: producer
      objective: Draft.
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - done
`;

describe("WorkflowSpecCache over the WorkflowSpecs port (workspaces-pocg.9 U9b)", () => {
  let tmp: string; let file: string;
  const NOW = new Date("2026-11-23T10:00:00.000Z");
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "wsc-port-")); file = join(tmp, "spec.yaml"); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it("a spec the store has never seen is asked for by name and version, then added once with the clock's time", () => {
    const store = fakeWorkflowSpecs(); writeFileSync(file, spec());
    const row = new WorkflowSpecCache(store, nodeLifecycleFiles, clockFrom(() => NOW)).readThrough(file);
    expect(store.asked.filter((q) => q.startsWith("add ")).length).toBe(1);
    expect(store.asked[0]).toBe("findByNameVersion port-spec@1");
    expect([...store.rows.values()].map((r) => [r.name, r.version, r.cachedAt])).toEqual([["port-spec", "1", NOW.toISOString()]]);
    expect(row.name).toBe("port-spec");
  });

  it("the same bytes again write nothing: the cache reuses the stored row", () => {
    const store = fakeWorkflowSpecs(); writeFileSync(file, spec());
    const cache = new WorkflowSpecCache(store, nodeLifecycleFiles, clockFrom(() => NOW));
    cache.readThrough(file); store.asked.length = 0;
    cache.readThrough(file);
    expect(store.asked.some((q) => /^(add|replace|recordRepair|backfillSpecJson) /.test(q))).toBe(false);
  });

  it("changed bytes replace the stored row in place (same id), never add a second", () => {
    const store = fakeWorkflowSpecs(); writeFileSync(file, spec());
    const cache = new WorkflowSpecCache(store, nodeLifecycleFiles, clockFrom(() => NOW));
    cache.readThrough(file); const id = must([...store.rows.keys()][0]);
    writeFileSync(file, spec(" changed")); store.asked.length = 0;
    cache.readThrough(file);
    expect(store.asked.filter((q) => q.startsWith("replace ") || q.startsWith("add "))).toEqual([`replace ${id}`]);
    expect(store.rows.size).toBe(1);
  });

  it("a legacy row with no stored spec is backfilled once, and nothing else is written", () => {
    const store = fakeWorkflowSpecs(); writeFileSync(file, spec());
    const cache = new WorkflowSpecCache(store, nodeLifecycleFiles, clockFrom(() => NOW));
    cache.readThrough(file); const id = must([...store.rows.keys()][0]);
    store.rows.set(id, { ...must(store.rows.get(id)), specJson: null }); store.asked.length = 0;
    cache.readThrough(file);
    expect(store.asked.filter((q) => /^(add|replace|recordRepair|backfillSpecJson) /.test(q))).toEqual([`backfillSpecJson ${id}`]);
  });

  it("a row retained after its file vanished is made valid again when the file is back (replace, not add)", () => {
    const store = fakeWorkflowSpecs(); writeFileSync(file, spec());
    const cache = new WorkflowSpecCache(store, nodeLifecycleFiles, clockFrom(() => NOW));
    cache.readThrough(file); const id = must([...store.rows.keys()][0]);
    cache.retain(id); store.asked.length = 0;
    cache.readThrough(file);
    expect(store.asked.filter((q) => q.startsWith("replace ") || q.startsWith("add "))).toEqual([`replace ${id}`]);
    expect(store.rows.get(id)?.status).toBe("valid");
  });
});
