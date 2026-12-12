// workspaces-ca02.9: the guarded send's refusal (session-transport attempt(), a throw before delivery) no longer forwards a
// raw caught `code` as its reason. Source row: the domain file reads no code off that catch binding.
import { describe, it, expect } from "vitest";
import SqliteDatabase from "better-sqlite3";
import { sqliteStoreFailureCode } from "../src/adapters/sqlite-session-transport-composition.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const source = (rel: string) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), "utf8");

// The form the guarded refusal had at release-7 43b2a068e: the catch binding's `code`, whatever it was, became the reason.
const CAUGHT_CODE_AS_REASON = /reason:\s*\(\s*error\s+as\s+\{\s*code\?:\s*string\s*\}\s*\)\.code\s*\?\?/;

describe("workspaces-ca02.9: the guarded send's refusal reason (source census)", () => {
  it("positive control: the pattern matches the refusal as it was written", () => {
    const before = 'return { ok: false, sessionName, sent: false, reason: (error as { code?: string }).code ?? "guard_unavailable", error: (error as Error).message };';
    expect(CAUGHT_CODE_AS_REASON.test(before)).toBe(true);
  });

  it("session-transport forwards no caught code as a refusal reason", () => {
    const hits = source("domain/session-transport.ts").split("\n").filter((line) => CAUGHT_CODE_AS_REASON.test(line));
    expect(hits).toEqual([]);
  });
});

describe("workspaces-ca02.9: the SQLite store's failure code, named at the edge", () => {
  it("a better-sqlite3 failure is named by its own code", () => {
    expect(sqliteStoreFailureCode(new SqliteDatabase.SqliteError("database is locked", "SQLITE_BUSY"))).toBe("SQLITE_BUSY");
  });

  it.each([
    ["an error carrying an errno", Object.assign(new Error("gone"), { code: "ENOENT" })],
    ["an error with no code", new Error("no code")],
    ["a thrown non-error", { code: "SQLITE_BUSY" }],
  ])("%s is not the store's failure", (_what, thrown) => {
    expect(sqliteStoreFailureCode(thrown)).toBeNull();
  });
});
