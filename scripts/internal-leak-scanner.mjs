export const INTERNAL_LEAK_REMEDY =
  "Move the detail to an internal sidecar, fence it, genericize it, or keep the whole file host-only.";

/**
 * @typedef {object} LeakRules
 * @property {readonly string[]} [path_prefixes]
 * @property {readonly string[]} [seat_and_rig_patterns]
 * @property {readonly string[]} [host_patterns]
 * @property {readonly string[]} [charged_terms]
 * @property {readonly string[]} [internal_path_globs]
 * @property {readonly string[]} [allowed_context_substrings]
 * @property {readonly string[]} [allowed_context_lines]
 * @property {readonly string[]} [shipped_addresses] addresses the product ships, which a listed "@rig" does not refuse
 */

/**
 * @typedef {object} LeakFinding
 * @property {string} file
 * @property {string} token
 * @property {number} line
 * @property {string} remedy
 * @property {"path" | "content"} kind
 */

/**
 * @param {{ path: string, bytes: Uint8Array, rules: LeakRules }} input
 * @returns {LeakFinding[]}
 */
export function scanInternalLeaks({ path, bytes, rules }) {
  const normalizedPath = path.replaceAll("\\", "/");
  const pathRule = (rules.internal_path_globs ?? []).find((glob) =>
    matchesInternalPath(normalizedPath, glob),
  );
  if (pathRule) {
    return [
      {
        file: normalizedPath,
        token: pathRule,
        line: 1,
        remedy: INTERNAL_LEAK_REMEDY,
        kind: "path",
      },
    ];
  }

  const names = [
    ...(rules.path_prefixes ?? []),
    ...(rules.seat_and_rig_patterns ?? []),
    ...(rules.host_patterns ?? []),
  ];
  const maskShippedAddresses = shippedAddressMask(rules.shipped_addresses ?? []);
  const chargedTerms = rules.charged_terms ?? [];
  const allowed = rules.allowed_context_substrings ?? [];
  const allowedLines = new Set(rules.allowed_context_lines ?? []);
  /** @type {LeakFinding[]} */
  const findings = [];
  const lines = Buffer.from(bytes).toString("utf8").split("\n");

  for (const [index, line] of lines.entries()) {
    // Exact allowances must not exempt concrete substitutions or appended text.
    if (allowedLines.has(line)) continue;
    const lowerLine = line.toLowerCase();
    if (allowed.some((text) => lowerLine.includes(text.toLowerCase()))) {
      continue;
    }
    const lowerMasked = maskShippedAddresses(line).toLowerCase();
    const found = [
      ...names.filter((name) => (name.startsWith("@") ? lowerMasked : lowerLine).includes(name.toLowerCase())),
      ...chargedTerms.filter((term) => holdsChargedTerm(line, lowerLine, term)),
    ];
    for (const token of found) {
      findings.push({
        file: normalizedPath,
        token,
        line: index + 1,
        remedy: INTERNAL_LEAK_REMEDY,
        kind: "content",
      });
    }
  }

  return findings;
}

/**
 * Blanks each shipped address that stands alone, in its exact spelling. The characters that may stand next to one are
 * listed, so an address inside a longer name is never blanked.
 *
 * @param {readonly string[]} addresses
 * @returns {(line: string) => string}
 */
export function shippedAddressMask(addresses) {
  if (addresses.length === 0) return (line) => line;
  const edge = "[\\s\"'`()\\[\\]{}<>,;:=|*]";
  const names = addresses.map((address) => address.replace(/[^\w@-]/g, "\\$&")).join("|");
  const before = `(?<=^|${edge})`;
  const after = `(?=$|${edge}|[.!?](?:$|${edge}))`;
  const standalone = new RegExp(`${before}(?:${names})${after}`, "g");
  return (line) => line.replace(standalone, " ");
}

/**
 * @param {string} line
 * @param {string} lowerLine the same line in lower case
 * @param {string} term
 * @returns {boolean}
 */
function holdsChargedTerm(line, lowerLine, term) {
  const lowerTerm = term.toLowerCase();
  // Lowercasing can lengthen a line. Positions then differ, so any match counts.
  if (lowerLine.length !== line.length) return lowerLine.includes(lowerTerm);
  let start = lowerLine.indexOf(lowerTerm);
  while (start !== -1) {
    const end = start + lowerTerm.length;
    if (!straddlesCamelCaseWords(line.slice(start, end), line.slice(end))) return true;
    start = lowerLine.indexOf(lowerTerm, start + 1);
  }
  return false;
}

/**
 * True when a match is only the end of one camel-case word and the start of the next, as "founder" is in
 * "Found" + "Error". The match then changes from a small letter to a capital, and its last word goes on after it.
 * A lone "s" after the match is a plural of the term, not the rest of another word.
 *
 * @param {string} match
 * @param {string} rest the line after the match
 * @returns {boolean}
 */
function straddlesCamelCaseWords(match, rest) {
  return /[a-z][A-Z][a-z]*$/.test(match) && /^(?!s(?![a-z]))[a-z]/.test(rest);
}

/**
 * @param {readonly LeakFinding[]} findings
 * @returns {string}
 */
export function buildInternalLeakMessage(findings) {
  return [
    "Internal content leak detected:",
    ...findings.map(
      ({ file, token, line }) => `  ${file}: line ${line}: ${token}`,
    ),
    `Remedy: ${INTERNAL_LEAK_REMEDY}`,
  ].join("\n");
}

/**
 * @param {string} path
 * @param {string} glob
 * @returns {boolean}
 */
function matchesInternalPath(path, glob) {
  const parts = path.split("/");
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
}
