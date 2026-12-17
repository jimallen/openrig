import { stubOf } from "./helpers/tmux-stub.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { expect, it } from "vitest";
import { watchProofSources } from "../src/domain/proof/source-watch.js";
import { nodeSourceTreeWatcher } from "../src/adapters/proof-source-watcher.js";
import { unlessWatching, watchFailureContext } from "./helpers/inotify-headroom.js";
import { readNodeSliceReadiness as readSliceReadiness, recordNodeJudgment as recordJudgment } from "../src/adapters/node-proof-fs.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { must } from "./helpers/must.js";

it("watches the owning project policy above a nested missions root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proof-nested-root-"));
  const missions = path.join(root, "work", "initiatives");
  const slice = path.join(missions, "trial", "slices", "01-alpha");
  fs.mkdirSync(path.join(slice, "proof"), { recursive: true });
  const project = "kind: project\nmissions:\n  root: work/initiatives\nproofPolicy:\n  judges: [judge@trial]\n";
  const projectFile = path.join(root, "project.yaml");
  fs.writeFileSync(projectFile, project);
  fs.writeFileSync(path.join(missions, "trial", "mission.yaml"), "kind: mission\ncomposition:\n  slices:\n    - ref: slices/01-alpha/slice.yaml\n      order: 1\n");
  fs.writeFileSync(path.join(slice, "slice.yaml"), "kind: slice\nmetadata:\n  id: alpha\n");
  fs.writeFileSync(path.join(slice, "SPEC.md"), "# Alpha\n\n## Proof contract\n- [ ] Prove alpha.\n");
  fs.writeFileSync(path.join(slice, "proof", "evidence.md"), "Observed outcome.\n");
  const item = must(readSliceReadiness(slice).items[0]);
  recordJudgment(missions, { scope: "trial/slices/01-alpha", item: item.id, verdict: "accept",
    evidence: ["proof/evidence.md"], reason: "Observed fixture", expectedRevision: item.revision,
    expectedPrevious: null }, "judge@trial", "fixture");
  expect(readSliceReadiness(slice).state).toBe("ready");
  const events: unknown[] = [];
  let invalidated = 0;
  const watch = watchProofSources(missions, () => invalidated++, stubOf<EventBus>({
    emit: (event) => { events.push(event); return stubOf<PersistedEvent>({}); },
  }), { watcher: nodeSourceTreeWatcher() });
  try {
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(events, events.length === 0 ? undefined : watchFailureContext(watch.observation())).toHaveLength(0);
    const before = watch.observation().revision;
    fs.writeFileSync(projectFile, project.replace("judge@trial", "other-judge@trial"));
    expect(readSliceReadiness(slice).state).toBe("unknown");
    await expect.poll(() => events.length, { timeout: 5000 }).toBe(1);
    expect(invalidated).toBe(1);
    expect(watch.observation().revision).not.toBe(before);
    fs.writeFileSync(projectFile, fs.readFileSync(projectFile));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(events).toHaveLength(1);
  } finally { watch.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

it("retains the existing watch boundary for roots without project.yaml", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proof-legacy-root-"));
  const missions = path.join(root, "missions");
  fs.mkdirSync(missions);
  const watch = watchProofSources(missions, () => { return; }, stubOf<EventBus>({ emit: () => stubOf<PersistedEvent>({}) }), { watcher: nodeSourceTreeWatcher() });
  try { const observed = watch.observation(); expect(observed.state, unlessWatching(observed)).toBe("watching"); }
  finally { watch.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
