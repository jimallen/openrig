// workspaces-pocg.32.3 (U3, F003): scope-audit reading lives in the scope domain context
// behind a narrow read port; routes/scope-audit.ts imports no node:fs.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditMissionTree,
  buildAuditDependencyGraph,
  type ScopeAuditTreeReader,
} from "../src/domain/scope/audit-tree.js";
import type { DirectoryEntry, PathFacts, ReadBytesResult, ReadDirectoryResult } from "../src/domain/files/files-ports.js";
import { instantOf } from "../src/domain/time-values.js";
import { scanImports } from "./helpers/fork-hexagonal-boundary.js";

const ROUTE_FILE = path.resolve(import.meta.dirname, "../src/routes/scope-audit.ts");
const DOMAIN_FILE = path.resolve(import.meta.dirname, "../src/domain/scope/audit-tree.ts");

/** Pure in-memory implementation of ScopeAuditTreeReader (zero disk I/O). */
function memoryTreeReader(files: Record<string, string>, extraDirs: readonly string[] = []): ScopeAuditTreeReader {
  const norm = (p: string) => path.posix.normalize(p).replace(/\/+$/, "") || "/";
  const fileMap: Map<string, string> = new Map();
  const dirs: Set<string> = new Set(["/"]);
  const addDirs = (p: string) => {
    let cur = norm(p);
    while (cur && !dirs.has(cur)) {
      dirs.add(cur);
      const parent = path.posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };
  for (const [k, v] of Object.entries(files)) {
    const nk = norm(k);
    fileMap.set(nk, v);
    addDirs(path.posix.dirname(nk));
  }
  for (const d of extraDirs) addDirs(d);

  return {
    exists: (p) => {
      const n = norm(p);
      return fileMap.has(n) || dirs.has(n);
    },
    isReadable: (p) => {
      const n = norm(p);
      return fileMap.has(n) || dirs.has(n);
    },
    readBytes: (p): ReadBytesResult => {
      const n = norm(p);
      const text = fileMap.get(n);
      if (text === undefined) return { kind: "unreadable", message: `ENOENT: ${n}`, absent: true, code: "ENOENT" };
      return { kind: "read", bytes: new TextEncoder().encode(text) };
    },
    facts: (p): PathFacts => {
      const n = norm(p);
      const text = fileMap.get(n);
      if (text !== undefined) {
        return { kind: "file", mtime: instantOf(new Date("2026-12-08T00:00:00.000Z")), size: text.length, mode: 0o644 };
      }
      if (dirs.has(n)) {
        return { kind: "directory", mtime: instantOf(new Date("2026-12-08T00:00:00.000Z")), size: 0, mode: 0o755 };
      }
      return { kind: "unreadable", message: `ENOENT: ${n}`, absent: true, code: "ENOENT" };
    },
    readDirectory: (p): ReadDirectoryResult => {
      const n = norm(p);
      if (!dirs.has(n)) return { kind: "unreadable", message: `ENOENT: ${n}`, absent: true, code: "ENOENT" };
      const prefix = n === "/" ? "/" : `${n}/`;
      const seen: Map<string, DirectoryEntry> = new Map();
      for (const f of fileMap.keys()) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        if (!rest.includes("/")) seen.set(rest, { name: rest, kind: "file" });
      }
      for (const d of dirs) {
        if (!d.startsWith(prefix)) continue;
        const rest = d.slice(prefix.length);
        if (rest && !rest.includes("/")) seen.set(rest, { name: rest, kind: "directory" });
      }
      return { kind: "listed", entries: [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)) };
    },
  };
}

describe("workspaces-pocg.32.3 — scope-audit hexagonal boundary and domain tree reader", () => {
  it("routes/scope-audit.ts imports no node:fs", () => {
    const source = fs.readFileSync(ROUTE_FILE, "utf8");
    const { edges, unresolved } = scanImports(ROUTE_FILE, source);
    const fsImports = edges.filter((e) => e.specifier === "node:fs" || e.specifier === "fs" || e.specifier === "node:fs/promises" || e.specifier === "fs/promises");
    expect(fsImports).toEqual([]);
    expect(unresolved).toEqual([]);
  });

  it("domain/scope/audit-tree.ts imports no node:fs or adapters", () => {
    const source = fs.readFileSync(DOMAIN_FILE, "utf8");
    const { edges, unresolved } = scanImports(DOMAIN_FILE, source);
    const bad = edges.filter((e) => e.specifier.includes("node:fs") || e.specifier === "fs" || e.specifier.includes("adapters/"));
    expect(bad).toEqual([]);
    expect(unresolved).toEqual([]);
  });

  it("builds a dependency graph and mission audit from an in-memory tree, flagging shadowed SPEC.md + README.md", () => {
    const reader = memoryTreeReader({
      "/missions/alpha/SPEC.md": "---\nid: OPR.0.9.0\nstatus: active\n---\n# alpha\n",
      "/missions/alpha/README.md": "---\nid: OPR.0.9.0\n---\n# legacy shadowed mission readme\n",
      "/missions/alpha/PROGRESS.md": "# Progress\n",
      "/missions/alpha/NOTES.md": "# Notes\n",
      "/missions/alpha/slices/01-foundation/SPEC.md": [
        "---",
        "id: OPR.0.9.0.1",
        "status: active",
        "---",
        "# 01-foundation",
        "## Intent",
        "Foundation slice.",
        "## Mini-requirements",
        "1. First requirement.",
        "## Proof contract",
        "- [ ] Proven.",
      ].join("\n"),
      "/missions/alpha/slices/01-foundation/README.md": "# shadowed slice readme\n",
      "/missions/alpha/slices/01-foundation/PROGRESS.md": "# Progress\n",
      "/missions/alpha/slices/02-consumer/SPEC.md": [
        "---",
        "id: OPR.0.9.0.2",
        "status: active",
        "depends_on:",
        "  - OPR.0.9.0.1",
        "---",
        "# 02-consumer",
        "## Intent",
        "Consumer slice.",
        "## Mini-requirements",
        "1. Second requirement.",
        "## Proof contract",
        "- [ ] Proven.",
      ].join("\n"),
      "/missions/alpha/slices/02-consumer/PROGRESS.md": "# Progress\n",
      "/missions/alpha/closed/00-prep/SPEC.md": "---\nid: OPR.0.9.0.0\nstatus: done\n---\n# prep\n",
    });

    const graph = buildAuditDependencyGraph(reader, "alpha", "/missions/alpha");
    expect(graph.nodes).toEqual([
      { id: "OPR.0.9.0.1", name: "01-foundation", dependsOn: [] },
      { id: "OPR.0.9.0.2", name: "02-consumer", dependsOn: ["OPR.0.9.0.1"] },
    ]);
    expect(graph.ready).toEqual(["OPR.0.9.0.1"]);
    expect(graph.waiting).toEqual([{ id: "OPR.0.9.0.2", on: ["OPR.0.9.0.1"] }]);

    const report = auditMissionTree(reader, {
      missionName: "alpha",
      missionDir: "/missions/alpha",
      lookupSlice: () => null,
    });
    expect(report.ok).toBe(true);
    expect(report.mission.findings.some((f) => f.kind === "shadowed_node_file")).toBe(true);
    const foundation = report.slices.find((s) => s.name === "01-foundation");
    const consumer = report.slices.find((s) => s.name === "02-consumer");
    expect(foundation?.findings.some((f) => f.kind === "shadowed_node_file")).toBe(true);
    expect(consumer?.findings.some((f) => f.kind === "shadowed_node_file")).toBe(false);
    expect(report.graph).toEqual(graph);
  });

  it("flags orphan PROGRESS.md and invalid slice directory naming purely in memory", () => {
    const reader = memoryTreeReader({
      "/missions/beta/SPEC.md": "---\nid: OPR.0.9.1\n---\n# beta\n",
      "/missions/beta/PROGRESS.md": "# Progress\n",
      "/missions/beta/slices/bad-name/SPEC.md": "---\nid: OPR.0.9.1.1\n---\n# bad-name\n",
      "/missions/beta/slices/bad-name/PROGRESS.md": "# Progress\n",
      "/missions/beta/slices/01-orphan/PROGRESS.md": "# Orphan progress\n",
    });

    const report = auditMissionTree(reader, {
      missionName: "beta",
      missionDir: "/missions/beta",
      lookupSlice: () => null,
    });
    expect(report.ok).toBe(false);
    const orphan = report.slices.find((s) => s.name === "01-orphan");
    expect(orphan?.railStatus).toBe("malformed");
    expect(orphan?.findings.some((f) => f.kind === "orphan_progress")).toBe(true);
    const badName = report.slices.find((s) => s.name === "bad-name");
    expect(badName?.findings.some((f) => f.kind === "id_convention_violation")).toBe(true);
  });
});
