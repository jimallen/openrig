import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { lsofCwdProbe, readTreeFacts, worktreeRemovalFactsReader } from "../src/adapters/node-worktree-removal-facts.js";

it("keeps the worktree removal facts reader in the daemon and one implementation for the CLI", () => {
  const adapter = resolve("src/adapters/node-worktree-removal-facts.ts");
  const cli = resolve("../cli/src/worktree-sweep.ts");
  expect(existsSync(cli)).toBe(true);
  expect(existsSync(adapter)).toBe(true);
  const daemonSource = existsSync(adapter) ? readFileSync(adapter, "utf8") : "";
  const cliSource = readFileSync(cli, "utf8");
  expect(daemonSource).toMatch(/export\s+async\s+function\s+readTreeFacts\s*\(/);
  expect(cliSource).not.toMatch(/(?:export\s+)?async\s+function\s+readTreeFacts\s*\(/);
});

it("keeps unreadable git facts as errors when the worktree directory is absent", async () => {
  const missing = join(tmpdir(), `zkvh-missing-${randomUUID()}`);
  const facts = await readTreeFacts({ path: missing, head: null, branch: null, bare: false, locked: null, prunable: null },
    missing, [], null, { result: { cwds: [], unreadable: 0 }, error: null }, {}, "target");
  expect("present" in facts.directory).toBe(true);
  if (!("present" in facts.directory)) throw new Error("expected present facts");
  expect(facts.directory.present.status.error).toBeTruthy();
  expect(facts.directory.present.ignored.error).toBeTruthy();
  expect(facts.directory.present.indexEntries.ok).toBe(false);
  expect(facts.directory.present.merge).toBe("head-unreadable");
});

it("keeps lsof probe errors distinct from a usable cwd listing", async () => {
  await expect(lsofCwdProbe(() => Promise.resolve({ stdout: "n/example\n", error: null }))).resolves.toEqual({ cwds: ["/example"], unreadable: 0 });
  await expect(lsofCwdProbe(() => Promise.resolve({ stdout: "", error: { code: "ENOENT", message: "missing" } }))).rejects.toThrow("lsof unavailable");
  await expect(lsofCwdProbe(() => Promise.resolve({ stdout: "", error: { code: {}, message: "failed" } }))).rejects.toThrow("lsof failed (no exit status): failed");
});

it("binds the removal facts reader to the matching listed tree", async () => {
  const trees = ["/first", "/second"].map((path) => ({ path, head: null, branch: null, bare: false, locked: null, prunable: "gone" }));
  const reader = worktreeRemovalFactsReader(trees, ["/real-first", "/real-second"], "/main", { result: null, error: "unreadable" }, {}, "target");
  await expect(reader.read("/second")).resolves.toMatchObject({ realPath: "/real-second", otherWorktreeRealPaths: ["/real-first"], directory: { missing: "gone" } });
});
