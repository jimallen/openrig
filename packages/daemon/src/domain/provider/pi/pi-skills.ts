// workspaces-sgwi: Rig Spec value object for a Pi seat's declarative skill override list (`pi.skills` in rig.yaml).
//
// Grammar verified directly against Pi 1.8.0 (`@earendil-works/pi-coding-agent` dist/core/package-manager.js
// `isOverridePattern` / `isEnabledByOverrides` / `matchesAnyPattern` / `matchesAnyExactPattern` and docs/settings.md):
//   - `!glob` : exclude matching auto-discovered skill paths (minimatch against rel, name, full POSIX path, or SKILL.md parent dir)
//   - `+path` : force-include an exact skill path (overrides `!glob` exclusions; exact match, NOT glob)
//   - `-path` : force-exclude an exact skill path (overrides `+path`; exact match, NOT glob)
//
// In Pi 1.8.0 `agent/settings.json`, top-level `"skills": []` disables nothing (`isEnabledByOverrides` returns true for empty
// overrides), so an empty list is refused here: authors declare `["!skills/**"]` (or `["!**"]`) to exclude all skills.
// Plain entries without `!`/`+`/`-` are local skill paths in Pi, not override entries, so they are refused here.

/** One validated Pi 1.8.0 native skill override entry (`!glob`, `+path`, or `-path`). */
export type PiSkillOverride = string & { readonly __piSkillOverride: unique symbol };

export const PI_SKILLS_MAX = 256;
export const PI_SKILL_ENTRY_MAX_BYTES = 512;

function holdsControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit <= 0x1f || unit === 0x7f) return true;
  }
  return false;
}

/** Reason `entry` is not a valid Pi 1.8.0 native skill override (`!glob`, `+path`, `-path`), or null when valid. */
export function piSkillOverrideRefusal(entry: string): string | null {
  if (entry.length === 0) return "must be a non-empty Pi skill override (!glob, +path, or -path)";
  if (holdsControlCharacter(entry)) return "must not hold control characters";
  if (entry !== entry.trim()) return "must not have leading or trailing spaces";
  if (new TextEncoder().encode(entry).length > PI_SKILL_ENTRY_MAX_BYTES) {
    return `must be at most ${String(PI_SKILL_ENTRY_MAX_BYTES)} bytes`;
  }
  const prefix = entry[0];
  if (prefix !== "!" && prefix !== "+" && prefix !== "-") {
    return "must start with !glob, +path, or -path (Pi native override entry)";
  }
  const body = entry.slice(1);
  if (body.length === 0 || body.trim().length === 0) {
    return `must name a non-empty ${prefix === "!" ? "glob pattern" : "path"} after "${prefix}"`;
  }
  if (body !== body.trimStart()) {
    return `must not have whitespace immediately after "${prefix}"`;
  }
  if ((prefix === "+" || prefix === "-") && (body.includes("*") || body.includes("?"))) {
    return `uses glob wildcards in "${prefix}path", which matches an exact path in Pi (use !glob for glob patterns)`;
  }
  return null;
}

/** Every reason `value` is not a valid `pi.skills` list (empty = valid). Paths are relative; caller prefixes them. */
export function piSkillsErrors(value: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(value) || value.length === 0) {
    return ["must be a non-empty list of Pi skill overrides (!glob, +path, -path)"];
  }
  if (value.length > PI_SKILLS_MAX) {
    errors.push(`at most ${String(PI_SKILLS_MAX)} entries`);
  }
  const seen: Set<string> = new Set();
  for (const item of value) {
    if (typeof item !== "string") {
      errors.push("every entry must be a string (!glob, +path, or -path)");
      continue;
    }
    const refusal = piSkillOverrideRefusal(item);
    if (refusal) {
      errors.push(`${JSON.stringify(item)} ${refusal}`);
    } else if (seen.has(item)) {
      errors.push(`${JSON.stringify(item)} is listed twice`);
    }
    seen.add(item);
  }
  return errors;
}

/** A validated copy in declared order (order is preserved verbatim in Pi settings.json), or null if invalid. */
export function normalizePiSkills(value: unknown): readonly PiSkillOverride[] | null {
  if (piSkillsErrors(value).length > 0) return null;
  if (!Array.isArray(value)) return null;
  const out: PiSkillOverride[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    out.push(item as PiSkillOverride);
  }
  return out;
}
