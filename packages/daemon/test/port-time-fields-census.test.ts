// pocg.9.9: a census over the domain's port types. A time-named property (…At, …Time, …Timestamp) typed as a bare
// `string` or `string | null` is the defect three units failed review on in one week (U9b cachedAt, U9a
// completedAt/closedAt, R3b-1 recordedAt): P15 (handoffs/pocg9-rules.md "Time") says a time that crosses a port is an
// `Instant` / `BootEpoch`, the pure brands of domain/time-values.ts, minted and validated at the adapter boundary.
//
// The instrument is the TypeScript AST, not a regex:
//   port       an exported domain interface that a class under src/adapters `implements`
//   port type  a port, plus every domain interface or type literal named anywhere in a port member's type, followed
//              to a fixed point (a name is resolved across the whole domain, so a same-named type in two files is
//              over-approximated, never missed)
//   offender   a property signature on a port type whose name ends in At, Time or Timestamp and whose type is `string`
//              (or a union of `string` with null and undefined). A branded `string & {...}` (Instant) is an
//              intersection, so it is not an offender.
//
// PENDING is an only-falls list: it names today's offenders as `file#Type.field` and it can only shrink. An offender
// that is not listed fails (a new bare-string time field cannot cross a port); a listed one that is gone fails too, so
// the list is tight and a fixed offender is deleted from it in the same commit. Every entry is owned by
// workspaces-pocg.15 (typed value objects for epochs and timestamps in domain ports); each is retired as the unit
// that ports its aggregate retypes it. The census is test-only: it changes no product code.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { must } from "./helpers/must.js";

// The list only falls, except where a unit only reclassifies existing fields (no new bare-string field): that exception needs a CoS ruling, named by date.
// 2026-11-24 17:44Z (CoS ruling on pocg.9.7 U12c-3): session-registry.ts#OccupantTenure.bootAt became a port type when SessionRecords gained currentTenureOf and mintTenure; its declaration is unchanged.
// 2026-11-24 18:56Z (CoS ruling on pocg.9.7 U12c-4a): native-process-lineage.ts#ClaudeLaunchedProcess.startedAt became a port type when SessionRecords gained recordResumeLaunchProcess; its declaration is unchanged.
// (2026-11-24, pocg.17 -> workspaces-pocg.15.1: six outbox and seat-messaging fields were listed as base debt for one commit and converted to Instant by pocg.15.1.)
// 2026-11-30 07:31Z (CoS ruling on pocg.9.25b2): two existing fields became port types when the seat lifecycle commands named their types on
// SeatWriter; the type text is unchanged from base. Base debt for workspaces-pocg.15, as above.
// 2026-12-01 18:55Z (CoS ruling on pocg.15 slice 2 F2, option 1): ClaudeLaunchedProcess.startedAt is a ProcessStartStamp minted in the
// domain (processStartStampOrNull), not an adapter. Of the two debts named then, U3 moved process-table parsing into the node
// adapter and replaced the raw ProcessTable snapshot with typed queries. The stored identity is still read by SQL in four
// domain modules (restore-orchestrator, seat-attention-reconciler, seat-identity-reconciler, session-transport).
// StoredNativePermissionSelection.updatedAt stays PENDING: NativePermissionStore runs its own SQL in domain/.
// 2026-12-02 08:24Z (CoS ruling (a) on workspaces-yn3o.2, a dated base-debt reclassification): six existing fields became port types
// when RigRepository's SQL moved behind the RigRepositoryRecords port: Node.createdAt, Node.handoverAt, RigServicesRecord.createdAt,
// RigServicesRecord.updatedAt, and getRigSummaries' inline latestSnapshotAt and archivedAt (now on the port's summary row). Their type
// text is unchanged from base 9c9c9e07a; PENDING_LENGTH rises 14 -> 20 by exactly these six, under that ruling only. workspaces-yn3o.3
// converts them and lowers PENDING_LENGTH by 6.
// workspaces-yn3o.3 did: Node.createdAt/handoverAt became TimeText (a node is copied verbatim into the snapshot JSON and served
// whole), RigServicesRecord.createdAt/updatedAt and the summary row's latestSnapshotAt/archivedAt became StoredTime minted in the
// adapter. PENDING_LENGTH 20 -> 14.
// 2026-12-03 (CoS ruling, seat identity verdict reads): the existing SeatIdentityVerdict.observedAt becomes a port field; pocg.15 owns its conversion.
// workspaces-pocg.15 slice SeatIdentityVerdict.observedAt: the field is Instant | TimeText, an Instant its producers mint, and read back the
// stored text verbatim (timeTextOf) in the two sqlite verdict adapters (verify-qa F1 F2). PENDING_LENGTH 11 -> 10.
// workspaces-pocg.15 slice Checkpoint.createdAt: the field is a TimeText, the stored text verbatim (timeTextOf in SqliteCheckpointStore);
// no producer writes it (the column's DEFAULT). PENDING_LENGTH 10 -> 9.
// workspaces-pocg.15 slice Snapshot.createdAt: the field is a TimeText, the stored text verbatim (timeTextOf in SqliteSnapshotRepository and
// SqliteRigRepositoryRecords); the two decision readers keep parseSqliteUtcMs on the text. PENDING_LENGTH 9 -> 8.
// workspaces-pocg.15 slice Session times: createdAt, lastSeenAt and startupCompletedAt are TimeText (nullable for the last two), the stored
// text verbatim (timeTextOf in SqliteSessionRecords); the two text readers compare it as text, as the base. PENDING_LENGTH 8 -> 5.
// workspaces-pocg.15 slice SliceRecord.lastActivityAt + OpenToolCall.startedAt (CoS go 2026-12-07 03:58Z): SliceRecord.lastActivityAt becomes
// Instant | null (computed via instantOf(new Date(maxMs)) in SliceIndexer.computeLastActivity, never raw DB text — corrects the 2026-11-30
// StoredTime note) and OpenToolCall.startedAt becomes Instant (minted via instantOf at the CodexRolloutOpenCalls adapter and openToolCallsIn).
// PENDING_LENGTH 5 -> 3.
// workspaces-pocg.15 final slice StoredEvent.createdAt (2026-12-07): StoredEvent.createdAt becomes StoredTime, minted via storedTimeOf in
// SqliteRigEventLog (matching latestSeatSkillsDriftObservation on the same port). Display readers keep .text verbatim; decision readers
// (post-restart-wiring, seat-restart-in-place) read .at without ad-hoc string surgery. AgentActivity.eventAt/sampledAt stay for workspaces-pocg.27.
// PENDING_LENGTH 3 -> 2.
// workspaces-pocg.27 Slice 9 (2026-12-07): all 70 bare-string time/epoch items from pocg.27 (Slices 1..8d) plus
// RetentionCutoffPlan.ephemeralEventsCutoffSqlite are retired. The AST census now permanently enforces snake_case
// (*_at, *_time, *_timestamp, *_iso, *_epoch, *_cutoff*), camelCase (*At, *Time, *Timestamp, *Iso, *Epoch, *Heartbeat, *Cutoff*),
// short names (at, since, until, mtime, timestamp), and implemented-port method parameters & return types (unwrapping Promise<T>).
// PENDING stays at 2 (AgentActivity.eventAt, AgentActivity.sampledAt); zero new entries added.
// workspaces-pocg.27 Slice 10 (2026-12-07): AgentActivity.eventAt (Instant | TimeText | null) and
// AgentActivity.sampledAt (Instant | TimeText) are retired, closing workspaces-pocg.27 with PENDING_LENGTH = 0.
const PENDING_OWNER = "workspaces-pocg.27";
// The exact length of PENDING (workspaces-pocg.15.2, from verify-sec's N1 on slice 4b). Zero permanently:
// no port type may declare a bare-string time/epoch field or parameter.
const PENDING_LENGTH = 0;
const PENDING: readonly string[] = [];

interface Sources { adapters: Record<string, string>; domain: Record<string, string> }
interface Decl { file: string; name: string; members: ts.NodeArray<ts.TypeElement>; bases: string[] }
interface Measure { ports: string[]; reach: string[]; offenders: string[] }

const TIME_NAME = /((At|Time|Timestamp|Iso|Epoch|Heartbeat)|(_at|_time|_timestamp|_iso|_epoch)|Cutoff[A-Za-z0-9]*|_cutoff[a-z0-9_]*)$|^(at|since|until|mtime|timestamp|lastHeartbeat|evidenceEpoch)$/;

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

// `string`, or a union of string with null and undefined: a bare string that no brand narrows.
function isBareString(t: ts.TypeNode): boolean {
  if (t.kind === ts.SyntaxKind.StringKeyword) return true;
  if (ts.isParenthesizedTypeNode(t)) return isBareString(t.type);
  if (ts.isUnionTypeNode(t)) {
    const rest = t.types.filter((x) => x.kind !== ts.SyntaxKind.UndefinedKeyword && !(ts.isLiteralTypeNode(x) && x.literal.kind === ts.SyntaxKind.NullKeyword));
    return rest.length > 0 && rest.every(isBareString);
  }
  return false;
}

/** Unwrap Promise<T> on async port method return types so `modifiedAt(): Promise<string | undefined>` is caught too. */
function unwrapPromiseReturn(t: ts.TypeNode): ts.TypeNode {
  if (ts.isParenthesizedTypeNode(t)) return unwrapPromiseReturn(t.type);
  if (
    ts.isTypeReferenceNode(t)
    && ts.isIdentifier(t.typeName)
    && t.typeName.text === "Promise"
    && t.typeArguments?.length === 1
  ) {
    const inner = t.typeArguments[0];
    if (inner) return unwrapPromiseReturn(inner);
  }
  return t;
}

function referencedNames(node: ts.Node): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isTypeReferenceNode(n)) out.push(n.typeName.getText());
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

function measure(sources: Sources): Measure {
  const implemented: Set<string> = new Set();
  for (const [file, text] of Object.entries(sources.adapters)) {
    const visit = (n: ts.Node): void => {
      if (ts.isClassDeclaration(n)) {
        for (const h of n.heritageClauses ?? []) {
          if (h.token !== ts.SyntaxKind.ImplementsKeyword) continue;
          for (const t of h.types) implemented.add(t.expression.getText());
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(parse(file, text));
  }
  const decls: Map<string, Decl[]> = new Map();
  for (const [file, text] of Object.entries(sources.domain)) {
    const source = parse(file, text);
    const aliases: Map<string, string> = new Map();
    const namespaces: Set<string> = new Set();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith(".")) continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const item of bindings.elements) if (item.propertyName) aliases.set(item.name.text, item.propertyName.text);
      } else if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    }
    const heritageName = (expression: ts.Expression): string => {
      if (ts.isIdentifier(expression)) return aliases.get(expression.text) ?? expression.text;
      if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text)) return expression.name.text;
      return expression.getText();
    };
    const referencedHeritageName = (name: string): string => {
      const parts = name.split(".");
      return parts.length === 2 && namespaces.has(must(parts[0])) ? must(parts[1]) : aliases.get(name) ?? name;
    };
    const add = (name: string, members: ts.NodeArray<ts.TypeElement>, bases: string[] = []): void => {
      const list = decls.get(name) ?? [];
      list.push({ file, name, members, bases });
      decls.set(name, list);
    };
    const visit = (n: ts.Node): void => {
      if (ts.isInterfaceDeclaration(n)) {
        const bases = (n.heritageClauses ?? []).flatMap((clause) => clause.types.flatMap((base) => [heritageName(base.expression), ...referencedNames(base).map(referencedHeritageName)]));
        add(n.name.text, n.members, bases);
      }
      else if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) add(n.name.text, n.type.members);
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  const ports = [...implemented].filter((n) => decls.has(n)).sort();
  // Port interfaces AND every base interface they extend carry port method contracts (params + returns).
  const portHierarchy: Set<string> = new Set(ports);
  const portQueue = [...ports];
  for (let name = portQueue.pop(); name !== undefined; name = portQueue.pop()) {
    for (const d of decls.get(name) ?? []) {
      for (const base of d.bases) {
        if (decls.has(base) && !portHierarchy.has(base)) {
          portHierarchy.add(base);
          portQueue.push(base);
        }
      }
    }
  }
  const reach = new Set(ports);
  const queue = [...ports];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    for (const d of decls.get(name) ?? []) {
      for (const base of d.bases) {
        if (decls.has(base) && !reach.has(base)) {
          reach.add(base);
          queue.push(base);
        }
      }
      for (const m of d.members) {
        for (const t of referencedNames(m)) {
          if (decls.has(t) && !reach.has(t)) {
            reach.add(t);
            queue.push(t);
          }
        }
      }
    }
  }
  const offenders: Set<string> = new Set();
  for (const name of [...reach].sort()) {
    const isPortContract = portHierarchy.has(name);
    for (const d of decls.get(name) ?? []) {
      for (const m of d.members) {
        // The member itself, and every anonymous type literal inside it (a method's option bag, a nested object type): a time field typed
        // there crosses the port as surely as one on a named type (workspaces-pocg.9.7.2 review F1: `opts?: { completedAt?: string }`).
        const literals: ts.TypeElement[][] = [[m]];
        const collect = (n: ts.Node): void => {
          if (ts.isTypeLiteralNode(n)) literals.push([...n.members]);
          ts.forEachChild(n, collect);
        };
        collect(m);
        for (const group of literals) {
          for (const p of group) {
            if (!ts.isPropertySignature(p) || !p.type) continue;
            if (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)) continue;
            if (TIME_NAME.test(p.name.text) && isBareString(p.type)) offenders.add(`${d.file}#${name}.${p.name.text}`);
          }
        }
        // workspaces-pocg.27 Slice 9: enforce bare-string time/epoch method parameters & return types on implemented ports
        // (and their inherited base port interfaces).
        if (isPortContract && ts.isMethodSignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) {
          const methodName = m.name.text;
          for (const param of m.parameters) {
            if (!ts.isIdentifier(param.name) || !param.type) continue;
            if (TIME_NAME.test(param.name.text) && isBareString(param.type)) {
              offenders.add(`${d.file}#${name}.${methodName}(${param.name.text})`);
            }
          }
          if (m.type && TIME_NAME.test(methodName) && isBareString(unwrapPromiseReturn(m.type))) {
            offenders.add(`${d.file}#${name}.${methodName}()`);
          }
        }
      }
    }
  }
  return { ports, reach: [...reach].sort(), offenders: [...offenders].sort() };
}

function readTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && full.endsWith(".ts") && !full.endsWith(".d.ts")) out[path.relative(dir, full).split(path.sep).join("/")] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}

const fixture = (row: string, extra = ""): Sources => ({
  adapters: { "sqlite-things.ts": "export class SqliteThings implements Things {}" },
  domain: { "things.ts": `export interface Things { get(): Row; }\nexport interface Row { ${row} }\n${extra}` },
});

describe("port time-field census (pocg.9.9)", () => {
  describe("the instrument (fixtures)", () => {
    it("follows inherited port and reached types to a fixed point", () => {
      const sources: Sources = {
        adapters: { "a.ts": "class A implements Port {}" },
        domain: {
          "port.ts": "import type { Root as ParentRoot, Nested as Item, Other } from './base.js';\nimport type * as model from './base.js';\nexport interface Port extends Parent { get(): Child; second(): Second; }\nexport interface Parent extends ParentRoot {}\nexport interface Child extends model.Base<Item>, Other {}\nexport interface Second extends model.Base<model.Argument> {}\nexport interface Island { ignoredAt: string }",
          "base.ts": "export interface Root { rootAt: string }\nexport interface Base<T> extends Ancestor {}\nexport interface Ancestor { fooAt: string }\nexport interface Other { barTime: string | null }\nexport interface Nested { nestedAt: string }\nexport interface Argument { argumentAt: string }",
        },
      };
      expect(measure(sources).offenders).toEqual(["base.ts#Ancestor.fooAt", "base.ts#Argument.argumentAt", "base.ts#Nested.nestedAt", "base.ts#Other.barTime", "base.ts#Root.rootAt"]);
    });
    it("flags a bare string time field on a type a port returns", () => {
      expect(measure(fixture("fooAt: string;")).offenders).toEqual(["things.ts#Row.fooAt"]);
    });

    it("flags string | null, an optional property and a readonly one, and each of the three name endings", () => {
      expect(measure(fixture("readonly aAt: string | null; bTime?: string; cTimestamp: string | undefined;")).offenders).toEqual([
        "things.ts#Row.aAt",
        "things.ts#Row.bTime",
        "things.ts#Row.cTimestamp",
      ]);
    });

    it("does not flag a branded Instant, a number, a Date, or a string field whose name is not a time name", () => {
      const extra = 'export type Instant = string & { readonly __instant: unique symbol };';
      const row = "a: Instant; bAt: Instant | null; cAt: number; dAt: Date; eName: string; fat: string; gAtX: string;";
      expect(measure(fixture(row, extra)).offenders).toEqual([]);
    });

    it("follows a type the port names through a method parameter, a nested type and a type literal", () => {
      const s: Sources = {
        adapters: { "a.ts": "class A implements Port {}" },
        domain: {
          "port.ts": "export interface Port { put(input: Input): void; list(): Page[]; }\nexport interface Input { when: Nested; }\nexport type Nested = { startedAt: string };\nexport interface Page { rows: Array<Leaf>; }\nexport interface Leaf { closedAt: string }",
        },
      };
      expect(measure(s).offenders).toEqual(["port.ts#Leaf.closedAt", "port.ts#Nested.startedAt"]);
    });

    it("flags a bare string time field in a method's inline option bag, and not a branded one (the F1 shape)", () => {
      const s: Sources = {
        adapters: { "a.ts": "class A implements Port {}" },
        domain: { "port.ts": "export interface Port { move(to: string, opts?: { completedAt?: string; onlyFrom?: readonly string[] }): void; }" },
      };
      expect(measure(s).offenders).toEqual(["port.ts#Port.completedAt"]);
      const branded: Sources = {
        adapters: s.adapters,
        domain: { "port.ts": "export type Instant = string & { readonly __instant: unique symbol };\nexport interface Port { move(to: string, opts?: { completedAt?: Instant }): void; }" },
      };
      expect(measure(branded).offenders).toEqual([]);
    });

    it("does not flag a type no port reaches (the scope control)", () => {
      const s = fixture("ok: string;", "export interface Island { fooAt: string }");
      expect(measure(s).offenders).toEqual([]);
    });

    it("does not treat an interface no adapter implements as a port", () => {
      const s: Sources = { adapters: {}, domain: { "x.ts": "export interface Lonely { get(): Row } export interface Row { fooAt: string }" } };
      const m = measure(s);
      expect(m.ports).toEqual([]);
      expect(m.offenders).toEqual([]);
    });

    it("pocg.27 Slice 9: flags snake_case, short at/since/until/mtime/timestamp, epoch/iso/cutoff/heartbeat properties and ignores non-time names", () => {
      const row = [
        "created_at: string;",
        "archived_at: string | null;",
        "recorded_time?: string;",
        "event_timestamp: string;",
        "at: string;",
        "since: string;",
        "until: string | null;",
        "mtime: string;",
        "timestamp: string;",
        "lastHeartbeat: string;",
        "evidenceEpoch: string;",
        "nowIso: string;",
        "ephemeralEventsCutoffSqlite: string;",
        "runtime: string;",
        "seat: string;",
        "format: string;",
      ].join(" ");
      expect(measure(fixture(row)).offenders).toEqual([
        "things.ts#Row.archived_at",
        "things.ts#Row.at",
        "things.ts#Row.created_at",
        "things.ts#Row.ephemeralEventsCutoffSqlite",
        "things.ts#Row.event_timestamp",
        "things.ts#Row.evidenceEpoch",
        "things.ts#Row.lastHeartbeat",
        "things.ts#Row.mtime",
        "things.ts#Row.nowIso",
        "things.ts#Row.recorded_time",
        "things.ts#Row.since",
        "things.ts#Row.timestamp",
        "things.ts#Row.until",
      ]);
    });

    it("pocg.27 Slice 9: flags bare-string time/epoch port method parameters and return types (including inherited bases and Promise<T>), and accepts branded types", () => {
      const bare: Sources = {
        adapters: { "a.ts": "class A implements Port {}" },
        domain: {
          "port.ts": [
            "export interface BasePort {",
            "  sinceBase(since: string): void;",
            "  baseModifiedAt(): Promise<string | undefined>;",
            "}",
            "export interface Port extends BasePort {",
            "  extend(id: string, expiresAt: string, lastHeartbeat: string | null): void;",
            "  nodeHandoverAt(id: string): string | null;",
            "  readSeat(seat: string, runtime: string): string;",
            "}",
          ].join("\n"),
        },
      };
      expect(measure(bare).offenders).toEqual([
        "port.ts#BasePort.baseModifiedAt()",
        "port.ts#BasePort.sinceBase(since)",
        "port.ts#Port.extend(expiresAt)",
        "port.ts#Port.extend(lastHeartbeat)",
        "port.ts#Port.nodeHandoverAt()",
      ]);

      const branded: Sources = {
        adapters: bare.adapters,
        domain: {
          "port.ts": [
            "export type Instant = string & { readonly __instant: unique symbol };",
            "export type TimeText = string & { readonly __timeText: unique symbol };",
            "export type EvidenceEpoch = string & { readonly __epoch: unique symbol };",
            "export interface StoredTime { readonly at: Instant | null; readonly text: string; }",
            "export interface Port {",
            "  extend(id: string, expiresAt: Instant, lastHeartbeat: Instant | null, epoch: EvidenceEpoch): void;",
            "  nodeHandoverAt(id: string): StoredTime | null;",
            "  modifiedAt(id: string): Promise<Instant | undefined>;",
            "  cutoffText(nowIso: Instant): TimeText;",
            "}",
          ].join("\n"),
        },
      };
      expect(measure(branded).offenders).toEqual([]);
    });
  });

  describe("the domain at this commit", () => {
    const srcDir = fileURLToPath(new URL("../src", import.meta.url));
    const found = measure({ adapters: readTree(path.join(srcDir, "adapters")), domain: readTree(path.join(srcDir, "domain")) });

    it("positive control: the instrument reads real ports, their types and enforces zero offenders", () => {
      expect(found.ports.length).toBeGreaterThan(40);
      expect(found.reach.length).toBeGreaterThan(found.ports.length);
      expect(found.ports).toContain("SeatQuestionRepository");
      expect(found.ports).toContain("WorkflowSpecs");
      expect(found.ports).toContain("AgentActivitySessions");
      expect(found.reach).toContain("AgentActivity");
      expect(found.offenders).toEqual([]);
      expect(PENDING).toEqual([]);
    });

    it("no port type adds a bare-string time field: every offender is on the pending list", () => {
      const pending = new Set(PENDING);
      const added = found.offenders.filter((o) => !pending.has(o));
      expect(added, `a port type declares a time field as a bare string (retype it as Instant, StoredTime, TimeText, BootEpoch, or EvidenceEpoch, domain/time-values.ts): ${added.join(", ")}`).toEqual([]);
    });

    it(`the pending list only falls: every entry is still an offender (${PENDING_OWNER} retires them as they are retyped)`, () => {
      const present = new Set(found.offenders);
      const gone = PENDING.filter((p) => !present.has(p));
      expect(gone, `these are no longer bare-string time fields on a port type: delete them from PENDING: ${gone.join(", ")}`).toEqual([]);
    });

    it("the pending list cannot grow: its length is exactly PENDING_LENGTH, which each retiring slice lowers (workspaces-pocg.15.2)", () => {
      expect(PENDING.length, `PENDING holds ${String(PENDING.length)} entries, PENDING_LENGTH says ${String(PENDING_LENGTH)}: a retiring slice lowers PENDING_LENGTH by what it deleted; nothing may add an entry`).toBe(PENDING_LENGTH);
    });

    it("the pending list is sorted and has no duplicate", () => {
      expect([...PENDING]).toEqual([...new Set(PENDING)].sort());
    });
  });
});
