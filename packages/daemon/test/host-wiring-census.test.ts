// workspaces-pocg.2, group 2: the host a domain service runs on reaches it by a `host` dependency that is OPTIONAL (absent: tmux), so a bare daemon and
// the many tests that never name a host keep working. An optional dependency a production site forgets to pass reads as tmux on an hc host, which turns a
// seat the hc core did not answer for into one that is gone (presenceFromProbe). So the sites that build or call these are a census: every one outside a
// test passes a host, and the census counts the sites it found so a wrong pattern cannot read as a clean zero.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");

/** `arg`: which argument carries the host; `how`: `key` = a `host` property at the top level of that object literal, `positional` = that argument is a host expression (not absent, not `undefined`). */
interface Site { symbol: string; kind: "new" | "call"; minSites: number; arg: number; how: "key" | "positional"; capabilityKey?: "terminalOptions" }
const SITES: Site[] = [
  { symbol: "composeSessionTransport", kind: "call", minSites: 2, arg: 1, how: "key" },
  { symbol: "SessionTransport", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "StartupOrchestrator", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "composeStartupOrchestrator", kind: "call", minSites: 2, arg: 1, how: "key" },
  { symbol: "composeNodeLauncher", kind: "call", minSites: 1, arg: 1, how: "key" },
  { symbol: "NodeLauncher", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "RestoreOrchestrator", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "composeRestoreOrchestrator", kind: "call", minSites: 1, arg: 0, how: "key" },
  { symbol: "composeRigLifecycleService", kind: "call", minSites: 1, arg: 1, how: "key" },
  { symbol: "RigLifecycleService", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "RigSpecPreflight", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "SeatHandoverService", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "SuccessorSessionLauncher", kind: "new", minSites: 1, arg: 2, how: "key" },
  { symbol: "SeatSwitchClientService", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "composeSessionReconciler", kind: "call", minSites: 1, arg: 1, how: "key" },
  { symbol: "SessionReconciler", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "SeatIdentityReconciler", kind: "new", minSites: 1, arg: 0, how: "key" },
  { symbol: "TmuxOptionDefaultsApplier", kind: "new", minSites: 1, arg: 0, how: "key", capabilityKey: "terminalOptions" },
  { symbol: "attachAgentActivity", kind: "call", minSites: 4, arg: 1, how: "key" },
  { symbol: "probeSessionActivity", kind: "call", minSites: 3, arg: 0, how: "key" },
  { symbol: "inventoryOfLiveRigsWithActivity", kind: "call", minSites: 1, arg: 2, how: "key" },
  { symbol: "classifySessionLiveness", kind: "call", minSites: 2, arg: 1, how: "positional" },
  { symbol: "probePresence", kind: "call", minSites: 7, arg: 1, how: "positional" },
];

/** Sites that forward a host they were handed in a bag the census cannot read: file:symbol → why it is not a miss. */
const FORWARDS: Record<string, string> = {
  "domain/seat-lost-health.ts:attachAgentActivity": "spreads the caller's enrichment, whose type (ActivityEnrichment) carries `host`; its only callers are the inventoryOfLiveRigsWithActivity sites censused here",
};

/** The text with comments and string literals blanked (same length), so a `host` in prose or a string is never read as code. */
function code(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === "/" && text[i + 1] === "/") { const e = text.indexOf("\n", i); const stop = e < 0 ? text.length : e; out += " ".repeat(stop - i); i = stop - 1; continue; }
    if (ch === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); const stop = e < 0 ? text.length : e + 2; out += " ".repeat(stop - i); i = stop - 1; continue; }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) { if (text[j] === "\\") j++; j++; }
      out += ch + " ".repeat(Math.max(0, j - i - 1)) + ch; i = j; continue;
    }
    out += ch;
  }
  return out;
}

/** The top-level arguments of a call, split on commas that sit at depth 0 of ( [ {. */
function splitArguments(args: string): string[] {
  const src = code(args);
  const parts: string[] = []; let depth = 0; let start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) { parts.push(args.slice(start, i)); start = i + 1; }
  }
  parts.push(args.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/** Whether an object literal has `host` as a property of its own (host: x, or the shorthand `host`), not inside a nested object, a comment or a string. */
function hasHostKey(objectText: string, key: "host" | "terminalOptions"): boolean {
  const src = code(objectText);
  let flat = ""; let depth = 0;
  for (const ch of src) {
    if (ch === "{" || ch === "(" || ch === "[") { depth++; if (depth === 1) { flat += ch; } continue; }
    if (ch === "}" || ch === ")" || ch === "]") { depth--; if (depth === 0) flat += ch; continue; }
    if (depth === 1) flat += ch;
  }
  return new RegExp(`[{,]\\s*${key}\\s*(?::|,|\\})`).test(flat);
}

function carriesHost(site: Site, args: string): boolean {
  const arg = splitArguments(args)[site.arg];
  if (arg === undefined) return false;
  if (site.how === "key") return arg.trimStart().startsWith("{") && hasHostKey(arg, site.capabilityKey ?? "host");
  const e = code(arg).trim();
  return e.length > 0 && e !== "undefined" && e !== "null" && /host/i.test(e);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** The text between the parentheses that open at `open`, balanced, skipping string literals; null when unbalanced. */
function argumentsAt(text: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") { i = text.indexOf("\n", i); if (i < 0) return null; continue; } // a line comment may hold an apostrophe
    if (ch === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i + 2); if (i < 0) return null; i++; continue; }
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}

interface Found { file: string; line: number; args: string }

function findSites(symbol: string, kind: "new" | "call"): Found[] {
  const found: Found[] = [];
  const pattern = kind === "new" ? new RegExp(`\\bnew ${symbol}\\(`, "g") : new RegExp(`(?<!function\\s)(?<!\\.)\\b${symbol}\\(`, "g");
  for (const path of sourceFiles(SRC)) {
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      const lineStart = text.lastIndexOf("\n", index) + 1;
      const before = text.slice(lineStart, index).trimStart();
      if (before.startsWith("//") || before.startsWith("*") || before.startsWith("/*")) continue; // prose about the call, not a call
      if (/(?:export\s+)?(?:async\s+)?function\s*$/.test(text.slice(Math.max(0, index - 40), index))) continue; // the definition
      const args = argumentsAt(text, index + match[0].length - 1);
      found.push({ file: relative(SRC, path), line: text.slice(0, index).split("\n").length, args: args ?? "" });
    }
  }
  return found;
}

describe("the host reaches every production site that builds or calls a host-aware service", () => {
  for (const site of SITES) {
    it(`${site.kind === "new" ? "new " : ""}${site.symbol}: every production site passes its host dependency`, () => {
      const found = findSites(site.symbol, site.kind);
      expect(found.length, `positive control: the census found only ${String(found.length)} site(s) of ${site.symbol}`).toBeGreaterThanOrEqual(site.minSites);
      const missing = found
        .filter((f) => !FORWARDS[`${f.file}:${site.symbol}`])
        .filter((f) => !carriesHost(site, f.args))
        .map((f) => `${f.file}:${String(f.line)}`);
      expect(missing, `${site.symbol} is built or called without its required host dependency`).toEqual([]);
    });
  }

  it("requires the terminal capability at the applier call, not in nested values or comments", () => {
    const site = SITES.find((s) => s.symbol === "TmuxOptionDefaultsApplier");
    expect(site).toBeDefined();
    if (!site) throw new Error("terminal capability site missing");
    expect(carriesHost(site, "{ terminalOptions: { supported: true } }")).toBe(true);
    expect(carriesHost(site, "{ nested: { terminalOptions: true } }")).toBe(false);
    expect(carriesHost(site, "{ /* terminalOptions: true */ host: x }")).toBe(false);
  });

  it("each forwarding exemption names a site that exists", () => {
    for (const key of Object.keys(FORWARDS)) {
      const [file, symbol] = key.split(":") as [string, string];
      const site = SITES.find((s) => s.symbol === symbol);
      expect(site, `${key} names a symbol the census does not cover`).toBeDefined();
      expect(findSites(symbol, site?.kind ?? "call").some((f) => f.file === file), `${key} no longer exists: delete the exemption`).toBe(true);
    }
  });
});
