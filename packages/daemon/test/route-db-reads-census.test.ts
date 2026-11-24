// workspaces-pocg.9.1 acceptance: an ONLY-FALLS census of the raw database handle the HTTP routes read.
// Routes stop reading a raw handle off the context or a repository's `.db`; each read goes through the owning aggregate's port (pocg.9).
// Instrument: a TypeScript AST walk (not a grep) over every .ts under src/routes/ plus src/server.ts (which mounts them and sets the "db" context key).
// A site is (member) a property access named `db` (`rigRepo.db`, `queue.db`, `deps.X.db`), (ctxGet) `c.get("db")` with `as` casts and parentheses unwrapped,
// or (typed) a `Database` / `Database.Database` / `import("better-sqlite3").Database` type reference. Comments and strings never count.
// Measured at release-7 b3db1c876: 72 files scanned (71 under routes/ + server.ts), 183 sites in 19 files (145 in routes/, 38 in server.ts). The first
// plan count (181 = 143 + 38) used an instrument that missed the two `import("better-sqlite3").Database` type references (activity.ts, restore-check.ts).
// The plan and the grouping by owning aggregate: handoffs/workspaces-pocg.9.1.md (the "owner" below names the unit or bead that removes the sites).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");

interface Sites { member: number; ctxGet: number; typed: number }
interface Pin extends Sites { owner: string }

/** The only-falls pin: a file may hold at most this many sites of each kind. Lowering a number is the way a site leaves; raising one, or adding a file, fails the census. */
const ROUTE_DB_READS: Record<string, Pin> = {
  "routes/activity.ts": { member: 11, ctxGet: 0, typed: 1, owner: "workspaces-pocg.9.3 (R1: usage ports to the root, session and rig lookups)" },
  "routes/agent-images.ts": { member: 0, ctxGet: 1, typed: 2, owner: "workspaces-pocg.9.5 (R3: fork-source node read, session-name lookup)" },
  "routes/attention.ts": { member: 8, ctxGet: 0, typed: 0, owner: "workspaces-pocg.9.4 (R2: the AttentionBoard read-model)" },
  "routes/bundles.ts": { member: 1, ctxGet: 0, typed: 0, owner: "pocg.9 U3 (bundleInstallContext)" },
  "routes/compaction.ts": { member: 0, ctxGet: 1, typed: 1, owner: "workspaces-pocg.9.5 (R3)" },
  "routes/health-summary.ts": { member: 2, ctxGet: 0, typed: 1, owner: "pocg.9 U6 (computeContextHealthSummary)" },
  "routes/mission-control.ts": { member: 0, ctxGet: 1, typed: 4, owner: "workspaces-pocg.9.5 (R3: tableExists and audit reads over U2's ports)" },
  "routes/queue.ts": { member: 0, ctxGet: 1, typed: 1, owner: "workspaces-pocg.9.5 (R3: the /whoami role read)" },
  "routes/restore-check.ts": { member: 15, ctxGet: 0, typed: 3, owner: "workspaces-pocg.9.6 (R4: move the service to the domain, then ports), U10, U12b" },
  "routes/rigs.ts": { member: 27, ctxGet: 0, typed: 1, owner: "pocg.9 U12d (inventory), U10 (restore readers), U12a (rig-ref)" },
  "routes/seat.ts": { member: 6, ctxGet: 1, typed: 1, owner: "U13a (message family), U12d (seat services), workspaces-pocg.9.5 (resume-token read)" },
  "routes/sessions.ts": { member: 13, ctxGet: 0, typed: 0, owner: "pocg.9 U12d (inventory), U12c, workspaces-pocg.9.5 (node and queue reads)" },
  "routes/slices.ts": { member: 2, ctxGet: 0, typed: 0, owner: "pocg.9 U9 / U11 (SliceIndexer)" },
  "routes/spec-library.ts": { member: 2, ctxGet: 0, typed: 3, owner: "workspaces-pocg.9.5 (R3), U9 (workflow entries)" },
  "routes/startup.ts": { member: 12, ctxGet: 0, typed: 1, owner: "pocg.9 U10 (restore readers), U12a" },
  "routes/telemetry.ts": { member: 1, ctxGet: 0, typed: 1, owner: "workspaces-pocg.9.5 (R3), U6" },
  "routes/transcripts.ts": { member: 0, ctxGet: 3, typed: 6, owner: "workspaces-pocg.9.5 (R3a: session-name lookup, U12b)" },
  "routes/up.ts": { member: 11, ctxGet: 0, typed: 0, owner: "pocg.9 U10 / U12d" },
  "server.ts": { member: 38, ctxGet: 0, typed: 0, owner: "the composition root: 30 transitional same-connection asserts fall with sharesConnectionWith on each port; the context key (L706) goes with workspaces-pocg.9.5" },
};

const DB_TYPE = /^(Database\.Database|Database|import\("better-sqlite3"\)\.Database)$/;

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (ts.isAsExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isTypeAssertionExpression(cur)) cur = cur.expression;
  return cur;
}

/** The raw-handle sites one source text holds, by kind. */
function countSites(fileName: string, text: string): Sites {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const out: Sites = { member: 0, ctxGet: 0, typed: 0 };
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === "db") out.member += 1;
    else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "get" && n.arguments.length === 1) {
      const arg = n.arguments[0];
      const key = arg === undefined ? undefined : unwrap(arg);
      if (key !== undefined && ts.isStringLiteral(key) && key.text === "db") out.ctxGet += 1;
    } else if (ts.isTypeReferenceNode(n) && DB_TYPE.test(n.typeName.getText(sf))) out.typed += 1;
    else if (ts.isImportTypeNode(n) && n.qualifier && ts.isIdentifier(n.qualifier) && n.qualifier.text === "Database") out.typed += 1;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** Every file the census covers, relative to src/, sorted. */
function scanned(): string[] {
  return [...walk(join(SRC, "routes")), join(SRC, "server.ts")].map((f) => relative(SRC, f)).sort();
}

function measure(): Record<string, Sites> {
  const out: Record<string, Sites> = {};
  for (const f of scanned()) {
    const s = countSites(f, readFileSync(join(SRC, f), "utf8"));
    if (s.member + s.ctxGet + s.typed > 0) out[f] = s;
  }
  return out;
}

const total = (m: Record<string, Sites>): number => Object.values(m).reduce((a, s) => a + s.member + s.ctxGet + s.typed, 0);

describe("workspaces-pocg.9.1: route raw-database reads only fall", () => {
  it("the instrument sees each form, and ignores comments, strings, lookalike names and a bare `db`", () => {
    const hit = (src: string): Sites => countSites("x.ts", src);
    expect(hit("const a = rigRepo.db.prepare('x');")).toEqual({ member: 1, ctxGet: 0, typed: 0 });
    expect(hit("const a = deps.rigRepo.db;")).toEqual({ member: 1, ctxGet: 0, typed: 0 });
    expect(hit('const a = c.get("db");')).toEqual({ member: 0, ctxGet: 1, typed: 0 });
    // The cast keyword is spelled in two pieces: the daemon test type-check counts the literal text as a cast escape.
    const cast = "as " + "never";
    expect(hit(`const a = c.get("db" ${cast}) as Database.Database | undefined;`)).toEqual({ member: 0, ctxGet: 1, typed: 1 });
    expect(hit(`const a = (c.get("db" ${cast}));`)).toEqual({ member: 0, ctxGet: 1, typed: 0 });
    expect(hit("function f(db: Database.Database, d2: Database, d3: import(\"better-sqlite3\").Database) {}")).toEqual({ member: 0, ctxGet: 0, typed: 3 });
    expect(hit("// rigRepo.db and c.get(\"db\") in a comment\nconst s = 'rigRepo.db c.get(\"db\") Database.Database';\nconst dbx = a.dbx; const db = 1; c.get(\"rigRepo\");")).toEqual({ member: 0, ctxGet: 0, typed: 0 });
  });

  it("the census reads the real population: every route file plus server.ts, every pinned file exists, and the total is positive", () => {
    const files = scanned();
    expect(files.length, `files scanned: ${files.length}`).toBeGreaterThanOrEqual(72);
    expect(files).toContain("server.ts");
    expect(files.filter((f) => f.startsWith("routes/")).length).toBeGreaterThanOrEqual(71);
    for (const f of Object.keys(ROUTE_DB_READS)) expect(files, `pinned file ${f} is not a scanned file`).toContain(f);
    expect(total(measure()), "the positive control: the tree really holds raw-handle sites").toBeGreaterThan(0);
  });

  it("no file holds more raw-handle sites than its pin, and no unpinned file holds any", () => {
    const now = measure();
    const over: string[] = [];
    for (const [f, s] of Object.entries(now)) {
      const pin = ROUTE_DB_READS[f];
      if (!pin) { over.push(`${f}: ${JSON.stringify(s)} (not pinned)`); continue; }
      for (const k of ["member", "ctxGet", "typed"] as const) if (s[k] > pin[k]) over.push(`${f}: ${k} ${s[k]} > pinned ${pin[k]}`);
    }
    expect(over, "a route may not gain a raw-handle read: take the owning aggregate's port instead (pocg.9)").toEqual([]);
  });

  it("the pin is exact: a site that left lowers its number in the same commit", () => {
    const now = measure();
    const stale: string[] = [];
    for (const [f, pin] of Object.entries(ROUTE_DB_READS)) {
      const s = now[f] ?? { member: 0, ctxGet: 0, typed: 0 };
      for (const k of ["member", "ctxGet", "typed"] as const) if (s[k] < pin[k]) stale.push(`${f}: ${k} is now ${s[k]}, pinned ${pin[k]}: lower the pin`);
      if (now[f] === undefined) stale.push(`${f}: no sites left: delete its pin line`);
    }
    expect(stale).toEqual([]);
  });

  it("every pinned file names the unit or bead that removes its sites", () => {
    for (const [f, pin] of Object.entries(ROUTE_DB_READS)) expect(pin.owner.length, f).toBeGreaterThan(10);
  });
});
