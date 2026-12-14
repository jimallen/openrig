import { must } from "./helpers/must.js";
// workspaces-egy6.1.1 slice 2b: every place the daemon names the hosts registry file or hands a registry reader its path. The reader keeps no default, so each caller names the
// file, and a caller that named another one would read or write a registry the operator never edited. Three positional predicates over src, each with its population printed and
// a positive control: (A) every string literal that holds "hosts.yaml" is exactly that name, in a known context; (B) every loadHostRegistry / addHostEntry call passes a path
// of a known form; (C) every `hostRegistryPath:` binding outside the domain is one of the two forms. The census stands where no behaviour test reads the file (a route's
// default loader, the stuck-sweep scheduler, the review probe).

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)).replace(/(^|[^:])\/\/[^\n]*/g, (m, p: string) => p + " ".repeat(m.length - p.length));
}

/** The text between the open paren (at `start`, the char after it) and its match, split at top-level commas. */
function callArguments(text: string, start: number): string[] {
  const args: string[] = [];
  let depth = 1; let cur = ""; let quote: string | null = null;
  for (let i = start; i < text.length && depth > 0; i++) {
    const c = text.charAt(i);
    if (quote) { cur += c; if (c === "\\") { cur += text[++i] ?? ""; } else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; cur += c; continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") { depth--; if (depth === 0) break; }
    if (c === "," && depth === 1) { args.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

const HOME_FILE = 'getDefaultOpenRigPath("hosts.yaml")';
/** The path forms a caller may hand a registry reader: the file under the instance's home (adapter side), the host's answer (composition root), or a path the caller already holds. */
const ALLOWED_PATH = new Set([
  HOME_FILE, "hostRegistryPath(hostEnvironment)", "hostRegistryPath()", "deps.hostRegistryPath()", "this.deps.hostRegistryPath()", "this.hostRegistryPath()",
  "registryPath", "path", "hostPath", `this.paths.registry ?? ${HOME_FILE}`,
]);
/** The `hostRegistryPath:` binding values outside the domain. */
const ALLOWED_BINDING = new Set([HOME_FILE, "hostRegistryPath(hostEnvironment)"]);

export function literalViolations(rel: string, text: string): string[] {
  const out: string[] = [];
  for (const m of withoutComments(text).matchAll(/(["'`])([^"'`\n]*hosts?\.ya?ml[^"'`\n]*)\1/g)) {
    const text = must(m[2]);
    if (/\s/.test(text)) continue; // prose (a message that names the file), not a path
    if (text === ".hosts.yaml.tmp-${String(process.pid)}") continue; // the writer's temp file beside the registry
    if (text !== "hosts.yaml") out.push(`${rel}: literal ${m[0]} is not exactly "hosts.yaml"`);
  }
  return out;
}

export function callViolations(rel: string, text: string): string[] {
  const code = withoutComments(text);
  const out: string[] = [];
  for (const [name, index] of [["loadHostRegistry", 1], ["addHostEntry", 2]] as const) {
    for (const m of code.matchAll(new RegExp(`(?<!function )(?<![.\\w])${name}\\(`, "g"))) {
      const args = callArguments(code, (m.index ?? 0) + m[0].length);
      const path = args[index];
      if (path === undefined || !ALLOWED_PATH.has(path)) out.push(`${rel}: ${name}(…) path argument ${JSON.stringify(path ?? null)}`);
    }
  }
  return out;
}

export function bindingViolations(rel: string, text: string): string[] {
  const out: string[] = [];
  for (const m of withoutComments(text).matchAll(/\bhostRegistryPath:\s*(?:\(\)\s*=>\s*)?([^,}\n;]+)/g)) {
    const value = must(m[1]).trim();
    if (value.startsWith("string")) continue; // a dependency's type, not a binding
    if (!ALLOWED_BINDING.has(value)) out.push(`${rel}: hostRegistryPath bound to ${JSON.stringify(value)}`);
  }
  return out;
}

describe("every place that names the hosts registry file names the instance's (workspaces-egy6.1.1 slice 2b)", () => {
  const files = sourceFiles(SRC).map((f) => ({ rel: relative(SRC, f), text: readFileSync(f, "utf8") }));
  // Reading the domain too: the registry's own reader and writer are definitions (no call to read), and the domain holds no literal of its own beyond the reader's.
  const consumers = files.filter((f) => !f.rel.startsWith("domain/"));

  it("population: the census read the source tree and found the known sites", () => {
    expect(files.length, `src files scanned: ${String(files.length)}`).toBeGreaterThan(500);
    const literals = files.flatMap((f) => [...withoutComments(f.text).matchAll(/(["'`])[^"'`\n]*hosts?\.ya?ml[^"'`\n]*\1/g)]);
    expect(literals.length, `hosts.yaml literals: ${String(literals.length)}`).toBeGreaterThanOrEqual(16);
    const calls = files.flatMap((f) => [...withoutComments(f.text).matchAll(/(?<!function )(?<![.\w])(loadHostRegistry|addHostEntry)\(/g)]);
    expect(calls.length, `registry reader calls: ${String(calls.length)}`).toBeGreaterThanOrEqual(16);
    const bindings = consumers.flatMap((f) => [...withoutComments(f.text).matchAll(/\bhostRegistryPath:\s*(?:\(\)\s*=>\s*)?[^,}\n;]+/g)]);
    expect(bindings.length, `hostRegistryPath bindings outside the domain: ${String(bindings.length)}`).toBeGreaterThanOrEqual(3);
  });

  it("every literal that holds hosts.yaml is exactly that name", () => {
    expect(files.flatMap((f) => literalViolations(f.rel, f.text))).toEqual([]);
  });

  it("every registry read or write passes a path of a known form", () => {
    expect(files.flatMap((f) => callViolations(f.rel, f.text))).toEqual([]);
  });

  it("every hostRegistryPath binding outside the domain is the instance's file", () => {
    expect(consumers.flatMap((f) => bindingViolations(f.rel, f.text))).toEqual([]);
  });

  it("positive controls: each predicate fires on a wrong form and stays quiet on the right one", () => {
    expect(literalViolations("x.ts", 'const p = "/nonexistent/hosts.yaml";')).toHaveLength(1);
    expect(literalViolations("x.ts", 'const p = getDefaultOpenRigPath("host.yaml");')).toHaveLength(1);
    expect(literalViolations("x.ts", 'const p = getDefaultOpenRigPath("hosts.yml");')).toHaveLength(1);
    expect(literalViolations("x.ts", 'const p = getDefaultOpenRigPath("hosts.yaml"); // "/other/hosts.yaml"')).toEqual([]);
    expect(literalViolations("x.ts", 'const why = "no hosts.yaml: this host only"; const t = `.hosts.yaml.tmp-${String(process.pid)}`;')).toEqual([]);
    expect(literalViolations("x.ts", "const t = `/elsewhere/.hosts.yaml.tmp-${String(process.pid)}`;")).toHaveLength(1);
    expect(callViolations("x.ts", 'loadHostRegistry(nodeCredentialFileReader, "/nonexistent/hosts.yaml");')).toHaveLength(1);
    expect(callViolations("x.ts", "loadHostRegistry(nodeCredentialFileReader);")).toHaveLength(1);
    expect(callViolations("x.ts", 'addHostEntry(nodeCredentialFileReader, { id: "a", transport: "ssh" }, "/x");')).toHaveLength(1);
    expect(callViolations("x.ts", `loadHostRegistry(nodeCredentialFileReader, ${HOME_FILE}); addHostEntry(nodeCredentialFileReader, { id: "a", transport: "ssh" }, hostRegistryPath(hostEnvironment));`)).toEqual([]);
    expect(callViolations("x.ts", "export function loadHostRegistry(credentialFiles: C, path: string): R {}")).toEqual([]);
    expect(bindingViolations("x.ts", 'new FarDaemons({ hostRegistryPath: () => "/x/hosts.yaml" })')).toHaveLength(1);
    expect(bindingViolations("x.ts", "new FarDaemons({ hostRegistryPath: () => hostRegistryPath(hostEnvironment), a: 1 })")).toEqual([]);
    expect(bindingViolations("x.ts", "interface D { hostRegistryPath: () => string; }")).toEqual([]);
  });
});
