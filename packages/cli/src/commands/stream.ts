import { Command } from "commander";
import { guidedRedirectPolicy, redirectPolicyFetch } from "@openrig/daemon/credential-transport";
import { DaemonClient } from "../client.js";
import { daemonResponseExitCode, decodeRefusalPayload, formatHumanRefusal, isDaemonServerError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/**
 * `rig stream` — coordination primitive L1 commands (PL-004 Phase A).
 *
 * Backed by `/api/stream`. Operates only via the daemon HTTP API.
 * Does NOT touch the POC `rigx-stream-proto` filesystem state.
 */

export interface StreamDeps extends StatusDeps {
  fetchImpl?: typeof fetch;
}

interface WatchedStreamItem {
  tsEmitted: string;
  sourceSession: string;
  body: string;
  [key: string]: unknown;
}

async function withClient<T>(
  deps: StreamDeps,
  fn: (client: DaemonClient) => Promise<T>,
  json?: boolean,
): Promise<T | undefined> {
  const status = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(status, { json: Boolean(json) })) return undefined;
  const client = deps.clientFactory(getDaemonUrl(status));
  return fn(client);
}

function printResult(json: boolean, body: unknown, status: number): void {
  if (reportGuidedRedirect({ status, data: body }, json)) return;
  if (json && printJsonRefusal(body)) return;
  if (!json && refusalHintLine(body) !== null) {
    console.error(formatHumanRefusal(body, status));
    printRefusalHint(body);
    process.exitCode = isDaemonServerError({ status, data: body }) ? 2 : 1;
    return;
  }
  if (json) {
    console.log(JSON.stringify(body));
  } else {
    console.log(JSON.stringify(body, null, 2));
  }
  const exitCode = daemonResponseExitCode({ status, data: body });
  if (exitCode !== 0) process.exitCode = exitCode;
}

function isWatchedStreamItem(value: unknown): value is WatchedStreamItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item["tsEmitted"] === "string"
    && typeof item["sourceSession"] === "string"
    && typeof item["body"] === "string";
}

function printWatchData(data: string, json: boolean): void {
  try {
    const item = JSON.parse(data) as unknown;
    if (!isWatchedStreamItem(item)) return;
    if (json) console.log(JSON.stringify(item));
    else console.log(`[${item.tsEmitted} ${item.sourceSession}] ${item.body}`);
  } catch {
    // The daemon emits one JSON item per data line. Ignore malformed frames.
  }
}

async function consumeWatch(body: ReadableStream<Uint8Array>, json: boolean): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const consumeLines = (flush: boolean): void => {
    const lines = buffer.split("\n");
    buffer = flush ? "" : (lines.pop() ?? "");
    for (const rawLine of lines) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith("data:")) printWatchData(line.slice(5).trim(), json);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      consumeLines(false);
    }
    buffer += decoder.decode();
    if (buffer) {
      buffer += "\n";
      consumeLines(true);
    }
  } finally {
    reader.releaseLock();
  }
}

export function streamCommand(depsOverride?: StreamDeps): Command {
  const cmd = new Command("stream").description("Coordination L1 — append-only intake stream");
  const getDeps = (): StreamDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    .command("emit")
    .description("Append a stream item")
    .requiredOption("--source <session>", "Source session (e.g. dev-build@starter)")
    .requiredOption("--body <text>", "Stream item body")
    .option("--hint-destination <session>", "Hint at intended destination seat")
    .option("--hint-type <type>", "Hint type (e.g. review, handoff, idea)")
    .option("--hint-urgency <urgency>", "Hint urgency (routine, urgent, critical)")
    .option("--hint-tags <tags>", "Comma-separated hint tags")
    .option("--format <fmt>", "Observation body format")
    .option("--interrupt", "Mark item as interrupting")
    .option("--id <streamItemId>", "Idempotent stream_item_id (skip if not provided)")
    .option("--json", "JSON output for agents")
    .action(async (opts: {
      source: string;
      body: string;
      hintDestination?: string;
      hintType?: string;
      hintUrgency?: string;
      hintTags?: string;
      format?: string;
      interrupt?: boolean;
      id?: string;
      json?: boolean;
    }) => {
      const deps = getDeps();
      const tags = opts.hintTags ? opts.hintTags.split(",").map((s) => s.trim()).filter(Boolean) : null;
      await withClient(deps, async (client) => {
        const res = await client.post<Record<string, unknown>>("/api/stream/emit", {
          streamItemId: opts.id,
          sourceSession: opts.source,
          body: opts.body,
          ...(opts.format ? { format: opts.format } : {}),
          hintDestination: opts.hintDestination ?? null,
          hintType: opts.hintType ?? null,
          hintUrgency: opts.hintUrgency ?? null,
          hintTags: tags,
          interrupt: opts.interrupt ?? false,
        });
        printResult(opts.json ?? false, res.data, res.status);
      }, opts.json);
    });

  cmd
    .command("list")
    .description("List stream items chronologically")
    .option("--source <session>", "Filter by source session")
    .option("--hint-destination <session>", "Filter by hint destination")
    .option("--tag <tag>", "Filter by exact hint tag")
    .option("--since <iso>", "Include items emitted at or after this ISO timestamp")
    .option("--until <iso>", "Include items emitted at or before this ISO timestamp")
    .option("--limit <n>", "Result limit", "100")
    .option("--after <sortKey>", "Cursor pagination — return items after this sort key")
    .option("--include-archived", "Include archived items")
    .option("--json", "JSON output for agents")
    .action(async (opts: {
      source?: string;
      hintDestination?: string;
      tag?: string;
      since?: string;
      until?: string;
      limit: string;
      after?: string;
      includeArchived?: boolean;
      json?: boolean;
    }) => {
      const deps = getDeps();
      const params = new URLSearchParams();
      if (opts.source) params.set("sourceSession", opts.source);
      if (opts.hintDestination) params.set("hintDestination", opts.hintDestination);
      if (opts.tag) params.set("hintTag", opts.tag);
      if (opts.since) params.set("since", opts.since);
      if (opts.until) params.set("until", opts.until);
      if (opts.limit) params.set("limit", opts.limit);
      if (opts.after) params.set("afterSortKey", opts.after);
      if (opts.includeArchived) params.set("includeArchived", "true");
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/stream/list?${params.toString()}`);
        printResult(opts.json ?? false, res.data, res.status);
      }, opts.json);
    });

  cmd
    .command("watch")
    .description("Watch the stream (initial replay + live items)")
    .option("--json", "Emit one StreamItem JSON object per line")
    .action(async (opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        try {
          const streamFetch = redirectPolicyFetch(deps.fetchImpl ?? fetch, guidedRedirectPolicy);
          const res = await streamFetch(`${client.baseUrl}/api/stream/sse`, {
            headers: { Accept: "text/event-stream" },
          });
          if (!res.ok) {
            const rawBody = await res.text().catch(() => "");
            const payload = decodeRefusalPayload(rawBody);
            if (reportGuidedRedirect({ status: res.status, data: payload }, Boolean(opts.json))) return;
            if (opts.json && printJsonRefusal(payload)) return;
            if (!opts.json && refusalHintLine(payload) !== null) {
              console.error(`Watch failed (HTTP ${String(res.status)}): ${formatHumanRefusal(payload, res.status)}`);
              printRefusalHint(payload);
              process.exitCode = isDaemonServerError({ status: res.status, data: payload }) ? 2 : 1;
              return;
            }
            console.error(`Watch failed (HTTP ${String(res.status)})`);
            process.exitCode = isDaemonServerError({ status: res.status, data: null }) ? 2 : 1;
            return;
          }
          if (!res.body) {
            console.error("Watch failed: response body missing");
            process.exitCode = 2;
            return;
          }
          const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
          if (!contentType.includes("text/event-stream")) {
            const rawBody = await res.text().catch(() => "");
            const payload = decodeRefusalPayload(rawBody);
            if (opts.json && printJsonRefusal(payload)) return;
            if (!opts.json && refusalHintLine(payload) !== null) {
              console.error(formatHumanRefusal(payload, res.status));
              printRefusalHint(payload);
              process.exitCode = 1;
              return;
            }
            const replay: ReadableStream<Uint8Array> = new ReadableStream({
              start(controller) {
                if (rawBody.length > 0) controller.enqueue(new TextEncoder().encode(rawBody));
                controller.close();
              },
            });
            await consumeWatch(replay, Boolean(opts.json));
            return;
          }
          await consumeWatch(res.body, opts.json ?? false);
        } catch (err) {
          console.error(`Watch error: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 2;
        }
      }, opts.json);
    });

  cmd
    .command("show <streamItemId>")
    .description("Fetch one stream item by id")
    .option("--json", "JSON output for agents")
    .action(async (streamItemId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/stream/${encodeURIComponent(streamItemId)}`);
        printResult(opts.json ?? false, res.data, res.status);
      }, opts.json);
    });

  cmd
    .command("archive <streamItemId>")
    .description("Soft-archive a stream item (audit row preserved)")
    .option("--json", "JSON output for agents")
    .action(async (streamItemId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/stream/${encodeURIComponent(streamItemId)}/archive`, {});
        printResult(opts.json ?? false, res.data, res.status);
      }, opts.json);
    });

  return cmd;
}
