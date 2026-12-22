#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {object} EdgeConfig
 * @property {string} path
 * @property {string} layout
 */

/**
 * @typedef {object} SkillEntry
 * @property {string[]} edges
 * @property {string | null} category
 */

/**
 * @typedef {object} ForwardOverride
 * @property {string[]} edges
 * @property {string | null} [category]
 */

/**
 * @typedef {object} EdgeLayoutConfig
 * @property {number} version
 * @property {string} owner
 * @property {Record<string, EdgeConfig>} edges
 * @property {Record<string, ForwardOverride>} [forward_overrides]
 */

/**
 * @typedef {object} PolicyInputs
 * @property {string} repoRoot
 * @property {string} outputDir
 * @property {string | undefined} [membershipPath]
 * @property {string | undefined} [denylistPath]
 * @property {string | undefined} [layoutPath]
 */

const EDGE_NAMES = ["canonical", "plugin", "spec"];
/** @type {ReadonlySet<unknown>} */
const CATEGORIES = new Set(["core", "pm", "pods", "process", null]);
const REQUIRED_MEMBERSHIP_CATEGORIES = [
  "clean",
  "ship_after_fix",
  "ship_misses_add",
  "sanitize_borderlines_ship",
];
const REQUIRED_DENYLIST_ARRAYS = [
  "path_prefixes",
  "seat_and_rig_patterns",
  "host_patterns",
  "charged_terms",
  "frontmatter_drop_keys",
  "internal_path_globs",
  "allowed_context_substrings",
];

/** @param {PolicyInputs} inputs */
export async function generateControlPlaneJson({
  repoRoot,
  membershipPath,
  denylistPath,
  layoutPath,
  outputDir,
}) {
  /**
   * @param {string} name
   * @param {string | undefined} override
   */
  const policyFile = (name, override) => {
    const source = resolve(repoRoot, "scripts", name);
    if (override !== undefined && resolve(override) !== source) {
      throw new Error(`Policy inputs now live in ${source}. Edit that product JSON; external YAML overrides are no longer supported.`);
    }
    return { name, source };
  };
  const membershipFile = policyFile("product-public-skills.generated.json", membershipPath);
  const denylistFile = policyFile("internal-tokens.generated.json", denylistPath);
  const layoutFile = policyFile("skill-edge-layout.generated.json", layoutPath);
  const policyFiles = [membershipFile, denylistFile, layoutFile];
  const membership = readJson(membershipFile.source);
  const denylist = readJson(denylistFile.source);
  const layout = readJson(layoutFile.source);
  validateMembership(membership, membershipFile.source);
  validateDenylist(denylist, denylistFile.source);
  const digests = buildEdgeDigests({ repoRoot, layout });

  mkdirSync(outputDir, { recursive: true });
  // These three files are authority, despite their historical .generated names.
  // Export exact bytes if requested; an in-place refresh never rewrites them.
  for (const { name, source } of policyFiles) {
    const destination = resolve(outputDir, name);
    if (destination !== source) copyFileSync(source, destination);
  }
  writeJson(join(outputDir, "skill-edge-digests.generated.json"), digests);
}

// Historical projection helper. Regeneration preserves the product JSON bytes.
/** @param {Record<string, unknown> | null | undefined} entry */
export function publicProjection(entry) {
  if (entry == null) {
    throw new TypeError("Cannot project null or undefined entry");
  }
  const value = { ...entry };
  delete value["owner"];
  return value;
}

/** @param {{ repoRoot: string, config: EdgeLayoutConfig, sourcePath?: string }} inputs */
export async function extractSkillEdgeLayout({
  repoRoot,
  config,
  sourcePath = "skill-edge-layout.yaml",
}) {
  validateLayout(config, sourcePath);
  /** @type {Map<string, SkillEntry>} */
  const skills = new Map();

  for (const [edge, edgeConfig] of Object.entries(config.edges).sort()) {
    const edgeRoot = join(repoRoot, edgeConfig.path);
    for (const skillFile of walkFiles(edgeRoot).filter((path) =>
      path.endsWith("SKILL.md"),
    )) {
      const rel = relative(edgeRoot, skillFile).replaceAll("\\", "/");
      const parts = rel.split("/");
      const skill =
        edgeConfig.layout === "flat" ? parts[0] : parts.at(-2);
      if (skill === undefined) throw new Error(`${skillFile}: SKILL.md is not inside a skill folder`);
      const category =
        edgeConfig.layout === "flat" ? null : parts.length >= 3 ? parts[0] ?? null : null;
      const current = skills.get(skill) ?? { edges: [], category };
      if (
        category !== null &&
        current.category !== null &&
        current.category !== category
      ) {
        throw new Error(
          `${sourcePath}: ${skill} has conflicting categories ${current.category} and ${category}`,
        );
      }
      current.category ??= category;
      current.edges.push(edge);
      skills.set(skill, current);
    }
  }

  for (const [skill, override] of Object.entries(
    config.forward_overrides ?? {},
  ).sort()) {
    validateOverride(skill, override, config.edges, sourcePath);
    if (override.edges.length === 0) {
      skills.delete(skill);
      continue;
    }
    const edges = new Set(override.edges);
    if (edges.has("spec")) {
      for (const [edge, edgeConfig] of Object.entries(config.edges)) {
        if (edgeConfig.layout === "mirror-of-spec") edges.add(edge);
      }
    }
    skills.set(skill, {
      edges: [...edges].sort(),
      category: override.category ?? null,
    });
  }

  return {
    version: config.version,
    owner: config.owner,
    edges: sortObject(config.edges),
    skills: Object.fromEntries(
      [...skills.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([skill, entry]) => [
          skill,
          {
            edges: [...new Set(entry.edges)].sort(),
            category: entry.category ?? null,
          },
        ]),
    ),
  };
}

// Exported for the disk-truth digest regen (scripts/regen-edge-digests.mjs): digests derive purely
// from the on-disk edge files + the (already-correct) in-repo layout — no external-canon YAMLs. This
// refreshes file-integrity hashes to match folded reality WITHOUT re-deriving membership/denylist/layout.
// Those product JSON files are authoritative. It hashes PRESENT files only; a layout-demanded file missing from disk is
// never given a digest here, so the staleness check stays loud about it (layout=authority, disk=reality).
/** @param {{ repoRoot: string, layout: { edges: Record<string, { path: string }> } }} inputs */
export function buildEdgeDigests({ repoRoot, layout }) {
  return {
    version: 1,
    edges: Object.fromEntries(
      Object.entries(layout.edges)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([edge, config]) => {
          const root = join(repoRoot, config.path);
          return [
            edge,
            Object.fromEntries(
              walkFiles(root).map((path) => [
                relative(root, path).replaceAll("\\", "/"),
                sha256(readFileSync(path)),
              ]),
            ),
          ];
        }),
    ),
  };
}

/**
 * @param {unknown} value
 * @param {string} sourcePath
 */
function validateMembership(value, sourcePath) {
  if (!isObject(value) || !isObject(value["product_public"])) {
    invalid(sourcePath, "product_public must be an object");
  }
  for (const category of REQUIRED_MEMBERSHIP_CATEGORIES) {
    if (!isStringArray(value["product_public"][category])) {
      invalid(sourcePath, `product_public.${category} must be an array`);
    }
  }
  if (!isStringArray(value["vendored_ship_with_provenance"])) {
    invalid(sourcePath, "vendored_ship_with_provenance must be an array");
  }
  if (!isObject(value["not_public"])) {
    invalid(sourcePath, "not_public must be an object");
  }
  for (const [category, skills] of Object.entries(value["not_public"])) {
    if (!isStringArray(skills)) {
      invalid(sourcePath, `not_public.${category} must be an array`);
    }
  }
  if (!isStringArray(value["pending_author_public"])) {
    invalid(sourcePath, "pending_author_public must be an array");
  }
}

/**
 * @param {unknown} value
 * @param {string} sourcePath
 */
function validateDenylist(value, sourcePath) {
  if (!isObject(value)) invalid(sourcePath, "denylist must be an object");
  for (const field of REQUIRED_DENYLIST_ARRAYS) {
    if (Object.hasOwn(value, field) && !isStringArray(value[field])) {
      invalid(sourcePath, `${field} must be an array`);
    }
  }
  for (const field of REQUIRED_DENYLIST_ARRAYS) {
    if (!isStringArray(value[field])) {
      invalid(sourcePath, `${field} must be an array`);
    }
  }
  if (Object.hasOwn(value, "allowed_context_lines") && (
    !isStringArray(value["allowed_context_lines"]) ||
    value["allowed_context_lines"].some((line) => line === "" || /[\r\n]/.test(line))
  )) {
    invalid(sourcePath, "allowed_context_lines must be an array of nonempty single-line strings");
  }
  if (
    !isObject(value["section_fence"]) ||
    typeof value["section_fence"]["begin"] !== "string" ||
    typeof value["section_fence"]["end"] !== "string"
  ) {
    invalid(sourcePath, "section_fence.begin and section_fence.end are required");
  }
}

/**
 * @param {unknown} value
 * @param {string} sourcePath
 */
function validateLayout(value, sourcePath) {
  if (!isObject(value) || !isObject(value["edges"])) invalid(sourcePath, "edges must be an object");
  const edgeNames = Object.keys(value["edges"]).sort();
  if (
    edgeNames.length !== EDGE_NAMES.length ||
    edgeNames.some((edge, index) => edge !== EDGE_NAMES[index])
  ) {
    invalid(sourcePath, "edges must contain exactly canonical, plugin, and spec");
  }
  for (const edge of EDGE_NAMES) {
    const config = value["edges"][edge];
    if (
      !isObject(config) ||
      typeof config["path"] !== "string" ||
      typeof config["layout"] !== "string" ||
      !["categorized", "mirror-of-spec", "flat"].includes(config["layout"])
    ) {
      invalid(sourcePath, `${edge} edge path/layout is invalid`);
    }
  }
  if (value["extract_from_committed_trees"] !== true) {
    invalid(sourcePath, "extract_from_committed_trees must be true");
  }
  if (!isObject(value["forward_overrides"])) {
    invalid(sourcePath, "forward_overrides must be an object");
  }
  for (const [skill, override] of Object.entries(value["forward_overrides"])) {
    validateOverride(skill, override, value["edges"], sourcePath);
  }
}

/**
 * @param {string} skill
 * @param {unknown} override
 * @param {Record<string, unknown>} edges
 * @param {string} sourcePath
 */
function validateOverride(skill, override, edges, sourcePath) {
  if (
    !isObject(override) ||
    !isStringArray(override["edges"]) ||
    override["edges"].some(
      (edge) =>
        !Object.hasOwn(edges, edge) || !["plugin", "spec"].includes(edge),
    )
  ) {
    invalid(sourcePath, `${skill} edges are invalid`);
  }
  if (!CATEGORIES.has(override["category"] ?? null)) {
    invalid(sourcePath, `${skill} category is invalid`);
  }
}

/** @param {string} path */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * @param {string} path
 * @param {unknown} value
 */
function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function walkFiles(root) {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isSymbolicLink()) {
    throw new Error(`${root}: symlink entries are not allowed`);
  }
  if (stat.isFile()) return [root];
  if (!stat.isDirectory()) {
    throw new Error(`${root}: unsupported filesystem entry`);
  }
  return readdirSync(root)
    .sort()
    .flatMap((entry) => walkFiles(join(root, entry)));
}

/** @param {Buffer} bytes */
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * @template T
 * @param {Record<string, T>} value
 * @returns {Record<string, T>}
 */
function sortObject(value) {
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * @param {string} path
 * @param {string} reason
 * @returns {never}
 */
function invalid(path, reason) {
  throw new Error(`${path}: ${reason}`);
}

/**
 * @param {string[]} argv
 * @returns {PolicyInputs}
 */
function cliOptions(argv) {
  /** @type {Record<string, string>} */
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`Invalid argument near ${key ?? "<end>"}`);
    }
    values[key.slice(2)] = resolve(value);
  }
  const repoRoot = values["repo-root"];
  const outputDir = values["output"];
  if (!repoRoot) throw new Error("--repo-root is required");
  if (!outputDir) throw new Error("--output is required");
  return {
    repoRoot,
    membershipPath: values["membership"],
    denylistPath: values["denylist"],
    layoutPath: values["layout"],
    outputDir,
  };
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === scriptPath) {
  try {
    await generateControlPlaneJson(cliOptions(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
