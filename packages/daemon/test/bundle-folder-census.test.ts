// workspaces-pocg.10 A4: the bundle cluster lives in domain/bundle/. Pins the move: no bundle-* file stays at the domain
// root, the folder holds exactly the 20 moved files, no old-path specifier remains anywhere in src, test or scripts, and no moved
// file is a re-export stub left to keep an old path alive.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const daemon = path.resolve(__dirname, "..");
const domain = path.join(daemon, "src", "domain");
const folder = path.join(domain, "bundle");

const MOVED = [
  "bundle-agent-images-router", "bundle-archive", "bundle-assembler", "bundle-audit", "bundle-behaviour-inspect",
  "bundle-behaviour", "bundle-carried-context-pack", "bundle-carried-project", "bundle-conflict-detector",
  "bundle-content-routing", "bundle-context-packs-router", "bundle-export-conformance", "bundle-identity",
  "bundle-install-context", "bundle-integrity", "bundle-plugins-router", "bundle-skills-router",
  "bundle-source-resolver", "bundle-types", "bundle-workflow-specs-router",
].sort();

// Files born in the folder after the move (not moved): workspaces-egy6.10 added the compatibility verdict.
const ADDED = [
  "author-bundle-vendoring", // pocg.32.2 moved author-bundle vendoring out of routes/bundles.ts into domain/bundle/
  "bundle-compatibility", "bundle-install-facts", "bundle-io", "bundle-ports", // pocg.9.24 added the install facts port
  "package-install-service", "package-manifest", "package-repository", "package-resolve-helper", "package-resolver", // pocg.10.16 & pocg.10.32 moved package-* modules into domain/bundle/
  "ports", // 43k2.18: the bundle context's published offering to other domain contexts
  "bundle-routing-failures", // 43k2.38: routing-failure wording split out so bundle/ports.ts can publish it without a load cycle
  "bundle-create-decision", // 43k2.50.9: the bundle create decision moved out of routes/bundles.ts (F320)
  "bundle-install-policy", // 43k2.57: bundle entry conflict policies belong to the bundle context
  "bundle-install-operation", // 43k2.83: the bundle install entry policy and audit lifecycle
];


function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "dist") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("workspaces-pocg.10 A4: the bundle cluster is in domain/bundle/", () => {
  it("holds exactly the 20 moved files plus those born there, and no bundle-* file stays at the domain root", () => {
    expect(fs.readdirSync(folder).filter((f) => f.endsWith(".ts")).map((f) => f.replace(/\.ts$/, "")).sort()).toEqual([...MOVED, ...ADDED].sort());
    expect(fs.readdirSync(domain).filter((f) => /^bundle-.*\.ts$/.test(f))).toEqual([]);
  });

  it("no src, test or script file names a bundle module by its old domain-root path", () => {
    const scripts = walk(path.join(daemon, "scripts"));
    // control: the build and probe scripts import built modules by a dist path, so they belong to the population
    expect(scripts.map((f) => path.basename(f))).toContain("copy-workflow-specs.mjs");
    const files = [...walk(path.join(daemon, "src")), ...walk(path.join(daemon, "test")), ...scripts];
    expect(files.length).toBeGreaterThan(1000); // control: the population is the real tree, not an empty filter
    const names = MOVED.map((m) => m.replace(/^bundle-/, ""));
    const old = new RegExp(`(["'\`])(\\.{1,2}/)+(?:[\\w./-]*/)?domain/bundle-(${names.join("|")})(\\.js|\\.ts)?\\1|(["'\`])\\./bundle-(${names.join("|")})\\.js\\5`);
    const hits: string[] = [];
    for (const f of files) {
      // a file inside domain/bundle/ may use ./bundle-x.js for its siblings; only a file at the domain root or elsewhere may not
      const inFolder = path.dirname(f) === folder;
      const src = fs.readFileSync(f, "utf8");
      for (const line of src.split("\n")) {
        const m = old.exec(line);
        if (!m) continue;
        // `./bundle-x.js` names the domain-root file only from a file in the domain root (domain/context-packs/ has its own bundle-assembler)
        if (m[5] && (inFolder || path.dirname(f) !== domain)) continue;
        hits.push(`${path.relative(daemon, f)}: ${line.trim().slice(0, 120)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("no moved file is a re-export stub: each declares or implements something of its own", () => {
    const stubs: string[] = [];
    for (const m of MOVED) {
      const body = fs.readFileSync(path.join(folder, `${m}.ts`), "utf8")
        .split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("/*"));
      const own = body.filter((l) => !/^(export\s+(\*|\{[^}]*\})\s+from\s|import\s)/.test(l));
      if (own.length < 3) stubs.push(m);
    }
    expect(stubs).toEqual([]);
  });
});
