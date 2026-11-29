import { PDA_HELD_CODES } from "../runner-vocabulary.js";

/** Storage-neutral vocabulary for an event detector's grouped read. */
export type EventField = "sessionName" | "jobId" | "rawEvent" | "rawSubtype" | "state" | "runtime" | "generation" | "deliveryStatus";
export type EventPredicate =
  | { readonly kind: "always" }
  | { readonly kind: "equal" | "is"; readonly field: EventField; readonly value: string; readonly fallback?: string }
  | { readonly kind: "oneOf"; readonly field: EventField; readonly values: readonly string[]; readonly fallback?: string }
  | { readonly kind: "and" | "or"; readonly terms: readonly EventPredicate[] }
  | { readonly kind: "not"; readonly term: EventPredicate }
  | { readonly kind: "nodeRefSuffix"; readonly suffixes: readonly string[] }
  | { readonly kind: "nextActivity"; readonly eventType: string; readonly withinHours: number; readonly candidate: EventPredicate;
      readonly valueWhen: EventPredicate; readonly valueField: EventField; readonly equals: string; readonly sameNode: boolean; readonly sameFields: readonly EventField[] };
export interface RsiEventExemption { readonly eventType: string; readonly subject: EventField; readonly predicate: EventPredicate }
export interface RsiEventPolicy {
  readonly eventType: string;
  readonly subject: EventField;
  readonly universe: EventPredicate;
  readonly hit: EventPredicate;
  readonly classes: readonly { readonly when: EventPredicate; readonly label: string | { readonly field: EventField } }[];
  readonly otherwise: string;
}
const eq = (field: EventField, value: string, fallback?: string): EventPredicate => ({ kind: "equal", field, value, ...(fallback === undefined ? {} : { fallback }) });
const is = (field: EventField, value: string): EventPredicate => ({ kind: "is", field, value });
const oneOf = (field: EventField, values: readonly string[], fallback?: string): EventPredicate => ({ kind: "oneOf", field, values, ...(fallback === undefined ? {} : { fallback }) });
const and = (...terms: EventPredicate[]): EventPredicate => ({ kind: "and", terms });
const or = (...terms: EventPredicate[]): EventPredicate => ({ kind: "or", terms });
const not = (term: EventPredicate): EventPredicate => ({ kind: "not", term });
export const RSI_BLIND_RUNTIMES = ["pi", "omp"] as const;
const coordinator: EventPredicate = { kind: "nodeRefSuffix", suffixes: ["/chief-of-staff", ":chief-of-staff"] };
export const RSI_COORDINATOR_EXEMPTION: RsiEventExemption = { eventType: "agent.activity", subject: "sessionName", predicate: and(eq("state", "needs_input"), coordinator) };
const piCompaction = and(eq("rawEvent", "active"), eq("rawSubtype", "compaction"), oneOf("runtime", ["pi", "omp"]));
const sessionStarts = ["startup", "resume", "compact", "clear"];
const activityStates = ["idle", "running", "needs_input", "unknown"];
const deliveryStatuses = ["ok", "failed", "retained"];

export const RSI_EVENT_POLICIES = {
  compactions: {
    eventType: "agent.activity", subject: "sessionName", universe: or(eq("rawEvent", "SessionStart"), piCompaction),
    hit: or(eq("rawSubtype", "compact"), piCompaction),
    classes: [{ when: piCompaction, label: "pi-compaction" }, { when: oneOf("rawSubtype", sessionStarts), label: { field: "rawSubtype" } }], otherwise: "other",
  },
  "permission-stalls": {
    eventType: "agent.activity", subject: "sessionName",
    universe: and(not(coordinator), not(oneOf("runtime", RSI_BLIND_RUNTIMES, ""))),
    hit: and(eq("state", "needs_input"), not(and(is("rawEvent", "Notification"), oneOf("rawSubtype", PDA_HELD_CODES, ""))),
      not(and(is("rawEvent", "PermissionRequest"), is("rawSubtype", "AskUserQuestion"))),
      not(and(is("rawEvent", "Notification"), { kind: "nextActivity", eventType: "agent.activity", withinHours: 12,
        candidate: or(eq("rawEvent", "PostToolUse"), eq("state", "needs_input")), valueWhen: eq("rawEvent", "PostToolUse"),
        valueField: "rawSubtype", equals: "AskUserQuestion", sameNode: true, sameFields: ["sessionName", "generation"] }))),
    classes: [{ when: oneOf("state", activityStates), label: { field: "state" } }], otherwise: "other",
  },
  "watchdog-failures": {
    eventType: "watchdog.evaluation_fired", subject: "jobId", universe: { kind: "always" }, hit: eq("deliveryStatus", "failed"),
    classes: [{ when: oneOf("deliveryStatus", deliveryStatuses), label: { field: "deliveryStatus" } }], otherwise: "other",
  },
} as const satisfies Record<string, RsiEventPolicy>;
