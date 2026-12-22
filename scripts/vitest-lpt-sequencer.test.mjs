import assert from "node:assert/strict";
import test from "node:test";
import { isHeavyTestFile, sortTestSpecs } from "./vitest-lpt-sequencer.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


/**
 * @param {string} moduleId
 * @param {{ project?: string, isolate?: boolean, groupOrder?: number }} [opts]
 */
function spec(moduleId, opts = {}) {
  return {
    moduleId,
    project: {
      name: opts.project ?? "",
      config: {
        isolate: opts.isolate ?? true,
        sequence: { groupOrder: opts.groupOrder ?? 0 },
      },
    },
  };
}

test("LPT sequencer is a pure permutation: never drops, duplicates, or mutates specs", () => {
  const inputs = [
    spec("/repo/packages/daemon/test/alpha.test.ts"),
    spec("/repo/packages/daemon/test/delivery-review.real.test.ts"),
    spec("/repo/packages/daemon/test/restore-own-row-cli.integration.test.ts"),
    spec("/repo/packages/daemon/test/pda-seat-e2e.test.ts"),
    spec("/repo/packages/daemon/test/zeta.test.ts"),
  ];
  const sizes = new Map([
    ["/repo/packages/daemon/test/alpha.test.ts", 200],
    ["/repo/packages/daemon/test/delivery-review.real.test.ts", 4000],
    ["/repo/packages/daemon/test/restore-own-row-cli.integration.test.ts", 8000],
    ["/repo/packages/daemon/test/pda-seat-e2e.test.ts", 3000],
    ["/repo/packages/daemon/test/zeta.test.ts", 9000],
  ]);

  const sorted = sortTestSpecs(inputs, { getFileSize: (p) => sizes.get(p) ?? 0 });
  assert.equal(sorted.length, inputs.length);
  assert.deepEqual(
    sorted.map((s) => s.moduleId).sort(),
    inputs.map((s) => s.moduleId).sort(),
  );
  // Cold cache: Tier 0 heavy suites first (sorted by size desc), then Tier 1 (sorted by size desc).
  assert.deepEqual(
    sorted.map((s) => s.moduleId),
    [
      "/repo/packages/daemon/test/restore-own-row-cli.integration.test.ts",
      "/repo/packages/daemon/test/delivery-review.real.test.ts",
      "/repo/packages/daemon/test/pda-seat-e2e.test.ts",
      "/repo/packages/daemon/test/zeta.test.ts",
      "/repo/packages/daemon/test/alpha.test.ts",
    ],
  );
});

test("LPT sequencer places TUI real-terminal suites in Tier 0 ahead of larger ordinary files", () => {
  assert.equal(isHeavyTestFile("/repo/packages/tui/test/tui-real-terminal-blocked.test.ts"), true);
  assert.equal(isHeavyTestFile("/repo/packages/tui/test/tui-real-terminal-rows.test.ts"), true);
  assert.equal(isHeavyTestFile("/repo/packages/daemon/test/orphan-reaper.test.ts"), true);
  assert.equal(isHeavyTestFile("/repo/packages/daemon/test/ordinary.test.ts"), false);

  const a = spec("/repo/packages/tui/test/ordinary-large.test.ts");
  const b = spec("/repo/packages/tui/test/tui-real-terminal-blocked.test.ts");
  const sorted = sortTestSpecs([a, b], {
    getFileSize: (p) => (p.includes("ordinary-large") ? 50_000 : 2_000),
  });
  assert.equal(sorted[0]?.moduleId, b.moduleId);
});

test("LPT sequencer honors warm cache (failed first, then longest duration) and Vitest project groupOrder", () => {
  const fastFail = spec("/repo/test/fast-fail.test.ts");
  const slowPass = spec("/repo/test/slow-pass.test.ts");
  const quickPass = spec("/repo/test/quick-pass.test.ts");
  const cache = new Map([
    [fastFail.moduleId, { failed: true, duration: 50 }],
    [slowPass.moduleId, { failed: false, duration: 120_000 }],
    [quickPass.moduleId, { failed: false, duration: 20 }],
  ]);

  const sorted = sortTestSpecs([quickPass, slowPass, fastFail], {
    getCached: (s) => cache.get(s.moduleId),
    getFileSize: () => 100,
  });
  assert.deepEqual(
    sorted.map((s) => s.moduleId),
    [fastFail.moduleId, slowPass.moduleId, quickPass.moduleId],
  );

  const g1 = spec("/repo/test/a.real.test.ts", { groupOrder: 2 });
  const g0 = spec("/repo/test/b.test.ts", { groupOrder: 1 });
  assert.deepEqual(
    sortTestSpecs([g1, g0], { getFileSize: () => 100 }).map((s) => s.moduleId),
    [g0.moduleId, g1.moduleId],
  );
});
