import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { parseGraphSnapshotInput, GraphInputError, GRAPH_BODY_MAX_BYTES } from "./graph-snapshot-input.js";
import { createRouteApp } from "../middleware/json-body-error.js";
import { seatCredentialAnswer } from "./require-sender-identity.js";
import type { SeatCredentialAnswer } from "../domain/seat-identity/seat-credentials.js";
import type { EdgGraphStore } from "../domain/edg/edg-graph-store.js";
import { edgSnapshotWireOf } from "../domain/edg/edg-snapshot.js";
import { EdgSummaryFilterError, listEdgGraphs, parseEdgSummaryQueryEntries, summarizeEdgGraphs } from "../domain/edg/ports.js";
import {
  CODE_MODE_EXEC_BODY_MAX_BYTES,
  CodeModeExecInputError,
  parseCodeModeExecInvocationInput,
  type CodeModeExecStore,
  codeModeCallEvidence,
  claudeTranscriptCoversWindow,
  rolloutCoversWindow,
  usesNativeClaudeCodeMode,
  type ClaudeNativeReplReader,
  type CodexNativeExecReader,
} from "../domain/code-mode-exec/ports.js";
import { instantOf, type Clock } from "../domain/time-values.js";
import { seatOwnerRigOf } from "../domain/session-name.js";

async function readBody(
  c: Context,
  maxBytes: number = GRAPH_BODY_MAX_BYTES,
  tooLargeCode: string = "graph_body_too_large",
  tooLargeMessage: string = "Graph snapshot exceeds the body limit.",
): Promise<{ value: unknown } | { error: Response }> {
  const tooLarge = () => ({ error: c.json({ code: tooLargeCode, error: tooLargeMessage }, 413) });
  const length = Number(c.req.header("content-length"));
  if (Number.isFinite(length) && length > maxBytes) return tooLarge();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = c.req.raw.body?.getReader();
  if (reader) {
    for (;;) {
      const part: { done: boolean; value?: unknown } = await reader.read();
      if (part.done) break;
      if (!(part.value instanceof Uint8Array)) continue;
      total += part.value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => undefined); return tooLarge(); }
      chunks.push(part.value);
    }
  }
  try { return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) }; }
  catch { return { error: c.json({ code: "invalid_graph_json", error: "Request body must be JSON." }, 400) }; }
}

/** Read and record the daemon's EDG mirror through the domain-owned store. */
export function graphRoutes(
  store: EdgGraphStore,
  opts: {
    clock: Clock;
    resolveSessionCodeMode?: (ownerSession: string) => boolean | null;
    codeExecStore?: CodeModeExecStore | undefined;
    codexNativeExecReader?: CodexNativeExecReader | undefined;
    claudeNativeReplReader?: ClaudeNativeReplReader | undefined;
    resolveSeatRuntime?: (nodeId: string) => string | null;
    resolveSeatCredential?: (c: Context) => SeatCredentialAnswer;
    /** review-282b F2: the runtime of a graph owner's seat on record; null when none is on record. */
    resolveSessionRuntime?: (ownerSession: string) => string | null;
  },
): Hono {
  const resolveSessionCodeMode = opts.resolveSessionCodeMode;
  const codeExecStore = opts.codeExecStore;
  const codexNativeExecReader = opts.codexNativeExecReader;
  const claudeNativeReplReader = opts.claudeNativeReplReader;
  const resolveSeatRuntime = opts.resolveSeatRuntime;
  const resolveSeatCredential = opts.resolveSeatCredential ?? seatCredentialAnswer;
  const app = createRouteApp();
  app.post("/code-exec", async c => {
    // review-262 F1: require a verified live seat credential; derive ownerSession, rigId, and runtime from it rather than trusting the body.
    const credential = resolveSeatCredential(c);
    if (credential.kind !== "seat") {
      const status = credential.kind === "absent" ? 401 : 403;
      return c.json(
        {
          code: "seat_credential_required",
          error:
            credential.kind === "absent"
              ? "A live seat credential (X-OpenRig-Seat-Credential) is required to record openrig_code_exec invocations."
              : `Seat credential is ${credential.kind}; openrig_code_exec invocation was refused.`,
        },
        status,
      );
    }
    if (!codeExecStore) {
      return c.json({ code: "code_exec_store_unavailable", error: "Code Mode invocation store is unavailable." }, 503);
    }
    const body = await readBody(c, CODE_MODE_EXEC_BODY_MAX_BYTES, "code_exec_body_too_large", "Code Mode invocation payload exceeds the body limit.");
    if ("error" in body) return body.error;
    try {
      const ownerSession = credential.sessionName;
      const rigId = seatOwnerRigOf(ownerSession) ?? null;
      const runtime = resolveSeatRuntime ? resolveSeatRuntime(credential.seat) : null;
      const invocation = parseCodeModeExecInvocationInput(body.value, {
        nowIso: opts.clock.now(),
        authenticated: { ownerSession, rigId, runtime },
        mintId: randomUUID,
      });
      const outcome = codeExecStore.recordInvocation(invocation);
      return c.json({ ok: true, outcome, invocationId: invocation.invocationId }, 200);
    } catch (error) {
      if (error instanceof CodeModeExecInputError) {
        return c.json({ code: "invalid_code_exec_invocation", error: error.message }, 400);
      }
      return c.json({ code: "code_exec_store_unavailable", error: "Code Mode invocation could not be written." }, 503);
    }
  });
  app.post("/record", async c => {
    const body = await readBody(c);
    if ("error" in body) return body.error;
    try {
      const { snapshot, codeModeExplicit } = parseGraphSnapshotInput(body.value);
      const result = store.recordSnapshot(snapshot, {
        codeModeExplicit,
        ...(resolveSessionCodeMode ? { resolveSessionCodeMode } : {}),
        // workspaces-q082e: an in-seat graph recorded without a rig is owned by the rig of its seat owner (member@rig); a human-class or
        // external owner is no seat and gets no rig (R147 F1).
        resolveSessionRig: (ownerSession: string) => seatOwnerRigOf(ownerSession) ?? null,
      });
      if (result.kind === "invalid") return c.json({ code: "invalid_graph_snapshot", error: "Invalid graph snapshot." }, 400);
      if (result.kind === "conflict") return c.json({ code: "graph_snapshot_conflict", reason: result.reason }, 409);
      return c.json({ ok: true, outcome: result.kind }, 200);
    } catch (error) {
      if (error instanceof GraphInputError) return c.json({ code: "invalid_graph_snapshot", error: error.message }, 400);
      return c.json({ code: "graphs_unavailable", error: "Graph records could not be written." }, 503);
    }
  });
  app.get("/summary", async c => {
    let filter;
    try {
      const searchParams = new URL(c.req.url).searchParams;
      filter = parseEdgSummaryQueryEntries(searchParams.entries(), opts.clock.now());
    } catch (error) {
      if (error instanceof EdgSummaryFilterError) {
        return c.json({ code: "invalid_graph_summary_query", error: error.message }, 400);
      }
      return c.json({ code: "invalid_graph_summary_query", error: "Invalid graph summary query." }, 400);
    }
    try {
      const invocations = codeExecStore ? codeExecStore.listInvocations() : [];
      const nativeRead = codexNativeExecReader ? codexNativeExecReader.readNativeExec() : null;
      const claudeRead = claudeNativeReplReader
        ? await claudeNativeReplReader.readNativeRepl({ rig: filter.rig, seat: filter.seat, sinceIso: filter.sinceIso === null ? null : instantOf(new Date(filter.sinceIso)) })
        : null;
      const runtimeOf = (ownerSession: string): string | null => opts.resolveSessionRuntime?.(ownerSession) ?? null;
      // review-282 F2: each live Codex seat's rollout coverage, judged against this summary's window by the code-mode-exec rule.
      const rolloutCoverage = (nativeRead?.coverage ?? []).map((entry) => ({
        rigId: entry.rigId,
        ownerSession: entry.ownerSession,
        status: entry.status,
        windowCovered: rolloutCoversWindow(entry, filter.sinceIso),
      }));
      // review-282b F2: whether an owner's zero real calls is measured is decided by the code-mode-exec rule from what was read.
      const evidenceOf = (ownerSession: string | null): "complete" | "unknown" => codeModeCallEvidence({
        ownerSession,
        runtime: ownerSession !== null ? runtimeOf(ownerSession) : null,
        storeAvailable: codeExecStore !== undefined,
        nativeRead,
        claudeRead,
        sinceIso: filter.sinceIso,
      });
      // review-282b census (a)+(b): a count nobody could read is reported unavailable (null), never 0.
      const availability = {
        codeExec: codeExecStore ? "complete" as const : "unavailable" as const,
        codexNativeExec: nativeRead === null ? "unavailable" as const : nativeRead.enumeration === "complete" ? "complete" as const : "unreadable" as const,
      };
      // workspaces-vf4pb.5: Claude Code's native cells, with each live Claude seat's transcript coverage judged by the same window rule.
      const claudeNative = {
        availability: claudeRead === null ? "unavailable" as const : claudeRead.enumeration,
        facts: claudeRead?.facts ?? [],
        coverage: (claudeRead?.coverage ?? []).map((entry) => ({
          rigId: entry.rigId,
          ownerSession: entry.ownerSession,
          status: entry.status,
          windowCovered: claudeTranscriptCoversWindow(entry, filter.sinceIso),
        })),
        isClaudeSeat: (ownerSession: string): boolean => usesNativeClaudeCodeMode(runtimeOf(ownerSession)),
      };
      return c.json(summarizeEdgGraphs(store, filter, invocations, nativeRead?.cells ?? [], rolloutCoverage, evidenceOf, availability, claudeNative));
    } catch { return c.json({ code: "graphs_unavailable", error: "Graph records could not be read." }, 503); }
  });
  // workspaces-q082e: read-only listing of the graphs the summary counts (same query keys, same window rule), so a census of
  // fallbacks reads ids and causes through the API instead of a run folder.
  app.get("/", c => {
    let filter;
    try {
      filter = parseEdgSummaryQueryEntries(new URL(c.req.url).searchParams.entries(), opts.clock.now());
    } catch (error) {
      return c.json({ code: "invalid_graph_list_query", error: error instanceof EdgSummaryFilterError ? error.message : "Invalid graph list query." }, 400);
    }
    try {
      return c.json(listEdgGraphs(store, filter));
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
