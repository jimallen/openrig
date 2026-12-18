// Pure domain core for the workspaces-qlw7 merge-gate selector (Parts 2 & 3).
// Holds the shared-artery policy, nightly report freshness/verdict policy (matching
// verify-ops's installed nightly-gate.sh format), slow-test classification (census
// files always win), import-graph + changed-identifier reachability, and report
// formatting. Zero FS/process/git I/O — adapters live in scripts/gate-selector.mjs.

export const MAX_NIGHTLY_AGE_MS = 26 * 60 * 60 * 1000;
export const NIGHTLY_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})(?:-dryrun)?\.md$/;
export const SHA40_RE = /^[0-9a-f]{40}$/;
export const GATE_PACKAGES = Object.freeze(["daemon", "cli", "tui"]);

const VERDICT_LINE_RE = /^- \*\*Verdict:\s*(.+?)\*\*\s*$/m;
const TIMING_LINE_RE =
  /^- Started\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z,\s*ended\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z),\s*wall\s+/m;
const SHA_LINE_RE = /^- release-7:\s*`([0-9a-f]{40})`\s*$/m;

/**
 * Authoritative shared-artery list (workspaces-qlw7 part 3; pinned by
 * scripts/gate-selector.test.mjs). Any diff touching one of these falls back
 * to the full suite.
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
 */
export function extractPackageBinSources(pkgDirName, pkgJson) {
  if (!pkgJson || typeof pkgJson !== "object" || !pkgJson.bin) return [];
  const rawTargets = typeof pkgJson.bin === "string"
    ? [pkgJson.bin]
    : typeof pkgJson.bin === "object"
      ? Object.values(pkgJson.bin).filter((v) => typeof v === "string")
      : [];
  const sources = [];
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

export function normalizeRelPath(filePath) {
  return String(filePath).replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Return every changed file that hits a shared artery (static rules + dynamic package.json bin entries). */
export function matchSharedArteries(changedFiles, { extraEntryFiles = [] } = {}) {
  const extraEntrySet = new Set(extraEntryFiles.map(normalizeRelPath));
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
 */
export function parseNightlyReport(filename, content) {
  const nameMatch = NIGHTLY_FILENAME_RE.exec(filename);
  if (!nameMatch) {
    return { ok: false, filename, reason: `filename does not match nightly pattern: ${filename}` };
  }
  const datePrefix = nameMatch[1];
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
  const endedAt = timingMatch[1];
  const endedAtMs = Date.parse(endedAt);
  if (!Number.isFinite(endedAtMs)) {
    return { ok: false, filename, datePrefix, isDryRun, reason: `${filename}: invalid ended timestamp ${endedAt}` };
  }
  return {
    ok: true,
    filename,
    datePrefix,
    isDryRun,
    verdict: verdictMatch[1].trim(),
    endedAt,
    endedAtMs,
    sha: shaMatch ? shaMatch[1] : null,
  };
}

/**
 * Evaluate all nightly markdown entries and judge whether the latest nightly is
 * GREEN and <= 26 h old. Fails closed on missing, unparseable, RED, or stale reports.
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

  onLatestDate.sort((a, b) => {
    if (b.endedAtMs !== a.endedAtMs) return b.endedAtMs - a.endedAtMs;
    if (a.isDryRun !== b.isDryRun) return a.isDryRun ? 1 : -1;
    return b.filename.localeCompare(a.filename);
  });
  const latest = onLatestDate[0];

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

/** Matches any `*census*.test.ts` file (always kept on every gate, even if `*.real.test.ts`). */
export function isCensusTestFile(relPath) {
  const norm = normalizeRelPath(relPath);
  const base = norm.split("/").at(-1) ?? "";
  return base.includes("census") && base.endsWith(".test.ts");
}

/** Matches slow `*.real.test.ts` / `*.integration.test.ts` files eligible for narrowing (never census files). */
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
 */
function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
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
      templateExprDepths[templateExprDepths.length - 1] += 1;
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
        templateExprDepths[templateExprDepths.length - 1] -= 1;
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
 */
function stripStringsAndComments(source) {
  const clean = stripComments(source);
  let out = "";
  let i = 0;
  const n = clean.length;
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
      templateExprDepths[templateExprDepths.length - 1] += 1;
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
        templateExprDepths[templateExprDepths.length - 1] -= 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export const SUBPROCESS_TARGET_DIRECTIVE = "@gate-subprocess-targets";
const REPO_REL_TARGET_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

/**
 * Parse `// @gate-subprocess-targets: <repo-rel-path>, ...` or `// @gate-subprocess-targets: none`
 * declarations from a slow test file (workspaces-qfr4f). Pure and fail-closed: any
 * malformed directive, empty value, mixing `none` with paths, or invalid/escaping path
 * returns `{ present: true, valid: false, error }`.
 */
export function parseSubprocessTargetDeclaration(source) {
  if (!source || !source.includes(SUBPROCESS_TARGET_DIRECTIVE)) {
    return { present: false, valid: false, none: false, targets: [], error: null };
  }
  const lines = source.split(/\r?\n/);
  let present = false;
  let sawNone = false;
  const targets = [];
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
    const rawBody = m[1].trim();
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

function isIdentStart(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function skipWs(src, pos) {
  let i = pos;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  return i;
}

function skipTemplateLiteral(src, pos) {
  let i = pos + 1;
  const n = src.length;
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
      exprDepths[exprDepths.length - 1] += 1;
      i += 1;
      continue;
    }
    if (c === "}") {
      i += 1;
      if (exprDepths[exprDepths.length - 1] === 0) {
        exprDepths.pop();
        scanText();
      } else {
        exprDepths[exprDepths.length - 1] -= 1;
      }
      continue;
    }
    i += 1;
  }
  return i;
}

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

function collectVitestBindings(clean) {
  const viAliases = new Set(["vi", "vitest"]);
  const nsAliases = new Set();
  const loaderAliases = new Set();
  const loaderDeclRanges = [];
  const loaderDeclOffsets = new Map();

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
    for (const part of m[1].split(",")) {
      const trimmed = part.trim().replace(/^type\s+/, "");
      const aliasMatch = /^(?:vi|vitest)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(trimmed);
      if (aliasMatch) viAliases.add(aliasMatch[1] ?? (trimmed.startsWith("vitest") ? "vitest" : "vi"));
    }
  }
  const nsImportRe = /(?:^|[;\n])\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']vitest["']/gm;
  while ((m = nsImportRe.exec(clean)) !== null) {
    nsAliases.add(m[1]);
  }
  const dynNsRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:import|require)\s*\(\s*["']vitest["']\s*\)/g;
  while ((m = dynNsRe.exec(clean)) !== null) {
    nsAliases.add(m[1]);
  }
  const dynViPropRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\(\s*(?:await\s+)?(?:import|require)\s*\(\s*["']vitest["']\s*\)\s*\)\s*\.\s*(?:vi|vitest)\b/g;
  while ((m = dynViPropRe.exec(clean)) !== null) {
    viAliases.add(m[1]);
  }
  const dynDestructRe =
    /\b(?:const|let|var)\s*\{([^}"';]*)\}\s*=\s*(?:await\s+)?(?:import|require)\s*\(\s*["']vitest["']\s*\)/g;
  while ((m = dynDestructRe.exec(clean)) !== null) {
    for (const part of m[1].split(",")) {
      const vm = /^(vi|vitest)(?:\s*:\s*([A-Za-z_$][\w$]*))?(?:\s*=.*)?$/.exec(part.trim());
      if (vm) viAliases.add(vm[2] ?? vm[1]);
    }
  }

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
      const lhs = m[1];
      const rhs = m[2].replace(/\s+/g, "");
      if (isViExpr(rhs)) viAliases.add(lhs);
    }

    const destructRe =
      /\b(?:const|let|var)\s*\{([^}"';]*)\}\s*=\s*([A-Za-z_$][\w$]*(?:\s*\.\s*(?:vi|vitest))?)\b/g;
    while ((m = destructRe.exec(clean)) !== null) {
      const rhs = m[2].replace(/\s+/g, "");
      const bodyStart = m.index + m[0].indexOf("{");
      const bodyEnd = bodyStart + m[1].length + 2;
      if (nsAliases.has(rhs)) {
        for (const part of m[1].split(",")) {
          const vm = /^(vi|vitest)(?:\s*:\s*([A-Za-z_$][\w$]*))?(?:\s*=.*)?$/.exec(part.trim());
          if (vm) viAliases.add(vm[2] ?? vm[1]);
        }
      } else if (isViExpr(rhs)) {
        let addedAny = false;
        let partCursor = bodyStart + 1;
        for (const part of m[1].split(",")) {
          const leadWs = part.length - part.trimStart().length;
          const trimmed = part.trim();
          const lm = /^(importActual|importMock|mock|doMock)(?:\s*:\s*([A-Za-z_$][\w$]*))?(?:\s*=.*)?$/.exec(trimmed);
          if (lm) {
            const aliasName = lm[2] ?? lm[1];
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

function insideAnyRange(pos, ranges) {
  for (const [start, end] of ranges) {
    if (pos >= start && pos < end) return true;
  }
  return false;
}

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
 */
export function extractVitestLoaderCalls(source) {
  if (!source) return { literalSpecifiers: [], hasDynamicTarget: false };
  const clean = stripComments(source);
  const { viAliases, nsAliases, loaderAliases, loaderDeclRanges, loaderDeclOffsets } = collectVitestBindings(clean);
  const literalSpecifiers = [];
  const seen = new Set();
  const accountedOffsets = new Set();
  const resolvedAliasUses = new Set();
  let hasDynamicTarget = false;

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
      templateExprDepths[templateExprDepths.length - 1] += 1;
      i += 1;
      continue;
    }
    if (ch === "}" && templateExprDepths.length > 0) {
      i += 1;
      if (templateExprDepths[templateExprDepths.length - 1] === 0) {
        templateExprDepths.pop();
        skipTemplateText();
      } else {
        templateExprDepths[templateExprDepths.length - 1] -= 1;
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
    while (prev >= 0 && /\s/.test(clean[prev])) prev -= 1;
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
      while (prev >= 0 && /\s/.test(source[prev])) prev -= 1;
      if (prev >= 0 && source[prev] === ".") {
        let dotPrev = prev - 1;
        if (dotPrev >= 0 && source[dotPrev] === "?") dotPrev -= 1;
        while (dotPrev >= 0 && /\s/.test(source[dotPrev])) dotPrev -= 1;
        const recv = readIdentEndingAt(source, dotPrev + 1);
        if (viAliases.has(recv) || recv === "vi" || recv === "vitest") {
          hasDynamicTarget = true;
          break;
        }
      } else if (prev >= 0 && (source[prev] === '"' || source[prev] === "'" || source[prev] === "`")) {
        let qPrev = prev - 1;
        while (qPrev >= 0 && /\s/.test(source[qPrev])) qPrev -= 1;
        if (qPrev >= 0 && source[qPrev] === "[") {
          let bPrev = qPrev - 1;
          while (bPrev >= 0 && /\s/.test(source[bPrev])) bPrev -= 1;
          if (bPrev >= 1 && source[bPrev] === "." && source[bPrev - 1] === "?") {
            bPrev -= 2;
            while (bPrev >= 0 && /\s/.test(source[bPrev])) bPrev -= 1;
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

/** Extract static ESM imports/re-exports, dynamic `import(...)`, `require(...)`, and literal Vitest loader specifiers. */
export function extractImportSpecifiers(source) {
  const clean = stripComments(source);
  const specs = [];
  const seen = new Set();
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}"';]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}"';]*\}))?)\s+from\s+)?["']([^"'\n\r]+)["']/gm,
    /\bimport\s*\(\s*["']([^"'\n\r]+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"'\n\r]+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(clean)) !== null) {
      const spec = m[1];
      if (!seen.has(spec)) {
        seen.add(spec);
        specs.push(spec);
      }
    }
  }
  for (const spec of extractVitestLoaderCalls(source).literalSpecifiers) {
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

function isTestFilePath(filePath) {
  const norm = normalizeRelPath(filePath);
  return /(?:^|\/)test\//.test(norm) || /\.test\.[cm]?[jt]sx?$/.test(norm);
}

/**
 * Extract changed identifiers (exported/declared symbols and `/api/...` route literals)
 * from unified git diff hunks of non-test source files.
 */
export function extractChangedIdentifiers(diffText) {
  const found = new Set();
  let inTestFile = false;

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const currentFile = m ? m[2] : null;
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
      const name = m[1];
      if (!IDENTIFIER_STOPWORDS.has(name.toLowerCase())) found.add(name);
    }

    // 2. Non-exported function/class/type/interface/enum declarations (excluding generic local `const`)
    const namedDeclRe = /\b(?:function|class|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{4,})\b/g;
    while ((m = namedDeclRe.exec(body)) !== null) {
      const name = m[1];
      if (!IDENTIFIER_STOPWORDS.has(name.toLowerCase())) found.add(name);
    }

    // 3. Compound identifiers (camelCase, PascalCase, or snake_case >= 8 chars) from source diffs
    const compoundRe = /\b([A-Za-z][A-Za-z0-9_]{7,})\b/g;
    while ((m = compoundRe.exec(body)) !== null) {
      const name = m[1];
      if (IDENTIFIER_STOPWORDS.has(name.toLowerCase())) continue;
      if (/[A-Z]/.test(name.slice(1)) || name.includes("_")) {
        found.add(name);
      }
    }

    // 4. HTTP route paths like `/api/...` (skip generic `/healthz` unless specifically targeted by a non-test route change)
    const routeRe = /["'`](\/api\/[A-Za-z0-9_:/-]+)["'`]/g;
    while ((m = routeRe.exec(body)) !== null) {
      found.add(m[1]);
    }
  }
  return [...found].sort();
}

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

/** Return true only when a bare external specifier is on the explicit static-safe allowlist. */
export function isAllowedExternalImport(spec) {
  return typeof spec === "string" && SAFE_STATIC_EXTERNAL_IMPORT_SET.has(spec);
}

const SUBPROCESS_DYNAMIC_INDICATOR_SET = new Set([
  "process-spawn-call",
  "node-or-tsx-exec",
  "built-dist-or-cli",
]);

/** Return true iff an indicator is a subprocess/dist-exec construct discharged by `@gate-subprocess-targets`. */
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
 */
export function classifyDynamicReachIndicators(source) {
  if (!source) return { subprocess: null, hard: null };
  const clean = stripComments(source);
  const codeOnly = stripStringsAndComments(source);

  let subprocess = null;
  for (const rule of SUBPROCESS_REACH_RULES) {
    if (rule.patterns.some((re) => re.test(clean))) {
      subprocess = rule.kind;
      break;
    }
  }

  let hard = null;
  if (HARD_DYNAMIC_MODULE_PATTERNS.some((re) => re.test(clean))) {
    hard = "dynamic-module-load";
  } else if (
    HARD_EVAL_CLEAN_PATTERNS.some((re) => re.test(clean)) ||
    HARD_EVAL_CODE_PATTERNS.some((re) => re.test(codeOnly))
  ) {
    hard = "dynamic-eval";
  }

  if (hard === null) {
    const dynImportRe = /\bimport\s*\(([^)]+)\)/g;
    let m;
    while ((m = dynImportRe.exec(codeOnly)) !== null) {
      if (!/^\s*["'][^"']+["']\s*$/.test(m[1])) {
        hard = "dynamic-import";
        break;
      }
    }
  }
  if (hard === null) {
    const dynRequireRe = /\brequire\s*\(([^)]+)\)/g;
    let m;
    while ((m = dynRequireRe.exec(codeOnly)) !== null) {
      if (!/^\s*["'][^"']+["']\s*$/.test(m[1])) {
        hard = "dynamic-require";
        break;
      }
    }
  }
  if (hard === null && extractVitestLoaderCalls(source).hasDynamicTarget) {
    hard = "vi-loader-dynamic";
  }

  return { subprocess, hard };
}

/**
 * Pure detector returning the first dynamic-reach indicator (subprocess or hard) for a file.
 */
export function detectDynamicReachIndicator(source) {
  const { subprocess, hard } = classifyDynamicReachIndicators(source);
  return subprocess ?? hard;
}

function isLocalOrWorkspaceSpec(spec) {
  return spec.startsWith(".") || spec.startsWith("@openrig/");
}

function resolveDeclaredTarget(fromFile, target, fileSources, resolveImport) {
  const viaResolver = resolveImport(fromFile, target);
  if (viaResolver) return normalizeRelPath(viaResolver);
  const norm = normalizeRelPath(target);
  const src = fileSources.get(norm);
  if (typeof src === "string" && src.length > 0) return norm;
  return null;
}

function makeReachAnalyzer(changedSet, fileSources, resolveImport) {
  // Memoize per-file local edges, unresolved local/workspace imports, unallowed external
  // imports, and syntax-level dynamic-reach indicators once so 100+ slow tests share a
  // single parse per file.
  const nodeCache = new Map();
  const resolveCache = new Map();
  // Separate memos so a declared test's discharged subprocess/external closure NEVER
  // pollutes strict fail-closed analysis for an undeclared slow test.
  const strictCleanMemo = new Set();
  const declaredCleanMemo = new Set();

  const inspectFile = (file) => {
    if (nodeCache.has(file)) return nodeCache.get(file);
    const src = fileSources.get(file);
    const targets = [];
    let unresolvedLocalSpec = null;
    let unallowedExternalSpec = null;
    const indicators = src ? classifyDynamicReachIndicators(src) : { subprocess: null, hard: null };
    if (src) {
      for (const spec of extractImportSpecifiers(src)) {
        const key = `${file}\0${spec}`;
        let target;
        if (resolveCache.has(key)) {
          target = resolveCache.get(key);
        } else {
          const raw = resolveImport(file, spec);
          target = raw ? normalizeRelPath(raw) : null;
          resolveCache.set(key, target);
        }
        if (target) {
          targets.push(target);
        } else if (isLocalOrWorkspaceSpec(spec)) {
          if (unresolvedLocalSpec === null) unresolvedLocalSpec = spec;
        } else if (!isAllowedExternalImport(spec)) {
          if (unallowedExternalSpec === null) unallowedExternalSpec = spec;
        }
      }
    }
    const info = {
      targets,
      unresolvedLocalSpec,
      unallowedExternalSpec,
      subprocessIndicator: indicators.subprocess,
      hardIndicator: indicators.hard,
    };
    nodeCache.set(file, info);
    return info;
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
      for (const declaredTarget of decl.targets) {
        const resolved = resolveDeclaredTarget(startFile, declaredTarget, fileSources, resolveImport);
        if (!resolved) {
          return {
            kind: "uncertain-dynamic-reach",
            detail: `unresolved-subprocess-target:${startFile}:${declaredTarget}`,
          };
        }
        if (changedSet.has(resolved)) {
          return { kind: "import-graph", detail: resolved };
        }
        if (!cleanMemo.has(resolved) && !visited.has(resolved)) {
          visited.add(resolved);
          queue.push(resolved);
        }
      }
    } else if (cleanMemo.has(startFile)) {
      return null;
    }

    while (queue.length > 0) {
      const current = queue.shift();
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

function findIdentifierMatch(source, identifierMatchers) {
  for (const { ident, re } of identifierMatchers) {
    if (re.test(source)) return ident;
  }
  return null;
}

function packageRelPath(pkg, repoRelPath) {
  const prefix = `packages/${pkg}/`;
  return repoRelPath.startsWith(prefix) ? repoRelPath.slice(prefix.length) : repoRelPath;
}

function buildFullFallbackPackages(packageTests, fallbackReason) {
  const packages = {};
  for (const pkg of ["daemon", "cli", "tui"]) {
    const files = [...new Set((packageTests?.[pkg] ?? []).map(normalizeRelPath))].sort();
    let censusCount = 0;
    let fastCount = 0;
    let slowTotal = 0;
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
    packages[pkg] = {
      total: files.length,
      censusCount,
      fastCount,
      slowTotal,
      selectedSlow,
      excludedSlow: [],
    };
  }
  return packages;
}

/**
 * Pure gate-selection planner (workspaces-qlw7 Parts 2 & 3).
 * Any selector error (throwing resolveImport/fileSources, malformed diffText/inputs)
 * falls back cleanly to a full-suite plan with zero excluded slow files.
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
}) {
  let normChanged = [];
  let arteryHits = [];
  let nightly;
  let changedIdentifiers = [];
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

    if (fallbackReasons.length > 0) {
      return {
        mode: "full",
        baseRef,
        headRef,
        changedFiles: normChanged,
        changedIdentifiers,
        arteryHits,
        nightly,
        fallbackReasons,
        packages: buildFullFallbackPackages(packageTests, fallbackReasons[0]),
      };
    }

    const analyzeReach = makeReachAnalyzer(changedSet, fileSources, resolveImport);
    const identifierMatchers = changedIdentifiers.map((ident) => ({
      ident,
      re: ident.startsWith("/") ? new RegExp(escapeRegExp(ident)) : new RegExp(`\\b${escapeRegExp(ident)}\\b`),
    }));

    const packages = {};
    for (const pkg of ["daemon", "cli", "tui"]) {
      const files = [...new Set((packageTests?.[pkg] ?? []).map(normalizeRelPath))].sort();
      let censusCount = 0;
      let fastCount = 0;
      let slowTotal = 0;
      const selectedSlow = [];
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
          reason: `does not reach diff via static import graph or changed identifiers (${nightly.reason})`,
        });
      }

      packages[pkg] = {
        total: files.length,
        censusCount,
        fastCount,
        slowTotal,
        selectedSlow,
        excludedSlow,
      };
    }

    return {
      mode: "reach-only",
      baseRef,
      headRef,
      changedFiles: normChanged,
      changedIdentifiers,
      arteryHits,
      nightly,
      fallbackReasons,
      packages,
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

/** Build the vitest CLI argv for one package suite. */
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
 * Pure contract validator for gate-selection.json (workspaces-w0jx7).
 * Fail-closed HEAD-pinning invariant: when mode === "reach-only", BOTH expectedHead AND
 * plan.headRef MUST be valid 40-hex SHAs and strictly equal; empty/missing HEAD fails closed.
 */
export function validateSelectionPlan(plan, expectedHead) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    return { ok: false, code: "INVALID_SHAPE", error: "invalid gate-selection.json shape" };
  }
  if (plan.mode !== "full" && plan.mode !== "reach-only") {
    return { ok: false, code: "INVALID_SHAPE", error: `invalid gate-selection.json mode: ${String(plan.mode)}` };
  }
  if (!plan.packages || typeof plan.packages !== "object" || Array.isArray(plan.packages)) {
    return { ok: false, code: "INVALID_SHAPE", error: "missing packages in gate-selection.json" };
  }
  if (plan.mode === "reach-only") {
    const validExpected = typeof expectedHead === "string" && SHA40_RE.test(expectedHead);
    const validPlanHead = typeof plan.headRef === "string" && SHA40_RE.test(plan.headRef);
    if (!validExpected || !validPlanHead || plan.headRef !== expectedHead) {
      return {
        ok: false,
        code: "HEAD_DRIFT",
        error: `HEAD_DRIFT:${validPlanHead ? plan.headRef : "missing"}!=${validExpected ? expectedHead : "missing"}`,
      };
    }
  }
  for (const pkg of GATE_PACKAGES) {
    const pkgPlan = plan.packages[pkg];
    if (!pkgPlan || typeof pkgPlan !== "object" || !Array.isArray(pkgPlan.excludedSlow)) {
      return {
        ok: false,
        code: "INVALID_SHAPE",
        error: `missing packages.${pkg}.excludedSlow in gate-selection.json`,
      };
    }
    for (const item of pkgPlan.excludedSlow) {
      if (!item || typeof item.pkgRel !== "string" || item.pkgRel.length === 0) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `invalid excludedSlow item in packages.${pkg}`,
        };
      }
    }
  }
  return { ok: true, plan };
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Pure helper that validates a selection plan against expectedHead and appends
 * `--exclude '<pkgRel>'` flags to a package's vitest command when mode === "reach-only".
 */
export function appendExcludedFlagsToCommand(baseCmd, plan, pkg, expectedHead) {
  if (!GATE_PACKAGES.includes(pkg)) {
    return { ok: false, code: "INVALID_SHAPE", error: `unknown gate package: ${String(pkg)}` };
  }
  const validation = validateSelectionPlan(plan, expectedHead);
  if (!validation.ok) return validation;
  const excluded = plan.mode === "reach-only" ? plan.packages[pkg].excludedSlow : [];
  let command = String(baseCmd);
  for (const item of excluded) {
    command += ` --exclude ${shellSingleQuote(item.pkgRel)}`;
  }
  return { ok: true, command };
}

/**
 * Pure gate-mode summary shared by run-merge-gate.sh (`gate-mode: ...`) and
 * merge-gate-graph.mjs (`graph-gate ... exit=...`). Validates headRef and
 * excludedSlow shapes via validateSelectionPlan so corrupt/drifted plans never
 * report mode=reach-only.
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
  const validation = validateSelectionPlan(plan, expectedHead);
  if (!validation.ok) {
    const reason = validation.code === "HEAD_DRIFT"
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
  if (plan.mode === "reach-only") {
    const excludedCounts = {
      daemon: plan.packages.daemon.excludedSlow.length,
      cli: plan.packages.cli.excludedSlow.length,
      tui: plan.packages.tui.excludedSlow.length,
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
  const reason = Array.isArray(plan.fallbackReasons) && plan.fallbackReasons.length > 0
    ? String(plan.fallbackReasons[0])
    : "full suite";
  return {
    mode: "full",
    excludedCounts: zeroCounts,
    excludedTotal: 0,
    reason,
    label: `mode=full (${reason})`,
    gateModeLine: `gate-mode: full (${reason}; excluded 0 slow files)`,
  };
}

/** Human-readable selection report printed by run-merge-gate.sh when reach-only is active. */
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
  for (const pkg of ["daemon", "cli", "tui"]) {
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
