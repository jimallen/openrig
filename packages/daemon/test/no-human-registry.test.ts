import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadHumanRegistry, noHumanRegistry } from "../src/domain/gateway/human-registry.js";

describe("noHumanRegistry: the domain's null registry is the answer for a home with nobody registered", () => {
  it("equals what the real loader answers for an empty home, and registers nobody", () => {
    const home = mkdtempSync(join(tmpdir(), "no-human-registry-"));
    try {
      const real = loadHumanRegistry(home, nodeHumanRegistryFiles);
      expect(noHumanRegistry()).toEqual(real);
      expect(real.ok).toBe(false);
      expect(noHumanRegistry()).toMatchObject({ ok: false, noHumans: true });
    } finally {
      rmdirSync(home);
    }
  });
});
