// workspaces-pocg.9.7 U12c-4a, TRANSITIONAL: SessionRegistry's resume-token, resume-proof and launch-arming methods (resumeTokenOf, clearResumeToken, resumeTokenMatches,
// resumeTokenHoldersElsewhere, isForkClaimingHeldToken, findResumeContextByName, recordResumeAttempt, markResumeUnproven, confirmResumeProven, markResumeProbeResult,
// armedResumeLaunch, recordResumeLaunch, recordResumeLaunchProcess, claudeResumeRotatedFrom, writeResumeToken) stay (option (a)) until U12c-6 moves every production caller onto the
// SessionRecords port and deletes them with this file. `updateResumeToken` stays as the registry's delegate for its ~71 test files (CoS ruling 2026-11-24 18:13Z); U12c-6 removes it
// (its one production caller, restore-orchestrator, moves with the rest). Callers that already held the port moved in U12c-4a (seat-handover-service); the rest do not hold it and wait
// for U12c-6's constructor change. The registry's own internal rows stay until then; the hook-identity decision (decideResumeIdentity, recordHookResumeIdentity, isTokenHeldByAnotherRow)
// and the in-flight launch ledger move in U12c-4b and U12c-4c. This census only falls.
// Instrument: TYPE-BASED (receiver type SessionRegistry over the daemon's own tsconfig program), the style of session-reads-registry-census.test.ts.
import { describe, expect, it } from "vitest";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DAEMON = fileURLToPath(new URL("..", import.meta.url));
const SRC = nodePath.join(DAEMON, "src");
const TSCONFIG = nodePath.join(DAEMON, "tsconfig.json");
const NAMES = new Set([
  "decideResumeIdentity", "recordHookResumeIdentity", "isTokenHeldByAnotherRow", "recordHookSessionIdentity", "hasOtherSession", "resumeTokenOf", "clearResumeToken", "resumeTokenMatches", "resumeTokenHoldersElsewhere", "resumeTokenHeldElsewhere", "isForkClaimingHeldToken", "findResumeContextByName", "recordResumeAttempt", "markResumeUnproven", "confirmResumeProven", "markResumeProbeResult", "armedResumeLaunch", "recordResumeLaunch", "recordResumeLaunchProcess", "claudeResumeRotatedFrom", "writeResumeToken", "updateResumeToken",
]);

/** Production callers of the registry's tenure methods, `file#method: sites`. Only falls. */
const BASELINE: Readonly<Record<string, number>> = {
  "daemon/src/domain/restore-orchestrator.ts#claudeResumeRotatedFrom": 2,
  "daemon/src/domain/restore-orchestrator.ts#recordResumeLaunch": 1,
  "daemon/src/domain/restore-orchestrator.ts#recordResumeLaunchProcess": 1,
  "daemon/src/domain/restore-orchestrator.ts#resumeTokenMatches": 1,
  "daemon/src/domain/restore-orchestrator.ts#updateResumeToken": 1,
  "daemon/src/domain/resume-metadata-refresher.ts#isForkClaimingHeldToken": 3,
  "daemon/src/domain/resume-metadata-refresher.ts#markResumeProbeResult": 4,
  "daemon/src/domain/resume-metadata-refresher.ts#resumeTokenMatches": 1,
  "daemon/src/domain/resume-metadata-refresher.ts#writeResumeToken": 3,
  "daemon/src/domain/session-reconciler.ts#writeResumeToken": 1,
  "daemon/src/domain/session-registry.ts#decideResumeIdentity": 1,
  "daemon/src/domain/session-registry.ts#hasOtherSession": 1,
  "daemon/src/domain/session-registry.ts#isTokenHeldByAnotherRow": 1,
  "daemon/src/domain/session-registry.ts#recordHookResumeIdentity": 1,
  "daemon/src/domain/session-registry.ts#recordHookSessionIdentity": 1,
  "daemon/src/domain/session-registry.ts#isForkClaimingHeldToken": 1,
  "daemon/src/domain/session-registry.ts#resumeTokenHeldElsewhere": 1,
  "daemon/src/domain/session-registry.ts#resumeTokenHoldersElsewhere": 2,
  "daemon/src/domain/session-registry.ts#updateResumeToken": 2,
  "daemon/src/domain/session-registry.ts#writeResumeToken": 1,
  "daemon/src/domain/startup-orchestrator.ts#claudeResumeRotatedFrom": 1,
  "daemon/src/domain/startup-orchestrator.ts#markResumeUnproven": 1,
  "daemon/src/domain/startup-orchestrator.ts#recordResumeAttempt": 1,
  "daemon/src/domain/startup-orchestrator.ts#recordResumeLaunch": 1,
  "daemon/src/domain/startup-orchestrator.ts#recordResumeLaunchProcess": 2,
  "daemon/src/domain/startup-orchestrator.ts#resumeTokenMatches": 1,
  "daemon/src/domain/startup-orchestrator.ts#writeResumeToken": 1,
  "daemon/src/routes/activity.ts#armedResumeLaunch": 1,
  "daemon/src/routes/activity.ts#confirmResumeProven": 1,
  "daemon/src/routes/activity.ts#resumeTokenMatches": 3,
  "daemon/src/routes/sessions.ts#findResumeContextByName": 3,
  "daemon/src/routes/sessions.ts#resumeTokenHoldersElsewhere": 1,
  "daemon/src/routes/sessions.ts#writeResumeToken": 1,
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

describe("the registry's resume methods have no new production caller (transitional, until U12c-6)", () => {
  it("positive control: the census read the source tree, and found the baseline's population", () => {
    expect(found.files, "files scanned").toBeGreaterThan(500);
    expect(Object.keys(found.sites).length, "files#method rows found").toBeGreaterThan(0);
    expect(Object.values(found.sites).reduce((a, b) => a + b, 0), "total sites").toBe(Object.values(BASELINE).reduce((a, b) => a + b, 0));
  });

  it("no production file calls a registry resume call more than the baseline allows (a new caller asks the port)", () => {
    const over = Object.entries(found.sites).filter(([key, n]) => n > (BASELINE[key] ?? 0)).map(([key, n]) => `${key}: ${n} > ${BASELINE[key] ?? 0}`);
    expect(over, "callers above the baseline: move them onto the SessionRecords port").toEqual([]);
  });

  it("the baseline is tight: a caller that moved lowers its line in the same commit", () => {
    const stale = Object.entries(BASELINE).filter(([key, n]) => (found.sites[key] ?? 0) < n).map(([key, n]) => `${key}: baseline ${n}, found ${found.sites[key] ?? 0}`);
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
    return Object.fromEntries(Object.entries(out).filter(([k]) => k.includes("__probe.ts")).map(([k, n]) => [k.split("#")[1]!, n]));
  };

  it("counts a call on a SessionRegistry, including through an optional receiver", () => {
    expect(probe("registry.resumeTokenOf('s'); maybe?.writeResumeToken('s', 't', 'k');")).toEqual({ resumeTokenOf: 1, writeResumeToken: 1 });
  });

  it("does not count the same method names on a SessionRecords", () => {
    expect(probe("records.resumeTokenOf('s'); records.writeResumeToken('s', 't', 'k'); records.recordResumeLaunch('s', null);")).toEqual({});
  });
});
