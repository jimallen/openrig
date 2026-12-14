// workspaces-yn3o.1: no code outside RigRepository reads its database handle. A same-connection guard asks the repository
// (`sharesConnectionWith`, `isConnectionSharedBy`); a reader that needs the handle is handed it by the composition root. This census
// pins both ways a read can come back:
//   READ    a read of `db` whose receiver's TYPE is the RigRepository class, outside domain/rig-repository.ts: `r.db`, `r?.db`,
//           `r["db"]`, or a destructuring `{ db }` of one;
//   ESCAPE  a RigRepository flowing into a place typed as something else that still carries `db` (a structural `{ db }`, or a deps
//           object whose `rigRepo` field is one, up to three properties deep). The read there has a receiver whose type is not the
//           class, so READ alone cannot see it; this row finds it at the place the repository is handed over.
// Instrument: the TypeScript checker over the daemon's own tsconfig (every file under packages/daemon/src), not a name match, so a
// receiver of any name is counted. workspaces-yn3o.2 moved the SQL behind the RigRepositoryRecords port and the handle with it:
// the class now holds no handle, so a read is also a compile error; the census stays as the named pin, and a row below pins that
// the class declares no `db` member while its SQLite adapter does.
import { describe, expect, it, vi } from "vitest";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 42.2 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(42_200) });

const DAEMON = fileURLToPath(new URL("..", import.meta.url));
const SRC = nodePath.join(DAEMON, "src");
const TSCONFIG = nodePath.join(DAEMON, "tsconfig.json");
const REPOSITORY_FILE = nodePath.join(SRC, "domain", "rig-repository.ts");

interface Census { files: number; reads: string[]; escapes: string[]; inside: number; repositoryHasDb: boolean | null; adapterHasDb: boolean | null }

function census(program: ts.Program, root: string): Census {
  const checker = program.getTypeChecker();
  const isRepository = (t: ts.Type): boolean => {
    const s = t.getSymbol() ?? t.aliasSymbol;
    return !!s && s.getName() === "RigRepository" && (s.declarations ?? []).some((d) => d.getSourceFile().fileName === REPOSITORY_FILE);
  };
  const parts = (t: ts.Type): readonly ts.Type[] => (t.isUnion() ? t.types : [t]);
  // Whether a value's type carries a RigRepository within `depth` properties: only those values are worth a contextual-type question.
  const carries: Map<string, boolean> = new Map();
  const carriesRepository = (t: ts.Type, depth: number): boolean => {
    const key = `${(t as { id?: number }).id?.toString() ?? checker.typeToString(t)}:${String(depth)}`;
    const known = carries.get(key);
    if (known !== undefined) return known;
    carries.set(key, false);
    let out = parts(t).some(isRepository);
    if (!out && depth > 0) {
      for (const v of parts(t)) {
        if (!(v.flags & ts.TypeFlags.Object)) continue;
        for (const prop of v.getProperties()) {
          const decl = prop.valueDeclaration ?? prop.declarations?.[0];
          if (decl && carriesRepository(checker.getTypeOfSymbolAtLocation(prop, decl), depth - 1)) { out = true; break; }
        }
        if (out) break;
      }
    }
    carries.set(key, out);
    return out;
  };
  // The trail by which a value of type `vt` puts a RigRepository where the target type `tt` is not one but has `db`, or null.
  const leak = (vt: ts.Type, tt: ts.Type, depth: number, trail: string): string | null => {
    const vs = parts(vt), tts = parts(tt);
    if (vs.some(isRepository)) return tts.some(isRepository) || !tts.some((x) => x.getProperty("db")) ? null : `${trail || "(value)"} -> ${checker.typeToString(tt)}`;
    if (depth === 0) return null;
    for (const v of vs) for (const prop of v.getProperties()) {
      const tprop = tts.map((x) => x.getProperty(prop.getName())).find(Boolean);
      const where = prop.valueDeclaration ?? prop.declarations?.[0];
      const twhere = tprop?.valueDeclaration ?? tprop?.declarations?.[0];
      if (!tprop || !where || !twhere) continue;
      const hit = leak(checker.getTypeOfSymbolAtLocation(prop, where), checker.getTypeOfSymbolAtLocation(tprop, twhere), depth - 1, `${trail}.${prop.getName()}`);
      if (hit) return hit;
    }
    return null;
  };
  const out: Census = { files: 0, reads: [], escapes: [], inside: 0, repositoryHasDb: null, adapterHasDb: null };
  const memberDb = (fileName: string, className: string): boolean | null => {
    const file = program.getSourceFile(fileName);
    const decl = file?.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === className);
    if (!decl?.name) return null;
    const sym = checker.getSymbolAtLocation(decl.name);
    return sym ? checker.getDeclaredTypeOfSymbol(sym).getProperty("db") !== undefined : null;
  };
  out.repositoryHasDb = memberDb(REPOSITORY_FILE, "RigRepository");
  out.adapterHasDb = memberDb(nodePath.join(SRC, "adapters", "sqlite-rig-repository-records.ts"), "SqliteRigRepositoryRecords");
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || !file.fileName.startsWith(root + nodePath.sep)) continue;
    out.files++;
    const rel = nodePath.relative(SRC, file.fileName).split(nodePath.sep).join("/");
    const at = (n: ts.Node): string => `${rel}:${String(file.getLineAndCharacterOfPosition(n.getStart()).line + 1)}`;
    const escapes = (value: ts.Expression, target: ts.Type | undefined, site: ts.Node): void => {
      if (!target) return;
      const vt = checker.getTypeAtLocation(value);
      if (!carriesRepository(vt, 3)) return;
      const hit = leak(vt, target, 3, "");
      if (hit) out.escapes.push(`${at(site)}\t${hit}`);
    };
    const onRepository = (receiver: ts.Node): boolean => parts(checker.getNonNullableType(checker.getTypeAtLocation(receiver))).some(isRepository);
    const readsDb = (n: ts.Node): boolean =>
      (ts.isPropertyAccessExpression(n) && n.name.text === "db" && onRepository(n.expression))
      || (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "db" && onRepository(n.expression))
      || (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken
        && ((n.propertyName ?? n.name) as ts.Node).kind !== ts.SyntaxKind.ComputedPropertyName
        && ts.isIdentifier(n.propertyName ?? n.name) && (n.propertyName ?? n.name).getText() === "db" && onRepository(n.parent));
    const visit = (n: ts.Node): void => {
      if (readsDb(n)) {
        if (file.fileName === REPOSITORY_FILE) out.inside++;
        else out.reads.push(at(n));
      }
      if (ts.isObjectLiteralExpression(n)) {
        const ct = checker.getContextualType(n);
        if (ct) for (const el of n.properties) {
          if (!(ts.isPropertyAssignment(el) || ts.isShorthandPropertyAssignment(el)) || !ts.isIdentifier(el.name)) continue;
          const name = el.name.text;
          const prop = parts(ct).map((x) => x.getProperty(name)).find(Boolean);
          if (prop) escapes(ts.isPropertyAssignment(el) ? el.initializer : el.name, checker.getTypeOfSymbolAtLocation(prop, el), el);
        }
      } else if (ts.isExpression(n) && !(n.parent && (ts.isPropertyAssignment(n.parent) || ts.isShorthandPropertyAssignment(n.parent)))) {
        const vt = checker.getTypeAtLocation(n);
        if (carriesRepository(vt, 3)) escapes(n, checker.getContextualType(n), n);
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
  }
  return out;
}

const config = ts.getParsedCommandLineOfConfigFile(TSCONFIG, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n")); } });
if (!config) throw new Error("the daemon tsconfig did not parse");
const options = { ...config.options, noEmit: true };
const found = census(ts.createProgram({ rootNames: config.fileNames, options }), SRC);

describe("no code outside RigRepository reads its database handle (workspaces-yn3o.1)", () => {
  it("positive control: the census read the source tree; the repository holds no handle and reads none (workspaces-yn3o.2)", () => {
    expect(found.files, "src files read").toBeGreaterThan(1000);
    expect(found.inside, "the repository's own this.db reads: none since its SQL moved to SqliteRigRepositoryRecords").toBe(0);
  });

  it("RigRepository declares no db member; its SQLite adapter does (workspaces-yn3o.2)", () => {
    expect(found.adapterHasDb, "positive control: the instrument finds the adapter's db member").toBe(true);
    expect(found.repositoryHasDb, "the domain class holds no database handle").toBe(false);
  });

  it("no src file reads .db off a RigRepository", () => {
    expect(found.reads, "ask rigRepo.sharesConnectionWith(handle), or have the composition root hand the handle in").toEqual([]);
  });

  it("no src file hands a RigRepository to a place that reads its db through another type", () => {
    expect(found.escapes, "type the parameter as RigRepository and ask it, or hand the handle in").toEqual([]);
  });
});

describe("the instrument counts by the receiver's type, and finds a repository handed over as a { db }", () => {
  const probe = (body: string): Census => {
    const dir = nodePath.join(SRC, "domain");
    const virtualPath = nodePath.join(dir, "__rig_repository_handle_probe.ts");
    const text = `import type { RigRepository } from "./rig-repository.js";\ndeclare const repo: RigRepository;\ndeclare const other: { db: unknown };\n${body}\n`;
    const host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host);
    const exists = host.fileExists.bind(host);
    const getSource = host.getSourceFile.bind(host);
    host.readFile = (f) => (f === virtualPath ? text : read(f));
    host.fileExists = (f) => f === virtualPath || exists(f);
    host.getSourceFile = (f, lang, ...rest) => (f === virtualPath ? ts.createSourceFile(f, text, lang) : getSource(f, lang, ...rest));
    const p = ts.createProgram({ rootNames: [virtualPath], options, host });
    const all = census(p, dir);
    return { ...all, reads: all.reads.filter((s) => s.includes("__rig_repository_handle_probe")), escapes: all.escapes.filter((s) => s.includes("__rig_repository_handle_probe")) };
  };

  it("counts a .db read on a RigRepository, of any name and through an optional receiver", () => {
    expect(probe("const r = repo; void r.db; declare const maybe: RigRepository | undefined; void maybe?.db;").reads).toHaveLength(2);
  });

  it("counts a bracket read and a destructured read, renamed or in a parameter", () => {
    expect(probe('void repo["db"]; const { db } = repo; const { db: handle } = repo; const f = ({ db: h }: RigRepository) => h; void db; void handle; void f;').reads).toHaveLength(4);
  });

  it("finds a repository handed to a { db } parameter, and inside a deps object whose field is one", () => {
    const escapes = probe("const take = (x: { db: unknown }) => x; take(repo);\nconst wire = (d: { rigRepo: { db: unknown } }) => d; wire({ rigRepo: repo });").escapes;
    expect(escapes).toHaveLength(2);
  });

  it("counts nothing for an ordinary domain call on the repository, a RigRepository parameter, or another type's db", () => {
    const quiet = probe('void repo.listRigs(); const keep = (x: RigRepository) => x; keep(repo); void other.db; void other["db"]; const { db } = other; void db;');
    expect(quiet.reads).toEqual([]);
    expect(quiet.escapes).toEqual([]);
  });
});
