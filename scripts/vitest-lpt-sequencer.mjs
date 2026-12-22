import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";

// The parts of Vitest's own types this module reads; its real specs and context fit them.
/**
 * @typedef {object} TestSpec
 * @property {string} moduleId
 * @property {{ name?: string, config?: { isolate?: boolean, sequence?: { groupOrder?: number } } }} [project]
 */

/**
 * @typedef {object} CachedResult
 * @property {boolean} [failed]
 * @property {number} [duration]
 */

/**
 * @typedef {object} SequencerContext
 * @property {{ root: string, shard?: { index: number, count: number } | undefined }} [config]
 * @property {{ getFileTestResults?: (key: string) => CachedResult | undefined }} [cache]
 */

/**
 * Longest-Processing-Time-first (LPT) Vitest sequencer (workspaces-bnxp).
 *
 * Changes ONLY test-file execution order (pure permutation: never adds, drops,
 * filters, or mutates specs, timeouts, or results). Uses only Node built-ins so
 * it works identically across workspace packages without depending on vitest/node.
 *
 * Ordering priority:
 *   1. Vitest project invariants: groupOrder, project name, isolate flag.
 *   2. Warm Vitest cache: previously failed files first, then longer duration first.
 *   3. Cold cache (or partial cache): heavy real-process / real-terminal / integration
 *      suites first (Tier 0), then larger file size first, then lexicographic path.
 */
const HEAVY_FILE_PATTERNS = [
  /\.real\.test\.[mc]?[jt]sx?$/,
  /\.integration\.test\.[mc]?[jt]sx?$/,
  /-e2e\.test\.[mc]?[jt]sx?$/,
  /^tui-real-terminal-.*\.test\.[mc]?[jt]sx?$/,
  /^orphan-reaper\.test\.[mc]?[jt]sx?$/,
  /^wait-timeout-census\.test\.[mc]?[jt]sx?$/,
];

/**
 * @param {string} moduleId
 * @returns {boolean}
 */
export function isHeavyTestFile(moduleId) {
  const name = basename(moduleId);
  return HEAVY_FILE_PATTERNS.some((re) => re.test(name));
}

/**
 * @param {string} moduleId
 * @returns {number}
 */
function defaultFileSize(moduleId) {
  try {
    return statSync(moduleId).size;
  } catch {
    return 0;
  }
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * @template {TestSpec} T
 * @param {readonly T[]} files
 * @param {{ getCached?: (spec: T) => CachedResult | undefined, getFileSize?: (moduleId: string) => number }} [opts]
 * @returns {T[]}
 */
export function sortTestSpecs(files, opts = {}) {
  const getCached = opts.getCached ?? (() => undefined);
  const getFileSize = opts.getFileSize ?? defaultFileSize;

  const keyed = files.map((spec) => {
    const cached = getCached(spec);
    return {
      spec,
      groupOrder: spec.project?.config?.sequence?.groupOrder ?? 0,
      projectName: spec.project?.name ?? "",
      isolate: Boolean(spec.project?.config?.isolate),
      cachedFailed: cached ? Boolean(cached.failed) : null,
      cachedDuration: cached && typeof cached.duration === "number" ? cached.duration : null,
      tier: isHeavyTestFile(spec.moduleId) ? 0 : 1,
      size: getFileSize(spec.moduleId),
      moduleId: spec.moduleId,
    };
  });

  keyed.sort((a, b) => {
    if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
    if (a.projectName !== b.projectName) return compareStrings(a.projectName, b.projectName);
    if (a.isolate !== b.isolate) return a.isolate ? -1 : 1;

    if (a.cachedDuration !== null && b.cachedDuration !== null) {
      if (a.cachedFailed !== b.cachedFailed) return a.cachedFailed ? -1 : 1;
      if (a.cachedDuration !== b.cachedDuration) return b.cachedDuration - a.cachedDuration;
    }

    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.size !== b.size) return b.size - a.size;
    return compareStrings(a.moduleId, b.moduleId);
  });

  return keyed.map((entry) => entry.spec);
}

/**
 * @param {number} filesCount
 * @param {number} index
 * @param {number} count
 * @returns {[number, number]}
 */
function calculateShardRange(filesCount, index, count) {
  const baseShardSize = Math.floor(filesCount / count);
  const remainderTestFilesCount = filesCount % count;
  if (remainderTestFilesCount >= index) {
    const shardSize = baseShardSize + 1;
    return [shardSize * (index - 1), shardSize * index];
  }
  const shardStart = remainderTestFilesCount * (baseShardSize + 1) + (index - remainderTestFilesCount - 1) * baseShardSize;
  return [shardStart, shardStart + baseShardSize];
}

export class LptVitestSequencer {
  /** @param {SequencerContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
  }

  /**
   * @template {TestSpec} T
   * @param {T[]} files
   * @returns {Promise<T[]>}
   */
  async shard(files) {
    const config = this.ctx?.config;
    if (!config?.shard) return files;
    const { index, count } = config.shard;
    const [shardStart, shardEnd] = calculateShardRange(files.length, index, count);
    const root = config.root.replace(/\\/g, "/");
    return [...files]
      .map((spec) => {
        const specPath = resolve(root, spec.moduleId.replace(/\\/g, "/")).slice(root.length);
        return {
          spec,
          hash: createHash("sha1").update(specPath).digest("hex"),
        };
      })
      .sort((a, b) => compareStrings(a.hash, b.hash))
      .slice(shardStart, shardEnd)
      .map(({ spec }) => spec);
  }

  /**
   * @template {TestSpec} T
   * @param {T[]} files
   * @returns {Promise<T[]>}
   */
  async sort(files) {
    const cache = this.ctx?.cache;
    const root = this.ctx?.config?.root;
    /** @param {T} spec */
    const getCached = (spec) => {
      if (!cache || typeof cache.getFileTestResults !== "function" || !root) return undefined;
      const key = `${spec.project?.name ?? ""}:${relative(root, spec.moduleId)}`;
      return cache.getFileTestResults(key);
    };
    return sortTestSpecs(files, { getCached });
  }
}
