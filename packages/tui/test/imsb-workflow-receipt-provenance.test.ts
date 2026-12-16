// workspaces-imsb: TUI workflow detail (workflow-model.ts) marks relayed (relay:v1) actors as "(relayed, unverified)"
// and adds the provenance detail line using ztzw's shared helpers (words.ts), while leaving local actors unchanged.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { workflowDetail } from "../src/execution/workflow-model.js";
import type { ExecutionViewSnap } from "../src/execution/execution-model.js";
import { RELAYED_PROVENANCE_DETAIL } from "../src/words.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_MODEL_PATH = resolve(HERE, "../src/execution/workflow-model.ts");

const REQUIRED_WORDS_IMPORTS = [
  "formatActorWithProvenance",
  "isRelayedProvenance",
  "RELAYED_PROVENANCE_DETAIL",
] as const;

function inspectWorkflowModelProvenanceImports(src: string): {
  importedFromWords: string[];
  localCopies: string[];
  inlineLiterals: string[];
} {
  const sf = ts.createSourceFile("workflow-model.ts", src, ts.ScriptTarget.Latest, true);
  const importedFromWords: string[] = [];
  const localCopies: string[] = [];
  const inlineLiterals: string[] = [];
  const forbiddenNames: Set<string> = new Set(REQUIRED_WORDS_IMPORTS);
  const forbiddenLiteral = /relayed,\s*unverified|asserted by a relaying host/i;

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === "../words.js"
      && node.importClause?.namedBindings
      && ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const spec of node.importClause.namedBindings.elements) {
        importedFromWords.push(spec.name.text);
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name && forbiddenNames.has(node.name.text)) {
      localCopies.push(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && forbiddenNames.has(node.name.text)) {
      localCopies.push(node.name.text);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (forbiddenLiteral.test(node.text)) {
        inlineLiterals.push(node.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { importedFromWords, localCopies, inlineLiterals };
}

function makeExecution(opts: {
  receiptActor: string;
  receiptProvenance?: string | null | undefined;
  transitionActor?: string;
  transitionProvenance?: string | null | undefined;
}): ExecutionViewSnap {
  const receipt: Record<string, unknown> = {
    evidenceRef: "proof/release-boundary.md",
    actorSession: opts.receiptActor,
    closedAt: "2026-12-07T01:00:00.000Z",
    ...(opts.receiptProvenance !== undefined ? { identityProvenance: opts.receiptProvenance } : {}),
  };
  const latestTransition: Record<string, unknown> = {
    ts: "2026-12-07T01:05:00.000Z",
    state: "in-progress",
    transition_note: "step handoff",
    actor_session: opts.transitionActor ?? opts.receiptActor,
    ...(opts.transitionProvenance !== undefined ? { identity_provenance: opts.transitionProvenance } : {}),
  };
  return {
    view: "execution",
    mission: "harness-mission",
    derived_at: "2026-12-07T01:10:00.000Z",
    sources: {},
    q1_lanes: [],
    q2_sequencing: [],
    q4_ladder: [],
    q5_park: [],
    lifecycle_instances: [
      {
        instance_id: "wf-imsb-1",
        workflow_name: "project-release-profile",
        workflow_version: "1.0.0",
        description: "Release lifecycle",
        status: "active",
        operation_key: "op-imsb-1",
        compiled_input_digest: "digest-imsb-1",
        identity: { project: "harness-project", mission: "harness-mission" },
        graph_source: { mode: "project-profile", requiredSteps: ["release-boundary"] },
        steps: [{ id: "release-boundary", objective: "Close release boundary" }],
        boundary_obligations: [
          {
            stepId: "release-boundary",
            required: true,
            state: "closed",
            receiptState: "recorded",
            receipt,
          },
        ],
        frontier_packets: [
          {
            packet_id: "pkt-imsb-1",
            step_id: "release-boundary",
            owner: "orch@harness",
            queue_state: "in-progress",
            objective: "Close release boundary",
            summary: "Boundary receipt check",
            evidence_ref: "proof/release-boundary.md",
            latest_transition: latestTransition,
            targeted_action: "rig workflow project wf-imsb-1",
          },
        ],
        dependencies: [],
        sources: [],
        failure_occurrences: [],
        unknowns: [],
      },
    ],
  };
}

describe("workspaces-imsb: workflow-model renders relayed provenance via ztzw shared helper", () => {
  it("census (M4): workflow-model.ts imports all provenance helpers from ../words.js with zero local copies or inline wording", () => {
    const plantedCopy = `
      function formatActorWithProvenance(a: string, p?: string | null) { return p === "relay:v1" ? a + " (relayed, unverified)" : a; }
      const RELAYED_PROVENANCE_DETAIL = "asserted by a relaying host";
    `;
    const planted = inspectWorkflowModelProvenanceImports(plantedCopy);
    expect(planted.importedFromWords).toEqual([]);
    expect(planted.localCopies).toEqual(["formatActorWithProvenance", "RELAYED_PROVENANCE_DETAIL"]);
    expect(planted.inlineLiterals).toHaveLength(2);

    const live = inspectWorkflowModelProvenanceImports(readFileSync(WORKFLOW_MODEL_PATH, "utf8"));
    for (const name of REQUIRED_WORDS_IMPORTS) {
      expect(live.importedFromWords).toContain(name);
    }
    expect(live.localCopies).toEqual([]);
    expect(live.inlineLiterals).toEqual([]);
  });

  it("workflow receipt actor: marks relay:v1 as (relayed, unverified) and adds provenance line at both 80 and 120 cols", () => {
    const execution = makeExecution({
      receiptActor: "peer-op@peer-rig@sparky",
      receiptProvenance: "relay:v1",
    });
    for (const width of [80, 120]) {
      const lines = workflowDetail(execution, "workflow:wf-imsb-1", width, "UTC");
      if (!lines) throw new Error("Expected workflowDetail for workflow:wf-imsb-1");
      const rendered = lines
        .map((l) => l.text)
        .join("\n")
        .replace(/\s+/g, " ");
      expect(rendered, `width=${String(width)}`).toContain("recorded by: peer-op@peer-rig@sparky (relayed, unverified)");
      expect(rendered, `width=${String(width)}`).toContain(`provenance: ${RELAYED_PROVENANCE_DETAIL}`);
    }
  });

  it("workflow receipt actor: leaves transport:v1, seat-credential:v1, null, and absent provenance unchanged", () => {
    for (const provenance of ["transport:v1", "seat-credential:v1", null, undefined] as const) {
      const execution = makeExecution({
        receiptActor: "local-op@harness",
        receiptProvenance: provenance,
      });
      const lines = workflowDetail(execution, "workflow:wf-imsb-1", 120, "UTC");
      if (!lines) throw new Error("Expected workflowDetail for workflow:wf-imsb-1");
      const rendered = lines
        .map((l) => l.text)
        .join("\n")
        .replace(/\s+/g, " ");
      expect(rendered).toContain("recorded by: local-op@harness");
      expect(rendered).not.toContain("relayed");
      expect(rendered).not.toContain("unverified");
      expect(rendered).not.toContain("provenance:");
    }
  });

  it("packet latest_transition actor (M1b): marks relay:v1 as (relayed, unverified) and leaves transport:v1, seat-credential:v1, null, and absent unchanged", () => {
    const relayed = makeExecution({
      receiptActor: "local-op@harness",
      receiptProvenance: "transport:v1",
      transitionActor: "peer-op@peer-rig@sparky",
      transitionProvenance: "relay:v1",
    });
    const relayedLines = workflowDetail(relayed, "packet:pkt-imsb-1", 120, "UTC");
    if (!relayedLines) throw new Error("Expected workflowDetail for packet:pkt-imsb-1");
    const relayedText = relayedLines
      .map((l) => l.text)
      .join("\n")
      .replace(/\s+/g, " ");
    expect(relayedText).toContain("recorded by: peer-op@peer-rig@sparky (relayed, unverified)");
    expect(relayedText).toContain(`provenance: ${RELAYED_PROVENANCE_DETAIL}`);

    for (const provenance of ["transport:v1", "seat-credential:v1", null, undefined] as const) {
      const local = makeExecution({
        receiptActor: "local-op@harness",
        receiptProvenance: "transport:v1",
        transitionActor: "local-op@harness",
        transitionProvenance: provenance,
      });
      const localLines = workflowDetail(local, "packet:pkt-imsb-1", 120, "UTC");
      if (!localLines) throw new Error("Expected workflowDetail for packet:pkt-imsb-1");
      const localText = localLines
        .map((l) => l.text)
        .join("\n")
        .replace(/\s+/g, " ");
      expect(localText).toContain("recorded by: local-op@harness");
      expect(localText).not.toContain("relayed");
      expect(localText).not.toContain("unverified");
      expect(localText).not.toContain("provenance:");
    }
  });
});
