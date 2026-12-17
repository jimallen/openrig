// workspaces-pocg.9.7 U12c-5a, TRANSITIONAL: SessionRegistry's eleven session read methods stay (option (a), CoS 2026-11-24 12:03Z and 15:58Z) until U12c-6 moves
// every production caller onto the SessionRecords port and deletes them, with this file. Until then the census only falls: no production file may call one of them
// on a SessionRegistry more often than listed, and a file that calls it fewer times must lower its line, so a caller that moves is recorded the commit it moves. A
// new caller of the registry's copy is the wrong direction; it asks the port.
//
// Instrument: TYPE-BASED (the style of session-records-wiring.test.ts, not a name match). Several of these names are also the port's (`latestSessionOf`,
// `runtimeOfSessionName`, `hasSessionHistory`, ...), so a call counts only when the receiver's TYPE is SessionRegistry; a call on a SessionRecords is never counted.
// NOT COUNTED: a caller that reaches the registry through a structural interface it happens to satisfy (rehydrate-eligibility.ts:182 declares `hasSessionHistory` on
// its own `history` parameter): the receiver's type is that interface, not SessionRegistry. Measured: that one site, listed here so U12c-6 does not miss it.
// U12c-6b-4 DELETED seven of the eleven (getLatestLiveSessions, getOlderLiveSessions, getSupersededLiveSessions, getClaimedLiveSessionNames, hasSessionHistory, launchedCodeModeOf,
// launchedClaudeHomeOf: no production caller and no test but the parity rows, which went with them) and pins that below; the four that remain are fixture calls of other tests, left for U12c-6c's codemod.
// The program is the daemon's own tsconfig, so it sees every file under packages/daemon/src (cli and tui do not hold a registry).
import { describe, expect, it, vi } from "vitest";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 7.3 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(7_300) });

const DAEMON = fileURLToPath(new URL("..", import.meta.url));
const SRC = nodePath.join(DAEMON, "src");
const TSCONFIG = nodePath.join(DAEMON, "tsconfig.json");
const NAMES = new Set([
  "getSessionsForRig", "getLatestLiveSessions", "getOlderLiveSessions", "getSupersededLiveSessions", "getClaimedLiveSessionNames", "latestSessionOf",
  "runtimeOfSessionName", "hasSessionHistory", "latestSessionWasIntentionallyStopped", "launchedCodeModeOf", "launchedClaudeHomeOf",
]);

/** Production callers of the registry's session read methods, `file#method: sites`. Only falls. */
const BASELINE: Readonly<Record<string, number>> = {
};

function receiverIs(checker: ts.TypeChecker, expr: ts.Expression, typeName: string): boolean {
  const type = checker.getNonNullableType(checker.getTypeAtLocation(expr));
  const members = type.isUnion() ? type.types : [type];
  return members.some((t) => (t.getSymbol()?.getName() ?? t.aliasSymbol?.getName()) === typeName);
}

/** `file#method -> count` of the calls to the named methods whose receiver's type is `typeName`, over the program's source files under `root`. */
function calls(program: ts.Program, root: string, names: ReadonlySet<string>, typeName: string): { sites: Record<string, number>; files: number } {
  const checker = program.getTypeChecker();
  const sites: Record<string, number> = {};
  let files = 0;
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || !file.fileName.startsWith(root + nodePath.sep)) continue;
    files++;
    const rel = nodePath.relative(nodePath.dirname(DAEMON), file.fileName).split(nodePath.sep).join("/");
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && names.has(node.expression.name.text) && receiverIs(checker, node.expression.expression, typeName)) {
        const key = `${rel}#${node.expression.name.text}`;
        sites[key] = (sites[key] ?? 0) + 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { sites, files };
}

const config = ts.getParsedCommandLineOfConfigFile(TSCONFIG, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n")); } });
if (!config) throw new Error("the daemon tsconfig did not parse");
const program = ts.createProgram({ rootNames: config.fileNames, options: { ...config.options, noEmit: true } });
const found = calls(program, SRC, NAMES, "SessionRegistry");

describe("the registry's session read methods have no new production caller (transitional, until U12c-6)", () => {
  it("positive control: the census read the source tree, and found the baseline's population", () => {
    expect(found.files, "files scanned").toBeGreaterThan(500);
    expect(Object.values(found.sites).reduce((a, b) => a + b, 0), "total sites").toBe(Object.values(BASELINE).reduce((a, b) => a + b, 0));
  });

  it("no production file calls a registry session read more than the baseline allows (a new caller asks the port)", () => {
    const over = Object.entries(found.sites).filter(([key, n]) => n > (BASELINE[key] ?? 0)).map(([key, n]) => `${key}: ${String(n)} > ${String(BASELINE[key] ?? 0)}`);
    expect(over, "callers above the baseline: move them onto the SessionRecords port").toEqual([]);
  });

  it("the baseline is tight: a caller that moved lowers its line in the same commit", () => {
    const stale = Object.entries(BASELINE).filter(([key, n]) => (found.sites[key] ?? 0) < n).map(([key, n]) => `${key}: baseline ${String(n)}, found ${String(found.sites[key] ?? 0)}`);
    expect(stale, "lower or delete these lines").toEqual([]);
  });
});

describe("the instrument counts calls by the receiver's type, and nothing else", () => {
  const probe = (body: string): Record<string, number> => {
    const dir = nodePath.join(SRC, "domain");
    const virtualPath = nodePath.join(dir, "__probe.ts");
    const text = `import type { SessionRegistry } from "./session-registry.js";\nimport type { SessionRecords } from "./session-records.js";\ndeclare const registry: SessionRegistry;\ndeclare const maybe: SessionRegistry | undefined;\ndeclare const records: SessionRecords;\ndeclare const node: import("./node-id.js").NodeId;\n${body}\n`;
    const options = { ...config.options, noEmit: true };
    const host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host);
    const exists = host.fileExists.bind(host);
    host.readFile = (f) => (f === virtualPath ? text : read(f));
    host.fileExists = (f) => f === virtualPath || exists(f);
    host.getSourceFile = ((get) => (f: string, lang: ts.ScriptTarget | ts.CreateSourceFileOptions, ...rest: [((m: string) => void)?, boolean?]) => (f === virtualPath ? ts.createSourceFile(f, text, lang, true) : get(f, lang, ...rest)))(host.getSourceFile.bind(host));
    const p = ts.createProgram({ rootNames: [virtualPath], options, host });
    const out = calls(p, dir, NAMES, "SessionRegistry").sites;
    return Object.fromEntries(Object.entries(out).filter(([k]) => k.includes("__probe.ts")).map(([k, n]) => [must(k.split("#")[1]), n]));
  };

  it("counts a call on a SessionRegistry, including through an optional receiver", () => {
    expect(probe("registry.latestSessionOf(node); maybe?.hasSessionHistory(node);")).toEqual({ latestSessionOf: 1, hasSessionHistory: 1 });
  });

  it("does not count the same method names on a SessionRecords", () => {
    expect(probe("records.latestSessionOf(node); records.hasSessionHistory(node); records.runtimeOfSessionName('x');")).toEqual({});
  });
});

// workspaces-pocg.9.7.3.4 (U12c-6b-4): these copies are DELETED, not merely uncalled. The class declares none of them, so a re-added copy fails here even before a caller exists.
describe("the registry's deleted session read copies stay deleted (U12c-6b-4)", () => {
  const DELETED = ["getLatestLiveSessions", "getOlderLiveSessions", "getSupersededLiveSessions", "getClaimedLiveSessionNames", "hasSessionHistory", "launchedCodeModeOf", "launchedClaudeHomeOf"];
  const declared = (): string[] => {
    const file = program.getSourceFile(nodePath.join(SRC, "domain", "session-registry.ts"));
    if (!file) throw new Error("session-registry.ts is not in the program");
    const out: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name?.text === "SessionRegistry") {
        for (const m of node.members) if (m.name && ts.isIdentifier(m.name)) out.push(m.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return out;
  };

  it("positive control: the class was read (it still declares methods)", () => {
    const names = declared();
    expect(names.length, "members read").toBe(31); // 30 + the explicit sessionRecords field (was a parameter property until oi4t.7)
    expect(names).toContain("latestSessionOf");
  });

  it("the class declares none of the deleted copies", () => {
    expect(declared().filter((n) => DELETED.includes(n))).toEqual([]);
  });
});
