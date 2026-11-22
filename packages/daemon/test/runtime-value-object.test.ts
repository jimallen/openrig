// workspaces-pocg.5: the Runtime value object (src/domain/runtime.ts) and the census that keeps its two spellings from coming back.
// build-arch's daemon DDD review (Tier 1, item 2): eleven aliases for one concept in two spellings, so a ProviderKind value ("claude")
// could never equal a NativeRuntime value ("claude-code"). The union is closed; the vendor spelling crosses only through named conversions.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ProviderKind } from "../src/domain/provider/provider-types.js";
import {
  isNativeRuntime, isPluginType, isRuntime, isVendor, NATIVE_RUNTIMES, nativeRuntimeOf, parseRuntime, PLUGIN_TYPES, programOf, RUNNER_RUNTIMES,
  RUNTIME_PROGRAMS, RUNTIMES, SKILL_RUNTIMES, vendorOf, VENDORS,
  type NativeRuntime, type PluginType, type Runtime, type RuntimeHint, type SkillRuntime, type Vendor,
} from "../src/domain/runtime.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : /\.(ts|cts|mts)$/.test(name) ? [path] : [];
});
const SOURCES = files(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, "utf8") }));

const ALIAS = /\btype [A-Za-z]+ = "(claude-code|claude|codex)"/;
const INLINE_UNION = /"claude-code" \| "codex"|"codex" \| "claude-code"/;
const CONVERT_TO_VENDOR = /=== "claude-code" \? "claude"|=== "codex" \? "codex"/;
const CONVERT_FROM_VENDOR = /=== "claude" \? "claude-code"/;

describe("the Runtime value object", () => {
  it("is exactly the runtimes the daemon registers an adapter for (startup.ts runtimeAdapterMap)", () => {
    const startup = SOURCES.find((file) => file.path === "startup.ts")!.text;
    const line = /const runtimeAdapterMap: Record<string, RuntimeAdapter> = \{([^}]*)\}/.exec(startup.replace(/\n/g, " "));
    expect(line, "positive control: the registry line is found").not.toBeNull();
    const keys = [...line![1]!.matchAll(/"([a-z-]+)":/g)].map((match) => match[1]!);
    expect(keys.length, "positive control: the registry has its keys").toBeGreaterThanOrEqual(7);
    expect([...RUNTIMES].sort()).toEqual([...keys].sort());
  });

  it("recognizes a runtime only by its one spelling", () => {
    for (const runtime of RUNTIMES) expect(isRuntime(runtime), runtime).toBe(true);
    for (const other of ["claude", "Claude-Code", "claude_code", "gemini", "", " codex", null, undefined, 3]) expect(isRuntime(other), String(other)).toBe(false);
  });

  it("parses the vendor spelling at an edge that takes a vendor's word, and nothing else", () => {
    expect(parseRuntime("claude")).toBe("claude-code");
    expect(parseRuntime("claude-code")).toBe("claude-code");
    expect(parseRuntime("codex")).toBe("codex");
    expect(parseRuntime("pi")).toBe("pi");
    expect(parseRuntime("gemini")).toBeNull();
    expect(parseRuntime(undefined)).toBeNull();
  });

  it("converts a native runtime to its vendor and back, losing nothing", () => {
    expect(NATIVE_RUNTIMES.map((runtime) => vendorOf(runtime))).toEqual(["claude", "codex"]);
    expect(VENDORS.map((vendor) => nativeRuntimeOf(vendor))).toEqual(["claude-code", "codex"]);
    for (const runtime of NATIVE_RUNTIMES) expect(nativeRuntimeOf(vendorOf(runtime))).toBe(runtime);
    for (const vendor of VENDORS) expect(vendorOf(nativeRuntimeOf(vendor))).toBe(vendor);
    expect(new Set(NATIVE_RUNTIMES.map((runtime) => vendorOf(runtime))).size).toBe(NATIVE_RUNTIMES.length);
  });

  it("a vendor is not a runtime: only codex is both, and claude is never a Runtime", () => {
    expect(VENDORS.filter((vendor) => isRuntime(vendor))).toEqual(["codex"]);
    expect(isVendor("claude")).toBe(true);
    expect(isVendor("claude-code")).toBe(false);
    expect(isNativeRuntime("claude")).toBe(false);
    expectTypeOf<ProviderKind>().toEqualTypeOf<Vendor>();
    // the two types overlap on "codex" alone: the equality bug is a type error now, not a silent false
    expectTypeOf<ProviderKind & NativeRuntime>().toEqualTypeOf<"codex">();
    expectTypeOf<ProviderKind>().not.toExtend<NativeRuntime>();
  });

  it("names the program each runtime launches, and none for a runtime with no program of its own", () => {
    expect(RUNTIMES.map((runtime) => [runtime, programOf(runtime)])).toEqual([
      ["claude-code", "claude"], ["codex", "codex"], ["pi", "pi"], ["omp", "omp"], ["pda", null], ["stub", null], ["terminal", null],
    ]);
    expect(Object.keys(RUNTIME_PROGRAMS).sort()).toEqual(["claude-code", "codex", "omp", "pi"]);
  });

  it("the named subsets are subsets of the one set, with the members each use needs", () => {
    for (const subset of [NATIVE_RUNTIMES, RUNNER_RUNTIMES, SKILL_RUNTIMES]) for (const runtime of subset) expect(RUNTIMES).toContain(runtime);
    expect([...NATIVE_RUNTIMES]).toEqual(["claude-code", "codex"]);
    expect([...RUNNER_RUNTIMES]).toEqual(["pi", "omp"]);
    expect([...SKILL_RUNTIMES]).toEqual(["claude-code", "codex", "pi"]);
    expectTypeOf<NativeRuntime>().toEqualTypeOf<"claude-code" | "codex">();
    expectTypeOf<SkillRuntime>().toEqualTypeOf<"claude-code" | "codex" | "pi">();
    expectTypeOf<RuntimeHint>().toEqualTypeOf<Runtime | "unknown">();
    expectTypeOf<NativeRuntime>().toExtend<Runtime>();
  });

  it("a plugin type is a vendor or auto, and reads the same set the manifest and the startup source check", () => {
    expect([...PLUGIN_TYPES]).toEqual(["claude", "codex", "auto"]);
    expect(PLUGIN_TYPES.every((type) => isPluginType(type))).toBe(true);
    expect(isPluginType("claude-code")).toBe(false);
    expectTypeOf<PluginType>().toEqualTypeOf<Vendor | "auto">();
  });
});

// The census that keeps the two spellings from coming back: every source file of the daemon, by a positional predicate.
describe("no second spelling of the runtime outside runtime.ts (workspaces-pocg.5)", () => {
  const OUTSIDE = SOURCES.filter((file) => file.path !== join("domain", "runtime.ts"));
  const hits = (pattern: RegExp) => OUTSIDE.flatMap((file) => file.text.split("\n").flatMap((line, index) => (pattern.test(line) ? [`${file.path}:${index + 1}: ${line.trim().slice(0, 100)}`] : [])));

  it("the population is the daemon's whole source (positive control for every zero below)", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
    expect(OUTSIDE.length).toBe(SOURCES.length - 1);
  });
  it("each predicate matches a sample of the shape it bans, and not a clean line (positive and negative control)", () => {
    const cases: Array<[string, RegExp, string]> = [
      ["alias", ALIAS, 'export type SkillRuntime = "claude-code" | "codex";'],
      ["alias, vendor spelling", ALIAS, 'export type ProviderKind = "claude" | "codex";'],
      ["inline union", INLINE_UNION, "  runtime: \"claude-code\" | \"codex\","],
      ["inline union, reversed", INLINE_UNION, 'x: "codex" | "claude-code"'],
      ["to vendor", CONVERT_TO_VENDOR, 'const a = runtime === "claude-code" ? "claude" : "codex";'],
      ["from vendor", CONVERT_FROM_VENDOR, 'return fg === "claude" ? "claude-code" : "codex";'],
    ];
    for (const [name, pattern, sample] of cases) expect(pattern.test(sample), name).toBe(true);
    const clean = ["export type NativeRuntime = (typeof NATIVE_RUNTIMES)[number];", "const executable = vendorOf(runtime);", 'type Mode = "plan" | "auto";'];
    for (const [name, pattern] of cases) for (const line of clean) expect(pattern.test(line), `${name} on ${line}`).toBe(false);
  });
  it("no type alias is a runtime literal union (the eleven aliases are gone)", () => {
    expect(hits(ALIAS)).toEqual([]);
  });
  it("no source writes the native pair inline as a union (it is NativeRuntime)", () => {
    expect(hits(INLINE_UNION)).toEqual([]);
  });
  it("no source converts between the runtime and vendor spellings by hand (it is vendorOf / nativeRuntimeOf)", () => {
    expect(hits(CONVERT_TO_VENDOR)).toEqual([]);
    expect(hits(CONVERT_FROM_VENDOR)).toEqual([]);
  });
});
