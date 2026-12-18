import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import fs from "node:fs";
import { parse } from "yaml";
import { StreamClassificationWorker, ClassifierLeaseError, ClassificationAttemptError, ProjectClassifierError,
  LABEL_FIELDS, type WorkerOptions, type ClassificationCandidates, type ClassificationDecision, type WakeResult } from "@openrig/daemon/stream-classifier";
import { instantOf, type Clock } from "@openrig/daemon/stored-time";
import type { DaemonClient } from "../client.js";
import { formatHumanRefusal, isDaemonResponseOk, isGuidedRedirect } from "../daemon-refusal.js";

type Client = Pick<DaemonClient, "get" | "post">;
export interface WakeOptions { project: string; taxonomy: string; classifierVersion: string; evidenceEpoch: string; decisions?: string; limit?: string; json?: boolean }
interface SourceSnapshot {
  occupant: { session: string; nodeId: string; generation: string; rigId: string };
  version: string; observedAt: string; unavailable: string[];
  sources: { project: unknown; scopes: {id: string; source: string; hash: string}[];
    roster: {session: string; nodeId: string; generation: string}[];
    recent: {streamItemId: string; body: string; evidenceRef: string}[] };
}
type SourceSnapshotWire = Omit<SourceSnapshot, "occupant"> & {
  occupant?: SourceSnapshot["occupant"] | null;
};
type WireDecision =
  | (Omit<Extract<ClassificationDecision, { kind: "classify" }>, "labels"> & {
    labels?: Extract<ClassificationDecision, { kind: "classify" }>["labels"] | null;
  })
  | Exclude<ClassificationDecision, { kind: "classify" }>;
const hash = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
function localText(file: string): string {
  if (fs.statSync(file).size > 1024 * 1024) throw Error("worker input exceeds 1 MiB");
  const text = fs.readFileSync(file, "utf8");
  if (Buffer.byteLength(text) > 1024 * 1024) throw Error("worker input exceeds 1 MiB");
  return text;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function trimmedField(record: Record<string, unknown> | null, key: string): string | null {
  if (record === null) return null;
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
export class ProjectWorkerRefusal extends Error {
  readonly whatToDo: string;
  readonly status: number;
  readonly body?: unknown;
  constructor(message: string, whatToDo: string, status = 403, body?: unknown) {
    super(message);
    this.whatToDo = whatToDo;
    this.status = status;
    this.body = body;
  }
}
function response<T>(r: {status: number; data: T}): T {
  const record = isRecord(r.data) ? r.data : null;
  if (isGuidedRedirect(r)) {
    throw new ProjectWorkerRefusal(formatHumanRefusal(r.data, r.status), trimmedField(record, "what_to_do") ?? "", r.status, r.data);
  }
  const todo = trimmedField(record, "what_to_do");
  if (todo !== null) {
    const code = trimmedField(record, "error") ?? "daemon_refusal";
    const message = trimmedField(record, "what_failed") ?? trimmedField(record, "message") ?? code;
    throw new ProjectWorkerRefusal(`${code}: ${message}`, todo, r.status, r.data);
  }
  if (isDaemonResponseOk(r)) return r.data;
  const code = trimmedField(record, "error") ?? "http_error";
  const message = trimmedField(record, "what_failed") ?? trimmedField(record, "message") ?? code;
  if (code.startsWith("lease_") || ["no_active_lease", "occupant_changed", "occupant_unavailable"].includes(code)) throw new ClassifierLeaseError(code, message);
  if (code.startsWith("attempt_") || code === "already_classified") throw new ClassificationAttemptError(code, message);
  if (code === "idempotency_violation") throw new ProjectClassifierError(code, message);
  throw Error(`${code}: ${message}`);
}

export interface TaxonomyField { question: string; values: Record<string, unknown> }
/** The stream items still eligible for this classifier version and evidence epoch, one page. */
export interface EligibleStreamItems { items: { streamItemId: string }[]; nextAfterSortKey: string | null }
/** The taxonomy a wake classifies against, read from the occupant's own file. */
export interface PreparedTaxonomy { version: string; source: string; hash: string; questions: Record<string, TaxonomyField> }
/** Everything one wake needs before it starts: the source snapshot, the candidates, the taxonomy and the eligible page. */
export interface PreparedWorker { snapshot: SourceSnapshot; candidates: ClassificationCandidates; taxonomy: PreparedTaxonomy; eligible: EligibleStreamItems }
interface ProjectWakeCommon {
  occupant: SourceSnapshot["occupant"]; candidateSetVersion: string; evidenceEpoch: string; result: WakeResult;
  what_to_do?: string; registered: boolean; sourceSnapshot: SourceSnapshot;
}
/** A foreground experiment wake: decided by the experiment, never registered for another wake. */
export interface ExperimentWakeOutcome extends ProjectWakeCommon { nextCommand: null; wakeRequest: null; continuation: string }
/** A wake on the occupant's decisions packet: the next command to run, and the wake descriptor when a lease was held. */
export interface DecisionsWakeOutcome extends ProjectWakeCommon { nextCommand: string[]; wakeRequest: unknown }
export type ProjectWakeOutcome = ExperimentWakeOutcome | DecisionsWakeOutcome;

export async function prepareWorker(client: Client, opts: WakeOptions, read: typeof localText = localText): Promise<PreparedWorker> {
  const limit = Number(opts.limit ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error("limit must be an integer in 1..100");
  const text = read(opts.taxonomy);
  const taxonomy: unknown = parse(text);
  if (!isRecord(taxonomy) || typeof taxonomy["version"] !== "string" || !taxonomy["version"].trim()) throw Error("taxonomy version is required");
  const taxonomyVersion = taxonomy["version"];
  const rawFields = isRecord(taxonomy["fields"]) ? taxonomy["fields"] : {};
  const rawSnapshot = response(await client.get<SourceSnapshotWire>(`/api/projects/worker-sources?project=${encodeURIComponent(opts.project)}`));
  const occupant = rawSnapshot.occupant;
  if (!occupant?.session || !occupant.generation || !occupant.nodeId) throw Error("real classifier occupant unavailable");
  const snapshot: SourceSnapshot = { ...rawSnapshot, occupant };
  const values: ClassificationCandidates["values"] = {classificationType: [], classificationUrgency: [], classificationMaturity: [], classificationConfidence: [], classificationDestination: [], area: [], scopeRef: []};
  const questions: Record<string, TaxonomyField> = {};
  for (const [input, output] of [["kind","classificationType"],["urgency","classificationUrgency"],["maturity","classificationMaturity"],["area","area"]] as const) {
    const field = rawFields[input];
    if (!isRecord(field) || typeof field["question"] !== "string" || !isRecord(field["values"])) throw Error(`taxonomy ${input} question/values unavailable`);
    questions[input] = { question: field["question"], values: field["values"] };
    values[output] = Object.keys(field["values"]);
  }
  values.scopeRef = snapshot.sources.scopes.map(x => x.id);
  values.classificationDestination = [...snapshot.sources.roster.map(x => x.session), "pool"];
  const candidates: ClassificationCandidates = {
    version: hash(JSON.stringify({sourceVersion: snapshot.version, taxonomyHash: hash(text), values})), values,
    duplicateCandidates: snapshot.sources.recent.map(x => ({streamItemId: x.streamItemId, evidenceRef: x.evidenceRef})), relatedRefs: [],
  };
  const query = new URLSearchParams({classifierVersion: opts.classifierVersion, taxonomyVersion, evidenceEpoch: opts.evidenceEpoch, limit: opts.limit ?? "20", expectedOccupant: occupant.generation});
  const eligible = response(await client.get<EligibleStreamItems>(`/api/projects/eligible?${query.toString()}`));
  return {snapshot, candidates, taxonomy: {version: taxonomyVersion, source: opts.taxonomy, hash: hash(text), questions}, eligible};
}

/** The receiving entry for one occupant-owned bounded wake. No automatic registration. */
export async function runProjectWake(client: Client, opts: WakeOptions, read: typeof localText = localText, experiment?: {
  decide: (prepared: Awaited<ReturnType<typeof prepareWorker>>) => WorkerOptions["classify"];
  signal: AbortSignal; shouldStop: () => boolean; timeoutMs: number;
}): Promise<ProjectWakeOutcome> {
  const prepared = await prepareWorker(client, opts, read);
  const {snapshot, candidates, taxonomy} = prepared;
  const {session, generation} = snapshot.occupant;
  const suffix = (url: string) => `${url}${url.includes("?") ? "&" : "?"}expectedOccupant=${encodeURIComponent(generation)}`;
  let refusalHint: string | undefined;
  let guidedRefusal: ProjectWorkerRefusal | undefined;
  function rememberRefusal<T>(result: { status: number; data: T }): T {
    try { return response(result); }
    catch (error) {
      if (error instanceof ProjectWorkerRefusal) {
        refusalHint = error.whatToDo;
        guidedRefusal = error;
      }
      throw error;
    }
  }
  const get = async <T>(url: string): Promise<T> => {
    if (guidedRefusal) throw guidedRefusal;
    return rememberRefusal(await client.get<T>(suffix(url)));
  };
  const post = async <T>(url: string, body: unknown): Promise<T> => {
    if (guidedRefusal) throw guidedRefusal;
    return rememberRefusal(await client.post<T>(suffix(url), body));
  };
  const packet = opts.decisions ? JSON.parse(read(opts.decisions)) as {
    candidateSetVersion: string; decisions: {streamItemId: string; bodyHash: string; decision?: WireDecision | null}[];
  } : null;
  if (packet && (!Array.isArray(packet.decisions) || packet.decisions.length > 100 || new Set(packet.decisions.map(x => x.streamItemId)).size !== packet.decisions.length)) throw Error("decisions must contain at most 100 unique stream item IDs");
  if (!experiment && (packet?.candidateSetVersion !== candidates.version)) throw Error("fresh decisions bound to this candidateSetVersion are required; no attempts started");
  if (experiment && packet) throw Error("choose one source of decisions");
  const systemClock: Clock = { now: () => instantOf(new Date()) };
  const monotonicClock = { nowMs: () => performance.now() };
  const worker = new StreamClassificationWorker({
    clock: systemClock,
    monotonicClock,
    session, classifierVersion: opts.classifierVersion, taxonomyVersion: taxonomy.version, evidenceEpoch: opts.evidenceEpoch,
    candidates, pageSize: Number(opts.limit ?? 20),
    ...(experiment ? {signal: experiment.signal, shouldStop: experiment.shouldStop, requestTimeoutMs: experiment.timeoutMs} : {}),
    leases: {
      evaluateDeadness: () => null, // acquire uses the existing evaluated-acquire transaction path.
      acquire: actor => post("/api/projects/lease/acquire", {classifierSession: actor, evaluateDeadnessFirst: true}),
      requireActiveHolder: (_actor, id) => get(`/api/projects/lease?expectedLeaseId=${encodeURIComponent(id ?? "")}`),
      heartbeat: (id, actor) => post("/api/projects/lease/heartbeat", {leaseId: id, classifierSession: actor}),
    },
    attempts: {
      eligible: input => get(`/api/projects/eligible?${new URLSearchParams(Object.entries(input).filter(([,v]) => v !== undefined).map(([k,v]): [string, string] => [k,String(v)])).toString()}`),
      begin: input => post("/api/projects/attempts/begin", input),
      abstain: input => post(`/api/projects/attempts/${encodeURIComponent(input.attemptId)}/abstain`, input),
      fail: input => post(`/api/projects/attempts/${encodeURIComponent(input.attemptId)}/fail`, input),
    },
    classifier: {classify: input => post("/api/projects/project", input)},
    stream: {getById: id => get(`/api/stream/${encodeURIComponent(id)}`)},
    classify: experiment ? experiment.decide(prepared) : request => {
      if (snapshot.unavailable.length) return Promise.resolve({kind: "abstain", reason: `candidate sources unavailable: ${snapshot.unavailable.join("; ")}`});
      if (packet?.candidateSetVersion !== candidates.version) return Promise.resolve({kind: "abstain", reason: "decisions unavailable for this candidate snapshot"});
      const selected = packet.decisions.find(x => x.streamItemId === request.item.streamItemId && x.bodyHash === hash(request.item.body));
      if (!selected?.decision) return Promise.resolve({kind: "abstain", reason: "decision unavailable for exact stream item bytes"});
      const decision = selected.decision;
      if (decision.kind === "classify") {
        const labels = decision.labels;
        if (!labels || LABEL_FIELDS.some(field => {
          const val = labels[field];
          return val != null && !candidates.values[field].includes(val);
        })) return Promise.resolve({kind: "abstain", reason: "selected label candidate unavailable"});
        if (labels.duplicateOfStreamItemId != null && !candidates.duplicateCandidates.some(x => x.streamItemId === labels.duplicateOfStreamItemId && x.evidenceRef === labels.duplicateEvidenceRef)) return Promise.resolve({kind: "abstain", reason: "positive duplicate evidence unavailable"});
        return Promise.resolve({ ...decision, labels });
      }
      return Promise.resolve(decision);
    },
  } satisfies WorkerOptions);
  const result = await worker.wake();
  if (guidedRefusal) throw guidedRefusal;
  // Descriptor only. A message requests this entry; it never executes a wake by itself.
  let wakeRequest: unknown = null;
  // A copied argument vector, never an interpolated shell command. The occupant still owns judgment.
  const nextCommand = ["rig", "project", "candidates", "--project", opts.project, "--taxonomy", opts.taxonomy,
    "--classifier-version", opts.classifierVersion, "--evidence-epoch", opts.evidenceEpoch, "--limit", opts.limit ?? "20", "--json"];
  try {
    if (experiment) return {occupant: snapshot.occupant, candidateSetVersion: candidates.version, evidenceEpoch: opts.evidenceEpoch,
      result, ...(refusalHint ? {what_to_do: refusalHint} : {}), nextCommand: null, wakeRequest: null, registered: false, sourceSnapshot: snapshot,
      continuation: "Foreground experiment only; no automatic retry or wake registration. Inspect this result before another explicit run."};
    const descriptor = worker.wakeRegistration(session, generation);
    descriptor.specYaml = JSON.stringify({target: {session}, message: `Run ${JSON.stringify(nextCommand)} as an argument vector, read the exact eligible stream items with rig stream show, then supply source-bound decisions to rig project wake with these same options plus --decisions. One bounded wake only; honor returned nextWakeAt. Never change evidence epoch without owner authorization.`});
    wakeRequest = descriptor;
  } catch { /* no acquired lease */ }
  return {occupant: snapshot.occupant, candidateSetVersion: candidates.version, evidenceEpoch: opts.evidenceEpoch,
    result, ...(refusalHint ? {what_to_do: refusalHint} : {}), nextCommand, wakeRequest, registered: false, sourceSnapshot: snapshot};
}
