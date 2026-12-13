// workspaces-pocg.10 A3: the health cluster lives in domain/health/. Pins the move: no health-* file stays at the domain
// root, the folder holds the 8 moved files and the ceremony evidence port, no old-path specifier remains anywhere in src, test or scripts, and no moved
// file is a re-export stub left to keep an old path alive.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const daemon = path.resolve(__dirname, "..");
const domain = path.join(daemon, "src", "domain");
const folder = path.join(domain, "health");

const MOVED = [
  "health-checkpoints", "health-context", "health-detectors", "health-diagnosis", "health-passive-ceremony", "health-policy", "health-projection", "health-scope-words",
].sort();

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "dist") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("workspaces-pocg.10 A3: the health cluster is in domain/health/", () => {
  it("holds the moved files and ceremony evidence port, and no health-* file stays at the domain root", () => {
    expect(fs.readdirSync(folder).filter((f) => f.endsWith(".ts")).map((f) => f.replace(/\.ts$/, "")).sort()).toEqual([...MOVED, "ceremony-evidence", "human-inbox-waiting-health", "health-files", "ports"].sort());
    expect(fs.readdirSync(domain).filter((f) => /^health-.*\.ts$/.test(f))).toEqual([]);
  });

  it("no src, test or script file names a health module by its old domain-root path", () => {
    const scripts = walk(path.join(daemon, "scripts"));
    // control: the probe scripts import the built health modules by a dist path, so they belong to the population
    expect(scripts.map((f) => path.basename(f))).toContain("probe-health-diagnosis.mjs");
    const files = [...walk(path.join(daemon, "src")), ...walk(path.join(daemon, "test")), ...scripts];
    expect(files.length).toBeGreaterThan(1000); // control: the population is the real tree, not an empty filter
    const names = MOVED.map((m) => m.replace(/^health-/, ""));
    const old = new RegExp(`(["'\`])(\\.{1,2}/)+(?:[\\w./-]*/)?domain/health-(${names.join("|")})(\\.js|\\.ts)?\\1|(["'\`])\\./health-(${names.join("|")})\\.js\\5`);
    const hits: string[] = [];
    for (const f of files) {
      // a file inside domain/health/ may use ./health-x.js for its siblings; only a file at the domain root or elsewhere may not
      const inFolder = path.dirname(f) === folder;
      const src = fs.readFileSync(f, "utf8");
      for (const line of src.split("\n")) {
        const m = old.exec(line);
        if (!m) continue;
        // `./health-x.js` names the domain-root file only from a file in the domain root (another folder may reuse a name)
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
