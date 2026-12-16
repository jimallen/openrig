// OPR.0.4.6.WF4 (C4) Option B — the operational WORKFLOWS altitude.
//
// ZOOM-ADDRESSED like /agents (arch drift-killer 4 — deliberately not in any
// nav rail; pm/founder confirmed addressable-not-in-nav for v1, no rail icon):
// reached from NEEDS-YOU workflow rows, instance deep-links, and the Library
// page. One glance answers: what is running, where each instance is, what needs
// attention — attention FIRST, in the blessed NEEDS-YOU-first reading order.
//
// FR-4 parity: composed CLIENT-side over the same GET /api/workflow/list +
// /api/workflow/specs reads the WF-3 CLI composes its status rollup from
// (commands/workflow.ts defers a daemon rollup endpoint to a named future
// trigger; this page does arithmetic over daemon-classified rows only, Q4).

import { useNavigate } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { WorkspacePage } from "../WorkspacePage.js";
import { WorkflowHeader } from "../WorkflowScaffold.js";
import {
  useWorkflowInstances,
  useWorkflowSpecs,
  type WorkflowInstanceWithDeadline,
} from "../../hooks/useWorkflow.js";
import { WorkflowInstanceRow, instanceAttentionRank } from "./WorkflowInstancesBand.js";
import { damagedColumns, damagedExplanation } from "../../lib/damaged-row.js";
import type { JSX } from "react";

function groupByWorkflow(
  rows: WorkflowInstanceWithDeadline[],
): { key: string; name: string; version: string; rows: WorkflowInstanceWithDeadline[] }[] {
  const byKey: Map<string, WorkflowInstanceWithDeadline[]> = new Map();
  for (const r of rows) {
    const key = `${r.workflowName}:${r.workflowVersion}`;
    let groupRows = byKey.get(key);
    if (!groupRows) {
      groupRows = [];
      byKey.set(key, groupRows);
    }
    groupRows.push(r);
  }
  const groups = [...byKey.entries()].map(([key, groupRows]) => {
    const sortedRows = groupRows.sort((a, b) => instanceAttentionRank(a) - instanceAttentionRank(b));
    const hottest = sortedRows[0];
    if (!hottest) {
      throw new Error(`Expected non-empty workflow group for ${key}`);
    }
    return {
      key,
      name: hottest.workflowName,
      version: hottest.workflowVersion,
      rows: sortedRows,
      hottestRank: instanceAttentionRank(hottest),
    };
  });
  // Attention-first between groups too: a group ranks by its hottest row.
  groups.sort((a, b) => a.hottestRank - b.hottestRank);
  return groups.map(({ key, name, version, rows: groupRows }) => ({
    key,
    name,
    version,
    rows: groupRows,
  }));
}

export function WorkflowsPage(): JSX.Element {
  const navigate = useNavigate();
  const { data: instances, isLoading } = useWorkflowInstances();
  const { data: specsData } = useWorkflowSpecs();

  const rows = instances ?? [];
  const groups = groupByWorkflow(rows);
  const attention = rows.filter((r) => instanceAttentionRank(r) <= 1).length;
  const live = rows.filter((r) => r.status === "active" || r.status === "waiting").length;
  const closed = rows.filter((r) => r.status === "completed").length;

  const instantiatedNames = new Set(rows.map((r) => `${r.workflowName}:${r.workflowVersion}`));
  const idleSpecs = (specsData?.specs ?? []).filter((s) => !instantiatedNames.has(`${s.name}:${s.version}`));
  // OF-136: cached specs the daemon listed but could not read in full (name:version -> damaged columns).
  const damagedSpecs: Map<string, string[]> = new Map();
  for (const s of specsData?.specs ?? []) {
    const cols = damagedColumns(s);
    if (cols.length > 0) damagedSpecs.set(`${s.name}:${s.version}`, cols);
  }

  return (
    <WorkspacePage>
      <div data-testid="workflows-page" className="space-y-6">
        <WorkflowHeader
          eyebrow="Workflows"
          title="Deterministic Runs"
          description={
            isLoading
              ? "Loading instances…"
              : `${String(rows.length)} instance${rows.length === 1 ? "" : "s"} · ${String(attention)} need attention · ${String(live)} live · ${String(closed)} completed — computed from /api/workflow/list`
          }
          actions={
            <Button variant="outline" size="sm" onClick={() => { void navigate({ to: "/specs" }); }}>
              Workflow Library
            </Button>
          }
        />

        {rows.length === 0 && !isLoading ? (
          <p data-testid="workflows-empty" className="font-mono text-[11px] text-on-surface-variant">
            0 instances — instantiate one from a library spec (rig workflow instantiate) and it appears here
            with its live position.
          </p>
        ) : null}

        {groups.map((g) => {
          const gAttention = g.rows.filter((r) => instanceAttentionRank(r) <= 1).length;
          const gLive = g.rows.filter((r) => r.status === "active" || r.status === "waiting").length;
          const damagedCols = damagedSpecs.get(g.key);
          return (
            <section key={g.key} data-testid={`workflows-group-${g.name}`} className="space-y-2">
              <div className="flex items-center gap-2">
                {damagedCols ? (
                  // OF-136: the library review of a damaged spec cannot be built, so it is not offered here either.
                  <span
                    data-testid={`workflows-group-spec-unopenable-${g.name}`}
                    className="font-mono text-[11px] font-bold text-on-surface"
                  >
                    {g.name} v{g.version}
                  </span>
                ) : (
                <button
                  type="button"
                  data-testid={`workflows-group-spec-${g.name}`}
                  onClick={() => {
                    void navigate({
                      to: "/specs/library/$entryId",
                      params: { entryId: `workflow:${g.name}:${g.version}` },
                    });
                  }}
                  className="font-mono text-[11px] font-bold text-on-surface underline-offset-2 hover:underline"
                >
                  {g.name} v{g.version}
                </button>
                )}
                <span className="font-mono text-[10px] text-on-surface-variant">
                  {g.rows.length} instance{g.rows.length === 1 ? "" : "s"} · {gLive} live
                  {gAttention > 0 ? ` · ▲ ${String(gAttention)}` : ""}
                </span>
                {damagedCols ? (
                  <span
                    data-testid={`workflows-group-spec-damaged-${g.name}`}
                    title={damagedExplanation(damagedCols)}
                    className="font-mono text-[10px] text-on-surface"
                  >
                    ▲ spec DAMAGED ({damagedCols.join(", ")}) · cannot be opened
                  </span>
                ) : null}
              </div>
              <ul className="divide-y divide-outline-variant/50 border border-outline-variant">
                {g.rows.map((i) => (
                  <WorkflowInstanceRow key={i.instanceId} instance={i} />
                ))}
              </ul>
            </section>
          );
        })}

        {idleSpecs.length > 0 ? (
          <section data-testid="workflows-idle-specs" className="space-y-2">
            <div className="font-mono text-[8px] uppercase tracking-[0.16em] text-on-surface-variant">
              Cached Specs — No Instances
            </div>
            <ul className="divide-y divide-outline-variant/50 border border-outline-variant">
              {idleSpecs.map((s) => {
                const damaged = damagedColumns(s);
                if (damaged.length > 0) {
                  // OF-136: listed, named, and not openable: the library review of it cannot be built from unreadable columns.
                  return (
                    <li key={`${s.name}:${s.version}`} data-testid={`workflows-idle-spec-damaged-${s.name}`} className="flex w-full items-center gap-2 px-2 py-1.5">
                      <span className="font-mono text-[11px] text-on-surface" aria-hidden>
                        ▲
                      </span>
                      <span className="font-mono text-[11px] text-on-surface">
                        {s.name} v{s.version}
                      </span>
                      <span className="min-w-0 flex-1 font-mono text-[10px] text-on-surface">
                        DAMAGED: {damagedExplanation(damaged)}
                      </span>
                    </li>
                  );
                }
                return (
                <li key={`${s.name}:${s.version}`}>
                  <button
                    type="button"
                    data-testid={`workflows-idle-spec-${s.name}`}
                    onClick={() => {
                      void navigate({
                        to: "/specs/library/$entryId",
                        params: { entryId: `workflow:${s.name}:${s.version}` },
                      });
                    }}
                    className="flex w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-surface-variant/50"
                  >
                    <span className="font-mono text-[11px] text-on-surface-variant" aria-hidden>
                      ◌
                    </span>
                    <span className="font-mono text-[11px] text-on-surface">
                      {s.name} v{s.version}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-on-surface-variant">
                      {s.purpose ?? ""}
                    </span>
                    <span className="font-mono text-[10px] text-on-surface-variant">
                      {s.isBuiltIn ? "built-in" : "user file"} · 0 instances
                    </span>
                  </button>
                </li>
                );
              })}
            </ul>
          </section>
        ) : null}
      </div>
    </WorkspacePage>
  );
}
