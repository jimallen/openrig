// Fork Primitive + Starter Agent Images v0 (PL-016) — `rig agent-image`
// CLI verb family. Parallel to `rig context` (the context-pack library,
// shipped in PL-014; grammar renamed from `rig context-pack` in Atom-7).
//
// Subcommands:
//   create   <source-session> --name <name>     — capture image from a live seat
//   list                                         — list all images
//   show     <name-or-id>                        — manifest + stats
//   preview  <name-or-id>                        — assembled preview + starter snippet
//   delete   <name-or-id> [--force]              — delete (subject to evidence guard)
//   pin      <name-or-id>                        — pin from prune
//   unpin    <name-or-id>                        — unpin
//   prune    [--force] [--dry-run] [--json]      — bulk delete evictable images
//   sync                                         — re-walk discovery roots

import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { daemonResponseExitCode, formatHumanRefusal, isDaemonRefusal, isGuidedRedirect, printHumanHealthRefusal, printJsonRefusal, refusalHintLines } from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl, GuidedHealthRefusalError, reportGuidedHealthRefusalError, statusGuardMessage } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import type { NativeRuntime } from "@openrig/daemon/runtime";

interface AgentImageEntryWire {
  id: string;
  kind: "agent-image";
  name: string;
  version: string;
  runtime: NativeRuntime;
  sourceSeat: string;
  sourceSessionId: string;
  notes: string | null;
  createdAt: string;
  sourceType: "user_file" | "workspace" | "builtin";
  sourcePath: string;
  /** The library root that holds this copy (workspaces-p646); --root takes it when two roots hold the same id. */
  libraryRoot: string;
  relativePath: string;
  updatedAt: string;
  manifestEstimatedTokens: number | null;
  derivedEstimatedTokens: number;
  files: {
    path: string;
    role: string;
    summary: string | null;
    absolutePath: string | null;
    bytes: number | null;
    estimatedTokens: number | null;
  }[];
  sourceResumeToken: string;
  stats: {
    forkCount: number;
    lastUsedAt: string | null;
    estimatedSizeBytes: number;
    lineage: string[];
  };
  lineage: string[];
  pinned: boolean;
}

interface PreviewWire extends Omit<AgentImageEntryWire, "sourcePath" | "libraryRoot" | "relativePath" | "updatedAt" | "kind" | "sourceResumeToken" | "sourceType"> {
  starterSnippet: string;
}

interface PruneWire {
  dryRun: boolean;
  forced?: boolean;
  protected?: {
    imageId: string;
    imageName: string;
    imageVersion: string;
    reasons: string[];
    references: string[];
  }[];
  evictable?: { imageId: string; imageName: string; imageVersion: string }[];
  deleted?: string[];
  errors?: { imageId: string; error: string; message?: string }[];
}

class GuidedDaemonRefusalError extends Error {
  readonly response: { status: number; data: unknown };
  constructor(response: { status: number; data: unknown }) {
    const hints = refusalHintLines(response.data);
    const msg = formatHumanRefusal(response.data, response.status);
    super(hints.length > 0 ? `${msg}\n${hints.join("\n")}` : msg);
    this.response = response;
    this.name = "GuidedDaemonRefusalError";
  }
}

function throwIfGuidedRefusal(response: { status: number; data: unknown }): void {
  if (isGuidedRedirect(response) || isDaemonRefusal(response)) {
    throw new GuidedDaemonRefusalError(response);
  }
}

function handleAgentImageError(err: unknown, json?: boolean): void {
  if (reportGuidedHealthRefusalError(err, json)) return;
  if (!json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
  if (err instanceof GuidedDaemonRefusalError) {
    if (json && printJsonRefusal(err.response.data)) {
      const code = daemonResponseExitCode(err.response);
      process.exitCode = code === 0 ? 1 : code;
      return;
    }
    console.error(err.message);
    const code = daemonResponseExitCode(err.response);
    process.exitCode = code === 0 ? 1 : code;
    return;
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

function errorFieldFromData(data: unknown, key: "error" | "message"): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  if (key === "message") {
    return "message" in data && typeof data.message === "string" ? data.message : undefined;
  }
  return "error" in data && typeof data.error === "string" ? data.error : undefined;
}

/** workspaces-p646: the `?root=` query naming which library root's copy an id means, or "" when none was given. */
function rootQuery(root: string | undefined): string {
  return root === undefined ? "" : `?root=${encodeURIComponent(root)}`;
}

/**
 * The one image a name or id names. An id two library roots hold names neither (workspaces-p646): it is refused unless --root names
 * one of them, and the same root is then passed to every later call.
 */
async function resolveImage(client: DaemonClient, nameOrId: string, root?: string): Promise<AgentImageEntryWire> {
  if (nameOrId.startsWith("agent-image:")) {
    const res = await client.get<AgentImageEntryWire>(`/api/agent-images/library/${encodeURIComponent(nameOrId)}${rootQuery(root)}`);
    throwIfGuidedRefusal(res);
    if (res.status === 200) return res.data;
    if (res.status === 404) throw new Error(`Agent image '${nameOrId}' not found in library${root === undefined ? "" : ` root '${root}'`}. Run 'rig agent-image list' to see what's installed.`);
    const message = errorFieldFromData(res.data, "message");
    if (res.status === 409 && message) throw new Error(`${message} Pass --root <library root> to name one.`);
    throw new Error(`Daemon returned HTTP ${String(res.status)} for /api/agent-images/library/${nameOrId}`);
  }
  const res = await client.get<AgentImageEntryWire[] | null | undefined>("/api/agent-images/library");
  throwIfGuidedRefusal(res);
  if (res.status !== 200) throw new Error(`Daemon returned HTTP ${String(res.status)} for /api/agent-images/library`);
  const matches = (res.data ?? []).filter((e) => e.name === nameOrId && (root === undefined || e.libraryRoot === root));
  const [first] = matches;
  if (first === undefined) {
    throw new Error(`Agent image '${nameOrId}' not found in library${root === undefined ? "" : ` root '${root}'`}. Run 'rig agent-image list' to see what's installed.`);
  }
  const ids = new Set(matches.map((m) => m.id));
  if (ids.size > 1) {
    const versions = matches.map((m) => m.version).join(", ");
    throw new Error(`Agent image '${nameOrId}' is ambiguous (versions: ${versions}). Use 'agent-image:${nameOrId}:<version>'.`);
  }
  if (matches.length > 1) {
    const roots = matches.map((m) => m.libraryRoot).join(", ");
    throw new Error(`Agent image '${first.id}' is held by ${String(matches.length)} library roots (${roots}). Pass --root <library root> to name one.`);
  }
  return first;
}

export function agentImageCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("agent-image")
    .description("Browse, snapshot, and manage agent images (PL-016)")
    .addHelpText("after", `
Examples:
  rig agent-image list
  rig agent-image show driver-release-primed
  rig agent-image create dev-build@starter --name driver-release-primed --notes "after review"
  rig agent-image preview driver-release-primed
  rig agent-image pin driver-release-primed
  rig agent-image prune --dry-run
  rig agent-image delete driver-release-primed --force
`);

  const getDeps = (): StatusDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  async function getClient(): Promise<DaemonClient> {
    const deps = getDeps();
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (status.state !== "running" || status.healthy === false) {
      // B8-1b: epistemic-matched language via the one helper (down ≠ busy).
      const gm = statusGuardMessage(status);
      const msg = `${gm.fact} ${gm.action}`;
      if (status.healthRefusal !== undefined) throw new GuidedHealthRefusalError(status.healthRefusal, msg);
      throw new Error(msg);
    }
    return deps.clientFactory(getDaemonUrl(status));
  }

  cmd.command("list")
    .description("List all agent images in the library")
    .option("--runtime <runtime>", "Filter by runtime (claude-code | codex)")
    .option("--json", "JSON output")
    .action(async (opts: { runtime?: string; json?: boolean }) => {
      try {
        const client = await getClient();
        const res = await client.get<AgentImageEntryWire[] | null | undefined>("/api/agent-images/library");
        throwIfGuidedRefusal(res);
        if (res.status !== 200) throw new Error(`Daemon returned HTTP ${String(res.status)}`);
        let entries = res.data ?? [];
        if (opts.runtime) entries = entries.filter((e) => e.runtime === opts.runtime);
        if (opts.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }
        if (entries.length === 0) {
          console.log("No agent images. Capture one with: rig agent-image create <source-session> --name <name>");
          return;
        }
        for (const e of entries) {
          const pinned = e.pinned ? " 📌" : "";
          const rawVersion: unknown = e.version;
          console.log(`${e.name.padEnd(28)} v${String(rawVersion).padEnd(6)} ${e.runtime.padEnd(12)} forks: ${String(e.stats.forkCount).padStart(3)}  ~${String(e.derivedEstimatedTokens).padStart(6)} tokens  ${e.sourceType}${pinned}`);
        }
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("show")
    .argument("<name-or-id>", "Image name or library id")
    .option("--json", "JSON output")
    .option("--root <library-root>", "The library root whose copy to show, when two roots hold the same id")
    .description("Show image manifest + statistics")
    .action(async (nameOrId: string, opts: { json?: boolean; root?: string }) => {
      try {
        const client = await getClient();
        const entry = await resolveImage(client, nameOrId, opts.root);
        if (opts.json) {
          console.log(JSON.stringify(entry, null, 2));
          return;
        }
        console.log(`Name:        ${entry.name}`);
        console.log(`Version:     ${entry.version}`);
        console.log(`Runtime:     ${entry.runtime}`);
        console.log(`Source:      ${entry.sourceSeat}`);
        console.log(`Created:     ${entry.createdAt}`);
        console.log(`Path:        ${entry.sourcePath}`);
        console.log(`Root:        ${entry.libraryRoot}`);
        console.log(`Tokens (~):  ${String(entry.derivedEstimatedTokens)}${entry.manifestEstimatedTokens !== null ? ` (manifest: ${String(entry.manifestEstimatedTokens)})` : ""}`);
        console.log(`Pinned:      ${String(entry.pinned)}`);
        console.log("");
        console.log(`Stats:`);
        console.log(`  fork count:        ${String(entry.stats.forkCount)}`);
        console.log(`  last used:         ${entry.stats.lastUsedAt ?? "never"}`);
        console.log(`  estimated size:    ${String(entry.stats.estimatedSizeBytes)} bytes`);
        console.log(`  lineage:           ${entry.lineage.length === 0 ? "(none)" : entry.lineage.join(" → ")}`);
        if (entry.notes) {
          console.log("");
          console.log("Notes:");
          console.log(`  ${entry.notes.replaceAll("\n", "\n  ")}`);
        }
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("preview")
    .argument("<name-or-id>", "Image name or library id")
    .option("--json", "JSON output")
    .option("--root <library-root>", "The library root whose copy to preview, when two roots hold the same id")
    .description("Show manifest + sized supplementary file metadata + starter snippet")
    .action(async (nameOrId: string, opts: { json?: boolean; root?: string }) => {
      try {
        const client = await getClient();
        const entry = await resolveImage(client, nameOrId, opts.root);
        const res = await client.get<PreviewWire>(`/api/agent-images/library/${encodeURIComponent(entry.id)}/preview${rootQuery(opts.root)}`);
        throwIfGuidedRefusal(res);
        if (res.status !== 200) {
          // workspaces-jxz7: the id may have become shared since the lookup; the daemon's refusal names the roots.
          throw new Error(errorFieldFromData(res.data, "message") ?? errorFieldFromData(res.data, "error") ?? `Daemon returned HTTP ${String(res.status)}`);
        }
        const preview = res.data;
        if (opts.json) {
          console.log(JSON.stringify(preview, null, 2));
          return;
        }
        console.log(`# Preview: ${preview.name} v${preview.version} (${preview.runtime})`);
        console.log(`# Source seat: ${preview.sourceSeat}`);
        console.log(`# Stats: fork=${String(preview.stats.forkCount)}, last-used=${preview.stats.lastUsedAt ?? "never"}, size=${String(preview.stats.estimatedSizeBytes)}B`);
        if (preview.lineage.length > 0) console.log(`# Lineage: ${preview.lineage.join(" → ")}`);
        console.log("");
        console.log("# Starter snippet (paste into agent.yaml):");
        console.log(preview.starterSnippet);
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("create")
    .argument("<source-session>", "Source session canonical name (e.g., dev-build@starter)")
    .description("Capture a productive seat's resumable state into a new agent image")
    .requiredOption("--name <name>", "Image name (used as the directory name and library id)")
    // Use --image-version instead of --version because Commander.js
    // intercepts the global --version flag (prints CLI version + exits
    // 0 silently). Per-command name resolves the collision without
    // losing the global --version surface.
    .option("--image-version <version>", "Image version (default: 1)")
    .option("--notes <text>", "Operator-supplied notes preserved in manifest")
    .option("--estimated-tokens <n>", "Operator-supplied token estimate")
    .option("--lineage <names...>", "Comma-separated parent image names if forking from another image")
    .option("--json", "JSON output")
    .action(async (sourceSession: string, opts: {
      name: string;
      imageVersion?: string;
      notes?: string;
      estimatedTokens?: string;
      lineage?: string[];
      json?: boolean;
    }) => {
      try {
        const client = await getClient();
        const body: Record<string, unknown> = {
          sourceSession,
          name: opts.name,
        };
        if (opts.imageVersion) body["version"] = opts.imageVersion;
        if (opts.notes) body["notes"] = opts.notes;
        if (opts.estimatedTokens) {
          const n = Number(opts.estimatedTokens);
          if (Number.isFinite(n)) body["estimatedTokens"] = n;
        }
        if (opts.lineage && opts.lineage.length > 0) body["lineage"] = opts.lineage;
        const res = await client.post<{ imageId: string; imagePath: string; manifest: { name: string; version: string; runtime: string } }>(
          "/api/agent-images/snapshot",
          body,
        );
        throwIfGuidedRefusal(res);
        if (res.status !== 200) {
          const data = res.data as Partial<{ error: string; message: string; details: unknown }>;
          throw new Error(data.message ?? data.error ?? `Daemon returned HTTP ${String(res.status)}`);
        }
        const r = res.data;
        if (opts.json) {
          console.log(JSON.stringify(r, null, 2));
          return;
        }
        console.log(`Captured ${r.manifest.name} v${r.manifest.version} (${r.manifest.runtime}) at ${r.imagePath}`);
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("delete")
    .argument("<name-or-id>", "Image name or library id")
    .option("--force", "Override evidence-preservation guard (CATASTROPHIC if active references exist)")
    .option("--root <library-root>", "The library root whose copy to delete, when two roots hold the same id")
    .option("--json", "JSON output")
    .description("Delete an agent image (subject to evidence-preservation guard)")
    .action(async (nameOrId: string, opts: { force?: boolean; json?: boolean; root?: string }) => {
      try {
        const client = await getClient();
        const entry = await resolveImage(client, nameOrId, opts.root);
        const query = new URLSearchParams();
        if (opts.force) query.set("force", "true");
        if (opts.root !== undefined) query.set("root", opts.root);
        const qs = query.toString();
        const url = `/api/agent-images/library/${encodeURIComponent(entry.id)}${qs === "" ? "" : `?${qs}`}`;
        const res = await client.delete<{ ok: boolean; forced: boolean; error?: string; message?: string; reasons?: string[] }>(url);
        throwIfGuidedRefusal(res);
        if (res.status !== 200) {
          const data = res.data as Partial<{ error: string; message: string; reasons: string[] }>;
          throw new Error(data.message ?? data.error ?? `Daemon returned HTTP ${String(res.status)}`);
        }
        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          return;
        }
        console.log(`Deleted ${entry.id}${opts.force ? " (forced)" : ""}.`);
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("pin")
    .argument("<name-or-id>", "Image name or library id")
    .option("--json", "JSON output")
    .option("--root <library-root>", "The library root whose copy to pin, when two roots hold the same id")
    .description("Pin an image so prune cannot delete it")
    .action(async (nameOrId: string, opts: { json?: boolean; root?: string }) => {
      try {
        const client = await getClient();
        const entry = await resolveImage(client, nameOrId, opts.root);
        const res = await client.post(`/api/agent-images/library/${encodeURIComponent(entry.id)}/pin${rootQuery(opts.root)}`);
        throwIfGuidedRefusal(res);
        if (res.status !== 200) {
          const data = (res.data ?? {}) as Partial<{ error: string; message: string }>;
          throw new Error(data.message ?? data.error ?? `Daemon returned HTTP ${String(res.status)}`);
        }
        if (opts.json) console.log(JSON.stringify(res.data, null, 2));
        else console.log(`Pinned ${entry.id}.`);
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("unpin")
    .argument("<name-or-id>", "Image name or library id")
    .option("--json", "JSON output")
    .option("--root <library-root>", "The library root whose copy to unpin, when two roots hold the same id")
    .description("Unpin an image")
    .action(async (nameOrId: string, opts: { json?: boolean; root?: string }) => {
      try {
        const client = await getClient();
        const entry = await resolveImage(client, nameOrId, opts.root);
        const res = await client.post(`/api/agent-images/library/${encodeURIComponent(entry.id)}/unpin${rootQuery(opts.root)}`);
        throwIfGuidedRefusal(res);
        if (res.status !== 200) {
          const data = (res.data ?? {}) as Partial<{ error: string; message: string }>;
          throw new Error(data.message ?? data.error ?? `Daemon returned HTTP ${String(res.status)}`);
        }
        if (opts.json) console.log(JSON.stringify(res.data, null, 2));
        else console.log(`Unpinned ${entry.id}.`);
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("prune")
    .option("--dry-run", "Preview without deleting (default if not --force)")
    .option("--force", "Override evidence-preservation guard (CATASTROPHIC: deletes referenced images)")
    .option("--json", "JSON output")
    .description("Delete evictable images (protected by evidence-preservation guard)")
    .action(async (opts: { dryRun?: boolean; force?: boolean; json?: boolean }) => {
      try {
        const client = await getClient();
        const dryRun = opts.dryRun !== false && !opts.force;
        const res = await client.post<PruneWire>("/api/agent-images/prune", {
          dryRun,
          force: !!opts.force,
        });
        throwIfGuidedRefusal(res);
        if (res.status !== 200) throw new Error(`Daemon returned HTTP ${String(res.status)}`);
        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          return;
        }
        const r = res.data;
        if (r.dryRun) {
          const protectedList = r.protected ?? [];
          const evictable = r.evictable ?? [];
          console.log(`(dry-run) ${String(protectedList.length)} protected, ${String(evictable.length)} evictable`);
          if (protectedList.length > 0) {
            console.log("");
            console.log("Protected:");
            for (const p of protectedList) {
              console.log(`  ${p.imageName} v${p.imageVersion}: ${p.reasons.join(", ")}`);
              for (const ref of p.references) console.log(`    ↪ ${ref}`);
            }
          }
          if (evictable.length > 0) {
            console.log("");
            console.log("Evictable:");
            for (const e of evictable) console.log(`  ${e.imageName} v${e.imageVersion}`);
          }
        } else {
          console.log(`Deleted ${String((r.deleted ?? []).length)} image(s).${r.forced ? " (forced)" : ""}`);
          for (const err of r.errors ?? []) console.log(`  error: ${err.imageId}: ${err.message ?? err.error}`);
        }
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  cmd.command("sync")
    .option("--json", "JSON output")
    .description("Re-walk discovery roots and refresh the library index")
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const res = await client.post<{ count: number; errors: { source: string; error: string }[]; entries: AgentImageEntryWire[] }>(
          "/api/agent-images/library/sync",
        );
        throwIfGuidedRefusal(res);
        if (res.status !== 200) throw new Error(`Daemon returned HTTP ${String(res.status)}`);
        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          return;
        }
        console.log(`Indexed ${String(res.data.count)} agent image(s).`);
        for (const e of res.data.errors) console.log(`  error: ${e.source}: ${e.error}`);
      } catch (err) {
        handleAgentImageError(err, opts.json);
      }
    });

  return cmd;
}
