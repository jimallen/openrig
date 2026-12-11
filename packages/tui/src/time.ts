/** Absolute local presentation only. Source strings and ordering stay with the caller. */

/** workspaces-9z6: the zone an unset (or invalid) ui.timezone means, the host's own (TZ, else the system zone), read afresh on every
 *  call; UTC when the host names none Intl can use. It was a fixed America/Los_Angeles, nine hours off on a Berlin host. */
export function hostTimeZone(): string {
  let zone: unknown;
  try { zone = new Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { zone = undefined; }
  return validTimeZone(zone) ? zone : "UTC";
}

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || /^[+-]/.test(value)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; } catch { return false; }
}

export function displayTime(value: unknown, timeZone: string = hostTimeZone()): string {
  if (typeof value !== "string") return "time unknown";
  // SQLite datetime('now') is UTC. Zone-less ISO timestamps are ambiguous, not local time.
  const stamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
    ? value.replace(" ", "T") + "Z" : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(stamp)) return "time unknown";
  const calendarDay = new Date(stamp.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== stamp.slice(0, 10)
    || Number(stamp.slice(11, 13)) > 23) return "time unknown";
  const date = new Date(stamp);
  if (!Number.isFinite(date.getTime())) return "time unknown";
  const zone = validTimeZone(timeZone) ? timeZone : hostTimeZone();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short",
  }).formatToParts(date);
  const p = (name: string) => parts.find((part) => part.type === name)?.value ?? "?";
  return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")}:${p("second")} ${p("timeZoneName")}${zone !== timeZone ? " (timezone fallback)" : ""}`;
}

/** workspaces-9z6: a served time in the one local form, or the served value as it came when it is not a time (never "time unknown" in
 *  place of what the daemon said). */
export function localTime(value: string, timeZone: string): string {
  const shown = displayTime(value, timeZone);
  return shown === "time unknown" ? value : shown;
}

/** workspaces-9fa: a served field that holds a time, in the one local form. A value that is not a time shows as served; an absent
 *  one (null, undefined, "") shows `missing` when the caller names a word for it, else as served. */
export function servedTime(value: unknown, timeZone: string, missing?: string): string {
  if (missing !== undefined && (value === null || value === undefined || value === "")) return missing;
  return typeof value === "string" ? localTime(value, timeZone) : String(value);
}

/**
 * workspaces-9z6: the compact form of the daemon's posture line (seat-posture.ts formatPostureTime, "16:05Z" or "03-04 16:05Z"), in
 * `timeZone`: "08:05 PST" on the clock's own local day, else "03-04 08:05 PST"; with no clock (0) the date is always given. Minute
 * precision, as the daemon's. Null when the value is not a time.
 */
export function localClock(value: unknown, timeZone: string, nowMs = 0): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) return null;
  const zone = validTimeZone(timeZone) ? timeZone : hostTimeZone();
  const parts = (at: number) => {
    const all = new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" })
      .formatToParts(new Date(at));
    const p = (name: string) => all.find((part) => part.type === name)?.value ?? "?";
    return { day: `${p("month")}-${p("day")}`, time: `${p("hour")}:${p("minute")} ${p("timeZoneName")}` };
  };
  const at = parts(ms);
  return nowMs > 0 && at.day === parts(nowMs).day && Math.abs(nowMs - ms) < 86_400_000 ? at.time : `${at.day} ${at.time}`;
}

/** workspaces-9z6: a piece of the daemon's posture line (seat-posture.ts PostureLinePart): literal text, or the slot of one of the
 *  posture's own instants. */
export type PostureLinePart = { text: string } | { instant: "at" | "toolStartedAt" };

/** The served parts when every one is well formed, else null (an older daemon serves none). */
export function postureLineParts(value: unknown): PostureLinePart[] | null {
  if (!Array.isArray(value)) return null;
  const parts: PostureLinePart[] = [];
  for (const part of value as unknown[]) {
    if (part === null || typeof part !== "object") return null;
    const fields = part as Record<string, unknown>;
    if (typeof fields["text"] === "string") parts.push({ text: fields["text"] });
    else if (fields["instant"] === "at" || fields["instant"] === "toolStartedAt") parts.push({ instant: fields["instant"] });
    else return null;
  }
  return parts;
}

/**
 * workspaces-9z6: the daemon's posture line with each of its times built from its OWN instant in `timeZone` (localClock), from the
 * structured parts the daemon serves; never by matching text, where two instants can print the same UTC token (verify-qa: a tool
 * start and a later hook both "08:11Z" across the LA fall-back). With no parts, or a slot whose instant is not a time, the daemon's
 * line is shown as served.
 */
export function localPostureLine(line: string, parts: PostureLinePart[] | null, instants: { at?: string | null | undefined; toolStartedAt?: string | null | undefined },
  timeZone: string, nowMs = 0): string {
  if (!parts) return line;
  let out = "";
  for (const part of parts) {
    if ("text" in part) { out += part.text; continue; }
    const local = localClock(instants[part.instant], timeZone, nowMs);
    if (local === null) return line;
    out += local;
  }
  return out;
}

export function resolveTimeZone(setting: unknown, readWarning = false): { timeZone: string; warning: string | null } {
  const timeZone = validTimeZone(setting) ? setting : hostTimeZone();
  return { timeZone, warning: validTimeZone(setting) && !readWarning ? null
    : `ui.timezone unavailable or invalid; using ${timeZone}. Run timezone for correction.` };
}
