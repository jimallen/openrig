import type { CrashCartRenderOpts } from "./crash-cart/from-emit.js";
import { localLines, type LocalReadingState } from "./local-reading-lines.js";
import type { Action } from "./types.js";
import { plainWords } from "./words.js";

// workspaces-egy6.3: the Start screen's state shape and its words. Pure: render.ts reads this module, never startup.ts (the controller: the daemon
// client, the crash-cart probe, the local reader's process).

export interface StartupObserved { state: string; detail: string; sessionName: string }
export interface StartupSeat {
  logicalId: string; nodeId: string; runtime: string | null; model: string | null;
  revision: string; hasHistory: boolean; intendedAction: string; reason?: string;
  freshRequired: boolean; tokenState: string;
  freshAllowed?: boolean; prerequisite?: string | undefined; contextPending?: boolean;
  observed: StartupObserved;
}
export interface StartupRig { rigId: string; rigName: string; seats: StartupSeat[] }
export interface StartupPrerequisites { codex: string; claudeCode: string }

type FieldRules<T> = { [K in keyof T]-?: {
  required: undefined extends T[K] ? false : true;
  valid: (value: unknown) => value is Exclude<T[K], undefined>;
} };
// A type guard for a narrower type is assignable to one for a wider type. Require
// both directions so a widened declaration cannot outgrow its validator.
type ExactFieldRules<T, R extends FieldRules<T>> = { [K in keyof R]: K extends keyof T
  ? R[K] extends { valid: (value: unknown) => value is infer V }
    ? [Exclude<T[K], undefined>] extends [V] ? unknown : { readonly __validator_must_match_field__: K }
    : never
  : never };
function exactFields<T>() {
  return <R extends FieldRules<T>>(rules: R & ExactFieldRules<T, R>): R => rules;
}
const stringField = (value: unknown): value is string => typeof value === "string";
const booleanField = (value: unknown): value is boolean => typeof value === "boolean";
const nullableStringField = (value: unknown): value is string | null => value === null || typeof value === "string";
function matchesFields<T>(value: unknown, rules: FieldRules<T>): value is T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const [key, rule] of Object.entries<{ required: boolean; valid: (value: unknown) => boolean }>(rules)) {
    if (!Object.hasOwn(record, key)) { if (rule.required) return false; continue; }
    if (!rule.valid(record[key])) return false;
  }
  return true;
}
const observedRules = exactFields<StartupObserved>()({
  state: { required: true, valid: stringField }, detail: { required: true, valid: stringField }, sessionName: { required: true, valid: stringField },
} satisfies FieldRules<StartupObserved>);
export function isStartupObserved(value: unknown): value is StartupObserved { return matchesFields<StartupObserved>(value, observedRules); }
const seatRules = exactFields<StartupSeat>()({
  logicalId: { required: true, valid: stringField }, nodeId: { required: true, valid: stringField }, runtime: { required: true, valid: nullableStringField },
  model: { required: true, valid: nullableStringField }, revision: { required: true, valid: stringField }, hasHistory: { required: true, valid: booleanField },
  intendedAction: { required: true, valid: stringField }, reason: { required: false, valid: stringField }, freshRequired: { required: true, valid: booleanField },
  tokenState: { required: true, valid: stringField }, freshAllowed: { required: false, valid: booleanField }, prerequisite: { required: false, valid: stringField },
  contextPending: { required: false, valid: booleanField }, observed: { required: true, valid: isStartupObserved },
} satisfies FieldRules<StartupSeat>);
export function isStartupSeat(value: unknown): value is StartupSeat { return matchesFields<StartupSeat>(value, seatRules); }
const seatArray = (value: unknown): value is StartupSeat[] => Array.isArray(value) && value.every(isStartupSeat);
const rigRules = exactFields<StartupRig>()({
  rigId: { required: true, valid: stringField }, rigName: { required: true, valid: stringField }, seats: { required: true, valid: seatArray },
} satisfies FieldRules<StartupRig>);
export function isStartupRig(value: unknown): value is StartupRig { return matchesFields<StartupRig>(value, rigRules); }
const prerequisiteRules = exactFields<StartupPrerequisites>()({
  codex: { required: true, valid: stringField }, claudeCode: { required: true, valid: stringField },
} satisfies FieldRules<StartupPrerequisites>);
export function isStartupPrerequisites(value: unknown): value is StartupPrerequisites { return matchesFields<StartupPrerequisites>(value, prerequisiteRules); }
export interface StartupState {
  connection: "probing" | "up" | "down" | "unverified";
  local?: LocalReadingState | undefined;
  open: boolean; busy: boolean; page: "probe" | "down" | "unavailable" | "rigs" | "seats" | "kernel" | "confirm";
  target: string; home: string; notice: string; detail: string; expanded: boolean;
  selected: number; scroll: number; rigs: { id: string; name: string }[];
  rig?: StartupRig | undefined; probe?: CrashCartRenderOpts | undefined; freshBlocked?: string | undefined; recoveryRefused?: boolean;
  prerequisites?: StartupPrerequisites;
  consent?: { rigId: string; seat: StartupSeat } | undefined;
}

/** workspaces-0q2g: a seat's observed startup state (routes/startup.ts observeSeat: running, stopped, unverified,
 * transport_unavailable, attention_required) in words. A seat that needs a person reads "needs you", as on every other screen. */
function seatStateWord(state: string): string {
  return state === "attention_required" ? "needs you" : plainWords(state);
}

const INTENDED_ACTION_WORDS: Readonly<Record<string, string>> = {
  "resume-original": "ready to resume",
  "fresh-primed": "fresh start",
  "awaiting-decision": "will ask before fresh",
};

/** workspaces-0q2g review N1: what startup intends for a seat with history (restore-plan-preview.ts intendedAction), in the
 * words `rig start` uses for the same plan (cli start.ts). An action the daemon adds later reads with spaces. */
function intendedActionWords(action: string): string {
  return INTENDED_ACTION_WORDS[action] ?? action.replaceAll("-", " ");
}

export function startupLines(s: StartupState, timeZone?: string): { text: string; action?: Action }[] {
  const button = (text: string, key: string) => ({ text, action: { type: "startup" as const, key } });
  const lines: { text: string; action?: Action }[] = [
    { text: "OpenRig · Start and return" }, { text: `Daemon: ${s.target}` }, { text: "" }, { text: s.notice }, { text: "" },
  ];
  if (s.recoveryRefused) return [...lines, { text: "Recovery stopped. Resolve the refusal before restarting the TUI." }];
  lines.push(button("?  Help", "?"), button("w  Skip startup · ordinary views", "w"));
  lines.push(button("L  Local reading · Specs and intent", "L"));
  if (s.page === "down" || s.page === "unavailable") lines.push({ text: "In your terminal: rig doctor · rig doctor --help" });
  if (s.local) return localLines(s.local, timeZone);
  if (s.busy) return [...lines, { text: "Working… repeated input will not start another operation." }, { text: "Esc Back / skip · q Quit; an accepted operation continues." }];
  if (s.page === "down") lines.push(button("Enter / s  Start daemon; choose seats next", "s"));
  if (s.page === "rigs") {
    s.rigs.forEach((r, i) => lines.push(button(`${i === s.selected ? "▶" : " "} ${r.name}${r.name === "kernel" ? " · recommended first" : ""}`, `select:${String(i)}`)));
    if (!s.rigs.some((r) => r.name === "kernel")) lines.push(button("k  Set up kernel (operator recommended)", "k"));
    if (s.rigs.length) lines.push(button("Enter  Choose seats in selected rig", "enter"));
  }
  if (s.page === "kernel") {
    lines.push({ text: "Choose the runtime for this new kernel. No model or credential will be changed." });
    lines.push(button(`c  Codex · ${s.prerequisites?.codex ?? "unavailable"}`, "c"), button(`l  Claude Code · ${s.prerequisites?.claudeCode ?? "unavailable"}`, "l"));
    lines.push({ text: "Unavailable means installation/authentication needs repair before setup." });
  }
  if (s.page === "seats" && s.rig) {
    lines.push({ text: `${s.rig.rigName} · choose one seat; unselected seats remain unchanged` });
    s.rig.seats.forEach((seat, i) => lines.push(button(`${i === s.selected ? "▶" : " "} ${seat.logicalId} · ${seatStateWord(seat.observed.state)} · ${seat.hasHistory ? intendedActionWords(seat.intendedAction) : "new seat"}`, `select:${String(i)}`)));
    if (s.rig.seats.some((seat) => seat.observed.state === "transport_unavailable")) lines.push(button("t  Start terminal service (no seats); then inspect recovery choices", "t"));
    const seat = s.rig.seats[s.selected];
    if (seat) {
      lines.push({ text: "" }, { text: `${seat.logicalId} · ${seat.runtime ?? "unknown"} · model ${seat.model ?? "configured default"}` },
        { text: seat.prerequisite ?? (seat.observed.state === "running" && seat.contextPending
          ? "This fresh conversation is waiting for its configured context. Press c to finish that delivery."
          : ["running", "attention_required", "unverified"].includes(seat.observed.state) ? seat.observed.detail : seat.reason ?? seat.observed.detail) },
        button(seat.observed.state === "running" ? "Enter  Open live work" : seat.observed.state === "attention_required" ? "Enter  Inspect this existing runtime" : `Enter  ${seat.hasHistory ? "Resume previous conversation" : "Start this new seat"}`, "enter"));
      if (["running", "attention_required"].includes(seat.observed.state)) lines.push(button("o  Open native terminal here · detach to return (default Ctrl-b, d)", "o"));
      if (seat.contextPending) lines.push(button("c  Finish configured context after resolving the native prerequisite", "c"));
      if (seat.hasHistory && seat.freshAllowed !== false && !s.freshBlocked) lines.push(button("f  Consider a fresh conversation…", "f"));
    }
  }
  if (s.page === "confirm" && s.consent) {
    lines.push({ text: `Start a NEW conversation for ${s.consent.seat.logicalId}?` },
      { text: "It will not contain the old conversation. The old history is retained; configured context and durable duties will be re-primed." },
      { text: "This decision applies only to this seat and the state just inspected." },
      button("y  Confirm this fresh start", "y"), button("Esc  Decline; leave stopped", "escape"));
  }
  lines.push(button("r  Refresh actual state", "r"), button("d  Diagnostic details", "d"), button("Esc  Back / decline", "escape"), { text: "↑↓ choose · q quit · S opens startup from ordinary work" });
  // workspaces-yl3 review N1: one screen line per line of the details, never a line with newlines inside it
  if (s.expanded) lines.push({ text: "" }, { text: `Instance: ${s.home}` },
    ...(s.detail || (s.rig?.seats[s.selected] ?? s.probe ? JSON.stringify(s.rig?.seats[s.selected] ?? s.probe) : "No diagnostic details were served.")).split("\n").map((text) => ({ text })));
  return lines;
}
