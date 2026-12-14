// workspaces-egy6.1.1 slice 2a: TerminalViewsStore has no default path any more, so the composition root names its file: terminal-views.yaml under the OpenRig home the host
// reports. A wrong folder or a wrong host fact would write the saved views somewhere the daemon never reads them back from. The construction is pinned by its text, with a
// positive control, because startup.ts is a composition root that no unit test runs end to end.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WIRED = /new TerminalViewsStore\(\s*nodePath\.join\(\s*hostEnvironment\.openrigHome\(\)\s*,\s*"terminal-views\.yaml"\s*\)\s*,\s*nodeTerminalViewsFiles\s*\)/;
const constructions = (text: string): string[] => text.match(/new TerminalViewsStore\([^\n]*/g) ?? [];

describe("the composition root wires the terminal views file under the OpenRig home (workspaces-egy6.1.1 slice 2a)", () => {
  const startup = readFileSync(join(import.meta.dirname, "..", "src", "startup.ts"), "utf8");

  it("population: startup.ts constructs exactly one TerminalViewsStore, and it is the wired form", () => {
    const found = constructions(startup);
    expect(found, `constructions found: ${String(found.length)}`).toHaveLength(1);
    expect(found[0]).toMatch(WIRED);
  });

  it("positive controls: the pattern rejects the home directory, a bare constructor and another file name", () => {
    expect('new TerminalViewsStore(nodePath.join(hostEnvironment.homeDir(), "terminal-views.yaml"), nodeTerminalViewsFiles)').not.toMatch(WIRED);
    expect("new TerminalViewsStore()").not.toMatch(WIRED);
    expect('new TerminalViewsStore(nodePath.join(hostEnvironment.openrigHome(), "views.yaml"), nodeTerminalViewsFiles)').not.toMatch(WIRED);
    expect('new TerminalViewsStore(nodePath.join(hostEnvironment.openrigHome(), "terminal-views.yaml"), nodeTerminalViewsFiles)').toMatch(WIRED);
  });
});
