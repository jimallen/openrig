import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildInternalLeakMessage,
  scanInternalLeaks,
  shippedAddressMask,
} from "./internal-leak-scanner.mjs";
import { withShippedKernelAddresses } from "./shipped-kernel-addresses.mjs";

/** @import { ExecFileSyncOptionsWithStringEncoding } from "node:child_process" */
/** @import { LeakRules } from "./internal-leak-scanner.mjs" */

/**
 * @typedef {object} SectionFence
 * @property {string} [begin]
 * @property {string} [end]
 */

/**
 * @typedef {LeakRules & {
 *   section_fence?: SectionFence,
 *   frontmatter_drop_keys?: readonly string[],
 * }} PublicSkillRules
 */

/**
 * @typedef {object} Membership
 * @property {number} [version]
 * @property {Readonly<Record<string, readonly string[]>>} [product_public]
 * @property {Readonly<Record<string, readonly string[]>>} [not_public]
 * @property {readonly string[]} [pending_author_public]
 * @property {readonly string[]} [vendored_ship_with_provenance]
 */

/**
 * @typedef {object} EdgeConfig
 * @property {string} path
 * @property {"categorized" | "mirror-of-spec" | "flat"} layout
 */

/**
 * @typedef {object} SkillLayout
 * @property {readonly string[]} edges
 * @property {string | null} [category]
 */

/**
 * @typedef {object} Layout
 * @property {Readonly<Record<string, EdgeConfig>>} edges
 * @property {Readonly<Record<string, SkillLayout>>} skills
 */

/**
 * @typedef {object} Digests
 * @property {Readonly<Record<string, Readonly<Record<string, string>>>>} edges
 */

/**
 * @typedef {object} MirrorCheck
 * @property {boolean} stale
 * @property {string[]} changes
 * @property {string} output
 */

/**
 * @typedef {object} GeneratedEdgeChange
 * @property {string} edge
 * @property {string} path
 * @property {string} reason
 */

/**
 * @typedef {object} GeneratedEdgeCheck
 * @property {boolean} stale
 * @property {GeneratedEdgeChange[]} changes
 */

/**
 * @typedef {object} GeneratedEdgeInputs
 * @property {string} [repoRoot]
 * @property {unknown} [layout]
 * @property {unknown} [digests]
 * @property {ReadonlySet<string>} [externalCanonPending]
 */

/**
 * @typedef {(
 *   file: string,
 *   args: readonly string[],
 *   options: ExecFileSyncOptionsWithStringEncoding,
 * ) => string} RsyncExec
 */

/**
 * @typedef {object} RegenerateInputs
 * @property {string} canonRoot
 * @property {string} repoRoot
 * @property {Membership} membership
 * @property {PublicSkillRules} rules
 * @property {unknown} layout
 * @property {RsyncExec} [exec]
 */

/**
 * @typedef {object} RegenerateResult
 * @property {GeneratedEdgeChange[]} changes
 */

/**
 * @typedef {object} AuthoringDependencies
 * @property {() => unknown} [generateControlPlaneJson]
 * @property {() => RegenerateInputs} [readAuthoringInputs]
 * @property {(inputs: RegenerateInputs) => Promise<RegenerateResult>} [regeneratePublicSkills]
 */

/**
 * @typedef {object} MainDependencies
 * @property {(repoRoot: string) => unknown} [syncMirrors]
 * @property {string} [repoRoot]
 * @property {() => Pick<MirrorCheck, "stale" | "changes">} [checkMode]
 * @property {(inputs: GeneratedEdgeInputs) => Promise<GeneratedEdgeCheck>} [checkGeneratedEdges]
 * @property {GeneratedEdgeInputs} [checkInputs]
 * @property {() => Promise<RegenerateResult>} [authoringApplyMode]
 * @property {(message: string) => void} [log]
 */

/**
 * @typedef {object} MirrorPlan
 * @property {string} cleanTarget
 * @property {string} boundaryReal
 * @property {string[]} existingTargetFiles
 * @property {Map<string, string>} expected
 */

/**
 * @typedef {object} FrontmatterEntry
 * @property {number} indent
 * @property {string} key
 * @property {string} value
 */

// Mirror canonical skills from packages/daemon/specs/agents/shared/skills/
// to <repo-root>/skills/_canonical/, and the global rigs skill from
// skills/rigs/ to packages/daemon/assets/skills/rigs/ at build time.
// Hand-authored files at <repo-root>/skills/ (README, CHANGELOG, LICENSE, rigs/)
// are NEVER touched by the canonical mirror.

export const SOURCE_DIR = "packages/daemon/specs/agents/shared/skills/";
export const TARGET_DIR = "skills/_canonical/";
export const RIGS_SOURCE_DIR = "skills/rigs/";
export const RIGS_TARGET_DIR = "packages/daemon/assets/skills/rigs/";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const EXCLUDES = [
  "feedback.md",
  "evals/",
  ".DS_Store",
  "*.local.md",
];

/**
 * @param {{ dryRun: boolean }} options
 * @returns {string[]}
 */
function rsyncArgs({ dryRun }) {
  // --checksum compares file contents via hash instead of mtime+size.
  // Used in --check (dry-run) mode so the drift-detect is content-stable
  // — a `git checkout` or `cp` updating mtimes does NOT register as drift
  // when the bytes match. In apply mode we keep the default (mtime+size)
  // for speed; rsync's archive flag preserves mtime so subsequent checks
  // stay clean.
  return [
    "-a",
    "--delete",
    "--delete-excluded",
    "--itemize-changes",
    ...(dryRun ? ["-n", "--checksum"] : []),
    ...EXCLUDES.map((p) => `--exclude=${p}`),
    SOURCE_DIR,
    TARGET_DIR,
  ];
}

// Parse rsync --itemize-changes output for content or regular-file mode changes.
// First-column codes per rsync(1):
//   `<` / `>` — file transferred (content change)
//   `c`        — created entry (file/dir/symlink/device)
//   `h`        — hardlink redirected
//   `.`        — item exists with NO update OR metadata-only update; retain
//                only `.f...p.....` permission changes
//   `*`        — message line; we only care about `*deleting `
// In --check mode the script invokes rsync with `--checksum`, so a `.`
// leading line means the bytes match even if mtime drifts (e.g., after
// `git checkout` or `cp`); permission is the one metadata field the public
// mirror must preserve, while mtime-only drift stays ignored.
/**
 * @param {string} output
 * @returns {string[]}
 */
export function parseChanges(output) {
  const lines = output.split("\n").filter(Boolean);
  return [
    ...new Set(
      lines.filter(
        (line) =>
          /^[<>ch][fdLDS]/.test(line.slice(0, 2)) ||
          (line.startsWith(".f") && line[5] === "p") ||
          line.startsWith("*deleting "),
      ),
    ),
  ];
}

/**
 * @param {readonly string[]} changes
 * @returns {string}
 */
export function buildStaleMessage(changes) {
  return [
    `Skills mirror is stale at ${TARGET_DIR}: it differs from its source ${SOURCE_DIR}.`,
    "`npm run mirror-skills` does NOT repair this: it regenerates every skill edge from the external skill canon",
    "(OPENRIG_SKILL_CANON_ROOT) and would overwrite a hand edit with the canon's bytes.",
    "Fix: make the change in the skill canon, then run",
    "  OPENRIG_SKILL_CANON_ROOT=<canon root> npm run mirror-skills",
    "If you edited an edge in this repo by hand, carry the same change into the canon, make the edges byte-identical,",
    "then run: node scripts/regen-edge-digests.mjs",
    "Changes that would land:",
    ...changes.map((c) => `  ${c}`),
  ].join("\n");
}

/**
 * @param {{ dryRun: boolean }} options
 * @param {RsyncExec} [exec]
 * @returns {string}
 */
function runRsync({ dryRun }, exec = execFileSync) {
  return exec("rsync", rsyncArgs({ dryRun }), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function ensureTargetExists() {
  if (!existsSync(TARGET_DIR)) {
    mkdirSync(TARGET_DIR, { recursive: true });
  }
}

/**
 * @param {RsyncExec} [exec]
 * @returns {MirrorCheck}
 */
export function checkMode(exec = execFileSync) {
  ensureTargetExists();
  const output = runRsync({ dryRun: true }, exec);
  const changes = parseChanges(output);
  return { stale: changes.length > 0, changes, output };
}

/**
 * @param {string} sourceDir
 * @param {string} targetDir
 * @param {RsyncExec} [exec]
 * @returns {MirrorCheck}
 */
export function checkModeAbsolute(sourceDir, targetDir, exec = execFileSync) {
  const output = exec(
    "rsync",
    rsyncAbsoluteArgs({ sourceDir, targetDir, dryRun: true }),
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const changes = parseChanges(output);
  return { stale: changes.length > 0, changes, output };
}

// The product_public categories the mirror's ship set CONSUMES. Exported so the refs→membership
// chain gate (leg 2) can prove every oracle category is consumed — a category present in the oracle
// but absent here is silently accepted-and-dropped (the 0.4.8/864cea6b stranding: the PM's
// `restored_role_pm_selected` re-add landed in the oracle but this list never read it, so the 10
// pod/pm skills were never re-shipped despite being membership-selected).
export const SHIP_CATEGORIES = [
  "clean",
  "ship_after_fix",
  "ship_misses_add",
  "sanitize_borderlines_ship",
  "restored_role_pm_selected",
];

/**
 * @param {Membership | undefined} membership
 * @returns {string[]}
 */
export function shipSetFromMembership(membership) {
  const productPublic = membership?.product_public ?? {};
  const excluded = new Set([
    ...Object.values(membership?.not_public ?? {}).flat(),
    ...(membership?.pending_author_public ?? []),
  ]);
  return [
    ...SHIP_CATEGORIES.flatMap((category) => productPublic[category] ?? []),
    ...(membership?.vendored_ship_with_provenance ?? []),
  ]
    .filter((skill) => !excluded.has(skill))
    .filter((skill, index, all) => all.indexOf(skill) === index)
    .sort();
}

/**
 * @param {{
 *   canonRoot: string,
 *   stagingRoot: string,
 *   membership: Membership | undefined,
 *   rules: PublicSkillRules,
 * }} input
 * @returns {Promise<void>}
 */
export async function stagePublicSkills({
  canonRoot,
  stagingRoot,
  membership,
  rules,
}) {
  rmSync(stagingRoot, { recursive: true, force: true });
  mkdirSync(stagingRoot, { recursive: true });

  for (const skill of shipSetFromMembership(membership)) {
    const sourceRoot = join(canonRoot, skill);
    if (!existsSync(sourceRoot) || isInternalPath(skill, rules)) continue;

    for (const sourcePath of walkFiles(sourceRoot)) {
      const skillRelative = relative(sourceRoot, sourcePath).replaceAll("\\", "/");
      const publicPath = `${skill}/${skillRelative}`;
      if (isExcludedPath(skillRelative)) continue;
      if (isInternalPath(publicPath, rules)) continue;

      let bytes = readFileSync(sourcePath);
      if (basename(sourcePath) === "SKILL.md") {
        const transformed = stripPublicSkill(
          bytes.toString("utf8"),
          publicPath,
          rules,
        );
        bytes = Buffer.from(transformed);
      } else if (/\.mdx?$/i.test(sourcePath)) {
        bytes = Buffer.from(
          stripInternalFences(
            bytes.toString("utf8"),
            publicPath,
            rules.section_fence,
          ),
        );
      }

      const findings = scanInternalLeaks({ path: publicPath, bytes, rules });
      if (findings.length > 0) {
        throw new Error(buildInternalLeakMessage(findings));
      }

      const targetPath = join(stagingRoot, skillRelative === "." ? skill : publicPath);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, bytes, {
        mode: lstatSync(sourcePath).mode & 0o777,
      });
    }
  }
}

// External-canon-pending skills: authored in the external skill canon and listed in the layout
// ship set, but not yet mirrored into THIS repo (their SKILL.md isn't in git; the canon mirror-apply
// on the cut checklist — run with the explicit canon-root path — lands them). Their layout-missing is
// tolerated here — but ONLY these named few,
// and ONLY while genuinely absent from disk. Any OTHER layout-demanded file missing from disk stays
// LOUD (a future accidental deletion is never silently blessed), and a name that reappears on disk is
// flagged `external-canon-allowlist-stale` so this list self-destructs. Same self-policing shape as the
// P6(A) chain gate. Layout = authority, disk = reality; the digest regen touches only reality.
// (Currently empty: oversight-team and retiring-and-inheriting-a-seat landed via the 2026-08-24
// mirror-apply, so their exemptions self-destructed.)
/** @type {ReadonlySet<string>} */
const EXTERNAL_CANON_PENDING = new Set([]);

/**
 * @param {GeneratedEdgeInputs} inputs
 * @returns {Promise<GeneratedEdgeCheck>}
 */
export async function checkGeneratedEdges({
  repoRoot = process.cwd(),
  layout,
  digests,
  externalCanonPending = EXTERNAL_CANON_PENDING,
}) {
  validateAuthoringLayout(layout);
  validateDigestControl(layout, digests);
  /** @type {GeneratedEdgeChange[]} */
  const changes = [];
  /** @type {Set<string | undefined>} */
  const onDiskSkills = new Set();

  for (const [edge, edgeConfig] of Object.entries(layout.edges).sort()) {
    const edgeRoot = join(repoRoot, edgeConfig.path);
    const expected = digests?.edges?.[edge] ?? {};
    const edgeFiles = walkFiles(edgeRoot);
    const actual = Object.fromEntries(
      edgeFiles.map((path) => [
        relative(edgeRoot, path).replaceAll("\\", "/"),
        sha256(readFileSync(path)),
      ]),
    );

    for (const path of Object.keys(expected).sort()) {
      if (!(path in actual)) {
        changes.push({ edge, path, reason: "missing" });
      } else if (actual[path] !== expected[path]) {
        changes.push({ edge, path, reason: "digest" });
      }
    }
    for (const path of Object.keys(actual).sort()) {
      if (!(path in expected)) {
        changes.push({ edge, path, reason: "unexpected" });
      }
    }

    /**
     * @param {string} path
     * @returns {[string | undefined, { path: string, category: string | null | undefined }]}
     */
    const toActualSkill = (path) => {
      const rel = relative(edgeRoot, path).replaceAll("\\", "/");
      const parts = rel.split("/");
      const flat = edgeConfig.layout === "flat";
      return [
        flat ? parts[0] : parts.at(-2),
        { path: rel, category: flat ? null : parts[0] },
      ];
    };
    const actualSkills = new Map(
      edgeFiles
        .filter((path) => basename(path) === "SKILL.md")
        .map(toActualSkill),
    );
    for (const [skill, actualEntry] of actualSkills) {
      const expectedEntry = skill === undefined ? undefined : layout.skills[skill];
      if (!expectedEntry?.edges?.includes(edge)) {
        changes.push({
          edge,
          path: actualEntry.path,
          reason: "layout-unexpected",
        });
      } else if (
        actualEntry.category !== null &&
        expectedEntry.category !== actualEntry.category
      ) {
        changes.push({
          edge,
          path: actualEntry.path,
          reason: "layout-category",
        });
      }
    }
    for (const skill of actualSkills.keys()) onDiskSkills.add(skill);
    for (const [skill, expectedEntry] of Object.entries(
      layout.skills,
    ).sort()) {
      if (expectedEntry.edges.includes(edge) && !actualSkills.has(skill)) {
        // Tolerate ONLY the named external-canon-pending skills; every other layout-demanded file
        // missing from disk stays loud.
        if (externalCanonPending.has(skill)) continue;
        changes.push({
          edge,
          path: skill,
          reason: "layout-missing",
        });
      }
    }
  }

  // Self-destruct guard: a name reappearing on disk must leave the allowlist. If an external-canon-pending
  // skill is now present, its exemption is stale — flag it LOUD so the list can never silently outlive
  // the gap it covered.
  for (const skill of externalCanonPending) {
    if (onDiskSkills.has(skill)) {
      changes.push({ edge: "-", path: skill, reason: "external-canon-allowlist-stale" });
    }
  }

  return { stale: changes.length > 0, changes };
}

/**
 * @param {RegenerateInputs} inputs
 * @returns {Promise<RegenerateResult>}
 */
export async function regeneratePublicSkills({
  canonRoot,
  repoRoot,
  membership,
  rules,
  layout,
  exec = execFileSync,
}) {
  validateAuthoringLayout(layout);
  const shipping = shipSetFromMembership(membership);
  for (const skill of shipping) {
    if (!existsSync(join(canonRoot, skill))) {
      throw new Error(`Missing shipping skill in canon: ${skill}`);
    }
    if (!layout.skills[skill]?.edges?.length) {
      throw new Error(`Missing shipping skill in edge layout: ${skill}`);
    }
  }

  const temporaryRoot = mkdtempSync(join(tmpdir(), "openrig-public-skills-"));
  try {
    const stagingRoot = join(temporaryRoot, "staging");
    await stagePublicSkills({
      canonRoot,
      stagingRoot,
      membership,
      rules,
    });

    /** @type {GeneratedEdgeChange[]} */
    const changes = [];
    for (const [edge, edgeConfig] of Object.entries(layout.edges).sort()) {
      const projectedRoot = join(temporaryRoot, `edge-${edge}`);
      mkdirSync(projectedRoot, { recursive: true });

      for (const skill of shipping) {
        const skillLayout = layout.skills[skill];
        if (skillLayout === undefined) {
          throw new Error(`Missing shipping skill in edge layout: ${skill}`);
        }
        if (!skillLayout.edges.includes(edge)) continue;
        const category =
          edgeConfig.layout === "flat" ? null : skillLayout.category;
        if (edgeConfig.layout !== "flat" && !category) {
          throw new Error(`Missing category for shipping skill ${skill} on ${edge}`);
        }
        const destination = category
          ? join(projectedRoot, category, skill)
          : join(projectedRoot, skill);
        copyTree(join(stagingRoot, skill), destination);
      }

      const edgeRoot = join(repoRoot, edgeConfig.path);
      mkdirSync(edgeRoot, { recursive: true });
      const output = runRsyncAbsolute(projectedRoot, edgeRoot, exec);
      for (const line of parseChanges(output)) {
        changes.push({
          edge,
          path: rsyncChangePath(line),
          reason: line.startsWith("*deleting ")
            ? "delete"
            : line.startsWith(".f") && line[5] === "p"
              ? "mode"
              : "write",
        });
      }
    }
    return { changes };
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

/**
 * @param {AuthoringDependencies} [dependencies]
 * @returns {Promise<RegenerateResult>}
 */
export async function authoringApplyMode({
  generateControlPlaneJson = defaultGenerateControlPlaneJson,
  readAuthoringInputs = defaultReadAuthoringInputs,
  regeneratePublicSkills: regenerate = regeneratePublicSkills,
} = {}) {
  await generateControlPlaneJson();
  const inputs = readAuthoringInputs();
  const result = await regenerate(inputs);
  if (result.changes.length > 0) {
    await generateControlPlaneJson();
  }
  return result;
}

/**
 * @param {RsyncExec} [exec]
 * @returns {string}
 */
export function applyMode(exec = execFileSync) {
  ensureTargetExists();
  return runRsync({ dryRun: false }, exec);
}

/**
 * @param {string} p
 * @returns {string}
 */
function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

/**
 * @param {string} dirPath
 * @param {string} label
 * @returns {void}
 */
function assertRealDirectory(dirPath, label) {
  const clean = stripTrailingSlashes(dirPath);
  const stat = lstatSync(clean, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a real directory: ${clean}`);
  }
}

/**
 * @param {string} boundaryRoot
 * @param {string} targetPath
 * @returns {void}
 */
function assertNoSymlinkSegments(boundaryRoot, targetPath) {
  const cleanBoundary = resolve(stripTrailingSlashes(boundaryRoot));
  const cleanTarget = resolve(stripTrailingSlashes(targetPath));
  assertRealDirectory(cleanBoundary, "Mirror boundary");
  const rel = relative(cleanBoundary, cleanTarget);
  if (rel.startsWith("..") || rel === "") {
    if (rel === "") return;
    throw new Error(`Mirror target escapes boundary ${cleanBoundary}: ${cleanTarget}`);
  }
  let cur = cleanBoundary;
  for (const segment of rel.split(sep).filter(Boolean)) {
    cur = join(cur, segment);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Mirror path contains symlink or non-directory segment: ${cur}`);
    }
  }
}

/**
 * @param {string} realRoot
 * @param {string} candidateDir
 * @returns {void}
 */
function assertInsideRealRoot(realRoot, candidateDir) {
  const realCandidate = realpathSync(candidateDir);
  if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Mirror destination escapes real target root ${realRoot}: ${realCandidate}`);
  }
}

/**
 * @param {string} cleanBoundary
 * @param {string} cleanTarget
 * @returns {string}
 */
function deepestExistingAncestor(cleanBoundary, cleanTarget) {
  let cur = cleanTarget;
  while (cur !== cleanBoundary) {
    if (lstatSync(cur, { throwIfNoEntry: false })) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cleanBoundary;
}

/**
 * @param {string} sourceDir
 * @param {string} targetDir
 * @param {string} boundaryRoot
 * @returns {MirrorPlan}
 */
function prepareMirrorPlan(sourceDir, targetDir, boundaryRoot) {
  const cleanSource = resolve(stripTrailingSlashes(sourceDir));
  const cleanBoundary = resolve(stripTrailingSlashes(boundaryRoot));
  const cleanTarget = resolve(stripTrailingSlashes(targetDir));
  assertRealDirectory(cleanSource, "Mirror source");
  const sourceFiles = walkFiles(cleanSource);

  assertNoSymlinkSegments(cleanBoundary, cleanTarget);
  const boundaryReal = realpathSync(cleanBoundary);
  assertInsideRealRoot(boundaryReal, deepestExistingAncestor(cleanBoundary, cleanTarget));
  const existingTargetFiles = lstatSync(cleanTarget, { throwIfNoEntry: false }) ? walkFiles(cleanTarget) : [];

  /** @type {Map<string, string>} */
  const expected = new Map();
  for (const srcPath of sourceFiles) {
    const rel = relative(cleanSource, srcPath).replaceAll("\\", "/");
    if (!isExcludedPath(rel)) expected.set(rel, srcPath);
  }
  return { cleanTarget, boundaryReal, existingTargetFiles, expected };
}

/**
 * @param {string} srcPath
 * @param {string} dstPath
 * @param {string} cleanTarget
 * @param {string} targetReal
 * @returns {boolean}
 */
function syncFileIfChanged(srcPath, dstPath, cleanTarget, targetReal) {
  assertNoSymlinkSegments(cleanTarget, dirname(dstPath));
  const dstEntry = lstatSync(dstPath, { throwIfNoEntry: false });
  if (dstEntry?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink inside mirror target: ${dstPath}`);
  }
  const srcBytes = readFileSync(srcPath);
  const srcMode = statSync(srcPath).mode & 0o777;
  const sameBytes = dstEntry?.isFile() && readFileSync(dstPath).equals(srcBytes);
  const sameMode = dstEntry?.isFile() && (dstEntry.mode & 0o777) === srcMode;
  if (sameBytes && sameMode) return false;
  mkdirSync(dirname(dstPath), { recursive: true });
  assertInsideRealRoot(targetReal, dirname(dstPath));
  if (!sameBytes) copyFileSync(srcPath, dstPath);
  chmodSync(dstPath, srcMode);
  return true;
}

/**
 * @param {MirrorPlan} plan
 * @returns {{ copied: number, removed: number }}
 */
function applyMirrorPlan({ cleanTarget, boundaryReal, existingTargetFiles, expected }) {
  if (!existsSync(cleanTarget)) mkdirSync(cleanTarget, { recursive: true });
  const targetReal = realpathSync(cleanTarget);
  assertInsideRealRoot(boundaryReal, cleanTarget);

  let copied = 0;
  for (const [rel, srcPath] of expected) {
    if (syncFileIfChanged(srcPath, join(cleanTarget, rel), cleanTarget, targetReal)) copied += 1;
  }

  let removed = 0;
  for (const existingPath of existingTargetFiles) {
    const rel = relative(cleanTarget, existingPath).replaceAll("\\", "/");
    if (!expected.has(rel)) {
      unlinkSync(existingPath);
      removed += 1;
    }
  }

  pruneEmptySubdirs(cleanTarget);
  return { copied, removed };
}

/**
 * @param {string} sourceDir
 * @param {string} targetDir
 * @param {string} [boundaryRoot]
 * @returns {{ copied: number, removed: number }}
 */
export function syncMirrorPair(
  sourceDir,
  targetDir,
  boundaryRoot = dirname(resolve(stripTrailingSlashes(targetDir))),
) {
  return applyMirrorPlan(prepareMirrorPlan(sourceDir, targetDir, boundaryRoot));
}

/**
 * @param {string} rootDir
 * @returns {void}
 */
function pruneEmptySubdirs(rootDir) {
  const entries = readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const child = join(rootDir, entry.name);
    pruneEmptySubdirs(child);
    if (readdirSync(child).length === 0) {
      rmdirSync(child);
    }
  }
}

/**
 * @param {string} [repoRoot]
 */
export function syncMirrors(repoRoot = REPO_ROOT) {
  // Validate BOTH mirror pairs completely BEFORE any disk write or mkdir so a
  // symlink or boundary failure in the second pair never leaves a partial first mirror.
  const canonicalPlan = prepareMirrorPlan(
    join(repoRoot, SOURCE_DIR),
    join(repoRoot, TARGET_DIR),
    repoRoot,
  );
  const rigsPlan = prepareMirrorPlan(
    join(repoRoot, RIGS_SOURCE_DIR),
    join(repoRoot, RIGS_TARGET_DIR),
    repoRoot,
  );
  const canonical = applyMirrorPlan(canonicalPlan);
  const rigs = applyMirrorPlan(rigsPlan);
  return {
    copied: canonical.copied + rigs.copied,
    removed: canonical.removed + rigs.removed,
    canonical,
    rigs,
  };
}

/**
 * @param {readonly string[]} [argv]
 * @param {MainDependencies} [dependencies]
 * @returns {Promise<void>}
 */
export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const isSync = argv.includes("--sync");
  if (isSync) {
    const sync = dependencies.syncMirrors ?? syncMirrors;
    const repoRoot = dependencies.repoRoot ?? REPO_ROOT;
    sync(repoRoot);
    return;
  }

  const isCheck = argv.includes("--check");

  if (isCheck) {
    // Two independent drift checks, both required: the source -> mirror
    // byte comparison (the one mirror-skills.test.mjs asserts) and the
    // generated-edge digests/layout. --check fails if either is stale, so
    // test:repo and the unit test cannot disagree about the same tree.
    const verifyMirror = dependencies.checkMode ?? checkMode;
    const verify = dependencies.checkGeneratedEdges ?? checkGeneratedEdges;
    const inputs =
      dependencies.checkInputs ??
      (dependencies.checkGeneratedEdges ? {} : readGeneratedCheckInputs());
    const mirror = verifyMirror();
    const generated = await verify(inputs);
    if (mirror.stale) {
      console.error(buildStaleMessage(mirror.changes));
    }
    if (generated.stale) {
      console.error(buildGeneratedStaleMessage(generated.changes));
    }
    if (mirror.stale || generated.stale) {
      process.exitCode = 1;
    }
    return;
  }

  const apply = dependencies.authoringApplyMode ?? authoringApplyMode;
  const log = dependencies.log ?? console.log;
  const { changes } = await apply();
  if (changes.length === 0) {
    log("Public skill edges already in sync; no changes.");
  } else {
    log(`Public skill edge regeneration measured ${changes.length} change(s):`);
    for (const { edge, path, reason } of changes) {
      log(`  ${edge}: ${path} (${reason})`);
    }
  }
}

const entryPoint = process.argv[1];
if (entryPoint !== undefined && import.meta.url === `file://${resolve(entryPoint)}`) {
  await main();
}

/** @returns {GeneratedEdgeInputs} */
function readGeneratedCheckInputs() {
  const repoRoot = process.cwd();
  return {
    repoRoot,
    layout: readJson(join(repoRoot, "scripts/skill-edge-layout.generated.json")),
    digests: readJson(join(repoRoot, "scripts/skill-edge-digests.generated.json")),
  };
}

/**
 * @template T
 * @param {string} path
 * @returns {T}
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** @returns {void} */
function defaultGenerateControlPlaneJson() {
  const repoRoot = process.cwd();
  // Membership, rules and layout come from the product JSON. Only skill content
  // still comes from OPENRIG_SKILL_CANON_ROOT; old YAML selectors are ignored.
  execFileSync(
    process.execPath,
    [
      join(repoRoot, "packages/daemon/scripts/gen-control-plane-json.mjs"),
      "--repo-root",
      repoRoot,
      "--output",
      join(repoRoot, "scripts"),
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
}

/** @returns {RegenerateInputs} */
function defaultReadAuthoringInputs() {
  const repoRoot = process.cwd();
  const canonRoot = process.env["OPENRIG_SKILL_CANON_ROOT"];
  if (!canonRoot) {
    throw new Error(
      "The mirror apply requires OPENRIG_SKILL_CANON_ROOT — set it to the skill-canon root to run the real apply. This is an explicit-path authoring guard (the apply reads the canon from that path), not an authorization gate.",
    );
  }
  return {
    repoRoot,
    canonRoot: resolve(canonRoot),
    membership: readJson(
      join(repoRoot, "scripts/product-public-skills.generated.json"),
    ),
    rules: withShippedKernelAddresses(
      readJson(join(repoRoot, "scripts/internal-tokens.generated.json")),
      repoRoot,
    ),
    layout: readJson(
      join(repoRoot, "scripts/skill-edge-layout.generated.json"),
    ),
  };
}

/**
 * @param {readonly GeneratedEdgeChange[]} changes
 * @returns {string}
 */
function buildGeneratedStaleMessage(changes) {
  return [
    "Generated skill edges are stale. Regenerate the control-plane manifests.",
    ...changes.map(
      ({ edge, path, reason }) => `  ${edge}: ${path} (${reason})`,
    ),
  ].join("\n");
}

/**
 * @param {string} content
 * @param {string} path
 * @param {PublicSkillRules} rules
 * @returns {string}
 */
function stripPublicSkill(content, path, rules) {
  const withoutFences = stripInternalFences(content, path, rules.section_fence);
  const lines = withoutFences.split("\n");
  if (lines[0] !== "---") return withoutFences;

  const end = lines.indexOf("---", 1);
  if (end === -1) return withoutFences;

  const frontmatter = lines.slice(1, end);
  const kept = sanitizeFrontmatterEntries(frontmatter, 0, rules);

  return ["---", ...kept, "---", ...lines.slice(end + 1)].join("\n");
}

/**
 * @param {readonly string[]} lines
 * @param {number} indent
 * @param {PublicSkillRules} rules
 * @returns {string[]}
 */
function sanitizeFrontmatterEntries(lines, indent, rules) {
  /** @type {string[]} */
  const kept = [];
  for (let index = 0; index < lines.length; ) {
    const current = lines[index] ?? "";
    const match = frontmatterEntry(current);
    if (!match || match.indent !== indent) {
      kept.push(current);
      index += 1;
      continue;
    }

    let next = index + 1;
    while (next < lines.length) {
      const candidate = frontmatterEntry(lines[next] ?? "");
      if (candidate && candidate.indent <= indent) break;
      next += 1;
    }
    const children = lines.slice(index + 1, next);
    const configured =
      match.key === "distribution_scope" ||
      (rules.frontmatter_drop_keys ?? []).includes(match.key);
    if (configured) {
      index = next;
      continue;
    }

    const childIndent = firstEntryIndent(children);
    if (match.value === "" && childIndent !== null) {
      const sanitized = sanitizeFrontmatterEntries(children, childIndent, rules);
      if (sanitized.some((line) => line.trim() !== "")) {
        kept.push(current, ...sanitized);
      }
    } else {
      const entry = [current, ...children];
      if (!containsInternalValue(entry.join("\n"), rules)) kept.push(...entry);
    }
    index = next;
  }
  return kept;
}

/**
 * @param {string} line
 * @returns {FrontmatterEntry | null}
 */
function frontmatterEntry(line) {
  const match = /^(\s*)([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line);
  return match
    ? { indent: (match[1] ?? "").length, key: match[2] ?? "", value: match[3] ?? "" }
    : null;
}

/**
 * @param {readonly string[]} lines
 * @returns {number | null}
 */
function firstEntryIndent(lines) {
  for (const line of lines) {
    const entry = frontmatterEntry(line);
    if (entry) return entry.indent;
  }
  return null;
}

/**
 * @param {string} content
 * @param {string} path
 * @param {SectionFence | undefined} fence
 * @returns {string}
 */
function stripInternalFences(content, path, fence) {
  if (!fence?.begin || !fence?.end) return content;

  const lines = content.split("\n");
  /** @type {string[]} */
  const kept = [];
  let openedAt = null;
  for (const [index, line] of lines.entries()) {
    if (line.includes(fence.begin)) {
      if (openedAt !== null) {
        throw new Error(`${path}: unmatched internal fence at line ${index + 1}`);
      }
      openedAt = index + 1;
      continue;
    }
    if (line.includes(fence.end)) {
      if (openedAt === null) {
        throw new Error(`${path}: unmatched internal fence at line ${index + 1}`);
      }
      openedAt = null;
      continue;
    }
    if (openedAt === null) kept.push(line);
  }
  if (openedAt !== null) {
    throw new Error(`${path}: unmatched internal fence at line ${openedAt}`);
  }
  return kept.join("\n");
}

/**
 * @param {string} value
 * @param {PublicSkillRules} rules
 * @returns {boolean}
 */
function containsInternalValue(value, rules) {
  const lower = value.toLowerCase();
  const lowerMasked = shippedAddressMask(rules.shipped_addresses ?? [])(value).toLowerCase();
  return [
    ...(rules.path_prefixes ?? []),
    ...(rules.seat_and_rig_patterns ?? []),
    ...(rules.host_patterns ?? []),
    ...(rules.charged_terms ?? []),
  ].some((token) => (token.startsWith("@") ? lowerMasked : lower).includes(token.toLowerCase()));
}

/**
 * @param {string} path
 * @param {PublicSkillRules} rules
 * @returns {boolean}
 */
function isInternalPath(path, rules) {
  const normalized = path.replaceAll("\\", "/");
  const parts = normalized.split("/");
  return (rules.internal_path_globs ?? []).some((glob) => {
    if (glob === "*.internal.*") {
      return parts.some((part) => part.includes(".internal."));
    }
    if (glob === "**/internal/**") {
      return parts.includes("internal");
    }
    if (glob === "*-internal/**") {
      return parts.some((part) => part.endsWith("-internal"));
    }
    return false;
  });
}

/**
 * @param {string} path
 * @returns {boolean}
 */
function isExcludedPath(path) {
  const normalized = path.replaceAll("\\", "/");
  const parts = normalized.split("/");
  const file = parts.at(-1);
  return EXCLUDES.some((pattern) => {
    if (pattern === "feedback.md") return file === pattern;
    if (pattern === "evals/") return parts.includes("evals");
    if (pattern === ".DS_Store") return file === pattern;
    if (pattern === "*.local.md") return file?.endsWith(".local.md") === true;
    return false;
  });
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

/**
 * @param {string} sourceRoot
 * @param {string} targetRoot
 * @returns {void}
 */
function copyTree(sourceRoot, targetRoot) {
  for (const sourcePath of walkFiles(sourceRoot)) {
    const targetPath = join(targetRoot, relative(sourceRoot, sourcePath));
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(sourcePath, targetPath);
  }
}

/**
 * @param {string} sourceRoot
 * @param {string} targetRoot
 * @param {RsyncExec} exec
 * @returns {string}
 */
function runRsyncAbsolute(sourceRoot, targetRoot, exec) {
  return exec(
    "rsync",
    rsyncAbsoluteArgs({
      sourceDir: sourceRoot,
      targetDir: targetRoot,
      dryRun: false,
    }),
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
}

/**
 * @param {{ sourceDir: string, targetDir: string, dryRun: boolean }} options
 * @returns {string[]}
 */
function rsyncAbsoluteArgs({ sourceDir, targetDir, dryRun }) {
  return [
    "-a",
    "--delete",
    "--delete-excluded",
    "--itemize-changes",
    ...(dryRun ? ["-n"] : []),
    "--checksum",
    ...EXCLUDES.map((pattern) => `--exclude=${pattern}`),
    sourceDir.endsWith("/") ? sourceDir : sourceDir + "/",
    targetDir.endsWith("/") ? targetDir : targetDir + "/",
  ];
}

/**
 * @param {string} line
 * @returns {string}
 */
function rsyncChangePath(line) {
  if (line.startsWith("*deleting ")) return line.slice("*deleting ".length);
  const separator = line.indexOf(" ");
  return separator === -1 ? line : line.slice(separator + 1).trim();
}

/**
 * @param {Layout} layout
 * @param {unknown} digests
 * @returns {asserts digests is Digests}
 */
function validateDigestControl(layout, digests) {
  const digestEdges = isRecord(digests) ? digests["edges"] : undefined;
  if (!isRecord(digestEdges) || Object.keys(digestEdges).length === 0) {
    throw new Error("Digest control must contain edge inventories");
  }
  for (const edge of Object.keys(layout.edges)) {
    if (!isRecord(digestEdges[edge])) {
      throw new Error(`Digest control is missing edge ${edge}`);
    }
  }
}

/**
 * @param {unknown} layout
 * @returns {asserts layout is Layout}
 */
function validateAuthoringLayout(layout) {
  if (!isRecord(layout)) {
    throw new Error("Layout control must contain edges");
  }
  const edges = layout["edges"];
  if (!isRecord(edges) || Object.keys(edges).length === 0) {
    throw new Error("Layout control must contain edges");
  }
  const edgeNames = Object.keys(edges).sort();
  const requiredEdges = ["canonical", "plugin", "spec"];
  if (
    edgeNames.length !== requiredEdges.length ||
    edgeNames.some((edge, index) => edge !== requiredEdges[index])
  ) {
    throw new Error(
      "Layout control must contain exactly canonical, plugin, and spec edges",
    );
  }
  const skills = layout["skills"];
  if (!isRecord(skills) || Object.keys(skills).length === 0) {
    throw new Error("Layout control must contain skills");
  }
  for (const [edge, config] of Object.entries(edges)) {
    const edgePath = isRecord(config) ? config["path"] : undefined;
    const edgeLayout = isRecord(config) ? config["layout"] : undefined;
    if (
      typeof edgePath !== "string" ||
      edgePath.length === 0 ||
      typeof edgeLayout !== "string" ||
      !["categorized", "mirror-of-spec", "flat"].includes(edgeLayout)
    ) {
      throw new Error(`Layout control has invalid edge ${edge}`);
    }
  }
  for (const [skill, config] of Object.entries(skills)) {
    const skillEdges = isRecord(config) ? config["edges"] : undefined;
    if (
      !Array.isArray(skillEdges) ||
      skillEdges.length === 0 ||
      skillEdges.some((edge) => !Object.hasOwn(edges, edge))
    ) {
      throw new Error(`Layout control has invalid skill ${skill}`);
    }
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
