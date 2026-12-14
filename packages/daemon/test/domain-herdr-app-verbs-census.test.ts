import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * workspaces-egy6.4 (F006, HEX-002): the terminal domain asks the Herdr app for operations in its own words (AppPort.openSpace, openTab, splitPane,
 * selectTab, renameSpace, renameTab, parkTerminal). The tool's verbs (`space.new`, `tab.new`, `pane.split`, ...) are written in the one adapter that
 * speaks the tool, adapters/herdr-app-cli.ts. A verb string in the domain, or a stringly-typed `do(command, args)` on the port, puts the tool back
 * into the domain.
 */
const SRC = path.resolve(import.meta.dirname, "../src");
const DOMAIN = path.join(SRC, "domain");

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? tsFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}
/** The file's source with block and line comments removed, so a sentence naming a verb is not a use of it. */
function code(file: string): string {
  return readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => line.replace(/(^|\s)\/\/.*$/, "")).join("\n");
}
/** A quoted herdr-app verb: the exact verbs the app takes. `workspace.root`-style setting keys do not start a quote with these words. */
const VERB = /["'`](tab|space|pane|terminal)\.(new|select|split|rename|park)["'`]/g;
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");

describe("the herdr-app verbs are written only in the adapter that speaks the tool", () => {
  it("census: no domain file writes a herdr-app verb as a string, and the population is printed", () => {
    const files = tsFiles(DOMAIN);
    const hits = files.flatMap((f) => (code(f).match(VERB) ?? []).map((m) => `${rel(f)} ${m}`));
    console.log(`herdr-app verb census: ${String(files.length)} domain .ts files, ${String(hits.length)} verb strings`);
    expect(files.length).toBeGreaterThan(200); // positive control: the walk reaches the whole domain, so a clean zero is not a wrong root
    expect(hits).toEqual([]);
  });

  it("positive control: the filter sees every verb where they belong, in the CLI adapter", () => {
    const verbs = new Set((code(path.join(SRC, "adapters/herdr-app-cli.ts")).match(VERB) ?? []).map((m) => m.slice(1, -1)));
    expect([...verbs].sort()).toEqual(["pane.split", "space.new", "space.rename", "tab.new", "tab.rename", "tab.select", "terminal.park"]);
  });

  it("the port has no stringly-typed passthrough: no `do(` and no command: string parameter", () => {
    const port = code(path.join(DOMAIN, "terminal/herdr-app-port.ts"));
    expect(port).not.toMatch(/\bdo\s*\(/);
    expect(port).not.toMatch(/command\s*:\s*string/);
    for (const method of ["layout", "openSpace", "openTab", "splitPane", "selectTab", "renameSpace", "renameTab", "parkTerminal"]) {
      expect(port, method).toMatch(new RegExp(`\\b${method}\\s*\\(`));
    }
  });
});
