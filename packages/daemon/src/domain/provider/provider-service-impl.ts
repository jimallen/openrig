// Slice-04 (OPR.0.5.0.4) C1 (resume) — the production ProviderService. getReadModel is fully
// wired over the collection seam (real codex-auth reader + node-inventory across rigs + clock).
// precheck composes the pure precheckSwitch gate (fails closed on unknown auth per BR-3). switch
// is precheck-gated and NEVER fabricates success — the switch-execution + BR-1 action-record path
// is the D seam; until it lands, switch returns an honest failed_safely with an operational reason.

import type { CodexAuthFiles } from "./provider-files.js";
import { resolveSharedCodexHome } from "../shared-codex-home.js";
import type { HostEnvironment } from "../host-environment.js";
import type Database from "better-sqlite3";
import {
  AGENT_ACTIVITY_FRESHNESS_MS,
  type AgentActivityStore,
} from "../agent-activity-store.js";
import type { SeatInventory } from "../node-inventory.js";
import { readCodexAuthMetadata, type CodexAuthMetadata } from "./codex-auth-reader.js";
import { collectFourBlockReadModel, type ProviderSeat } from "./provider-collect.js";
import { configuredSeatAccounts } from "./provider-seat-accounts.js";
import { precheckSwitch } from "./provider-policy.js";
import { collectReactiveEventSignals } from "./reactive-tap.js";
import type { CodexUsageWindows } from "./codex-usage-windows.js";
import type { ClaudeUsageWindows } from "./claude-usage-windows.js";
import type { UsageReadOutcome, UsageRefreshResult } from "./usage-windows.js";
import type { ClaudeAuthAnswer } from "./claude-auth-status-reader.js";
import type {
  ProviderService,
  ProviderPrecheckInput,
  ProviderSwitchInput,
  ProviderSwitchResult,
} from "./provider-service.js";
import type { ClaudeHomeLogin, FourBlockReadModel, PrecheckResult, ProviderKind, ProviderSignal } from "./provider-types.js";
import type { RigId } from "../rig-id.js";
import type { NodeId } from "../node-id.js";

export interface ProviderServiceImplDeps {
  codexAuthFiles: CodexAuthFiles;
  db: Database.Database;
  /** The seat inventory (U12d-3a): the seats of every rig with their derived state. */
  inventory: SeatInventory;
  /** The host, for the home a seat's accounts are read under when the environment names none. */
  host: Pick<HostEnvironment, "homeDir">;
  /** The rig universe (rigRepo.listRigs()) — each rig's node-inventory contributes seats. */
  listRigs: () => Array<{ id: RigId }>;
  /** Slice-04 C3: the Claude statusline provider_usage signal source (undefined → signals []). */
  collectClaudeSignals?: () => ProviderSignal[];
  /** Slice-04 C4: the shipped structured activity detector. Undefined keeps the reactive lane empty. */
  agentActivityStore?: Pick<AgentActivityStore, "getLatestForNode">;
  /** W2a tap: operator-visible disposition sink. Observability only; never a verification producer. */
  warn?: (message: string) => void;
  /** The environment the Codex auth metadata is read from. Required: the composition root passes the process environment explicitly. */
  env: NodeJS.ProcessEnv;
  /** The shared login home selected at daemon composition. */
  sharedCodexHome?: string;
  now?: () => string;
  /** Slice 01: Codex usage windows, served only while `enabled()` (provider.usage_windows) is true. */
  usageWindows?: { enabled: () => boolean; windows: CodexUsageWindows; claude?: ClaudeUsageWindows };
  /** One bounded `claude auth status` for a seat-owned Claude config home, run only on an explicit Claude refresh. */
  readClaudeHomeIdentity?: (home: string) => Promise<UsageReadOutcome<ClaudeAuthAnswer>>;
}

export class ProviderServiceImpl implements ProviderService {
  /** The last explicit refresh's login per seat-owned Claude home, in memory (a read never starts a native probe). */
  private readonly claudeHomeLogins = new Map<string, ClaudeHomeLogin>();

  constructor(private readonly deps: ProviderServiceImplDeps) {}

  async getReadModel(): Promise<FourBlockReadModel> {
    const env = this.deps.env;
    const codexHome = resolveSharedCodexHome(this.deps.sharedCodexHome ?? env.CODEX_HOME, env.HOME ?? this.deps.host.homeDir());
    const asOf = (this.deps.now ?? (() => new Date().toISOString()))();
    let auth: CodexAuthMetadata | undefined;
    let seats: ProviderSeat[] | undefined;
    const readAuth = () => auth ??= readCodexAuthMetadata(this.deps.codexAuthFiles, env, this.deps.host.homeDir(), codexHome);
    const listSeats = () => seats ??= this.listSeats();
    const collectReactiveSignals = (): ProviderSignal[] => {
      if (!this.deps.agentActivityStore) return [];
      const result = collectReactiveEventSignals({
        seats: listSeats(),
        auth: readAuth(),
        activity: this.deps.agentActivityStore,
        now: asOf,
        freshnessMs: AGENT_ACTIVITY_FRESHNESS_MS,
      });
      const warn = this.deps.warn ?? ((message: string) => console.warn(message));
      for (const disposition of [...result.triggers, ...result.discards]) {
        warn(`[provider-reactive-tap] ${JSON.stringify(disposition)}`);
      }
      return result.signals;
    };
    const model = collectFourBlockReadModel({
      readCodexAuth: readAuth,
      listSeats,
      collectSignals: () => [
        ...(this.deps.collectClaudeSignals?.() ?? []),
        ...collectReactiveSignals(),
      ],
      now: () => asOf,
    });
    // Slice 01: memory only. A read never starts a native probe (the wake ladder reads this every tick).
    const usage = this.usageWindowsEnabled() ? this.deps.usageWindows!.windows.project(asOf) : null;
    if (!usage) return model;
    // The read covers only the login active in the daemon's CODEX_HOME: say so whenever saved rig auth
    // profiles exist, so a profile without a row never reads as fine.
    const profiles = model.accounts.filter((a) => a.provider === "codex").map((a) => a.accountId);
    const savedProfiles = profiles.length > 0
      ? { names: profiles, note: "saved rig auth profiles: not read (usage unknown); this reading is only the login active in the daemon's CODEX_HOME" }
      : null;
    const codexRows = savedProfiles ? usage.map((row) => ({ ...row, savedProfiles })) : usage;
    const allUsage = [...codexRows, ...(this.deps.usageWindows!.claude?.project(asOf) ?? [])];
    // Each seat's configured account, from the same seat universe and registry metadata (names only), never
    // linked to a usage row.
    const seatAccounts = configuredSeatAccounts({
      seats: listSeats(),
      auth: readAuth(),
      usage: allUsage,
      claudeSamples: this.deps.usageWindows!.claude?.seatSamples() ?? null,
      codexHome,
      claudeConfigDir: env.CLAUDE_CONFIG_DIR,
      home: env.HOME ?? this.deps.host.homeDir(),
      claudeHomeLogins: this.claudeHomeLogins,
    });
    return { ...model, usage: allUsage, seatAccounts };
  }

  async refreshUsage(provider: ProviderKind): Promise<UsageRefreshResult | { disabled: true } | { unavailable: true }> {
    if (!this.usageWindowsEnabled()) return { disabled: true };
    if (provider === "claude") {
      // Each seat-owned Claude home's login too, one bounded read per distinct home, after the daemon's own.
      const result = await (this.deps.usageWindows!.claude?.refresh() ?? Promise.resolve({ unavailable: true as const }));
      await this.refreshClaudeHomeLogins();
      return result;
    }
    return this.deps.usageWindows!.windows.refresh();
  }

  private usageWindowsEnabled(): boolean {
    if (!this.deps.usageWindows) return false;
    try {
      return this.deps.usageWindows.enabled();
    } catch {
      return false;
    }
  }

  /** A node's own Claude config home (migration 129), or null; a database without the column has none. */
  private seatClaudeHome(nodeId: NodeId): string | null {
    if (this.hasClaudeHomeColumn === undefined) {
      this.hasClaudeHomeColumn = this.deps.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() !== undefined;
    }
    if (!this.hasClaudeHomeColumn) return null;
    return (this.deps.db.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE id = ?").get(nodeId) as { dir: string | null } | undefined)?.dir ?? null;
  }
  private hasClaudeHomeColumn: boolean | undefined;

  private async refreshClaudeHomeLogins(): Promise<void> {
    const read = this.deps.readClaudeHomeIdentity;
    if (!read) return;
    const homes = [...new Set(this.listSeats().map((s) => s.claudeConfigDir).filter((h): h is string => Boolean(h)))].sort();
    for (const home of homes) {
      let outcome: UsageReadOutcome<ClaudeAuthAnswer>;
      try { outcome = await read(home); }
      catch (error) { outcome = { ok: false, at: new Date().toISOString(), reason: "auth_status_failed", detail: error instanceof Error ? error.message : String(error) }; }
      this.claudeHomeLogins.set(home, outcome.ok
        ? { at: outcome.observedAt, outcome: "ok", loggedIn: outcome.auth.loggedIn, email: outcome.auth.email, subscriptionType: outcome.auth.subscriptionType }
        : { at: outcome.at, outcome: "failed", reason: outcome.reason, detail: outcome.detail });
    }
  }

  private listSeats(): ProviderSeat[] {
    const seats: ProviderSeat[] = [];
    for (const rig of this.deps.listRigs()) {
      for (const entry of this.deps.inventory.ofRig(rig.id)) {
        if (!entry.canonicalSessionName) continue;
        seats.push({
          seatSession: entry.canonicalSessionName,
          rigName: entry.rigName ?? "",
          runtime: entry.runtime ?? "unknown",
          lifecycleState: entry.lifecycleState,
          ...(entry.runtime === "claude-code" && this.seatClaudeHome(entry.nodeId) ? { claudeConfigDir: this.seatClaudeHome(entry.nodeId)! } : {}),
        });
      }
    }
    return seats;
  }

  async precheck(input: ProviderPrecheckInput): Promise<PrecheckResult> {
    const model = await this.getReadModel();
    const target = model.accounts.find((a) => a.accountId === input.toAccount);
    // Validate-at-use: an unknown target OR unknown auth fails closed (BR-3 — disk presence never
    // asserts active). Live-conversation state is not yet wired (the C2 activity seam), so assume
    // live — the conservative direction never strands a conversation silently. This is the MANUAL
    // precheck variant (no triggeringSignal; that's for automated policy-driven switches).
    return precheckSwitch({
      targetProvider: target?.provider ?? "codex",
      targetAuthState: target?.authState ?? "unknown",
      seatHasLiveConversation: true,
    });
  }

  async switchAccount(input: ProviderSwitchInput): Promise<ProviderSwitchResult> {
    // Precheck-gate: never switch past an unsafe verdict unless explicitly forced.
    const verdict = await this.precheck({ seat: input.seat, toAccount: input.toAccount });
    if (verdict.safe === false && !input.forceUnsafe) {
      const reasons = verdict.reasons.length > 0 ? verdict.reasons : ["precheck_unsafe"];
      return { outcome: "failed_safely", reasons: reasons as [string, ...string[]] };
    }
    // D seam (compose the rig-auth codex switch + BR-1 durable action record) is NOT yet wired.
    // Honest operational failure — never fabricate a succeeded/rebind_in_progress outcome.
    return { outcome: "failed_safely", reasons: ["switch_execution_not_yet_wired"] };
  }
}
