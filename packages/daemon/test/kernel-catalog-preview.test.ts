import { nodeSpecLibraryFiles } from "../src/adapters/node-spec-library-files.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SpecLibraryService } from "../src/domain/spec-library-service.js";
import { SpecReviewService } from "../src/domain/spec-review-service.js";
import { selectVariant } from "../src/domain/kernel-boot.js";
import { must } from "./helpers/must.js";

const specs = resolve(import.meta.dirname, "../specs");
const reviews = new SpecReviewService();

describe("kernel catalog preview versus selected materialization (#21)", () => {
  it("labels the library's default graph without pretending it is the running kernel", () => {
    const library = new SpecLibraryService({ files: nodeSpecLibraryFiles, guardedRead: nodeGuardedReadOps, roots: [{ path: specs, sourceType: "builtin" }], specReviewService: reviews });
    library.scan();
    const entry = must(library.list({ kind: "rig" }).find(e => e.relativePath === "rigs/launch/kernel/rig.yaml"));
    const { yaml } = must(library.get(entry.id));
    const review = reviews.reviewRigSpec(yaml, "library_item");
    expect(review.summary).toBe(entry.summary);
    expect(review.summary).toContain("Library preview of the default dual-runtime template");
    expect(review.summary).toContain("not the running kernel");
    expect(review.summary).toContain("rig ps --nodes --rig kernel");
    expect(review.graph.nodes.map(n => n.runtime).sort()).toEqual(["claude-code", "codex", "codex", "terminal"]);
  });

  it.each([
    ["ok", "unavailable", "rig-claude-only.yaml", ["claude-code", "claude-code", "claude-code", "terminal"]],
    ["ok", "ok", "rig.yaml", ["claude-code", "codex", "codex", "terminal"]],
    ["unavailable", "ok", "rig-codex-only.yaml", ["codex", "codex", "codex", "terminal"]],
  ] as const)("keeps the %s/%s selection and its actual member runtimes", (claudeCode, codex, filename, runtimes) => {
    // Pure selection plus the exact selected source, not bootstrap/auth probing.
    expect(selectVariant({ claudeCode, codex })).toBe(filename);
    const yaml = readFileSync(resolve(specs, "rigs/launch/kernel", filename), "utf8");
    const selected = reviews.reviewRigSpec(yaml, "file_preview");
    expect(selected.graph.nodes.map(n => n.runtime).sort()).toEqual(runtimes);
  });
});
