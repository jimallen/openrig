import { parseInstant } from "../src/domain/time-values.js";
// workspaces-egy6.1 S3: the policies context's ports (domain/policies/policy-ports.ts).
// One contract table runs against the node adapter and an in-memory fake; the domain core (scanArtifactPools, the context-usage source) is driven through the fake alone.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createNodeArtifactPoolSource, createNodeWatchedFileMeter } from "../src/adapters/node-policy-sources.js";
import { scanArtifactPools } from "../src/domain/policies/artifact-pool-helpers.js";
import { transcriptByteSource } from "../src/domain/policies/context-usage-threshold.js";
import type { ArtifactPoolSource } from "../src/domain/policies/policy-ports.js";
import type { PolicyJob } from "../src/domain/policies/types.js";

const watchedJob = (watchedFilePath: string): PolicyJob => ({
  jobId: "job-1", policy: "context-usage-threshold", target: { session: "a@rig" }, intervalSeconds: 60, activeWakeIntervalSeconds: null,
  scanIntervalSeconds: null, lastEvaluationAt: null, lastFireAt: null, lastEvaluationMatchesLastFire: true, registeredBySession: "ops@kernel", registeredAt: parseInstant("2026-05-03T07:00:00.000Z"),
  context: {}, watchedFilePath, thresholdBytes: null, requiresJobId: null, lastFiredGeneration: null, occupantGeneration: null,
  currentGenerationTranscriptPending: false, requiredReceiptSatisfied: false, requiredReceiptDeferred: false,
});

/** A whole in-memory pool: path -> text. Directories are implied by the path. */
function fakePoolSource(files: Record<string, string>, unreadable: readonly string[] = []): ArtifactPoolSource {
  const under = (root: string, recursive: boolean): string[] =>
    Object.keys(files).filter((p) => p.startsWith(`${root}/`) && (recursive || !p.slice(root.length + 1).includes("/"))).sort((a, b) => a.localeCompare(b));
  return {
    listFiles: (root, recursive) => under(root, recursive),
    isRegularFile: (path) => path in files,
    readText: (path) => (unreadable.includes(path) || !(path in files) ? null : files[path] ?? null),
  };
}

const root = mkdtempSync(join(tmpdir(), "s3-policy-sources-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const FILES = { "a.md": "---\nstatus: ready\n---\nA", "z.md": "Z", "sub/m.md": "M" };

describe("ArtifactPoolSource: the node adapter and the fake answer the same contract", () => {
  const nodeDir = join(root, "pool");
  mkdirSync(join(nodeDir, "sub"), { recursive: true });
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(nodeDir, name), text);
  symlinkSync(join(nodeDir, "z.md"), join(nodeDir, "link.md"));
  const fake = fakePoolSource(Object.fromEntries(Object.entries(FILES).map(([n, t]) => [`/pool/${n}`, t])));
  const cases = [
    { name: "node adapter", source: createNodeArtifactPoolSource(), dir: nodeDir },
    { name: "in-memory fake", source: fake, dir: "/pool" },
  ] as const;

  describe.each(cases)("$name", ({ source, dir }) => {
    it("lists a flat pool sorted, and descends only when recursive", () => {
      const flat = source.listFiles(dir, false).map((p) => p.slice(dir.length + 1)).filter((n) => n !== "link.md");
      expect(flat).toEqual(["a.md", "z.md"]);
      const deep = source.listFiles(dir, true).map((p) => p.slice(dir.length + 1)).filter((n) => n !== "link.md");
      expect(deep).toEqual(["a.md", "sub/m.md", "z.md"]);
    });
    it("reads text of a file and answers null for a path it cannot read", () => {
      expect(source.readText(`${dir}/z.md`)).toBe("Z");
      expect(source.readText(`${dir}/missing.md`)).toBeNull();
    });
    it("calls a listed file regular and a missing path not", () => {
      expect(source.isRegularFile(`${dir}/a.md`)).toBe(true);
      expect(source.isRegularFile(`${dir}/missing.md`)).toBe(false);
    });
  });

  it("node adapter only: an absent pool is empty, a directory is not a regular file, a file as a pool root is a thrown error", () => {
    const source = createNodeArtifactPoolSource();
    expect(source.listFiles(join(root, "nope"), true)).toEqual([]);
    expect(source.isRegularFile(join(nodeDir, "sub"))).toBe(false);
    expect(() => source.listFiles(join(nodeDir, "z.md"), false)).toThrow();
  });
});

describe("scanArtifactPools reads through the port alone", () => {
  it("returns the artifacts the fake holds, skips an unreadable one and filters by status", async () => {
    const source = fakePoolSource(
      { "/p/a.md": "---\nstatus: ready\n---\nA", "/p/b.md": "---\nstatus: done\n---\nB", "/p/c.md": "C", "/p/README.md": "ignored" },
      ["/p/c.md"],
    );
    const found = await scanArtifactPools(source, { path: "/p", include_statuses: ["ready"] });
    expect(found.map((a) => a.path)).toEqual(["/p/a.md"]);
    const all = await scanArtifactPools(source, { path: "/p" });
    expect(all.map((a) => a.path)).toEqual(["/p/a.md", "/p/b.md"]);
  });

  it("refuses an empty pool list, as before", async () => {
    await expect(scanArtifactPools(fakePoolSource({}), undefined)).rejects.toThrow("context pool list is required");
  });
});

describe("the context-usage condition source measures through the meter port", () => {
  it("passes the job's watched path to the meter and returns its size", () => {
    const seen: string[] = [];
    const source = transcriptByteSource({ sizeOf: (p) => { seen.push(p); return 42; } });
    expect(source.measure(watchedJob("/w/t.jsonl"))).toBe(42);
    expect(seen).toEqual(["/w/t.jsonl"]);
  });

  it("node meter: the file's size in bytes, and a thrown error for a missing file", () => {
    const file = join(root, "t.jsonl");
    writeFileSync(file, "12345");
    const meter = createNodeWatchedFileMeter();
    expect(meter.sizeOf(file)).toBe(5);
    expect(() => meter.sizeOf(join(root, "gone.jsonl"))).toThrow();
  });
});
