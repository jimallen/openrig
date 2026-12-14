// OPR.0.5.3.5 mini-req 7 (Q2 + Q2-Amendment 1) — the seat recap store.
//
// The AUTHORED recap: decisions-with-rationale written by the outgoing occupant
// at the boundary, extending the shipped from-record boot recap's name (the Q2
// unify-what-exists ruling — predecessor-recap-resolver.ts remains the
// transcript-derived sibling). SEAT-HOMED beside LEARNED (Q2-Amendment 1(a):
// the recap is POSITION knowledge, unshareable by construction — a
// library-homed recap would be position knowledge on the portable shelf).
// RETENTION (1(b)): superseded-chain versioning — the newest recap is
// RECAP.md, predecessors stay byte-preserved under recap-superseded/ in the
// seat directory, cleaned by seat-directory lifecycle, NEVER by library
// curation; no librarian job is created.
//
// Two validation altitudes, deliberately different:
// - ADDRESSABILITY is the one HARD gate on write: the recap is composed by
//   address (seat:RECAP.md#...), so an unaddressable recap (duplicate header
//   paths, unterminated fence) would fail every handover profile downstream,
//   silently late. Structural, not prose-shaped.
// - The AUTHORING CONTRACT validates ADVISORY on its CHECKABLE subset only:
//   findings flag for review, never gate the boundary (the D2 pattern). The
//   contract's semantic halves (temporal order, derived-values-as-commands)
//   are not mechanically checkable and are NOT pretended at.

import { join } from "node:path";
import type { SeatRecapShelf } from "./seat-recap-ports.js";
import { validateMarkdownAddressability, parseMarkdownSections } from "../markdown-address.js";
import { parseSessionName } from "../session-name.js";

export const RECAP_FILENAME = "RECAP.md";
const CHAIN_DIRNAME = "recap-superseded";

export class RecapWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecapWriteError";
  }
}

export interface RecapChainEntry {
  /** Absolute path of the superseded recap. */
  path: string;
  /** The supersession timestamp encoded in the filename (ms epoch). */
  supersededAtMs: number;
  /** Same-millisecond disambiguator (1 for the bare name, 2+ for -N suffixes). */
  sequence: number;
}

/** The archive file name for a superseded recap: the ONE definition the writer hands the shelf and the chain reader parses back. */
export function archiveName(stamp: string, counter: number): string {
  return `RECAP-${stamp}${counter === 1 ? "" : `-${String(counter)}`}.md`;
}

/** Write the seat's current recap, superseding any existing one into the
 *  chain. The gate is ADDRESSABILITY only — never prose shape. */
export function writeSeatRecap(shelf: SeatRecapShelf, opts: { seatDir: string; content: string; now?: () => number }): void {
  const findings = validateMarkdownAddressability(opts.content);
  if (findings.length > 0) {
    throw new RecapWriteError(
      `recap is not addressable and could never compose (seat:${RECAP_FILENAME}#... would fail every ` +
        `handover profile): ${findings.map((f) => f.kind === "unterminated-fence" ? `unterminated fence at line ${String(f.line)}` : `${f.kind} '${"headerPath" in f ? f.headerPath : ""}'`).join("; ")}. ` +
        `Fix the structure (duplicate header paths / unterminated fences); prose shape is never gated.`,
    );
  }
  const now = opts.now ?? Date.now;
  // The clock is read once, and only when a recap is actually superseded.
  let stamp: string | undefined;
  shelf.publishCurrent(opts.seatDir, opts.content, {
    currentName: RECAP_FILENAME,
    chainDirName: CHAIN_DIRNAME,
    archiveNameFor: (attempt) => {
      stamp ??= String(now()).padStart(15, "0");
      return archiveName(stamp, attempt);
    },
  });
}

/** The superseded chain, oldest first. Empty when no recap was ever superseded. */
export function listRecapChain(shelf: SeatRecapShelf, seatDir: string): RecapChainEntry[] {
  const chainDir = join(seatDir, CHAIN_DIRNAME);
  return shelf.chainFileNames(seatDir, CHAIN_DIRNAME)
    .map((name) => {
      const m = /^RECAP-(\d+)(?:-(\d+))?\.md$/.exec(name);
      return m
        ? { path: join(chainDir, name), supersededAtMs: Number(m[1]), sequence: m[2] ? Number(m[2]) : 1 }
        : null;
    })
    .filter((e): e is RecapChainEntry => e !== null)
    .sort((a, b) => a.supersededAtMs - b.supersededAtMs || a.sequence - b.sequence);
}

export type RecapContractFinding =
  | { kind: "no-decisions-section" }
  | { kind: "nonstandard-unverified-marker"; line: number };

/** The authoring contract's CHECKABLE subset (Q2): decisions-with-rationale has
 *  a structural proxy (a decisions-titled section exists); the UNVERIFIED
 *  marker has a canonical grammar (`UNVERIFIED:` uppercase) that must stay
 *  findable — a variant marker hides exactly the fact it exists to flag.
 *  Advisory: findings, never throws. */
export function validateRecapContract(content: string): RecapContractFinding[] {
  const findings: RecapContractFinding[] = [];
  const sections = parseMarkdownSections(content);
  const hasDecisions = sections.some((s) => s.headerPath[s.headerPath.length - 1]!.includes("decision"));
  if (!hasDecisions) findings.push({ kind: "no-decisions-section" });
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/unverified/i.test(line) && !line.includes("UNVERIFIED:")) {
      findings.push({ kind: "nonstandard-unverified-marker", line: i });
    }
  }
  return findings;
}

/** BUILD FOLLOW-UP (r1 verdict bb00e850; row 17015088) — the authored-recap
 *  pointer resolution, ONE-HOMED here beside the store it reads, parsing the
 *  seat ref through the CANONICAL parseSessionName (first-@ split, the
 *  documented greedy-rig ruling) — never a second parser. Safety floor
 *  preserved: an unresolved or non-canonical ref fails with a LABELED reason
 *  carrying what was tried; fuzzy-matching another seat's directory would hand
 *  a successor a DIFFERENT occupant's decisions, which is strictly worse than
 *  honest absence. */
export function resolveAuthoredRecapPointer(
  shelf: SeatRecapShelf,
  seatRef: string,
  topologyRoot: string,
): { address: string; chainLength: number } | { absentReason: string } {
  const parsed = parseSessionName(seatRef);
  if (parsed.kind !== "canonical") {
    return { absentReason: `seat ref '${seatRef}' did not parse as canonical <seat>@<rig> (parse verdict: ${parsed.kind}) — authored recap not resolved, never guessed` };
  }
  const seatDir = join(topologyRoot, "rigs", parsed.rig, "seats", parsed.member);
  if (!shelf.hasCurrent(seatDir, RECAP_FILENAME)) {
    return { absentReason: `no ${RECAP_FILENAME} on the seat tree (${seatDir}) — the predecessor never wrote one` };
  }
  return { address: `seat:${RECAP_FILENAME}`, chainLength: listRecapChain(shelf, seatDir).length };
}
