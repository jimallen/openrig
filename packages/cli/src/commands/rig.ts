import nodePath from "node:path";
import { Command } from "commander";
import fs from "node:fs";
import { DaemonClient } from "../client.js";
import { decodeRefusalPayload, formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { checkCultureFile } from "@openrig/daemon/culture-file";
import {
  auditSpecPrefixFootprintsOffline,
  DEFAULT_PREFIX_SOFT_BUDGET_TOKENS,
  type SeatPrefixFootprint,
} from "@openrig/daemon/spec-validation";

export interface RigDeps extends StatusDeps {
  readFile: (path: string) => string;
  /**
   * Reads the rig's culture file. REQUIRED, with no fallback to `readFile`: production passes the daemon's
   * culture-file guard (regular file, one link, size cap, O_NONBLOCK), so a FIFO is refused instead of
   * hanging `rig spec audit`. A caller that injects its own deps must say how the culture file is read.
   */
  readCultureFile: (path: string) => string;
}

function guardedCultureRead(path: string): string {
  const checked = checkCultureFile(path, path);
  if (!checked.ok) throw new Error(checked.message);
  return checked.content;
}

function reportSpecFailure(rigId: string, status: number, body: unknown): void {
  const parsed = decodeRefusalPayload(body);
  if (refusalHintLine(parsed) !== null) {
    console.error(formatHumanRefusal(parsed, status));
    printRefusalHint(parsed);
    return;
  }
  if (status === 404) {
    console.error(`Rig ${rigId} was not found.`);
    return;
  }
  const detail = typeof parsed === "object" && parsed !== null && "error" in parsed ? String(parsed.error) : String(body);
  console.error(`Failed to show rig ${rigId} (HTTP ${String(status)}): ${detail}`);
  printRefusalHint(parsed);
}

export function rigCommand(depsOverride?: RigDeps): Command {
  const cmd = new Command("spec").description("Manage rig specs");
  const getDeps = (): RigDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    readCultureFile: guardedCultureRead,
  };

  cmd
    .command("show <rig-id>")
    .description("Print the spec that recreates a running rig")
    .option("--json", "JSON output")
    .option("--as-template", "Strip instance-specific source state and use a replacement name")
    .action(async (rigId: string, opts: { json?: boolean; asTemplate?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(status));

      if (opts.json && !opts.asTemplate) {
        const res = await client.get<Record<string, unknown>>(`/api/rigs/${encodeURIComponent(rigId)}/spec.json`);
        if (reportGuidedRedirect(res, true)) return;
        if (printJsonRefusal(res.data)) return;
        if (isDaemonResponseError(res)) {
          if (res.status === 404) reportSpecFailure(rigId, res.status, res.data);
          else console.log(JSON.stringify(res.data));
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }

      const res = await client.getText(`/api/rigs/${encodeURIComponent(rigId)}/spec`);
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (!opts.json && !isDaemonResponseError(res)) {
        const payload = decodeRefusalPayload(res.data);
        if (refusalHintLine(payload) !== null) {
          console.error(formatHumanRefusal(payload, res.status));
          printRefusalHint(payload);
          process.exitCode = 1;
          return;
        }
      }
      if (isDaemonResponseError(res)) {
        reportSpecFailure(rigId, res.status, res.data);
        process.exitCode = 1;
        return;
      }
      if (!opts.asTemplate) {
        console.log(res.data.trimEnd());
        return;
      }

      const template = parseYaml(res.data) as Record<string, unknown>;
      template["name"] = "REPLACE-ME";
      const pods = Array.isArray(template["pods"])
        ? template["pods"] as Record<string, unknown>[]
        : [];
      for (const pod of pods) {
        const members = Array.isArray(pod["members"])
          ? pod["members"] as Record<string, unknown>[]
          : [];
        for (const member of members) {
          delete member["session_source"];
          delete member["starter_ref"];
        }
      }
      console.log(opts.json ? JSON.stringify(template, null, 2) : stringifyYaml(template).trimEnd());
    });

  cmd
    .command("audit <path>")
    .description("Advisory audit of rig-spec culture, startup context, and offline per-seat boot prefix footprint")
    .option("--budget <tokens>", "Soft per-seat boot prefix token budget for advisory warnings (default: 4000)")
    .option("--json", "JSON output")
    .action((filePath: string, opts: { budget?: string; json?: boolean }) => {
      const deps = getDeps();
      let softBudgetTokens = DEFAULT_PREFIX_SOFT_BUDGET_TOKENS;
      if (opts.budget !== undefined) {
        const parsedBudget = Number(opts.budget);
        if (!Number.isFinite(parsedBudget) || parsedBudget < 1 || !Number.isInteger(parsedBudget)) {
          console.error(`Invalid --budget "${opts.budget}": expected a positive integer token count`);
          process.exitCode = 1;
          return;
        }
        softBudgetTokens = parsedBudget;
      }
      let source: string;
      try {
        source = deps.readFile(filePath);
      } catch {
        console.error(`Cannot read file: ${filePath}`);
        process.exitCode = 1;
        return;
      }

      let parsed: unknown;
      try {
        parsed = parseYaml(source);
      } catch (error) {
        console.error(`Cannot audit ${filePath}: invalid YAML (${(error as Error).message})`);
        process.exitCode = 1;
        return;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        console.error(`Cannot audit ${filePath}: rig spec must be a YAML object`);
        process.exitCode = 1;
        return;
      }

      const spec = parsed as Record<string, unknown>;
      const findings: { kind: string; message: string; typicalFix: string }[] = [];
      const cultureFile = typeof spec["culture_file"] === "string" ? spec["culture_file"].trim() : "";
      if (cultureFile === "") {
        findings.push({
          kind: "missing_culture",
          message: "No culture_file is declared.",
          typicalFix: "Author CULTURE.md and add culture_file: CULTURE.md. See the openrig-architect skill's authoring workflow.",
        });
      } else {
        // Slice 16 (item 2): a seat rename in rig.yaml must not leave STALE seat ids
        // in the culture that materializes into each seat's AGENTS.md/CLAUDE.md
        // (misdirects seat-to-seat addressing). Flag any `pod.member` reference in
        // the culture whose pod exists but whose full seat id is not a current seat.
        const knownPods: Set<string> = new Set();
        const knownSeats: Set<string> = new Set();
        const pods = Array.isArray(spec["pods"]) ? (spec["pods"] as (Record<string, unknown> | null | undefined)[]) : [];
        for (const pod of pods) {
          if (!pod) continue;
          const podId = typeof pod["id"] === "string" ? pod["id"] : null;
          if (!podId) continue;
          knownPods.add(podId);
          const members = Array.isArray(pod["members"]) ? (pod["members"] as (Record<string, unknown> | null | undefined)[]) : [];
          for (const m of members) {
            if (!m) continue;
            const mid = typeof m["id"] === "string" ? m["id"] : null;
            if (mid) knownSeats.add(`${podId}.${mid}`);
          }
        }
        const culturePath = nodePath.isAbsolute(cultureFile) ? cultureFile : nodePath.join(nodePath.dirname(filePath), cultureFile);
        let cultureText: string | null;
        let cultureRefusal = "";
        try { cultureText = deps.readCultureFile(culturePath); } catch (err) { cultureText = null; cultureRefusal = ` ${(err as Error).message}`; }
        if (cultureText === null) {
          findings.push({
            kind: "culture_unreadable",
            message: `culture_file '${cultureFile}' is declared but could not be read at ${culturePath}.${cultureRefusal}`,
            typicalFix: "Ensure the culture file exists beside the rig spec.",
          });
        } else if (knownPods.size > 0) {
          // Only backtick-wrapped `pod.member` tokens whose pod is a known pod —
          // avoids false positives on file paths (docs/x.md), versions, etc.
          const stale: Set<string> = new Set();
          const re = /`([a-z0-9_-]+)\.([a-z0-9_-]+)`/gi;
          let match: RegExpExecArray | null;
          while ((match = re.exec(cultureText)) !== null) {
            const [, rawPod, rawMember] = match;
            if (rawPod === undefined || rawMember === undefined) {
              throw new Error(`Unexpected culture seat match without capture groups: ${match[0]}`);
            }
            const pod = rawPod.toLowerCase();
            const seat = `${pod}.${rawMember.toLowerCase()}`;
            if (knownPods.has(pod) && !knownSeats.has(seat)) stale.add(seat);
          }
          for (const seat of [...stale].sort()) {
            findings.push({
              kind: "stale_culture_seat_id",
              message: `culture references seat id '${seat}', which is not a current seat in rig.yaml (renamed or removed).`,
              typicalFix: "Update the culture block to the current seat id (a rename in rig.yaml must be mirrored in CULTURE.md).",
            });
          }
        }
      }

      const startup = spec["startup"];
      const startupFiles = startup && typeof startup === "object" && !Array.isArray(startup)
        ? (startup as Record<string, unknown>)["files"]
        : undefined;
      if (!Array.isArray(startupFiles) || startupFiles.length === 0) {
        findings.push({
          kind: "missing_startup_context",
          message: "No startup.files context is declared.",
          typicalFix: "Add startup.files for the environment context agents need at boot. See the openrig-architect skill's authoring workflow.",
        });
      }

      const rigRoot = nodePath.dirname(nodePath.resolve(filePath));
      const footprintAudit = auditSpecPrefixFootprintsOffline(source, rigRoot, softBudgetTokens);
      for (const advisory of footprintAudit.advisories) {
        findings.push({
          kind: advisory.kind,
          message: advisory.message,
          typicalFix: advisory.typicalFix,
        });
      }

      const includeFootprintFields = footprintAudit.seatFootprints.length > 0 || opts.budget !== undefined;
      const result = {
        clean: findings.length === 0,
        findingCount: findings.length,
        findings,
        ...(includeFootprintFields
          ? { softBudgetTokens: footprintAudit.softBudgetTokens, seatFootprints: footprintAudit.seatFootprints }
          : {}),
      };
      if (opts.json) {
        console.log(JSON.stringify(result));
        return;
      }
      if (footprintAudit.seatFootprints.length > 0) {
        console.log(`Estimated boot prefix footprint (offline, bytes/4, soft budget ${String(footprintAudit.softBudgetTokens)} tokens):`);
        for (const f of footprintAudit.seatFootprints) {
          const mcpText = f.mcpUnbounded || f.mcpEstimatedTokens === null ? "unbounded" : String(f.mcpEstimatedTokens);
          console.log(`  - ${f.logicalId} (${f.runtime}): ~${String(f.totalEstimatedTokens)} tokens (culture=${String(f.cultureTokens)}, startup=${String(f.guidanceAndStartupTokens)}, skills=${String(f.skillsMetadataTokens)}, mcp=${mcpText} [${f.mcpNote}])`);
        }
      }
      if (result.clean) {
        console.log(`Spec audit clean: ${filePath}`);
        return;
      }
      console.log(`Spec audit: ${String(findings.length)} advisory findings for ${filePath}`);
      for (const finding of findings) {
        console.log(`  - ${finding.message}\n    Typical fix: ${finding.typicalFix}`);
      }
      console.log("Advisory only: these findings do not block validation or launch.");
    });

  // rig spec validate <path>
  cmd
    .command("validate <path>")
    .description("Validate a rig spec locally (no daemon required)")
    .option("--json", "JSON output")
    .action(async (filePath: string, opts: { json?: boolean }) => {
      const deps = getDeps();

      let yaml: string;
      try {
        yaml = deps.readFile(filePath);
      } catch {
        console.error(`Cannot read file: ${filePath}`);
        process.exitCode = 1;
        return;
      }

      const { RigSpecParseError, validateRigSpecImport } = await import("@openrig/daemon/spec-validation");
      let data: ReturnType<typeof validateRigSpecImport>;
      try {
        data = validateRigSpecImport(yaml);
      } catch (err) {
        if (!(err instanceof RigSpecParseError)) {
          const error = "Internal validator error; validation did not complete.";
          if (opts.json) console.log(JSON.stringify({ error }));
          else console.error(error);
          process.exitCode = 1;
          return;
        }
        data = { valid: false, errors: [err.message] };
      }

      if (opts.json) {
        console.log(JSON.stringify(data));
        if (!data.valid) process.exitCode = 1;
        return;
      }
      // OPR.0.5.3.3 — advisories are printed regardless of validity (fail-open; never an error).
      if (data.advisories && data.advisories.length > 0) {
        for (const a of data.advisories) console.error(`⚠ spec advisory: ${a}`);
      }
      if (data.valid) {
        const nameMatch = /^name:\s*(.+)$/m.exec(yaml);
        const name = nameMatch?.[1]?.replace(/^["']|["']$/g, "").trim() ?? "unknown";
        console.log(`Rig spec valid: ${name}`);
      } else {
        if (data.errors.length > 0) {
          console.error(`Rig spec invalid:\n${data.errors.map((e) => `  ${e}`).join("\n")}\nFix: update ${filePath} and re-validate.`);
        }
        process.exitCode = 1;
      }
    });

  // rig spec preflight <path>
  cmd
    .command("preflight <path>")
    .description("Run preflight diagnostics on a rig spec")
    .option("--rig-root <root>", "Root directory for pod-aware resolution")
    .option("--json", "JSON output")
    .action(async (filePath: string, opts: { rigRoot?: string; json?: boolean }) => {
      const deps = getDeps();

      let yaml: string;
      try {
        yaml = deps.readFile(filePath);
      } catch {
        console.error(`Cannot read file: ${filePath}`);
        process.exitCode = 1;
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      const rigRoot = opts.rigRoot
        ? nodePath.resolve(opts.rigRoot)
        : nodePath.dirname(nodePath.resolve(filePath));

      const extraHeaders: Record<string, string> = { "X-Rig-Root": rigRoot, "X-Include-Footprints": "1" };

      const res = await client.postText<{ ready?: boolean; warnings?: string[]; errors?: string[]; seatFootprints?: SeatPrefixFootprint[] }>("/api/rigs/import/preflight", yaml, "text/yaml", extraHeaders);
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
        console.error(formatHumanRefusal(res.data, res.status));
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (isDaemonResponseError(res) || !res.data.ready) process.exitCode = 1;
        return;
      }

      if (isDaemonResponseError(res)) {
        console.error(`Preflight failed (HTTP ${String(res.status)}). Check your spec and rig-root path.`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      const data = res.data;
      if (data.errors && data.errors.length > 0) {
        console.log("Preflight errors:");
        for (const e of data.errors) console.log(`  - ${e}`);
      }
      if (data.warnings && data.warnings.length > 0) {
        console.log("Preflight warnings:");
        for (const w of data.warnings) console.log(`  - ${w}`);
      }
      if (data.seatFootprints && data.seatFootprints.length > 0) {
        console.log("Estimated boot prefix footprint (bytes/4, heuristic):");
        for (const f of data.seatFootprints) {
          const mcpText = f.mcpUnbounded || f.mcpEstimatedTokens === null ? "unbounded" : String(f.mcpEstimatedTokens);
          console.log(`  - ${f.logicalId} (${f.runtime}): ~${String(f.totalEstimatedTokens)} tokens (culture=${String(f.cultureTokens)}, startup=${String(f.guidanceAndStartupTokens)}, skills=${String(f.skillsMetadataTokens)}, mcp=${mcpText} [${f.mcpNote}])`);
        }
      }
      if (data.ready) {
        console.log("Preflight ready");
      } else {
        console.log("Preflight not ready");
        process.exitCode = 1;
      }
    });

  return cmd;
}
