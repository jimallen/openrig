// workspaces-pocg.9.7.2 U12c-6a, TRANSITIONAL: SessionRegistry's session writes (transition, markIntentionallyStopped, restoreStatus, transitionStartup, supersedeLiveSessions,
// clearBinding, registerSession, registerClaimedSession) stay (option (a)) until U12c-6b moves every production caller onto the
// SessionRecords port and deletes them, with this file. Until then the census only falls: no production file may call one of them on a SessionRegistry more often
// than listed, and a file that calls it fewer times must lower its line. The registry's own internal calls (markDetached, markSuperseded and markIntentionallyStopped
// delegating to transition) are listed as session-registry.ts rows.
// Instrument: TYPE-BASED (receiver type SessionRegistry over the daemon's own tsconfig program), the style of session-tenures-registry-census.test.ts.
import { describe, expect, it } from "vitest";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DAEMON = fileURLToPath(new URL("..", import.meta.url));
const SRC = nodePath.join(DAEMON, "src");
const TSCONFIG = nodePath.join(DAEMON, "tsconfig.json");
const NAMES = new Set(["transition", "markIntentionallyStopped", "restoreStatus", "transitionStartup", "supersedeLiveSessions", "clearBinding", "registerSession", "registerClaimedSession"]);

/** Production callers of the registry's status writes, `file#method: sites`. Only falls. */
const BASELINE: Readonly<Record<string, number>> = {
  "daemon/src/adapters/sqlite-seat-writer.ts#registerSession": 1,
  "daemon/src/domain/node-launcher.ts#registerSession": 1,
  "daemon/src/domain/session-reconciler.ts#registerClaimedSession": 1,
  "daemon/src/domain/seat-handover-service.ts#registerClaimedSession": 1,
  "daemon/src/adapters/sqlite-seat-writer.ts#transition": 3,
  "daemon/src/adapters/sqlite-seat-writer.ts#transitionStartup": 1,
  "daemon/src/domain/context-monitor.ts#transitionStartup": 2,
  "daemon/src/domain/node-launcher.ts#transition": 1,
  "daemon/src/domain/restore-orchestrator.ts#clearBinding": 2,
  "daemon/src/domain/restore-orchestrator.ts#restoreStatus": 1,
  "daemon/src/domain/restore-orchestrator.ts#transitionStartup": 1,
  "daemon/src/domain/rig-lifecycle-service.ts#clearBinding": 1,
  "daemon/src/domain/rig-teardown.ts#clearBinding": 2,
  "daemon/src/domain/rig-teardown.ts#markIntentionallyStopped": 4,
  "daemon/src/domain/rig-teardown.ts#restoreStatus": 1,
  "daemon/src/domain/seat-attention-reconciler.ts#transitionStartup": 3,
  "daemon/src/domain/seat-handover-service.ts#supersedeLiveSessions": 1,
  "daemon/src/domain/seat-lifecycle-service.ts#clearBinding": 3,
  "daemon/src/domain/seat-lifecycle-service.ts#markIntentionallyStopped": 2,
  "daemon/src/domain/seat-lifecycle-service.ts#transition": 4,
  "daemon/src/domain/seat-lifecycle-service.ts#transitionStartup": 2,
  "daemon/src/domain/session-registry.ts#transition": 3,
  "daemon/src/domain/startup-orchestrator.ts#transitionStartup": 3,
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
      } else if (ts.isCallExpression(node) && ts.isElementAccessExpression(node.expression) && receiverIs(checker, node.expression.expression, typeName)) {
        // Computed access (workspaces-pocg.9.7.2 review F2): `registry["transition"](...)` is the same call, counted under its name; a key the census cannot read
        // as a literal (`registry[k](...)`) counts as `<computed>`, which is in no baseline, so it fails the census until it is a plain call or a port call.
        const arg = node.expression.argumentExpression;
        const literal = ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) ? arg.text : null;
        if (literal === null || names.has(literal)) {
          const key = `${rel}#${literal ?? "<computed>"}`;
          sites[key] = (sites[key] ?? 0) + 1;
        }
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

describe("the registry's session writes have no new production caller (transitional, until U12c-6)", () => {
  it("positive control: the census read the source tree, and found the baseline's population", () => {
    expect(found.files, "files scanned").toBeGreaterThan(500);
    expect(Object.keys(found.sites).length, "files#method rows found").toBeGreaterThan(0);
    expect(Object.values(found.sites).reduce((a, b) => a + b, 0), "total sites").toBe(Object.values(BASELINE).reduce((a, b) => a + b, 0));
  });

  it("no production file calls a registry session write more than the baseline allows (a new caller asks the port)", () => {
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
    expect(probe("registry.transition('s', 'running'); maybe?.restoreStatus('s', 'running');")).toEqual({ transition: 1, restoreStatus: 1 });
  });

  it("counts a computed-name call on a SessionRegistry under its name, and an unreadable key as <computed> (F2)", () => {
    expect(probe("registry['transition']('s', 'running'); registry[`restoreStatus`]('s', 'running'); maybe?.['transitionStartup']('s', 'ready');")).toEqual({ transition: 1, restoreStatus: 1, transitionStartup: 1 });
    expect(probe("const k = 'transition' as string; registry[k]('s', 'running');")).toEqual({ "<computed>": 1 });
  });

  it("does not count a computed access to a name the census does not track, or on a SessionRecords", () => {
    expect(probe("registry['getSession'](); records['transition']('s', 'running'); const k = 'x' as string; records[k]();")).toEqual({});
  });

  it("does not count the same method names on a SessionRecords", () => {
    expect(probe("records.transition('s', 'running'); records.restoreStatus('s', 'running'); records.transitionStartup('s', 'ready');")).toEqual({});
  });
});
