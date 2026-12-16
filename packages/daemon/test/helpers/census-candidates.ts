// workspaces-d0dsu (verify-qa F1): which test files are census candidates, judged by what a file does, not only by what it
// says. A file is a candidate when it declares a census (a "census" describe/it title, a "// Census" comment, an
// "(instrument:" note) or when it scans a tree: a whole-program TypeScript load, a call to a test-helper walker, or a
// repo-anchored root (import.meta.*, __dirname/__filename, or a helper's repo-root constant) used with a directory enumeration
// (readdirSync, git ls-files as argv or in a shell string, globSync) and file reads. Threat line (bead): out of scope are
// deliberately disguised enumerations (computed method names, a dynamically imported walker) and named-fixture-only reads. The structural signal also matches tests
// that walk their own temp fixtures; the census of censuses classifies every match, so a false match costs a table row, not a miss.

// Built from parts so the patterns' own text does not match them.
const DECLARES = new RegExp(
  ["(?:describe|it)\\(\\s*[\"'`]" + "census\\b", "//\\s*" + "Census\\b", "\\(" + "instrument:"].join("|"),
  "i",
);
const WHOLE_PROGRAM = new RegExp(["\\bts\\.create" + "Program\\(", "loadCachedDaemon" + "Program\\("].join("|"));
const REPO_ROOT = new RegExp(["import\\.meta\\.(?:url|dirname|filename)", "\\b__dir" + "name\\b", "\\b__file" + "name\\b",
  "\\b(?:DAEMON_ROOT|DAEMON_SRC_ROOT|REPO_ROOT|DEFAULT_SHARED_SKILLS_ROOT)\\b"].join("|"));
const ENUMERATES = new RegExp(["readdir" + "Sync\\(", "\\bls-" + "files\\b", "glob" + "Sync\\("].join("|"));
/** The test helpers that enumerate and read a tree themselves (census of the packages/<pkg>/test/helpers exports, workspaces-d0dsu round 2). */
const WALKER_HELPER = new RegExp("\\b(?:walkTs" + "Files|listScanned" + "Files|listDomain" + "Files|listSource" + "Files)\\(");
const READS = "readFile" + "Sync(";

/** The file says it is a census. */
export function declaresCensus(text: string): boolean {
  return DECLARES.test(text);
}

/** The file scans a tree: a whole-program load, or a repo-anchored enumeration whose files it reads. */
export function scansATree(text: string): boolean {
  return WHOLE_PROGRAM.test(text) || WALKER_HELPER.test(text) || (REPO_ROOT.test(text) && ENUMERATES.test(text) && text.includes(READS));
}

/** A census candidate: it declares a census or it scans a tree. */
export function isCensusCandidate(text: string): boolean {
  return declaresCensus(text) || scansATree(text);
}
