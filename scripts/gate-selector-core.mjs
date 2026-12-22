// Pure domain core for the workspaces-qlw7 merge-gate selector (Parts 2 & 3).
// Holds the shared-artery policy, nightly report freshness/verdict policy (matching
// verify-ops's installed nightly-gate.sh format), slow-test classification (census
// files always win), import-graph + changed-identifier reachability, and report
// formatting. Zero FS/process/git I/O — adapters live in scripts/gate-selector.mjs.

/**
 * @import {
 *   DerivedRootBatchResult, FileSourceProbe, FileStaticEnv, GateAnalysisCache, GateFileSources,
 *   GateImportResolver, GatePackage, GatePackagePlan, GatePackageTests, GateRefusal, GateSlowTest,
 *   NamedImport, NightlyEvaluation, ParsedGateFile, SharedArteryHit
 * } from "./gate-selector-core.mjs"
 */
/** @typedef {[start: number, end: number]} OffsetRange */

/** @type {typeof import("./gate-selector-core.mjs").MAX_NIGHTLY_AGE_MS} */
export const MAX_NIGHTLY_AGE_MS = 26 * 60 * 60 * 1000;
/** @type {typeof import("./gate-selector-core.mjs").NIGHTLY_FILENAME_RE} */
export const NIGHTLY_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})(?:-dryrun)?\.md$/;
/** @type {typeof import("./gate-selector-core.mjs").SHA40_RE} */
export const SHA40_RE = /^[0-9a-f]{40}$/;
/** @type {typeof import("./gate-selector-core.mjs").GATE_PACKAGES} */
export const GATE_PACKAGES = Object.freeze(["daemon", "cli", "tui"]);

const VERDICT_LINE_RE = /^- \*\*Verdict:\s*(.+?)\*\*\s*$/m;
const TIMING_LINE_RE =
  /^- Started\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z,\s*ended\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z),\s*wall\s+/m;
const SHA_LINE_RE = /^- release-7:\s*`([0-9a-f]{40})`\s*$/m;

/**
 * Text of a group that the pattern captures on every match.
 * @param {RegExpExecArray} match
 * @param {number} group
 * @returns {string}
 */
function capture(match, group) {
  const text = match[group];
  if (text === undefined) throw new Error(`gate-selector: group ${group} is not captured by every match`);
  return text;
}

/**
 * Track one brace opened or closed inside the innermost template-literal expression.
 * @param {number[]} depths
 * @param {number} delta
 */
function addToInnermostDepth(depths, delta) {
  const last = depths.length - 1;
  depths[last] = (depths[last] ?? 0) + delta;
}

/**
 * Authoritative shared-artery list (workspaces-qlw7 part 3; pinned by
 * scripts/gate-selector.test.mjs). Any diff touching one of these falls back
 * to the full suite.
 * @type {typeof import("./gate-selector-core.mjs").SHARED_ARTERIES}
 */
export const SHARED_ARTERIES = Object.freeze([
  Object.freeze({
    id: "test-helpers-and-harnesses",
    label: "test helpers and harnesses",
    patterns: Object.freeze([
      /^test\//,
      /^packages\/[^/]+\/test\/helpers\//,
      /^packages\/[^/]+\/test\/harness\//,
      // Class rule: any non-test, non-opt-in code file anywhere under packages/*/test/
      // (covers top-level shared harnesses like hc-private-core.ts, fetch-guard.ts,
      // review-fixtures.ts, live-daemon-guard.ts, setup.ts, hermetic-env.setup.ts, etc.).
      /^packages\/[^/]+\/test\/(?!.*\.(?:test|opt-in)\.[cm]?[jt]sx?$).*\.[cm]?[jt]sx?$/,
    ]),
  }),
  Object.freeze({
    id: "vitest-configs",
    label: "vitest configs",
    patterns: Object.freeze([/(?:^|\/)vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s$/]),
  }),
  Object.freeze({
    id: "scripts",
    label: "scripts/",
    patterns: Object.freeze([/^scripts\//]),
  }),
  Object.freeze({
    id: "package-json",
    label: "package.json",
    patterns: Object.freeze([/(?:^|\/)package\.json$/]),
  }),
  Object.freeze({
    id: "lockfiles",
    label: "lockfiles",
    patterns: Object.freeze([/(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/]),
  }),
  Object.freeze({
    id: "event-bus",
    label: "event bus",
    patterns: Object.freeze([
      /^packages\/daemon\/src\/domain\/event-bus\.ts$/,
      /^packages\/daemon\/src\/adapters\/sqlite-rig-event-log\.ts$/,
    ]),
  }),
  Object.freeze({
    id: "db-schema-and-migrations",
    label: "DB schema or migrations",
    patterns: Object.freeze([/^packages\/daemon\/src\/db\//]),
  }),
  Object.freeze({
    id: "daemon-entry-and-composition-roots",
    label: "daemon entry and composition roots",
    patterns: Object.freeze([
      /^packages\/daemon\/src\/(?:index|startup|server)\.ts$/,
      /^packages\/daemon\/src\/adapters\/(?:compose-[^/]+|[^/]+-composition)\.ts$/,
      /^packages\/(?:cli|tui)\/src\/(?:index|main|bin-wrapper)\.ts$/,
    ]),
  }),
]);

/**
 * Pure mapper from one workspace `package.json`'s `"bin"` field to candidate
 * TypeScript/JS source entry paths (workspaces-qlw7 F2).
 * @type {typeof import("./gate-selector-core.mjs").extractPackageBinSources}
 */
export function extractPackageBinSources(pkgDirName, pkgJson) {
  if (!pkgJson || typeof pkgJson !== "object" || !pkgJson.bin) return [];
  const rawTargets = typeof pkgJson.bin === "string"
    ? [pkgJson.bin]
    : typeof pkgJson.bin === "object"
      ? Object.values(pkgJson.bin).filter((v) => typeof v === "string")
      : [];
  /** @type {string[]} */
  const sources = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of rawTargets) {
    const clean = normalizeRelPath(raw);
    let mapped;
    if (clean.startsWith("dist/")) {
      mapped = `packages/${pkgDirName}/src/${clean.slice("dist/".length)}`.replace(/\.[cm]?js$/, ".ts");
    } else {
      const sibling = /^([a-z0-9-]+)\/dist\/(.+)$/.exec(clean);
      if (sibling) {
        mapped = `packages/${sibling[1]}/src/${sibling[2]}`.replace(/\.[cm]?js$/, ".ts");
      } else {
        mapped = `packages/${pkgDirName}/${clean}`;
      }
    }
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      sources.push(mapped);
    }
  }
  return sources.sort();
}

/** @type {typeof import("./gate-selector-core.mjs").normalizeRelPath} */
export function normalizeRelPath(filePath) {
  return String(filePath).replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Return every changed file that hits a shared artery (static rules + dynamic package.json bin entries).
 * @type {typeof import("./gate-selector-core.mjs").matchSharedArteries}
 */
export function matchSharedArteries(changedFiles, { extraEntryFiles = [] } = {}) {
  const extraEntrySet = new Set(extraEntryFiles.map(normalizeRelPath));
  /** @type {SharedArteryHit[]} */
  const hits = [];
  for (const raw of changedFiles) {
    const file = normalizeRelPath(raw);
    let matched = false;
    for (const artery of SHARED_ARTERIES) {
      if (artery.patterns.some((re) => re.test(file))) {
        hits.push({ file, arteryId: artery.id, label: artery.label });
        matched = true;
        break;
      }
    }
    if (!matched && extraEntrySet.has(file)) {
      hits.push({
        file,
        arteryId: "daemon-entry-and-composition-roots",
        label: "daemon entry and composition roots",
      });
    }
  }
  return hits;
}

/**
 * Parse one `handoffs/nightly/<date>[-dryrun].md` report written by verify-ops's
 * installed nightly-gate.sh.
 * @type {typeof import("./gate-selector-core.mjs").parseNightlyReport}
 */
export function parseNightlyReport(filename, content) {
  const nameMatch = NIGHTLY_FILENAME_RE.exec(filename);
  if (!nameMatch) {
    return { ok: false, filename, reason: `filename does not match nightly pattern: ${filename}` };
  }
  const datePrefix = capture(nameMatch, 1);
  const isDryRun = filename.endsWith("-dryrun.md");
  const verdictMatch = VERDICT_LINE_RE.exec(content);
  const timingMatch = TIMING_LINE_RE.exec(content);
  const shaMatch = SHA_LINE_RE.exec(content);

  if (!verdictMatch) {
    return { ok: false, filename, datePrefix, isDryRun, reason: `${filename}: missing Verdict line` };
  }
  if (!timingMatch) {
    return { ok: false, filename, datePrefix, isDryRun, reason: `${filename}: missing Started/ended timestamp line` };
  }
  const endedAt = capture(timingMatch, 1);
  const endedAtMs = Date.parse(endedAt);
  if (!Number.isFinite(endedAtMs)) {
    return { ok: false, filename, datePrefix, isDryRun, reason: `${filename}: invalid ended timestamp ${endedAt}` };
  }
  return {
    ok: true,
    filename,
    datePrefix,
    isDryRun,
    verdict: capture(verdictMatch, 1).trim(),
    endedAt,
    endedAtMs,
    sha: shaMatch ? capture(shaMatch, 1) : null,
  };
}

/**
 * Evaluate all nightly markdown entries and judge whether the latest nightly is
 * GREEN and <= 26 h old. Fails closed on missing, unparseable, RED, or stale reports.
 * @type {typeof import("./gate-selector-core.mjs").evaluateNightlyReports}
 */
export function evaluateNightlyReports(entries, nowMs, maxAgeMs = MAX_NIGHTLY_AGE_MS) {
  const candidates = entries
    .filter((e) => NIGHTLY_FILENAME_RE.test(e.filename))
    .map((e) => parseNightlyReport(e.filename, e.content));

  if (candidates.length === 0) {
    return {
      ok: false,
      status: "MISSING",
      filename: null,
      verdict: null,
      endedAt: null,
      ageHours: null,
      reason: "nightly MISSING: no YYYY-MM-DD[-dryrun].md report found",
    };
  }

  // Pick the newest date prefix first. If any file on that newest date is unparseable,
  // fail closed rather than silently falling back to an older GREEN report.
  const latestDate = candidates.map((c) => c.datePrefix).sort().at(-1);
  const onLatestDate = candidates.filter((c) => c.datePrefix === latestDate);
  const broken = onLatestDate.find((c) => !c.ok);
  if (broken) {
    return {
      ok: false,
      status: "UNPARSEABLE",
      filename: broken.filename,
      verdict: null,
      endedAt: null,
      ageHours: null,
      reason: `nightly UNPARSEABLE: ${broken.reason}`,
    };
  }

  const readable = onLatestDate.filter((c) => c.ok);
  readable.sort((a, b) => {
    if (b.endedAtMs !== a.endedAtMs) return b.endedAtMs - a.endedAtMs;
    if (a.isDryRun !== b.isDryRun) return a.isDryRun ? 1 : -1;
    return b.filename.localeCompare(a.filename);
  });
  const latest = readable[0];
  if (latest === undefined) throw new Error("nightly: no readable report on the latest date");

  if (latest.verdict !== "GREEN") {
    return {
      ok: false,
      status: "RED",
      filename: latest.filename,
      verdict: latest.verdict,
      endedAt: latest.endedAt,
      ageHours: Math.max(0, (nowMs - latest.endedAtMs) / 3_600_000),
      reason: `nightly RED: ${latest.filename} recorded Verdict: ${latest.verdict}`,
    };
  }

  const ageMs = nowMs - latest.endedAtMs;
  const ageHours = Number((Math.max(0, ageMs) / 3_600_000).toFixed(2));
  if (ageMs > maxAgeMs) {
    return {
      ok: false,
      status: "STALE",
      filename: latest.filename,
      verdict: latest.verdict,
      endedAt: latest.endedAt,
      ageHours,
      reason: `nightly STALE: ${latest.filename} ended ${latest.endedAt} (${ageHours}h > ${maxAgeMs / 3_600_000}h)`,
    };
  }

  return {
    ok: true,
    status: "GREEN",
    filename: latest.filename,
    verdict: latest.verdict,
    endedAt: latest.endedAt,
    sha: latest.sha,
    ageHours,
    reason: `nightly GREEN (${latest.filename}, ended ${latest.endedAt}, ${ageHours}h <= ${maxAgeMs / 3_600_000}h)`,
  };
}

/**
 * Matches any `*census*.test.ts` file (always kept on every gate, even if `*.real.test.ts`).
 * @type {typeof import("./gate-selector-core.mjs").isCensusTestFile}
 */
export function isCensusTestFile(relPath) {
  const norm = normalizeRelPath(relPath);
  const base = norm.split("/").at(-1) ?? "";
  return base.includes("census") && base.endsWith(".test.ts");
}

/**
 * Matches slow `*.real.test.ts` / `*.integration.test.ts` files eligible for narrowing (never census files).
 * @type {typeof import("./gate-selector-core.mjs").isSlowTestFile}
 */
export function isSlowTestFile(relPath) {
  const norm = normalizeRelPath(relPath);
  if (isCensusTestFile(norm)) return false;
  return /\.(?:real|integration)\.test\.ts$/.test(norm);
}

/**
 * Single left-to-right lexical comment stripper that preserves quoted string
 * literals, template literals (descending into `${...}` expressions to strip
 * nested comments), and exact character offsets (replacing comment characters
 * other than `\n`/`\r` with spaces so offsets in `clean` match raw `source` 1:1).
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  /** @type {number[]} */
  const templateExprDepths = [];

  const copyTemplateText = () => {
    while (i < n) {
      const c = source[i];
      if (c === "\\" && i + 1 < n) {
        out += c + source[i + 1];
        i += 2;
        continue;
      }
      if (c === "`") {
        out += c;
        i += 1;
        return;
      }
      if (c === "$" && i + 1 < n && source[i + 1] === "{") {
        out += "${";
        i += 2;
        templateExprDepths.push(0);
        return;
      }
      out += c;
      i += 1;
    }
  };

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\" && i < n) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === quote || c === "\n" || c === "\r") break;
      }
      continue;
    }
    if (ch === "`") {
      out += ch;
      i += 1;
      copyTemplateText();
      continue;
    }
    if (ch === "{" && templateExprDepths.length > 0) {
      addToInnermostDepth(templateExprDepths, 1);
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "}" && templateExprDepths.length > 0) {
      out += ch;
      i += 1;
      if (templateExprDepths[templateExprDepths.length - 1] === 0) {
        templateExprDepths.pop();
        copyTemplateText();
      } else {
        addToInnermostDepth(templateExprDepths, -1);
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n" && source[i] !== "\r") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" || source[i] === "\r" ? source[i] : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * @param {string} source
 * @param {number} offset
 * @returns {boolean}
 */
function isLeadingLineComment(source, offset) {
  let lineStart = offset;
  while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r") {
    lineStart -= 1;
  }
  const lead = skipWs(source, lineStart);
  return source[lead] === "/" && source[lead + 1] === "/";
}

/**
 * Strip comments AND single/double-quoted string bodies AND template-literal text
 * bodies (while preserving `${...}` template expressions and exact offsets). Used by
 * identifier-level dynamic-eval rules so string literals like `"eval"` or fish shell
 * templates do not false-positive while `${eval(code)}` and bare `eval(...)` still hit.
 * @param {string} source
 * @param {string} [preClean]
 * @returns {string}
 */
function stripStringsAndComments(source, preClean) {
  const clean = preClean === undefined ? stripComments(source) : preClean;
  let out = "";
  let i = 0;
  const n = clean.length;
  /** @type {number[]} */
  const templateExprDepths = [];

  const blankTemplateText = () => {
    while (i < n) {
      const c = clean[i];
      if (c === "\\" && i + 1 < n) {
        out += "  ";
        i += 2;
        continue;
      }
      if (c === "`") {
        out += "`";
        i += 1;
        return;
      }
      if (c === "$" && i + 1 < n && clean[i + 1] === "{") {
        out += "${";
        i += 2;
        templateExprDepths.push(0);
        return;
      }
      out += c === "\n" || c === "\r" ? c : " ";
      i += 1;
    }
  };

  while (i < n) {
    const ch = clean[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const c = clean[i];
        if (c === "\\" && i + 1 < n) {
          out += "  ";
          i += 2;
          continue;
        }
        if (c === quote || c === "\n" || c === "\r") {
          out += c;
          i += 1;
          break;
        }
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      out += "`";
      i += 1;
      blankTemplateText();
      continue;
    }
    if (ch === "{" && templateExprDepths.length > 0) {
      addToInnermostDepth(templateExprDepths, 1);
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "}" && templateExprDepths.length > 0) {
      out += ch;
      i += 1;
      if (templateExprDepths[templateExprDepths.length - 1] === 0) {
        templateExprDepths.pop();
        blankTemplateText();
      } else {
        addToInnermostDepth(templateExprDepths, -1);
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** @type {typeof import("./gate-selector-core.mjs").SUBPROCESS_TARGET_DIRECTIVE} */
export const SUBPROCESS_TARGET_DIRECTIVE = "@gate-subprocess-targets";
const REPO_REL_TARGET_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

/**
 * Parse `// @gate-subprocess-targets: <repo-rel-path>, ...` or `// @gate-subprocess-targets: none`
 * declarations from a slow test file (workspaces-qfr4f). Pure and fail-closed: any
 * malformed directive, empty value, mixing `none` with paths, or invalid/escaping path
 * returns `{ present: true, valid: false, error }`.
 * @type {typeof import("./gate-selector-core.mjs").parseSubprocessTargetDeclaration}
 */
export function parseSubprocessTargetDeclaration(source) {
  if (!source || !source.includes(SUBPROCESS_TARGET_DIRECTIVE)) {
    return { present: false, valid: false, none: false, targets: [], error: null };
  }
  const lines = source.split(/\r?\n/);
  let present = false;
  let sawNone = false;
  /** @type {string[]} */
  const targets = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const line of lines) {
    if (!line.includes(SUBPROCESS_TARGET_DIRECTIVE)) continue;
    present = true;
    const m = /^\s*\/\/\s*@gate-subprocess-targets\s*:(.*)$/.exec(line);
    if (!m) {
      return {
        present: true,
        valid: false,
        none: false,
        targets: [],
        error: "directive must be a `// @gate-subprocess-targets: <targets|none>` line comment",
      };
    }
    const rawBody = capture(m, 1).trim();
    if (!rawBody) {
      return { present: true, valid: false, none: false, targets: [], error: "empty target list" };
    }
    const items = rawBody.split(",").map((part) => part.trim());
    for (const item of items) {
      if (!item) {
        return { present: true, valid: false, none: false, targets: [], error: "empty entry in target list" };
      }
      if (item === "none") {
        sawNone = true;
        continue;
      }
      if (item.startsWith("/") || item.includes("..") || !REPO_REL_TARGET_PATH_RE.test(item)) {
        return {
          present: true,
          valid: false,
          none: false,
          targets: [],
          error: `invalid target path: ${item}`,
        };
      }
      const norm = normalizeRelPath(item);
      if (!seen.has(norm)) {
        seen.add(norm);
        targets.push(norm);
      }
    }
  }

  if (!present) {
    return { present: false, valid: false, none: false, targets: [], error: null };
  }
  if (sawNone && targets.length > 0) {
    return {
      present: true,
      valid: false,
      none: false,
      targets: [],
      error: "cannot combine `none` with explicit target paths",
    };
  }
  if (!sawNone && targets.length === 0) {
    return { present: true, valid: false, none: false, targets: [], error: "no targets declared" };
  }
  return { present: true, valid: true, none: sawNone, targets: targets.sort(), error: null };
}

const VI_LOADER_METHOD_SET = new Set(["importActual", "importMock", "mock", "doMock"]);
const VI_UNIQUE_LOADER_METHOD_SET = new Set(["importActual", "importMock", "doMock"]);

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isIdentStart(ch) {
  if (ch === undefined) return false;
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isIdentPart(ch) {
  return isIdentStart(ch) || (ch !== undefined && ch >= "0" && ch <= "9");
}

/**
 * @param {string} src
 * @param {number} pos
 * @returns {number}
 */
function skipWs(src, pos) {
  let i = pos;
  while (i < src.length && /\s/.test(src[i] ?? "")) i += 1;
  return i;
}

/**
 * @param {string} src
 * @param {number} pos
 * @returns {number}
 */
function skipTemplateLiteral(src, pos) {
  let i = pos + 1;
  const n = src.length;
  /** @type {number[]} */
  const exprDepths = [];

  const scanText = () => {
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (c === "`") {
        i += 1;
        return;
      }
      if (c === "$" && i + 1 < n && src[i + 1] === "{") {
        i += 2;
        exprDepths.push(0);
        return;
      }
      i += 1;
    }
  };

  scanText();
  while (i < n && exprDepths.length > 0) {
    const c = src[i];
    if (c === "'" || c === '"') {
      i = skipQuotedLiteral(src, i);
      continue;
    }
    if (c === "`") {
      i += 1;
      scanText();
      continue;
    }
    if (c === "{") {
      addToInnermostDepth(exprDepths, 1);
      i += 1;
      continue;
    }
    if (c === "}") {
      i += 1;
      if (exprDepths[exprDepths.length - 1] === 0) {
        exprDepths.pop();
        scanText();
      } else {
        addToInnermostDepth(exprDepths, -1);
      }
      continue;
    }
    i += 1;
  }
  return i;
}

/**
 * @param {string} src
 * @param {number} pos
 * @returns {number}
 */
function skipQuotedLiteral(src, pos) {
  const quote = src[pos];
  if (quote === "`") return skipTemplateLiteral(src, pos);
  let i = pos + 1;
  while (i < src.length) {
    const c = src[i];
    i += 1;
    if (c === "\\" && i < src.length) {
      i += 1;
      continue;
    }
    if (c === quote || c === "\n" || c === "\r") return i;
  }
  return i;
}

/**
 * @param {string} src
 * @param {number} pos
 * @returns {number}
 */
function skipBalancedGeneric(src, pos) {
  if (src[pos] !== "<") return pos;
  let depth = 0;
  let i = pos;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedLiteral(src, i);
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "<") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ">") {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * @param {string} src
 * @param {number} openParenPos
 * @returns {{ ok: boolean, rawArg: string, endPos: number }}
 */
function readFirstCallArg(src, openParenPos) {
  if (src[openParenPos] !== "(") return { ok: false, rawArg: "", endPos: openParenPos };
  let i = openParenPos + 1;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedLiteral(src, i);
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") {
      if (paren === 0 && bracket === 0 && brace === 0) {
        return { ok: true, rawArg: src.slice(openParenPos + 1, i).trim(), endPos: i + 1 };
      }
      paren -= 1;
    } else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "," && paren === 0 && bracket === 0 && brace === 0) {
      return { ok: true, rawArg: src.slice(openParenPos + 1, i).trim(), endPos: i + 1 };
    }
    i += 1;
  }
  return { ok: false, rawArg: "", endPos: i };
}

/**
 * @param {string | undefined} expr
 * @returns {string | null}
 */
function parsePlainStringLiteral(expr) {
  if (!expr || expr.length < 2) return null;
  const quote = expr[0];
  if ((quote !== '"' && quote !== "'") || expr[expr.length - 1] !== quote) return null;
  let out = "";
  for (let i = 1; i < expr.length - 1; i += 1) {
    const ch = expr[i];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\") {
      if (i + 1 >= expr.length - 1) return null;
      out += expr[i + 1];
      i += 1;
      continue;
    }
    if (ch === quote) return null;
    out += ch;
  }
  return out.length > 0 ? out : null;
}

/**
 * @param {string} clean
 * @returns {{ viAliases: Set<string>, nsAliases: Set<string>, loaderAliases: Set<string>, loaderDeclRanges: OffsetRange[], loaderDeclOffsets: Map<string, number[]> }}
 */
function collectVitestBindings(clean) {
  const viAliases = new Set(["vi", "vitest"]);
  /** @type {Set<string>} */
  const nsAliases = new Set();
  /** @type {Set<string>} */
  const loaderAliases = new Set();
  /** @type {OffsetRange[]} */
  const loaderDeclRanges = [];
  /** @type {Map<string, number[]>} */
  const loaderDeclOffsets = new Map();

  /**
   * @param {string} aliasName
   * @param {number} offset
   */
  const recordDeclOffset = (aliasName, offset) => {
    const arr = loaderDeclOffsets.get(aliasName);
    if (arr) {
      if (!arr.includes(offset)) arr.push(offset);
    } else {
      loaderDeclOffsets.set(aliasName, [offset]);
    }
  };

  // 1. Named / namespace / dynamic / require imports from "vitest"
  const namedImportRe =
    /(?:^|[;\n])\s*import\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}"';]*)\}\s+from\s+["']vitest["']/gm;
  let m;
  while ((m = namedImportRe.exec(clean)) !== null) {
    for (const part of capture(m, 1).split(",")) {
      const trimmed = part.trim().replace(/^type\s+/, "");
      const aliasMatch = /^(?:vi|vitest)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(trimmed);
      if (aliasMatch) viAliases.add(aliasMatch[1] ?? (trimmed.startsWith("vitest") ? "vitest" : "vi"));
    }
  }
  const nsImportRe = /(?:^|[;\n])\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']vitest["']/gm;
  while ((m = nsImportRe.exec(clean)) !== null) {
    nsAliases.add(capture(m, 1));
  }
  const dynNsRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:import|require)\s*\(\s*["']vitest["']\s*\)/g;
  while ((m = dynNsRe.exec(clean)) !== null) {
    nsAliases.add(capture(m, 1));
  }
  const dynViPropRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\(\s*(?:await\s+)?(?:import|require)\s*\(\s*["']vitest["']\s*\)\s*\)\s*\.\s*(?:vi|vitest)\b/g;
  while ((m = dynViPropRe.exec(clean)) !== null) {
    viAliases.add(capture(m, 1));
  }
  const dynDestructRe =
    /\b(?:const|let|var)\s*\{([^}"';]*)\}\s*=\s*(?:await\s+)?(?:import|require)\s*\(\s*["']vitest["']\s*\)/g;
  while ((m = dynDestructRe.exec(clean)) !== null) {
    for (const part of capture(m, 1).split(",")) {
      const vm = /^(vi|vitest)(?:\s*:\s*([A-Za-z_$][\w$]*))?(?:\s*=.*)?$/.exec(part.trim());
      if (vm) viAliases.add(vm[2] ?? capture(vm, 1));
    }
  }

  /** @param {string} rhs */
  const isViExpr = (rhs) =>
    viAliases.has(rhs) ||
    rhs === "globalThis.vi" ||
    rhs === "globalThis.vitest" ||
    (rhs.endsWith(".vi") && nsAliases.has(rhs.slice(0, -3))) ||
    (rhs.endsWith(".vitest") && nsAliases.has(rhs.slice(0, -7)));

  // 2. Local aliases, reassignments, and destructuring of vi or vitest namespace (fixed point)
  for (let pass = 0; pass < 8; pass += 1) {
    const before = viAliases.size + loaderAliases.size;

    const assignRe =
      /(?<![.\w$])(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*(?:\s*\.\s*(?:vi|vitest))?)\b(?!\s*\.)/g;
    while ((m = assignRe.exec(clean)) !== null) {
      const lhs = capture(m, 1);
      const rhs = capture(m, 2).replace(/\s+/g, "");
      if (isViExpr(rhs)) viAliases.add(lhs);
    }

    const destructRe =
      /\b(?:const|let|var)\s*\{([^}"';]*)\}\s*=\s*([A-Za-z_$][\w$]*(?:\s*\.\s*(?:vi|vitest))?)\b/g;
    while ((m = destructRe.exec(clean)) !== null) {
      const rhs = capture(m, 2).replace(/\s+/g, "");
      const bodyStart = m.index + m[0].indexOf("{");
      const bodyEnd = bodyStart + capture(m, 1).length + 2;
      if (nsAliases.has(rhs)) {
        for (const part of capture(m, 1).split(",")) {
          const vm = /^(vi|vitest)(?:\s*:\s*([A-Za-z_$][\w$]*))?(?:\s*=.*)?$/.exec(part.trim());
          if (vm) viAliases.add(vm[2] ?? capture(vm, 1));
        }
      } else if (isViExpr(rhs)) {
        let addedAny = false;
        let partCursor = bodyStart + 1;
        for (const part of capture(m, 1).split(",")) {
          const leadWs = part.length - part.trimStart().length;
          const trimmed = part.trim();
          const lm = /^(importActual|importMock|mock|doMock)(?:\s*:\s*([A-Za-z_$][\w$]*))?(?:\s*=.*)?$/.exec(trimmed);
          if (lm) {
            const aliasName = lm[2] ?? capture(lm, 1);
            loaderAliases.add(aliasName);
            recordDeclOffset(aliasName, partCursor + leadWs);
            addedAny = true;
          }
          partCursor += part.length + 1;
        }
        if (addedAny) loaderDeclRanges.push([bodyStart, bodyEnd]);
      }
    }

    if (viAliases.size + loaderAliases.size === before) break;
  }

  return { viAliases, nsAliases, loaderAliases, loaderDeclRanges, loaderDeclOffsets };
}

/**
 * @param {number} pos
 * @param {readonly OffsetRange[]} ranges
 * @returns {boolean}
 */
function insideAnyRange(pos, ranges) {
  for (const [start, end] of ranges) {
    if (pos >= start && pos < end) return true;
  }
  return false;
}

/**
 * @param {string} src
 * @param {number} endExclusive
 * @returns {string}
 */
function readIdentEndingAt(src, endExclusive) {
  let start = endExclusive;
  while (start > 0 && isIdentPart(src[start - 1])) start -= 1;
  return src.slice(start, endExclusive);
}

/**
 * Pure scanner for Vitest runner module-loading calls (`vi.importActual`, `vi.importMock`,
 * `vi.mock`, `vi.doMock`, directly or via any alias / namespace / destructuring of `vi`
 * including inside template-literal `${...}` expressions) (workspaces-w0jx7 R173/R180).
 * String-literal first arguments are returned as import edges in `literalSpecifiers`;
 * fail-closed accounting ensures any raw-text `vi` loader token not resolved to a literal
 * target forces `hasDynamicTarget = true` so the test RUNS.
 * @type {typeof import("./gate-selector-core.mjs").extractVitestLoaderCalls}
 */
export function extractVitestLoaderCalls(source, preClean) {
  if (!source) return { literalSpecifiers: [], hasDynamicTarget: false };
  const clean = preClean === undefined ? stripComments(source) : preClean;
  if (!/vitest|\bvi\b|importActual|importMock|doMock/.test(clean)) {
    return { literalSpecifiers: [], hasDynamicTarget: false };
  }
  const { viAliases, nsAliases, loaderAliases, loaderDeclRanges, loaderDeclOffsets } = collectVitestBindings(clean);
  /** @type {string[]} */
  const literalSpecifiers = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Set<number>} */
  const accountedOffsets = new Set();
  /** @type {Set<string>} */
  const resolvedAliasUses = new Set();
  let hasDynamicTarget = false;

  /**
   * @param {number} afterIdentPos
   * @param {number} tokenOffset
   * @param {string | null} [aliasName]
   */
  const inspectCallSite = (afterIdentPos, tokenOffset, aliasName = null) => {
    let cur = skipWs(clean, afterIdentPos);
    if (clean[cur] === "<") {
      const afterGeneric = skipBalancedGeneric(clean, cur);
      if (afterGeneric === -1) {
        hasDynamicTarget = true;
        return;
      }
      cur = skipWs(clean, afterGeneric);
    }
    if (clean[cur] === "(") {
      const arg = readFirstCallArg(clean, cur);
      const spec = arg.ok ? parsePlainStringLiteral(arg.rawArg) : null;
      if (spec !== null) {
        if (!seen.has(spec)) {
          seen.add(spec);
          literalSpecifiers.push(spec);
        }
        accountedOffsets.add(tokenOffset);
        if (aliasName !== null) resolvedAliasUses.add(aliasName);
      } else {
        hasDynamicTarget = true;
      }
    } else {
      hasDynamicTarget = true;
    }
  };

  let i = 0;
  const n = clean.length;
  /** @type {number[]} */
  const templateExprDepths = [];

  const skipTemplateText = () => {
    while (i < n) {
      const c = clean[i];
      if (c === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (c === "`") {
        i += 1;
        return;
      }
      if (c === "$" && i + 1 < n && clean[i + 1] === "{") {
        i += 2;
        templateExprDepths.push(0);
        return;
      }
      i += 1;
    }
  };

  while (i < n) {
    const ch = clean[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedLiteral(clean, i);
      continue;
    }
    if (ch === "`") {
      i += 1;
      skipTemplateText();
      continue;
    }
    if (ch === "{" && templateExprDepths.length > 0) {
      addToInnermostDepth(templateExprDepths, 1);
      i += 1;
      continue;
    }
    if (ch === "}" && templateExprDepths.length > 0) {
      i += 1;
      if (templateExprDepths[templateExprDepths.length - 1] === 0) {
        templateExprDepths.pop();
        skipTemplateText();
      } else {
        addToInnermostDepth(templateExprDepths, -1);
      }
      continue;
    }
    if (!isIdentStart(ch)) {
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    while (i < n && isIdentPart(clean[i])) i += 1;
    const ident = clean.slice(start, i);

    let prev = start - 1;
    while (prev >= 0 && /\s/.test(clean[prev] ?? "")) prev -= 1;
    const precededByDot = prev >= 0 && clean[prev] === ".";

    // 1. Property access of uniquely-Vitest loader methods on any receiver (`x.importActual`, `x.importMock`, `x.doMock`)
    if (precededByDot && VI_UNIQUE_LOADER_METHOD_SET.has(ident)) {
      inspectCallSite(i, start);
      continue;
    }

    // 2. Receiver is a `vi`/`vitest` alias, `<vitestNamespace>.vi`/`.vitest`, or `.vi`/`.vitest` property
    if (
      (!precededByDot && (viAliases.has(ident) || nsAliases.has(ident))) ||
      (precededByDot && (ident === "vi" || ident === "vitest"))
    ) {
      let cur = skipWs(clean, i);
      let isViReceiver = viAliases.has(ident) || ident === "vi" || ident === "vitest";
      if (!isViReceiver && nsAliases.has(ident)) {
        if (clean[cur] === "[" || (clean[cur] === "?" && clean[cur + 1] === "." && clean[cur + 2] === "[")) {
          hasDynamicTarget = true;
          continue;
        }
        if (clean[cur] === "." || (clean[cur] === "?" && clean[cur + 1] === ".")) {
          cur = skipWs(clean, clean[cur] === "?" ? cur + 2 : cur + 1);
          const subStart = cur;
          while (cur < n && isIdentPart(clean[cur])) cur += 1;
          const subIdent = clean.slice(subStart, cur);
          if (subIdent === "vi" || subIdent === "vitest") {
            isViReceiver = true;
            cur = skipWs(clean, cur);
          }
        }
      }
      if (isViReceiver) {
        if (clean[cur] === "[" || (clean[cur] === "?" && clean[cur + 1] === "." && clean[cur + 2] === "[")) {
          hasDynamicTarget = true;
          continue;
        }
        if (clean[cur] === "." || (clean[cur] === "?" && clean[cur + 1] === ".")) {
          cur = skipWs(clean, clean[cur] === "?" ? cur + 2 : cur + 1);
          const propStart = cur;
          while (cur < n && isIdentPart(clean[cur])) cur += 1;
          const prop = clean.slice(propStart, cur);
          if (VI_LOADER_METHOD_SET.has(prop)) {
            inspectCallSite(cur, propStart);
            i = cur;
            continue;
          }
        }
      }
    }

    // 3. Destructured loader alias (`const { importActual: load } = vi; load(...)`)
    if (!precededByDot && loaderAliases.has(ident) && !insideAnyRange(start, loaderDeclRanges)) {
      inspectCallSite(i, start, ident);
    }
  }

  // Mark destructuring declarations accounted only if their bound alias resolved cleanly at least once;
  // any destructured loader binding never resolved to a literal fails closed.
  if (!hasDynamicTarget) {
    for (const [aliasName, offsets] of loaderDeclOffsets.entries()) {
      if (resolvedAliasUses.has(aliasName)) {
        for (const offset of offsets) accountedOffsets.add(offset);
      } else {
        hasDynamicTarget = true;
        break;
      }
    }
  }

  // Fail-closed raw-source accounting (workspaces-w0jx7 R180):
  // Any raw-text vi loader token not accounted for as a resolved literal target forces RUN.
  if (!hasDynamicTarget) {
    const uniqueRawRe = /\b(?:importActual|importMock|doMock)\b/g;
    let rm;
    while ((rm = uniqueRawRe.exec(source)) !== null) {
      if (!accountedOffsets.has(rm.index)) {
        hasDynamicTarget = true;
        break;
      }
    }
  }
  if (!hasDynamicTarget) {
    /**
     * @param {string} text
     * @param {number} pos
     */
    const hasCallAfter = (text, pos) => {
      let after = skipWs(text, pos);
      if (text[after] === "<") {
        const afterGeneric = skipBalancedGeneric(text, after);
        if (afterGeneric === -1) return true;
        after = skipWs(text, afterGeneric);
      }
      return (
        text[after] === "(" ||
        (text[after] === "?" && text[after + 1] === "." && text[after + 2] === "(")
      );
    };
    const mockRawRe = /\bmock\b/g;
    let rm;
    while ((rm = mockRawRe.exec(source)) !== null) {
      if (accountedOffsets.has(rm.index)) continue;
      if (isLeadingLineComment(source, rm.index)) continue;
      const start = rm.index;
      const end = start + 4;
      if (hasCallAfter(source, end) || hasCallAfter(clean, end)) {
        hasDynamicTarget = true;
        break;
      }
      let prev = start - 1;
      while (prev >= 0 && /\s/.test(source[prev] ?? "")) prev -= 1;
      if (prev >= 0 && source[prev] === ".") {
        let dotPrev = prev - 1;
        if (dotPrev >= 0 && source[dotPrev] === "?") dotPrev -= 1;
        while (dotPrev >= 0 && /\s/.test(source[dotPrev] ?? "")) dotPrev -= 1;
        const recv = readIdentEndingAt(source, dotPrev + 1);
        if (viAliases.has(recv) || recv === "vi" || recv === "vitest") {
          hasDynamicTarget = true;
          break;
        }
      } else if (prev >= 0 && (source[prev] === '"' || source[prev] === "'" || source[prev] === "`")) {
        let qPrev = prev - 1;
        while (qPrev >= 0 && /\s/.test(source[qPrev] ?? "")) qPrev -= 1;
        if (qPrev >= 0 && source[qPrev] === "[") {
          let bPrev = qPrev - 1;
          while (bPrev >= 0 && /\s/.test(source[bPrev] ?? "")) bPrev -= 1;
          if (bPrev >= 1 && source[bPrev] === "." && source[bPrev - 1] === "?") {
            bPrev -= 2;
            while (bPrev >= 0 && /\s/.test(source[bPrev] ?? "")) bPrev -= 1;
          }
          const recv = readIdentEndingAt(source, bPrev + 1);
          if (viAliases.has(recv) || nsAliases.has(recv) || recv === "vi" || recv === "vitest") {
            hasDynamicTarget = true;
            break;
          }
        }
      }
    }
  }

  return { literalSpecifiers, hasDynamicTarget };
}

/**
 * Extract static ESM imports/re-exports, dynamic `import(...)`, `require(...)`, and literal Vitest loader specifiers.
 * @type {typeof import("./gate-selector-core.mjs").extractImportSpecifiers}
 */
export function extractImportSpecifiers(source, preClean, preVitestCalls) {
  const clean = preClean === undefined ? stripComments(source) : preClean;
  /** @type {string[]} */
  const specs = [];
  /** @type {Set<string>} */
  const seen = new Set();
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}"';]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}"';]*\}))?)\s+from\s+)?["']([^"'\n\r]+)["']/gm,
    /\bimport\s*\(\s*["']([^"'\n\r]+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"'\n\r]+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(clean)) !== null) {
      const spec = capture(m, 1);
      if (!seen.has(spec)) {
        seen.add(spec);
        specs.push(spec);
      }
    }
  }
  const vitestCalls = preVitestCalls === undefined ? extractVitestLoaderCalls(source, clean) : preVitestCalls;
  for (const spec of vitestCalls.literalSpecifiers) {
    if (!seen.has(spec)) {
      seen.add(spec);
      specs.push(spec);
    }
  }
  return specs;
}

const IDENTIFIER_STOPWORDS = new Set([
  "abstract", "afterall", "aftereach", "array", "async", "await", "awaited", "before", "beforeall",
  "beforeeach", "boolean", "break", "case", "catch", "class", "client", "config", "const",
  "constructorparameters", "continue", "daemon", "default", "delete", "describe", "detail", "else",
  "enum", "error", "exclude", "expect", "export", "extends", "extract", "false", "finally", "from",
  "function", "header", "implements", "import", "index", "input", "instancetype", "interface",
  "json", "length", "logger", "message", "module", "never", "nonnullable", "null", "number",
  "object", "omit", "openrig_db", "openrig_home", "openrig_url", "options", "output", "override",
  "package", "parameters", "params", "partial", "payload", "pick", "port", "private", "promise",
  "protected", "public", "readonly", "readonlyarray", "record", "request", "require", "required",
  "response", "result", "return", "returntype", "server", "session", "static", "status", "stderr",
  "stdout", "string", "super", "switch", "target", "test", "this", "throw", "tobe", "tocontain",
  "toequal", "tomatch", "tomatchobject", "tothrow", "true", "type", "typeof", "undefined",
  "unknown", "value", "void", "while",
]);

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isTestFilePath(filePath) {
  const norm = normalizeRelPath(filePath);
  return /(?:^|\/)test\//.test(norm) || /\.test\.[cm]?[jt]sx?$/.test(norm);
}

/**
 * Extract changed identifiers (exported/declared symbols and `/api/...` route literals)
 * from unified git diff hunks of non-test source files.
 * @type {typeof import("./gate-selector-core.mjs").extractChangedIdentifiers}
 */
export function extractChangedIdentifiers(diffText) {
  /** @type {Set<string>} */
  const found = new Set();
  let inTestFile = false;

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const currentFile = m ? capture(m, 2) : null;
      inTestFile = currentFile !== null && isTestFilePath(currentFile);
      continue;
    }
    if (inTestFile) continue;
    if (!line.startsWith("+") && !line.startsWith("-")) continue;
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    const body = line.slice(1);

    // 1. Exported or top-level symbol declarations (`export function Foo`, `class Bar`, etc.)
    const exportDeclRe =
      /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{3,})\b/g;
    let m;
    while ((m = exportDeclRe.exec(body)) !== null) {
      const name = capture(m, 1);
      if (!IDENTIFIER_STOPWORDS.has(name.toLowerCase())) found.add(name);
    }

    // 2. Non-exported function/class/type/interface/enum declarations (excluding generic local `const`)
    const namedDeclRe = /\b(?:function|class|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{4,})\b/g;
    while ((m = namedDeclRe.exec(body)) !== null) {
      const name = capture(m, 1);
      if (!IDENTIFIER_STOPWORDS.has(name.toLowerCase())) found.add(name);
    }

    // 3. Compound identifiers (camelCase, PascalCase, or snake_case >= 8 chars) from source diffs
    const compoundRe = /\b([A-Za-z][A-Za-z0-9_]{7,})\b/g;
    while ((m = compoundRe.exec(body)) !== null) {
      const name = capture(m, 1);
      if (IDENTIFIER_STOPWORDS.has(name.toLowerCase())) continue;
      if (/[A-Z]/.test(name.slice(1)) || name.includes("_")) {
        found.add(name);
      }
    }

    // 4. HTTP route paths like `/api/...` (skip generic `/healthz` unless specifically targeted by a non-test route change)
    const routeRe = /["'`](\/api\/[A-Za-z0-9_:/-]+)["'`]/g;
    while ((m = routeRe.exec(body)) !== null) {
      found.add(capture(m, 1));
    }
  }
  return [...found].sort();
}

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Short, explicit allowlist of external (bare-specifier) imports known NOT to perform
 * filesystem/network/process I/O, start workers, or dynamically load external code
 * (workspaces-w0jx7 R161 + R169). Keeps ONLY vitest, node:test, node:assert*, and pure
 * no-I/O Node built-ins; excludes node:fs*, os, net, http*, https, dgram, tls, dns,
 * child_process, worker_threads, vm, module, inspector, process, and all third-party
 * packages. Any bare-specifier import outside this allowlist anywhere in a slow test's
 * transitive import closure marks the test uncertain and keeps it SELECTED (never NOT RUN).
 * @type {typeof import("./gate-selector-core.mjs").SAFE_STATIC_EXTERNAL_IMPORTS}
 */
export const SAFE_STATIC_EXTERNAL_IMPORTS = Object.freeze([
  // Test runners & assertions
  "vitest",
  "node:test",
  "node:assert",
  "node:assert/strict",
  "assert",
  "assert/strict",
  // Pure no-I/O Node built-ins ONLY
  "node:buffer",
  "buffer",
  "node:crypto",
  "crypto",
  "node:events",
  "events",
  "node:path",
  "path",
  "node:path/posix",
  "path/posix",
  "node:path/win32",
  "path/win32",
  "node:perf_hooks",
  "perf_hooks",
  "node:querystring",
  "querystring",
  "node:stream",
  "stream",
  "node:stream/promises",
  "stream/promises",
  "node:string_decoder",
  "string_decoder",
  "node:timers",
  "timers",
  "node:timers/promises",
  "timers/promises",
  "node:url",
  "url",
  "node:util",
  "util",
  "node:zlib",
  "zlib",
]);

const SAFE_STATIC_EXTERNAL_IMPORT_SET = new Set(SAFE_STATIC_EXTERNAL_IMPORTS);

/**
 * Return true only when a bare external specifier is on the explicit static-safe allowlist.
 * @type {typeof import("./gate-selector-core.mjs").isAllowedExternalImport}
 */
export function isAllowedExternalImport(spec) {
  return typeof spec === "string" && SAFE_STATIC_EXTERNAL_IMPORT_SET.has(spec);
}

const SUBPROCESS_DYNAMIC_INDICATOR_SET = new Set([
  "process-spawn-call",
  "node-or-tsx-exec",
  "built-dist-or-cli",
]);

/**
 * Return true iff an indicator is a subprocess/dist-exec construct discharged by `@gate-subprocess-targets`.
 * @type {typeof import("./gate-selector-core.mjs").isSubprocessDynamicIndicator}
 */
export function isSubprocessDynamicIndicator(kind) {
  return typeof kind === "string" && SUBPROCESS_DYNAMIC_INDICATOR_SET.has(kind);
}

const SUBPROCESS_REACH_RULES = Object.freeze([
  Object.freeze({
    kind: "process-spawn-call",
    patterns: Object.freeze([
      /\b(?:spawn|spawnSync|execSync|execFile|execFileSync|fork)\s*\(/,
      /(?<![.\w$])exec\s*\(/,
      /\bnew\s+Worker\s*\(/,
    ]),
  }),
  Object.freeze({
    kind: "node-or-tsx-exec",
    patterns: Object.freeze([
      /\bprocess\.execPath\b/,
      /["'`]\s*(?:[^"'`\n]*\/)?(?:tsx|ts-node)\b/,
    ]),
  }),
  Object.freeze({
    kind: "built-dist-or-cli",
    patterns: Object.freeze([
      /["'`](?:[^"'`\n]*\/)?dist\/[^"'`\n]*["'`]/,
      /\b(?:join|resolve)\s*\([^)]*["'`]dist["'`]/,
      /["'`](?:[^"'`\n]*\/)?(?:bin\/rig|rig\.mjs|cli\.mjs|openrig\.mjs)\b[^"'`\n]*["'`]/,
    ]),
  }),
]);

const HARD_DYNAMIC_MODULE_PATTERNS = Object.freeze([
  /\bprocess\.(?:getBuiltinModule|dlopen|binding)\b/,
]);

const HARD_EVAL_CLEAN_PATTERNS = Object.freeze([
  /\[\s*["'`]eval["'`]\s*\]/,
  /\[\s*["'`]Function["'`]\s*\]/,
]);

const HARD_EVAL_CODE_PATTERNS = Object.freeze([
  /(?<![.\w$])eval\b(?!\s*:)/,
  /\.\s*eval\b(?!\s*:)/,
  /(?<![.\w$])Function\s*\(/,
  /\.\s*Function\b(?!\s*:)/,
  /\.constructor\s*\(/,
]);

/**
 * Pure detector for syntax/runtime-level subprocess, runner, built-dist/CLI, or
 * dynamic module-loading constructs whose reach cannot be proven statically
 * (workspaces-w0jx7 R156/R161/R169/R180, workspaces-qfr4f).
 *
 * Returns `{ subprocess, hard }` where `subprocess` can be discharged by a valid,
 * resolving `@gate-subprocess-targets` declaration on the slow test file while `hard`
 * (eval, Function, dynamic import/require, process.getBuiltinModule/dlopen/binding,
 * unaccounted Vitest loader) ALWAYS fails closed.
 * @type {typeof import("./gate-selector-core.mjs").classifyDynamicReachIndicators}
 */
export function classifyDynamicReachIndicators(source, preClean, preVitestCalls) {
  if (!source) return { subprocess: null, hard: null };
  const clean = preClean === undefined ? stripComments(source) : preClean;

  let subprocess = null;
  for (const rule of SUBPROCESS_REACH_RULES) {
    if (rule.patterns.some((re) => re.test(clean))) {
      subprocess = rule.kind;
      break;
    }
  }

  let hard = null;
  /** @type {string | null} */
  let codeOnly = null;
  const getCodeOnly = () => {
    if (codeOnly === null) codeOnly = stripStringsAndComments(source, clean);
    return codeOnly;
  };
  const maybeNeedsCodeOnly = /eval|Function|constructor|\bimport\s*\(|\brequire\s*\(/.test(clean);

  if (HARD_DYNAMIC_MODULE_PATTERNS.some((re) => re.test(clean))) {
    hard = "dynamic-module-load";
  } else if (
    HARD_EVAL_CLEAN_PATTERNS.some((re) => re.test(clean)) ||
    (maybeNeedsCodeOnly && HARD_EVAL_CODE_PATTERNS.some((re) => re.test(getCodeOnly())))
  ) {
    hard = "dynamic-eval";
  }

  if (hard === null && maybeNeedsCodeOnly && /\bimport\s*\(/.test(clean)) {
    const dynImportRe = /\bimport\s*\(([^)]+)\)/g;
    let m;
    while ((m = dynImportRe.exec(getCodeOnly())) !== null) {
      if (!/^\s*["'][^"']+["']\s*$/.test(capture(m, 1))) {
        hard = "dynamic-import";
        break;
      }
    }
  }
  if (hard === null && maybeNeedsCodeOnly && /\brequire\s*\(/.test(clean)) {
    const dynRequireRe = /\brequire\s*\(([^)]+)\)/g;
    let m;
    while ((m = dynRequireRe.exec(getCodeOnly())) !== null) {
      if (!/^\s*["'][^"']+["']\s*$/.test(capture(m, 1))) {
        hard = "dynamic-require";
        break;
      }
    }
  }
  if (hard === null) {
    const vitestCalls = preVitestCalls === undefined ? extractVitestLoaderCalls(source, clean) : preVitestCalls;
    if (vitestCalls.hasDynamicTarget) {
      hard = "vi-loader-dynamic";
    }
  }

  return { subprocess, hard };
}

/**
 * Pure detector returning the first dynamic-reach indicator (subprocess or hard) for a file.
 * @type {typeof import("./gate-selector-core.mjs").detectDynamicReachIndicator}
 */
export function detectDynamicReachIndicator(source) {
  const { subprocess, hard } = classifyDynamicReachIndicators(source);
  return subprocess ?? hard;
}

/**
 * @param {string} spec
 * @returns {boolean}
 */
function isLocalOrWorkspaceSpec(spec) {
  return spec.startsWith(".") || spec.startsWith("@openrig/");
}

/**
 * @param {string} fromFile
 * @param {string} target
 * @param {GateFileSources} fileSources
 * @param {GateImportResolver} resolveImport
 * @returns {string | null}
 */
function resolveDeclaredTarget(fromFile, target, fileSources, resolveImport) {
  const viaResolver = resolveImport(fromFile, target);
  if (viaResolver) return normalizeRelPath(viaResolver);
  const norm = normalizeRelPath(target);
  const src = fileSources.get(norm);
  if (typeof src === "string" && src.length > 0) return norm;
  return null;
}

const KNOWN_EXTERNAL_BIN_SET = new Set([
  "cat", "chmod", "claude", "codex", "cp", "curl", "/usr/bin/curl",
  "echo", "false", "/usr/bin/false", "git", "hc", "id", "kill", "ln", "/bin/ln",
  "ls", "lsof", "/usr/bin/lsof", "/usr/sbin/lsof", "mkdir", "mv", "pgrep", "pi",
  "pkill", "ps", "/bin/ps", "rm", "/bin/rm", "sleep", "/bin/sleep", "tar", "tmux",
  "true", "/usr/bin/true", "uname", "which", "whoami", "zsh",
]);

const CHILD_PROCESS_SPAWN_FNS = new Set([
  "spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork",
]);

const REPO_CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|sh)$/;
const INLINE_REPO_REF_RE = /(?:packages\/|\/src\/|\/dist\/|\/assets\/|scripts\/|\.(?:[cm]?[jt]sx?|py|sh)\b)/;

/**
 * @param {string} p
 * @returns {string}
 */
function posixDirname(p) {
  const norm = normalizeRelPath(p);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

/**
 * @param {string | null} p
 * @returns {string | null}
 */
function posixNormalize(p) {
  const raw = String(p).replace(/\\/g, "/");
  if (raw.startsWith("/")) return null;
  const parts = raw.split("/");
  /** @type {string[]} */
  const stack = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

/**
 * @param {...string} parts
 * @returns {string | null}
 */
function posixJoin(...parts) {
  const nonEmpty = parts.filter((p) => typeof p === "string" && p.length > 0);
  if (nonEmpty.length === 0) return "";
  return posixNormalize(nonEmpty.join("/"));
}

/**
 * @param {string} relPath
 * @returns {boolean}
 */
function isTestTreeFile(relPath) {
  const norm = normalizeRelPath(relPath);
  return /(?:^|\/)test\//.test(norm) || norm.startsWith("scripts/");
}

/**
 * @param {string} fromFile
 * @param {string | null} rawPath
 * @param {GateFileSources} fileSources
 * @param {GateImportResolver} resolveImport
 * @returns {string | null}
 */
function resolveRepoCodePath(fromFile, rawPath, fileSources, resolveImport) {
  const norm = posixNormalize(rawPath);
  if (!norm || norm.startsWith("/") || norm.includes("..")) return null;
  // Map built `packages/<pkg>/dist/<stem>.[cm]?js` back to its TypeScript/JS source entry.
  const distM = /^packages\/([^/]+)\/dist\/(.+)\.[cm]?js$/.exec(norm);
  if (distM) {
    const pkg = capture(distM, 1);
    const stem = capture(distM, 2);
    if (pkg === "cli" && stem === "bin-wrapper") {
      return resolveDeclaredTarget(fromFile, "packages/cli/src/index.ts", fileSources, resolveImport);
    }
    for (const ext of [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs"]) {
      const cand = `packages/${pkg}/src/${stem}${ext}`;
      const hit = resolveDeclaredTarget(fromFile, cand, fileSources, resolveImport);
      if (hit) return hit;
    }
  }
  if (!REPO_CODE_FILE_RE.test(norm)) return null;
  return resolveDeclaredTarget(fromFile, norm, fileSources, resolveImport);
}

/**
 * @param {string} raw
 * @param {string} openCh
 * @param {string} closeCh
 * @returns {string[] | null}
 */
function splitTopLevelItems(raw, openCh, closeCh) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(openCh) || !trimmed.endsWith(closeCh)) return null;
  const inner = trimmed.slice(1, -1);
  /** @type {string[]} */
  const items = [];
  let depth = 0;
  let curStart = 0;
  let i = 0;
  const n = inner.length;
  while (i < n) {
    const c = inner[i];
    if (c === "'" || c === '"') {
      i = skipQuotedLiteral(inner, i);
      continue;
    }
    if (c === "`") {
      i = skipTemplateLiteral(inner, i);
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") depth -= 1;
    else if (c === "," && depth === 0) {
      const piece = inner.slice(curStart, i).trim();
      if (piece) items.push(piece);
      curStart = i + 1;
    }
    i += 1;
  }
  const tail = inner.slice(curStart).trim();
  if (tail) items.push(tail);
  return items;
}

/**
 * @param {string} src
 * @param {number} openIdx
 * @returns {{ ok: boolean, args: string[], endIdx: number }}
 */
function readBalancedParenArgs(src, openIdx) {
  let j = openIdx + 1;
  let depth = 1;
  /** @type {string[]} */
  const args = [];
  let curStart = j;
  const n = src.length;
  while (j < n && depth > 0) {
    const c = src[j];
    if (c === "'" || c === '"') {
      j = skipQuotedLiteral(src, j);
      continue;
    }
    if (c === "`") {
      j = skipTemplateLiteral(src, j);
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0) {
        const piece = src.slice(curStart, j).trim();
        if (piece) args.push(piece);
        return { ok: true, args, endIdx: j + 1 };
      }
    } else if (c === "," && depth === 1) {
      args.push(src.slice(curStart, j).trim());
      curStart = j + 1;
    }
    j += 1;
  }
  return { ok: false, args: [], endIdx: n };
}

const SPAWNER_MODULE_SPEC_RE =
  /["'`](?:(?:node:)?(?:child_process|worker_threads|cluster|module|vm)|execa|cross-spawn|shelljs|zx|tinyexec)(?:\/[^"'`\n]*)?["'`]/g;

const CREATE_REQUIRE_IDENT_RE = /\bcreateRequire\b/g;

/**
 * Explicit allowlist of external (bare-specifier) modules permitted in a slow test's
 * test/helper closure when `@gate-subprocess-targets` discharges subprocess reach
 * (workspaces-qfr4f R189). Includes `SAFE_STATIC_EXTERNAL_IMPORTS` plus vetted
 * non-spawner Node built-ins / test-harness packages only; excludes `node:module`,
 * `node:cluster`, `node:vm`, `execa`, `cross-spawn`, `esbuild`, and every unvetted
 * third-party package. `node:child_process` / `child_process` / `node:worker_threads` /
 * `worker_threads` are accounted for separately by `extractChildProcessImports` +
 * `classifySpawnCallsInFile`.
 */
const DERIVER_KNOWN_NON_SPAWNER_EXTERNALS = new Set([
  ...SAFE_STATIC_EXTERNAL_IMPORTS,
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "os",
  "node:os",
  "http",
  "node:http",
  "https",
  "node:https",
  "net",
  "node:net",
  "readline",
  "node:readline",
  "async_hooks",
  "node:async_hooks",
  "better-sqlite3",
  "commander",
  "hono",
  "ws",
  "yaml",
]);

const DERIVER_ACCOUNTED_SPAWNER_EXTERNALS = new Set([
  "child_process",
  "node:child_process",
  "worker_threads",
  "node:worker_threads",
]);

const CHILD_PROCESS_TYPE_EXPORTS = new Set([
  "ChildProcess",
  "ChildProcessByStdio",
  "ChildProcessWithoutNullStreams",
  "SpawnOptions",
  "SpawnOptionsWithoutStdio",
  "SpawnOptionsWithStdioTuple",
  "SpawnSyncOptions",
  "SpawnSyncOptionsWithBufferEncoding",
  "SpawnSyncOptionsWithStringEncoding",
  "SpawnSyncReturns",
  "ExecOptions",
  "ExecOptionsWithBufferEncoding",
  "ExecOptionsWithStringEncoding",
  "ExecSyncOptions",
  "ExecSyncOptionsWithBufferEncoding",
  "ExecSyncOptionsWithStringEncoding",
  "ExecFileOptions",
  "ExecFileOptionsWithBufferEncoding",
  "ExecFileOptionsWithStringEncoding",
  "ExecFileSyncOptions",
  "ExecFileSyncOptionsWithBufferEncoding",
  "ExecFileSyncOptionsWithStringEncoding",
  "ExecException",
  "ForkOptions",
  "StdioOptions",
  "IOType",
  "Serializable",
  "SendHandle",
]);

const WORKER_THREADS_NON_SPAWNER_EXPORTS = new Set([
  "isMainThread",
  "parentPort",
  "workerData",
  "threadId",
  "MessageChannel",
  "MessagePort",
  "BroadcastChannel",
  "TransferListItem",
  "WorkerOptions",
]);

/**
 * @param {string} clean
 * @returns {{ fns: Set<string>, ns: Set<string>, workerFns: Set<string>, workerNs: Set<string>, accountedSpecOffsets: Set<number>, importDeclRanges: OffsetRange[], unprovenImports: string[] }}
 */
function extractChildProcessImports(clean) {
  /** @type {Set<string>} */
  const fns = new Set();
  /** @type {Set<string>} */
  const ns = new Set();
  /** @type {Set<string>} */
  const workerFns = new Set();
  /** @type {Set<string>} */
  const workerNs = new Set();
  /** @type {Set<number>} */
  const accountedSpecOffsets = new Set();
  /** @type {OffsetRange[]} */
  const importDeclRanges = [];
  /** @type {string[]} */
  const unprovenImports = [];

  /** @param {RegExpExecArray} match */
  const recordMatch = (match) => {
    importDeclRanges.push([match.index, match.index + match[0].length]);
    const raw = match[0];
    const qIdx = Math.max(raw.lastIndexOf('"'), raw.lastIndexOf("'"));
    if (qIdx <= 0) return;
    const q = raw.charAt(qIdx);
    const startQ = raw.lastIndexOf(q, qIdx - 1);
    if (startQ >= 0) accountedSpecOffsets.add(match.index + startQ);
  };

  // Type-only static imports emit zero runtime code and never acquire a runtime spawner.
  const typeOnlyRe =
    /(?:^|[;\n])\s*import\s+type\s+(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}"';]*\}|[A-Za-z_$][\w$]*)\s+from\s+["'](?:node:)?(?:child_process|worker_threads)["']/gm;
  let m;
  while ((m = typeOnlyRe.exec(clean)) !== null) recordMatch(m);

  // Static named (and optional default + named) import from child_process.
  const namedRe = /(?:^|[;\n])\s*import\s+(?:([A-Za-z_$][\w$]*)\s*,\s*)?\{([^}"';]*)\}\s+from\s+["'](?:node:)?child_process["']/gm;
  while ((m = namedRe.exec(clean)) !== null) {
    recordMatch(m);
    if (m[1]) ns.add(m[1]);
    for (const part of capture(m, 2).split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("type ")) continue;
      const am = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(trimmed);
      if (!am) {
        unprovenImports.push(`unparseable-child_process-import(${trimmed})`);
        continue;
      }
      if (CHILD_PROCESS_SPAWN_FNS.has(capture(am, 1))) {
        fns.add(am[2] ?? capture(am, 1));
      } else if (am[1] === "default") {
        ns.add(am[2] ?? "default");
      } else if (!CHILD_PROCESS_TYPE_EXPORTS.has(capture(am, 1))) {
        unprovenImports.push(`unproven-child_process-import(${am[1]})`);
      }
    }
  }
  const nsRe = /(?:^|[;\n])\s*import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+["'](?:node:)?child_process["']/gm;
  while ((m = nsRe.exec(clean)) !== null) {
    recordMatch(m);
    ns.add(capture(m, 1));
  }
  const reqDestructRe = /\b(?:const|let|var)\s*\{([^}"';]*)\}\s*=\s*require\s*\(\s*["'](?:node:)?child_process["']\s*\)/g;
  while ((m = reqDestructRe.exec(clean)) !== null) {
    recordMatch(m);
    for (const part of capture(m, 1).split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const am = /^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/.exec(trimmed);
      if (am && CHILD_PROCESS_SPAWN_FNS.has(capture(am, 1))) {
        fns.add(am[2] ?? capture(am, 1));
      } else {
        unprovenImports.push(`unproven-require-child_process(${trimmed})`);
      }
    }
  }
  const reqNsRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["'](?:node:)?child_process["']\s*\)/g;
  while ((m = reqNsRe.exec(clean)) !== null) {
    recordMatch(m);
    ns.add(capture(m, 1));
  }
  // Static named, default, and namespace imports from worker_threads.
  const workerNamedRe = /(?:^|[;\n])\s*import\s+(?:([A-Za-z_$][\w$]*)\s*,\s*)?\{([^}"';]*)\}\s+from\s+["'](?:node:)?worker_threads["']/gm;
  while ((m = workerNamedRe.exec(clean)) !== null) {
    recordMatch(m);
    if (m[1]) workerNs.add(m[1]);
    for (const part of capture(m, 2).split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("type ")) continue;
      const am = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(trimmed);
      if (!am) {
        unprovenImports.push(`unparseable-worker_threads-import(${trimmed})`);
        continue;
      }
      if (am[1] === "Worker") {
        workerFns.add(am[2] ?? "Worker");
      } else if (am[1] === "default") {
        workerNs.add(am[2] ?? "default");
      } else if (!WORKER_THREADS_NON_SPAWNER_EXPORTS.has(capture(am, 1))) {
        unprovenImports.push(`unproven-worker_threads-import(${am[1]})`);
      }
    }
  }
  const workerNsRe = /(?:^|[;\n])\s*import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+["'](?:node:)?worker_threads["']/gm;
  while ((m = workerNsRe.exec(clean)) !== null) {
    recordMatch(m);
    workerNs.add(capture(m, 1));
  }
  return { fns, ns, workerFns, workerNs, accountedSpecOffsets, importDeclRanges, unprovenImports };
}

/**
 * @param {string} clean
 * @param {string} fromFile
 * @param {GateImportResolver} resolveImport
 * @returns {Map<string, NamedImport>}
 */
function extractNamedImportMap(clean, fromFile, resolveImport) {
  /** @type {Map<string, NamedImport>} */
  const map = new Map();
  const re = /(?:^|[;\n])\s*import\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}"';]*)\}\s+from\s+["']([^"'\n\r]+)["']/gm;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const target = resolveImport(fromFile, capture(m, 2));
    if (!target) continue;
    const normTarget = normalizeRelPath(target);
    for (const part of capture(m, 1).split(",")) {
      const trimmed = part.trim();
      if (trimmed.startsWith("type ")) continue;
      const am = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(trimmed);
      if (am) map.set(am[2] ?? capture(am, 1), { file: normTarget, exported: capture(am, 1) });
    }
  }
  return map;
}

/**
 * @param {string} raw
 * @returns {string | null}
 */
function parsePlainStringOrNoInterpTemplate(raw) {
  const plain = parsePlainStringLiteral(raw);
  if (plain !== null) return plain;
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith("`") && t.endsWith("`")) {
    const inner = t.slice(1, -1);
    if (!inner.includes("${") && !inner.includes("`")) return inner;
  }
  return null;
}

/**
 * @param {string} filePath
 * @param {string} source
 * @param {ReadonlyMap<string, string>} importedPathBindings
 * @param {ReadonlyMap<string, string>} importedExtBins
 * @param {GateFileSources} fileSources
 * @param {GateImportResolver} resolveImport
 * @param {string} [preClean]
 * @returns {FileStaticEnv}
 */
function extractFileStaticEnv(filePath, source, importedPathBindings, importedExtBins, fileSources, resolveImport, preClean) {
  const clean = preClean === undefined ? stripComments(source) : preClean;
  const dir = posixDirname(filePath);
  const pkgM = /^(packages\/[^/]+)\//.exec(filePath);
  const pkgRoot = pkgM ? capture(pkgM, 1) : "";

  const pathBindings = new Map(importedPathBindings);
  const extBinBindings = new Map(importedExtBins);
  /** @type {Map<string, string>} */
  const pureStringConsts = new Map();

  // Record pure string/no-interp-template constants (used to verify `-e CONST` probes like WATCHDOG_LAUNCHER).
  let m;
  /** @type {Map<string, OffsetRange>} */
  const pureStringRanges = new Map();
  const constStartRe = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=;\n]+)?=\s*/g;
  while ((m = constStartRe.exec(clean)) !== null) {
    const name = capture(m, 1);
    const rhsStart = skipWs(clean, m.index + m[0].length);
    const ch = clean[rhsStart];
    if (ch === "'" || ch === '"') {
      const end = skipQuotedLiteral(clean, rhsStart);
      const val = parsePlainStringLiteral(clean.slice(rhsStart, end));
      if (val !== null) {
        pureStringConsts.set(name, val);
        pureStringRanges.set(name, [rhsStart, end]);
        if (REPO_CODE_FILE_RE.test(val) && !pathBindings.has(name)) {
          pathBindings.set(name, val);
        }
      }
    } else if (ch === "`") {
      const end = skipTemplateLiteral(clean, rhsStart);
      const val = parsePlainStringOrNoInterpTemplate(clean.slice(rhsStart, end));
      if (val !== null) {
        pureStringConsts.set(name, val);
        pureStringRanges.set(name, [rhsStart, end]);
      }
    }
  }

  // Directory anchors (`here`, `HERE`, `HELPERS_DIR`, etc.).
  const dirAnchorRe =
    /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:(?:path\.)?dirname\s*\(\s*fileURLToPath\s*\(\s*import\.meta\.url\s*\)\s*\)|import\.meta\.dirname|__dirname)\s*;/g;
  while ((m = dirAnchorRe.exec(clean)) !== null) pathBindings.set(capture(m, 1), dir);

  const urlAnchorRe =
    /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*fileURLToPath\s*\(\s*new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)\s*\)\s*;/g;
  while ((m = urlAnchorRe.exec(clean)) !== null) {
    const joined = posixJoin(dir, capture(m, 2));
    if (joined !== null) pathBindings.set(capture(m, 1), joined.replace(/\/$/, ""));
  }

  // Known external tool binary bindings (`HC = findHc()`, `spawnSync("sh", ["-c", "command -v hc"])`, ternary lsof, etc.).
  const hcBindRe =
    /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:findHc\s*\(|resolveHcBin\s*\(|(?:spawnSync|execFileSync)\s*\(\s*["'](?:\/bin\/)?sh["']\s*,\s*\[\s*["']-c["']\s*,\s*["']command -v (hc|zsh|git|tmux)["']\s*\])/g;
  while ((m = hcBindRe.exec(clean)) !== null) {
    extBinBindings.set(capture(m, 1), m[2] ?? "hc");
  }
  const ternaryExtRe =
    /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n?]+\?\s*["']([^"']+)["']\s*:\s*["']([^"']+)["']\s*;/g;
  while ((m = ternaryExtRe.exec(clean)) !== null) {
    if (KNOWN_EXTERNAL_BIN_SET.has(capture(m, 2)) && KNOWN_EXTERNAL_BIN_SET.has(capture(m, 3))) {
      extBinBindings.set(capture(m, 1), capture(m, 3));
    }
  }
  // Array-of-known-external-bins `.find(...)` (e.g. `const lsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].find(...)`).
  const arrayFindExtRe = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(\[[^\]]+\])\s*\.\s*find\s*\(/g;
  while ((m = arrayFindExtRe.exec(clean)) !== null) {
    const items = splitTopLevelItems(capture(m, 2), "[", "]");
    if (items && items.length > 0) {
      const lits = items.map(parsePlainStringLiteral);
      const [firstLit] = lits;
      if (typeof firstLit === "string" && lits.every((v) => v !== null && KNOWN_EXTERNAL_BIN_SET.has(v))) {
        extBinBindings.set(capture(m, 1), firstLit);
      }
    }
  }
  // Class field initialized from a default external-bin parameter (`constructor(..., hc: string = HC) { this.hc = hc; }`).
  const ctorExtDefaultRe = /\bconstructor\s*\([^)]*,\s*([A-Za-z_$][\w$]*)\s*(?::\s*[^=),]+)?=\s*([A-Za-z_$][\w$]*)\s*\)/g;
  while ((m = ctorExtDefaultRe.exec(clean)) !== null) {
    const defaultBin = extBinBindings.get(capture(m, 2));
    if (defaultBin !== undefined && new RegExp(`\\bthis\\.${escapeRegExp(capture(m, 1))}\\s*=\\s*${escapeRegExp(capture(m, 1))}\\b`).test(clean)) {
      extBinBindings.set(`this.${m[1]}`, defaultBin);
    }
  }
  // Nullish fallback to `findHc(...)`: `const hcBin = options.hcBin ?? findHc(...)` (guarded at call sites in classifySpawnCallsInFile).
  const nullishHcRe = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\.([A-Za-z_$][\w$]*)\s*\?\?\s*findHc\s*\(/g;
  /** @type {Map<string, { optProp: string, bin: string }>} */
  const conditionalExtBins = new Map();
  while ((m = nullishHcRe.exec(clean)) !== null) {
    conditionalExtBins.set(capture(m, 1), { optProp: capture(m, 2), bin: "hc" });
  }

  /**
   * @param {string} raw
   * @returns {string | null}
   */
  const evalPathAtom = (raw) => {
    const t = raw.trim();
    const str = parsePlainStringLiteral(t);
    if (str !== null) return str;
    if (t === "import.meta.dirname" || t === "__dirname") return dir;
    if (t === "process.cwd()") return pkgRoot || "";
    if (/^(?:path\.)?dirname\s*\(\s*fileURLToPath\s*\(\s*import\.meta\.url\s*\)\s*\)$/.test(t)) return dir;
    const urlM = /^fileURLToPath\s*\(\s*new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)\s*\)$/.exec(t);
    if (urlM) return posixJoin(dir, capture(urlM, 1));
    return pathBindings.get(t) ?? null;
  };

  /**
   * @param {string} expr
   * @returns {string | null}
   */
  const evalPathExpr = (expr) => {
    const direct = evalPathAtom(expr);
    if (direct !== null) return direct;
    const callM = /^(?:path\.)?(resolve|join|dirname)\s*\(([\s\S]+)\)$/.exec(expr.trim());
    if (!callM) return null;
    const fn = capture(callM, 1);
    const items = splitTopLevelItems(`(${callM[2]})`, "(", ")");
    if (!items || items.length === 0) return null;
    /** @type {string[]} */
    const parts = [];
    for (const item of items) {
      const part = evalPathAtom(item);
      if (part === null) return null;
      parts.push(part);
    }
    const firstPart = parts[0];
    if (firstPart === undefined) return null;
    if (fn === "dirname" && parts.length === 1) return posixDirname(firstPart);
    if (parts.length === 1 && fn === "resolve" && !firstPart.startsWith(".") && !firstPart.startsWith("/") && pkgRoot) {
      return posixJoin(pkgRoot, firstPart);
    }
    const joined = posixJoin(...parts);
    if (joined !== null) return joined;
    // If process.cwd() was repo root rather than pkgRoot, retry without pkgRoot prefix.
    if (items[0]?.trim() === "process.cwd()" && parts.length > 1) {
      return posixJoin(...parts.slice(1));
    }
    return null;
  };

  for (let pass = 0; pass < 6; pass += 1) {
    let changed = false;
    const pathDeclRe = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*((?:path\.)?(?:resolve|join|dirname)\s*\([^;=\n]+\))/g;
    while ((m = pathDeclRe.exec(clean)) !== null) {
      if (pathBindings.has(capture(m, 1))) continue;
      const val = evalPathExpr(capture(m, 2));
      if (val !== null) {
        pathBindings.set(capture(m, 1), val);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Collect every resolved repo code file from path bindings and inline path expressions in this file.
  /** @type {Set<string>} */
  const derivedTargets = new Set();
  /**
   * @param {string | null | undefined} rawVal
   * @returns {string | null}
   */
  const recordIfRepoFile = (rawVal) => {
    if (!rawVal) return null;
    let hit = resolveRepoCodePath(filePath, rawVal, fileSources, resolveImport);
    if (!hit && pkgRoot && !rawVal.startsWith("packages/")) {
      hit = resolveRepoCodePath(filePath, posixJoin(pkgRoot, rawVal), fileSources, resolveImport);
    }
    if (hit && hit !== filePath && !/\.test\.[cm]?[jt]sx?$/.test(hit)) {
      derivedTargets.add(hit);
      return hit;
    }
    return null;
  };

  for (const val of pathBindings.values()) recordIfRepoFile(val);

  const inlinePathRe = /(?:path\.)?(resolve|join)\s*\(([^()]+)\)/g;
  while ((m = inlinePathRe.exec(clean)) !== null) {
    const val = evalPathExpr(`${m[1]}(${m[2]})`);
    if (val !== null) {
      recordIfRepoFile(val);
    } else if (m[1] === "join") {
      // Handle `join(cwd, CHILD)` where CHILD is a relative repo-path binding like `"test/helpers/delivery-daemon.ts"`.
      const parts = capture(m, 2).split(",").map((s) => s.trim());
      if (parts.length === 2 && parts[1] !== undefined && pathBindings.has(parts[1])) {
        recordIfRepoFile(pathBindings.get(parts[1]));
      }
    }
  }
  const inlineUrlRe = /fileURLToPath\s*\(\s*new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)\s*\)/g;
  while ((m = inlineUrlRe.exec(clean)) !== null) {
    const joined = posixJoin(dir, capture(m, 1));
    if (joined !== null) recordIfRepoFile(joined);
  }

  return {
    clean,
    pathBindings,
    extBinBindings,
    conditionalExtBins,
    pureStringConsts,
    pureStringRanges,
    derivedTargets,
    evalPathExpr,
    recordIfRepoFile,
  };
}

/**
 * @param {string} arg1Raw
 * @returns {boolean}
 */
function isSafeShCommandV(arg1Raw) {
  const items = splitTopLevelItems(arg1Raw, "[", "]");
  if (!items || items.length !== 2) return false;
  if (parsePlainStringLiteral(items[0]) !== "-c") return false;
  const cmd = (items[1] ?? "").trim();
  const lit = parsePlainStringLiteral(cmd);
  if (lit !== null) return /^command\s+-v\s+[A-Za-z0-9._-]+$/.test(lit.trim());
  return /^`command\s+-v\s+\$\{[A-Za-z_$][\w$]*\}`$/.test(cmd);
}

// Strict R2 inline `-e`/`--eval`/`-p`/`--print` prohibitions (workspaces-qfr4f R192):
// inline code is safe ONLY if it mentions NO spawner or loader AND does NOT read process.argv or process.env.
const INLINE_FORBIDDEN_LOADER_OR_SPAWNER_RE =
  /\b(?:child_process|worker_threads|cluster|module|vm|require|import|execa|cross-spawn|shelljs|zx|tinyexec)\b/;
const INLINE_FORBIDDEN_ARGV_OR_ENV_RE =
  /\bprocess\s*(?:\.\s*(?:argv|env)\b|\[\s*["'`](?:argv|env)["'`]\s*\])/;
const KNOWN_SAFE_NODE_LOADERS = new Set(["tsx", "tsx/esm"]);
const CODE_BEARING_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sh)\b/;
const PATH_CONSTRUCTOR_RE = /(?:path\.)?(?:resolve|join)\s*\(|fileURLToPath\s*\(|new\s+URL\s*\(/;

/**
 * @param {string} filePath
 * @param {string} startFile
 * @param {FileStaticEnv} env
 * @param {ReadonlyMap<string, FileStaticEnv>} allClosureEnvs
 * @param {Set<string>} allClosureTargets
 * @returns {{ underivable: string[], usedClosure: boolean }}
 */
function classifySpawnCallsInFile(filePath, startFile, env, allClosureEnvs, allClosureTargets) {
  const { clean, pathBindings, extBinBindings, conditionalExtBins, pureStringConsts, evalPathExpr, recordIfRepoFile } = env;
  const {
    fns: cpFns,
    ns: cpNs,
    workerFns,
    workerNs,
    accountedSpecOffsets,
    importDeclRanges,
    unprovenImports,
  } = extractChildProcessImports(clean);
  /** @type {string[]} */
  const underivable = [];
  for (const reason of unprovenImports) underivable.push(`${filePath}:${reason}`);

  const checkUnaccountedSpawnerModules = () => {
    SPAWNER_MODULE_SPEC_RE.lastIndex = 0;
    let sm;
    while ((sm = SPAWNER_MODULE_SPEC_RE.exec(clean)) !== null) {
      if (accountedSpecOffsets.has(sm.index)) continue;
      underivable.push(`${filePath}:unproven-spawner-module(${sm[0]})`);
    }
    CREATE_REQUIRE_IDENT_RE.lastIndex = 0;
    while (CREATE_REQUIRE_IDENT_RE.exec(clean) !== null) {
      underivable.push(`${filePath}:unproven-module-loader(createRequire)`);
    }
  };

  let usedClosure = false;
  if (cpFns.size === 0 && cpNs.size === 0 && workerFns.size === 0 && workerNs.size === 0) {
    checkUnaccountedSpawnerModules();
    return { underivable, usedClosure };
  }

  // Verify conditional `options.<optProp> ?? findHc(...)` bindings: safe ONLY when no file in
  // the test closure passes an `<optProp>:` override (fails closed if any test injects a custom binary).
  const verifiedExtBins = new Map(extBinBindings);
  for (const [varName, { optProp, bin }] of conditionalExtBins.entries()) {
    usedClosure = true;
    const propOverrideRe = new RegExp(`(?<![.\\w$])${escapeRegExp(optProp)}\\s*:`);
    let overridden = false;
    for (const [otherPath, otherEnv] of allClosureEnvs.entries()) {
      if (otherPath === filePath) continue;
      if (propOverrideRe.test(otherEnv.clean)) {
        overridden = true;
        break;
      }
    }
    if (!overridden) verifiedExtBins.set(varName, bin);
  }
  // Verify `new PrivateCore(..., customHc)` is never passed a 3rd arg override in the closure.
  if (verifiedExtBins.has("this.hc")) {
    usedClosure = true;
    const newPcRe = /\bnew\s+PrivateCore\s*\(/g;
    for (const otherEnv of allClosureEnvs.values()) {
      let pm;
      while ((pm = newPcRe.exec(otherEnv.clean)) !== null) {
        const parsed = readBalancedParenArgs(otherEnv.clean, pm.index + pm[0].length - 1);
        if (!parsed.ok || parsed.args.length >= 3) {
          verifiedExtBins.delete("this.hc");
          break;
        }
      }
      if (!verifiedExtBins.has("this.hc")) break;
    }
  }

  // Detect helper function parameters (`runRig(..., rigBin)`, `spawnShippedTui(tuiBin)`, `hcServerUntilUp(hc, ...)`).
  /** @type {Map<string, string[]>} */
  const helperScriptParams = new Map();
  const helperDeclRe = /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g;
  let hm;
  while ((hm = helperDeclRe.exec(clean)) !== null) {
    const fnName = capture(hm, 1);
    const params = capture(hm, 2).split(",").map((p) => p.trim().split(/[:=?]/)[0]?.trim() ?? "").filter(Boolean);
    helperScriptParams.set(fnName, params);
  }
  // If an exported helper's first parameter (e.g. `hcServerUntilUp(hc, ...)`) is ONLY ever called
  // across the closure with a verified external-bin identifier (`this.hc`, `hcBin`, `HC`), or the
  // exported helper function is never called anywhere in this test's closure, bind it as external.
  // Only verify helper first-parameters that actually appear as the command argument of a spawn call in this file.
  const spawnerCmdNames = [...cpFns, ...CHILD_PROCESS_SPAWN_FNS];
  const spawnerCmdAlt = spawnerCmdNames.map(escapeRegExp).join("|");
  for (const [fnName, params] of helperScriptParams.entries()) {
    const p0 = params[0];
    if (!p0 || verifiedExtBins.has(p0)) continue;
    if (!new RegExp(`\\b(?:${spawnerCmdAlt})\\s*\\(\\s*(?:must\\s*\\(\\s*)?${escapeRegExp(p0)}\\b`).test(clean)) continue;
    usedClosure = true;
    const isExportedHelper = filePath !== startFile && new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+${escapeRegExp(fnName)}\\b`).test(clean);
    const callRe = new RegExp(`(?<![.\\w$])${escapeRegExp(fnName)}\\s*\\(`, "g");
    let sawCall = false;
    let allExt = true;
    for (const otherEnv of allClosureEnvs.values()) {
      let cm;
      while ((cm = callRe.exec(otherEnv.clean)) !== null) {
        const before = otherEnv.clean.slice(Math.max(0, cm.index - 20), cm.index);
        if (/\bfunction\s+$/.test(before)) continue;
        sawCall = true;
        const parsed = readBalancedParenArgs(otherEnv.clean, cm.index + cm[0].length - 1);
        const firstArg = parsed.args[0];
        if (!parsed.ok || firstArg === undefined) {
          allExt = false;
          break;
        }
        const a0 = firstArg.trim();
        const lit = parsePlainStringLiteral(a0);
        const isOtherExt =
          (lit !== null && KNOWN_EXTERNAL_BIN_SET.has(lit)) ||
          otherEnv.extBinBindings.has(a0) ||
          verifiedExtBins.has(a0) ||
          (otherEnv.conditionalExtBins && otherEnv.conditionalExtBins.has(a0));
        if (!isOtherExt) {
          allExt = false;
          break;
        }
      }
      if (!allExt) break;
    }
    if ((sawCall && allExt) || (!sawCall && isExportedHelper && /^hc/i.test(p0))) {
      verifiedExtBins.set(p0, "hc");
    }
  }
  /** @param {string} paramName */
  const hasHelperParam = (paramName) => {
    for (const params of helperScriptParams.values()) {
      if (params.includes(paramName)) return true;
    }
    return false;
  };
  /** @param {string} paramName */
  const resolveClosureParamTargets = (paramName) => {
    usedClosure = true;
    /** @type {Set<string>} */
    const hits = new Set();
    for (const otherEnv of allClosureEnvs.values()) {
      const bound = otherEnv.pathBindings.get(paramName);
      if (bound) {
        const hit = otherEnv.recordIfRepoFile(bound);
        if (hit) hits.add(hit);
      }
    }
    // Also check if `paramName` appears in an object property `{ rigBin: ... }` or nullish default `opts.tuiBin ?? resolve(...)`.
    const propRe = new RegExp(`\\b${escapeRegExp(paramName)}\\s*:\\s*([A-Za-z_$][\\w$]*)`, "g");
    const defaultBinRe = new RegExp(`\\.${escapeRegExp(paramName)}\\s*\\?\\?\\s*((?:path\\.)?(?:resolve|join)\\s*\\([^;\\n]+\\))`, "g");
    for (const otherEnv of allClosureEnvs.values()) {
      let pm;
      while ((pm = propRe.exec(otherEnv.clean)) !== null) {
        const bound = otherEnv.pathBindings.get(capture(pm, 1));
        if (bound) {
          const hit = otherEnv.recordIfRepoFile(bound);
          if (hit) hits.add(hit);
        }
      }
      let dm;
      while ((dm = defaultBinRe.exec(otherEnv.clean)) !== null) {
        const val = otherEnv.evalPathExpr(capture(dm, 1));
        if (val !== null) {
          const hit = otherEnv.recordIfRepoFile(val);
          if (hit) hits.add(hit);
        }
      }
    }
    return [...hits];
  };

  // Detect `processTable(args, command = "ps")` style default external-bin parameter.
  /** @type {Map<string, string>} */
  const defaultExternalParams = new Map();
  const defaultParamRe = /\bexport\s+function\s+([A-Za-z_$][\w$]*)\s*\([^)]*,\s*([A-Za-z_$][\w$]*)\s*=\s*["']([^"']+)["']\s*\)/g;
  while ((hm = defaultParamRe.exec(clean)) !== null) {
    if (KNOWN_EXTERNAL_BIN_SET.has(capture(hm, 3))) {
      usedClosure = true;
      // Verify every call in the closure passes at most 1 arg or the same literal external bin.
      const fnName = capture(hm, 1);
      let allSafe = true;
      const callRe = new RegExp(`(?<![.\\w$])${escapeRegExp(fnName)}\\s*\\(`, "g");
      for (const [otherPath, otherEnv] of allClosureEnvs.entries()) {
        if (otherPath === filePath) continue;
        let cm;
        while ((cm = callRe.exec(otherEnv.clean)) !== null) {
          const parsed = readBalancedParenArgs(otherEnv.clean, cm.index + cm[0].length - 1);
          if (!parsed.ok) {
            allSafe = false;
            break;
          }
          if (parsed.args.length >= 2) {
            const lit = parsePlainStringLiteral(parsed.args[1]);
            if (lit === null || !KNOWN_EXTERNAL_BIN_SET.has(lit)) {
              allSafe = false;
              break;
            }
          }
        }
        if (!allSafe) break;
      }
      if (allSafe) defaultExternalParams.set(capture(hm, 2), capture(hm, 3));
    }
  }

  const n = clean.length;
  let i = 0;
  let line = 1;
  /** @type {number[]} */
  const templateExprDepths = [];

  const skipTemplateText = () => {
    while (i < n) {
      const c = clean[i];
      if (c === "\\" && i + 1 < n) {
        if (clean[i + 1] === "\n") line += 1;
        i += 2;
        continue;
      }
      if (c === "\n") line += 1;
      if (c === "`") {
        i += 1;
        return;
      }
      if (c === "$" && i + 1 < n && clean[i + 1] === "{") {
        i += 2;
        templateExprDepths.push(0);
        return;
      }
      i += 1;
    }
  };

  /**
   * @param {string} rawArg
   * @returns {string | null}
   */
  const resolveScriptArg = (rawArg) => {
    const expr = rawArg.trim();
    const direct = evalPathExpr(expr);
    if (direct !== null) {
      const hit = recordIfRepoFile(direct);
      if (hit) {
        allClosureTargets.add(hit);
        return hit;
      }
    }
    // `join(cwd, CHILD)` where CHILD is a known relative repo path
    const joinM = /^(?:path\.)?join\s*\(\s*[^,()]+\s*,\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(expr);
    if (joinM && pathBindings.has(capture(joinM, 1))) {
      const hit = recordIfRepoFile(pathBindings.get(capture(joinM, 1)));
      if (hit) {
        allClosureTargets.add(hit);
        return hit;
      }
    }
    // Helper function parameter (`rigBin`, `tuiBin`) whose call sites in closure statically resolve to repo target(s).
    if (/^[A-Za-z_$][\w$]*$/.test(expr) && hasHelperParam(expr)) {
      const paramHits = resolveClosureParamTargets(expr);
      const [firstHit] = paramHits;
      if (firstHit !== undefined) {
        for (const h of paramHits) allClosureTargets.add(h);
        return firstHit;
      }
    }
    return null;
  };

  while (i < n) {
    const ch = clean[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipQuotedLiteral(clean, i);
      for (let k = i; k < end; k += 1) if (clean[k] === "\n") line += 1;
      i = end;
      continue;
    }
    if (ch === "`") {
      i += 1;
      skipTemplateText();
      continue;
    }
    if (ch === "{" && templateExprDepths.length > 0) {
      addToInnermostDepth(templateExprDepths, 1);
      i += 1;
      continue;
    }
    if (ch === "}" && templateExprDepths.length > 0) {
      i += 1;
      if (templateExprDepths[templateExprDepths.length - 1] === 0) {
        templateExprDepths.pop();
        skipTemplateText();
      } else {
        addToInnermostDepth(templateExprDepths, -1);
      }
      continue;
    }
    if (!isIdentStart(ch)) {
      i += 1;
      continue;
    }
    const start = i;
    const startLine = line;
    while (i < n && isIdentPart(clean[i])) i += 1;
    const ident = clean.slice(start, i);

    const inImportDecl = insideAnyRange(start, importDeclRanges);
    let prev = start - 1;
    while (prev >= 0 && /\s/.test(clean[prev] ?? "")) prev -= 1;
    const precededByDot = prev >= 0 && clean[prev] === ".";
    /** @param {number} nextIdx */
    const isObjectPropKey = (nextIdx) =>
      clean[nextIdx] === ":" && prev >= 0 && (clean[prev] === "{" || clean[prev] === ",");
    let callName = null;
    let openIdx = -1;

    if (!inImportDecl && !precededByDot && cpFns.has(ident)) {
      const next = skipWs(clean, i);
      const beforeWord = clean.slice(Math.max(0, start - 20), start);
      if (clean[next] === "(" && !/\bfunction\s+$/.test(beforeWord)) {
        callName = ident;
        openIdx = next;
      } else if (!isObjectPropKey(next) && !/\bfunction\s+$/.test(beforeWord)) {
        // Class-level fail-closed accounting (workspaces-qfr4f R189): any non-call reference
        // to an imported spawner binding (re-export, alias, promisify, .call/.apply/.bind,
        // ternary value, higher-order pass, return, shorthand property) fails closed so the file RUNS.
        underivable.push(`${filePath}:${startLine}:unproven-spawner-ref(${ident})`);
      }
    } else if (!inImportDecl && !precededByDot && cpNs.has(ident)) {
      const next = skipWs(clean, i);
      let accountedNsUse = false;
      if (clean[next] === ".") {
        const memStart = skipWs(clean, next + 1);
        let memEnd = memStart;
        while (memEnd < n && isIdentPart(clean[memEnd])) memEnd += 1;
        const member = clean.slice(memStart, memEnd);
        const afterMem = skipWs(clean, memEnd);
        if (CHILD_PROCESS_SPAWN_FNS.has(member) && clean[afterMem] === "(") {
          accountedNsUse = true;
        } else if (CHILD_PROCESS_TYPE_EXPORTS.has(member)) {
          accountedNsUse = true;
        }
      } else if (isObjectPropKey(next)) {
        accountedNsUse = true;
      }
      if (!accountedNsUse) {
        underivable.push(`${filePath}:${startLine}:unproven-spawner-namespace-ref(${ident})`);
      }
    } else if (precededByDot && CHILD_PROCESS_SPAWN_FNS.has(ident)) {
      let dotPrev = prev - 1;
      while (dotPrev >= 0 && /\s/.test(clean[dotPrev] ?? "")) dotPrev -= 1;
      const recv = readIdentEndingAt(clean, dotPrev + 1);
      const next = skipWs(clean, i);
      if (cpNs.has(recv) && clean[next] === "(") {
        callName = ident;
        openIdx = next;
      }
    } else if (!inImportDecl && !precededByDot && workerFns.has(ident)) {
      const beforeWord = clean.slice(Math.max(0, start - 10), start);
      const next = skipWs(clean, i);
      if (/\bnew\s+$/.test(beforeWord) && clean[next] === "(") {
        callName = "Worker";
        openIdx = next;
      } else if (!isObjectPropKey(next)) {
        underivable.push(`${filePath}:${startLine}:unproven-spawner-ref(${ident})`);
      }
    } else if (!inImportDecl && !precededByDot && workerNs.has(ident)) {
      const beforeWord = clean.slice(Math.max(0, start - 10), start);
      const next = skipWs(clean, i);
      let accountedWnsUse = false;
      if (clean[next] === ".") {
        const memStart = skipWs(clean, next + 1);
        let memEnd = memStart;
        while (memEnd < n && isIdentPart(clean[memEnd])) memEnd += 1;
        const member = clean.slice(memStart, memEnd);
        const afterMem = skipWs(clean, memEnd);
        if (member === "Worker" && /\bnew\s+$/.test(beforeWord) && clean[afterMem] === "(") {
          accountedWnsUse = true;
        } else if (WORKER_THREADS_NON_SPAWNER_EXPORTS.has(member)) {
          accountedWnsUse = true;
        }
      } else if (isObjectPropKey(next)) {
        accountedWnsUse = true;
      }
      if (!accountedWnsUse) {
        underivable.push(`${filePath}:${startLine}:unproven-spawner-namespace-ref(${ident})`);
      }
    } else if (precededByDot && ident === "Worker") {
      let dotPrev = prev - 1;
      while (dotPrev >= 0 && /\s/.test(clean[dotPrev] ?? "")) dotPrev -= 1;
      const recv = readIdentEndingAt(clean, dotPrev + 1);
      const next = skipWs(clean, i);
      if (workerNs.has(recv) && clean[next] === "(") {
        callName = "Worker";
        openIdx = next;
      }
    }

    if (callName === null || openIdx === -1) continue;
    const parsed = readBalancedParenArgs(clean, openIdx);
    const firstArg = parsed.args[0];
    if (!parsed.ok || firstArg === undefined) {
      underivable.push(`${filePath}:${startLine}:${callName}(unparseable)`);
      continue;
    }

    const arg0 = firstArg.trim();
    const arg1 = (parsed.args[1] ?? "").trim();

    // R2 helper: inline `-e`/`--eval`/`-p`/`--print` code is safe ONLY if statically known,
    // contains no repo path ref, mentions no spawner/loader, and reads neither process.argv nor process.env.
    /** @param {string} codeExpr */
    const isSafeInlineCode = (codeExpr) => {
      const inlineText =
        parsePlainStringOrNoInterpTemplate(codeExpr) ??
        pureStringConsts.get(codeExpr);
      if (inlineText === undefined) return false;
      if (INLINE_REPO_REF_RE.test(inlineText)) return false;
      if (INLINE_FORBIDDEN_LOADER_OR_SPAWNER_RE.test(inlineText)) return false;
      if (INLINE_FORBIDDEN_ARGV_OR_ENV_RE.test(inlineText)) return false;
      return true;
    };

    // R1 + R3 helper: scan an arbitrary spawn argument expression for ANY statically resolvable
    // repo file path (R1) and fail closed on any unresolved code-bearing argument (R3).
    /**
     * @param {string} rawExpr
     * @param {{ checkUnresolvedCodeArg?: boolean }} [options]
     */
    const scanArgExprR1AndR3 = (rawExpr, { checkUnresolvedCodeArg = true } = {}) => {
      const expr = rawExpr.trim();
      if (!expr) return false;
      let resolvedAny = false;
      if (resolveScriptArg(expr)) {
        resolvedAny = true;
      }
      const lit = parsePlainStringLiteral(expr);
      if (lit !== null) {
        const eqIdx = lit.indexOf("=");
        if (eqIdx > 0 && lit.startsWith("-")) {
          const val = lit.slice(eqIdx + 1);
          const hit = recordIfRepoFile(val);
          if (hit) {
            allClosureTargets.add(hit);
            resolvedAny = true;
          }
        }
      } else {
        // Scan embedded string literals and bound path identifiers inside compound expressions
        // (e.g. JSON.stringify([...]), template strings, nested path calls).
        const embeddedLitRe = /["']([^"'\n\r]+)["']/g;
        let em;
        while ((em = embeddedLitRe.exec(expr)) !== null) {
          if (REPO_CODE_FILE_RE.test(capture(em, 1))) {
            const hit = recordIfRepoFile(capture(em, 1));
            if (hit) {
              allClosureTargets.add(hit);
              resolvedAny = true;
            }
          }
        }
        const embeddedIdentRe = /\b([A-Za-z_$][\w$]*)\b/g;
        while ((em = embeddedIdentRe.exec(expr)) !== null) {
          if (pathBindings.has(capture(em, 1))) {
            const hit = recordIfRepoFile(pathBindings.get(capture(em, 1)));
            if (hit) {
              allClosureTargets.add(hit);
              resolvedAny = true;
            }
          }
        }
      }
      if (checkUnresolvedCodeArg && !resolvedAny) {
        // R3: an unresolved path-constructor call or template mentioning a code/script extension,
        // or a repo-looking code path literal that failed to resolve, forces RUN.
        if (lit !== null) {
          if (REPO_CODE_FILE_RE.test(lit) && (lit.includes("/") || lit.startsWith("."))) {
            underivable.push(`${filePath}:${startLine}:${callName}(unresolved-code-arg:${lit.slice(0, 32)})`);
          }
        } else if (
          (PATH_CONSTRUCTOR_RE.test(expr) && CODE_BEARING_EXT_RE.test(expr)) ||
          (expr.includes("`") && expr.includes("${") && CODE_BEARING_EXT_RE.test(expr)) ||
          (expr.includes("+") && CODE_BEARING_EXT_RE.test(expr))
        ) {
          underivable.push(`${filePath}:${startLine}:${callName}(unresolved-code-arg:${expr.slice(0, 32)})`);
        }
      }
      return resolvedAny;
    };

    /** @param {string} rawVec */
    const scanArgVectorR1AndR3 = (rawVec) => {
      if (!rawVec) return;
      const vecItems = splitTopLevelItems(rawVec, "[", "]");
      if (vecItems) {
        for (const el of vecItems) scanArgExprR1AndR3(el);
      } else {
        scanArgExprR1AndR3(rawVec, { checkUnresolvedCodeArg: false });
      }
    };

    if (callName === "fork" || callName === "Worker") {
      if (!resolveScriptArg(arg0)) {
        underivable.push(`${filePath}:${startLine}:${callName}(${arg0.slice(0, 40)})`);
      }
      if (callName === "fork" && arg1) scanArgVectorR1AndR3(arg1);
      continue;
    }

    if (callName === "exec" || callName === "execSync") {
      const lit = parsePlainStringLiteral(arg0);
      const firstWord = lit ? lit.trim().split(/\s+/)[0] : null;
      if (!lit || !firstWord || !KNOWN_EXTERNAL_BIN_SET.has(firstWord) || INLINE_REPO_REF_RE.test(lit)) {
        underivable.push(`${filePath}:${startLine}:${callName}(${arg0.slice(0, 40)})`);
      }
      continue;
    }

    // spawn / spawnSync / execFile / execFileSync(cmd, args)
    const cmdLit = parsePlainStringLiteral(arg0);
    const mustUnwrap = /^must\s*\(\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(arg0);
    const cmdIdent = mustUnwrap ? capture(mustUnwrap, 1) : arg0;

    // Case 1: Provably external OS/tool binary (literal or bound external-bin variable or default `"ps"` param)
    if (
      (cmdLit !== null && KNOWN_EXTERNAL_BIN_SET.has(cmdLit)) ||
      verifiedExtBins.has(cmdIdent) ||
      defaultExternalParams.has(cmdIdent)
    ) {
      // R1 + R3: even for external binaries, every statically resolvable repo path anywhere
      // in the argument vector is a target, and unresolved code-bearing path args force RUN.
      scanArgVectorR1AndR3(arg1);
      continue;
    }

    // Case 2: `sh` / `/bin/sh` / `bash` / `/bin/bash` — ONLY `["-c", "command -v <word>"]` is provably external
    if (cmdLit === "sh" || cmdLit === "/bin/sh" || cmdLit === "bash" || cmdLit === "/bin/bash") {
      if (!isSafeShCommandV(arg1)) {
        underivable.push(`${filePath}:${startLine}:${callName}(${cmdLit})`);
      }
      continue;
    }

    // Case 3: `python3` / `/usr/bin/python3` — requires static array with statically-resolved repo `.py` target
    if (cmdLit === "python3" || cmdLit === "/usr/bin/python3") {
      const items = splitTopLevelItems(arg1, "[", "]");
      const scriptArg = items?.[0];
      if (!items || scriptArg === undefined) {
        underivable.push(`${filePath}:${startLine}:${callName}(${cmdLit})`);
        continue;
      }
      const firstLit = parsePlainStringLiteral(scriptArg);
      if (firstLit === "--version" || firstLit === "-V") continue;
      if (firstLit === "-c" || firstLit === "-m" || !resolveScriptArg(scriptArg)) {
        underivable.push(`${filePath}:${startLine}:${callName}(${cmdLit}:${scriptArg.slice(0, 32)})`);
      }
      // R1 + R3: scan every later python3 argument as well.
      for (const later of items.slice(1)) scanArgExprR1AndR3(later);
      continue;
    }

    // Case 4: Node / tsx / ts-node (`process.execPath`, `"node"`, `"tsx"`, `"ts-node"`)
    if (arg0 === "process.execPath" || cmdLit === "node" || cmdLit === "tsx" || cmdLit === "ts-node") {
      const items = splitTopLevelItems(arg1, "[", "]");
      if (!items || items.length === 0) {
        underivable.push(`${filePath}:${startLine}:${callName}(${arg0})`);
        continue;
      }
      let idx = 0;
      let resolved = false;
      let failed = false;
      let failDetail = "";
      while (idx < items.length) {
        const el = (items[idx] ?? "").trim();
        if (!resolved) {
          if (el.startsWith("...")) {
            // R3 (Round-5): any spread before the script target can inject code-bearing
            // flags (`--import`, `--require`, `-e`) or a script path, so force RUN.
            failed = true;
            failDetail = el;
            break;
          }
          const elLit = parsePlainStringLiteral(el);
          if (elLit === "-v" || elLit === "--version") {
            resolved = true;
            idx += 1;
            continue;
          }
          // R3: Node loader flags (`--import`, `--loader`, `-r`, `--require`, both 2-arg and `=` forms)
          // are code-bearing: allow ONLY known safe non-repo loaders or statically resolved repo files.
          if (elLit === "--import" || elLit === "--loader" || elLit === "-r" || elLit === "--require") {
            const loaderArg = (items[idx + 1] ?? "").trim();
            const loaderLit = parsePlainStringLiteral(loaderArg);
            const loaderOk =
              (loaderLit !== null && KNOWN_SAFE_NODE_LOADERS.has(loaderLit)) ||
              Boolean(resolveScriptArg(loaderArg));
            if (!loaderOk) {
              failed = true;
              failDetail = `${elLit}:${loaderArg}`;
              break;
            }
            idx += 2;
            continue;
          }
          const loaderEqM = elLit ? /^(--import|--loader|--require|-r)=(.+)$/.exec(elLit) : null;
          if (loaderEqM) {
            const loaderVal = capture(loaderEqM, 2);
            const hit = KNOWN_SAFE_NODE_LOADERS.has(loaderVal) ? loaderVal : recordIfRepoFile(loaderVal);
            if (hit && !KNOWN_SAFE_NODE_LOADERS.has(loaderVal)) allClosureTargets.add(hit);
            if (!hit) {
              failed = true;
              failDetail = loaderEqM[0];
              break;
            }
            idx += 1;
            continue;
          }
          // R2: strict inline `-e`/`--eval`/`-p`/`--print` (2-arg and `=` forms).
          if (elLit === "-e" || elLit === "--eval" || elLit === "-p" || elLit === "--print") {
            const codeExpr = (items[idx + 1] ?? "").trim();
            if (isSafeInlineCode(codeExpr)) {
              resolved = true;
              idx += 2;
              continue;
            }
            failed = true;
            failDetail = `${elLit}:unsafe-inline-code`;
            break;
          }
          const evalEqM = elLit ? /^(--eval|--print)=(.*)$/s.exec(elLit) : null;
          if (evalEqM) {
            if (isSafeInlineCode(JSON.stringify(evalEqM[2]))) {
              resolved = true;
              idx += 1;
              continue;
            }
            failed = true;
            failDetail = `${evalEqM[1]}:unsafe-inline-code`;
            break;
          }
          if (elLit && elLit.startsWith("--")) {
            scanArgExprR1AndR3(el);
            idx += 1;
            continue;
          }
          // First positional script argument MUST statically resolve to a repo file (R3).
          if (resolveScriptArg(el)) {
            resolved = true;
            idx += 1;
            continue;
          }
          failed = true;
          failDetail = el;
          break;
        }
        // R1 + R3: keep scanning EVERY remaining argument after the script or inline code!
        const elLit = parsePlainStringLiteral(el);
        if (elLit === "--import" || elLit === "--loader" || elLit === "-r" || elLit === "--require") {
          const loaderArg = (items[idx + 1] ?? "").trim();
          const loaderLit = parsePlainStringLiteral(loaderArg);
          const loaderOk =
            (loaderLit !== null && KNOWN_SAFE_NODE_LOADERS.has(loaderLit)) ||
            Boolean(resolveScriptArg(loaderArg));
          if (!loaderOk) {
            failed = true;
            failDetail = `${elLit}:${loaderArg}`;
            break;
          }
          idx += 2;
          continue;
        }
        scanArgExprR1AndR3(el);
        idx += 1;
      }
      if (!resolved || failed) {
        underivable.push(`${filePath}:${startLine}:${callName}(${arg0}:${(failDetail || items[idx] || "").slice(0, 32)})`);
      }
      continue;
    }

    // Case 5: Everything else (`npm`, `npx`, `env`, dynamic command var/call) fails closed.
    underivable.push(`${filePath}:${startLine}:${callName}(${arg0.slice(0, 40)})`);
  }

  checkUnaccountedSpawnerModules();
  return { underivable, usedClosure };
}

const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const PYTHON_DYNAMIC_EXEC_RE = /\b(?:subprocess|os\.system|os\.popen|os\.exec\w*|os\.spawn\w*|importlib|__import__|eval|exec)\s*\(|\bimport\s+subprocess\b|\bfrom\s+subprocess\s+import\b/;
const SHELL_DYNAMIC_EXEC_RE = /(?:^|[;&|]\s*)(?:eval\b|exec\s+["']?\$|(?:\/(?:usr\/)?bin\/)?(?:ba)?sh\s+-[a-zA-Z]*c\b|(?:node|tsx|ts-node|python3?)\s+[^\n]*\$|["']?\$(?:\d+|@|\*|\{[^}]+\})["']?(?:\s|$))/m;

/**
 * Pure static subprocess-target deriver (workspaces-qfr4f R187 + R189 + R192 + R200 Round-5 + R204 F1).
 * Walks `startFile`, its static test-tree helper closure, AND recursively every derived
 * repo subprocess target (helpers/launchers) plus all of their first-party repo imports to a
 * fixed point. Every R1/R2/R3 rule applies uniformly inside derived helpers, launchers, and
 * their imported first-party modules: any argv- or env-derived value in a code-bearing spawn
 * position forces fail-closed RUN (no skip).
 *
 * Optional `derivedRootCache` (per-run `Map`, never global) memoizes independent derived-target
 * closures (`root !== normStart`) so repeated calls across 100+ slow tests do not re-analyze
 * shared entrypoints (e.g. `packages/daemon/src/index.ts`) redundantly.
 */
/**
 * Create an explicit, non-global analysis cache that can be shared across related
 * `selectGatePlan` and `deriveSubprocessTargetsForFile` calls (workspaces-qfr4f R206).
 *
 * Every cache entry is validated against exact source text and resolver identity (and
 * per-root derived closures validate every file in their closure), so sharing a cache
 * across audit calls with single-file overrides or mutated launchers never returns stale
 * results and never collapses distinct derived roots under one key.
 * @type {typeof import("./gate-selector-core.mjs").createGateAnalysisCache}
 */
export function createGateAnalysisCache() {
  return {
    derivedRootCache: new Map(),
    fileParseCache: new Map(),
    resolveCacheByFn: new WeakMap(),
  };
}

/**
 * Analysis cache built around a bare derived-root Map, so repeated calls with the same Map share it.
 * @type {WeakMap<Map<string, DerivedRootBatchResult>, GateAnalysisCache>}
 */
const analysisCacheByRootMap = new WeakMap();

/**
 * @param {Map<string, DerivedRootBatchResult> | GateAnalysisCache | null | undefined} cacheOrMap
 * @returns {GateAnalysisCache}
 */
function normalizeAnalysisCache(cacheOrMap) {
  if (cacheOrMap && typeof cacheOrMap === "object" && !(cacheOrMap instanceof Map) && cacheOrMap.derivedRootCache instanceof Map) {
    return cacheOrMap;
  }
  if (cacheOrMap instanceof Map) {
    let analysisCache = analysisCacheByRootMap.get(cacheOrMap);
    if (!analysisCache) {
      analysisCache = {
        derivedRootCache: cacheOrMap,
        fileParseCache: new Map(),
        resolveCacheByFn: new WeakMap(),
      };
      analysisCacheByRootMap.set(cacheOrMap, analysisCache);
    }
    return analysisCache;
  }
  return createGateAnalysisCache();
}

/**
 * @param {GateAnalysisCache} analysisCache
 * @param {GateImportResolver} resolveImport
 * @returns {Map<string, string | null>}
 */
function getResolverCache(analysisCache, resolveImport) {
  let map = analysisCache.resolveCacheByFn.get(resolveImport);
  if (!map) {
    map = new Map();
    analysisCache.resolveCacheByFn.set(resolveImport, map);
  }
  return map;
}

/**
 * @param {string} cur
 * @param {string} spec
 * @param {GateImportResolver} resolveImport
 * @param {Map<string, string | null>} resolveCache
 * @returns {string | null}
 */
function resolveImportCached(cur, spec, resolveImport, resolveCache) {
  const key = `${cur}\0${spec}`;
  const known = resolveCache.get(key);
  if (known !== undefined) return known;
  const raw = resolveImport(cur, spec);
  const norm = raw ? normalizeRelPath(raw) : null;
  resolveCache.set(key, norm);
  return norm;
}

/**
 * @param {string} cur
 * @param {string} rawSrc
 * @param {GateImportResolver} resolveImport
 * @param {GateAnalysisCache} analysisCache
 * @param {Map<string, string | null>} resolveCache
 * @returns {ParsedGateFile}
 */
function getOrParseFile(cur, rawSrc, resolveImport, analysisCache, resolveCache) {
  const cached = analysisCache.fileParseCache.get(cur);
  if (cached && cached.rawSrc === rawSrc && cached.resolveImport === resolveImport) {
    return cached;
  }
  const clean = stripComments(rawSrc);
  const vitestCalls = extractVitestLoaderCalls(rawSrc, clean);
  const indicators = classifyDynamicReachIndicators(rawSrc, clean, vitestCalls);
  const specs = extractImportSpecifiers(rawSrc, clean, vitestCalls);
  /** @type {{ spec: string, normTarget: string | null }[]} */
  const resolvedSpecs = [];
  /** @type {string[]} */
  const targets = [];
  let unresolvedLocalSpec = null;
  let unallowedExternalSpec = null;
  for (const spec of specs) {
    const normTarget = resolveImportCached(cur, spec, resolveImport, resolveCache);
    resolvedSpecs.push({ spec, normTarget });
    if (normTarget) {
      targets.push(normTarget);
    } else if (isLocalOrWorkspaceSpec(spec)) {
      if (unresolvedLocalSpec === null) unresolvedLocalSpec = spec;
    } else if (!isAllowedExternalImport(spec)) {
      if (unallowedExternalSpec === null) unallowedExternalSpec = spec;
    }
  }
  /** @type {ParsedGateFile} */
  const entry = {
    rawSrc,
    resolveImport,
    clean,
    hardInd: indicators.hard,
    subprocessInd: indicators.subprocess,
    namedImports: null,
    resolvedSpecs,
    targets,
    unresolvedLocalSpec,
    unallowedExternalSpec,
    standaloneEnv: null,
    standaloneEnvProbes: null,
    standaloneClassify: null,
  };
  analysisCache.fileParseCache.set(cur, entry);
  return entry;
}

/**
 * @param {readonly FileSourceProbe[]} probes
 * @param {GateFileSources} fileSources
 * @returns {boolean}
 */
function probesMatchFileSources(probes, fileSources) {
  for (const [p, expectedPresent] of probes) {
    const src = fileSources.get(p);
    const present = typeof src === "string" && src.length > 0;
    if (present !== expectedPresent) return false;
  }
  return true;
}

/** @type {typeof import("./gate-selector-core.mjs").deriveSubprocessTargetsForFile} */
export function deriveSubprocessTargetsForFile(startFile, fileSources, resolveImport, derivedRootCache = null) {
  const normStart = normalizeRelPath(startFile);
  const importedByStart = new Set([normStart]);
  /** @type {Set<string>} */
  const analyzed = new Set();
  /** @type {Map<string, FileStaticEnv>} */
  const envs = new Map();
  /** @type {Map<string, Map<string, NamedImport> | null>} */
  const importMapByFile = new Map();
  /** @type {Set<string>} */
  const allTargets = new Set();
  /** @type {string[]} */
  const underivable = [];
  const pendingRoots = [normStart];
  const analysisCache = normalizeAnalysisCache(derivedRootCache);
  const rootCache = derivedRootCache ? analysisCache.derivedRootCache : null;
  const resolveCache = getResolverCache(analysisCache, resolveImport);
  /** @type {GateImportResolver} */
  const cachedResolve = (from, spec) => resolveImportCached(from, spec, resolveImport, resolveCache);

  /**
   * @param {string} cur
   * @param {string} rawSrc
   */
  const getParsedFile = (cur, rawSrc) => {
    const entry = getOrParseFile(cur, rawSrc, resolveImport, analysisCache, resolveCache);
    if (entry.namedImports === null) {
      entry.namedImports = extractNamedImportMap(entry.clean, cur, cachedResolve);
    }
    return entry;
  };

  /**
   * @param {string} root
   * @param {boolean} isStartRoot
   * @returns {DerivedRootBatchResult}
   */
  const analyzeBatch = (root, isStartRoot) => {
    // Non-JS/TS derived subprocess targets (.py, .sh, etc.) are checked for dynamic exec.
    if (!isStartRoot && !JS_TS_EXT_RE.test(root)) {
      const rawSrc = fileSources.get(root);
      /** @type {string[]} */
      const localUnderivable = [];
      if (rawSrc === undefined) {
        localUnderivable.push(`${root}:unreadable-subprocess-target`);
      } else if (/\.py$/i.test(root)) {
        if (PYTHON_DYNAMIC_EXEC_RE.test(rawSrc)) {
          localUnderivable.push(`${root}:python-dynamic-exec`);
        }
      } else if (/\.sh$/i.test(root)) {
        if (SHELL_DYNAMIC_EXEC_RE.test(rawSrc)) {
          localUnderivable.push(`${root}:shell-dynamic-exec`);
        }
      }
      return {
        localTargets: [],
        localUnderivable,
        closureSources: [[root, rawSrc]],
        resolveImport,
      };
    }

    /** @type {string[]} */
    const batchOrder = [];
    const batchVisited = new Set([root]);
    const bfsQueue = [root];
    /** @type {Map<string, FileStaticEnv>} */
    const localEnvs = isStartRoot ? envs : new Map();
    /** @type {Map<string, Map<string, NamedImport> | null>} */
    const localImportMap = isStartRoot ? importMapByFile : new Map();
    /** @type {string[]} */
    const localUnderivable = [];
    /** @type {[string, string | undefined][]} */
    const closureSources = [];
    /** @type {FileSourceProbe[]} */
    const batchProbes = [];

    for (let cur = bfsQueue.shift(); cur !== undefined; cur = bfsQueue.shift()) {
      batchOrder.push(cur);
      const rawSrc = fileSources.get(cur);
      closureSources.push([cur, rawSrc]);
      if (rawSrc === undefined) {
        if (!isStartRoot || cur !== normStart) localUnderivable.push(`${cur}:unreadable-subprocess-target`);
        continue;
      }
      const parsed = getParsedFile(cur, rawSrc);
      if (parsed.hardInd) localUnderivable.push(`${cur}:${parsed.hardInd}`);
      localImportMap.set(cur, parsed.namedImports);
      for (const { spec, normTarget } of parsed.resolvedSpecs) {
        if (normTarget) {
          // R204 F1: from any derived subprocess target (`!isStartRoot`), follow EVERY
          // resolved first-party repo import (including sibling `packages/*/src/` helpers) so
          // R1/R2/R3 apply recursively across the target's full first-party import closure.
          const followImport = isStartRoot ? isTestTreeFile(normTarget) : true;
          if (followImport && !batchVisited.has(normTarget)) {
            batchVisited.add(normTarget);
            if (isStartRoot) importedByStart.add(normTarget);
            bfsQueue.push(normTarget);
          }
        } else if (
          !isLocalOrWorkspaceSpec(spec) &&
          !DERIVER_KNOWN_NON_SPAWNER_EXTERNALS.has(spec) &&
          !DERIVER_ACCOUNTED_SPAWNER_EXTERNALS.has(spec)
        ) {
          // Class-level fail-closed rule (workspaces-qfr4f R189): any external module outside
          // the explicit non-spawner allowlist and accounted child_process/worker_threads
          // imports (e.g. execa, cross-spawn, node:cluster, node:module, esbuild, or any
          // unvetted third-party package) forces fail-closed RUN.
          localUnderivable.push(`${cur}:unproven-external-module(${spec})`);
        }
      }
    }

    // Analyze helpers before dependents (reverse BFS order + 2-pass fixed point for cross-helper imports).
    const revOrder = [...batchOrder].reverse();
    /** @type {ReadonlyMap<string, string>} */
    const emptyMap = new Map();
    for (let pass = 0; pass < 2; pass += 1) {
      for (const f of revOrder) {
        const src = fileSources.get(f) ?? "";
        /** @type {Map<string, string>} */
        const importedPaths = new Map();
        /** @type {Map<string, string>} */
        const importedExts = new Map();
        const impMap = localImportMap.get(f);
        if (impMap) {
          for (const [localName, ref] of impMap.entries()) {
            const srcEnv = localEnvs.get(ref.file);
            if (!srcEnv) continue;
            const boundPath = srcEnv.pathBindings.get(ref.exported);
            if (boundPath !== undefined) {
              importedPaths.set(localName, boundPath);
            }
            const boundBin = srcEnv.extBinBindings.get(ref.exported);
            if (boundBin !== undefined) {
              importedExts.set(localName, boundBin);
            }
          }
        }
        const parsed = analysisCache.fileParseCache.get(f);
        const preClean = parsed && parsed.rawSrc === src ? parsed.clean : undefined;
        if (importedPaths.size === 0 && importedExts.size === 0) {
          if (parsed && parsed.rawSrc === src && parsed.resolveImport === resolveImport) {
            if (
              !parsed.standaloneEnv ||
              !parsed.standaloneEnvProbes ||
              !probesMatchFileSources(parsed.standaloneEnvProbes, fileSources)
            ) {
              /** @type {FileSourceProbe[]} */
              const probes = [];
              const trackedSources = {
                /** @param {string} p */
                get(p) {
                  const val = fileSources.get(p);
                  probes.push([p, typeof val === "string" && val.length > 0]);
                  return val;
                },
              };
              parsed.standaloneEnv = extractFileStaticEnv(f, src, emptyMap, emptyMap, trackedSources, cachedResolve, preClean);
              parsed.standaloneEnvProbes = probes;
              parsed.standaloneClassify = null;
            }
            if (pass === 1 && parsed.standaloneEnvProbes.length > 0) {
              for (const probe of parsed.standaloneEnvProbes) batchProbes.push(probe);
            }
            localEnvs.set(f, parsed.standaloneEnv);
            continue;
          }
        }
        const trackedSources = pass === 1
          ? {
              /** @param {string} p */
              get(p) {
                const val = fileSources.get(p);
                batchProbes.push([p, typeof val === "string" && val.length > 0]);
                return val;
              },
            }
          : fileSources;
        localEnvs.set(f, extractFileStaticEnv(f, src, importedPaths, importedExts, trackedSources, cachedResolve, preClean));
      }
    }

    /** @type {Set<string>} */
    const localTargets = new Set();
    for (const f of batchOrder) {
      const env = localEnvs.get(f);
      if (!env) continue;
      for (const t of env.derivedTargets) {
        if (!batchVisited.has(t)) localTargets.add(t);
      }
    }

    for (const f of batchOrder) {
      const env = localEnvs.get(f);
      if (!env) continue;
      const parsed = analysisCache.fileParseCache.get(f);
      if (parsed && env === parsed.standaloneEnv && parsed.standaloneClassify) {
        for (const t of parsed.standaloneClassify.addedTargets) localTargets.add(t);
        for (const u of parsed.standaloneClassify.underivable) localUnderivable.push(u);
        continue;
      }
      /** @type {Set<string>} */
      const addedTargets = new Set();
      const res = classifySpawnCallsInFile(f, root, env, localEnvs, addedTargets);
      for (const t of addedTargets) localTargets.add(t);
      for (const u of res.underivable) localUnderivable.push(u);
      if (parsed && env === parsed.standaloneEnv && !res.usedClosure) {
        parsed.standaloneClassify = { addedTargets: [...addedTargets], underivable: res.underivable };
      }
    }

    return {
      localTargets: [...localTargets].filter((t) => !batchVisited.has(t)),
      localUnderivable,
      closureSources,
      batchProbes,
      resolveImport,
    };
  };

  for (let root = pendingRoots.shift(); root !== undefined; root = pendingRoots.shift()) {
    if (analyzed.has(root)) continue;
    analyzed.add(root);

    const isStartRoot = root === normStart;
    let batchResult;
    const cachedBatch = !isStartRoot && rootCache ? rootCache.get(root) : undefined;
    if (
      cachedBatch &&
      cachedBatch.resolveImport === resolveImport &&
      cachedBatch.closureSources.every(([f, expectedSrc]) => fileSources.get(f) === expectedSrc) &&
      (!cachedBatch.batchProbes || probesMatchFileSources(cachedBatch.batchProbes, fileSources))
    ) {
      batchResult = cachedBatch;
    } else {
      batchResult = analyzeBatch(root, isStartRoot);
      if (!isStartRoot && rootCache) {
        rootCache.set(root, batchResult);
      }
    }

    for (const t of batchResult.localTargets) {
      if (!importedByStart.has(t)) allTargets.add(t);
    }
    for (const u of batchResult.localUnderivable) {
      underivable.push(u);
    }

    // Round-5 Rule 1 + R204 F1: recursively enqueue every newly derived subprocess target so
    // R1/R2/R3 apply inside launchers, helpers, and their first-party imports at every depth.
    for (const t of allTargets) {
      if (!analyzed.has(t)) pendingRoots.push(t);
    }
  }

  return {
    targets: [...allTargets].filter((t) => !importedByStart.has(t)).sort(),
    underivable: [...new Set(underivable)].sort(),
  };
}

/**
 * @param {ReadonlySet<string>} changedSet
 * @param {GateFileSources} fileSources
 * @param {GateImportResolver} resolveImport
 * @param {GateAnalysisCache | null} [injectedCache]
 * @returns {(startFile: string) => { kind: "import-graph" | "uncertain-dynamic-reach", detail: string } | null}
 */
function makeReachAnalyzer(changedSet, fileSources, resolveImport, injectedCache = null) {
  const analysisCache = injectedCache ? normalizeAnalysisCache(injectedCache) : createGateAnalysisCache();
  const resolveCache = getResolverCache(analysisCache, resolveImport);
  // Separate memos so a declared test's discharged subprocess/external closure NEVER
  // pollutes strict fail-closed analysis for an undeclared slow test, and stay local to
  // each selectGatePlan call because they depend on `changedSet`.
  /** @type {Set<string>} */
  const strictCleanMemo = new Set();
  /** @type {Set<string>} */
  const declaredCleanMemo = new Set();

  /** @param {string} file */
  const inspectFile = (file) => {
    const src = fileSources.get(file);
    if (!src) {
      return {
        targets: [],
        unresolvedLocalSpec: null,
        unallowedExternalSpec: null,
        subprocessIndicator: null,
        hardIndicator: null,
      };
    }
    const parsed = getOrParseFile(file, src, resolveImport, analysisCache, resolveCache);
    return {
      targets: parsed.targets,
      unresolvedLocalSpec: parsed.unresolvedLocalSpec,
      unallowedExternalSpec: parsed.unallowedExternalSpec,
      subprocessIndicator: parsed.subprocessInd,
      hardIndicator: parsed.hardInd,
    };
  };

  return (startFile) => {
    const startSrc = fileSources.get(startFile) ?? "";
    const decl = parseSubprocessTargetDeclaration(startSrc);
    if (decl.present && !decl.valid) {
      return {
        kind: "uncertain-dynamic-reach",
        detail: `invalid-subprocess-declaration:${startFile}:${decl.error}`,
      };
    }
    const hasValidDecl = decl.present && decl.valid;
    const cleanMemo = hasValidDecl ? declaredCleanMemo : strictCleanMemo;

    const visited = new Set([startFile]);
    const queue = [startFile];
    let uncertain = null;

    if (hasValidDecl) {
      /** @type {Set<string>} */
      const resolvedDeclared = new Set();
      for (const declaredTarget of decl.targets) {
        const resolved = resolveDeclaredTarget(startFile, declaredTarget, fileSources, resolveImport);
        if (!resolved) {
          return {
            kind: "uncertain-dynamic-reach",
            detail: `unresolved-subprocess-target:${startFile}:${declaredTarget}`,
          };
        }
        resolvedDeclared.add(resolved);
        if (changedSet.has(resolved)) {
          return { kind: "import-graph", detail: resolved };
        }
        if (!cleanMemo.has(resolved) && !visited.has(resolved)) {
          visited.add(resolved);
          queue.push(resolved);
        }
      }
      // Static derivation enforcement (workspaces-qfr4f R187): a declaration may only skip a
      // file when every spawn target in its test/helper closure is statically derivable AND
      // covered by the declaration. Otherwise fail closed (RUN).
      const derived = deriveSubprocessTargetsForFile(startFile, fileSources, resolveImport, analysisCache);
      if (derived.underivable.length > 0) {
        return {
          kind: "uncertain-dynamic-reach",
          detail: `underivable-subprocess-target:${derived.underivable[0]}`,
        };
      }
      const missingDerived = derived.targets.filter((t) => !resolvedDeclared.has(t));
      if (missingDerived.length > 0) {
        return {
          kind: "uncertain-dynamic-reach",
          detail: `incomplete-subprocess-declaration:${startFile}:missing=${missingDerived.join(",")}`,
        };
      }
    } else if (cleanMemo.has(startFile)) {
      return null;
    }

    for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
      const info = inspectFile(current);
      if (uncertain === null) {
        if (info.hardIndicator) {
          uncertain = `${info.hardIndicator}:${current}`;
        } else if (info.unresolvedLocalSpec) {
          uncertain = `unresolved-import:${current}:${info.unresolvedLocalSpec}`;
        } else if (!hasValidDecl) {
          if (info.subprocessIndicator) {
            uncertain = `${info.subprocessIndicator}:${current}`;
          } else if (info.unallowedExternalSpec) {
            uncertain = `unallowed-external-import:${current}:${info.unallowedExternalSpec}`;
          }
        }
      }
      for (const target of info.targets) {
        if (changedSet.has(target)) {
          return { kind: "import-graph", detail: target };
        }
        if (cleanMemo.has(target) || visited.has(target)) continue;
        visited.add(target);
        queue.push(target);
      }
    }

    if (uncertain !== null) {
      return { kind: "uncertain-dynamic-reach", detail: uncertain };
    }
    for (const node of visited) cleanMemo.add(node);
    return null;
  };
}

/**
 * @param {string} source
 * @param {readonly { ident: string, re: RegExp }[]} identifierMatchers
 * @returns {string | null}
 */
function findIdentifierMatch(source, identifierMatchers) {
  for (const { ident, re } of identifierMatchers) {
    if (re.test(source)) return ident;
  }
  return null;
}

/**
 * @param {GatePackage} pkg
 * @param {string} repoRelPath
 * @returns {string}
 */
function packageRelPath(pkg, repoRelPath) {
  const prefix = `packages/${pkg}/`;
  return repoRelPath.startsWith(prefix) ? repoRelPath.slice(prefix.length) : repoRelPath;
}

/**
 * @param {GatePackageTests | null | undefined} packageTests
 * @param {string} fallbackReason
 * @returns {Record<GatePackage, GatePackagePlan>}
 */
function buildFullFallbackPackages(packageTests, fallbackReason) {
  /**
   * @param {GatePackage} pkg
   * @returns {GatePackagePlan}
   */
  const planPackage = (pkg) => {
    const files = [...new Set((packageTests?.[pkg] ?? []).map(normalizeRelPath))].sort();
    let censusCount = 0;
    let fastCount = 0;
    let slowTotal = 0;
    /** @type {GateSlowTest[]} */
    const selectedSlow = [];
    for (const file of files) {
      if (isCensusTestFile(file)) {
        censusCount += 1;
        continue;
      }
      if (!isSlowTestFile(file)) {
        fastCount += 1;
        continue;
      }
      slowTotal += 1;
      selectedSlow.push({
        file,
        pkgRel: packageRelPath(pkg, file),
        reason: `full-suite-fallback: ${fallbackReason}`,
      });
    }
    return {
      total: files.length,
      censusCount,
      fastCount,
      slowTotal,
      selectedSlow,
      excludedSlow: [],
    };
  };
  return { daemon: planPackage("daemon"), cli: planPackage("cli"), tui: planPackage("tui") };
}

/**
 * Pure gate-selection planner (workspaces-qlw7 Parts 2 & 3).
 * Any selector error (throwing resolveImport/fileSources, malformed diffText/inputs)
 * falls back cleanly to a full-suite plan with zero excluded slow files.
 * @type {typeof import("./gate-selector-core.mjs").selectGatePlan}
 */
export function selectGatePlan({
  baseRef,
  headRef,
  changedFiles,
  diffText,
  packageTests,
  fileSources,
  resolveImport,
  nightlyEntries,
  nowMs,
  maxNightlyAgeMs = MAX_NIGHTLY_AGE_MS,
  binEntryFiles = [],
  analysisCache = null,
}) {
  /** @type {string[]} */
  let normChanged = [];
  /** @type {SharedArteryHit[]} */
  let arteryHits = [];
  /** @type {NightlyEvaluation | undefined} */
  let nightly;
  /** @type {string[]} */
  let changedIdentifiers = [];
  /** @type {string[]} */
  const fallbackReasons = [];

  try {
    if (!Array.isArray(changedFiles)) {
      throw new TypeError("changedFiles must be an array");
    }
    normChanged = [...new Set(changedFiles.map(normalizeRelPath))].sort();
    const changedSet = new Set(normChanged);
    arteryHits = matchSharedArteries(normChanged, { extraEntryFiles: binEntryFiles });
    nightly = evaluateNightlyReports(nightlyEntries ?? [], nowMs, maxNightlyAgeMs);
    if (diffText !== undefined && diffText !== null && typeof diffText !== "string") {
      throw new TypeError("diffText must be a string");
    }
    changedIdentifiers = extractChangedIdentifiers(diffText ?? "");

    if (normChanged.length === 0) {
      fallbackReasons.push("no changed files detected between base and HEAD (fail-closed to full suite)");
    }
    if (arteryHits.length > 0) {
      const summary = arteryHits.map((h) => `${h.file} [${h.arteryId}]`).join(", ");
      fallbackReasons.push(`shared artery touched: ${summary}`);
    }
    if (!nightly.ok) {
      fallbackReasons.push(nightly.reason);
    }

    const [firstReason] = fallbackReasons;
    if (firstReason !== undefined) {
      return {
        mode: "full",
        baseRef,
        headRef,
        changedFiles: normChanged,
        changedIdentifiers,
        arteryHits,
        nightly,
        fallbackReasons,
        packages: buildFullFallbackPackages(packageTests, firstReason),
      };
    }

    const analyzeReach = makeReachAnalyzer(changedSet, fileSources, resolveImport, analysisCache);
    const identifierMatchers = changedIdentifiers.map((ident) => ({
      ident,
      re: ident.startsWith("/") ? new RegExp(escapeRegExp(ident)) : new RegExp(`\\b${escapeRegExp(ident)}\\b`),
    }));

    const nightlyReason = nightly.reason;
    /**
     * @param {GatePackage} pkg
     * @returns {GatePackagePlan}
     */
    const planPackage = (pkg) => {
      const files = [...new Set((packageTests?.[pkg] ?? []).map(normalizeRelPath))].sort();
      let censusCount = 0;
      let fastCount = 0;
      let slowTotal = 0;
      /** @type {GateSlowTest[]} */
      const selectedSlow = [];
      /** @type {GateSlowTest[]} */
      const excludedSlow = [];

      for (const file of files) {
        if (isCensusTestFile(file)) {
          censusCount += 1;
          continue;
        }
        if (!isSlowTestFile(file)) {
          fastCount += 1;
          continue;
        }
        slowTotal += 1;
        const pkgRel = packageRelPath(pkg, file);

        if (changedSet.has(file)) {
          selectedSlow.push({ file, pkgRel, reason: "changed-file" });
          continue;
        }

        const reach = analyzeReach(file);
        if (reach && reach.kind === "import-graph") {
          selectedSlow.push({ file, pkgRel, reason: `import-graph:${reach.detail}` });
          continue;
        }

        const source = fileSources.get(file) ?? "";
        const identHit = findIdentifierMatch(source, identifierMatchers);
        if (identHit) {
          selectedSlow.push({ file, pkgRel, reason: `identifier-grep:${identHit}` });
          continue;
        }

        if (reach && reach.kind === "uncertain-dynamic-reach") {
          selectedSlow.push({ file, pkgRel, reason: `uncertain-dynamic-reach:${reach.detail}` });
          continue;
        }

        excludedSlow.push({
          file,
          pkgRel,
          reason: `does not reach diff via static import graph or changed identifiers (${nightlyReason})`,
        });
      }

      return {
        total: files.length,
        censusCount,
        fastCount,
        slowTotal,
        selectedSlow,
        excludedSlow,
      };
    };

    return {
      mode: "reach-only",
      baseRef,
      headRef,
      changedFiles: normChanged,
      changedIdentifiers,
      arteryHits,
      nightly,
      fallbackReasons,
      packages: { daemon: planPackage("daemon"), cli: planPackage("cli"), tui: planPackage("tui") },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = `selector error: ${message}`;
    const reasons = [...fallbackReasons, reason];
    const safeNightly = nightly ?? {
      ok: false,
      status: "MISSING",
      filename: null,
      verdict: null,
      endedAt: null,
      ageHours: null,
      reason: "nightly not evaluated due to selector error",
    };
    return {
      mode: "full",
      baseRef,
      headRef,
      changedFiles: normChanged,
      changedIdentifiers,
      arteryHits,
      nightly: safeNightly,
      fallbackReasons: reasons,
      packages: buildFullFallbackPackages(packageTests, reason),
    };
  }
}

/**
 * Build the vitest CLI argv for one package suite.
 * @type {typeof import("./gate-selector-core.mjs").buildVitestArgs}
 */
export function buildVitestArgs(workers, excludedPkgRels) {
  const args = ["vitest", "run", `--maxWorkers=${workers}`];
  for (const rel of excludedPkgRels) {
    args.push("--exclude", rel);
  }
  return args;
}

/**
 * Pure mode-resolution policy shared by run-merge-gate.sh and merge-gate-graph.mjs (workspaces-w0jx7).
 * Validates MERGE_GATE_REACH_ONLY before CLI flag overrides so invalid env values always fail closed (exit 2).
 * @type {typeof import("./gate-selector-core.mjs").resolveGateMode}
 */
export function resolveGateMode({ envReachOnly, sawFull = false, sawReachOnly = false } = {}) {
  let full = false;
  if (envReachOnly !== undefined && envReachOnly !== "") {
    if (envReachOnly === "0") full = true;
    else if (envReachOnly === "1") full = false;
    else return { ok: false, error: `MERGE_GATE_REACH_ONLY must be 0 or 1, got ${envReachOnly}` };
  }
  if (sawFull && sawReachOnly) {
    return { ok: false, error: "cannot pass both --reach-only and --full" };
  }
  if (sawFull) full = true;
  if (sawReachOnly) full = false;
  return { ok: true, full };
}

/**
 * Construct a canonical full-suite SelectionPlan with the exact same schema as selectGatePlan().
 * Used for explicit --full runs and fail-closed selector fallbacks.
 * @type {typeof import("./gate-selector-core.mjs").makeFullSelectionPlan}
 */
export function makeFullSelectionPlan({
  headRef = null,
  baseRef = null,
  reason = "full suite",
  packageTests = null,
} = {}) {
  const normalizedHead = typeof headRef === "string" && SHA40_RE.test(headRef) ? headRef : null;
  const normalizedBase = typeof baseRef === "string" && baseRef.length > 0 ? baseRef : null;
  const normalizedReason = typeof reason === "string" && reason.length > 0 ? reason : "full suite";
  return {
    mode: "full",
    baseRef: normalizedBase,
    headRef: normalizedHead,
    changedFiles: [],
    changedIdentifiers: [],
    arteryHits: [],
    nightly: {
      ok: false,
      status: "SKIPPED",
      filename: null,
      verdict: null,
      endedAt: null,
      ageHours: null,
      reason: normalizedReason,
    },
    fallbackReasons: [normalizedReason],
    packages: buildFullFallbackPackages(packageTests, normalizedReason),
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/**
 * Pure contract check for gate-selection.json (workspaces-w0jx7). Returns only the parts it has verified, because the
 * plan is JSON from disk.
 * Fail-closed HEAD-pinning invariant: when mode === "reach-only", BOTH expectedHead AND
 * plan.headRef MUST be valid 40-hex SHAs and strictly equal; empty/missing HEAD fails closed.
 * @param {unknown} plan
 * @param {string | null | undefined} expectedHead
 * @returns {{ ok: true, mode: "full" | "reach-only", excludedPkgRels: Record<GatePackage, string[]>, fallbackReasons: unknown } | GateRefusal}
 */
function checkSelectionPlan(plan, expectedHead) {
  if (!isRecord(plan) || Array.isArray(plan)) {
    return { ok: false, code: "INVALID_SHAPE", error: "invalid gate-selection.json shape" };
  }
  const mode = plan["mode"];
  if (mode !== "full" && mode !== "reach-only") {
    return { ok: false, code: "INVALID_SHAPE", error: `invalid gate-selection.json mode: ${String(mode)}` };
  }
  const packages = plan["packages"];
  if (!isRecord(packages) || Array.isArray(packages)) {
    return { ok: false, code: "INVALID_SHAPE", error: "missing packages in gate-selection.json" };
  }
  if (mode === "reach-only") {
    const headRef = plan["headRef"];
    const validExpected = typeof expectedHead === "string" && SHA40_RE.test(expectedHead);
    const validPlanHead = typeof headRef === "string" && SHA40_RE.test(headRef);
    if (!validExpected || !validPlanHead || headRef !== expectedHead) {
      return {
        ok: false,
        code: "HEAD_DRIFT",
        error: `HEAD_DRIFT:${validPlanHead ? headRef : "missing"}!=${validExpected ? expectedHead : "missing"}`,
      };
    }
  }
  /** @type {Record<GatePackage, string[]>} */
  const excludedPkgRels = { daemon: [], cli: [], tui: [] };
  for (const pkg of GATE_PACKAGES) {
    const pkgPlan = packages[pkg];
    if (!isRecord(pkgPlan) || !Array.isArray(pkgPlan["excludedSlow"])) {
      return {
        ok: false,
        code: "INVALID_SHAPE",
        error: `missing packages.${pkg}.excludedSlow in gate-selection.json`,
      };
    }
    /** @type {readonly unknown[]} */
    const excludedSlow = pkgPlan["excludedSlow"];
    for (const item of excludedSlow) {
      const pkgRel = isRecord(item) ? item["pkgRel"] : undefined;
      if (typeof pkgRel !== "string" || pkgRel.length === 0) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `invalid excludedSlow item in packages.${pkg}`,
        };
      }
      excludedPkgRels[pkg].push(pkgRel);
    }
  }
  return { ok: true, mode, excludedPkgRels, fallbackReasons: plan["fallbackReasons"] };
}

/**
 * Pure contract validator for gate-selection.json (workspaces-w0jx7); see checkSelectionPlan for the rules.
 * @type {typeof import("./gate-selector-core.mjs").validateSelectionPlan}
 */
export function validateSelectionPlan(plan, expectedHead) {
  const checked = checkSelectionPlan(plan, expectedHead);
  return checked.ok ? { ok: true, plan } : checked;
}

/**
 * @param {string} value
 * @returns {string}
 */
function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Pure helper that validates a selection plan against expectedHead and appends
 * `--exclude '<pkgRel>'` flags to a package's vitest command when mode === "reach-only".
 * @type {typeof import("./gate-selector-core.mjs").appendExcludedFlagsToCommand}
 */
export function appendExcludedFlagsToCommand(baseCmd, plan, pkg, expectedHead) {
  const gatePackage = GATE_PACKAGES.find((known) => known === pkg);
  if (gatePackage === undefined) {
    return { ok: false, code: "INVALID_SHAPE", error: `unknown gate package: ${String(pkg)}` };
  }
  const checked = checkSelectionPlan(plan, expectedHead);
  if (!checked.ok) return checked;
  const excluded = checked.mode === "reach-only" ? checked.excludedPkgRels[gatePackage] : [];
  let command = String(baseCmd);
  for (const pkgRel of excluded) {
    command += ` --exclude ${shellSingleQuote(pkgRel)}`;
  }
  return { ok: true, command };
}

/**
 * Pure gate-mode summary shared by run-merge-gate.sh (`gate-mode: ...`) and
 * merge-gate-graph.mjs (`graph-gate ... exit=...`). Validates headRef and
 * excludedSlow shapes via validateSelectionPlan so corrupt/drifted plans never
 * report mode=reach-only.
 * @type {typeof import("./gate-selector-core.mjs").summarizeSelectionPlan}
 */
export function summarizeSelectionPlan(
  plan,
  { requestedFull = false, expectedHead = null, missing = false, unreadable = false } = {},
) {
  const zeroCounts = { daemon: 0, cli: 0, tui: 0 };
  if (requestedFull) {
    const reason = "explicit --full / MERGE_GATE_REACH_ONLY=0";
    return {
      mode: "full",
      excludedCounts: zeroCounts,
      excludedTotal: 0,
      reason,
      label: `mode=full (${reason})`,
      gateModeLine: `gate-mode: full (${reason}; excluded 0 slow files)`,
    };
  }
  if (missing) {
    const reason = "no gate-selection.json";
    return {
      mode: "unselected",
      excludedCounts: zeroCounts,
      excludedTotal: 0,
      reason,
      label: `mode=unselected (${reason})`,
      gateModeLine: `gate-mode: unselected (${reason}; excluded 0 slow files)`,
    };
  }
  if (unreadable) {
    const reason = "unreadable gate-selection.json";
    return {
      mode: "full",
      excludedCounts: zeroCounts,
      excludedTotal: 0,
      reason,
      label: `mode=full (${reason})`,
      gateModeLine: `gate-mode: full (${reason}; excluded 0 slow files)`,
    };
  }
  const checked = checkSelectionPlan(plan, expectedHead);
  if (!checked.ok) {
    const reason = checked.code === "HEAD_DRIFT"
      ? "stale gate-selection.json headRef mismatch"
      : "invalid gate-selection.json";
    return {
      mode: "full",
      excludedCounts: zeroCounts,
      excludedTotal: 0,
      reason,
      label: `mode=full (${reason})`,
      gateModeLine: `gate-mode: full (${reason}; excluded 0 slow files)`,
    };
  }
  if (checked.mode === "reach-only") {
    const excludedCounts = {
      daemon: checked.excludedPkgRels.daemon.length,
      cli: checked.excludedPkgRels.cli.length,
      tui: checked.excludedPkgRels.tui.length,
    };
    const excludedTotal = excludedCounts.daemon + excludedCounts.cli + excludedCounts.tui;
    const detail = `excluded ${excludedTotal} slow files: daemon=${excludedCounts.daemon} cli=${excludedCounts.cli} tui=${excludedCounts.tui}`;
    return {
      mode: "reach-only",
      excludedCounts,
      excludedTotal,
      reason: null,
      label: `mode=reach-only (${detail})`,
      gateModeLine: `gate-mode: reach-only (${detail})`,
    };
  }
  /** @type {readonly unknown[]} */
  const fallbackReasons = Array.isArray(checked.fallbackReasons) ? checked.fallbackReasons : [];
  const reason = fallbackReasons.length > 0 ? String(fallbackReasons[0]) : "full suite";
  return {
    mode: "full",
    excludedCounts: zeroCounts,
    excludedTotal: 0,
    reason,
    label: `mode=full (${reason})`,
    gateModeLine: `gate-mode: full (${reason}; excluded 0 slow files)`,
  };
}

/**
 * Human-readable selection report printed by run-merge-gate.sh when reach-only is active.
 * @type {typeof import("./gate-selector-core.mjs").formatSelectionReport}
 */
export function formatSelectionReport(plan) {
  const lines = [
    `gate-selector: mode=${plan.mode} base=${plan.baseRef} head=${plan.headRef} changed=${plan.changedFiles.length}`,
    `gate-selector: ${plan.nightly.reason}`,
  ];
  if (plan.fallbackReasons.length > 0) {
    for (const reason of plan.fallbackReasons) {
      lines.push(`gate-selector: fallback: ${reason}`);
    }
    lines.push("gate-selector: NOT RUN: 0 slow files (full suite selected)");
    return lines.join("\n") + "\n";
  }

  lines.push(
    "gate-selector: always kept: build, lint (all tsc + check-daemon-test-types + eslint), test:repo, all *census*.test.ts, all fast unit tests",
  );
  for (const pkg of GATE_PACKAGES) {
    const p = plan.packages[pkg];
    lines.push(
      `gate-selector: [${pkg}] total=${p.total} census=${p.censusCount} fast=${p.fastCount} slow=${p.selectedSlow.length}/${p.slowTotal} excluded=${p.excludedSlow.length}`,
    );
    for (const item of p.selectedSlow) {
      lines.push(`  SELECTED slow [${pkg}]: ${item.pkgRel} (${item.reason})`);
    }
    for (const item of p.excludedSlow) {
      lines.push(`  NOT RUN [${pkg}]: ${item.pkgRel} (${item.reason})`);
    }
  }
  return lines.join("\n") + "\n";
}
