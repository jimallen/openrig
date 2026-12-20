// workspaces-43k2.99 (F201, HEX-002): when a process began, in the domain's own words.
//
// The process table (domain/process-table.ts) hands the domain a ProcessStartInstant: epoch ms, the instant the OS dated the
// process to. Reading the OS's text (`ps -o lstart=`, locale-bound) is the ps adapters' work (adapters/ps-lstart.ts); no domain
// module reads ps output.
//
// The domain stores a process's start as the start half of its identity (`pid` + start), a ProcessStartStamp. Its text layout is
// the C-locale layout ps once handed the domain ("Wed Nov  4 16:48:27 2026", local time, to the second). That layout is now the
// domain's persisted format, written and read only by the codec below, and it stays byte-identical so every identity already
// stored (sessions.resume_launch_process, sessions.resume_rotated_process, the restart-in-place record) reads as it always did:
// no migration, and an older daemon reads a newer record unchanged.

/** The instant a process began, as the OS dated it: epoch ms, finite. Born only in processStartInstantOrNull. */
export type ProcessStartInstant = number & { readonly __processStartInstant: unique symbol };

/** The instant of epoch ms, or null when it is not a finite number. */
export function processStartInstantOrNull(epochMs: number): ProcessStartInstant | null {
  return Number.isFinite(epochMs) ? epochMs as ProcessStartInstant : null;
}

/**
 * workspaces-pocg.15 (ruling 2026-12-01 16:36Z, option a): the start half of a process's identity (`pid` + start), as the domain
 * wrote it from a process-table instant (processStartStampOf) or as a stored identity holds it. It is a value object, not a
 * moment: it is compared as text (sameProcessIdentity), never ordered as an Instant, so an Instant, an id or a free string cannot
 * stand in for it. A pure brand: born only in processStartStampOrNull and processStartStampOf.
 *
 * Minted in the domain, not an adapter (CoS 2026-12-01 18:55Z, F2 option 1). The remaining debt that ruling named is stored
 * identity read by SQL in four domain modules (restore-orchestrator, seat-attention-reconciler, seat-identity-reconciler,
 * session-transport) through claudeResumeRotation.
 */
export type ProcessStartStamp = string & { readonly __processStartStamp: unique symbol };

/** The stamp of a start string, or null when there is none (absent or empty). It accepts every start the base accepted, any non-empty
 *  text (F3, CoS 2026-12-01 18:54Z: comparisons unchanged), and keeps it as written: it never validates the shape and never rewrites. */
export function processStartStampOrNull(text: string | null | undefined): ProcessStartStamp | null {
  return typeof text === "string" && text !== "" ? text as ProcessStartStamp : null;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Stamp codec, write side: the second an instant falls in, in the stored layout (local time, the day padded to two columns). */
export function processStartStampOf(instant: ProcessStartInstant): ProcessStartStamp {
  const d = new Date(Math.floor(instant / 1000) * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${DAYS[d.getDay()] ?? "(unknown)"} ${MONTHS[d.getMonth()] ?? "(unknown)"} ${String(d.getDate()).padStart(2, " ")} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${String(d.getFullYear())}` as ProcessStartStamp;
}

/** Stamp codec, read side: the instant (the start of its second) a stored stamp names, or null when the text is not in the stored
 *  layout. It reads stored identities, never OS output. */
export function instantOfProcessStartStamp(stamp: string): ProcessStartInstant | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d+)\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})$/.exec(stamp.trim());
  if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined || m[4] === undefined) return null;
  return processStartInstantOrNull(Date.parse(`${m[1]} ${m[2]}, ${m[4]} ${m[3]}`));
}
