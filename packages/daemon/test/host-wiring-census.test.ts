// workspaces-pocg.2, group 2: the host a domain service runs on reaches it by a `host` dependency that is OPTIONAL (absent: tmux), so a bare daemon and
// the many tests that never name a host keep working. An optional dependency a production site forgets to pass reads as tmux on an hc host, which turns a
// seat the hc core did not answer for into one that is gone (presenceFromProbe). So the sites that build or call these are a census: every one outside a
// test passes a host, and the census counts the sites it found so a wrong pattern cannot read as a clean zero.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");

type Site = { symbol: string; kind: "new" | "call"; minSites: number };
const SITES: Site[] = [
  { symbol: "SessionTransport", kind: "new", minSites: 2 },
  { symbol: "StartupOrchestrator", kind: "new", minSites: 2 },
  { symbol: "NodeLauncher", kind: "new", minSites: 1 },
  { symbol: "RestoreOrchestrator", kind: "new", minSites: 1 },
  { symbol: "RigLifecycleService", kind: "new", minSites: 1 },
  { symbol: "RigSpecPreflight", kind: "new", minSites: 1 },
  { symbol: "SeatHandoverService", kind: "new", minSites: 1 },
  { symbol: "SuccessorSessionLauncher", kind: "new", minSites: 1 },
  { symbol: "SeatSwitchClientService", kind: "new", minSites: 1 },
  { symbol: "SessionReconciler", kind: "new", minSites: 1 },
  { symbol: "SeatIdentityReconciler", kind: "new", minSites: 1 },
  { symbol: "TmuxOptionDefaultsApplier", kind: "new", minSites: 1 },
  { symbol: "attachAgentActivity", kind: "call", minSites: 4 },
  { symbol: "probeSessionActivity", kind: "call", minSites: 3 },
  { symbol: "inventoryOfLiveRigsWithActivity", kind: "call", minSites: 1 },
  { symbol: "classifySessionLiveness", kind: "call", minSites: 2 },
  { symbol: "probePresence", kind: "call", minSites: 7 },
];

/** Sites that forward a host they were handed in a bag the census cannot read: file:symbol → why it is not a miss. */
const FORWARDS: Record<string, string> = {
  "domain/seat-lost-health.ts:attachAgentActivity": "spreads the caller's enrichment, whose type (ActivityEnrichment) carries `host`; its only callers are the inventoryOfLiveRigsWithActivity sites censused here",
};

const HOSTED = /\bhost\b|hostEnvironment|createNodeHostEnvironment|\bTMUX_HOST\b/;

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
    it(`${site.kind === "new" ? "new " : ""}${site.symbol}: every production site passes a host`, () => {
      const found = findSites(site.symbol, site.kind);
      expect(found.length, `positive control: the census found only ${found.length} site(s) of ${site.symbol}`).toBeGreaterThanOrEqual(site.minSites);
      const missing = found
        .filter((f) => !FORWARDS[`${f.file}:${site.symbol}`])
        .filter((f) => !HOSTED.test(f.args))
        .map((f) => `${f.file}:${f.line}`);
      expect(missing, `${site.symbol} is built or called without a host, so an hc host would read as tmux`).toEqual([]);
    });
  }

  it("each forwarding exemption names a site that exists", () => {
    for (const key of Object.keys(FORWARDS)) {
      const [file, symbol] = key.split(":") as [string, string];
      const site = SITES.find((s) => s.symbol === symbol);
      expect(site, `${key} names a symbol the census does not cover`).toBeDefined();
      expect(findSites(symbol, site?.kind ?? "call").some((f) => f.file === file), `${key} no longer exists: delete the exemption`).toBe(true);
    }
  });
});
