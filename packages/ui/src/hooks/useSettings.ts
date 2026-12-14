// User Settings v0 — UI hooks for the daemon /api/config route.
//
// Consumed by the System drawer Settings tab. Bypasses CLI shell-out
// because the CLI remains the canonical agent-edit path while UI reads
// and writes settings through the daemon HTTP route directly.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { UseMutationResult } from "@tanstack/react-query";

export type SettingSource = "env" | "file" | "default";

export interface ResolvedSetting {
  value: string | number | boolean;
  source: SettingSource;
  defaultValue: string | number | boolean;
}

export type SettingsKey =
  | "daemon.port" | "daemon.host" | "db.path"
  | "transcripts.enabled" | "transcripts.path"
  | "workspace.root" | "workspace.slices_root" | "workspace.steering_path"
  | "workspace.specs_root" | "workspace.projects_root" | "workspace.catalog_path"
  | "files.allowlist" | "progress.scan_roots"
  // Preview Terminal v0 (PL-018) keys.
  | "ui.preview.refresh_interval_seconds"
  | "ui.preview.max_pins"
  | "ui.preview.default_lines"
  // OPR.0.4.0.1 — global cap on simultaneously-live terminals (default 2).
  | "ui.terminal.max_live_terminals"
  // V1 Phase 4 ConfigStore allowlist exception (advisor/operator seats).
  | "agents.advisor_session" | "agents.operator_session"
  // V1 Phase 5 P5-3 ConfigStore allowlist exception (For You feed
  // subscription toggles per for-you-feed.md L144-L151). Same SC-29
  // exception scope as Phase 4 (allowlist-only; no schema migrations
  // / new endpoints / event types).
  | "feed.subscriptions.action_required"
  | "feed.subscriptions.approvals"
  | "feed.subscriptions.shipped"
  | "feed.subscriptions.progress"
  | "feed.subscriptions.audit_log"
  // Slice 27 — Claude auto-compaction policy keys (SC-29 EXCEPTION #10).
  | "policies.claude_compaction.enabled"
  | "policies.claude_compaction.threshold_percent"
  | "policies.claude_compaction.pre_compact_instruction"
  | "policies.claude_compaction.compact_instruction"
  | "policies.claude_compaction.message_inline"
  | "policies.claude_compaction.message_file_path"
  | "policies.claude_compaction.post_restore_audit_instruction"
  // OPR.0.4.6.MH1 — host display name and active host selection.
  | "host.name"
  | "host.selected"
  // OPR.0.4.4.15 (G15-P1) — the ONE registered dynamic key class:
  // per-host feed subscriptions. v1 per-host key set is CLOSED to
  // {enabled}; hostId segment [A-Za-z0-9_-]+, reserved toggle names
  // excluded daemon-side.
  | `feed.subscriptions.${string}.enabled`;

export interface SettingsResponse {
  /** workspace-o9o.159: Partial: a daemon reports the keys it knows, so another version can omit one (the UI twin sent 3
   *  of 13 and /settings crashed). Every reader handles a missing key. */
  settings: Partial<Record<SettingsKey, ResolvedSetting>>;
  /** OPR.0.4.4.15 — additive dynamic-class enumeration: persisted per-host
   *  feed subscriptions. Absent on pre-slice daemons (defensive-optional). */
  feedHostSubscriptions?: { hostId: string; enabled: boolean }[];
}

async function fetchSettings(): Promise<SettingsResponse> {
  const res = await fetch("/api/config");
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `HTTP ${String(res.status)}`);
  }
  return (await res.json()) as SettingsResponse;
}

export function useSettings(): UseQueryResult<SettingsResponse, Error> {
  return useQuery({
    queryKey: ["settings", "all"],
    queryFn: fetchSettings,
    staleTime: 0,
  });
}

/** A new value for one setting. */
export interface SetSettingRequest {
  key: SettingsKey;
  value: string;
}

/** The daemon's reply to a setting change: the value now in force. */
export interface SettingChangeResult {
  ok: boolean;
  resolved: ResolvedSetting;
}

/** Initialise a workspace root; `dryRun` reports without writing. */
export interface InitWorkspaceRequest {
  root?: string;
  force?: boolean;
  dryRun?: boolean;
}

export function useSetSetting(): UseMutationResult<SettingChangeResult, Error, SetSettingRequest, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: SetSettingRequest) => {
      const res = await fetch(`/api/config/${encodeURIComponent(input.key)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: input.value }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP ${String(res.status)}`);
      }
      return res.json() as Promise<SettingChangeResult>;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
  });
}

export function useResetSetting(): UseMutationResult<SettingChangeResult, Error, SettingsKey, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (key: SettingsKey) => {
      const res = await fetch(`/api/config/${encodeURIComponent(key)}`, { method: "DELETE" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP ${String(res.status)}`);
      }
      return res.json() as Promise<SettingChangeResult>;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
  });
}

export interface InitWorkspaceResponse {
  root: string;
  rootCreated: boolean;
  subdirs: { name: string; path: string; created: boolean }[];
  files: { relPath: string; absPath: string; created: boolean; skipped: "exists" | null }[];
  dryRun: boolean;
}

export function useInitWorkspace(): UseMutationResult<InitWorkspaceResponse, Error, InitWorkspaceRequest, unknown> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: InitWorkspaceRequest) => {
      const res = await fetch("/api/config/init-workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP ${String(res.status)}`);
      }
      return res.json() as Promise<InitWorkspaceResponse>;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
  });
}
