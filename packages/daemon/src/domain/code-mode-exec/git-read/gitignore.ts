// workspaces-q0ygw.9: pure .gitignore & .git/info/exclude matcher (gitignore(5) + Git wildmatch WM_PATHNAME).
// Pure: pattern text & paths in, boolean out. Spawns nothing; zero regexes; zero external imports.

export interface IgnoreRule {
  readonly pattern: string;
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly anchored: boolean;
}

export interface IgnoreRules {
  /** Repo-relative directory owning these rules ("" for repo root / .git/info/exclude; e.g. "packages/daemon"). */
  readonly baseDir: string;
  readonly rules: readonly IgnoreRule[];
}

function normalizeRelPath(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 0x2f /* '/' */) start++;
  while (end > start && raw.charCodeAt(end - 1) === 0x2f /* '/' */) end--;
  const trimmed = raw.slice(start, end);
  return trimmed === "." ? "" : trimmed;
}

/** Git dir.c trim_trailing_spaces: strip trailing unescaped ASCII spaces (' '), leaving tabs and backslash-escaped spaces intact. */
function trimTrailingUnescapedSpaces(line: string): string {
  let lastSpace = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
    if (ch === 0x5c /* '\\' */) {
      i++;
      if (i >= line.length) break;
      lastSpace = -1;
      continue;
    }
    if (ch === 0x20 /* ' ' */) {
      if (lastSpace === -1) lastSpace = i;
    } else {
      lastSpace = -1;
    }
  }
  return lastSpace === -1 ? line : line.slice(0, lastSpace);
}

/**
 * Parse a .gitignore or .git/info/exclude file into compiled rules scoped to `baseDir`
 * ("" for repo root or .git/info/exclude). core.excludesFile is deliberately never consulted.
 */
export function parseIgnore(source: string, baseDir: string): IgnoreRules {
  const normalizedBase = normalizeRelPath(baseDir);
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const rawLines = text.split("\n");
  const rules: IgnoreRule[] = [];

  for (const rawLine of rawLines) {
    const noCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (noCr.length === 0 || noCr.startsWith("#")) continue;

    let pattern = trimTrailingUnescapedSpaces(noCr);
    if (pattern.length === 0) continue;

    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
      if (pattern.length === 0) continue;
    }

    let dirOnly = false;
    if (pattern.endsWith("/")) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
      if (pattern.length === 0) continue;
    }

    // Per gitignore(5): a separator anywhere in the pattern (beginning or middle, after stripping
    // any trailing dir-only slash) anchors the pattern relative to baseDir.
    const slashIdx = pattern.indexOf("/");
    let anchored = false;
    if (slashIdx !== -1) {
      anchored = true;
      if (pattern.startsWith("/")) {
        pattern = pattern.slice(1);
        if (pattern.length === 0) continue;
      }
    }

    rules.push({ pattern, negated, dirOnly, anchored });
  }

  return { baseDir: normalizedBase, rules };
}

// ---------------------------------------------------------------------------
// POSIX character classes for Git wildmatch (C locale, matching Git wildmatch.c)
// ---------------------------------------------------------------------------

function matchPosixClass(className: string, ch: number): boolean {
  const isDigit = ch >= 0x30 && ch <= 0x39;
  const isUpper = ch >= 0x41 && ch <= 0x5a;
  const isLower = ch >= 0x61 && ch <= 0x7a;
  const isAlpha = isUpper || isLower;
  switch (className) {
    case "alnum":
      return isAlpha || isDigit;
    case "alpha":
      return isAlpha;
    case "blank":
      return ch === 0x20 || ch === 0x09;
    case "cntrl":
      return ch < 0x20 || ch === 0x7f;
    case "digit":
      return isDigit;
    case "graph":
      return ch > 0x20 && ch < 0x7f;
    case "lower":
      return isLower;
    case "print":
      return ch >= 0x20 && ch < 0x7f;
    case "punct":
      return (ch >= 0x21 && ch <= 0x2f) || (ch >= 0x3a && ch <= 0x40) || (ch >= 0x5b && ch <= 0x60) || (ch >= 0x7b && ch <= 0x7e);
    case "space":
      return ch === 0x20 || (ch >= 0x09 && ch <= 0x0d);
    case "upper":
      return isUpper;
    case "xdigit":
      return isDigit || (ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66);
    default:
      return false;
  }
}

interface BracketResult {
  readonly matched: boolean;
  readonly nextPatternIndex: number;
}

/** Match a `[...]` bracket expression starting at `pStart` (the `[` char) against `ch`. Returns null if malformed/unclosed. */
function matchBracket(pattern: string, pStart: number, ch: number): BracketResult | null {
  let p = pStart + 1;
  if (p >= pattern.length) return null;

  let negated = false;
  if (pattern.charCodeAt(p) === 0x21 /* '!' */ || pattern.charCodeAt(p) === 0x5e /* '^' */) {
    negated = true;
    p++;
  }

  let matched = false;
  let first = true;

  while (p < pattern.length) {
    const c = pattern.charCodeAt(p);
    if (c === 0x5d /* ']' */ && !first) {
      return { matched: negated ? !matched : matched, nextPatternIndex: p + 1 };
    }
    first = false;

    // POSIX class [:name:]
    if (c === 0x5b /* '[' */ && p + 1 < pattern.length && pattern.charCodeAt(p + 1) === 0x3a /* ':' */) {
      const close = pattern.indexOf(":]", p + 2);
      if (close !== -1) {
        const className = pattern.slice(p + 2, close);
        if (matchPosixClass(className, ch)) matched = true;
        p = close + 2;
        continue;
      }
    }

    let itemChar = c;
    if (c === 0x5c /* '\\' */) {
      p++;
      if (p >= pattern.length) return null;
      itemChar = pattern.charCodeAt(p);
    }

    // Check for range `lo-hi` (where `-` is not immediately followed by closing `]`).
    if (p + 2 < pattern.length && pattern.charCodeAt(p + 1) === 0x2d /* '-' */ && pattern.charCodeAt(p + 2) !== 0x5d /* ']' */) {
      p += 2;
      let endChar = pattern.charCodeAt(p);
      if (endChar === 0x5c /* '\\' */) {
        p++;
        if (p >= pattern.length) return null;
        endChar = pattern.charCodeAt(p);
      }
      if (ch >= itemChar && ch <= endChar) matched = true;
      p++;
      continue;
    }

    if (ch === itemChar) matched = true;
    p++;
  }

  return null;
}

/**
 * Git wildmatch with WM_PATHNAME semantics (no regexes, memoized DP for O(|P|*|T|) worst-case).
 * - `*` and `?` and `[...]` do not match `/`.
 * - `**` matches across `/` ONLY when occupying an entire path component (`**`, `** /...`, `.../**`, `.../** /...`).
 */
function wildmatchPathname(pattern: string, text: string): boolean {
  const pLen = pattern.length;
  const tLen = text.length;
  const stride = tLen + 1;
  // 0 = unvisited, 1 = false, 2 = true
  const memo = new Uint8Array((pLen + 1) * stride);

  const matchAt = (pi: number, ti: number): boolean => {
    const key = pi * stride + ti;
    const cached = memo[key];
    if (cached !== 0) return cached === 2;

    const result = compute(pi, ti);
    memo[key] = result ? 2 : 1;
    return result;
  };

  const compute = (pi: number, ti: number): boolean => {
    let p = pi;
    let t = ti;

    while (p < pLen) {
      const pc = pattern.charCodeAt(p);

      if (pc === 0x2a /* '*' */) {
        // Check if this starts a segment-level `**` (bounded by start or `/` on the left,
        // and end or `/` on the right — with consecutive stars beyond 2 treated as ordinary `*`).
        const atSegStart = p === 0 || pattern.charCodeAt(p - 1) === 0x2f;
        const isDoubleStar =
          atSegStart &&
          p + 1 < pLen &&
          pattern.charCodeAt(p + 1) === 0x2a &&
          (p + 2 === pLen || pattern.charCodeAt(p + 2) === 0x2f);

        if (isDoubleStar) {
          if (p + 2 === pLen) {
            // Trailing `**` (e.g. `**` or `abc/**`): matches everything remaining (including `/`).
            return true;
          }
          // `**/rest`: matches 0 directories (`rest` at `t`) OR consumes up to and including a `/`
          // and retries `**/rest` (or any character up to next `/`).
          const afterSlash = p + 3;
          if (matchAt(afterSlash, t)) return true;
          let scan = t;
          while (scan < tLen) {
            const slash = text.indexOf("/", scan);
            if (slash === -1) break;
            if (matchAt(afterSlash, slash + 1)) return true;
            scan = slash + 1;
          }
          return false;
        }

        // Collapse consecutive ordinary `*` (not segment-level `**`).
        while (p < pLen && pattern.charCodeAt(p) === 0x2a) p++;

        // Match 0 or more non-'/' characters.
        if (matchAt(p, t)) return true;
        let scan = t;
        while (scan < tLen && text.charCodeAt(scan) !== 0x2f) {
          scan++;
          if (matchAt(p, scan)) return true;
        }
        return false;
      }

      if (t >= tLen) return false;
      const tc = text.charCodeAt(t);

      if (pc === 0x3f /* '?' */) {
        if (tc === 0x2f) return false;
        p++;
        t++;
        continue;
      }

      if (pc === 0x5c /* '\\' */) {
        p++;
        if (p >= pLen) return false;
        if (pattern.charCodeAt(p) !== tc) return false;
        p++;
        t++;
        continue;
      }

      if (pc === 0x5b /* '[' */) {
        if (tc === 0x2f) return false;
        const br = matchBracket(pattern, p, tc);
        if (!br || !br.matched) return false;
        p = br.nextPatternIndex;
        t++;
        continue;
      }

      if (pc !== tc) return false;
      p++;
      t++;
    }

    return t === tLen;
  };

  return matchAt(0, 0);
}

function ruleMatches(rule: IgnoreRule, localPath: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false;
  if (rule.anchored) {
    return wildmatchPathname(rule.pattern, localPath);
  }
  // Unanchored pattern (no `/` in pattern): matches the basename component.
  const lastSlash = localPath.lastIndexOf("/");
  const baseName = lastSlash === -1 ? localPath : localPath.slice(lastSlash + 1);
  return wildmatchPathname(rule.pattern, baseName);
}

function evaluateSinglePath(stack: readonly IgnoreRules[], relPath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const level of stack) {
    let localPath: string;
    if (level.baseDir.length === 0) {
      localPath = relPath;
    } else {
      const prefix = `${level.baseDir}/`;
      if (!relPath.startsWith(prefix)) continue;
      localPath = relPath.slice(prefix.length);
    }
    for (const rule of level.rules) {
      if (ruleMatches(rule, localPath, isDir)) {
        ignored = !rule.negated;
      }
    }
  }
  return ignored;
}

/**
 * Evaluate whether `relPath` (repo-relative, `/` separated) is ignored by `stack`.
 * `stack` is ordered from lowest precedence to highest precedence (e.g. `[info/exclude, root .gitignore, subdir .gitignore, ...]`).
 * Enforces gitignore(5): if any ancestor directory of `relPath` is excluded, `relPath` cannot be re-included.
 */
export function isIgnored(stack: readonly IgnoreRules[], relPath: string, isDir: boolean): boolean {
  const normalized = normalizeRelPath(relPath);
  if (normalized.length === 0) return false;

  // Check each ancestor directory top-down; an excluded parent directory prevents re-inclusion of descendants.
  let slashPos = normalized.indexOf("/");
  while (slashPos !== -1) {
    const parentDir = normalized.slice(0, slashPos);
    if (evaluateSinglePath(stack, parentDir, true)) {
      return true;
    }
    slashPos = normalized.indexOf("/", slashPos + 1);
  }

  return evaluateSinglePath(stack, normalized, isDir);
}
