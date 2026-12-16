import { shellQuote } from "./shell-quote.js";

/** Adapter result: process failures have already been classified at the boundary. */
export type RequirementProbeOutcome =
  | { kind: "present"; output: string }
  | { kind: "missing" }
  | { kind: "unknown"; error: string };

export type RequirementProbeExec = (command: string, provider: "cli" | "brew") => Promise<RequirementProbeOutcome>;

/** Probe result status — matches Phase 5 spec */
export type ProbeStatus = "installed" | "missing" | "unsupported" | "unknown";

/** Input specification for a single requirement to probe */
export interface RequirementSpec {
  name: string;
  kind: "cli_tool" | "system_package";
  installHints?: Record<string, string> | undefined;
}

/** Result of probing a single requirement */
export interface ProbeResult {
  name: string;
  kind: "cli_tool" | "system_package";
  status: ProbeStatus;
  /** Version string when provider reports it (e.g. brew). Null for cli_tool probes. */
  version: string | null;
  /** Resolved binary path from `command -v`. Null for non-cli probes or missing tools. */
  detectedPath: string | null;
  /** Provider used for the probe (e.g. 'homebrew'). Null for generic CLI probes. */
  provider: string | null;
  /** The exact command that was executed. Null if no probe was executed (unsupported). */
  command: string | null;
  /** Install hints from the manifest — display only, never executed. */
  installHints: Record<string, string> | null;
  /** Error message if probe failed or timed out. */
  error: string | null;
}

interface ProbeOptions {
  timeoutMs?: number;
  platform?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Provider-backed probe registry for CLI tools and system packages.
 * Uses an injected typed probe — no real shell execution in tests.
 */
export class RequirementsProbeRegistry {
  private exec: RequirementProbeExec;
  private timeoutMs: number;
  private platform: string;

  constructor(exec: RequirementProbeExec, opts?: ProbeOptions) {
    this.exec = exec;
    this.timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.platform = opts?.platform ?? process.platform;
  }

  /**
   * Probe a CLI tool via `command -v`.
   * Returns the resolved binary path in detectedPath, version stays null.
   */
  async probeCli(name: string): Promise<ProbeResult> {
    const cmd = `command -v ${shellQuote(name)}`;
    const outcome = await this.execWithTimeout(cmd, "cli");
    const detectedPath = outcome.kind === "present" ? outcome.output.trim() || null : null;
    return {
      name, kind: "cli_tool",
      status: outcome.kind === "present" ? (detectedPath ? "installed" : "missing") : outcome.kind,
      version: null, detectedPath, provider: null, command: cmd, installHints: null,
      error: outcome.kind === "unknown" ? outcome.error : null,
    };
  }

  /**
   * Probe a system package via Homebrew (`brew list --versions`).
   * Parses version from output when available.
   */
  async probeBrew(name: string): Promise<ProbeResult> {
    const cmd = `brew list --versions ${shellQuote(name)}`;
    const outcome = await this.execWithTimeout(cmd, "brew");
    const parts = outcome.kind === "present" ? outcome.output.trim().split(/\s+/) : [];
    const lastPart = parts.at(-1);
    const version = parts.length > 1 && lastPart !== undefined ? lastPart : null;
    return {
      name, kind: "system_package",
      status: outcome.kind === "present" ? "installed" : outcome.kind,
      version, detectedPath: null, provider: "homebrew", command: cmd, installHints: null,
      error: outcome.kind === "unknown" ? outcome.error : null,
    };
  }

  /**
   * Probe a single requirement. Routes to the appropriate provider.
   * Preserves installHints from the spec onto the result.
   */
  async probeRequirement(spec: RequirementSpec): Promise<ProbeResult> {
    let result: ProbeResult;

    const specKind: string = spec.kind;
    if (specKind === "cli_tool") {
      result = await this.probeCli(spec.name);
    } else if (specKind === "system_package") {
      if (this.platform !== "darwin") {
        result = {
          name: spec.name,
          kind: "system_package",
          status: "unsupported",
          version: null,
          detectedPath: null,
          provider: null,
          command: null,
          installHints: null,
          error: null,
        };
      } else {
        result = await this.probeBrew(spec.name);
      }
    } else {
      result = {
        name: spec.name,
        kind: spec.kind,
        status: "unsupported",
        version: null,
        detectedPath: null,
        provider: null,
        command: null,
        installHints: null,
        error: null,
      };
    }

    // Preserve installHints from spec — display only, never executed
    if (spec.installHints) {
      result.installHints = spec.installHints;
    }

    return result;
  }

  /**
   * Probe all requirements in sequence. Returns results in input order.
   */
  async probeAll(specs: RequirementSpec[]): Promise<ProbeResult[]> {
    const results: ProbeResult[] = [];
    for (const spec of specs) {
      results.push(await this.probeRequirement(spec));
    }
    return results;
  }

  private async execWithTimeout(cmd: string, provider: "cli" | "brew"): Promise<RequirementProbeOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.exec(cmd, provider),
        new Promise<RequirementProbeOutcome>((resolve) => {
          timer = setTimeout(() => { resolve({ kind: "unknown", error: "probe timed out" }); }, this.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
