import { shellQuote as quote } from "../shell-quote.js";
import { createHash } from "node:crypto";
import type { WorkspaceRepository } from "../workspace-repository.js";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { parseAddress, parseMarkdownSections, resolveAddress, slugifyHeader } from "../markdown-address.js";
import type { ContextPackLibraryService } from "../context-packs/ports.js";
import type { QitemId } from "../qitem-id.js";

/** Filesystem port for reading workflow guidance manifests and catalogs. */
export interface WorkflowGuidanceFiles {
  readText(path: string): string;
  realpath(path: string): string;
}

type Mapping = Record<string, unknown>;
interface Source { kind: string; path: string; sha256: string; binding: "matches-bound" | "differs-from-bound" | "not-bound" }
interface Component { id: string; owner?: string; admission?: string }
/** A workflow's method guidance at one position: its sources, the rendered lines, and with `full` the stories, components, edges and teaching. */
export interface WorkflowGuidance {
  state: string; selectionSource: string | null; catalogSource: string | null; catalogPath: string | null; catalogHash: string | null;
  sources: Source[]; position: string; ownerSession: string | null; unknowns: string[]; expansionCommand: string; lines: string[];
  stories?: { address: string; text: string }[];
  components?: Component[];
  edges?: { from: string; to: string; when?: string }[];
  teaching?: (Component & { address: string; text: string })[];
}
export interface GuidanceInput {
  instanceId: string;
  contextRefs?: string[] | undefined;
  binding?: Record<string, unknown> | null | undefined;
  stepId?: string | undefined;
  ownerSession?: string | undefined;
  packetId?: QitemId | undefined;
  component?: string | undefined;
  full?: boolean;
  library?: ContextPackLibraryService | undefined;
  /** The workspace repository the catalog root is located through (a work tree's top). */
  repository: WorkspaceRepository;
  /** Filesystem port for reading authored manifests and catalogs (production: adapters/node-workflow-guidance-files.ts). */
  files: WorkflowGuidanceFiles;
  /** The OpenRig home a `$OPENRIG_HOME/` catalog address resolves against, read once at the composition root; absent = unavailable, and such an address is refused. */
  openrigHome?: string | undefined;
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const asRecord = (value: unknown): Mapping | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Mapping) : undefined;
const mapping = (value: unknown, at: string): Mapping => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(at + ": expected a mapping");
  return value as Mapping;
};
const string = (value: unknown, at: string): string => {
  if (typeof value !== "string" || !value.trim()) throw Error(at + ": expected non-empty text");
  return value;
};
const describeScalar = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
};

/** Current authored advice. No component cursor, scheduler, cache or adoption write. */
export function readWorkflowGuidance(input: GuidanceInput): WorkflowGuidance {
  const unknowns: string[] = [], sources: Source[] = [], stories: { address: string; text: string }[] = [];
  const bound = Array.isArray(input.binding?.["sources"]) ? input.binding["sources"] as {kind: string; path: string; sha256: string}[] : [];
  const refs = [...new Set([...(input.contextRefs ?? []), ...bound.filter(s => s.kind !== "slice").map(s => s.path)])];
  const manifests: {kind: string; path: string; document: Mapping}[] = [];
  let components: Component[] = [], edges: {from: string; to: string; when?: string}[] = [];
  let selectionSource: string | null = null, catalogSource: string | null = null, catalog: unknown = null;
  let catalogPath: string | null = null, catalogHash: string | null = null;
  let selected = false, selectionInvalid = false;
  let rawComponents: unknown, rawEdges: unknown = [];
  const command = "rig workflow guidance " + quote(input.instanceId) + (input.packetId ? " --packet " + quote(input.packetId) : "");
  const readManifest = (kind: string, path: string) => {
    const text = input.files.readText(path), sha256 = hash(text), prior = bound.find(s => resolve(s.path) === resolve(path));
    sources.push({kind, path, sha256, binding: !prior ? "not-bound" : prior.sha256 === sha256 ? "matches-bound" : "differs-from-bound"});
    const document = mapping(parse(text), path);
    manifests.push({kind, path, document});
    return document;
  };
  try {
    for (const kind of ["project", "mission"]) {
      const paths = refs.filter(ref => ref.endsWith("/" + kind + ".yaml"));
      if (paths.length > 1) throw Error("Multiple " + kind + " sources; select unambiguous authored context: " + paths.join(", "));
      if (paths[0]) readManifest(kind, paths[0]);
    }
    // Bound members are membership, not the active slice. Only an explicit
    // context or a legacy slice's exact executable identity establishes it.
    const slicePaths = refs.filter(ref => ref.endsWith("/slice.yaml"));
    if (asRecord(input.binding?.["graphSource"])?.["mode"] === "legacy-slices" && input.stepId) {
      for (const source of bound.filter(s => s.kind === "slice")) {
        const doc = mapping(parse(input.files.readText(source.path)), source.path);
        const metadata = asRecord(doc["metadata"]);
        if ((metadata?.["id"] ?? dirname(source.path).split("/").at(-1)) === input.stepId) slicePaths.push(source.path);
      }
    }
    const slices = [...new Set(slicePaths)];
    if (slices.length > 1) throw Error("Active slice unknown: multiple explicit slice contexts: " + slices.join(", "));
    if (slices[0]) readManifest("slice", slices[0]);
    for (const source of manifests) {
      if (!("sdlc" in source.document)) continue;
      selected = true;
      const at = source.path + "#sdlc", sdlc = mapping(source.document["sdlc"], at);
      if ("catalog" in sdlc) { catalog = sdlc["catalog"]; catalogSource = source.path; }
      if ("components" in sdlc) {
        rawComponents = sdlc["components"]; selectionSource = source.path;
        rawEdges = []; // Replacement never appends ancestor gates or edges.
      }
      if ("edges" in sdlc) rawEdges = sdlc["edges"];
    }
    if (selected) {
      if (!selectionSource) throw Error("Explicit SDLC selection has no components list; no default gates selected.");
      // Validate only the effective fields consumed below, not overridden advice.
      if (!Array.isArray(rawComponents)) throw Error(selectionSource + "#sdlc.components: expected a list");
      components = rawComponents.map(raw => {
        if (!selectionSource) throw Error("Explicit SDLC selection has no components list; no default gates selected.");
        const c = mapping(raw, selectionSource + "#sdlc.components");
        return {id: string(c["id"], selectionSource + "#sdlc.components.id"),
          ...(c["owner"] === undefined ? {} : {owner: string(c["owner"], selectionSource + "#sdlc.components.owner")}),
          ...(c["admission"] === undefined ? {} : {admission: string(c["admission"], selectionSource + "#sdlc.components.admission")})};
      });
      if (new Set(components.map(c => c.id)).size !== components.length) throw Error(selectionSource + "#sdlc.components: duplicate IDs");
      if (!Array.isArray(rawEdges)) throw Error("Effective sdlc.edges: expected a list");
      edges = rawEdges.map(raw => {
        const e = mapping(raw, "sdlc.edges");
        return {from: string(e["from"], "sdlc.edges.from"), to: string(e["to"], "sdlc.edges.to"),
          ...(e["when"] === undefined ? {} : {when: string(e["when"], "sdlc.edges.when")})};
      });
    }
    for (const edge of edges) if (![edge.from, edge.to].every(id => components.some(c => c.id === id))) throw Error("SDLC edge names an unselected component: " + edge.from + " -> " + edge.to);
  } catch (error) { selectionInvalid = true; unknowns.push(String(error)); }

  if (selected) for (const source of manifests) {
    try {
      const composition = asRecord(source.document["composition"]);
      const markdown = asRecord(composition?.[source.kind + "_markdown"]);
      const ref = markdown?.["spec"] ?? "SPEC.md";
      const address = resolve(dirname(source.path), string(ref, source.path + ": spec"));
      const text = input.files.readText(address);
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      const frontmatterBody = frontmatter?.[1];
      const parsedFrontmatter = frontmatterBody !== undefined ? asRecord(parse(frontmatterBody)) : undefined;
      const intent = parsedFrontmatter?.["intent"];
      stories.push({address: address + (typeof intent === "string" ? " (frontmatter intent)" : "#intent"),
        text: typeof intent === "string" ? intent : resolveAddress(text, ["intent"]).text});
    } catch (error) { unknowns.push(source.path + ": original intent unavailable: " + String(error)); }
  }
  const teaching: (Component & { address: string; text: string })[] = [];
  let catalogMapping: Mapping | null = null;
  if (selected && !selectionInvalid) {
    try {
      if (!catalog || !catalogSource) throw Error("Selected SDLC catalog is missing; no fallback catalog chosen.");
      catalogMapping = mapping(catalog, catalogSource + "#sdlc.catalog");
      const catalogAddress = string(catalogMapping["address"], catalogSource + "#sdlc.catalog.address");
      const {ref, headerPath} = parseAddress(catalogAddress);
      if (catalogMapping["root"] !== undefined && catalogMapping["root"] !== "repository") throw Error("Unknown SDLC catalog root: " + describeScalar(catalogMapping["root"]));
      if (catalogMapping["root"] === "repository") {
        const top = input.repository.topLevel(dirname(catalogSource), 2000);
        if (top.kind !== "root") throw Error(top.kind === "not_a_repository" ? "not a git repository: " + dirname(catalogSource) : top.message);
        const repository = top.path;
        catalogPath = resolve(repository, ref);
      } else if (ref.startsWith("$OPENRIG_HOME/")) {
        if (!input.openrigHome) throw Error("OPENRIG_HOME is unavailable for " + ref);
        catalogPath = join(input.openrigHome, ref.slice("$OPENRIG_HOME/".length));
      } else if (isAbsolute(ref) || ref.startsWith("./") || ref.startsWith("../")) {
        catalogPath = resolve(dirname(catalogSource), ref);
      } else {
        // Existing library owns pack refs. Unmatched refs are paths relative
        // to the declaring manifest, never daemon cwd.
        const library = input.library;
        const entry = library?.list().filter(e => ref.startsWith(e.relativePath + "/")).sort((a,b) => b.relativePath.length - a.relativePath.length)[0];
        if (library && entry) {
          const file = ref.slice(entry.relativePath.length + 1);
          if (!entry.files.some(f => f.path === file)) throw Error(ref + ": file is not declared by the context pack");
          catalogPath = library.resolveFileWithinPack(entry, file);
        } else catalogPath = resolve(dirname(catalogSource), ref);
      }
      catalogPath = input.files.realpath(catalogPath);
      const text = input.files.readText(catalogPath); catalogHash = hash(text);
      // Preserve prose verbatim; only address uniqueness matters to this reader.
      resolveAddress(text, headerPath);
      const sections = parseMarkdownSections(text).filter(s => headerPath.every((p,i) => s.headerPath[i] === p));
      for (const c of components) {
        const candidates = sections.filter(s => slugifyHeader(s.title) === slugifyHeader(c.id));
        const [section] = candidates;
        if (candidates.length !== 1 || !section) { unknowns.push(catalogAddress + ": component " + c.id + " missing or ambiguous"); continue; }
        teaching.push({...c, address: catalogPath + "#" + section.headerPath.join("/"), text: section.text});
      }
    } catch (error) { unknowns.push("SDLC catalog unavailable: " + String(error)); }
  }
  const owned = teaching.filter(c => c.owner === input.ownerSession);
  const relevant = input.component ? teaching.filter(c => c.id === input.component) : owned;
  if (input.component && !relevant.length) unknowns.push("Requested component is not available in the effective selection: " + input.component);
  const expanded = input.full ? (input.component ? relevant : (owned.length ? owned : teaching)) : (input.component ? relevant : owned.length ? owned : teaching).slice(0,1);
  const position = "UNKNOWN: component position is not authored. Exact owner matches establish relevance, not a stage; choose from selected components and explicit edges using current evidence. Array order is presentation only.";
  const catalogAddressDisplay = catalogMapping?.["address"] == null ? "" : describeScalar(catalogMapping["address"]);
  const blocks = [
    ...unknowns.map(u => "UNKNOWN: " + u),
    selected ? "Selected SDLC advice from " + (selectionSource ?? "unknown") + "; catalog from " + (catalogSource ?? "unknown") + ": " + catalogAddressDisplay : "No SDLC composition selected in the available authored context.",
    ...(selected ? ["Current authored advice; component prose is not an adopted executable snapshot. Binding status: " + sources.map(s => s.kind + "=" + s.binding).join(", ") + ". Inspect/adopt YAML changes with rig workflow revise " + quote(input.instanceId) + ".", "Original story:", ...stories.map(s => s.address + "\n" + s.text),
      position,
      "Selected components" + (components.length > 20 && !input.full ? " (first 20 of " + String(components.length) + ")" : "") + ": " + (input.full ? components : components.slice(0,20)).map(c => c.id + (c.owner ? " owner=" + c.owner : " owner=unknown") + (c.admission ? " admission=" + c.admission : "")).join("; "),
      ...(expanded.length ? expanded.map(c => "Selected teaching preview " + c.id + (input.component ? " (explicit component choice), " : owned.length ? " (owner match; not process position), " : " (menu preview; owner relevance unknown), ") + c.address + "\n" + c.text) : ["No exact owner match for " + (input.ownerSession ?? "unknown owner") + "; choose a selected component explicitly to expand."]),
      "Authored edges: " + (edges.length ? (input.full ? edges : edges.slice(0,20)).map(e => e.from + " -> " + e.to + (e.when ? " when " + e.when : "")).join("; ") : "none; do not infer dependencies"),
      "Selection sources: " + sources.map(s => s.path + " sha256=" + s.sha256 + " " + s.binding).join("; "),
      "Referenced teaching: " + (catalogPath ?? "unavailable") + " sha256=" + (catalogHash ?? "unavailable") + ". Current authored advice, not a bound executable snapshot. YAML edits require inspection/adoption with rig workflow revise " + quote(input.instanceId) + "; catalog prose refreshes on read and does not revise the graph."] : []),
  ];
  // Omit whole blocks, never cut a Stop/Skip caveat into a misleading fragment.
  const lines: string[] = []; let omitted = false, size = 0;
  for (const block of blocks) {
    const rendered = block.split("\n").map(line => "Workflow method: " + line);
    if (!input.full && size + rendered.join("\n").length > 5600) { omitted = true; continue; }
    lines.push(...rendered); size += rendered.join("\n").length;
  }
  const expansionCommand = command + " --full" + (input.component ? " --component " + quote(input.component) : "");
  lines.push("Workflow method: " + (omitted ? "Some complete blocks omitted by the compact budget. " : "") + "Expand relevant teaching: " + expansionCommand + "; select another with --component <id>. Read authored caveats and edges before adapting; advice grants no extra assignment.");
  return {state: unknowns.length ? "unknown" : selected ? "selected" : "unselected", selectionSource, catalogSource, catalogPath, catalogHash,
    sources, position, ownerSession: input.ownerSession ?? null, unknowns, expansionCommand, lines,
    ...(input.full ? {stories, components, edges, teaching: expanded} : {})};
}
