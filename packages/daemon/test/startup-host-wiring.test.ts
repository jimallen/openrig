import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * workspaces-pocg.3 step 3 (build-arch's check): every class and function that now asks the host through HostEnvironment is handed the real one by the
 * composition root, never left to a default. The instrument is the TypeScript parse of src/startup.ts: for each named construction or call, the
 * argument text must name `hostEnvironment` (the one adapter startup builds from the chosen terminal host).
 */
const startup = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
const source = ts.createSourceFile("startup.ts", startup, ts.ScriptTarget.Latest, true);

/** The text of each argument list of `new <name>(...)` or `<name>(...)` in startup.ts. */
function argumentTexts(name: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(source) === name) {
      found.push((node.arguments ?? []).map((arg) => arg.getText(source)).join(", "));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Every class or function the host reaches, and how many times startup builds or calls it. */
const HOST_TAKERS: [name: string, calls: number][] = [
  ["BundleSourceResolver", 1],
  ["PodBundleSourceResolver", 1],
  ["composeBootstrapOrchestrator", 1],
  ["routeBundleContents", 1],
  ["composeRigSpecPreflight", 1],
  ["composePodRigInstantiator", 1],
  ["ProviderServiceImpl", 1],
  ["HistoryQuery", 1],
  ["bootKernelIfNeeded", 1],
  ["seatRestartEnv", 1],
  ["startupCodexConfigWritePolicy", 1],
  ["composeNodeLauncher", 1],
  ["ClaudeCompactionEnforcer", 1],
  ["ResumeMetadataRefresher", 1],
  ["CodexThreadIdResolver", 2],
];

const CLI_PROBE_TAKERS: [name: string, calls: number][] = [
  ["composeClaudeManagedLaunch", 1],
  ["codexDaemonSupportProbe", 2],
  ["ClaudePermissionModeCache", 1],
  ["TmuxOptionDefaultsApplier", 1],
];

const WORKSPACE_REPOSITORY_TAKERS: [name: string, calls: number][] = [
  ["ReviewGatherer", 1],
];

const APP_SERVER_TAKERS: [name: string, calls: number][] = [
  ["codexNetworkDefaultReader", 1],
  ["codexUsageReader", 1],
];

describe("startup.ts hands the real HostEnvironment to everything that asks the host", () => {
  it("the SQLite compositions forward the host to both services", () => {
    const hostValuesInNew = (relPath: string, className: string): (string | undefined)[] => {
      const text = readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), "utf8");
      const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
      const values: (string | undefined)[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isNewExpression(node) && node.expression.getText(sf) === className) {
          const first = node.arguments?.[0];
          const hostProps: string[] = [];
          if (first && ts.isObjectLiteralExpression(first)) {
            for (const prop of first.properties) {
              if (ts.isPropertyAssignment(prop)) {
                const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText(sf);
                if (name === "host") hostProps.push(prop.initializer.getText(sf));
              } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "host") {
                hostProps.push(prop.name.text);
              }
            }
          }
          if (hostProps.length === 0) values.push(undefined);
          else values.push(...hostProps);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return values;
    };
    expect(hostValuesInNew("../src/adapters/sqlite-running-name-composition.ts", "PodRigInstantiator")).toEqual(["deps.host"]);
    expect(hostValuesInNew("../src/adapters/sqlite-running-name-composition.ts", "BootstrapOrchestrator")).toEqual(["deps.host"]);
    expect(hostValuesInNew("../src/adapters/sqlite-rigspec-composition.ts", "RigSpecPreflight")).toEqual(["deps.host"]);
  });
  it.each(["createNodeCliProbe", "createNodeCodexAppServer"])("constructs the production %s adapter once", (name) => {
    expect(argumentTexts(name)).toHaveLength(1);
  });

  it.each(HOST_TAKERS)("%s is given hostEnvironment, in each of its %i construction(s)", (name, calls) => {
    const texts = argumentTexts(name);
    expect(texts, `${name} is built or called ${String(calls)} time(s) in startup.ts (positive control: the parse found it)`).toHaveLength(calls);
    for (const text of texts) expect(text).toContain("hostEnvironment");
  });

  it("passes the host through the shared context usage options to the store and source adapter", () => {
    const declarations: ts.VariableDeclaration[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === "contextUsageOpts") declarations.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(declarations).toHaveLength(1);
    expect(declarations[0]?.initializer?.getText(source)).toMatch(/\bhost:\s*hostEnvironment\b/);
    const stores = argumentTexts("ContextUsageStore");
    const sources = argumentTexts("NodeContextUsageSources");
    expect(stores).toHaveLength(1);
    expect(sources).toHaveLength(1);
    expect(stores[0]).toContain("contextUsageOpts");
    expect(sources[0]).toBe("contextUsageOpts");
  });

  // workspaces-pocg.3 step 4b: the workspace repository (domain/workspace-repository.ts) goes to the review gatherer, and startup installs it once for the free-function readers.
  it.each(WORKSPACE_REPOSITORY_TAKERS)("%s is given workspaceRepository, in each of its %i construction(s)", (name, calls) => {
    const texts = argumentTexts(name);
    expect(texts, `${name} is built or called ${String(calls)} time(s) in startup.ts (positive control: the parse found it)`).toHaveLength(calls);
    for (const text of texts) expect(text).toContain("workspaceRepository");
  });


  // workspaces-pocg.3 step 4: and the Codex app-server conversation (domain/provider/codex/codex-app-server-conversation.ts) to the two readers that hold one.
  it.each(APP_SERVER_TAKERS)("%s is given codexAppServer, in each of its %i construction(s)", (name, calls) => {
    const texts = argumentTexts(name);
    expect(texts, `${name} is built or called ${String(calls)} time(s) in startup.ts (positive control: the parse found it)`).toHaveLength(calls);
    for (const text of texts) expect(text).toContain("codexAppServer");
  });

  // workspaces-pocg.3 step 4: the same for the CLI probe (domain/cli-probe.ts), which three classes and one detector ask about a tool's --help.
  it.each(CLI_PROBE_TAKERS)("%s is given cliProbe, in each of its %i construction(s)", (name, calls) => {
    const texts = argumentTexts(name);
    expect(texts, `${name} is built or called ${String(calls)} time(s) in startup.ts (positive control: the parse found it)`).toHaveLength(calls);
    for (const text of texts) expect(text).toContain("cliProbe");
  });

  it("passes the daemon Claude configuration directory to the resume refresher", () => {
    const calls = argumentTexts("ResumeMetadataRefresher");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/claudeConfigDir:\s*process\.env\["CLAUDE_CONFIG_DIR"\]/);
  });

  it("the app's own deps carry the host, which the startup routes read", () => {
    expect(startup).toMatch(/const deps: AppDeps = \{\s*hostEnvironment,/);
  });

  it("hostEnvironment is built once, from the chosen terminal adapter's kind", () => {
    expect(startup.match(/const hostEnvironment = createNodeHostEnvironment\(\(\) => tmuxAdapter\.hostKind\);/g)).toHaveLength(1);
  });
});

// workspaces-pocg.3 step 3 (battery follow-up), reshaped by pocg.10.1 (P3a): the MCP path judgement takes its temp directory from the host startup builds its io from. There is no
// installed global any more: startup builds ONE io from the host and hands it to every consumer, so a startup that built the host and never gave it to the io would leave production on the
// fixed roots only. The temp-root rows pin the adapter; this pins the one call that feeds it.
describe("startup.ts builds the path-judge io from the host", () => {
  it("builds one nodePathJudgeIo from the host it builds, and installs no global", () => {
    expect(startup).toContain("const pathJudgeIo = nodePathJudgeIo(hostEnvironment);");
    expect(startup).not.toMatch(/installPathJudgeHost|pathJudgeIoOf|DEFAULT_PATH_JUDGE_IO/);
  });
});
