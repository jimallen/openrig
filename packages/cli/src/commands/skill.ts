import { Command } from "commander";
import { DaemonClient } from "../client.js";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  isDaemonServerError,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
  reportWithheldCredentialRefusal,
} from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import nodePath from "node:path";
import { ConfigStore } from "../config-store.js";
import {
  NODE_CATALOG_GIT_READS,
  NODE_PATH_JUDGE_IO,
  NODE_CATALOG_TREE_READS,
  NODE_PROJECTION_FILE_OPS,
  reconcileSkillLoadout,
  resolveSkillLoadout,
} from "@openrig/daemon/skill-loadout";
import type { PathJudgeIo } from "@openrig/daemon/skill-loadout";
import { OPENRIG_HOME } from "../openrig-compat.js";
import { isNativeRuntime } from "@openrig/daemon/runtime";

interface AuditFinding {
  class: string;
  file: string;
  reason: string;
  remediation: string;
}

interface AuditEntry {
  id: string;
  path: string;
  sourceKind: string;
  shadowed: boolean;
  stage: string | null;
  verified: { status: string; date?: string; source?: string; plugin?: string; version?: string };
  contentHash: string;
  state: string;
  owner: string | null;
  sourceRef: string | null;
  bundledFrom?: { plugin: string; version: string } | null;
  findings: AuditFinding[];
}

interface AuditResponse {
  ok: boolean;
  entries: AuditEntry[];
  totalFindings: number;
  mirrorDriftError?: string;
  mirrorDriftSkipped?: string;
  error?: string;
}

function handleSkillGuidedRefusal(
  res: { status: number; data: unknown },
  json: boolean,
): boolean {
  if (reportGuidedRedirect(res, json)) return true;
  if (reportWithheldCredentialRefusal(res)) return true;
  const payload = decodeRefusalPayload(res.data);
  if (refusalHintLine(payload) === null) return false;
  if (json) {
    if (printJsonRefusal(payload)) {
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

/** `options.catalogPathJudgeIo` (workspaces-n31): the catalog root's path judge; the real one (node:fs) unless a test passes another. */
export function skillCommand(depsOverride?: StatusDeps, options?: { catalogPathJudgeIo?: PathJudgeIo }): Command {
  const cmd = new Command("skill").description("Skill management and audit");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .command("loadout")
    .description("Inspect or reconcile the composed managed skill loadout for one Claude/Codex working directory")
    .requiredOption("--runtime <runtime>", "Target runtime: claude-code or codex")
    .option("--cwd <path>", "Target working directory (default: current directory)")
    .option("--project-root <path>", "Project root whose project.yaml supplies install.skills (default: cwd)")
    .option("--topology <ids>", "Comma-separated topology/profile skill identities")
    .option("--apply", "Apply the reconciled loadout; default is read-only inspection")
    .option("--json", "JSON output")
    .action((opts: {
      runtime: string;
      cwd?: string;
      projectRoot?: string;
      topology?: string;
      apply?: boolean;
      json?: boolean;
    }) => {
      if (!isNativeRuntime(opts.runtime)) {
        console.error("invalid_runtime: --runtime must be claude-code or codex");
        process.exitCode = 1;
        return;
      }
      const runtime = opts.runtime;
      const cwd = nodePath.resolve(opts.cwd ?? process.cwd());
      const projectRoot = nodePath.resolve(opts.projectRoot ?? cwd);
      const topologySkills = (opts.topology ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const catalogRoot = String(new ConfigStore().resolveWithSource("skills.root").value);
      const resolved = resolveSkillLoadout({ catalogRoot, topologySkills, projectRoot, openrigHome: OPENRIG_HOME, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: options?.catalogPathJudgeIo ?? NODE_PATH_JUDGE_IO });
      if (!resolved.ok) {
        if (opts.json) console.log(JSON.stringify(resolved, null, 2));
        else for (const error of resolved.errors) console.error(`${error.code}: ${error.message}`);
        process.exitCode = 1;
        return;
      }
      const skippedSkills = resolved.loadout.skipped ?? [];
      if (!opts.json) for (const skip of skippedSkills) console.error(`Warning: ${skip.message}`);
      if (skippedSkills.some((skip) => skip.selectedBy.length > 0)) process.exitCode = 1;
      const projection = reconcileSkillLoadout({ loadout: resolved.loadout, runtime, cwd, apply: opts.apply === true, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS });
      if (opts.json) {
        console.log(JSON.stringify({ ...resolved, projection }, null, 2));
      } else {
        console.log(`catalog ${resolved.loadout.catalogRoot} @ ${resolved.loadout.catalogRevision ?? "unused"}`);
        for (const receipt of projection.receipts) {
          console.log(`${receipt.status.padEnd(11)} ${receipt.id} <- ${receipt.selectedBy.join("+")} -> ${receipt.target}`);
          console.log(`  ${receipt.revision} ${receipt.digest} ${receipt.detail}`);
        }
        for (const id of projection.removed) console.log(`removed     ${id} (deselected, owned, unchanged)`);
        if (projection.freshLaunchRequired) {
          console.log("restart     start a fresh seat process before expecting the changed ambient skill set");
        }
        if (resolved.loadout.entries.length === 0 && projection.removed.length === 0) console.log("empty       no managed skills selected");
        if (!opts.apply) console.log("read-only   re-run with --apply to reconcile");
        for (const error of projection.errors) console.error(`${error.code}: ${error.message}`);
      }
      if (!projection.ok) process.exitCode = 1;
    });

  cmd
    .command("audit")
    .description("Read-only skill provenance and freshness audit")
    .option("--json", "JSON output")
    .action(async (opts: { json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(status));

      const res = await client.get<AuditResponse>("/api/skills/audit");
      if (handleSkillGuidedRefusal(res, Boolean(opts.json))) return;
      if (isDaemonResponseError(res) || !res.data.ok) {
        console.error(res.data.error ?? `Audit failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      const { entries, totalFindings, mirrorDriftError, mirrorDriftSkipped } = res.data;
      const hasFail = totalFindings > 0 || !!mirrorDriftError;

      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        if (hasFail) process.exitCode = 1;
        return;
      }

      const active = entries.filter((e) => !e.shadowed);
      const shadowed = entries.filter((e) => e.shadowed);
      const withFindings = active.filter((e) => e.findings.length > 0);

      console.log(`Skill audit: ${active.length} active, ${shadowed.length} shadowed, ${totalFindings} findings\n`);

      if (withFindings.length > 0) {
        console.log("FINDINGS:");
        for (const entry of withFindings) {
          for (const f of entry.findings) {
            console.log(`  [${f.class}] ${entry.id}`);
            console.log(`    file: ${f.file}`);
            console.log(`    reason: ${f.reason}`);
            console.log(`    fix: ${f.remediation}`);
          }
        }
        console.log("");
      }

      if (mirrorDriftError) {
        console.log(`MIRROR DRIFT CHECK UNAVAILABLE: ${mirrorDriftError}`);
        console.log("");
      } else if (mirrorDriftSkipped) {
        // Informational: an installed package has no source mirror to compare.
        console.log(`MIRROR DRIFT CHECK SKIPPED: ${mirrorDriftSkipped}`);
        console.log("");
      }

      if (shadowed.length > 0) {
        console.log("SHADOWED:");
        for (const s of shadowed) {
          console.log(`  ${s.id} at ${s.path} (${s.sourceKind}) -- shadowed by precedence winner`);
        }
        console.log("");
      }

      if (hasFail) {
        const parts: string[] = [];
        if (totalFindings > 0) parts.push(`${totalFindings} finding(s) on active skills`);
        if (mirrorDriftError) parts.push("mirror drift check unavailable");
        console.log(`FAIL: ${parts.join("; ")}`);
        process.exitCode = 1;
      } else {
        console.log("PASS: all active skills have provenance and verified freshness");
      }
    });

  return cmd;
}
