// workspaces-mcmdo: proves that a tampered run.json (mismatched graphId or changed step set)
// is refused fail-closed by EdgRunner.resume / EdgRunner.inspect with real EdgFileStore +
// EdgProcessExecutor + EdgWorkingDirectory and never reads, writes, or spills outside the
// requested graph folder.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EdgRunner, type GraphId, type StepId } from "@openrig/daemon/edg";
import { RigBodySeatGuard } from "@openrig/daemon/seat-guard";
import { instantOf } from "@openrig/daemon/stored-time";
import { EdgFileStore } from "../src/adapters/edg-file-store.js";
import { EdgProcessExecutor } from "../src/adapters/edg-process-executor.js";
import { EdgWorkingDirectory } from "../src/adapters/edg-working-directory.js";

function makeRunner(home: string, work: string): EdgRunner {
  let seq = 0;
  return new EdgRunner({
    executor: new EdgProcessExecutor(),
    store: new EdgFileStore(home),
    workingDirectory: new EdgWorkingDirectory(work),
    seatGuard: new RigBodySeatGuard(),
    clock: { now: () => instantOf(new Date()) },
    ids: { mint: () => `minted-${String(++seq)}` as GraphId },
  });
}

describe("workspaces-mcmdo: tampered run.json fail-closed boundary (real EdgFileStore)", () => {
  it("refuses resume and inspect when run.json claims another graphId and never touches the target graph folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-mcmdo-gid-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const markerPath = join(work, "a-ran-again.flag");

      const runner = makeRunner(home, work);
      const specA = {
        version: 1,
        graph_id: "victim-a",
        nodes: [
          {
            id: "step1",
            kind: "exec",
            argv: [
              process.execPath,
              "-e",
              `const fs=require('node:fs'); if(fs.existsSync(${JSON.stringify(markerPath)})) fs.writeFileSync(${JSON.stringify(markerPath)},'ran-2'); process.stdout.write('from-a\\n');`,
            ],
          },
        ],
      };
      const specB = {
        version: 1,
        graph_id: "victim-b",
        nodes: [
          { id: "only", kind: "exec", argv: [process.execPath, "-e", "process.stdout.write('from-b\\n')"] },
        ],
      };

      const resA = await runner.run(specA);
      expect(resA.kind).toBe("finished");
      const resB = await runner.run(specB);
      expect(resB.kind).toBe("finished");

      // Snapshot victim-b on disk before tampering victim-a.
      const dirB = join(home, "graphs", "victim-b");
      const runBPath = join(dirB, "run.json");
      const runBBefore = readFileSync(runBPath, "utf8");
      const entriesBBefore = readdirSync(dirB).sort();

      // Tamper graphs/victim-a/run.json so graphId points at victim-b.
      const runAPath = join(home, "graphs", "victim-a", "run.json");
      const tamperedA = JSON.parse(readFileSync(runAPath, "utf8")) as Record<string, unknown>;
      tamperedA["graphId"] = "victim-b";
      writeFileSync(runAPath, `${JSON.stringify(tamperedA, null, 2)}\n`, "utf8");
      writeFileSync(markerPath, "armed", "utf8");

      const resumed = await runner.resume("victim-a" as GraphId, "step1" as StepId);
      expect(resumed).toMatchObject({ kind: "refused", code: "unreadable_run" });
      if (resumed.kind === "refused" && resumed.code === "unreadable_run") {
        expect(resumed.message).toContain("victim-b");
      }

      const inspected = runner.inspect("victim-a" as GraphId);
      expect(inspected).toMatchObject({ kind: "refused", code: "unreadable_run" });

      // victim-b must be completely untouched (same run.json bytes, zero new spill files).
      expect(readFileSync(runBPath, "utf8")).toBe(runBBefore);
      expect(readdirSync(dirB).sort()).toEqual(entriesBBefore);
      // Step must NOT have executed.
      expect(readFileSync(markerPath, "utf8")).toBe("armed");
      // victim-a lock must have been released on refusal.
      const verifier = new EdgFileStore(home);
      expect(verifier.lock("victim-a" as GraphId)).toBe(true);
      verifier.unlock("victim-a" as GraphId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses resume and inspect when run.json step set differs from spec.json and executes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-mcmdo-steps-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const markerPath = join(work, "step-tamper.flag");

      const runner = makeRunner(home, work);
      const spec = {
        version: 1,
        graph_id: "step-tamper",
        nodes: [
          {
            id: "build",
            kind: "exec",
            argv: [
              process.execPath,
              "-e",
              `const fs=require('node:fs'); if(fs.existsSync(${JSON.stringify(markerPath)})) fs.writeFileSync(${JSON.stringify(markerPath)},'ran'); process.stdout.write('ok\\n');`,
            ],
          },
          {
            id: "test",
            kind: "exec",
            depends_on: ["build"],
            argv: [process.execPath, "-e", "process.stdout.write('ok\\n')"],
          },
        ],
      };

      const initial = await runner.run(spec);
      expect(initial.kind).toBe("finished");

      const runPath = join(home, "graphs", "step-tamper", "run.json");
      const origRun = JSON.parse(readFileSync(runPath, "utf8")) as {
        steps: Record<string, unknown>[];
        certificates: Record<string, unknown>[];
        [k: string]: unknown;
      };
      writeFileSync(markerPath, "armed", "utf8");

      const mutations: { name: string; mutate: () => Record<string, unknown> }[] = [
        {
          name: "missing step",
          mutate: () => ({ ...origRun, steps: origRun.steps.slice(0, 1) }),
        },
        {
          name: "extra step",
          mutate: () => ({ ...origRun, steps: [...origRun.steps, { stepId: "rogue", state: "pending" }] }),
        },
        {
          name: "renamed step",
          mutate: () => ({ ...origRun, steps: [origRun.steps[0], { stepId: "rogue", state: "pending" }] }),
        },
        {
          name: "swapped step order",
          mutate: () => ({ ...origRun, steps: [origRun.steps[1], origRun.steps[0]] }),
        },
        {
          name: "duplicate step",
          mutate: () => ({ ...origRun, steps: [origRun.steps[0], origRun.steps[0]] }),
        },
        {
          name: "ueusm: complete with pending step",
          mutate: () => ({ ...origRun, status: "complete", steps: [origRun.steps[0], { stepId: "test", state: "pending" }] }),
        },
        {
          name: "ueusm: halted without halt reason",
          mutate: () => ({ ...origRun, status: "halted" }),
        },
        {
          name: "ueusm: receipt attempt greater than run attempt",
          mutate: () => {
            const first = origRun.steps[0] as { receipt: Record<string, unknown>; [k: string]: unknown };
            return { ...origRun, steps: [{ ...first, receipt: { ...first.receipt, attempt: 5 } }, origRun.steps[1]] };
          },
        },
        {
          name: "ueusm: dependsOn closure violated (test ran while build pending)",
          mutate: () => ({ ...origRun, status: "running", steps: [{ stepId: "build", state: "pending" }, origRun.steps[1]] }),
        },
      ];

      for (const m of mutations) {
        writeFileSync(runPath, `${JSON.stringify(m.mutate(), null, 2)}\n`, "utf8");
        const resumed = await runner.resume("step-tamper" as GraphId, "test" as StepId);
        expect(resumed, m.name).toMatchObject({ kind: "refused", code: "unreadable_run" });
        const inspected = runner.inspect("step-tamper" as GraphId);
        expect(inspected, m.name).toMatchObject({ kind: "refused", code: "unreadable_run" });
        expect(readFileSync(markerPath, "utf8"), m.name).toBe("armed");
        // No rogue folder created anywhere under graphs/.
        expect(existsSync(join(home, "graphs", "rogue"))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
