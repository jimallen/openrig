import { transportSendBudgetMs } from "@openrig/daemon/transport-budget";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { DaemonConnectionError, type DaemonClient, type DaemonResponse } from "./client.js";
import { isGuidedRedirect, refusalHintLine } from "./daemon-refusal.js";
import { renderDaemonTransportError } from "./cli-error.js";
import { shellWord } from "@openrig/daemon/command-text";
import { CLI_VERSION } from "./version.js";
import { buildUpBody } from "./up-request.js";
import { ADD_MEMBER_TIMEOUT_MS } from "./commands/add.js";
import { LONG_RUNNING_TIMEOUT_MS as LONG_RUNNING_DOWN_TIMEOUT_MS } from "./commands/down.js";

/**
 * workspaces-o9o.169: a write tool's failure, rendered by the CLI's own transport-error renderer so a lost reply reads as an
 * UNKNOWN outcome with the exact re-read, and a refused connection as not delivered; the tool result is never the bare message.
 */
function writeToolError(err: unknown, recheck: string): { content: { type: "text"; text: string }[]; isError: true } {
  if (err instanceof DaemonConnectionError && !err.recheck) err.recheck = recheck;
  const lines: string[] = [];
  if (renderDaemonTransportError(err, { out: (l) => lines.push(l), err: (l) => lines.push(l), json: false })) {
    return { content: [{ type: "text" as const, text: lines.join("\n") }], isError: true as const };
  }
  return { content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }], isError: true as const };
}

const LONG_RUNNING_UP_TIMEOUT_MS = 120_000;

interface TextResult extends Record<string, unknown> {
  content: { type: "text"; text: string }[];
  isError?: true;
}

/**
 * Maps a DaemonResponse to MCP tool result.
 * Three error levels: HTTP status, in-body errors, and structural failure fields.
 * @param res - DaemonResponse from DaemonClient
 * @param structuralCheck - optional extra check for tool-specific structural failures
 * @returns MCP tool result
 */
function mapResult(
  res: DaemonResponse<unknown>,
  structuralCheck?: (data: Record<string, unknown>) => boolean,
): TextResult {
  const text = JSON.stringify(res.data);

  // Level 1: HTTP error
  if (res.status >= 400) {
    return { content: [{ type: "text", text }], isError: true };
  }

  // Level 1b: Guided 2xx/3xx daemon refusal
  if (isGuidedRedirect(res) || refusalHintLine(res.data) !== null) {
    return { content: [{ type: "text", text }], isError: true };
  }

  const data = res.data as Record<string, unknown>;

  // Level 2: In-body error/errors fields
  if (data["error"] || (Array.isArray(data["errors"]) && data["errors"].length > 0)) {
    return { content: [{ type: "text", text }], isError: true };
  }

  // Level 3: Tool-specific structural failure
  if (structuralCheck && structuralCheck(data)) {
    return { content: [{ type: "text", text }], isError: true };
  }

  return { content: [{ type: "text", text }] };
}

/**
 * Creates an MCP server wrapping the daemon HTTP API.
 * @param client - DaemonClient connected to the daemon
 * @returns McpServer instance (not yet connected to a transport)
 */
export function createMcpServer(client: DaemonClient): McpServer {
  const server = new McpServer({
    name: "openrig",
    version: CLI_VERSION,
  });

  // 1. rig_up — bootstrap/bundle install
  server.registerTool(
    "rig_up",
    {
      description: "Bootstrap a rig from a spec or bundle",
      inputSchema: {
        sourceRef: z.string().describe("Path to .yaml rig spec or .rigbundle"),
        plan: z.boolean().optional().describe("Plan mode — preview without executing"),
        autoApprove: z.boolean().optional().describe("Auto-approve trusted actions"),
        targetRoot: z.string().optional().describe("Target root directory for package installation"),
      },
    },
    async ({ sourceRef, plan, autoApprove, targetRoot }) => {
      try {
        const res = await client.post(
          "/api/up",
          buildUpBody({ sourceRef, plan: plan ?? false, autoApprove: autoApprove ?? false, targetRoot }),
          plan ? undefined : { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS },
        );
        return mapResult(res);
      } catch (err) {
        return writeToolError(err, "rig ps -A");
      }
    },
  );

  // 2. rig_down — rig teardown
  server.registerTool(
    "rig_down",
    {
      description: "Tear down a rig",
      inputSchema: {
        rigId: z.string().describe("Rig identifier to tear down"),
        delete: z.boolean().optional().describe("Delete rig record after stopping"),
        force: z.boolean().optional().describe("Kill sessions immediately"),
        snapshot: z.boolean().optional().describe("Take snapshot before teardown"),
      },
    },
    async (params) => {
      try {
        const res = await client.post("/api/down", {
          rigId: params.rigId,
          delete: params.delete ?? false,
          force: params.force ?? false,
          snapshot: params.snapshot ?? false,
        }, { timeoutMs: LONG_RUNNING_DOWN_TIMEOUT_MS });
        return mapResult(res);
      } catch (err) {
        return writeToolError(err, "rig ps -A");
      }
    },
  );

  // 3. rig_ps — list running rigs
  server.registerTool(
    "rig_ps",
    {
      description: "List rigs and their status",
      inputSchema: {},
    },
    async () => {
      try {
        const res = await client.get("/api/ps");
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 4. rig_status — daemon health
  server.registerTool(
    "rig_status",
    {
      description: "Check daemon health",
      inputSchema: {},
    },
    async () => {
      try {
        const res = await client.get("/healthz");
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 5. rig_snapshot_create — create snapshot
  server.registerTool(
    "rig_snapshot_create",
    {
      description: "Create a snapshot for a rig",
      inputSchema: {
        rigId: z.string().describe("Rig identifier"),
      },
    },
    async ({ rigId }) => {
      try {
        const res = await client.post(`/api/rigs/${encodeURIComponent(rigId)}/snapshots`, {});
        return mapResult(res);
      } catch (err) {
        return writeToolError(err, `rig snapshot list ${shellWord(rigId)}`);
      }
    },
  );

  // 6. rig_snapshot_list — list snapshots
  server.registerTool(
    "rig_snapshot_list",
    {
      description: "List snapshots for a rig",
      inputSchema: {
        rigId: z.string().describe("Rig identifier"),
      },
    },
    async ({ rigId }) => {
      try {
        const res = await client.get(`/api/rigs/${encodeURIComponent(rigId)}/snapshots`);
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 7. rig_restore — restore from snapshot
  server.registerTool(
    "rig_restore",
    {
      description: "Restore a rig from a snapshot",
      inputSchema: {
        rigId: z.string().describe("Rig identifier"),
        snapshotId: z.string().describe("Snapshot identifier"),
      },
    },
    async ({ rigId, snapshotId }) => {
      try {
        const res = await client.post(`/api/rigs/${encodeURIComponent(rigId)}/restore/${encodeURIComponent(snapshotId)}`, {});
        return mapResult(res);
      } catch (err) {
        return writeToolError(err, `rig ps --nodes --rig ${shellWord(rigId)}`);
      }
    },
  );

  // 10. rig_bundle_inspect — inspect a bundle
  server.registerTool(
    "rig_bundle_inspect",
    {
      description: "Inspect a .rigbundle file",
      inputSchema: {
        bundlePath: z.string().describe("Path to .rigbundle file"),
      },
    },
    async ({ bundlePath }) => {
      try {
        const res = await client.post("/api/bundles/inspect", { bundlePath });
        return mapResult(res, (data) => {
          // Structural failure: digest invalid or integrity check failed
          if (data["digestValid"] === false) return true;
          const integrity = data["integrityResult"] as { passed?: boolean } | undefined;
          if (integrity && integrity.passed === false) return true;
          return false;
        });
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 11. rig_agent_validate — validate an AgentSpec
  server.registerTool(
    "rig_agent_validate",
    {
      description: "Validate an AgentSpec (agent.yaml) from YAML text",
      inputSchema: {
        yaml: z.string().describe("YAML text of the agent spec"),
      },
    },
    async ({ yaml }) => {
      try {
        const res = await client.postText("/api/agents/validate", yaml);
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 12. rig_rig_validate — validate a RigSpec
  server.registerTool(
    "rig_rig_validate",
    {
      description: "Validate a RigSpec (rig.yaml) from YAML text",
      inputSchema: {
        yaml: z.string().describe("YAML text of the rig spec"),
      },
    },
    async ({ yaml }) => {
      try {
        const res = await client.postText("/api/rigs/import/validate", yaml);
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 13. rig_rig_nodes — node inventory for a rig
  server.registerTool(
    "rig_rig_nodes",
    {
      description: "Get node inventory for a rig — session names, status, attach commands, resume commands",
      inputSchema: {
        rigId: z.string().describe("Rig identifier"),
      },
    },
    async ({ rigId }) => {
      try {
        const res = await client.get(`/api/rigs/${encodeURIComponent(rigId)}/nodes`);
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 14. rig_send — send message to agent session
  server.registerTool(
    "rig_send",
    {
      description: "Send a message to an agent's terminal using reliable two-step send",
      inputSchema: {
        session: z.string().describe("Target session name (e.g. dev-impl@my-rig)"),
        text: z.string().describe("Message text to send"),
        verify: z.boolean().optional().describe("Verify delivery by checking pane content"),
        force: z.boolean().optional().describe("Send even if target appears mid-task"),
        waitForIdleSeconds: z.number().positive().optional().describe("Wait until explicit idle evidence before sending"),
      },
    },
    async ({ session, text, verify, force, waitForIdleSeconds }) => {
      try {
        if (force && waitForIdleSeconds !== undefined) {
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: "waitForIdleSeconds cannot be combined with force" }) }],
            isError: true,
          };
        }
        const waitForIdleMs = waitForIdleSeconds === undefined ? undefined : Math.ceil(waitForIdleSeconds * 1000);
        const res = await client.post("/api/transport/send", {
          session,
          text,
          verify,
          force,
          waitForIdleMs,
        }, transportSendOptions(waitForIdleMs));
        return mapResult(res);
      } catch (err) {
        return writeToolError(err, `rig capture ${shellWord(session)}`);
      }
    },
  );

  // 15. rig_capture — capture terminal output from agent session
  server.registerTool(
    "rig_capture",
    {
      description: "Capture terminal output from an agent session",
      inputSchema: {
        session: z.string().optional().describe("Session name (omit for multi-target with rig/pod)"),
        rig: z.string().optional().describe("Capture all sessions in a rig"),
        pod: z.string().optional().describe("Capture all sessions in a pod"),
        lines: z.number().optional().describe("Number of lines to capture (default: 20)"),
      },
    },
    async ({ session, rig, pod, lines }) => {
      try {
        const body: { session?: string; rig?: string; pod?: string; lines?: number } = {};
        if (session) body.session = session;
        if (rig) body.rig = rig;
        if (pod) body.pod = pod;
        if (lines) body.lines = lines;
        const res = await client.post("/api/transport/capture", body);
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 16. rig_chatroom_send — send message to rig chatroom
  server.registerTool(
    "rig_chatroom_send",
    {
      description: "Send a message to a rig's chatroom",
      inputSchema: {
        rigName: z.string().describe("Rig name to send message to"),
        body: z.string().describe("Message body"),
        sender: z.string().optional().describe("(deprecated, ignored) the sender is derived from the seat env (X-OpenRig-Session, stamped by the MCP server's DaemonClient); the chat route derives it from the transport header"),
      },
    },
    async ({ rigName, body }) => {
      try {
        // Resolve rig name → ID
        const summaryRes = await client.get<{ id: string; name: string }[] | null | undefined>("/api/rigs/summary");
        if (summaryRes.status >= 400 || isGuidedRedirect(summaryRes) || refusalHintLine(summaryRes.data) !== null || (summaryRes.data != null && !Array.isArray(summaryRes.data))) {
          return { ...mapResult(summaryRes), isError: true as const };
        }
        const matches = (summaryRes.data ?? []).filter((r) => r.name === rigName);

        const [onlyMatch] = matches;
        if (onlyMatch === undefined) {
          return { content: [{ type: "text" as const, text: JSON.stringify({ error: `Rig '${rigName}' not found` }) }], isError: true as const };
        }
        if (matches.length > 1) {
          return { content: [{ type: "text" as const, text: JSON.stringify({ error: `Rig '${rigName}' is ambiguous — ${String(matches.length)} rigs share that name` }) }], isError: true as const };
        }

        const rigId = onlyMatch.id;
        // P21: no body sender — the daemon derives it from the transport header (X-OpenRig-Session,
        // stamped by the MCP server's DaemonClient from its seat env). A hardcoded 'mcp' differing from the
        // header would be SUPERSEDED by it (transport:v1), not persisted (P18: the 409 mismatch is retired).
        const res = await client.post(`/api/rigs/${encodeURIComponent(rigId)}/chat/send`, {
          body,
        });
        return mapResult(res);
      } catch (err) {
        return writeToolError(err, `rig chatroom history ${shellWord(rigName)}`);
      }
    },
  );

  // 17. rig_chatroom_watch — get recent chatroom history for a rig
  server.registerTool(
    "rig_chatroom_watch",
    {
      description: "Get recent chatroom messages for a rig (MCP returns history, not streaming)",
      inputSchema: {
        rigName: z.string().describe("Rig name"),
      },
    },
    async ({ rigName }) => {
      try {
        // Resolve rig name → ID
        const summaryRes = await client.get<{ id: string; name: string }[] | null | undefined>("/api/rigs/summary");
        if (summaryRes.status >= 400 || isGuidedRedirect(summaryRes) || refusalHintLine(summaryRes.data) !== null || (summaryRes.data != null && !Array.isArray(summaryRes.data))) {
          return { ...mapResult(summaryRes), isError: true as const };
        }
        const matches = (summaryRes.data ?? []).filter((r) => r.name === rigName);

        const [onlyMatch] = matches;
        if (onlyMatch === undefined) {
          return { content: [{ type: "text" as const, text: JSON.stringify({ error: `Rig '${rigName}' not found` }) }], isError: true as const };
        }
        if (matches.length > 1) {
          return { content: [{ type: "text" as const, text: JSON.stringify({ error: `Rig '${rigName}' is ambiguous — ${String(matches.length)} rigs share that name` }) }], isError: true as const };
        }

        const rigId = onlyMatch.id;
        const res = await client.get(`/api/rigs/${encodeURIComponent(rigId)}/chat/history?limit=20`);
        return mapResult(res);
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true as const };
      }
    },
  );

  // 18. rig_add — add a single member to an existing pod (the add_member
  // converge op). Agent parity for `rig add`: the ergonomics live ON the
  // converge interface, so every future reshape verb inherits this surface.
  server.registerTool(
    "rig_add",
    {
      description: "Add a single member to an existing pod in a running rig (the add_member converge op). Identity-migration-free: mints a fresh seat, nothing existing re-keys.",
      inputSchema: {
        rigId: z.string().describe("Target rig identifier"),
        podNamespace: z.string().describe("Namespace of the existing pod to add the member to"),
        member: z.record(z.string(), z.unknown()).describe("Member fragment with spec snake_case fields: id, runtime, agent_ref, profile, cwd (and optional model, codex_config_profile, restore_policy, label)"),
        edges: z.array(z.object({ from: z.string(), to: z.string(), kind: z.string() })).optional().describe("Optional pod-local edges (from/to are member ids within the pod; resolved against the new member + existing pod-mates)"),
        rigRoot: z.string().optional().describe("Root directory for agent resolution"),
        task: z.string().optional().describe("The task this seat is added for (an open task id, for example a bead id). Required by the daemon: an add with no task is refused task_required; with a task tracker configured, one it does not report open for the new seat is refused task_not_open, and one it cannot check task_unknown. Same as `rig add --task`"),
        cultureFile: z.string().optional().describe("Absolute path to the rig's own culture file (CULTURE.md); the rig does not remember it, so name it to give the added seat the rig's culture. Same as `rig add --culture`, but must be absolute: an MCP caller shares no working directory with the daemon. The daemon API caller is trusted to name any readable file (its content is injected into the seat); the checks guard against accidents and swaps, not a hostile caller: only a regular, single-link file of at most 256 KiB is accepted, re-checked at every delivery, restore and relaunch (the remaining window is a content swap of a regular file)"),
      },
    },
    async ({ rigId, podNamespace, member, edges, rigRoot, task, cultureFile }) => {
      try {
        if (cultureFile !== undefined && !isAbsolute(cultureFile)) {
          return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, code: "validation_failed", error: `cultureFile must be an absolute path (got ${JSON.stringify(cultureFile)}). Nothing was added.` }) }], isError: true as const };
        }
        const body: Record<string, unknown> = { member };
        if (edges) body["edges"] = edges;
        if (rigRoot) body["rigRoot"] = rigRoot;
        if (task !== undefined) body["task"] = task;
        if (cultureFile !== undefined) body["cultureFile"] = cultureFile;
        const res = await client.post(
          `/api/rigs/${encodeURIComponent(rigId)}/pods/${encodeURIComponent(podNamespace)}/members`,
          body,
          { timeoutMs: ADD_MEMBER_TIMEOUT_MS },
        );
        // Structural failure: the add persisted (201) but the new node did not
        // fully launch (failed / attention_required) — surface it as an error so
        // the agent knows the seat is not live, mirroring the CLI non-zero exit.
        return mapResult(res, (data) => {
          const result = data["result"] as { node?: { status?: string } } | undefined;
          return result?.node?.status !== undefined && result.node.status !== "launched";
        });
      } catch (err) {
        return writeToolError(err, `rig ps --nodes --rig ${shellWord(rigId)}`);
      }
    },
  );

  return server;
}

/** hc-w45: the wait for a send is the shared rule (the daemon's own bound plus a margin), not the client's 5 s read default. */
function transportSendOptions(waitForIdleMs: number | undefined): { timeoutMs: number } {
  return { timeoutMs: transportSendBudgetMs(waitForIdleMs) };
}
