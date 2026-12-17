// workspaces-43k2.76 C7: the workflow, EDG continuation and watchdog files read no ambient clock, pid or stdio. Each takes its clock as an
// explicit parameter, wired at the composition root (startup.ts, the sqlite-*-composition adapters, routes). The repo-wide pin is C12's.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DOMAIN = join(dirname(fileURLToPath(import.meta.url)), "../src/domain");
const C7_FILES = [
  "edg-continuation/cross-host-continuation-observer.ts",
  "edg-continuation/edg-continuation-service.ts",
  "watchdog-policy-engine.ts",
  "watchdog-scheduler.ts",
  "workflow/edg-workflow-executor.ts",
  "workflow/workflow-boot-sweep.ts",
  "workflow/workflow-instance-store.ts",
  "workflow/workflow-projector.ts",
  "workflow/workflow-reconciliation.ts",
  "workflow/workflow-runtime.ts",
  "workflow/workflow-spec-cache.ts",
] as const;
const AMBIENT = /Date\.now\(\)|new Date\(\)|\bprocess\.pid\b|\bprocess\.std(?:err|out)\.write\b/g;

function ambientReads(text: string): string[] {
  return [...text.matchAll(AMBIENT)].map((m) => m[0]);
}

describe("C7 files read no ambient clock, pid or stdio", () => {
  it("the detector finds each kind of ambient read (positive control)", () => {
    const planted = "const a = Date.now(); const b = new Date(); const c = process.pid; process.stderr.write(x); process.stdout.write(y); new Date(0);";
    expect(ambientReads(planted)).toEqual(["Date.now()", "new Date()", "process.pid", "process.stderr.write", "process.stdout.write"]);
  });

  it.each(C7_FILES)("%s holds none", (file) => {
    expect(ambientReads(readFileSync(join(DOMAIN, file), "utf8"))).toEqual([]);
  });
});

// R90 F1: a time that escapes (stored, logged, returned, sent, compared) comes through the shared Clock port, never a raw
// () => Date or () => Instant callback.
const RAW_TIME_CALLBACK = /\(\)\s*(?::\s*(?:Date|Instant)\s*)?=>\s*(?:Date|Instant)\b|\(\)\s*:\s*(?:Date|Instant)\s*=>/g;
function rawTimeCallbacks(text: string): string[] {
  return [...text.matchAll(RAW_TIME_CALLBACK)].map((m) => m[0]);
}

describe("C7 files take wall-clock time through the shared Clock port (R90 F1)", () => {
  it("the detector finds each raw callback shape (positive control)", () => {
    const planted = "now: () => Date; now?: () => Instant; const f = (): Date => d; clock: Clock; at: (x: number) => Date;";
    expect(rawTimeCallbacks(planted)).toEqual(["() => Date", "() => Instant", "(): Date =>"]);
  });

  it.each(C7_FILES)("%s declares no raw time callback", (file) => {
    expect(rawTimeCallbacks(readFileSync(join(DOMAIN, file), "utf8"))).toEqual([]);
  });
});
