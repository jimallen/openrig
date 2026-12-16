// workspaces-o9o.130 — the pure half of the twin accessibility scan: what is scanned (every route of src/routes.tsx, a
// parameterised one filled with a twin fixture id, plus the dialogs the twin can open), what is not and why, and how axe-core's
// results are folded into a report by rule and surface. No IO here; a11y-scan.ts drives the browser.

/**
 * One scripted step before the scan (workspaces-tfl): at most one action on the first element matching its selector, then,
 * when `expect` is given, wait for that element. `click` clicks it; `focus` gives it keyboard focus (the scan checks it then
 * matches :focus-visible); `hover` moves the mouse over it (checked against :hover). A step with only `expect` proves the
 * page rendered its fixture rather than an empty or error state. A step that cannot be done fails the scan, named.
 */
export interface Step {
  click?: string;
  focus?: string;
  hover?: string;
  expect?: string;
}

/** The action of a step and its selector, or null for an expect-only step. */
export function stepAction(step: Step): { kind: "click" | "focus" | "hover"; selector: string } | null {
  if (step.click !== undefined) return { kind: "click", selector: step.click };
  if (step.focus !== undefined) return { kind: "focus", selector: step.focus };
  if (step.hover !== undefined) return { kind: "hover", selector: step.hover };
  return null;
}

/** Why a step is malformed (no field, or more than one action), or null. */
export function stepProblem(step: Step): string | null {
  const actions = [step.click, step.focus, step.hover].filter((a) => a !== undefined).length;
  if (actions > 1) return "more than one action";
  if (actions === 0 && step.expect === undefined) return "neither an action nor an expect";
  return null;
}

/**
 * One page of the twin to scan, in the state its steps leave it in. A dialog surface's id starts "dialog: " and its steps
 * open the dialog; an interaction-state surface's id starts "state: ".
 */
export interface Surface {
  id: string;
  /** The route path given to TWIN_ROUTE. */
  route: string;
  /** The route pattern in src/routes.tsx this surface covers. */
  pattern: string;
  steps?: Step[];
}

const page = (pattern: string, route = pattern): Surface => ({ id: route, route, pattern });

/** Every route the twin can render, parameters filled from twin/fixtures.ts, plus the dialogs it can open. */
export const SURFACES: Surface[] = [
  page("/"), page("/topology"), page("/for-you"), page("/project"), page("/agents"), page("/fleet"), page("/workflows"),
  page("/specs"), page("/specs/applications"), page("/specs/skills"), page("/specs/plugins"), page("/files"),
  page("/settings"), page("/settings/policies"), page("/settings/log"), page("/settings/status"), page("/search"),
  page("/lab/project-graphics-preview"), page("/lab/card-previews"), page("/lab/vellum-lab"),
  page("/lab/vellum-bg/a-large"), page("/lab/vellum-bg/b-small"), page("/lab/vellum-bg/c-allover"),
  page("/import"), page("/packages"), page("/packages/install"), page("/bootstrap"), page("/agents/validate"),
  page("/specs/rig"), page("/specs/agent"), page("/discovery"), page("/bundles/inspect"), page("/bundles/install"),
  page("/context"), page("/mission-control"), page("/slices"), page("/progress"), page("/steering"),
  page("/topology/rig/$rigId", "/topology/rig/rig_alpha"),
  page("/topology/rig/$rigId", "/topology/rig/rig_bravo"),
  page("/topology/pod/$rigId/$podName", "/topology/pod/rig_alpha/lead"),
  page("/topology/seat/$rigId/$logicalId", "/topology/seat/rig_alpha/lead.coordinator"),
  page("/project/mission/$missionId", "/project/mission/release-1.0.0"),
  page("/project/slice/$sliceId", "/project/slice/EX.1.0.0.01"),
  // The corrective demo slice: the only seeded Review media (plan, delivered and walkthrough sections).
  page("/project/slice/$sliceId", "/project/slice/EX.2.0.0.07"),
  page("/specs/library/$entryId", "/specs/library/spec_build_rig"),
  page("/specs/$specKind/$specName", "/specs/rig/acme-build"),
  page("/rigs/$rigId", "/rigs/rig_alpha"),
  page("/rigs/$rigId/nodes/$logicalId", "/rigs/rig_alpha/nodes/lead.coordinator"),
  page("/packages/$packageId", "/packages/pkg_relay"),
  page("/slices/$name", "/slices/EX.1.0.0.01"),
  {
    id: "dialog: restore (LaunchRecoveryModal)", route: "/topology/rig/rig_bravo", pattern: "/topology/rig/$rigId",
    steps: [{ click: '[data-testid="rig-primary-action-rig_bravo"]', expect: '[data-testid="launch-recovery-modal"]' }],
  },
  {
    id: "dialog: rollback (PackageDetail)", route: "/packages/pkg_relay", pattern: "/packages/$packageId",
    steps: [{ click: '[data-testid="rollback-btn"]', expect: '[data-testid="rollback-dialog"]' }],
  },
  {
    id: "dialog: open in terminal (TerminalLauncher)", route: "/topology/rig/rig_alpha", pattern: "/topology/rig/$rigId",
    steps: [{ click: '[data-testid="terminal-launcher-button"]', expect: '[data-testid="terminal-launcher-dialog"]' }],
  },
  // Non-Radix dialogs (role="dialog" by hand). The drawer is one component with one body per selection kind.
  {
    id: "dialog: queue item drawer (SharedDetailDrawer qitem)", route: "/for-you", pattern: "/for-you",
    steps: [{ click: '[data-testid^="feed-card-show-context-"]', expect: '[data-testid="shared-detail-drawer"]' }],
  },
  {
    id: "dialog: file drawer (SharedDetailDrawer file)", route: "/project/slice/EX.2.0.0.07", pattern: "/project/slice/$sliceId",
    steps: [{ click: '[data-testid="plan-full-prd"]', expect: '[data-testid="shared-detail-drawer"]' }],
  },
  {
    id: "dialog: image lightbox (Lightbox)", route: "/project/slice/EX.2.0.0.07", pattern: "/project/slice/$sliceId",
    steps: [{ click: '[data-testid="plan-artifact-stack-mockup.png-image"]', expect: '[data-testid="proof-lightbox"]' }],
  },
  // workspaces-tfl: the routes and dialogs the twin had no fixture for (twin/fixtures-coverage.ts). The first step of each
  // waits for an element only the fixture-backed page renders, so a route that falls back to its empty or error state is a
  // failed scan, not a scan of that state.
  {
    id: "/workflow/instance/wf_inst_review_1", route: "/workflow/instance/wf_inst_review_1", pattern: "/workflow/instance/$instanceId",
    steps: [{ expect: '[data-testid="workflow-instance-graph"]' }],
  },
  {
    id: "/specs/skills/<review-flow>", route: "/specs/skills/b3BlbnJpZy1tYW5hZ2VkOmNvcmUvcmV2aWV3LWZsb3c", pattern: "/specs/skills/$skillToken",
    steps: [{ expect: '[data-testid="skill-detail-viewer-content"]' }],
  },
  {
    id: "/specs/skills/<review-flow>/file/<examples/walkthrough.md>",
    route: "/specs/skills/b3BlbnJpZy1tYW5hZ2VkOmNvcmUvcmV2aWV3LWZsb3c/file/ZXhhbXBsZXMvd2Fsa3Rocm91Z2gubWQ",
    pattern: "/specs/skills/$skillToken/file/$fileToken",
    steps: [{ expect: '[data-testid="skill-detail-viewer-path"]' }],
  },
  {
    id: "/plugins/vendored:openrig-core", route: "/plugins/vendored:openrig-core", pattern: "/plugins/$pluginId",
    steps: [{ expect: '[data-testid="plugin-detail-viewer-content"]' }],
  },
  {
    id: "dialog: sub-spec drawer (SharedDetailDrawer sub-spec)", route: "/specs/library/spec_build_rig", pattern: "/specs/library/$entryId",
    steps: [
      { click: '[data-testid="lib-tab-configuration"]', expect: '[data-testid="lib-member-sub-spec-dev-impl"]' },
      { click: '[data-testid="lib-member-sub-spec-dev-impl"]', expect: '[data-testid="shared-detail-drawer"] [data-testid="sub-spec-preview"]' },
    ],
  },
  {
    id: "dialog: proof image viewer (ProofImageViewer)", route: "/for-you", pattern: "/for-you",
    steps: [{ click: '[data-testid="feed-card-proof-screenshot-proof-01/restore.png"]', expect: '[data-testid="proof-image-viewer"]' }],
  },
  {
    id: "dialog: proof capture lightbox (Lightbox ProofTab)", route: "/project/slice/EX.2.0.0.07", pattern: "/project/slice/$sliceId",
    steps: [
      { click: '[data-testid="project-tab-proof"]', expect: '[data-testid="proof-thumb-stack-390-delivered.png"] button' },
      { click: '[data-testid="proof-thumb-stack-390-delivered.png"] button', expect: '[data-testid="proof-lightbox"]' },
    ],
  },
  // workspaces-tfl: interaction states. Each leaves the page in a state the default load never shows: rows expanded, cards
  // open, an element with keyboard focus or under the mouse. Selectors measured in the twin at e49450fdf (rows start closed).
  {
    id: "state: topology tree with a rig and its first pod expanded", route: "/topology", pattern: "/topology",
    steps: [
      { click: 'button[aria-label="Expand acme-build"]', expect: 'button[aria-label="Collapse acme-build"]' },
      { click: '[data-testid^="topology-pod-rig_alpha-"] button[aria-label^="Expand"]', expect: '[data-testid^="topology-pod-rig_alpha-"] button[aria-label^="Collapse"]' },
    ],
  },
  {
    id: "state: project portfolio with both missions expanded", route: "/project", pattern: "/project",
    steps: [
      { click: '[data-testid="portfolio-toggle-release-2.0.0"]', expect: '[data-testid="portfolio-toggle-release-2.0.0"][aria-expanded="true"]' },
      { click: '[data-testid="portfolio-toggle-release-1.0.0"]', expect: '[data-testid="portfolio-toggle-release-1.0.0"][aria-expanded="true"]' },
    ],
  },
  {
    id: "state: storytelling cards with every kind open", route: "/lab/card-previews", pattern: "/lab/card-previews",
    steps: [
      { click: '[data-testid="feed-card-shipped-first-conveyor-run-toggle"]', expect: '[data-testid="feed-card-shipped-first-conveyor-run-toggle"][aria-expanded="true"]' },
      { click: '[data-testid="feed-card-incident-auth-bearer-tailscale-trust-toggle"]', expect: '[data-testid="feed-card-incident-auth-bearer-tailscale-trust-toggle"][aria-expanded="true"]' },
      { click: '[data-testid="feed-card-progress-release-0.3.1-toggle"]', expect: '[data-testid="feed-card-progress-release-0.3.1-toggle"][aria-expanded="true"]' },
      { click: '[data-testid="feed-card-approval-qitem-20260511201234-abcdef01-toggle"]', expect: '[data-testid="feed-card-approval-qitem-20260511201234-abcdef01-toggle"][aria-expanded="true"]' },
      { click: '[data-testid="feed-card-concept-concept-storytelling-primitives-toggle"]', expect: '[data-testid="feed-card-concept-concept-storytelling-primitives-toggle"][aria-expanded="true"]' },
    ],
  },
  {
    id: "state: review agents band with every agent row open", route: "/project/slice/EX.2.0.0.07", pattern: "/project/slice/$sliceId",
    steps: [
      { click: "details:not([open]) > summary", expect: "details[open]" },
      { click: "details:not([open]) > summary" },
      // Each click needs a row still closed, so three clicks that find their target open all three rows.
      { click: "details:not([open]) > summary" },
    ],
  },
  {
    id: "state: keyboard focus on a card toggle", route: "/lab/card-previews", pattern: "/lab/card-previews",
    steps: [{ focus: '[data-testid="feed-card-shipped-first-conveyor-run-toggle"]' }],
  },
  {
    id: "state: mouse over a card toggle", route: "/lab/card-previews", pattern: "/lab/card-previews",
    steps: [{ hover: '[data-testid="feed-card-incident-auth-bearer-tailscale-trust-toggle"]' }],
  },
];

/**
 * Dialogs the twin cannot open, with why: every dialog component (dialogComponents) is scanned through a SURFACES entry
 * or named here, and so is every drawer kind and image-dialog opener the inventory counts. Each is a gap in the scan.
 */
export const DIALOGS_NOT_SCANNED: { dialog: string; reason: string }[] = [
  { dialog: "SharedDetailDrawer system", reason: "no opener: nothing in src sets a \"system\" selection (dead code, reported in workspaces-tfl)" },
  { dialog: "ProofImageViewer (TestsVerificationTab)", reason: "TestsVerificationTab is mounted nowhere in src (dead code, reported in workspaces-tfl); the same viewer is scanned from a feed card" },
  { dialog: "SnapshotPanel", reason: "mounted nowhere in src (dead code, reported in workspaces-tfl)" },
];

/** The component a dialog surface opens: the first word inside the id's parentheses. */
export function dialogComponentOf(surface: Surface): string | null {
  const name = /\(([A-Za-z0-9]+)/.exec(surface.id)?.[1];
  return surface.id.startsWith("dialog: ") && surface.steps?.length && name ? name : null;
}

/**
 * Every component in a source tree that renders a dialog: a hand-written role="dialog" (or alertdialog), or a Radix
 * DialogContent / AlertDialogContent, or a VellumSheet (whose role="dialog" lives in the ui primitive). The ui primitives
 * themselves are not components a person opens, so src/components/ui/ is skipped. Comments are stripped first: a comment
 * that mentions a dialog does not make one. `files`: path -> source.
 */
export function dialogComponents(files: Record<string, string>): string[] {
  const out: Set<string> = new Set();
  for (const [file, text] of Object.entries(files)) {
    if (file.includes("/components/ui/")) continue;
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
    if (/role=["{]+(alert)?dialog/.test(code) || /<(DialogContent|AlertDialogContent|VellumSheet)\b/.test(code)) {
      const baseName = file.split("/").pop();
      if (baseName === undefined) throw new Error(`Invalid file path: ${file}`);
      out.add(baseName.replace(/\.tsx?$/, ""));
    }
  }
  return [...out].sort();
}

/** Routes the twin has no fixture for, with why. Each is a gap in the scan, reported as one. */
export const NOT_SCANNED: { pattern: string; reason: string }[] = [];

/** Every `path: "..."` in a routes source (src/routes.tsx). */
export function routePatterns(routesSource: string): string[] {
  return [...routesSource.matchAll(/^\s*path:\s*"([^"]+)"/gm)].flatMap((m) => (m[1] !== undefined ? [m[1]] : []));
}

/** Route patterns neither scanned nor listed as not scanned. Empty when the scan accounts for every route. */
export function unaccountedRoutes(patterns: string[], surfaces: Surface[], notScanned: { pattern: string }[]): string[] {
  const covered = new Set([...surfaces.map((s) => s.pattern), ...notScanned.map((n) => n.pattern)]);
  return patterns.filter((p) => !covered.has(p));
}

/**
 * The router's error screen ("Something went wrong!", then "Show Error" or, once opened, "Hide Error" and the message) in
 * place of the page: the scan must not report that screen's markup as the route's. Returns the message (or "" when it is not
 * shown), or null when the page did not crash. Measured: /settings crashed in the twin on 2026-11-18.
 */
export function crashMessage(pageText: string): string | null {
  const lines = pageText.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== "Something went wrong!") return null;
  const at = lines.indexOf("Hide Error");
  return at >= 0 ? lines.slice(at + 1).join(" ").slice(0, 300) : "";
}

export type Theme = "light" | "dark";
export type Impact = "critical" | "serious" | "moderate" | "minor";

/** One axe rule's violation on one scanned surface (the fields of axe-core's result this report reads). */
export interface Violation {
  id: string;
  impact: Impact | null;
  help: string;
  helpUrl: string;
  /** The offending elements' selectors. */
  targets: string[];
}

export type ScanRecord =
  | { surface: string; theme: Theme; ok: true; violations: Violation[] }
  | { surface: string; theme: Theme; ok: false; error: string };

export interface RuleSummary {
  id: string;
  impact: Impact | null;
  help: string;
  helpUrl: string;
  /** Total offending elements, across surfaces and themes. */
  nodes: number;
  hits: { surface: string; theme: Theme; nodes: number; targets: string[] }[];
}

const IMPACT_RANK: Record<Impact, number> = { critical: 0, serious: 1, moderate: 2, minor: 3 };
const rank = (i: Impact | null) => (i === null ? 4 : IMPACT_RANK[i]);

/** Violations folded by rule: most severe first, then most elements, then rule id. A failed scan contributes nothing here. */
export function summarizeByRule(records: ScanRecord[]): RuleSummary[] {
  const rules: Map<string, RuleSummary> = new Map();
  for (const r of records) {
    if (!r.ok) continue;
    for (const v of r.violations) {
      const rule = rules.get(v.id) ?? { id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, nodes: 0, hits: [] };
      if (rank(v.impact) < rank(rule.impact)) rule.impact = v.impact;
      rule.nodes += v.targets.length;
      rule.hits.push({ surface: r.surface, theme: r.theme, nodes: v.targets.length, targets: v.targets });
      rules.set(v.id, rule);
    }
  }
  return [...rules.values()].sort((a, b) => rank(a.impact) - rank(b.impact) || b.nodes - a.nodes || a.id.localeCompare(b.id));
}

/** The report: totals, one section per rule (surfaces and themes it hit), then the failed scans and the routes not scanned. */
export function renderMarkdown(
  records: ScanRecord[],
  notScanned: { pattern: string; reason: string }[],
  meta: { axeVersion: string; commit: string; ruleSet?: "default" | "all" },
  dialogsNotScanned: { dialog: string; reason: string }[] = [],
): string {
  const ok = records.filter((r) => r.ok);
  const failed = records.filter((r): r is Extract<ScanRecord, { ok: false }> => !r.ok);
  const rules = summarizeByRule(records);
  const clean = ok.filter((r) => r.ok && r.violations.length === 0).length;
  const lines = [
    `# Twin accessibility scan (axe-core ${meta.axeVersion}, ${meta.ruleSet === "all" ? "every rule, off-by-default and experimental included" : "default rules"})`,
    "",
    `Commit ${meta.commit}. ${String(ok.length)} scans (surface x theme) ran, ${String(clean)} clean; ${String(failed.length)} failed; ${String(rules.length)} rules violated, ${String(rules.reduce((n, r) => n + r.nodes, 0))} elements.`,
    "",
  ];
  for (const r of rules) {
    lines.push(`## ${r.id} (${r.impact ?? "no impact"}): ${r.help}`, "", r.helpUrl, "");
    for (const h of r.hits) lines.push(`- ${h.surface} [${h.theme}]: ${String(h.nodes)} (${h.targets.slice(0, 3).join(" | ")}${h.targets.length > 3 ? " | ..." : ""})`);
    lines.push("");
  }
  if (failed.length) {
    lines.push("## Scans that failed", "");
    for (const f of failed) lines.push(`- ${f.surface} [${f.theme}]: ${f.error}`);
    lines.push("");
  }
  lines.push("## Routes not scanned", "");
  for (const n of notScanned) lines.push(`- ${n.pattern}: ${n.reason}`);
  if (notScanned.length === 0) lines.push("None: every route is scanned.");
  if (dialogsNotScanned.length) {
    lines.push("", "## Dialogs not scanned", "");
    for (const d of dialogsNotScanned) lines.push(`- ${d.dialog}: ${d.reason}`);
  }
  return lines.join("\n") + "\n";
}
