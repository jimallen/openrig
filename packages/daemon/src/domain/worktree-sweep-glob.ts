// workspaces-weaq: pure deterministic branch-glob validation and matching for worktree-sweep notice exclusion.
// Bounded context: seat worktree placement. Zero I/O, zero external dependencies, O(M*N) DP matching (no regex backtracking).

/** Per-repo local Git configuration key holding branch globs excluded from daemon worktree-sweep notices. */
export const SWEEP_EXCLUDE_BRANCH_CONFIG_KEY = "openrig.sweepExcludeBranch";

type GlobToken =
  | { kind: "lit"; ch: string }
  | { kind: "qmark" }
  | { kind: "star" }
  | { kind: "globstar" }
  | { kind: "globstar_dir" }
  | { kind: "class"; negated: boolean; chars: readonly string[]; ranges: readonly (readonly [string, string])[] };

type ParseResult = { ok: true; tokens: readonly GlobToken[] } | { ok: false; reason: string };

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0))) return true;
  }
  return false;
}

function parseBranchGlob(pattern: string): ParseResult {
  if (pattern.length === 0) return { ok: false, reason: "pattern must not be empty" };
  if (hasControlChar(pattern)) return { ok: false, reason: "pattern must not contain control characters" };
  if (/\s/.test(pattern)) return { ok: false, reason: "pattern must not contain whitespace" };

  const tokens: GlobToken[] = [];
  let i = 0;
  const len = pattern.length;
  while (i < len) {
    const ch = pattern[i];
    if (ch === undefined) break;
    if (ch === "*") {
      let stars = 0;
      while (i < len && pattern[i] === "*") {
        stars++;
        i++;
      }
      if (stars >= 2) {
        if (i < len && pattern[i] === "/") {
          i++;
          if (tokens.at(-1)?.kind !== "globstar_dir") tokens.push({ kind: "globstar_dir" });
        } else if (tokens.at(-1)?.kind !== "globstar") {
          tokens.push({ kind: "globstar" });
        }
      } else {
        tokens.push({ kind: "star" });
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i++;
    } else if (ch === "[") {
      i++;
      let negated = false;
      if (i < len && (pattern[i] === "!" || pattern[i] === "^")) {
        negated = true;
        i++;
      }
      const chars: string[] = [];
      const ranges: [string, string][] = [];
      while (i < len && pattern[i] !== "]") {
        const start = pattern[i];
        if (start === undefined) break;
        i++;
        if (i + 1 < len && pattern[i] === "-" && pattern[i + 1] !== "]") {
          i++;
          const end = pattern[i];
          if (end === undefined) break;
          i++;
          const startCp = start.codePointAt(0);
          const endCp = end.codePointAt(0);
          if (startCp !== undefined && endCp !== undefined && startCp > endCp) {
            return { ok: false, reason: `invalid character range '${start}-${end}'` };
          }
          ranges.push([start, end]);
        } else {
          chars.push(start);
        }
      }
      if (i >= len || pattern[i] !== "]") return { ok: false, reason: "unclosed character class '['" };
      if (chars.length === 0 && ranges.length === 0) return { ok: false, reason: "empty character class '[]'" };
      i++;
      tokens.push({ kind: "class", negated, chars, ranges });
    } else {
      tokens.push({ kind: "lit", ch });
      i++;
    }
  }
  return { ok: true, tokens };
}

function matchesCharClass(tok: Extract<GlobToken, { kind: "class" }>, ch: string): boolean {
  let hit = tok.chars.includes(ch);
  if (!hit) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      for (const [lo, hi] of tok.ranges) {
        const loCp = lo.codePointAt(0);
        const hiCp = hi.codePointAt(0);
        if (loCp !== undefined && hiCp !== undefined && cp >= loCp && cp <= hiCp) {
          hit = true;
          break;
        }
      }
    }
  }
  return tok.negated ? !hit : hit;
}

/** Validate a configured branch exclusion glob pattern; returns an error reason or null when valid. */
export function validateSweepExcludeBranchGlob(pattern: string): string | null {
  const parsed = parseBranchGlob(pattern);
  return parsed.ok ? null : parsed.reason;
}

/** Match a short branch name against one glob (`*` single segment, `**` across `/`, `?` one non-`/` char, `[...]` class). */
export function matchBranchGlob(branch: string, pattern: string): boolean {
  const parsed = parseBranchGlob(pattern);
  if (!parsed.ok) return false;
  const n = branch.length;
  let dp = new Array<boolean>(n + 1).fill(false);
  dp[0] = true;

  for (const tok of parsed.tokens) {
    const next = new Array<boolean>(n + 1).fill(false);
    switch (tok.kind) {
      case "lit":
        for (let j = 1; j <= n; j++) {
          if (dp[j - 1] && branch[j - 1] === tok.ch) next[j] = true;
        }
        break;
      case "qmark":
        for (let j = 1; j <= n; j++) {
          if (dp[j - 1] && branch[j - 1] !== "/") next[j] = true;
        }
        break;
      case "class":
        for (let j = 1; j <= n; j++) {
          const ch = branch[j - 1];
          if (dp[j - 1] && ch !== undefined && ch !== "/" && matchesCharClass(tok, ch)) next[j] = true;
        }
        break;
      case "star": {
        let seen = dp[0] === true;
        next[0] = seen;
        for (let j = 1; j <= n; j++) {
          if (branch[j - 1] === "/") seen = dp[j] === true;
          else seen = seen || dp[j] === true;
          next[j] = seen;
        }
        break;
      }
      case "globstar": {
        let seen = false;
        for (let j = 0; j <= n; j++) {
          seen = seen || dp[j] === true;
          next[j] = seen;
        }
        break;
      }
      case "globstar_dir": {
        let seen = false;
        for (let j = 0; j <= n; j++) {
          if (dp[j]) next[j] = true;
          if (j > 0 && seen && branch[j - 1] === "/") next[j] = true;
          seen = seen || dp[j] === true;
        }
        break;
      }
    }
    dp = next;
  }
  return dp[n] === true;
}

/** Return the first matching glob for `branch`, or null when detached HEAD (`branch === null`), unconfigured, or unmatched. */
export function matchSweepExcludeBranch(branch: string | null, globs: readonly string[] | undefined): string | null {
  if (branch === null || !globs || globs.length === 0) return null;
  for (const glob of globs) {
    if (matchBranchGlob(branch, glob)) return glob;
  }
  return null;
}
