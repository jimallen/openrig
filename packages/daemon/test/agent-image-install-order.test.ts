// workspaces-egy6.1 S3: the node image shelf publishes stats, then members, then the manifest last, so a scan never sees a half-written image.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const writes: string[] = [];
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, writeFileSync: (path: string, ...rest: unknown[]) => { writes.push(String(path)); return (real.writeFileSync as (...a: unknown[]) => void)(path, ...rest); } };
});

const { createNodeAgentImageShelf } = await import("../src/adapters/node-agent-image-shelf.js");

describe("NodeAgentImageShelf.install publish order", () => {
  const root = mkdtempSync(join(tmpdir(), "s3-image-order-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  it("writes stats.json, then each member in order, then manifest.yaml strictly last", () => {
    const dir = join(root, "img");
    const result = createNodeAgentImageShelf().install(dir, { statsText: "{}", members: [{ relativePath: "a.md", content: "A" }, { relativePath: "b.md", content: "B" }], manifestText: "name: img\n" });
    expect(result).toEqual({ kind: "installed" });
    expect(writes.map((p) => p.slice(dir.length + 1))).toEqual(["stats.json", "a.md", "b.md", "manifest.yaml"]);
  });
});
