import { describe, expect, it } from "vitest";
import { readProofArtifacts } from "../src/domain/review/proof-io.js";
import { resolveAllowlisted } from "../src/domain/review/freeze.js";
import type { ReviewFiles } from "../src/domain/review/review-files.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function files(overrides: Partial<ReviewFiles> = {}): ReviewFiles {
  return {
    readText: () => "---\nartifact_type: qa\nverdict: PASS\n---\nproof",
    readBytes: () => new Uint8Array(),
    readTextIfPresent: () => "---\nartifact_type: qa\nverdict: PASS\n---\nproof",
    readBytesIfPresent: () => new Uint8Array(),
    entries: () => ["z.md", "ignored.png", "a.md", "c.md", "broken.md"],
    modifiedAt: (path) => { if (path.endsWith("broken.md")) throw new Error("unreadable"); return "2026-01-01T00:00:00.000Z"; },
    exists: () => true,
    realPath: (path) => path,
    ...overrides,
  };
}

describe("review file ports", () => {
  it("sorts Markdown proofs, skips unreadable entries and preserves their timestamps", () => {
    const proofs = readProofArtifacts(files(), "/slice");
    expect(proofs.map((p) => p.relPath)).toEqual(["proof/a.md", "proof/c.md", "proof/z.md"]);
    expect(proofs.map((p) => p.verdict)).toEqual(["PASS", "PASS", "PASS"]);
    expect(proofs[0]?.droppedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(readProofArtifacts(files({ entries: () => { throw new Error("missing"); } }), "/slice")).toEqual([]);
  });

  it("returns the original file bytes and modification time through the node adapter", () => {
    const home = mkdtempSync(join(tmpdir(), "review-files-"));
    try {
      const file = join(home, "image.png");
      const bytes = new Uint8Array([0, 255, 17, 128]);
      const at = new Date("2026-01-01T00:00:00.000Z");
      writeFileSync(file, bytes);
      utimesSync(file, at, at);
      expect(Array.from(nodeReviewFiles.readBytes(file))).toEqual(Array.from(bytes));
      expect(nodeReviewFiles.modifiedAt(file)).toBe(at.toISOString());
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("maps only the resolved allowlisted directory", () => {
    const allowlist = [{ name: "root", canonicalPath: "/workspace" }];
    expect(resolveAllowlisted(files(), allowlist, "/workspace/slice")).toEqual({ root: "root", rel: "slice" });
    expect(resolveAllowlisted(files({ realPath: () => "/outside/secret" }), allowlist, "/workspace/link")).toBeNull();
    expect(resolveAllowlisted(files({ realPath: () => { throw new Error("missing"); } }), allowlist, "/workspace/missing")).toBeNull();
  });
});
