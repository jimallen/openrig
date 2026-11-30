// workspaces-egy6.1.1 slice 2d: the domain asks the host for the shared-docs rigs folder and has no default, so each composition site names it. Pinned by text, because the
// wiring is the composition root's own and a behaviour test would start a daemon. Each rule has a positive control (a wrong form must not match) and the sites are counted.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
const startup = readFileSync(join(SRC, "startup.ts"), "utf8");
const restoreRoute = readFileSync(join(SRC, "adapters", "restore-check-composition.ts"), "utf8");

const HOST_ROOT = "() => hostEnvironment.sharedDocsRigsRoot()";
const MCP_TRUST = /const mcpTrust = \{[\s\S]*?\n {4}exactDepthRoot: \(\) => hostEnvironment\.sharedDocsRigsRoot\(\),[\s\S]*?\n {2}\};/;
const SPEC_TRUST_SITE = /specSourceTrust: specSourceTrustOf\(nodeSpecSourceFiles, \{[^}]*\}, \(\) => hostEnvironment\.sharedDocsRigsRoot\(\)\),/g;
const EXECUTION_DEPS = /viewProjectorInstance\.setExecutionDeps\(\{\s*rigsRoot: \(\) => hostEnvironment\.sharedDocsRigsRoot\(\),/;
const SUBSTRATE = /substrateRoot: dirname\(host\.sharedDocsRigsRoot\(\)\),/;

describe("the shared-docs rigs folder is named at each composition site, from the host (slice 2d)", () => {
  it("the MCP trust startup builds carries the host's folder as its exact-depth root", () => {
    expect(startup.match(/const mcpTrust = \{/g), "mcpTrust literals in startup.ts").toHaveLength(1);
    expect(startup).toMatch(MCP_TRUST);
  });

  it("both recorded-source trusts startup builds are handed the host's folder", () => {
    expect(startup.match(/specSourceTrustOf\(/g)?.length, "specSourceTrustOf calls in startup.ts").toBe(2);
    expect(startup.match(SPEC_TRUST_SITE), "calls handed the host's folder").toHaveLength(2);
  });

  it("the execution view is handed the host's folder", () => {
    expect(startup.match(/setExecutionDeps\(/g), "setExecutionDeps calls in startup.ts").toHaveLength(1);
    expect(startup).toMatch(EXECUTION_DEPS);
  });

  it("restore-check measures its substrate root from the host it was given", () => {
    expect(restoreRoute.match(/substrateRoot:/g), "substrateRoot bindings in restore-check composition").toHaveLength(1);
    expect(restoreRoute).toMatch(SUBSTRATE);
  });

  it("positive controls: each rule rejects a constant folder, another host method, and a missing root", () => {
    expect("const mcpTrust = { exactDepthRoot: () => \"/tmp/rigs\", };").not.toMatch(MCP_TRUST);
    expect("const mcpTrust = { exactDepthRoot: () => hostEnvironment.openrigHome(), };").not.toMatch(MCP_TRUST);
    expect("const mcpTrust = { specRoots: () => [], };").not.toMatch(MCP_TRUST);
    expect("specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io }),").not.toMatch(SPEC_TRUST_SITE);
    expect("specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io }, () => \"/x\"),").not.toMatch(SPEC_TRUST_SITE);
    expect("viewProjectorInstance.setExecutionDeps({ settings,").not.toMatch(EXECUTION_DEPS);
    expect("substrateRoot: dirname(\"/x\"),").not.toMatch(SUBSTRATE);
    expect(HOST_ROOT).toContain("sharedDocsRigsRoot");
  });
});
