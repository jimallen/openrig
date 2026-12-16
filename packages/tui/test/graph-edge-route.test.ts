// workspaces-vzb: in the GRAPH tab a pod stacks its members in one column. An edge between two cards of that column that
// are not neighbours (acme-team: arch delegates_to impl, with ux stacked between them) was drawn as one straight vertical
// line that left arch, ran into ux's top border, came out of ux's bottom border and arrived at impl, so the picture read
// as arch -> ux -> impl. An edge must reach its target without touching a card it does not connect.
import { describe, it, expect } from "vitest";
import { layoutGraph, type PlacedNode } from "../src/topology/layout.js";
import { renderGraphStyle } from "../src/topology/render-graph.js";
import type { GraphCanvas } from "../src/topology/canvas.js";
import type { GraphEdge, RigGraph } from "../src/topology/graph-types.js";

const WIDTH = 140;
const CTX = { host: "h", rig: "acme-team", selected: null };
const CONNECTOR = new Set("─│┌┐└┘├┤┬┴┼▸◂▾▴");
const ARROWS = new Set("▸◂▾▴");

function seat(id: string, logicalId: string) {
  return {
    id,
    type: "rigNode",
    parentId: "pod-build",
    data: {
      logicalId, podNamespace: "build", runtime: "claude-code", model: null, status: "running",
      nodeKind: "agent" as const, startupStatus: "ready" as const, contextUsedPercentage: null,
      agentActivity: { state: "idle" }, terminalActive: false, canonicalSessionName: `${logicalId}@acme-team`,
    },
  };
}

/** the pod build of the zc4 survey's acme-team: arch, ux, impl, and only the edges given */
function buildPod(edges: GraphEdge[], members: [string, string][] = [["n-arch", "build.arch"], ["n-ux", "build.ux"], ["n-impl", "build.impl"]]): RigGraph {
  return {
    nodes: [
      { id: "pod-build", type: "podGroup", data: { logicalId: "build", podNamespace: "build", runtime: null, model: null, status: null, nodeKind: "agent", startupStatus: null, contextUsedPercentage: null } },
      ...members.map(([id, name]) => seat(id, name)),
    ],
    edges,
  };
}

interface Cell { x: number; y: number }

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`expected ${label} to be defined`);
  return value;
}

function cellAt(plain: string[], x: number, y: number): string {
  return must(must(plain[y], `plain[${String(y)}]`)[x], `plain[${String(y)}][${String(x)}]`);
}

/** every cell an edge of `token` drew: a connector or arrowhead character painted in that edge colour, outside every card */
function edgeCells(canvas: GraphCanvas, cards: PlacedNode[], token: string): Cell[] {
  const plain = canvas.plainLines();
  const cells: Cell[] = [];
  canvas.segLines().forEach((segs, y) => {
    let x = 0;
    for (const seg of segs) {
      for (let i = 0; i < seg.text.length; i++, x++) {
        const ch = cellAt(plain, x, y);
        if (seg.token !== token || !CONNECTOR.has(ch)) continue;
        if (cards.some((p) => x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h)) continue;
        cells.push({ x, y });
      }
    }
  });
  return cells;
}

const touches = (c: Cell, p: PlacedNode) => c.x >= p.x - 1 && c.x <= p.x + p.w && c.y >= p.y - 1 && c.y <= p.y + p.h;

/** the edge cells reachable from the cells touching `from`, stepping between orthogonal neighbours */
function reachable(cells: Cell[], from: PlacedNode): Cell[] {
  const key = (c: Cell) => `${String(c.x)},${String(c.y)}`;
  const all = new Map(cells.map((c) => [key(c), c]));
  const seen: Map<string, Cell> = new Map();
  const queue = cells.filter((c) => touches(c, from));
  for (const c of queue) seen.set(key(c), c);
  while (queue.length) {
    const c = queue.shift();
    if (!c) break;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const n = all.get(`${String(c.x + dx)},${String(c.y + dy)}`);
      if (n && !seen.has(key(n))) { seen.set(key(n), n); queue.push(n); }
    }
  }
  return [...seen.values()];
}

function drawn(graph: RigGraph, style: string) {
  const layout = layoutGraph(graph, WIDTH, CTX.rig);
  const canvas = renderGraphStyle(style, graph, CTX, WIDTH);
  const card = (logicalId: string) => must(layout.placed.find((p) => p.node.data.logicalId === logicalId), logicalId);
  const pod = must(layout.containers.find((c) => c.kind === "pod"), "pod container");
  return { layout, canvas, card, pod, plain: canvas.plainLines() };
}

describe("workspaces-vzb: an edge between two cards of one pod column never runs through a card between them", () => {
  for (const style of ["hatchet", "braille", "braille-fallback"] as const) {
    it(`${style}: arch delegates_to impl with ux stacked between reaches impl without touching ux`, () => {
      const { layout, canvas, card, pod, plain } = drawn(buildPod([{ id: "e1", source: "n-arch", target: "n-impl", label: "delegates_to" }]), style);
      const [arch, ux, impl] = [card("build.arch"), card("build.ux"), card("build.impl")];
      // the precondition of the defect: one column, ux stacked between arch and impl
      expect(arch.x === ux.x && ux.x === impl.x && arch.y < ux.y && ux.y < impl.y, plain.join("\n")).toBe(true);
      const cells = edgeCells(canvas, layout.placed, "accent");
      expect(cells.filter((c) => touches(c, ux)), `no edge cell touches ux:\n${plain.join("\n")}`).toEqual([]);
      const path = reachable(cells, arch);
      expect(path.some((c) => ARROWS.has(cellAt(plain, c.x, c.y)) && touches(c, impl)), `a connected edge runs from arch to an arrowhead at impl:\n${plain.join("\n")}`).toBe(true);
      // the detour stays inside the pod container, clear of its border
      expect(path.every((c) => c.x > pod.x && c.x < pod.x + pod.w - 1 && c.y > pod.y && c.y < pod.y + pod.h - 1), plain.join("\n")).toBe(true);
    });

    it(`${style}: an upward edge (impl escalates_to arch) past ux reaches arch without touching ux`, () => {
      // the delegation ranks impl below ux (as in acme-team); the escalation is the edge under test
      const { layout, canvas, card, plain } = drawn(buildPod([
        { id: "e1", source: "n-arch", target: "n-impl", label: "delegates_to" },
        { id: "e2", source: "n-impl", target: "n-arch", label: "escalates_to" },
      ]), style);
      const [arch, ux, impl] = [card("build.arch"), card("build.ux"), card("build.impl")];
      expect(arch.y < ux.y && ux.y < impl.y, plain.join("\n")).toBe(true);
      const cells = edgeCells(canvas, layout.placed, "warn");
      expect(cells.filter((c) => touches(c, ux)), `no edge cell touches ux:\n${plain.join("\n")}`).toEqual([]);
      expect(reachable(cells, impl).some((c) => ARROWS.has(cellAt(plain, c.x, c.y)) && touches(c, arch)), plain.join("\n")).toBe(true);
      // the delegation between the same two cards stays whole: the escalation enters arch on another row than the
      // delegation leaves it
      const delegation = edgeCells(canvas, layout.placed, "accent");
      expect(reachable(delegation, arch).some((c) => ARROWS.has(cellAt(plain, c.x, c.y)) && touches(c, impl)), plain.join("\n")).toBe(true);
    });
  }

  it("two edges that skip cards in one column each keep their own lane, and neither touches a card between its ends", () => {
    const members: [string, string][] = [["n-a", "build.aa"], ["n-b", "build.bb"], ["n-c", "build.cc"], ["n-d", "build.dd"]];
    // rank order aa(0) bb(0) cc(1) dd(1): aa -> cc skips bb, aa -> dd skips bb and cc
    const graph = buildPod([
      { id: "e1", source: "n-a", target: "n-c", label: "delegates_to" },
      { id: "e2", source: "n-a", target: "n-d", label: "delegates_to" },
    ], members);
    const { layout, canvas, card, plain } = drawn(graph, "hatchet");
    const [aa, bb, cc, dd] = ["build.aa", "build.bb", "build.cc", "build.dd"].map(card) as [PlacedNode, PlacedNode, PlacedNode, PlacedNode];
    expect(aa.x === dd.x && aa.y < bb.y && bb.y < cc.y && cc.y < dd.y, plain.join("\n")).toBe(true);
    const cells = edgeCells(canvas, layout.placed, "accent");
    expect(cells.filter((c) => touches(c, bb)), `nothing touches bb:\n${plain.join("\n")}`).toEqual([]);
    const path = reachable(cells, aa);
    for (const target of [cc, dd])
      expect(path.some((c) => ARROWS.has(cellAt(plain, c.x, c.y)) && touches(c, target)), `an arrowhead at ${target.title}:\n${plain.join("\n")}`).toBe(true);
    // two lanes: the corridor columns (vertical runs beside the column) are distinct
    const corridors = new Set(cells.filter((c) => cellAt(plain, c.x, c.y) === "│" && c.x >= aa.x + aa.w).map((c) => c.x));
    expect(corridors.size, plain.join("\n")).toBe(2);
    // the shorter edge takes the inner lane, so the runs nest without crossing, and the shared trunk out of aa branches
    // with a joined ┬ rather than one run overwriting the other
    expect(cells.filter((c) => cellAt(plain, c.x, c.y) === "┼"), plain.join("\n")).toEqual([]);
    expect(must(plain[aa.y + 1], `plain[${String(aa.y + 1)}]`).slice(aa.x + aa.w), plain.join("\n")).toContain("┬");
  });

  for (const style of ["hatchet", "braille"] as const)
  it(`${style}: an edge between neighbouring cards keeps the straight vertical connector and arrowhead`, () => {
    const { layout, canvas, card, plain } = drawn(buildPod(
      [{ id: "e1", source: "n-arch", target: "n-impl", label: "delegates_to" }],
      [["n-arch", "build.arch"], ["n-impl", "build.impl"]],
    ), style);
    const [arch, impl] = [card("build.arch"), card("build.impl")];
    const x = arch.x + Math.min(4, arch.w - 2);
    expect(must(plain[impl.y - 1], `plain[${String(impl.y - 1)}]`)[x], plain.join("\n")).toBe("▾");
    // and nothing routes beside the column
    expect(edgeCells(canvas, layout.placed, "accent").every((c) => c.x === x), plain.join("\n")).toBe(true);
  });
});
