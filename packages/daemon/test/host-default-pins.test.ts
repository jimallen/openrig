import { NodeContextUsageSources } from "../src/adapters/node-context-usage-sources.js";
import { describe, expect, it } from "vitest";
import { AgentStarterResolver } from "../src/domain/agent-starter-resolver.js";
import { HistoryQuery } from "../src/domain/history-query.js";
import { searchPortFromExec } from "../src/adapters/node-history-query-search.js";
import { nodeHistoryQueryFiles } from "../src/adapters/node-history-query-files.js";
import { defaultCodexHome } from "../src/domain/kernel-boot.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

/**
 * workspaces-pocg.3 step 3: each of these used to default to node:os.homedir() when its caller named no folder, and every other test names one, so none read the
 * default. They answer from the host port now; this pins each default against a host whose home is a fixture folder (the battery found the five unpinned).
 */
const HOST = fixedHostEnvironment({ homeDir: "/pin/home" });

describe("a default folder comes from the host's home", () => {
  it("agent starters: the registry under <home>/.openrig/agent-starters when neither an option nor the environment names a root", () => {
    const resolver = new AgentStarterResolver({ host: HOST, env: {}, exists: () => true, readFile: () => "" });
    expect(resolver.getRegistryRoot()).toBe("/pin/home/.openrig/agent-starters");
  });

  it("agent starters: $HOME in the environment still wins over the host", () => {
    const resolver = new AgentStarterResolver({ host: HOST, env: { HOME: "/env/home" }, exists: () => true, readFile: () => "" });
    expect(resolver.getRegistryRoot()).toBe("/env/home/.openrig/agent-starters");
  });

  it("history search: the Claude projects root is <home>/.claude/projects when none is given", () => {
    const query = new HistoryQuery({ host: HOST, files: nodeHistoryQueryFiles, transcriptsRoot: "/pin/transcripts", search: searchPortFromExec(() => Promise.resolve({ stdout: "", exitCode: 0 })) });
    expect(query["claudeProjectsRoot"]).toBe("/pin/home/.claude/projects");
  });

  it("context usage: the legacy Codex home is the host's home when none is given, and null when the host cannot say", () => {
    const named = new NodeContextUsageSources({ host: HOST, stateDir: "/pin/state" });
    expect(named["codexHomeDir"]).toBe("/pin/home");
    const silent = new NodeContextUsageSources({ host: { homeDir: () => { throw new Error("no home"); } }, stateDir: "/pin/state" });
    expect(silent["codexHomeDir"]).toBeNull();
  });

  it("kernel boot: the Codex home the readiness probe reads is CODEX_HOME, else <home>/.codex", () => {
    expect(defaultCodexHome(HOST, {})).toBe("/pin/home/.codex");
    expect(defaultCodexHome(HOST, { CODEX_HOME: "/env/codex" })).toBe("/env/codex");
  });
});
