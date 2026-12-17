// workspaces-pocg.5: the Runtime value object (src/domain/runtime.ts) and the census that keeps its two spellings from coming back.
// build-arch's daemon DDD review (Tier 1, item 2): eleven aliases for one concept in two spellings, so a ProviderKind value ("claude")
// could never equal a NativeRuntime value ("claude-code"). The union is closed; the vendor spelling crosses only through named conversions.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ProviderKind } from "../src/domain/provider/provider-types.js";
import {
  isNativeRuntime, isPluginType, isRetiredRuntime, isRuntime, isVendor, NATIVE_RUNTIMES, nativeRuntimeOf, parseRuntime, PLUGIN_TYPES, pluginTypeExcludes, programOf, programOfNative, RUNNER_RUNTIMES,
  RUNTIME_PROGRAMS, RUNTIMES, SKILL_RUNTIMES, vendorForWake, vendorOf, VENDORS,
  type NativeRuntime, type PluginType, type Runtime, type RuntimeHint, type SkillRuntime, type Vendor,
} from "../src/domain/runtime.js";
import { must } from "./helpers/must.js";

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
// verify-qa2's F1: a runtime literal and the vendor/program spelling written on one line, a legacy fallback to "claude" after a native
// check, and the Claude program compared by name: each is a conversion that bypasses runtime.ts, whatever its shape
const BOTH_SPELLINGS = /"claude-code"/;
const PAIRED_CODEX = /=== "codex"/;
const WAKE_FALLBACK = /isNativeRuntime\(/;
const PROGRAM_COMPARE = /executableName\([^)]*\) === "claude"|commandBasenameIs\("claude"\)|paneCommand === "claude"|\.includes\("(claude|codex)"\)/;

describe("the Runtime value object", () => {
  it("is exactly the runtimes the daemon registers an adapter for (startup.ts runtimeAdapterMap)", () => {
    const startup = must(SOURCES.find((file) => file.path === "startup.ts")).text;
    const line = /const runtimeAdapterMap: Record<string, RuntimeAdapter> = \{([^}]*)\}/.exec(startup.replace(/\n/g, " "));
    expect(line, "positive control: the registry line is found").not.toBeNull();
    const keys = [...must(must(line)[1]).matchAll(/"([a-z-]+)":/g)].map((match) => must(match[1]));
    expect(keys.length, "positive control: the registry has its keys").toBeGreaterThanOrEqual(5);
    expect([...RUNTIMES].sort()).toEqual([...keys].sort());
  });

  it("recognizes a runtime only by its one spelling", () => {
    for (const runtime of RUNTIMES) expect(isRuntime(runtime), runtime).toBe(true);
    for (const other of ["claude", "Claude-Code", "claude_code", "gemini", "", " codex", null, undefined, 3]) expect(isRuntime(other), String(other)).toBe(false);
  });

  it("identifies the retired runtimes without reclassifying other stored values", () => {
    expect(isRetiredRuntime("pda")).toBe(true);
    expect(isRetiredRuntime("omp")).toBe(true);
    for (const other of ["builtin:terminal", "terminal", "unknown", null]) expect(isRetiredRuntime(other)).toBe(false);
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

  it("a native runtime's program and the wake vendor are named policies, not literals at the call", () => {
    expect(NATIVE_RUNTIMES.map((runtime) => programOfNative(runtime))).toEqual(["claude", "codex"]);
    expect(NATIVE_RUNTIMES.map((runtime) => programOf(runtime))).toEqual(NATIVE_RUNTIMES.map((runtime) => programOfNative(runtime)));
    expect(["claude-code", "codex"].map((runtime) => vendorForWake(runtime))).toEqual(["claude", "codex"]);
    // the legacy default: a seat whose runtime is not native, or not recorded, is woken as a Claude seat
    for (const other of ["pi", "omp", "pda", "stub", "terminal", "claude", "gemini", null, undefined, 7]) expect(vendorForWake(other), String(other)).toBe("claude");
  });

  it("a plugin type for the other vendor's CLI excludes the resource, pinned against the expression it replaced", () => {
    const old = (pluginType: unknown, runtime: unknown) => (pluginType === "codex" && runtime === "claude-code") || (pluginType === "claude" && runtime === "codex");
    for (const pluginType of ["claude", "codex", "auto", undefined, null, "gemini", "claude-code"]) {
      for (const runtime of [...RUNTIMES, undefined, null, "claude", "gemini"]) expect(pluginTypeExcludes(pluginType, runtime), `${String(pluginType)} on ${String(runtime)}`).toBe(old(pluginType, runtime));
    }
    expect(pluginTypeExcludes("codex", "claude-code")).toBe(true);
    expect(pluginTypeExcludes("claude", "claude-code")).toBe(false);
    expect(pluginTypeExcludes("auto", "codex")).toBe(false);
  });

  it("names the program each runtime launches, and none for a runtime with no program of its own", () => {
    expect(RUNTIMES.map((runtime) => [runtime, programOf(runtime)])).toEqual([
      ["claude-code", "claude"], ["codex", "codex"], ["pi", "pi"], ["agy", "agy"], ["stub", null], ["terminal", null],
    ]);
    expect(Object.keys(RUNTIME_PROGRAMS).sort()).toEqual(["agy", "claude-code", "codex", "pi"]);
  });

  it("the named subsets are subsets of the one set, with the members each use needs", () => {
    for (const subset of [NATIVE_RUNTIMES, RUNNER_RUNTIMES, SKILL_RUNTIMES]) for (const runtime of subset) expect(RUNTIMES).toContain(runtime);
    expect([...NATIVE_RUNTIMES]).toEqual(["claude-code", "codex"]);
    expect([...RUNNER_RUNTIMES]).toEqual(["pi"]);
    expect([...SKILL_RUNTIMES]).toEqual(["claude-code", "codex", "pi", "agy"]);
    expectTypeOf<NativeRuntime>().toEqualTypeOf<"claude-code" | "codex">();
    expectTypeOf<SkillRuntime>().toEqualTypeOf<"claude-code" | "codex" | "pi" | "agy">();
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
  const hits = (pattern: RegExp) => OUTSIDE.flatMap((file) => file.text.split("\n").flatMap((line, index) => (pattern.test(line) ? [`${file.path}:${String(index + 1)}: ${line.trim().slice(0, 100)}`] : [])));

  it("the population is the daemon's whole source (positive control for every zero below)", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
    expect(OUTSIDE.length).toBe(SOURCES.length - 1);
  });
  it("each predicate matches a sample of the shape it bans, and not a clean line (positive and negative control)", () => {
    const cases: [string, RegExp, string][] = [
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
  const lineHas = (...patterns: RegExp[]) => (line: string) => patterns.every((pattern) => pattern.test(line));
  const hitsWhere = (test: (line: string) => boolean) => OUTSIDE.flatMap((file) => file.text.split("\n").flatMap((line, index) => (test(line) ? [`${file.path}:${String(index + 1)}: ${line.trim().slice(0, 110)}`] : [])));
  it("no line writes the runtime spelling and the vendor spelling together (the shape verify-qa2 found at four sites)", () => {
    // a runtime literal ("claude-code") and the vendor spelling ("claude" in quotes, not part of "claude-code") on one line
    const bothSpellings = lineHas(BOTH_SPELLINGS, /"claude"/);
    expect(hitsWhere(bothSpellings)).toEqual([]);
    // the Codex runtime tested on a line that also names the Claude program
    expect(hitsWhere(lineHas(PAIRED_CODEX, /"claude"/))).toEqual([]);
  });
  it("no line falls back to a literal vendor after a native-runtime check (a named policy: vendorForWake)", () => {
    expect(hitsWhere(lineHas(WAKE_FALLBACK, /: "claude"|\?\? "claude"/))).toEqual([]);
  });
  it("no source compares a process name to the program of a runtime as a literal (it is programOfNative)", () => {
    expect(hitsWhere((line) => PROGRAM_COMPARE.test(line) && /"claude"|"codex"/.test(line))).toEqual([]);
  });
  // CoS ruling on verify-qa2's F1: ANY use of the vendor spelling ("claude") outside runtime.ts is either named here with its reason or it fails.
  // Every site left is a typed value: a provider id (ProviderKind = Vendor), a plugin type (PluginType = Vendor | "auto"), or a vendor key of a
  // file format; none converts a Runtime. A new site, in any form, fails this row until it is pinned with a reason (or routed through runtime.ts).
  const TYPED_VENDOR_SITES: Record<string, { lines: number; why: string }> = {
    "adapters/claude-code-adapter.ts": { lines: 1, why: "pluginType === \"claude\": a typed PluginType compared (the explicit override)" },
    "adapters/codex-runtime-adapter.ts": { lines: 1, why: "pluginType === \"claude\": a typed PluginType compared (the explicit override)" },
    "adapters/vendored-plugin-folders.ts": { lines: 1, why: "the manifest directory of each vendor's plugin format: a file-format table keyed by vendor" },
    "domain/permission-drift-observer.ts": { lines: 1, why: "execFile(\"claude\", [\"--help\"]): the Claude program probe; the OF-250/252 spawn census and the remote-control enumeration guard pin this site by its literal" },
    "domain/plugin-discovery-service.ts": { lines: 3, why: "Vendor values built while reading a Claude plugin manifest: typed PluginRuntime" },
    "domain/provider/claude-usage-windows.ts": { lines: 3, why: "provider: \"claude\" on the Claude usage signals: a typed ProviderKind" },
    "domain/provider/host-usage-rollup.ts": { lines: 2, why: "a typed ProviderKind compared and set in the usage rollup" },
    "domain/provider/provider-collect.ts": { lines: 2, why: "a typed ProviderKind compared when collecting signals" },
    "domain/provider/provider-policy.ts": { lines: 1, why: "targetProvider === \"claude\": a typed ProviderKind compared" },
    "domain/provider/provider-seat-accounts.ts": { lines: 1, why: "row.provider !== \"claude\": a typed ProviderKind compared" },
    "domain/provider/provider-service-impl.ts": { lines: 1, why: "provider === \"claude\": a typed ProviderKind compared" },
    "domain/provider/provider-signals.ts": { lines: 5, why: "a typed ProviderKind set and compared when pooling signals" },
    "domain/system-world.ts": { lines: 3, why: "the world file's profiles keys, claude and codex (the allowed-key list and the lookup): a file format keyed by vendor" },
  };
  // The hits are read from the TypeScript AST, never from a quote-shaped regex (verify-qa2, third review: a single-quoted or a template literal
  // passed a "claude" regex). Every string value is looked at: StringLiteral, NoSubstitutionTemplateLiteral, and the head, middle and tail of a
  // template; comments are not nodes, so they never match. A value is the vendor spelling when it is exactly claude, or a template part holds claude
  // as the whole of one chunk of a template (`claude${x}`, `${a}claude${b}`); prose and command lines that merely mention the program in a longer
  // template chunk ("claude --resume", "no claude process") are messages, not values compared or returned, and the spawn censuses pin the commands.
  interface VendorHit { file: string; line: number; form: string; text: string }
  const vendorFormOf = (node: ts.Node): string => {
    const parent = node.parent;
    if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(parent.operatorToken.kind)) return "compared";
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && ["includes", "has"].includes(parent.expression.name.text)) return "compared";
    if (ts.isCaseClause(parent)) return "compared";
    if (ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isVariableDeclaration(parent)) return "property value";
    if (ts.isArrayLiteralExpression(parent)) return "table or list member";
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return "pushed or passed";
    if (ts.isElementAccessExpression(parent)) return "property key";
    if (ts.isReturnStatement(parent) || ts.isConditionalExpression(parent) || ts.isArrowFunction(parent)) return "returned";
    if (ts.isTemplateSpan(parent) || ts.isTemplateExpression(parent)) return "template";
    return "other";
  };
  const vendorHitsIn = (path: string, text: string): VendorHit[] => {
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const found: VendorHit[] = [];
    const visit = (node: ts.Node): void => {
      const isTemplatePart = ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
      const isValue = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
      if ((isValue && node.text === "claude") || (isTemplatePart && node.text === "claude")) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
        found.push({ file: path, line: line + 1, form: isTemplatePart ? "template" : vendorFormOf(node), text: must(text.split("\n")[line]).trim() });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  };
  const claudeHits = () => OUTSIDE.flatMap((file) => vendorHitsIn(file.path, file.text));
  it("the vendor spelling \"claude\" outside runtime.ts is only at the pinned typed sites (any string form, read from the AST; a new site fails until it is pinned or routed)", () => {
    const counts: Record<string, number> = {};
    for (const hit of claudeHits()) counts[hit.file] = (counts[hit.file] ?? 0) + 1;
    expect(counts).toEqual(Object.fromEntries(Object.entries(TYPED_VENDOR_SITES).map(([file, site]) => [file, site.lines])));
    expect(Object.values(TYPED_VENDOR_SITES).every((site) => site.why.length > 30), "each pinned site says why it is typed").toBe(true);
  });
  it("every site found is one of the known forms (positive control per form; nothing is left unclassified)", () => {
    const KNOWN = ["compared", "property value", "table or list member", "pushed or passed", "property key"];
    const sample: Record<string, string> = {
      "compared": 'if (provider === "claude") {}', "property value": 'const a = { provider: "claude" };',
      "table or list member": 'const MANIFESTS = [["claude", ".claude-plugin/plugin.json"]];', "pushed or passed": 'if (hasClaude) runtimes.push("claude");', "property key": 'const x = profiles["claude"];',
    };
    for (const form of KNOWN) expect(vendorHitsIn("sample.ts", must(sample[form])).map((hit) => hit.form), `the ${form} form is found in its sample`).toEqual([form]);
    const unclassified = claudeHits().filter((hit) => !KNOWN.includes(hit.form));
    expect(unclassified, "a use of the spelling in a form this census does not know").toEqual([]);
    const seen = new Set(claudeHits().map((hit) => hit.form));
    expect([...seen].sort(), "each form the census claims is one it actually finds").toEqual([...KNOWN].sort());
  });
  it("every string form of the spelling is found, and nothing that only looks like it (controls: single quote, double quote, template, and the clean cases)", () => {
    const forms: [string, string][] = [
      ["double quoted", 'export const a = "claude";'], ["single quoted", "export const a = 'claude';"], ["template, no substitution", "export const a = `claude`;"],
      ["template head", "export const a = `claude${x}`;"], ["template tail", "export const a = `${x}claude`;"], ["template middle", "export const a = `${x}claude${y}`;"],
      ["returned, single quoted", "export function f() { return 'claude'; }"], ["compared, single quoted", "export const g = (v: string) => v === 'claude';"],
    ];
    for (const [name, text] of forms) expect(vendorHitsIn("control.ts", text).length, name).toBeGreaterThan(0);
    const clean: [string, string][] = [
      ["the runtime spelling", 'export const a = "claude-code";'], ["a comment", '// "claude" and \'claude\' here\nexport const a = 1;'], ["a block comment", "/* `claude` */ export const a = 1;"],
      ["a longer string", 'export const a = "claude --help";'], ["prose in a template", "export const a = `no claude process under ${x}`;"], ["a command line in a template", "export const a = `${p}claude --resume ${t}`;"], ["a path", "export const a = `${home}/.claude/settings.json`;"], ["an identifier", "export const claude = 1;"],
    ];
    for (const [name, text] of clean) expect(vendorHitsIn("control.ts", text), name).toEqual([]);
  });
  it("each of those predicates matches the shapes verify-qa2 named, and not the clean forms (positive and negative control)", () => {
    const wake = lineHas(WAKE_FALLBACK, /: "claude"|\?\? "claude"/);
    expect(wake('const runtime: Vendor = isNativeRuntime(row.runtime) ? vendorOf(row.runtime) : "claude";')).toBe(true);
    expect(lineHas(BOTH_SPELLINGS, /"claude"/)('        "claude-code": ["claude", "node"],')).toBe(true);
    expect(lineHas(PAIRED_CODEX, /"claude"/)('  if (expectedRuntime === "codex" && cmd.includes("claude")) return "mismatch";')).toBe(true);
    expect(PROGRAM_COMPARE.test('  return runtime === "codex" ? names.includes("codex") : names.includes("claude");')).toBe(true);
    expect(PROGRAM_COMPARE.test('  if (executableName(token) === "claude") return true;')).toBe(true);
    for (const clean of ['const runtime: Vendor = vendorForWake(row.runtime);', '        "claude-code": [programOfNative("claude-code"), "node"],', '  if (names.includes(programOfNative(runtime))) return true;', '  if (executableName(token) === programOfNative("claude-code")) return true;']) {
      expect(wake(clean) || lineHas(BOTH_SPELLINGS, /"claude"/)(clean) || lineHas(PAIRED_CODEX, /"claude"/)(clean) || PROGRAM_COMPARE.test(clean) && /"claude"|"codex"/.test(clean), clean).toBe(false);
    }
  });
});
