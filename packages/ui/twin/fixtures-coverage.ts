// workspaces-tfl: fixtures for the surfaces the accessibility scan could not reach before (a skill and its file page, a
// plugin, a workflow instance, a rig spec's member rows, proof captures). Typed against the real hook interfaces like
// fixtures.ts, so an interface change breaks the twin build. Identifiers are fictional demo data.

import type { LibrarySkillEntry } from "../src/hooks/useLibrarySkills.js";
import type { SkillFilesListResponse, SkillFilesReadResponse } from "../src/hooks/useSkillFiles.js";
import type { PluginDetail, PluginAgentReference } from "../src/hooks/usePlugins.js";
import type { PluginFilesListResponse, PluginFilesReadResponse } from "../src/hooks/usePluginFiles.js";
import type { FileEntry } from "../src/hooks/useFiles.js";
import type { SliceDetail } from "../src/hooks/useSlices.js";
import type { LibraryRigReview, LibraryAgentReview, LibraryWorkflowReview } from "../src/hooks/useSpecLibrary.js";
import type { WorkflowTrace } from "../src/hooks/useWorkflow.js";
import { correctiveDetailByName } from "./corrective/fixtures-corrective.js";

const MTIME = "2025-09-01T01:30:00.000Z";
const file = (name: string, size: number): FileEntry => ({ name, type: "file", size, mtime: MTIME });
const dir = (name: string): FileEntry => ({ name, type: "dir", size: null, mtime: MTIME });

// ---- Skill library: one skill with a SKILL.md and an examples/ folder. ----

export const SKILL_ID = "openrig-managed:core/review-flow";
const SKILL_ROOT = "/Users/x/.openrig/skills/core/review-flow";

export const librarySkills: LibrarySkillEntry[] = [
  {
    id: SKILL_ID,
    name: "review-flow",
    source: "openrig-managed",
    files: [{ name: "SKILL.md", path: "SKILL.md", size: 1180, mtime: MTIME }],
    absolutePath: SKILL_ROOT,
  },
];

const skillMd = [
  "---",
  "name: review-flow",
  "description: How a seat hands a unit to its reviewer and reads the verdict back.",
  "---",
  "",
  "# Review flow",
  "",
  "1. Hand the unit back with the lane, the tip and the proof.",
  "2. The reviewer forms its own view before it reads yours.",
  "3. Fix only the findings; a re-review covers the fix.",
  "",
  "See `examples/walkthrough.md` for one unit end to end.",
].join("\n");

const walkthroughMd = [
  "# Walkthrough",
  "",
  "A unit in the wide lane, from hand-back to merge.",
  "",
  "```sh",
  "rig send exec-cos@demo 'READY FOR REVIEW'",
  "```",
].join("\n");

/** Skill folder listings by relative path ("" is the skill root). */
export const skillFilesListByPath: Record<string, SkillFilesListResponse> = {
  "": { skillId: SKILL_ID, path: "", entries: [file("SKILL.md", 1180), dir("examples")] },
  examples: { skillId: SKILL_ID, path: "examples", entries: [file("walkthrough.md", 220)] },
};

const skillRead = (p: string, content: string): SkillFilesReadResponse => ({
  skillId: SKILL_ID, path: p, absolutePath: `${SKILL_ROOT}/${p}`, content, mtime: MTIME, contentHash: `twin-${p}`, size: content.length,
});
export const skillFilesReadByPath: Record<string, SkillFilesReadResponse> = {
  "SKILL.md": skillRead("SKILL.md", skillMd),
  "examples/walkthrough.md": skillRead("examples/walkthrough.md", walkthroughMd),
};

// ---- Plugins: one vendored plugin with a manifest, a skill, a hook and an MCP server. ----

export const PLUGIN_ID = "vendored:openrig-core";
const PLUGIN_ROOT = "/Users/x/.openrig/plugins/openrig-core";

export const pluginDetailById: Record<string, PluginDetail> = {
  [PLUGIN_ID]: {
    entry: {
      id: PLUGIN_ID, name: "openrig-core", version: "0.4.7", description: "The skills and hooks every OpenRig seat loads.",
      source: "vendored", sourceLabel: "OpenRig (vendored)", runtimes: ["claude", "codex"], path: PLUGIN_ROOT,
      lastSeenAt: MTIME, skillCount: 1,
    },
    claudeManifest: {
      raw: { name: "openrig-core", version: "0.4.7" }, name: "openrig-core", version: "0.4.7",
      description: "The skills and hooks every OpenRig seat loads.", homepage: null, repository: null, license: "Apache-2.0",
    },
    codexManifest: null,
    skills: [{ name: "review-flow", relativePath: "skills/review-flow" }],
    hooks: [{ runtime: "claude", relativePath: "hooks/hooks.json", events: ["SessionStart", "UserPromptSubmit"] }],
    mcpServers: [{ runtime: "claude", name: "rig-context", command: "rig", transport: "stdio" }],
  },
};

export const pluginUsedById: Record<string, PluginAgentReference[]> = {
  [PLUGIN_ID]: [{ agentName: "implementer", sourcePath: "/Users/x/code/workspace/specs/agents/implementer.yaml", profiles: ["default"] }],
};

const pluginReadme = ["# openrig-core", "", "Skills and hooks every OpenRig seat loads.", "", "- `skills/review-flow`: the review hand-off."].join("\n");

export const pluginFilesListByPath: Record<string, PluginFilesListResponse> = {
  "": { pluginId: PLUGIN_ID, path: "", entries: [file("README.md", pluginReadme.length), dir("skills"), dir("hooks")] },
  skills: { pluginId: PLUGIN_ID, path: "skills", entries: [dir("review-flow")] },
  hooks: { pluginId: PLUGIN_ID, path: "hooks", entries: [file("hooks.json", 96)] },
};

export const pluginFilesReadByPath: Record<string, PluginFilesReadResponse> = {
  "README.md": {
    pluginId: PLUGIN_ID, path: "README.md", absolutePath: `${PLUGIN_ROOT}/README.md`, content: pluginReadme, mtime: MTIME,
    contentHash: "twin-plugin-readme", size: pluginReadme.length,
  },
};

// ---- Proof captures. ----

// A shipped slice whose detail carries one proof packet with a screenshot: the For-You feed shows a proof preview on the
// card that names it (feedEvents seq 105, by tag and in its summary), and a thumbnail opens ProofImageViewer. Built on the corrective slice's
// detail, with its own identity and one packet; the image itself 404s in the twin (an <img> never goes through fetch).
const base = correctiveDetailByName["EX.2.0.0.07"];
if (!base) {
  throw new Error('Missing twin fixture correctiveDetailByName["EX.2.0.0.07"]');
}
export const proofDetailByName: Record<string, SliceDetail> = {
  "EX.1.0.0.01": {
    ...base,
    name: "EX.1.0.0.01",
    missionId: "release-1.0.0",
    slicePath: "/Users/x/code/workspace/missions/release-1.0.0/slices/01-seat-restore",
    displayName: "Seat-scoped post-compaction restore (example)",
    railItem: "01",
    status: "done",
    rawStatus: "merged",
    qitemIds: ["wf-demo-proof"],
    tests: {
      aggregate: { passCount: 1, failCount: 0 },
      proofPackets: [{
        dirName: "proof-01", primaryMarkdown: null, additionalMarkdown: [], videos: [], traces: [],
        screenshots: ["proof-01/restore.png"], passFailBadge: "pass",
      }],
    },
  },
};

// The corrective slice's proof/ folder (its PROOF.md is already a fixture): the Proof tab lists these captures, and a
// thumbnail opens the Lightbox.
export const proofTreeByPath: Record<string, FileEntry[]> = {
  "missions/release-2.0.0/slices/07-review-stack/proof": [file("stack-390-delivered.png", 48213), file("drawer-right.png", 39120)],
};

// ---- Spec library reviews (GET /api/specs/library/:id/review). ----

// The rig spec acme-build (specLibrary spec_build_rig) with a pod of members: its Configuration tab lists them, and a
// member's agent ref opens the SharedDetailDrawer's sub-spec preview.
const buildRigReview: LibraryRigReview = {
  kind: "rig", sourceState: "library_item", libraryEntryId: "spec_build_rig", sourcePath: "/specs/rigs/build.yaml",
  name: "acme-build", version: "1.0.0", summary: "Multi-seat build rig", format: "pod_aware",
  pods: [{
    id: "dev", label: "Development", edges: [{ from: "impl", to: "qa", kind: "delegates_to" }],
    members: [
      { id: "impl", agentRef: "local:agents/impl", runtime: "claude-code", profile: "default" },
      { id: "qa", agentRef: "builtin:agents/qa", runtime: "codex" },
    ],
  }],
  edges: [],
  graph: {
    nodes: [
      { id: "dev.impl", label: "impl", pod: "dev", runtime: "claude-code", kind: "agent" },
      { id: "dev.qa", label: "qa", pod: "dev", runtime: "codex", kind: "agent" },
    ],
    edges: [{ source: "dev.impl", target: "dev.qa", kind: "delegates_to" }],
  },
  raw: ["name: acme-build", "version: 1.0.0", "pods:", "  - id: dev", "    members:", "      - id: impl", "        agent_ref: local:agents/impl", "      - id: qa", "        agent_ref: builtin:agents/qa", ""].join("\n"),
};

// The workflow spec review-changes (specLibrary spec_review_flow), as the instance page asks for it by name and version.
export const WORKFLOW_INSTANCE_ID = "wf_inst_review_1";
const reviewFlowReview: LibraryWorkflowReview = {
  kind: "workflow", libraryEntryId: "workflow:review-changes:1.0.0", name: "review-changes", version: "1.0.0",
  purpose: "Review changed files across dimensions and verify each finding.", targetRig: "acme-build",
  terminalTurnRule: "verify", rolesCount: 3, stepsCount: 3, isBuiltIn: true, sourcePath: "/specs/workflows/review.yaml",
  cachedAt: MTIME,
  topology: {
    nodes: [
      { stepId: "implement", role: "impl", objective: "Build the unit and its tests.", preferredTarget: "dev.impl", isEntry: true, isTerminal: false },
      { stepId: "review", role: "qa", objective: "Review with fresh context.", preferredTarget: "dev.qa", isEntry: false, isTerminal: false, gate: { target: "human", summary: "Sign-off before merge" } },
      { stepId: "verify", role: "lead", objective: "Merge on a pass.", preferredTarget: null, isEntry: false, isTerminal: true },
    ],
    edges: [
      { fromStepId: "implement", toStepId: "review", routingType: "direct" },
      { fromStepId: "review", toStepId: "verify", routingType: "branch", branchOn: "done" },
      { fromStepId: "review", toStepId: "implement", routingType: "branch", branchOn: "failed" },
    ],
  },
  steps: [
    { stepId: "implement", role: "impl", objective: "Build the unit and its tests.", allowedExits: ["handoff"], allowedNextSteps: [{ stepId: "review", role: "qa" }] },
    { stepId: "review", role: "qa", objective: "Review with fresh context.", allowedExits: ["done", "failed"], allowedNextSteps: [{ stepId: "verify", role: "lead" }, { stepId: "implement", role: "impl" }] },
    { stepId: "verify", role: "lead", objective: "Merge on a pass.", allowedExits: ["done"], allowedNextSteps: [] },
  ],
};

export const libraryReviewById: Record<string, LibraryRigReview | LibraryAgentReview | LibraryWorkflowReview> = {
  spec_build_rig: buildRigReview,
  "workflow:review-changes:1.0.0": reviewFlowReview,
};

// ---- A workflow instance (GET /api/workflow/:id/trace): waiting on the review step, one step closed. ----

export const workflowTraceById: Record<string, WorkflowTrace> = {
  [WORKFLOW_INSTANCE_ID]: {
    instance: {
      instanceId: WORKFLOW_INSTANCE_ID, workflowName: "review-changes", workflowVersion: "1.0.0",
      createdBySession: "lead@acme-build", createdAt: "2025-09-01T00:40:00.000Z", status: "waiting",
      currentFrontier: ["review"], currentStepId: "review", hopCount: 1, fallbackSynthesis: null,
      lastContinuationDecision: null, completedAt: null, version: 2, resumeCount: 0, hopsBaseline: 0,
      deadline: {
        state: "overdue-claimed",
        evidence: {
          instanceId: WORKFLOW_INSTANCE_ID, stepId: "review", packetId: "pkt-review-1", ownerSession: "qa@acme-build",
          packetState: "claimed", anchor: "claimed_at", anchorAt: "2025-09-01T01:00:00.000Z", overdueBySeconds: 1800,
          ageSeconds: 5400, claimedAt: "2025-09-01T01:00:00.000Z",
        },
      },
    },
    trail: [{
      trailId: "trail-1", instanceId: WORKFLOW_INSTANCE_ID, stepId: "implement", stepRole: "impl",
      closedAt: "2025-09-01T00:58:00.000Z", closureReason: "handoff", closureEvidence: { commit: "a1b2c3d" },
      actorSession: "impl@acme-build", nextQitemId: "q-review-1", priorQitemId: "q-implement-1",
    }],
  },
};
