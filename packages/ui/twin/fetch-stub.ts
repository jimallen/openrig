// Daemon-free fetch seam (complements cache-seed; NOT MSW / no service worker).
// Cache-seed (seed.ts) gives instant first paint, but several hooks hardcode
// staleTime:0 + refetchInterval (useNodePreview/useSessionPreview, useSettings,
// useSpecLibrary, useContextFleet, useFiles) and BACKGROUND-REFETCH even when seeded —
// with no daemon those reject and surface "Failed to fetch". This thin fetch override
// answers /api/* from the SAME typed fixtures so the force-refetch hooks resolve to fixture
// data and the twin stays 1:1 and daemon-free. Default for any unmapped /api/* is a benign
// 404 "unavailable" (the hooks' graceful-degrade path), never a rejected fetch.

import {
  rigSummary,
  psEntries,
  specLibrary,
  nodeInventoryByRig,
  rigGraphByRig,
  nodeDetailByKey,
  sessionPreviewByName,
  sliceList,
  steeringPayload,
  missionBriefMd,
  artifactsTreeByPath,
  rigStatusByRig,
  launchPlanByRig,
  hostsResponse,
  configResponse,
  packageInfoById,
  installsByPackage,
  packageValidateResult,
  packagePlanResult,
} from "./fixtures.js";
// CORRECTIVE REDESIGN 2026-07-05 — the one-structure review contract fixtures
// (typed vs useReview.ts). Lookups degrade to a benign 404 on a miss.
import {
  correctiveReviewBySlice,
  correctiveMissionReview,
  correctiveSlices,
  correctiveDetailByName,
  correctiveQitemById,
  correctiveMdByPath,
} from "./corrective/fixtures-corrective.js";
// workspaces-tfl: the surfaces the accessibility scan could not reach before.
import {
  librarySkills,
  skillFilesListByPath,
  skillFilesReadByPath,
  SKILL_ID,
  pluginDetailById,
  pluginUsedById,
  pluginFilesListByPath,
  pluginFilesReadByPath,
  libraryReviewById,
  workflowTraceById,
  proofDetailByName,
  proofTreeByPath,
} from "./fixtures-coverage.js";

// Mission workspace root (matches /api/config workspace.root); the Steering
// tab's brief reads MISSION_BRIEF.md relative to a files-root containing the mission path.
const TWIN_WORKSPACE_ROOT = "/Users/x/code/workspace";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function decodeCapture(match: RegExpExecArray, index: number, routeLabel: string): string {
  const value = match[index];
  if (value === undefined) {
    throw new Error(`Expected capture group ${String(index)} for ${routeLabel}`);
  }
  return decodeURIComponent(value);
}

const realFetch: typeof fetch | undefined =
  typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined;

function route(pathname: string, search: URLSearchParams): Response {
  if (pathname === "/api/rigs/summary") return json(rigSummary);
  if (pathname === "/api/ps") return json(psEntries);
  if (pathname === "/api/hosts") return json(hostsResponse);
  // workspaces-o9o.119: the install flow's validate and plan (POSTs), so the plan table renders every policy status.
  if (pathname === "/api/packages/validate") return json(packageValidateResult);
  if (pathname === "/api/packages/plan") return json(packagePlanResult);
  // workspaces-o9o.115: a package page (info + install history). A package with no fixture falls through to the 404.
  const pkgScoped = /^\/api\/packages\/([^/]+)(\/installs)?$/.exec(pathname);
  if (pkgScoped && pkgScoped[1] !== "summary" && pkgScoped[1] !== "installs") {
    const id = decodeURIComponent(pkgScoped[1] ?? "");
    const body = pkgScoped[2] ? installsByPackage[id] : packageInfoById[id];
    if (body) return json(body);
  }
  // workspaces-o9o.112: a rig's composed status (its rig page's Restore control) and its read-only restore plan (the
  // launch/recovery modal). A rig with no fixture falls through to the benign 404.
  const rigScoped = /^\/api\/rigs\/([^/]+)\/(status|launch-plan)$/.exec(pathname);
  if (rigScoped) {
    const rigId = decodeURIComponent(rigScoped[1] ?? "");
    const body = rigScoped[2] === "status" ? rigStatusByRig[rigId] : launchPlanByRig[rigId];
    if (body) return json(body);
  }
  // Settings (useSettings, staleTime:0). workspace.root unblocks the /project surface
  // (useWorkspaceName); preview settings keep the terminal pane consistent.
  if (pathname === "/api/config") return json(configResponse);
  // workspaces-tfl: the spec library as useSpecLibrary asks for it (GET /api/specs/library[?kind=], and a review per entry).
  // Before this, every /api/specs/* fell through to the 404 and the library pages scanned their error states.
  if (pathname === "/api/specs/library") {
    const kind = search.get("kind");
    return json(kind ? specLibrary.filter((e) => e.kind === kind) : specLibrary);
  }
  const review = /^\/api\/specs\/library\/([^/]+)\/review$/.exec(pathname);
  if (review) {
    const body = libraryReviewById[decodeURIComponent(review[1] ?? "")];
    return body ? json(body) : json({ error: "not_found" }, 404);
  }
  // workspaces-tfl: the skill library, one skill's files, and one plugin's detail and files.
  if (pathname === "/api/skills/library") return json(librarySkills);
  const skillFiles = /^\/api\/skills\/([^/]+)\/files\/(list|read)$/.exec(pathname);
  if (skillFiles && decodeURIComponent(skillFiles[1] ?? "") === SKILL_ID) {
    const p = search.get("path") ?? "";
    const body = skillFiles[2] === "list" ? skillFilesListByPath[p] : skillFilesReadByPath[p];
    if (body) return json(body);
  }
  const plugin = /^\/api\/plugins\/([^/]+)(\/used-by|\/files\/list|\/files\/read)?$/.exec(pathname);
  if (plugin) {
    const id = decodeURIComponent(plugin[1] ?? "");
    const p = search.get("path") ?? "";
    const body = plugin[2] === undefined ? pluginDetailById[id]
      : plugin[2] === "/used-by" ? pluginUsedById[id]
      : !pluginDetailById[id] ? undefined
      : plugin[2] === "/files/list" ? pluginFilesListByPath[p] : pluginFilesReadByPath[p];
    if (body) return json(body);
  }
  // workspaces-tfl: a workflow instance's trace (its page). An unknown instance falls through to the 404.
  const trace = /^\/api\/workflow\/([^/]+)\/trace$/.exec(pathname);
  if (trace) {
    const body = workflowTraceById[decodeURIComponent(trace[1] ?? "")];
    if (body) return json(body);
  }
  if (pathname.startsWith("/api/spec-library") || pathname.startsWith("/api/library")) return json(specLibrary);
  // Workspace slices (the /project surface; missions derive from these).
  // The corrective demo slices merge into the base list (same fictional family).
  if (pathname === "/api/slices") {
    return json({ ...sliceList, slices: [...sliceList.slices, ...correctiveSlices], totalCount: sliceList.slices.length + correctiveSlices.length });
  }

  // CORRECTIVE — the composed one-structure review contract (§3.1).
  let cr = /^\/api\/review\/slice\/([^/]+)$/.exec(pathname);
  if (cr) {
    const v = correctiveReviewBySlice[decodeCapture(cr, 1, "/api/review/slice/:id")];
    return v ? json(v) : json({ error: "not_found" }, 404);
  }
  cr = /^\/api\/review\/mission\/([^/]+)$/.exec(pathname);
  if (cr) {
    const v = correctiveMissionReview[decodeCapture(cr, 1, "/api/review/mission/:id")];
    return v ? json(v) : json({ error: "not_found" }, 404);
  }
  if (pathname === "/api/review/agents") {
    const scope = search.get("scope") ?? "";
    const m07 = correctiveReviewBySlice["EX.2.0.0.07"];
    if (scope.startsWith("slice:")) {
      const v = correctiveReviewBySlice[scope.slice("slice:".length)];
      return v ? json(v.agents) : json({ error: "not_found" }, 404);
    }
    return m07 ? json({ ...m07.agents, scope }) : json({ error: "not_found" }, 404);
  }
  // Slice-page prerequisite (useSliceDetail) — miss → the page's honest 404.
  cr = /^\/api\/slices\/([^/]+)$/.exec(pathname);
  if (cr) {
    const sliceName = decodeCapture(cr, 1, "/api/slices/:name");
    const v = correctiveDetailByName[sliceName] ?? proofDetailByName[sliceName];
    return v ? json(v) : json({ error: "not_found" }, 404);
  }
  // useQueueItemMap — feed-card actionability + NeedsYou drill.
  cr = /^\/api\/queue\/([^/]+)$/.exec(pathname);
  if (cr) {
    const v = correctiveQitemById[decodeCapture(cr, 1, "/api/queue/:id")];
    return v ? json(v) : json({ error: "not_found" }, 404);
  }

  // Mission Steering tab.
  // Panel 1: GET /api/steering -> the STEERING.md projection payload.
  if (pathname === "/api/steering") return json(steeringPayload);
  // useMission -> mission root path (Panel 2 reads MISSION_BRIEF.md relative to it).
  const mm = /^\/api\/missions\/([^/]+)$/.exec(pathname);
  if (mm) {
    const missionId = decodeCapture(mm, 1, "/api/missions/:id");
    return json({ missionId, missionPath: `${TWIN_WORKSPACE_ROOT}/missions/${missionId}`, slices: [] });
  }
  // useFilesRoots -> a root that CONTAINS the mission path (so useScopeMarkdown resolves).
  if (pathname === "/api/files/roots") {
    return json({ roots: [{ name: "workspace", path: TWIN_WORKSPACE_ROOT }] });
  }
  // useFilesList (the Artifacts navigator): per-folder entries.
  if (pathname === "/api/files/list") {
    const p = search.get("path") ?? "";
    return json({ root: "workspace", path: p, entries: artifactsTreeByPath[p] ?? proofTreeByPath[p] ?? [] });
  }
  // useFilesRead -> MISSION_BRIEF.md (Panel 2) + the corrective evidence md
  // (the §7.2 RIGHT drawer is LIVE in the twin); other files unavailable.
  if (pathname === "/api/files/read") {
    const p = search.get("path") ?? "";
    if (p.endsWith("MISSION_BRIEF.md")) {
      return json({ content: missionBriefMd, mtime: "2026-06-23T08:30:00.000Z", contentHash: "twin-brief" });
    }
    const md = correctiveMdByPath[p];
    if (md) return json({ content: md, mtime: "2025-09-01T02:40:00.000Z", contentHash: `twin-${p}` });
    return json({ error: "not_found" }, 404);
  }

  // Embedded terminal preview (session-keyed).
  let m = /^\/api\/sessions\/([^/]+)\/preview$/.exec(pathname);
  if (m) {
    const name = decodeCapture(m, 1, "/api/sessions/:name/preview");
    const lines = Number(search.get("lines") ?? 100);
    const fx = sessionPreviewByName[name];
    // Echo the requested line count; content is the same dummy regardless of N.
    return fx ? json({ ...fx, lines }) : json({ unavailable: true, reason: "preview_unavailable" }, 404);
  }
  // Node-keyed preview is unused on the seeded surfaces -> graceful unavailable.
  if (/^\/api\/rigs\/[^/]+\/nodes\/[^/]+\/preview$/.test(pathname)) {
    return json({ unavailable: true, reason: "preview_unavailable" }, 404);
  }

  m = /^\/api\/rigs\/([^/]+)\/nodes\/([^/]+)$/.exec(pathname);
  if (m) {
    const detail = nodeDetailByKey[`${decodeCapture(m, 1, "/api/rigs/:rigId/nodes/:nodeId")}::${decodeCapture(m, 2, "/api/rigs/:rigId/nodes/:nodeId")}`];
    return detail ? json(detail) : json({ error: "not_found" }, 404);
  }
  m = /^\/api\/rigs\/([^/]+)\/nodes$/.exec(pathname);
  if (m) return json(nodeInventoryByRig[decodeCapture(m, 1, "/api/rigs/:rigId/nodes")] ?? []);
  m = /^\/api\/rigs\/([^/]+)\/graph$/.exec(pathname);
  if (m) return json(rigGraphByRig[decodeCapture(m, 1, "/api/rigs/:rigId/graph")] ?? { nodes: [], edges: [] });

  // Benign default: graceful "unavailable", never a rejected fetch.
  return json({ unavailable: true, reason: "twin_offline" }, 404);
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input).url;
  try {
    const u = new URL(url, "http://twin.local");
    if (u.pathname.startsWith("/api/")) return route(u.pathname, u.searchParams);
  } catch {
    /* fall through to real fetch */
  }
  if (realFetch) return realFetch(input, init);
  return json({ unavailable: true, reason: "twin_offline" }, 404);
});

export {};
