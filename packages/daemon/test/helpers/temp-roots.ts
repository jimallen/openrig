// Tracked temp roots. A test file that mints a directory under the shared temp dir calls mkTemp()
// instead of mkdtempSync(); the file's afterAll removes exactly those paths (never a name match
// in the shared temp dir, so a parallel run's roots are untouched), afterAll runs after failed
// tests too, and then fails the file if any minted root still exists. Importing this module
// registers the hook in the importing test file (vitest isolates modules per file). A file that
// imports this and mints nothing passes: the fake-*-usage helpers import it on behalf of every
// consumer, and some consumers never build the fake.
import { afterAll, expect } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";

const roots: string[] = [];

export function mkTemp(prefix: string): string {
  const root = mkdtempSync(prefix);
  roots.push(root);
  return root;
}

/**
 * workspaces-2l5 (verify-sec2 F3): leave a root this file minted on disk at afterAll, and out of its leftover check. For a root
 * something still needs after the file ends: a fixture directory whose cleanup failed keeps its records there for the owner-death
 * guard that stays armed for it. The caller names the root in its own failure. Returns false for a root this file did not mint.
 */
export function keepTemp(root: string): boolean {
  const i = roots.indexOf(root);
  if (i < 0) return false;
  roots.splice(i, 1);
  return true;
}

/** The roots this file will remove at afterAll (a copy). */
export const trackedTemps = (): string[] => [...roots];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  const leftovers = roots.filter(root => existsSync(root));
  roots.length = 0;
  expect(leftovers, "temp roots left behind by this test file").toEqual([]);
});
