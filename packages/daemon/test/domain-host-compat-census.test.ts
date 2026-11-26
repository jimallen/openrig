// workspaces-egy6.1.1 (egy6.1 S7): the domain asks for host facts (the OpenRig home, a path under it, the shared-docs root) through its HostEnvironment port,
// never by importing openrig-compat, whose helpers read process.env and the file system on the domain's behalf. This census fails when any file under
// src/domain imports that module again, statically or by import(). The predicate is positional (every import specifier whose last segment is
// openrig-compat, in every domain file), not a list of the files that did, so a new importer is caught without a table edit. The population total is
// asserted, so a wrong directory or a wrong pattern cannot read as a clean zero.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");
const DOMAIN = join(SRC, "domain");

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** The text with comments blanked (same length), so a mention of the module in prose is not read as an import. Strings are kept: a specifier is one. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)).replace(/(^|[^:])\/\/[^\n]*/g, (m, p: string) => p + " ".repeat(m.length - p.length));
}

/** Every module specifier a file names: `from "x"`, a bare `import "x"`, `import("x")` and `require("x")`. */
function specifiers(text: string): string[] {
  const code = withoutComments(text);
  const found: string[] = [];
  const patterns = [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g];
  for (const re of patterns) for (const m of code.matchAll(re)) found.push(m[1] as string);
  return found;
}

function namesOpenrigCompat(specifier: string): boolean {
  const last = specifier.split("/").pop() ?? "";
  return last === "openrig-compat" || last === "openrig-compat.js" || last === "openrig-compat.ts";
}

describe("no domain file imports openrig-compat (workspaces-egy6.1.1)", () => {
  const files = tsFiles(DOMAIN);

  it("counts the population it filtered, so a clean zero is not a wrong filter", () => {
    // 200+ domain files at the base; the floor is far below it and far above an empty or mistaken directory.
    expect(files.length, `src/domain files scanned: ${files.length}`).toBeGreaterThan(150);
  });

  it("positive control: the predicate finds the import in a file outside the domain that is known to have it", () => {
    const outside = readFileSync(join(SRC, "routes", "hosts.ts"), "utf8");
    expect(specifiers(outside).some(namesOpenrigCompat)).toBe(true);
    expect(specifiers('import { x } from "../../openrig-compat.js";\nconst m = await import("../openrig-compat.js");').filter(namesOpenrigCompat)).toHaveLength(2);
    expect(specifiers('// import { x } from "../openrig-compat.js";\n/* from "./openrig-compat.js" */').filter(namesOpenrigCompat)).toHaveLength(0);
  });

  // Slice 2 (the path helpers) removes these; until then the list may only shrink. A file that is not here and imports the module fails the row below, and
  // a file listed here that no longer imports it fails the row after, so the list cannot go stale.
  const PENDING_SLICE_2 = [
    "domain/bundle/bundle-content-routing.ts",
    "domain/bundle/bundle-source-resolver.ts",
    "domain/hosts/hosts-registry-reader.ts",
    "domain/recorded-spec-source-judge.ts",
    "domain/restore-check-service.ts",
    "domain/terminal/terminal-views-store.ts",
    "domain/transcript-store.ts",
    "domain/user-settings/settings-store.ts",
  ];
  const importers = files.filter((f) => specifiers(readFileSync(f, "utf8")).some(namesOpenrigCompat)).map((f) => relative(SRC, f)).sort();

  it("no src/domain file outside the pending slice imports openrig-compat", () => {
    const unexpected = importers.filter((f) => !PENDING_SLICE_2.includes(f));
    expect(unexpected, `${importers.length} of ${files.length} src/domain files import openrig-compat; ${PENDING_SLICE_2.length} are pending`).toEqual([]);
  });

  it("every pending file still imports it (the list shrinks as slices land)", () => {
    expect(PENDING_SLICE_2.filter((f) => !importers.includes(f))).toEqual([]);
  });
});

// The domain's registry loader is an OPTIONAL dependency (absent: nobody is registered, noHumanRegistry), so a production site that forgets to pass the
// real one reads as "no humans" and refuses every external address. These are the production sites that build the services; each passes the instance's own loader, checked by its value (a key bound to noHumanRegistry or another home fails). The
// census counts the sites it found so a wrong pattern cannot read as a clean zero.
describe("production sites hand the domain the instance's human registry (workspaces-egy6.1.1)", () => {
  // `value` is the expression the key must be bound to at that site: the loader of the instance's own home, never noHumanRegistry or another home.
  const OWN_HOME_LOADER = /loadHumanRegistry:\s*\(\)\s*=>\s*loadHumanRegistry\(getOpenRigHome\(\)\)/;
  const SITES: Array<{ file: string; call: RegExp; key: string; value: RegExp }> = [
    { file: "startup.ts", call: /new QueueRepository\(/g, key: "loadHumanRegistry", value: OWN_HOME_LOADER },
    { file: "startup.ts", call: /new MissionControlReadLayer\(/g, key: "loadHumanRegistry", value: OWN_HOME_LOADER },
    { file: "startup.ts", call: /new WorkflowRuntime\(/g, key: "humanFallbackSeat",
      value: /humanFallbackSeat:\s*\(\)\s*=>\s*resolveWorkflowHumanDestination\(openSettingsStore\(\),\s*\(\)\s*=>\s*loadHumanRegistry\(getOpenRigHome\(\)\)\)/ },
    // The stuck-exception ensurer is the second consumer of the same fallback seat (not a WorkflowRuntime construction, so the row above never saw it).
    { file: "startup.ts", call: /makeEnsureStuckExceptionItem\(\{/g, key: "humanFallbackSeat",
      value: /humanFallbackSeat:\s*\(\)\s*=>\s*resolveWorkflowHumanDestination\(openSettingsStore\(\),\s*\(\)\s*=>\s*loadHumanRegistry\(getOpenRigHome\(\)\)\)/ },
    { file: "index.ts", call: /runWakeLadderTick\(\{/g, key: "loadHumanRegistry", value: OWN_HOME_LOADER },
    { file: "routes/gateway.ts", call: /makeQueuePorts\(/g, key: "loadHumanRegistry", value: /loadHumanRegistry:\s*\(\)\s*=>\s*registry\b/ },
    { file: "domain/policies/delivery-digest-flush.ts", call: /makeQueuePorts\(/g, key: "loadHumanRegistry", value: /loadHumanRegistry:\s*\(\)\s*=>\s*reg\b/ },
    { file: "domain/gateway/slack/slack-subsystem.ts", call: /makeQueuePorts\(/g, key: "loadHumanRegistry",
      value: /loadHumanRegistry:\s*\(\)\s*=>\s*registrySurface\.loadHumanRegistry\(opts\.home\)/ },
  ];

  /** The text of the call that starts at `start` (the char after its open paren), to the matching close paren; comments and strings are not blanked, a key in one would not be a wiring. */
  function callText(text: string, start: number): string {
    let depth = 1; let i = start;
    for (; i < text.length && depth > 0; i++) { if (text[i] === "(") depth++; else if (text[i] === ")") depth--; }
    return text.slice(start, i);
  }

  it("each site passes the loader (and the census found every site)", () => {
    let found = 0;
    const missing: string[] = [];
    for (const site of SITES) {
      const text = withoutComments(readFileSync(join(SRC, site.file), "utf8"));
      const matches = [...text.matchAll(site.call)];
      expect(matches.length, `${site.file}: ${site.call} found no site`).toBeGreaterThan(0);
      for (const m of matches) {
        found++;
        const body = callText(text, (m.index ?? 0) + m[0].length);
        if (!body.includes(site.key)) missing.push(`${site.file}: ${m[0]} lacks ${site.key}`);
        else if (/\bnoHumanRegistry\b/.test(body)) missing.push(`${site.file}: ${m[0]} hands noHumanRegistry`);
        else if (!site.value.test(body)) missing.push(`${site.file}: ${m[0]} binds ${site.key} to something other than ${site.value}`);
      }
    }
    expect(found, "sites inspected").toBeGreaterThanOrEqual(SITES.length);
    expect(missing).toEqual([]);
  });

  it("every human-registry read in the composition root is of the instance's own home", () => {
    const text = withoutComments(readFileSync(join(SRC, "startup.ts"), "utf8"));
    const reads = [...text.matchAll(/\bloadHumanRegistry\(/g)];
    const wrong = reads
      .map((m) => callText(text, (m.index ?? 0) + m[0].length).slice(0, -1).trim())
      .filter((argument) => argument !== "getOpenRigHome()");
    console.log(`startup.ts: ${reads.length} loadHumanRegistry reads, ${wrong.length} of another home`);
    expect(reads.length, "population: the positive control that the filter sees the reads").toBeGreaterThanOrEqual(4);
    expect(wrong).toEqual([]);
  });
});
