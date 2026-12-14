// workspaces-pocg.9.7.4 (U12c-2 O1): the SQLite session-name lookup picks a binding with `ORDER BY id DESC`, so every writer of a `bindings` row must mint its id
// from the one monotonic factory (domain/session-row-id.ts): two ids minted in the same millisecond by DIFFERENT factories are not ordered by write.
// The predicate is positional: every src file whose text holds an INTO bindings must take its ids from mintSessionRowId and name no factory of its own.
// The population is printed and pinned, so a wrong directory or pattern cannot read as a clean zero.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";

const SRC = join(import.meta.dirname, "..", "src");

/** Every file the daemon build compiles under src, from the TypeScript program's own file list (tsconfig.json), not from an extension list:
 *  a .mts, .cts or .tsx writer is compiled and run, so it is read. Declaration files are skipped (they hold no statement that runs). */
function compiledSourceFiles(): string[] {
  const configPath = join(import.meta.dirname, "..", "tsconfig.json");
  const read = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
  return parsed.fileNames.filter((f) => f.startsWith(SRC + sep) && !f.endsWith(".d.ts"));
}

/** Every source-looking file under src, by the filesystem: the program's list must hold all of them (a source file the build does not compile is a finding). */
function sourceLookingFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceLookingFiles(full));
    else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** Matched on the TABLE NAME, not the statement shape: any `INTO bindings` writes a row, whether it is INSERT, INSERT OR <conflict>, REPLACE INTO, or an upsert (INSERT ... ON CONFLICT). A qualified (`main.bindings`) or quoted name is the same table. */
const INSERTS_BINDING = /\bINTO\s+(?:["`[]?\w+["`\]]?\.)?["`[]?bindings["`\]]?(?![\w])/i;
const SHARED = /import\s*\{[^}]*\bmintSessionRowId\b[^}]*\}\s*from\s*["'][^"']*session-row-id\.js["']/;
/** A factory of the file's own: an import of the `ulid` package, or a call that builds one. */
const OWN_FACTORY = /from\s*["']ulid["']|\bmonotonicFactory\s*\(/;

/** The violations among files: each binding writer without the shared factory, or with one of its own. */
export function bindingIdViolations(files: readonly { rel: string; text: string }[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (!INSERTS_BINDING.test(f.text)) continue;
    if (!SHARED.test(f.text)) out.push(`${f.rel}: writes bindings without importing mintSessionRowId`);
    if (OWN_FACTORY.test(f.text)) out.push(`${f.rel}: writes bindings and holds an id factory of its own`);
  }
  return out;
}

describe("every binding-id write mints from the one factory (workspaces-pocg.9.7.4, U12c-2 O1)", () => {
  const all = compiledSourceFiles().map((f) => ({ rel: relative(SRC, f), text: readFileSync(f, "utf8") }));
  const writers = all.filter((f) => INSERTS_BINDING.test(f.text)).map((f) => f.rel).sort();

  it("population: the census read the source tree and found the two remaining binding writers (SqliteSeatWriter delegates to sqlite-seat-binding.ts)", () => {
    expect(all.length, `src files the build compiles, all scanned: ${String(all.length)}`).toBeGreaterThan(500);
    const missed = sourceLookingFiles(SRC).filter((f) => !all.some((a) => join(SRC, a.rel) === f)).map((f) => relative(SRC, f));
    expect(missed, "source files under src that the TypeScript program does not compile").toEqual([]);
    expect(writers).toEqual(["adapters/sqlite-seat-binding.ts", "adapters/sqlite-session-records.ts"]);
  });

  it("no binding writer takes an id from a factory of its own", () => {
    expect(bindingIdViolations(all)).toEqual([]);
  });

  it("positive controls: the predicate fires on a writer with its own factory and on one without the shared import", () => {
    const ownFactory = { rel: "x.ts", text: 'import { monotonicFactory } from "ulid";\nimport { mintSessionRowId } from "../domain/session-row-id.js";\nconst n = monotonicFactory();\ndb.prepare("INSERT INTO bindings (id) VALUES (?)");' };
    const plainUlid = { rel: "y.ts", text: 'import { ulid } from "ulid";\ndb.prepare("INSERT INTO bindings (id) VALUES (?)").run(ulid());' };
    const clean = { rel: "z.ts", text: 'import { mintSessionRowId } from "./session-row-id.js";\ndb.prepare("INSERT INTO bindings (id) VALUES (?)").run(mintSessionRowId());' };
    expect(bindingIdViolations([ownFactory])).toHaveLength(1);
    expect(bindingIdViolations([plainUlid])).toHaveLength(2);
    expect(bindingIdViolations([clean])).toEqual([]);
  });

  it("every SQL form that writes a binding row is a writer; a read or another table is not", () => {
    const own = (sql: string) => ({ rel: "w.ts", text: `import { monotonicFactory } from "ulid";\nconst n = monotonicFactory();\ndb.prepare(\`${sql}\`);` });
    for (const sql of [
      "INSERT INTO bindings (id) VALUES (?)",
      "INSERT OR REPLACE INTO bindings (id) VALUES (?)",
      "INSERT OR IGNORE INTO bindings (id) VALUES (?)",
      "REPLACE INTO bindings (id) VALUES (?)",
      "INSERT INTO bindings (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET id = excluded.id",
      "insert\n  into\n  bindings (id) values (?)",
      "INSERT INTO main.bindings (id) VALUES (?)",
      'INSERT INTO "bindings" (id) VALUES (?)',
    ]) expect(bindingIdViolations([own(sql)]), sql).toHaveLength(2);
    for (const sql of ["SELECT * FROM bindings", "UPDATE bindings SET id = ?", "INSERT INTO bindings_archive (id) VALUES (?)", "INSERT INTO sessions (id) VALUES (?)"]) expect(bindingIdViolations([own(sql)]), sql).toEqual([]);
  });
});
