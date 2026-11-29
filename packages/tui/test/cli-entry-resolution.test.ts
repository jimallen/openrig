import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolveCliEntry } from "../src/cli-entry.js";

describe("uxth standalone TUI credential source", () => {
  it("prefers the entry supplied by rig", () => {
    expect(resolveCliEntry("/chosen/bin-wrapper.js", pathToFileURL("/pkg/tui/dist/main.js"), () => false)).toBe("/chosen/bin-wrapper.js");
  });
  it("finds the bundled CLI from the published TUI entry", () => {
    expect(resolveCliEntry(undefined, pathToFileURL("/pkg/tui/dist/main.js"), (path) => path === "/pkg/dist/bin-wrapper.js")).toBe("/pkg/dist/bin-wrapper.js");
  });
  it("finds the sibling CLI from a workspace build", () => {
    expect(resolveCliEntry(undefined, pathToFileURL("/repo/packages/tui/dist/main.js"), (path) => path === "/repo/packages/cli/dist/bin-wrapper.js")).toBe("/repo/packages/cli/dist/bin-wrapper.js");
  });
  it("fails closed when no bundled CLI exists", () => {
    expect(resolveCliEntry(undefined, pathToFileURL("/orphan/dist/main.js"), () => false)).toBeUndefined();
  });
});
