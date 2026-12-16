// SPIKE — the MAINLINE style (founder-preferred, Hatchet reference):
// boxed nodes + straight box-drawing connector lines + arrowheads.
// Info lives INSIDE the node (name line + runtime · ctx% · pod meta line),
// status lives ON the node (border color + glyph), edge KIND is line COLOR
// (delegates=teal accent · collaborates=green ok · escalates=amber warn) —
// NO text labels on the graph (founder refinement). TIER-1 glyphs only.
import { GraphCanvas } from "../canvas.js";
import { edgeToken } from "../glyphs.js";
import { runtimeMarkSegs } from "../runtime-marks.js";
import { DETOUR_LANE_W, detourEdges, type GraphLayout, type PlacedNode } from "../layout.js";
import type { GraphEdge } from "../graph-types.js";
import type { Action, ResourceTarget } from "../../types.js";

export interface StyleContext {
  /** host/rig names for drill actions (the SAME Action vocabulary every
   * adapter dispatches — PIN-1) */
  host: string;
  rig: string;
  /** logicalId of the selected node (accent border, like Hatchet) */
  selected?: string | null;
}

export function drillAction(node: PlacedNode, ctx: StyleContext): Action {
  const target: ResourceTarget = {
    host: ctx.host,
    rig: ctx.rig,
    ...(node.node.data.podNamespace ? { pod: node.node.data.podNamespace } : {}),
  };
  return { type: "drill", resource: "agent", name: node.node.data.logicalId, target };
}

export function drawNodeBox(canvas: GraphCanvas, p: PlacedNode, ctx: StyleContext): void {
  const selected = ctx.selected === p.node.data.logicalId;
  const borderToken = selected ? "accent" : p.glyph.token;
  canvas.box(p.x, p.y, p.w, p.h, borderToken);
  canvas.text(p.x + 2, p.y + 1, p.glyph.glyph, p.glyph.token, true);
  canvas.text(p.x + 4, p.y + 1, p.title, "bright", selected);
  if (p.glyph.overlay) canvas.text(p.x + 4 + p.title.length + 2, p.y + 1, p.glyph.overlay, "warn", true);
  // S19 MR2: runtime renders as the web-family MARK + adjacent ctx%
  let mx = p.x + 2;
  for (const seg of runtimeMarkSegs(p.node.data.runtime)) {
    canvas.text(mx, p.y + 2, seg.text, seg.token, seg.bold, );
    if (seg.bg) for (let i = 0; i < seg.text.length; i++) canvas.set(mx + i, p.y + 2, seg.text.charAt(i), seg.token, seg.bold, seg.bg);
    mx += seg.text.length;
  }
  const ctxText = ` ${p.node.data.contextUsedPercentage == null ? "—" : `${String(Math.round(p.node.data.contextUsedPercentage))}%`}`;
  canvas.text(mx, p.y + 2, ctxText, "dim");
  // the WHOLE box is the hit surface — every row emits the same drill action
  const action = drillAction(p, ctx);
  for (let row = 0; row < p.h; row++) canvas.zone(p.y + row, p.x, p.x + p.w, action);
}

interface Arrow {
  x: number;
  y: number;
  ch: string;
  token: ReturnType<typeof edgeToken>;
}

/** straight orthogonal connector; the arrowhead is returned so the caller can
 * draw it LAST (it must survive the node boxes painting over line ends) */
interface Rect { x: number; y: number; w: number; h: number }

export function drawEdge(canvas: GraphCanvas, from: PlacedNode, to: PlacedNode, kind: string, lane = 0, obstacles: Rect[] = []): Arrow {
  const token = edgeToken(kind);
  const sy = from.y + 1;
  const ty = to.y + 1;
  if (to.x > from.x + from.w) {
    // rightward: out of source right edge, one corridor turn, into target left edge
    const sx = from.x + from.w;
    const corridor = to.x - 3 - lane * 2;
    canvas.hline(sx, corridor, sy, "─", token);
    if (sy !== ty) {
      canvas.vline(corridor, Math.min(sy, ty), Math.max(sy, ty), "│", token);
      canvas.set(corridor, sy, sy < ty ? "┐" : "┘", token);
      canvas.set(corridor, ty, sy < ty ? "└" : "┌", token);
    }
    canvas.hline(corridor + 1, to.x - 2, ty, "─", token);
    return { x: to.x - 1, y: ty, ch: "▸", token };
  }
  if (to.x + to.w < from.x) {
    // leftward back-edge (escalation): route UNDER the boxes so it never
    // crowds the delegation row — down, left along a low corridor, up into
    // the target's bottom edge (the mockup's curve, box-drawn). The vertical
    // legs pick columns that no OTHER box occupies (obstacle-aware).
    const belowY = Math.max(...[from, to, ...obstacles].map((p) => p.y + p.h)) + 1 + lane;
    const freeColumn = (box: Rect, fromRight: boolean): number => {
      const candidates: number[] = [];
      for (let i = 2; i < box.w - 1; i++) candidates.push(fromRight ? box.x + box.w - 1 - i : box.x + i);
      for (const x of candidates) {
        const blocked = obstacles.some(
          (p) => p !== box && x >= p.x && x <= p.x + p.w - 1 && p.y + p.h > box.y + box.h && p.y <= belowY,
        );
        if (!blocked) return x;
      }
      return box.x + 2;
    };
    const exitX = freeColumn(from, false);
    const enterX = freeColumn(to, true);
    canvas.vline(exitX, from.y + from.h, belowY - 1, "│", token);
    canvas.set(exitX, belowY, "┘", token);
    canvas.hline(enterX + 1, exitX - 1, belowY, "─", token);
    canvas.set(enterX, belowY, "└", token);
    canvas.vline(enterX, to.y + to.h + 1, belowY - 1, "│", token);
    return { x: enterX, y: to.y + to.h, ch: "▴", token };
  }
  // same column: vertical connector
  const x = from.x + Math.min(4, from.w - 2);
  if (to.y > from.y) {
    canvas.vline(x, from.y + from.h, to.y - 2, "│", token);
    return { x, y: to.y - 1, ch: "▾", token };
  }
  canvas.vline(x, to.y + to.h + 1, from.y - 1, "│", token);
  return { x, y: to.y + to.h, ch: "▴", token };
}

// workspaces-vzb: box-drawing characters by the sides they connect (up, down, left, right), so two detour runs that meet
// draw one joined character (a shared trunk is ┬, a crossing ┼) instead of the later run overwriting the earlier one.
const SIDES: Record<string, string> = {
  "─": "lr", "│": "ud", "┌": "dr", "┐": "dl", "└": "ur", "┘": "ul", "├": "udr", "┤": "udl", "┬": "dlr", "┴": "ulr", "┼": "udlr",
};
const BY_SIDES = new Map(Object.entries(SIDES).map(([ch, sides]) => [sides, ch]));

function joinAt(canvas: GraphCanvas, x: number, y: number, sides: string, token: ReturnType<typeof edgeToken>): void {
  const existing = SIDES[canvas.charAt(x, y)] ?? "";
  const merged = ["u", "d", "l", "r"].filter((s) => existing.includes(s) || sides.includes(s)).join("");
  canvas.set(x, y, BY_SIDES.get(merged) ?? "┼", token);
}

/** workspaces-vzb: a detour leaves its source on the name row and enters its target on the meta row */
function detourRows(from: PlacedNode, to: PlacedNode): { sy: number; ty: number } {
  return { sy: from.y + 1, ty: to.y + 2 };
}

/** workspaces-vzb: an edge between two cards of one column with cards stacked between them. A straight vertical would
 * run through those cards and read as a chain through them, so the edge leaves the source's right side on its name row,
 * runs beside the column in its own lane, and enters the target's right side on its meta row. Leaving and entering on
 * different rows keeps an up edge and a down edge between the same two cards apart. */
export function drawDetour(canvas: GraphCanvas, from: PlacedNode, to: PlacedNode, kind: string, lane: number, columnRight: number): Arrow {
  const token = edgeToken(kind);
  const { sy, ty } = detourRows(from, to);
  const cx = columnRight + 1 + lane * DETOUR_LANE_W;
  for (let x = from.x + from.w; x < cx; x++) joinAt(canvas, x, sy, "lr", token);
  joinAt(canvas, cx, sy, sy < ty ? "ld" : "lu", token);
  for (let y = Math.min(sy, ty) + 1; y < Math.max(sy, ty); y++) joinAt(canvas, cx, y, "ud", token);
  joinAt(canvas, cx, ty, sy < ty ? "lu" : "ld", token);
  for (let x = to.x + to.w + 1; x < cx; x++) joinAt(canvas, x, ty, "lr", token);
  return { x: to.x + to.w, y: ty, ch: "◂", token };
}

/** workspaces-vzb: the lane of each detour edge within its column. The shortest vertical run (from the exit row to the
 * entry row, as drawDetour draws it) takes the innermost lane, so nested runs (one edge's span inside another's, the
 * same span in both directions included) draw without a crossing. Runs that only overlap may still cross, as ┼. */
export function detourLanes(layout: GraphLayout): Map<string, number> {
  const placedNode = (id: string): PlacedNode => {
    const node = layout.byId.get(id);
    if (!node) throw new Error(`Missing placed node in layout: ${id}`);
    return node;
  };
  const byColumn: Map<number, GraphEdge[]> = new Map();
  for (const e of detourEdges(layout)) {
    const x = placedNode(e.source).x;
    byColumn.set(x, [...(byColumn.get(x) ?? []), e]);
  }
  const span = (e: GraphEdge) => {
    const { sy, ty } = detourRows(placedNode(e.source), placedNode(e.target));
    return Math.abs(ty - sy);
  };
  const lanes: Map<string, number> = new Map();
  for (const edges of byColumn.values())
    [...edges].sort((a, b) => span(a) - span(b)).forEach((e, lane) => lanes.set(e.id, lane));
  return lanes;
}

/** R2 HIGH-1: the LOCKED containment hierarchy drawn as real container boxes
 * — the rig (double border, name tab) wraps pod containers (light border,
 * ▾-name tab, header hit zone → drill pod) which wrap their agent boxes.
 * Containers are BACKGROUNDS (unprotected fills): edges may route across
 * their interiors; agent boxes stay opaque+protected on top. */
export function drawContainers(canvas: GraphCanvas, layout: GraphLayout, ctx: StyleContext): void {
  for (const c of layout.containers) {
    if (c.kind === "rig") {
      canvas.box(c.x, c.y, c.w, c.h, "accent", true, false);
      const tab = ` ▦ RIG ${c.name || ctx.rig} `; // round-3 rig glyph
      canvas.text(c.x + 2, c.y, tab, "accent", true);
      canvas.zone(c.y, c.x + 2, c.x + 2 + tab.length, { type: "drill", resource: "rig", name: c.name || ctx.rig, target: { host: ctx.host } });
    } else {
      canvas.box(c.x, c.y, c.w, c.h, "chrome", false, false);
      const tab = ` ≡ ${c.name} `; // round-3 pod glyph
      canvas.text(c.x + 1, c.y, tab, "accent", true);
      canvas.zone(c.y, c.x + 1, c.x + 1 + tab.length, { type: "drill", resource: "pod", name: c.name, target: { host: ctx.host, rig: ctx.rig } });
    }
  }
}

export function renderHatchet(layout: GraphLayout, ctx: StyleContext, width: number): GraphCanvas {
  const canvas = new GraphCanvas(width);
  drawContainers(canvas, layout, ctx);
  // then edges, agent boxes (borders clean up line ends), arrowheads LAST
  const lanes: Map<string, number> = new Map();
  const arrows: Arrow[] = [];
  const detours = detourLanes(layout);
  for (const edge of layout.edges) {
    const from = layout.byId.get(edge.source);
    const to = layout.byId.get(edge.target);
    if (!from || !to) continue; // honest: an edge to an unknown node is not drawn as guesswork
    const detourLane = detours.get(edge.id);
    if (detourLane != null) {
      const columnRight = Math.max(...layout.placed.filter((p) => p.x === from.x).map((p) => p.x + p.w));
      arrows.push(drawDetour(canvas, from, to, edge.label, detourLane, columnRight));
      continue;
    }
    const laneKey = `${String(to.x)}:${to.x + to.w < from.x ? "back" : "fwd"}`;
    const lane = lanes.get(laneKey) ?? 0;
    lanes.set(laneKey, lane + 1);
    arrows.push(drawEdge(canvas, from, to, edge.label, lane, [...layout.placed, ...layout.containers.filter((c) => c.kind === "pod")]));
  }
  for (const p of layout.placed) drawNodeBox(canvas, p, ctx);
  for (const a of arrows) canvas.set(a.x, a.y, a.ch, a.token, true);
  drawClipIndicator(canvas, layout, width);
  return canvas;
}

/** MR8 width-clip honesty: the view never quietly loses right-side nodes —
 * an INDICATOR only (founder-scoped: no scroll, no rework, no cap) */
export function drawClipIndicator(canvas: GraphCanvas, layout: GraphLayout, width: number): void {
  if (!layout.clipped) return;
  const label = " content clipped ▸ ";
  canvas.text(Math.max(width - label.length, 0), 0, label, "warn", true);
}
