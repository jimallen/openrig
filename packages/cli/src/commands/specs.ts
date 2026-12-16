import { Command } from "commander";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, join } from "node:path";
import { getDefaultOpenRigPath } from "../openrig-compat.js";
import { DaemonClient } from "../client.js";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonRefusal,
  isDaemonResponseError,
  isDaemonServerError,
  isGuidedRedirect,
  isNonSuccessStatus,
  printHumanHealthRefusal,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl, GuidedHealthRefusalError, reportGuidedHealthRefusalError, statusGuardMessage } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

interface LibraryEntry {
  id: string;
  kind: "rig" | "agent" | "workflow";
  name: string;
  version: string;
  sourceType: string;
  sourcePath: string;
  /** OF-32: the library link path that reached sourcePath, when it was reached through a symlink. */
  linkPath?: string;
  relativePath: string;
  updatedAt: string;
  summary?: string;
}

interface AddSpecSource {
  inputPath: string;
  yamlPath: string;
  installName: string;
  installKind: "file" | "directory";
  libraryEntrySuffix: string;
}

function normalizePathForMatch(path: string): string {
  return path.replaceAll("\\", "/");
}

function requireRegularFile(path: string, label: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink: ${path}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} must be a regular file: ${path}`);
  }
}

function assertTreeHasNoSymlinks(root: string): void {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absPath = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Spec directories must not contain symlinks: ${absPath}`);
      }
      if (entry.isDirectory()) {
        stack.push(absPath);
      }
    }
  }
}

function resolveAddSpecSource(inputPath: string): AddSpecSource {
  if (!existsSync(inputPath)) {
    throw new Error(`File not found: ${inputPath}`);
  }

  const stat = lstatSync(inputPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Spec path must not be a symlink: ${inputPath}`);
  }

  if (stat.isFile()) {
    return {
      inputPath,
      yamlPath: inputPath,
      installName: basename(inputPath),
      installKind: "file",
      libraryEntrySuffix: basename(inputPath),
    };
  }

  if (!stat.isDirectory()) {
    throw new Error(`Spec path must be a YAML file or spec directory: ${inputPath}`);
  }

  const rootSpec = ["rig.yaml", "rig.yml", "agent.yaml", "agent.yml"]
    .map((candidate) => join(inputPath, candidate))
    .find((candidate) => existsSync(candidate));
  if (!rootSpec) {
    throw new Error(`Spec directory must contain rig.yaml or agent.yaml: ${inputPath}`);
  }
  requireRegularFile(rootSpec, "Root spec file");

  const installName = basename(inputPath);
  return {
    inputPath,
    yamlPath: rootSpec,
    installName,
    installKind: "directory",
    libraryEntrySuffix: normalizePathForMatch(join(installName, basename(rootSpec))),
  };
}

function installSpecSource(source: AddSpecSource, userRoot: string): string {
  mkdirSync(userRoot, { recursive: true });
  const dest = join(userRoot, source.installName);

  if (source.installKind === "file") {
    requireRegularFile(source.inputPath, "Spec file");
    copyFileSync(source.inputPath, dest);
    return dest;
  }

  if (existsSync(dest)) {
    throw new Error(`A spec directory already exists at ${dest}. Remove or rename it before adding this spec.`);
  }

  assertTreeHasNoSymlinks(source.inputPath);
  const tempParent = mkdtempSync(join(userRoot, ".spec-add-"));
  const tempDest = join(tempParent, source.installName);
  try {
    cpSync(source.inputPath, tempDest, { recursive: true, errorOnExist: true, force: false });
    renameSync(tempDest, dest);
  } catch (err) {
    rmSync(tempParent, { recursive: true, force: true });
    throw err;
  }
  rmSync(tempParent, { recursive: true, force: true });
  return dest;
}

/** Typed error carrying a guided refusal from `GET /api/specs/library` inside `resolveLibrarySpec`. */
export class GuidedLibrarySpecRefusalError extends Error {
  readonly status: number;
  readonly payload: unknown;
  constructor(
    status: number,
    payload: unknown,
  ) {
    super(formatHumanRefusal(payload, status));
    this.status = status;
    this.payload = payload;
    this.name = "GuidedLibrarySpecRefusalError";
  }
}

function handleSpecsGuidedRefusal(
  res: { status: number; data: unknown },
  json: boolean,
  partial?: Record<string, unknown>,
): boolean {
  if (reportGuidedRedirect(res, json, partial)) return true;
  const payload = decodeRefusalPayload(res.data);
  if (refusalHintLine(payload) === null) return false;
  if (json) {
    if (printJsonRefusal(payload, partial)) {
      if (isDaemonServerError(res)) process.exitCode = 2;
      return true;
    }
    return false;
  }
  console.error(formatHumanRefusal(payload, res.status));
  printRefusalHint(payload);
  process.exitCode = isDaemonServerError(res) ? 2 : 1;
  return true;
}

function handleSpecsGuidedRefusalError(err: unknown, json: boolean): boolean {
  if (!(err instanceof GuidedLibrarySpecRefusalError)) return false;
  return handleSpecsGuidedRefusal({ status: err.status, data: err.payload }, json);
}
/**
 * Shared name resolution for library specs.
 * Returns the matching entry, or throws with guidance on ambiguity/not-found.
 */
export async function resolveLibrarySpec(
  client: DaemonClient,
  nameOrId: string,
  opts?: { kind?: LibraryEntry["kind"] },
): Promise<LibraryEntry> {
  const res = await client.get<LibraryEntry[] | null | undefined>(opts?.kind ? `/api/specs/library?kind=${opts.kind}` : "/api/specs/library");
  const payload = decodeRefusalPayload(res.data);
  if (isGuidedRedirect(res) || isDaemonRefusal({ status: res.status, data: payload })) {
    throw new GuidedLibrarySpecRefusalError(res.status, payload);
  }
  if (isNonSuccessStatus(res.status)) {
    throw new Error(`Daemon returned HTTP ${String(res.status)}`);
  }
  const entries = res.data ?? [];

  // Try exact ID match first
  const byId = entries.find((e) => e.id === nameOrId);
  if (byId) return byId;

  // Try name match
  const byName = entries.filter((e) => e.name === nameOrId);
  const [singleByName] = byName;
  if (byName.length === 1 && singleByName !== undefined) return singleByName;

  if (byName.length > 1) {
    const candidates = byName.map((e) => `  ${e.id} (${e.kind}) — ${e.sourcePath}`).join("\n");
    const scope = opts?.kind ? ` ${opts.kind}` : "";
    throw new Error(
      `Spec name '${nameOrId}' is ambiguous — ${String(byName.length)}${scope} entries match.\nUse the ID instead:\n${candidates}`
    );
  }

  // Compatibility name only: real IDs/names (including user-authored specs) win.
  // Do not alias agent/workflow lookups or unrelated user specs named starter.
  if (nameOrId === "first-project" && (!opts?.kind || opts.kind === "rig")) {
    const starters = entries.filter((entry) =>
      entry.kind === "rig" && entry.name === "starter" && entry.sourceType === "builtin");
    const [starter] = starters;
    if (starters.length === 1 && starter !== undefined) {
      console.error("first-project is now starter (a Claude builder and a Codex reviewer); on a Codex-only machine, ask your OpenRig operator to adapt it");
      return starter;
    }
    if (starters.length > 1) {
      throw new Error("Spec alias 'first-project' is ambiguous — multiple built-in starter entries match. Use the ID instead.");
    }
  }

  const scope = opts?.kind ? ` ${opts.kind}` : "";
  throw new Error(
    `Spec '${nameOrId}' not found in${scope} library. Run 'rig specs ls' to see available rigs, agents, workflows, and managed apps.`
  );
}

export function specsCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("specs")
    .description("Browse, preview, and manage the spec library, including managed apps")
    .addHelpText("after", `
Examples:
  rig specs ls
  rig specs preview secrets-manager
  rig specs show vault-specialist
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

  // specs ls
  cmd.command("ls")
    .description("List library rigs, agents, and managed apps")
    .option("--kind <kind>", "Filter by kind (rig, agent, or workflow)")
    .option("--json", "JSON output")
    .action(async (opts: { kind?: string; json?: boolean }) => {
      try {
        const client = await getClient();
        const url = opts.kind ? `/api/specs/library?kind=${opts.kind}` : "/api/specs/library";
        const res = await client.get<LibraryEntry[] | null | undefined>(url);
        if (handleSpecsGuidedRefusal(res, Boolean(opts.json))) return;
        if (res.status !== 200) throw new Error(`Daemon returned HTTP ${String(res.status)}`);
        const entries = res.data ?? [];

        if (opts.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }

        if (entries.length === 0) {
          console.log("No specs in library. Add specs with: rig specs add <path>");
          return;
        }

        for (const e of entries) {
          console.log(`${e.name.padEnd(24)} ${e.kind.padEnd(8)} ${e.version.padEnd(8)} ${e.sourceType.padEnd(12)} ${e.sourcePath}`);
        }
      } catch (err) {
        if (reportGuidedHealthRefusalError(err, opts.json)) return;
        if (!opts.json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs show
  cmd.command("show")
    .argument("<name-or-id>", "Spec name or library ID")
    .description("Show spec metadata and path")
    .option("--kind <kind>", "Disambiguate by kind (rig, agent, or workflow)")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, opts: { kind?: LibraryEntry["kind"]; json?: boolean }) => {
      try {
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId, opts.kind ? { kind: opts.kind } : undefined);

        if (opts.json) {
          console.log(JSON.stringify(entry, null, 2));
          return;
        }

        console.log(`Name:     ${entry.name}`);
        console.log(`Kind:     ${entry.kind}`);
        console.log(`Version:  ${entry.version}`);
        console.log(`Source:   ${entry.sourceType}`);
        console.log(`Path:     ${entry.sourcePath}`);
        console.log(`ID:       ${entry.id}`);
      } catch (err) {
        if (handleSpecsGuidedRefusalError(err, Boolean(opts.json))) return;
        if (reportGuidedHealthRefusalError(err, opts.json)) return;
        if (!opts.json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs preview
  cmd.command("preview")
    .argument("<name-or-id>", "Spec name or library ID")
    .description("Show structured spec review, including managed app details")
    .option("--kind <kind>", "Disambiguate by kind (rig, agent, or workflow)")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, opts: { kind?: LibraryEntry["kind"]; json?: boolean }) => {
      try {
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId, opts.kind ? { kind: opts.kind } : undefined);
        interface SpecReviewResponse {
          name?: string;
          kind?: string;
          format?: string;
          summary?: string;
          sourcePath?: string;
          sourceState?: string;
          guidance?: string[];
          pods?: { id: string; members: { id: string; runtime: string }[] }[];
          [key: string]: unknown;
        }
        const res = await client.get<SpecReviewResponse>(`/api/specs/library/${encodeURIComponent(entry.id)}/review`);
        if (handleSpecsGuidedRefusal(res, Boolean(opts.json))) return;
        const review = res.data;
        const teamChoice = entry.sourceType === "builtin" && entry.kind === "rig" && ["starter", "factory"].includes(entry.name)
          ? "First-team choices: starter (builder + reviewer, one bounded change), workshop (lead + builder + QA + reviewer, ongoing repository work; installed from its pinned listing), and factory (seven agents, sustained product work). Unless you already picked a team, the next conversation should sketch all three, recommend one for your goal, and let you choose before anything starts."
          : undefined;

        if (opts.json) {
          console.log(JSON.stringify(teamChoice ? { ...review, guidance: [...(review.guidance ?? []), teamChoice] } : review, null, 2));
          return;
        }

        console.log(`${review.name ?? "unknown"} (${review.kind ?? "unknown"}, ${review.format ?? "agent"})`);
        if (review.summary) console.log(`  ${review.summary}`);
        console.log(`  Source: ${review.sourcePath ?? "unknown"} [${review.sourceState ?? "unknown"}]`);

        if (review.kind === "rig" && review.format === "pod_aware") {
          const pods = review.pods ?? [];
          for (const pod of pods) {
            console.log(`  Pod: ${pod.id} (${String(pod.members.length)} members)`);
            for (const m of pod.members) {
              console.log(`    ${m.id} — ${m.runtime}`);
            }
          }
        }
        if (teamChoice) console.log(`  Next: ${teamChoice}`);
      } catch (err) {
        if (handleSpecsGuidedRefusalError(err, Boolean(opts.json))) return;
        if (reportGuidedHealthRefusalError(err, opts.json)) return;
        if (!opts.json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs add
  cmd.command("add")
    .argument("<path>", "Path to YAML spec file or spec directory")
    .description("Add a spec file or full spec directory to the user library")
    .option("--json", "JSON output")
    .action(async (inputPath: string, opts: { json?: boolean }) => {
      try {
        const source = resolveAddSpecSource(inputPath);
        const yaml = readFileSync(source.yamlPath, "utf-8");
        const client = await getClient();

        // Validate via daemon
        let kind = "rig";
        let res = await client.post<Record<string, unknown>>("/api/specs/review/rig", { yaml });
        if (handleSpecsGuidedRefusal(res, Boolean(opts.json))) return;
        if (isDaemonResponseError(res)) {
          res = await client.post<Record<string, unknown>>("/api/specs/review/agent", { yaml });
          kind = "agent";
          if (handleSpecsGuidedRefusal(res, Boolean(opts.json))) return;
        }
        if (isDaemonResponseError(res)) {
          throw new Error("File is not a valid RigSpec or AgentSpec. Fix validation errors before adding.");
        }

        // Copy to user library
        const userRoot = getDefaultOpenRigPath("specs");
        const dest = installSpecSource(source, userRoot);
        const name = (res.data["name"] as string | undefined) ?? source.installName;

        // Sync and find the new entry
        const syncRes = await client.post<LibraryEntry[] | null | undefined>("/api/specs/library/sync");
        if (handleSpecsGuidedRefusal(syncRes, Boolean(opts.json), { name, kind, path: dest })) return;
        const entries = syncRes.data ?? [];
        const newEntry = entries.find((e) => (
          e.name === name &&
          normalizePathForMatch(e.sourcePath).endsWith(source.libraryEntrySuffix)
        ));

        if (opts.json) {
          console.log(JSON.stringify({ name, kind, path: dest, id: newEntry?.id ?? null, entry: newEntry ?? null }));
          return;
        }

        console.log(`Added ${kind} spec '${name}' to library at ${dest}`);
        if (newEntry) {
          console.log(`  ID: ${newEntry.id}`);
        }
      } catch (err) {
        if (reportGuidedHealthRefusalError(err, opts.json)) return;
        if (!opts.json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs sync
  cmd.command("sync")
    .description("Rescan spec library roots")
    .option("--json", "JSON output")
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const res = await client.post<LibraryEntry[] | null | undefined>("/api/specs/library/sync");
        if (handleSpecsGuidedRefusal(res, Boolean(opts.json))) return;
        const entries = res.data ?? [];

        if (opts.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }

        console.log(`Library synced: ${String(entries.length)} spec(s) indexed.`);
      } catch (err) {
        if (reportGuidedHealthRefusalError(err, opts.json)) return;
        if (!opts.json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs remove
  cmd.command("remove")
    .argument("<name-or-id>", "Spec name or library ID")
    .description("Remove a user-file spec from the library")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId);
        const res = await client.delete<Record<string, unknown>>(`/api/specs/library/${encodeURIComponent(entry.id)}`);

        if (handleSpecsGuidedRefusal(res, Boolean(opts.json))) return;
        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          if (isDaemonResponseError(res)) process.exitCode = 1;
          return;
        }

        if (isDaemonResponseError(res)) {
          console.error((res.data["error"] as string | undefined) ?? `Remove failed (HTTP ${String(res.status)})`);
          process.exitCode = 1;
          return;
        }

        const removedName = typeof res.data["name"] === "string" ? res.data["name"] : entry.name;
        console.log(`Removed ${removedName} from the library`);
      } catch (err) {
        if (handleSpecsGuidedRefusalError(err, Boolean(opts.json))) return;
        if (reportGuidedHealthRefusalError(err, opts.json)) return;
        if (!opts.json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs rename
  cmd.command("rename")
    .argument("<name-or-id>", "Spec name or library ID")
    .argument("<new-name>", "New spec name")
    .description("Rename a user-file spec in the library")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, newName: string, opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId);
        const res = await client.post<Record<string, unknown>>(`/api/specs/library/${encodeURIComponent(entry.id)}/rename`, {
          name: newName,
        });

        if (handleSpecsGuidedRefusal(res, Boolean(opts.json))) return;
        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          if (isDaemonResponseError(res)) process.exitCode = 1;
          return;
        }

        if (isDaemonResponseError(res)) {
          console.error((res.data["error"] as string | undefined) ?? `Rename failed (HTTP ${String(res.status)})`);
          process.exitCode = 1;
          return;
        }

        const renamed = (res.data["entry"] as { name?: string } | undefined) ?? {};
        console.log(`Renamed ${entry.name} to ${renamed.name ?? newName}`);
      } catch (err) {
        if (handleSpecsGuidedRefusalError(err, Boolean(opts.json))) return;
        if (reportGuidedHealthRefusalError(err, opts.json)) return;
        if (!opts.json && err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  return cmd;
}
