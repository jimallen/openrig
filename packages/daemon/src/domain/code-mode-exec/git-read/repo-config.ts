// workspaces-q0ygw.9a: the repository's own `config` file, read for the few keys that decide whether and how the reader may
// read this repository. Nothing in config is ever executed. include/includeIf would pull a file from anywhere, so a config that
// names one is refused rather than followed.
import { GitReadError, firstMatch, type ObjectFormat } from "./git-objects.js";

export interface RepoConfig {
  readonly format: ObjectFormat;
  /** core.abbrev as a number of hex digits, or null for git's automatic length. */
  readonly abbrev: number | null;
  readonly bare: boolean;
  /** workspaces-q0ygw.9b: the keys that change how the work tree is compared and shown (D2, D5). Read here, refused per verb. */
  readonly workTree: WorkTreeConfig;
}

export interface WorkTreeConfig {
  /** core.fileMode (default true): whether the executable bit is compared. */
  readonly fileMode: boolean;
  /** core.ignoreCase (default false): index lookup and ignore matching fold case. */
  readonly ignoreCase: boolean;
  /** core.precomposeUnicode (default false): refused only when a work-tree name is not NFC. */
  readonly precomposeUnicode: boolean;
  /** core.symlinks (default true); false is refused. */
  readonly symlinks: boolean;
  /** core.autocrlf / core.eol, when set at all (D2: any conversion is refused). */
  readonly conversionKeys: readonly string[];
  /** status.showUntrackedFiles: null when unset. */
  readonly showUntrackedFiles: string | null;
  /** status.branch (default false): -s prints the branch line; --porcelain does not (measured, git 2.55). */
  readonly statusBranch: boolean;
  /** status.aheadBehind, when set (refused: the reader prints git's default only). */
  readonly aheadBehindSet: boolean;
  /** color.status or color.ui set to always: -s would colour its output, so -s is refused. */
  readonly colorAlways: boolean;
  /** branch.<name>.remote and branch.<name>.merge, for status -b. */
  readonly branchMerges: ReadonlyMap<string, { readonly remote: string; readonly merge: string }>;
  /** remote.<name>.fetch refspecs, for mapping a branch's merge ref to its remote-tracking ref. */
  readonly fetchSpecs: ReadonlyMap<string, readonly string[]>;
}

/**
 * DESIGN v1: extensions.objectFormat (format version 1 only) is the one extension the reader reads; every other is refused by
 * name, at any format version. git honours some extensions at version 0 too (measured, git 2.55.0: worktreeConfig makes git read
 * config.worktree, whose core.abbrev changed its output at v0 and v1), so ignoring them at v0 would answer differently from git.
 */
const READ_EXTENSIONS: ReadonlySet<string> = new Set(["objectformat"]);

interface ConfigEntry {
  readonly section: string; // lowercase, with the subsection kept as written: `remote "origin"` -> `remote.origin`
  readonly key: string; // lowercase
  readonly value: string | null; // null for a bare boolean key
}

function unquoteValue(raw: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (ch === '"') quoted = !quoted;
    else if (ch === "\\") {
      const next = raw[++i] ?? "";
      out += next === "n" ? "\n" : next === "t" ? "\t" : next === "b" ? "\b" : next;
    } else if (!quoted && (ch === "#" || ch === ";")) break;
    else out += ch;
  }
  if (quoted) throw new GitReadError("git_read_failed", "the repository config has an unterminated quote");
  return out.trim();
}

/** Parse git's config syntax: sections, subsections, comments, quoting and backslash line continuation. */
export function parseConfigEntries(text: string): ConfigEntry[] {
  const entries: ConfigEntry[] = [];
  let section = "";
  const lines = text.replace(/\\\r?\n/g, "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const header = firstMatch(line, /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/);
      if (!header?.[1]) throw new GitReadError("git_read_failed", "the repository config has a malformed section header");
      section = header[2] === undefined ? header[1].toLowerCase() : `${header[1].toLowerCase()}.${header[2].replace(/\\(.)/g, "$1")}`;
      const rest = header[3]?.trim() ?? "";
      if (rest === "" || rest.startsWith("#") || rest.startsWith(";")) continue;
      entries.push(parseKeyLine(section, rest));
      continue;
    }
    entries.push(parseKeyLine(section, line));
  }
  return entries;
}

function parseKeyLine(section: string, line: string): ConfigEntry {
  const match = firstMatch(line, /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=(.*))?$/);
  if (!match?.[1] || section === "") throw new GitReadError("git_read_failed", "the repository config has a malformed line");
  return { section, key: match[1].toLowerCase(), value: match[2] === undefined ? null : unquoteValue(match[2]) };
}

function isTrue(value: string | null): boolean {
  if (value === null) return true;
  return ["true", "yes", "on", "1"].includes(value.toLowerCase());
}

/** Read the keys the reader needs and refuse every repository shape it cannot read honestly. */
export function readRepoConfig(text: string): RepoConfig {
  const entries = parseConfigEntries(text);
  const last = (section: string, key: string): ConfigEntry | undefined => entries.filter((e) => e.section === section && e.key === key).at(-1);
  for (const entry of entries) {
    if (entry.section === "include" || entry.section.startsWith("includeif.")) {
      throw new GitReadError("git_repo_unsupported", "the repository config includes another file; the reader does not follow includes");
    }
  }
  const versionText = last("core", "repositoryformatversion")?.value ?? "0";
  if (!/^\d+$/.test(versionText) || Number(versionText) > 1) {
    throw new GitReadError("git_repo_unsupported", `repository format version ${versionText} is not read`);
  }
  const version = Number(versionText);
  let format: ObjectFormat = "sha1";
  for (const entry of entries.filter((e) => e.section === "extensions")) {
    if (version !== 1 || !READ_EXTENSIONS.has(entry.key)) {
      throw new GitReadError("git_repo_unsupported", `the repository uses extensions.${entry.key}, which the reader does not read at format version ${versionText}`);
    }
  }
  if (version === 1) {
    const objectFormat = last("extensions", "objectformat")?.value?.toLowerCase();
    if (objectFormat === "sha256") format = "sha256";
    else if (objectFormat !== undefined && objectFormat !== "sha1") {
      throw new GitReadError("git_repo_unsupported", `object format ${objectFormat} is not read`);
    }
  }
  const abbrevText = last("core", "abbrev")?.value ?? null;
  let abbrev: number | null = null;
  if (abbrevText !== null && abbrevText.toLowerCase() !== "auto") {
    if (/^\d+$/.test(abbrevText)) abbrev = Math.min(Math.max(Number(abbrevText), 4), format === "sha256" ? 64 : 40);
    else if (["no", "false", "off"].includes(abbrevText.toLowerCase())) abbrev = format === "sha256" ? 64 : 40;
    else throw new GitReadError("git_repo_unsupported", "core.abbrev has a value the reader does not read");
  }
  return { format, abbrev, bare: isTrue(last("core", "bare")?.value ?? "false"), workTree: readWorkTreeConfig(entries, last) };
}

function readWorkTreeConfig(entries: readonly ConfigEntry[], last: (section: string, key: string) => ConfigEntry | undefined): WorkTreeConfig {
  const bool = (section: string, key: string, fallback: boolean): boolean => {
    const entry = last(section, key);
    if (entry === undefined) return fallback;
    if (entry.value === null) return true;
    const value = entry.value.toLowerCase();
    if (["true", "yes", "on", "1"].includes(value)) return true;
    if (["false", "no", "off", "0", ""].includes(value)) return false;
    throw new GitReadError("git_repo_unsupported", `${section}.${key} has a value the reader does not read`);
  };
  const always = (section: string): boolean => last(section, "ui")?.value?.toLowerCase() === "always" || last(section, "status")?.value?.toLowerCase() === "always";
  const branchMerges: Map<string, { remote: string; merge: string }> = new Map();
  const fetchSpecs: Map<string, string[]> = new Map();
  for (const entry of entries) {
    if (entry.section.startsWith("branch.")) {
      const name = entry.section.slice("branch.".length);
      const remote = last(entry.section, "remote")?.value;
      const merge = last(entry.section, "merge")?.value;
      if (remote && merge) branchMerges.set(name, { remote, merge });
    }
    if (entry.section.startsWith("remote.") && entry.key === "fetch" && entry.value !== null) {
      const name = entry.section.slice("remote.".length);
      fetchSpecs.set(name, [...(fetchSpecs.get(name) ?? []), entry.value]);
    }
  }
  return {
    fileMode: bool("core", "filemode", true),
    ignoreCase: bool("core", "ignorecase", false),
    precomposeUnicode: bool("core", "precomposeunicode", false),
    symlinks: bool("core", "symlinks", true),
    conversionKeys: ["autocrlf", "eol"].filter((key) => last("core", key) !== undefined).map((key) => `core.${key}`),
    showUntrackedFiles: last("status", "showuntrackedfiles")?.value?.toLowerCase() ?? null,
    statusBranch: bool("status", "branch", false),
    aheadBehindSet: last("status", "aheadbehind") !== undefined,
    colorAlways: always("color"),
    branchMerges,
    fetchSpecs,
  };
}
