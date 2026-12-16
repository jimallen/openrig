// workspaces-xyps6: moved out of send.test.ts so the census set runs this tree-wide scan at hand-back (the census set covers
// packages/{daemon,cli,tui}/test by name; send.test.ts is a 200-test send suite that should not ride along).
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// P18 CANONICITY GUARD (rework of the A1 negative control). Two intents, split so the one that still
// holds cannot ride on the one that no longer does:
//   SURVIVES — NO SCATTERED FALLBACKS: the `<unknown sender>` literal is DEFINED only at its legitimate
//     twin sites; a THIRD definition ANYWHERE in src is exactly the drift a lockstep comment cannot catch.
//   DIES — "exactly ONCE because A1 deleted the CLI fallbacks": P18 (deletion atom) REVERSES A1. An
//     env-less send now DELIVERS carrying the honest `<unknown sender>` marker (the daemon half delivers-
//     and-labels the header-absent write), so the CLI RE-GAINS a SINGLE origin — sender-identity.ts,
//     IMPORTED by send.ts + broadcast.ts (never re-declared). The literal now lives at EXACTLY TWO
//     byte-identical twin sites: the CLI envelope origin and the daemon's pane-envelope.ts.
// Asserted as EXACT SET MEMBERSHIP with BOTH twins NAMED — NOT a count/upper bound. A 3rd file fails BY
// NAME (the offender is printed), and a MISSING twin fails too. cwd-INDEPENDENT: repoRoot is derived from
// THIS file's own location (walk up to the packages root), never process.cwd() — so the guard is correct
// whether vitest runs from packages/cli or the repo root.
it("P18 canonicity: '<unknown sender>' is DEFINED at EXACTLY the two named twin sites — a third fails BY NAME", () => {
  const findRepoRoot = (start: string): string => {
    let dir = start;
    for (let i = 0; i < 25; i++) {
      if (
        fs.existsSync(path.join(dir, "packages", "cli", "src")) &&
        fs.existsSync(path.join(dir, "packages", "daemon", "src"))
      ) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    throw new Error(`repo root (with packages/cli/src + packages/daemon/src) not found upward from ${start}`);
  };
  const repoRoot = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const packagesDir = path.join(repoRoot, "packages");
  const LITERAL = '"<unknown sender>"'; // the double-quoted string-literal token (a definition, not prose)

  // The two legitimate twin definition sites, NAMED (byte-identical envelope twins):
  const EXPECTED_TWINS = [
    "packages/cli/src/sender-identity.ts",       // the SOLE CLI origin — send.ts + broadcast.ts IMPORT it
    "packages/daemon/src/lib/pane-envelope.ts",  // the daemon origin — wrapPaneEnvelope + non-refusable nudge
  ].sort();

  const srcFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && full.includes(`${path.sep}src${path.sep}`)) {
        srcFiles.push(full);
      }
    }
  };
  for (const pkg of fs.readdirSync(packagesDir)) {
    const srcDir = path.join(packagesDir, pkg, "src");
    if (fs.existsSync(srcDir)) walk(srcDir);
  }

  const hits: string[] = [];
  for (const file of srcFiles) {
    const rel = path.relative(repoRoot, file).split(path.sep).join("/"); // normalized, forward-slash
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      // Skip comment lines (line comments, JSDoc/block-comment bodies) — prose mentions don't count.
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      if (line.includes(LITERAL)) hits.push(`${rel}:${String(i + 1)}`);
    });
  }

  // (1) EXACT SET of files that DEFINE the literal — a 3rd file (or a missing twin) fails BY NAME.
  const filesWithDef = [...new Set(hits.map((h) => h.slice(0, h.lastIndexOf(":"))))].sort();
  expect(
    filesWithDef,
    `expected '<unknown sender>' DEFINED at EXACTLY: ${EXPECTED_TWINS.join(", ")} — found definitions: ${hits.join(", ") || "(none)"}`,
  ).toEqual(EXPECTED_TWINS);

  // (2) exactly ONE definition PER TWIN (not two literals hiding in one named file).
  for (const twin of EXPECTED_TWINS) {
    const perTwin = hits.filter((h) => h.startsWith(`${twin}:`));
    expect(perTwin.length, `expected exactly ONE definition in ${twin}, found ${String(perTwin.length)}: ${perTwin.join(", ")}`).toBe(1);
  }
});
