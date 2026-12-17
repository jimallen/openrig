// workspaces-42t: a bundle resolver's cleanup deletes recursively, so it takes only an extraction directory that same resolver made with
// mkdtemp. The refusal rows offer a directory this test made itself, so the worst a broken cleanup can delete is that.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LegacyBundleSourceResolver, PodBundleSourceResolver } from "../src/domain/bundle/bundle-source-resolver.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { resolverIo } from "./helpers/bundle-io.js";
import { systemClock } from "../src/adapters/system-clock.js";

const mine: string[] = [];
const foreign = (): string => { const d = mkdtempSync(join(tmpdir(), "resolver-foreign-")); mine.push(d); writeFileSync(join(d, "keep"), "x"); return d; };
afterEach(() => { for (const d of mine.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("a bundle resolver's cleanup deletes only an extraction directory it made (workspaces-42t)", () => {
  it.each([
    ["the legacy resolver", () => new LegacyBundleSourceResolver({ host: fixedHostEnvironment(), ...resolverIo, fsOps: { readFile: () => "", exists: () => false, listFiles: () => [] }, clock: systemClock })],
    ["the pod resolver", () => new PodBundleSourceResolver({ host: fixedHostEnvironment(), ...resolverIo })],
  ])("%s refuses a directory it did not make, and leaves it as it was", (_name, make) => {
    const dir = foreign();
    expect(() => { make().cleanup(dir); }).toThrow(/did not make it/);
    expect(existsSync(join(dir, "keep"))).toBe(true);
  });
});
