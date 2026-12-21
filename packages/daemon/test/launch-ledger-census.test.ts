// workspaces-pocg.9.7 U12c-4c: the in-flight launch ledger as a domain aggregate (src/domain/launch-ledger.ts), no database. Each invariant named in the file header has a row; one parity row
// holds it to the registry's own Map ledger (still present until U12c-6); one wiring row asserts the composition root shares ONE instance among the launch paths and the hook route.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "../src/domain/session-records.js";
import { InMemoryLaunchLedger, LaunchGenerations, applyHeldLaunchIdentity, reserveLaunchGeneration, type LaunchIdSource } from "../src/domain/launch-ledger.js";
import type { HookResumeIdentity, OccupantTenure } from "../src/domain/session-registry.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import type { NodeId } from "../src/domain/node-id.js";
import { occupantGeneration } from "../src/domain/occupant-generation.js";

const A = "seat-a" as NodeId;
const B = "seat-b" as NodeId;
const ID: HookResumeIdentity = { runtime: "codex", type: "codex_id", token: "tok" };

describe("InMemoryLaunchLedger invariants", () => {
  it("1. one in-flight launch per seat: a re-reserve supersedes, and the old generation is rejected everywhere", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.reserve(A, "g2");
    expect(l.inFlight(A)).toBe("g2");
    expect(l.hold(A, "g1", ID)).toBe(false);
    l.abandon(A, "g1");
    expect(l.inFlight(A)).toBe("g2");
    expect(l.consume(A, "g1")).toBeNull();
    expect(l.inFlight(A)).toBe("g2");
  });
  it("2. abandon and consume touch only the exact generation; a null generation never matches", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.abandon(A, null);
    expect(l.consume(A, null)).toBeNull();
    expect(l.inFlight(A)).toBe("g1");
    l.abandon(A, "other");
    expect(l.inFlight(A)).toBe("g1");
    l.abandon(A, "g1");
    expect(l.inFlight(A)).toBeNull();
  });
  it("3. a hold requires the in-flight generation; the last hold wins; a hold after consume is rejected", () => {
    const l = new InMemoryLaunchLedger();
    expect(l.hold(A, "g1", ID)).toBe(false);
    l.reserve(A, "g1");
    expect(l.hold(A, "g1", ID)).toBe(true);
    const second = { ...ID, token: "tok2" };
    expect(l.hold(A, "g1", second)).toBe(true);
    expect(l.consume(A, "g1")).toEqual({ held: second });
    expect(l.hold(A, "g1", ID)).toBe(false);
  });
  it("4. a consumed entry is gone even when nothing was held", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    expect(l.consume(A, "g1")).toEqual({ held: null });
    expect(l.inFlight(A)).toBeNull();
    expect(l.consume(A, "g1")).toBeNull();
  });
  it("5. seats are independent", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.reserve(B, "g2");
    l.hold(A, "g1", ID);
    expect(l.consume(B, "g1")).toBeNull();
    l.abandon(B, "g2");
    expect(l.inFlight(A)).toBe("g1");
    expect(l.consume(A, "g1")).toEqual({ held: ID });
    expect(l.inFlight(B)).toBeNull();
  });
  it("a new ledger knows no launch (a restart forgets every launch in flight: it fails to foreign)", () => {
    expect(new InMemoryLaunchLedger().inFlight(A)).toBeNull();
  });
});

describe("reserveLaunchGeneration", () => {
  const ids = (): LaunchIdSource & { n: number } => { const s = { n: 0, next() { s.n += 1; return `gen-${String(s.n)}`; } }; return s; };
  it("reserves the id the source mints when the tenure ledger is readable", () => {
    const l = new InMemoryLaunchLedger();
    const source = ids();
    const records: SessionRecords = { ...UNAVAILABLE_SESSION_RECORDS, tenureLedgerAvailable: () => true };
    expect(reserveLaunchGeneration(records, l, source, A)).toBe("gen-1");
    expect(l.inFlight(A)).toBe("gen-1");
  });
  it("returns null, mints nothing and reserves nothing when the tenure ledger cannot be read", () => {
    const l = new InMemoryLaunchLedger();
    const source = ids();
    const records: SessionRecords = { ...UNAVAILABLE_SESSION_RECORDS, tenureLedgerAvailable: () => false };
    expect(reserveLaunchGeneration(records, l, source, A)).toBeNull();
    expect(source.n).toBe(0);
    expect(l.inFlight(A)).toBeNull();
  });
});

describe("applyHeldLaunchIdentity", () => {
  const TENURE: OccupantTenure = { id: "t1", nodeId: A, generationOrdinal: 1, generationUuid: occupantGeneration("g1"), kind: "initial", nativeSessionIdAtBoot: null, bootAt: storedTimeOf("2020-01-01 00:00:00"), conversationUuid: "g1" };
  const records = (writes: string[]): SessionRecords => ({
    ...UNAVAILABLE_SESSION_RECORDS,
    resumeIdentityFacts: () => ({ tenure: { readable: true, currentGeneration: TENURE.generationUuid, generationRegistered: true }, forkClaimsHeldToken: false, tokenHeldByAnotherRow: false, armedLaunch: null }),
    applyResumeIdentityWrite: (session, type, token) => { writes.push(`${session}:${type}:${token}`); return true; },
  });
  it("writes the held identity onto the named session through the decision, and consumes the entry", () => {
    const writes: string[] = [];
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.hold(A, "g1", ID);
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(true);
    expect(writes).toEqual(["s9:codex_id:tok"]);
    expect(l.inFlight(A)).toBeNull();
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(false);
  });
  it("is false with nothing held, and for a generation that is not the one in flight (nothing is consumed)", () => {
    const writes: string[] = [];
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(false);
    l.reserve(A, "g2");
    l.hold(A, "g2", ID);
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(false);
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", null)).toBe(false);
    expect(l.inFlight(A)).toBe("g2");
    expect(writes).toEqual([]);
  });
  it("L9: refuses to write when the held generation is unregistered beside another current tenure (generation is not dropped to null)", () => {
    const writes: string[] = [];
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.hold(A, "g1", ID);
    const foreignRecords: SessionRecords = {
      ...UNAVAILABLE_SESSION_RECORDS,
      resumeIdentityFacts: () => ({ tenure: { readable: true, currentGeneration: "g-other", generationRegistered: false }, forkClaimsHeldToken: false, tokenHeldByAnotherRow: false, armedLaunch: null }),
      applyResumeIdentityWrite: (session, type, token) => { writes.push(`${session}:${type}:${token}`); return true; },
    };
    expect(applyHeldLaunchIdentity(foreignRecords, l, A, "s9", "g1")).toBe(false);
    expect(writes).toEqual([]);
    expect(l.inFlight(A)).toBeNull();
  });
  it("never throws: a port that throws answers false", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.hold(A, "g1", ID);
    const throwing: SessionRecords = { ...records([]), applyResumeIdentityWrite: () => { throw new Error("db"); } };
    expect(applyHeldLaunchIdentity(throwing, l, A, "s9", "g1")).toBe(false);
  });
});

describe("wiring: one LaunchGenerations instance", () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf-8");
  it("startup.ts builds the ledger service once and hands that one value to NodeLauncher and createApp", () => {
    const startup = src("../src/startup.ts");
    expect(startup.match(/new LaunchGenerations\(/g)).toHaveLength(1);
    expect(startup.match(/new InMemoryLaunchLedger\(/g)).toHaveLength(1);
    expect(startup).toMatch(/composeNodeLauncher\(composedRigRepo, \{ seatWriter, workspaceRepository, launchGenerations,/);
    expect(src("../src/adapters/sqlite-lifecycle-a-composition.ts")).toMatch(/new NodeLauncher\(\{[^\n]*launchGenerations: deps\.launchGenerations/);
    expect(startup).toMatch(/sessionRecords,\n\s+launchGenerations,/);
  });
  it("server.ts puts it on the request context, the seat route builds its handover service from it, and the hook route reads the ledger from it", () => {
    expect(src("../src/server.ts")).toMatch(/c\.set\("launchGenerations", deps\.launchGenerations\)/);
    expect(src("../src/routes/seat.ts")).toMatch(/launchGenerations: c\.get\("launchGenerations"\) as LaunchGenerations/);
    expect(src("../src/routes/activity.ts").match(/c\.get\("launchGenerations"\)\.ledger/g)).toHaveLength(2);
  });
  // The construction census (U12c-4c review N2): every `new InMemoryLaunchLedger()` / `new LaunchGenerations()` in src is found by the TypeScript parser, wherever it sits and however it is spelled,
  // and each must be inside a function body (never module scope) of startup.ts, the composition root; the domain file that declares the classes is the only other place that names them.
  const CONSTRUCTED = new Set(["InMemoryLaunchLedger", "LaunchGenerations"]);
  interface Site { file: string; cls: string; moduleScope: boolean }
  function constructionSites(file: string, text: string): Site[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const localClass: Map<string, string> = new Map([...CONSTRUCTED].map((c) => [c, c]));
    const namespaces: Set<string> = new Set();
    const collectImports = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n) && n.importClause?.namedBindings) {
        const nb = n.importClause.namedBindings;
        if (ts.isNamedImports(nb)) {
          for (const spec of nb.elements) {
            const exported = (spec.propertyName ?? spec.name).text;
            if (CONSTRUCTED.has(exported)) localClass.set(spec.name.text, exported);
          }
        } else if (ts.isNamespaceImport(nb)) {
          namespaces.add(nb.name.text);
        }
      }
      ts.forEachChild(n, collectImports);
    };
    collectImports(sf);
    const out: Site[] = [];
    const visit = (n: ts.Node, inFunction: boolean): void => {
      const here = inFunction || ts.isFunctionLike(n);
      if (ts.isNewExpression(n)) {
        const expr = n.expression;
        if (ts.isIdentifier(expr)) {
          const cls = localClass.get(expr.text);
          if (cls) out.push({ file, cls, moduleScope: !inFunction });
        } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && namespaces.has(expr.expression.text) && CONSTRUCTED.has(expr.name.text)) {
          out.push({ file, cls: expr.name.text, moduleScope: !inFunction });
        }
      }
      ts.forEachChild(n, (c) => { visit(c, here); });
    };
    visit(sf, false);
    return out;
  }
  it("the census sees a module-level construction, aliased/namespace imports, and one inside a function (positive control)", () => {
    expect(constructionSites("x.ts", "const shared = new InMemoryLaunchLedger();")).toEqual([{ file: "x.ts", cls: "InMemoryLaunchLedger", moduleScope: true }]);
    expect(constructionSites("x.ts", "export const shared = (): unknown => new LaunchGenerations(deps);")).toEqual([{ file: "x.ts", cls: "LaunchGenerations", moduleScope: false }]);
    expect(constructionSites("x.ts", "import { InMemoryLaunchLedger as Ledger } from './domain/launch-ledger.js'; export const make = () => new Ledger();"))
      .toEqual([{ file: "x.ts", cls: "InMemoryLaunchLedger", moduleScope: false }]);
    expect(constructionSites("x.ts", "import * as ll from './domain/launch-ledger.js'; const g = new ll.LaunchGenerations(deps);"))
      .toEqual([{ file: "x.ts", cls: "LaunchGenerations", moduleScope: true }]);
    expect(constructionSites("x.ts", "class C { private readonly l = new InMemoryLaunchLedger(); }")[0]?.moduleScope).toBe(true);
    expect(constructionSites("x.ts", "const o = new Other();")).toEqual([]);
  });
  it("across every source file under src: ledger and service are constructed only in startup.ts, once each, never at module scope", () => {
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: "utf-8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
    expect(files.length, "population: the src tree was enumerated").toBeGreaterThan(300);
    const sites = files.flatMap((f) => constructionSites(f, readFileSync(join(root, f), "utf-8")));
    expect(sites.filter((x) => x.moduleScope), "no module-scope construction").toEqual([]);
    expect(sites.map((x) => `${x.file}:${x.cls}`).sort()).toEqual(["startup.ts:InMemoryLaunchLedger", "startup.ts:LaunchGenerations"]);
  });
  it("no domain class constructs the ledger, its service or an id source (ruling D)", () => {
    for (const f of ["node-launcher", "seat-handover-service", "resume-identity"]) {
      const text = src(`../src/domain/${f}.ts`);
      expect(text, f).not.toMatch(/new (InMemoryLaunchLedger|LaunchGenerations)\(/);
    }
  });
  it("LaunchGenerations itself exposes the same ledger it reserves into", () => {
    const l = new InMemoryLaunchLedger();
    const g = new LaunchGenerations({ records: { ...UNAVAILABLE_SESSION_RECORDS, tenureLedgerAvailable: () => true }, ledger: l, ids: { next: () => "gx" } });
    expect(g.reserve(A)).toBe("gx");
    expect(g.ledger.inFlight(A)).toBe("gx");
    expect(l.inFlight(A)).toBe("gx");
    g.abandon(A, "gx");
    expect(l.inFlight(A)).toBeNull();
  });
});
