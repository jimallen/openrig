import * as surface from "../src/crash-cart-surface.js";
import { openDaemonDbReadonly } from "../src/adapters/sqlite-crash-cart-facts.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
describe("crash-cart read boundary", () => {
  it("keeps the SQLite opener out of the domain and exports it from the adapter", () => {
    expect(read("domain/crash/crash-cart-discovery.ts")).not.toMatch(/better-sqlite3|openDaemonDbReadonly/);
    expect(read("adapters/sqlite-crash-cart-facts.ts")).toMatch(/export function openDaemonDbReadonly\(/);
  });
  it("retains the crash-cart public opener", () => {
    expect(surface.openDaemonDbReadonly).toBe(openDaemonDbReadonly);
    expect(read("crash-cart-surface.ts")).toMatch(/export\s*\{[^}]*\bopenDaemonDbReadonly\b[^}]*\}\s*from\s*["']\.\/adapters\/sqlite-crash-cart-facts\.js["']/);
  });
});
