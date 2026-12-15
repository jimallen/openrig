import type { Context, Hono } from "hono";
import { parseGraphSnapshotInput, GraphInputError, GRAPH_BODY_MAX_BYTES } from "./graph-snapshot-input.js";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { EdgGraphStore } from "../domain/edg/edg-graph-store.js";
import { edgSnapshotWireOf } from "../domain/edg/edg-snapshot.js";
import { EdgSummaryFilterError, parseEdgSummaryQueryEntries, summarizeEdgGraphs } from "../domain/edg/ports.js";

async function readBody(c: Context): Promise<{ value: unknown } | { error: Response }> {
  const tooLarge = () => ({ error: c.json({ code: "graph_body_too_large", error: "Graph snapshot exceeds the body limit." }, 413) });
  const length = Number(c.req.header("content-length"));
  if (Number.isFinite(length) && length > GRAPH_BODY_MAX_BYTES) return tooLarge();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = c.req.raw.body?.getReader();
  if (reader) {
    for (;;) {
      const part: { done: boolean; value?: unknown } = await reader.read();
      if (part.done) break;
      if (!(part.value instanceof Uint8Array)) continue;
      total += part.value.byteLength;
      if (total > GRAPH_BODY_MAX_BYTES) { await reader.cancel().catch(() => undefined); return tooLarge(); }
      chunks.push(part.value);
    }
  }
  try { return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) }; }
  catch { return { error: c.json({ code: "invalid_graph_json", error: "Request body must be JSON." }, 400) }; }
}

/** Read and record the daemon's EDG mirror through the domain-owned store. */
export function graphRoutes(
  store: EdgGraphStore,
  opts?: { now?: () => Date; resolveSessionCodeMode?: (ownerSession: string) => boolean | null },
): Hono {
  const now = opts?.now ?? (() => new Date());
  const resolveSessionCodeMode = opts?.resolveSessionCodeMode;
  const app = createRouteApp();
  app.post("/record", async c => {
    const body = await readBody(c);
    if ("error" in body) return body.error;
    try {
      const { snapshot, codeModeExplicit } = parseGraphSnapshotInput(body.value);
      if (!codeModeExplicit && snapshot.graph.ownerSession !== null && resolveSessionCodeMode) {
        snapshot.graph.codeMode = resolveSessionCodeMode(snapshot.graph.ownerSession);
      }
      const result = store.recordSnapshot(snapshot);
      if (result.kind === "conflict") return c.json({ code: "graph_snapshot_conflict", reason: result.reason }, 409);
      return c.json({ ok: true, outcome: result.kind }, 200);
    } catch (error) {
      if (error instanceof GraphInputError) return c.json({ code: "invalid_graph_snapshot", error: error.message }, 400);
      return c.json({ code: "graphs_unavailable", error: "Graph records could not be written." }, 503);
    }
  });
  app.get("/summary", c => {
    let filter;
    try {
      const searchParams = new URL(c.req.url).searchParams;
      filter = parseEdgSummaryQueryEntries(searchParams.entries(), now().toISOString());
    } catch (error) {
      if (error instanceof EdgSummaryFilterError) {
        return c.json({ code: "invalid_graph_summary_query", error: error.message }, 400);
      }
      return c.json({ code: "invalid_graph_summary_query", error: "Invalid graph summary query." }, 400);
    }
    try {
      return c.json(summarizeEdgGraphs(store, filter));
    } catch { return c.json({ code: "graphs_unavailable", error: "Graph records could not be read." }, 503); }
  });
  app.get("/:graphId", c => {
    try {
      const graph = store.getGraph(c.req.param("graphId"));
      if (!graph) return c.json({ code: "graph_not_found", error: "Graph was not found." }, 404);
      return c.json(edgSnapshotWireOf({ graph, executions: store.listExecutions(graph.graphId), certificates: store.listCertificates(graph.graphId) }));
    } catch { return c.json({ code: "graphs_unavailable", error: "Graph records could not be read." }, 503); }
  });
  return app;
}
