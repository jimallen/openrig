// workspaces-g44p: Census of every caller of managed-block stripping across the repository.
// Guarantees:
// 1. Every production caller of the legacy `stripManagedBlocks` / `removeManagedBlocksFromFile` /
//    `stripSeatHomeManagedBlocks` path (claude-code CLAUDE.md/CLAUDE.local.md teardown, codex/pi
//    seat_home AGENTS.md teardown, restore-guidance appendIsCleanupSafe) keeps its exact legacy
//    trailing-whitespace and normalization output.
// 2. The agy shadowing-cwd cleaner (`agy-protocol.ts`) uses `stripManagedBlocksChecked` for exact-span
//    excision (preserving surrounding user bytes verbatim and refusing unbalanced/mismatched markers).
// 3. Any new production caller of any strip helper is caught by the AST set-equality census.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  mergeManagedBlock,
  removeManagedBlocksFromFile,
  stripManagedBlocks,
  stripManagedBlocksChecked,
  type ManagedBlockCleanupFsOps,
} from "../src/domain/managed-blocks.js";
import { appendIsCleanupSafe } from "../src/domain/restore-guidance.js";
import { stripSeatHomeManagedBlocks, type SeatHomeAgentsFsOps } from "../src/domain/seat-home-agents.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const STRIP_HELPERS = [
  "stripManagedBlocks",
  "removeManagedBlocksFromFile",
  "stripSeatHomeManagedBlocks",
  "stripManagedBlocksChecked",
] as const;

type StripHelperName = (typeof STRIP_HELPERS)[number];

function collectPackageSrcFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
    }
  };
  for (const pkg of fs.readdirSync(path.join(REPO_ROOT, "packages"))) {
    const srcDir = path.join(REPO_ROOT, "packages", pkg, "src");
    if (fs.existsSync(srcDir)) walk(srcDir);
  }
  return out.sort();
}

function scanStripCalls(files: readonly string[]): Record<StripHelperName, string[]> {
  const found: Map<StripHelperName, Set<string>> = new Map([
    ["stripManagedBlocks", new Set()],
    ["removeManagedBlocksFromFile", new Set()],
    ["stripSeatHomeManagedBlocks", new Set()],
    ["stripManagedBlocksChecked", new Set()],
  ]);
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file);
    const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : "";
        for (const helper of STRIP_HELPERS) {
          if (callee === helper) {
            found.get(helper)?.add(rel);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return {
    stripManagedBlocks: [...(found.get("stripManagedBlocks") ?? [])].sort(),
    removeManagedBlocksFromFile: [...(found.get("removeManagedBlocksFromFile") ?? [])].sort(),
    stripSeatHomeManagedBlocks: [...(found.get("stripSeatHomeManagedBlocks") ?? [])].sort(),
    stripManagedBlocksChecked: [...(found.get("stripManagedBlocksChecked") ?? [])].sort(),
  };
}

describe("workspaces-g44p census: managed-block strip callers and exact parity", () => {
  it("AST census: enumerates every production caller of managed-block strip helpers across all packages", () => {
    const files = collectPackageSrcFiles();
    expect(files.length).toBeGreaterThan(500);
    const calls = scanStripCalls(files);
    expect(calls).toEqual({
      stripManagedBlocks: [
        "packages/daemon/src/domain/managed-blocks.ts",
        "packages/daemon/src/domain/restore-guidance.ts",
        "packages/daemon/src/domain/seat-home-agents.ts",
      ],
      removeManagedBlocksFromFile: [
        "packages/daemon/src/domain/rig-teardown.ts",
      ],
      stripSeatHomeManagedBlocks: [
        "packages/daemon/src/domain/rig-teardown.ts",
      ],
      stripManagedBlocksChecked: [
        "packages/daemon/src/adapters/agy-protocol.ts",
        "packages/daemon/src/domain/managed-blocks.ts",
      ],
    });
  });

  it("legacy callers (claude-code CLAUDE.local.md/CLAUDE.md, codex/pi seat_home, restore-guidance) keep exact trailing-whitespace output", () => {
    // 1. claude-code destination teardown (removeManagedBlocksFromFile): "my local line\n" + merge -> exact "my local line\n"
    const claudeFiles: Map<string, string> = new Map([["/tmp/CLAUDE.local.md", "my local line\n"]]);
    const cleanupFs: ManagedBlockCleanupFsOps = {
      exists: (p) => claudeFiles.has(p),
      readFile: (p) => claudeFiles.get(p) ?? "",
      writeFile: (p, c) => { claudeFiles.set(p, c); },
      deleteFile: (p) => { claudeFiles.delete(p); },
    };
    mergeManagedBlock(cleanupFs, "/tmp/CLAUDE.local.md", "CULTURE-default.md", "culture body");
    expect(removeManagedBlocksFromFile(cleanupFs, "/tmp/CLAUDE.local.md")).toBe(true);
    expect(claudeFiles.get("/tmp/CLAUDE.local.md")).toBe("my local line\n");

    // 2. codex/pi seat_home teardown (stripSeatHomeManagedBlocks -> stripManagedBlocks): preserves exact legacy trimmed result
    const seatFiles: Map<string, string> = new Map([["/seat/AGENTS.md", "user note\n"]]);
    mergeManagedBlock(
      {
        exists: (p) => seatFiles.has(p),
        readFile: (p) => seatFiles.get(p) ?? "",
        writeFile: (p, c) => { seatFiles.set(p, c); },
      },
      "/seat/AGENTS.md",
      "role",
      "role body",
    );
    const seatOps: SeatHomeAgentsFsOps = {
      lstat: (p) => (seatFiles.has(p) ? "file" : p === "/seat" || p === "/" ? "dir" : "missing"),
      mkdirp: () => { return; },
      readFile: (p) => seatFiles.get(p) ?? "",
      writeFileAtomic: (p, c) => { seatFiles.set(p, c); },
      removeFile: (p) => { seatFiles.delete(p); },
    };
    expect(stripSeatHomeManagedBlocks(seatOps, "/seat/AGENTS.md", "/seat")).toEqual({ ok: true, touched: true });
    expect(seatFiles.get("/seat/AGENTS.md")).toBe("user note");
    expect(stripManagedBlocks("  keep  \n\n\n<!-- BEGIN OpenRig MANAGED BLOCK: a -->\nx\n<!-- END OpenRig MANAGED BLOCK: a -->\n")).toBe("keep");

    // 3. restore-guidance (appendIsCleanupSafe): exact legacy hazard semantics (allows truncated legacy RIGGED, refuses OpenRig)
    const add = [{ blockId: "lead-role", content: "You lead." }];
    expect(appendIsCleanupSafe("# P\n<!-- BEGIN RIGGED MANAGED BLOCK: \nnotes\n", add)).toBe(true);
    expect(appendIsCleanupSafe(`# P\n${MANAGED_BLOCK_START("x")}\nnotes\n`, add)).toBe(false);
    expect(appendIsCleanupSafe(`${MANAGED_BLOCK_START("a")}\nA\n${MANAGED_BLOCK_END("a")} note\n`, add)).toBe(false);
  });

  it("agy exact-span excision (stripManagedBlocksChecked) still preserves surrounding user bytes verbatim and refuses malformed markers", () => {
    const raw = "  user heading  \r\n\r\n<!-- BEGIN OpenRig MANAGED BLOCK: stale.md -->\r\nstale\r\n<!-- END OpenRig MANAGED BLOCK: stale.md -->\r\n\r\n  footer with trailing spaces  \r\n";
    const res = stripManagedBlocksChecked(raw);
    expect(res).toEqual({
      ok: true,
      strippedCount: 1,
      content: "  user heading  \r\n\r\n  footer with trailing spaces  \r\n",
    });

    const malformed = "user text\n<!-- BEGIN OpenRig MANAGED BLOCK: unclosed.md -->\nbody\n";
    const refused = stripManagedBlocksChecked(malformed);
    expect(refused.ok).toBe(false);
    expect(refused.content).toBe(malformed);
    expect(refused.strippedCount).toBe(0);
  });
});
