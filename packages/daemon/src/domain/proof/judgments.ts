import * as path from "node:path";
import { createHash } from "node:crypto";
import YAML from "yaml";
import { parseAddress, resolveAddress } from "../markdown-address.js";
import { extractProofContractSelected, parseLogicalCheckboxes, proofItemIdentity } from "../review/ports.js";
import { validateMissionComposition } from "../lifecycle-manifest.js";
import type { ScopeFsDeps } from "../scope/ports.js";
import type { Clock } from "../time-values.js";

export interface ProofReadFs extends ScopeFsDeps {
  realpath(filePath: string): string;
  isSymbolicLink(filePath: string): boolean;
  isFile(filePath: string): boolean;
}

export interface ProofWriteFs extends ProofReadFs {
  publishExclusiveReceipt(homeDir: string, targetName: string, content: string): void;
}

export type ProofSliceReadFs = ScopeFsDeps & Partial<Pick<ProofReadFs, "realpath">>;

export const UNAVAILABLE_PROOF_FS: ProofReadFs = {
  exists: () => false,
  readFile: () => null,
  readBytes: () => null,
  listDir: () => { throw new JudgmentError("proof_fs_unavailable", "Proof filesystem port is unavailable"); },
  isDirectory: () => false,
  isFile: () => false,
  isSymbolicLink: () => false,
  realpath: (p) => path.resolve(p),
};

/** Addressed Markdown owns judgments. These views are rebuilt, never written upstream. */
export type JudgmentVerdict = "accept" | "reject" | "withdraw";
export interface Evidence { ref: string; sha256: string }
export interface Judgment {
  version: 1; sequence: number; scope: string; id: string; operationId: string;
  itemId: string; itemRevision: string; policyRevision: string; policySource: string;
  previous: string | null; actor: string; provenance: string; at: string;
  verdict: JudgmentVerdict; reason: string; evidence: Evidence[];
  subject: { kind: "artifact" | "commit" | "patch-equivalent"; ref: string; comparison?: string | undefined };
  intent: string;
}
/** One item of a proof contract, where it was read and its place in the contract. */
export interface ProofContractEntry { id: string; text: string; index: number; source: { file: string; line: number } }
export interface ItemReadiness {
  id: string; text: string; revision: string; index: number; source: { file: string; line: number };
  state: "accepted" | "pending" | "rejected" | "withdrawn" | "unknown";
  reason: string; judgment: Judgment | null;
}
export interface ScopeReadiness {
  configured: boolean; revision: string; state: "ready" | "not-ready" | "unknown" | "legacy";
  history: { ref: string; id: string; itemId: string; verdict: JudgmentVerdict; previous: string | null }[];
  items: ItemReadiness[]; issues: string[]; policy: { judges: string[]; source: string; revision: string } | null;
  /** Input for S04 attention consumers; no timer or delivery is implied. */
  attention: { scope: string; revision: string };
}
export interface MissionReadiness {
  revision: string; state: ScopeReadiness["state"]; issues: string[];
  slices: { scope: string; id: string; readiness: ScopeReadiness; dependsOn: string[]; eligible: boolean | null }[];
  historicalStatus: string | null;
}
/** Readiness of every mission under a missions root, judged on the active ones. */
export interface ProjectReadiness { revision: string; state: string; missions: (MissionReadiness & { name: string })[]; basis: string }
export class JudgmentError extends Error {
  public code: string;
  public status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Mapping = Record<string, unknown>;
function mapping(value: unknown, source: string): Mapping {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new JudgmentError("invalid_record", `${source}: expected a mapping`);
  return value as Mapping;
}
function manifest(io: ScopeFsDeps, file: string): Mapping | null {
  const text = io.readFile(file);
  return text === null ? null : mapping(YAML.parse(text), file);
}
function workspaceOf(dir: string, io: ScopeFsDeps, required = true): string {
  for (let p = path.resolve(dir); ; p = path.dirname(p)) {
    if (io.exists(path.join(p, "project.yaml"))) return p;
    if (path.dirname(p) === p) {
      if (!required) return path.resolve(dir);
      throw new JudgmentError("project_missing", "Locate project.yaml before recording a judgment");
    }
  }
}
/** The owning authored project, shared by readiness and lifecycle compilation.
 * Mission storage need not be the default one-level `missions` directory. */
export function resolveProjectRoot(dir: string, io: Pick<ScopeFsDeps, "exists">): string {
  return workspaceOf(dir, io as ScopeFsDeps);
}
function policyOf(dir: string, io: ScopeFsDeps, readManifest = manifest, rootOverride?: string): ScopeReadiness["policy"] {
  // A selected catalog project bounds the search at its own root: an ancestor's project.yaml is another project.
  const root = rootOverride ?? workspaceOf(dir, io, false);
  for (let p = path.resolve(dir); ; p = path.dirname(p)) {
    for (const name of ["slice.yaml", "mission.yaml", "project.yaml"]) {
      const file = path.join(p, name), doc = readManifest(io, file);
      if (doc && Object.hasOwn(doc, "proofPolicy")) {
        const policy = mapping(doc["proofPolicy"], `${file}: proofPolicy`);
        if (Object.keys(policy).some(k => k !== "judges")) throw new JudgmentError("policy_invalid", `${file}: proofPolicy supports judges only`);
        if (!Array.isArray(policy["judges"]) || !policy["judges"].length || policy["judges"].some(x => typeof x !== "string" || !x.trim())) throw new JudgmentError("policy_invalid", `${file}: proofPolicy.judges must name authorized actors`);
        const judges = [...new Set(policy["judges"] as string[])].sort();
        return { judges, source: file, revision: hash(judges) };
      }
    }
    if (p === root) return null;
  }
}
export type ProofPolicyRead = (dir: string, io: ScopeFsDeps, root?: string) => ScopeReadiness["policy"];
/** The uncached policy reader, with the optional project-root boundary. */
const defaultPolicyRead: ProofPolicyRead = (dir, io, root) => policyOf(dir, io, manifest, root);

/** One synchronous read composition owns this reader, then discards it. Only
 * policy manifest inputs (including absence) are reused, by absolute path and
 * exact I/O provider. Never retain across requests or pass through a mutation.
 * Parsed objects stay private; policyOf returns fresh policy/judges each time.
 * Errors still throw with their original source. This is not an atomic snapshot. */
export function createProofPolicyRead(): ProofPolicyRead {
  const inputs: WeakMap<ScopeFsDeps, Map<string, Mapping | null>> = new WeakMap();
  return (dir, io, root) => policyOf(dir, io, (provider, file) => {
    let files = inputs.get(provider);
    if (!files) { files = new Map(); inputs.set(provider, files); }
    const cached = files.get(file);
    if (cached !== undefined) return cached;
    const parsed = manifest(provider, file);
    files.set(file, parsed);
    return parsed;
  }, root);
}
export function readProofContract(dir: string, io: ScopeFsDeps): ProofContractEntry[] {
  const files = { prd: "IMPLEMENTATION-PRD.md", readme: "README.md", spec: "SPEC.md" };
  const contents = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, io.readFile(path.join(dir, file))]));
  const selected = extractProofContractSelected(contents["prd"] ?? null, contents["readme"] ?? null, contents["spec"] ?? null);
  if (!selected.source || !selected.items.length) return [];
  const file = files[selected.source];
  const sourceContent = contents[selected.source];
  if (sourceContent == null) throw new Error(`Selected proof contract source ${file} has no content`);
  const section = resolveAddress(sourceContent, ["proof-contract"]);
  const logical = parseLogicalCheckboxes(section.text);
  return selected.items.map((item, index) => {
    const line = section.headerLine + (logical.find(row => row.rawText === item.rawText)?.sourceLine ?? 1);
    return { ...proofItemIdentity(item.rawText), index: index + 1, source: { file, line } };
  });
}

function ledger(dir: string, io: ScopeFsDeps): Judgment[] {
  const home = path.join(dir, "proof", "judgments");
  if (!io.exists(home)) return [];
  const names = io.listDir(home).filter(f => !f.startsWith(".")).sort();
  const receipts: Judgment[] = [];
  for (const name of names) {
    const expected = `${String(receipts.length + 1).padStart(8, "0")}.md`;
    if (name !== expected) throw new JudgmentError("journal_conflict", `${home}: expected ${expected}, found ${name}; inspect retained receipts`);
    const raw = io.readFile(path.join(home, name));
    const frontmatter = raw ? /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(raw)?.[1] : undefined;
    if (frontmatter === undefined) throw new JudgmentError("journal_invalid", `${home}/${name}: incomplete judgment`);
    const obj = mapping(YAML.parse(frontmatter), name), { id, ...payload } = obj;
    if (id !== hash(payload) || obj["version"] !== 1 || obj["sequence"] !== receipts.length + 1 || typeof obj["itemId"] !== "string" || typeof obj["itemRevision"] !== "string" || typeof obj["policyRevision"] !== "string" || typeof obj["actor"] !== "string" || typeof obj["operationId"] !== "string" || typeof obj["intent"] !== "string" || !["accept", "reject", "withdraw"].includes(String(obj["verdict"])) || !Array.isArray(obj["evidence"])) throw new JudgmentError("journal_invalid", `${home}/${name}: malformed or changed judgment; inspect history`);
    const subject = mapping(obj["subject"], name);
    const isValidEvidence = (e: unknown): e is Evidence => {
      if (!e || typeof e !== "object") return false;
      const rec = e as Record<string, unknown>;
      return typeof rec["ref"] === "string" && !!rec["ref"] && typeof rec["sha256"] === "string" && /^[a-f0-9]{64}$/.test(rec["sha256"]);
    };
    const verdict = obj["verdict"] === "accept" || obj["verdict"] === "reject" || obj["verdict"] === "withdraw" ? obj["verdict"] : null;
    const subjectKind = subject["kind"] === "artifact" || subject["kind"] === "commit" || subject["kind"] === "patch-equivalent" ? subject["kind"] : null;
    if (typeof obj["scope"] !== "string" || !obj["scope"].trim() || typeof obj["itemId"] !== "string" || !obj["itemId"].trim() || typeof obj["itemRevision"] !== "string" || !obj["itemRevision"].trim() || typeof obj["policyRevision"] !== "string" || !obj["policyRevision"].trim() || typeof obj["policySource"] !== "string" || !obj["policySource"].trim() || typeof obj["actor"] !== "string" || !obj["actor"].trim() || typeof obj["operationId"] !== "string" || !obj["operationId"].trim() || typeof obj["intent"] !== "string" || !obj["intent"].trim() || typeof obj["reason"] !== "string" || !obj["reason"].trim() || typeof obj["provenance"] !== "string" || !obj["provenance"].trim() || typeof obj["at"] !== "string" || !obj["at"].trim() || !Number.isFinite(Date.parse(obj["at"])) || !verdict || !subjectKind || typeof subject["ref"] !== "string" || !subject["ref"].trim() || (subject["comparison"] !== undefined && typeof subject["comparison"] !== "string") || !obj["evidence"].every(isValidEvidence)) throw new JudgmentError("journal_invalid", `${home}/${name}: malformed judgment fields`);
    if (receipts.some(r => r.operationId === obj["operationId"])) throw new JudgmentError("journal_conflict", `${home}/${name}: repeated operation identity`);
    const prior = receipts.filter(r => r.itemId === obj["itemId"]).at(-1);
    const previous = prior?.id ?? null;
    if (obj["previous"] !== previous) throw new JudgmentError("journal_conflict", `${home}/${name}: conflicting correction lineage`);
    receipts.push({
      version: 1,
      sequence: obj["sequence"],
      scope: obj["scope"],
      id,
      operationId: obj["operationId"],
      itemId: obj["itemId"],
      itemRevision: obj["itemRevision"],
      policyRevision: obj["policyRevision"],
      policySource: obj["policySource"],
      previous,
      actor: obj["actor"],
      provenance: obj["provenance"],
      at: obj["at"],
      verdict,
      reason: obj["reason"],
      evidence: obj["evidence"],
      subject: {
        kind: subjectKind,
        ref: subject["ref"],
        ...(subject["comparison"] !== undefined ? { comparison: subject["comparison"] } : {}),
      },
      intent: obj["intent"],
    });
  }
  return receipts;
}
function contained(root: string, target: string, io: Pick<ScopeFsDeps, "exists"> & { realpath: (p: string) => string }): string {
  if (typeof io.realpath !== "function") {
    throw new JudgmentError("path_escape", "Path containment requires realpath");
  }
  const base = io.realpath(root), requested = path.resolve(root, target);
  // Resolve the nearest existing ancestor so platform aliases and symlink parents
  // are judged at the real boundary, including a not-yet-created receipt leaf.
  let existing = requested;
  while (!io.exists(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const full = path.resolve(io.realpath(existing), path.relative(existing, requested));
  if (full !== base && !full.startsWith(base + path.sep)) throw new JudgmentError("path_escape", `Path escapes ${base}; paths must stay within the selected workspace`);
  return full;
}
export function evidenceAt(root: string, dir: string, ref: string, io: ProofReadFs): Evidence {
  if (!ref || typeof ref !== "string") throw new JudgmentError("evidence_required", "Reference readable evidence under the project workspace");
  const { ref: file, headerPath } = parseAddress(ref);
  const fragment = headerPath.join("/");
  const target = contained(root, path.isAbsolute(file) ? file : file.startsWith("missions/") ? file : path.resolve(dir, file), io);
  if (!io.exists(target) || !io.isFile(target)) throw new JudgmentError("evidence_missing", `Evidence is unavailable: ${ref}`);
  const bytes = io.readBytes?.(target);
  if (bytes == null) throw new JudgmentError("evidence_missing", `Evidence is unavailable: ${ref}`);
  let addressed: Uint8Array | string = bytes;
  if (headerPath.length) {
    try { addressed = resolveAddress(Buffer.from(bytes).toString("utf8"), headerPath).text; }
    catch (e) { throw new JudgmentError("evidence_address", (e as Error).message); }
  }
  return { ref: path.relative(io.realpath(root), target).split(path.sep).join("/") + (fragment ? `#${fragment}` : ""), sha256: createHash("sha256").update(addressed).digest("hex") };
}

/** `root` (a selected catalog project's root) bounds the policy search and the scope identity; without it they derive
 *  from the nearest project.yaml, as for the selected workspace. */
export function readSliceReadiness(dir: string, io: ProofSliceReadFs, readPolicy: ProofPolicyRead = defaultPolicyRead, root?: string): ScopeReadiness {
  let policy: ScopeReadiness["policy"] = null, receipts: Judgment[] = [], items: ItemReadiness[] = [];
  const issues: string[] = [];
  let policyRead = false;
  try {
    policy = readPolicy(dir, io, root); policyRead = true;
    receipts = ledger(dir, io);
    const scopeRoot = root ?? workspaceOf(dir, io, false), promises = readProofContract(dir, io);
    if (new Set(promises.map(p => p.id)).size !== promises.length) throw new JudgmentError("item_ambiguous", "Repeated item identity; give distinct promises explicit <!-- proof-item: id --> markers");
    items = promises.map(p => {
      const scope = path.relative(scopeRoot, dir).split(path.sep).join("/");
      const revision = hash([scope, p.id, p.text, policy?.revision ?? null]);
      const judgment = receipts.filter(r => r.itemId === p.id).at(-1) ?? null;
      let state: ItemReadiness["state"] = "pending", reason = "No current attributed judgment";
      if (judgment) {
        if (!policy || judgment.scope !== scope || judgment.itemRevision !== revision || judgment.policyRevision !== policy.revision) { state = "unknown"; reason = "Scope, item or policy changed; record a judgment on the current revision"; }
        else if (judgment.verdict !== "accept") { state = judgment.verdict === "reject" ? "rejected" : "withdrawn"; reason = judgment.reason; }
        else if (!policy.judges.includes(judgment.actor)) { state = "unknown"; reason = "Judgment actor is outside the selected policy"; }
        else {
          const valid = judgment.evidence.length > 0 && judgment.evidence.every((raw: unknown) => {
            if (!raw || typeof raw !== "object") return false;
            const e = raw as { ref?: unknown; sha256?: unknown };
            if (typeof e.ref !== "string" || typeof e.sha256 !== "string") return false;
            try {
              const address = parseAddress(e.ref), file = path.resolve(scopeRoot, address.ref);
              if (io.readBytes) {
                if (typeof io.realpath !== "function") throw new JudgmentError("path_escape", "Path containment requires realpath");
                contained(scopeRoot, file, { exists: io.exists, realpath: io.realpath });
              }
              const bytes = io.readBytes ? io.readBytes(file) : io.readFile(file);
              if (bytes === null) return false;
              const addressed = address.headerPath.length ? resolveAddress(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8"), address.headerPath).text : bytes;
              return createHash("sha256").update(addressed).digest("hex") === e.sha256;
            } catch { return false; }
          });
          state = valid ? "accepted" : "unknown"; reason = valid ? judgment.reason : "Evidence missing or changed; inspect the retained judgment";
        }
      }
      return { ...p, revision, state, reason, judgment };
    });
    if (policy && !items.length) issues.push("No authored proof contract");
  } catch (e) { issues.push(e instanceof Error ? e.message : String(e)); }
  const configured = policy !== null || io.exists(path.join(dir, "proof", "judgments")) || (!policyRead && issues.length > 0);
  const state = issues.length ? "unknown" : !configured ? "legacy" : items.some(i => i.state === "unknown") ? "unknown" : items.length && items.every(i => i.state === "accepted") ? "ready" : "not-ready";
  const revision = hash([policy?.revision, items, issues]);
  const history = receipts.map(r => ({ ref: `${r.scope}/proof/judgments/${String(r.sequence).padStart(8, "0")}.md`, id: r.id, itemId: r.itemId, verdict: r.verdict, previous: r.previous }));
  return { configured, revision, state, history, items, issues, policy, attention: { scope: dir, revision } };
}

export function resolveProofScope(root: string, scope: string, io: ProofReadFs): string {
  const dir = contained(root, scope, io);
  if (!io.exists(dir) || !io.isDirectory(dir)) throw new JudgmentError("scope_missing", "Select an existing mission or slice directory", 404);
  return dir;
}

export interface JudgeInput {
  scope: string; item: string; verdict: JudgmentVerdict; evidence?: string[] | undefined;
  subject?: Judgment["subject"]; expectedEvidence?: Evidence[]; reason: string; expectedRevision: string;
  expectedPrevious: string | null; operationId?: string; replace?: boolean;
}

/** A proof scope is a slice when its directory sits in a `slices` folder; any other resolved scope is a mission (workspaces-43k2.61
 *  F406: the one owner of the predicate; the proof read route and recordJudgment both ask it). */
export function isSliceScope(scopeDir: string): boolean {
  return path.basename(path.dirname(scopeDir)) === "slices";
}

/**
 * Records a verifiable proof judgment for a slice item into the judgments ledger.
 *
 * @param missionsRoot - Workspace root path for resolving scopes.
 * @param input - Judgment details including scope, item, verdict, and evidence.
 * @param actor - Identifier of the judging actor authorized under the proof policy.
 * @param provenance - Attestation provenance string recorded in the ledger.
 * @returns Recorded judgment receipt, current slice readiness, and replay status.
 */
/** `projectRoot` (the selected catalog project's root) is the boundary for evidence containment, the policy search and
 *  the recorded scope identity. Without it the nearest project.yaml is used, which for a catalog project without its own
 *  manifest would be an ANCESTOR, i.e. another project (CWE-22). */
export function recordJudgment(missionsRoot: string, input: JudgeInput, actor: string, provenance: string, projectRoot: string | undefined, io: ProofWriteFs, clock: Clock): { judgment: Judgment; readiness: ScopeReadiness; replayed: boolean } {
  const dir = resolveProofScope(missionsRoot, input.scope, io), root = projectRoot ? contained(projectRoot, dir, io) && path.resolve(projectRoot) : workspaceOf(dir, io);
  if (!isSliceScope(dir)) throw new JudgmentError("slice_required", "Item judgments belong to a slice; higher outcome judgments remain workflow decisions");
  if (!io.isDirectory(dir)) throw new JudgmentError("scope_missing", "Select a slice directory");
  const current = readSliceReadiness(dir, io, defaultPolicyRead, projectRoot);
  if (!current.policy) throw new JudgmentError("policy_required", "Author proofPolicy.judges at the slice, mission or project before judging");
  if (!current.policy.judges.includes(actor)) throw new JudgmentError("actor_not_authorized", `${actor} is not a judge under ${current.policy.source}`, 403);
  if (current.issues.length) throw new JudgmentError("readiness_unavailable", current.issues.join("; "), 409);
  const item = current.items.find(i => i.id === input.item || String(i.index) === input.item || i.text === input.item);
  if (!item) throw new JudgmentError("item_missing", "Select one current item from rig proof show");
  if (!["accept", "reject", "withdraw"].includes(input.verdict) || !input.reason.trim()) throw new JudgmentError("judgment_invalid", "Provide accept, reject or withdraw and the reason for that judgment");
  const evidence = input.evidence?.map(ref => evidenceAt(root, dir, ref, io)) ?? (input.verdict !== "accept" ? item.judgment?.evidence ?? [] : []);
  if (input.verdict === "accept" && !evidence.length) throw new JudgmentError("evidence_required", "Acceptance requires readable evidence; capture alone and queue done are not acceptance");
  let subject = input.subject ?? item.judgment?.subject ?? { kind: "artifact", ref: evidence[0]?.ref ?? item.id };
  if (!["artifact", "commit", "patch-equivalent"].includes(subject.kind) || !subject.ref.trim()) throw new JudgmentError("subject_invalid", "Name an artifact, commit or patch-equivalent subject");
  if (subject.kind === "patch-equivalent" && input.verdict === "accept") {
    if (!subject.comparison) throw new JudgmentError("comparison_required", "Patch equivalence requires --comparison pointing to the actual comparison/adoption receipt, in addition to outcome evidence");
    const comparison = evidenceAt(root, dir, subject.comparison, io);
    if (!evidence.some(e => e.ref !== comparison.ref)) throw new JudgmentError("comparison_required", "Reference distinct outcome evidence and a comparison/adoption receipt");
    if (!evidence.some(e => e.ref === comparison.ref)) evidence.push(comparison);
    subject = { ...subject, comparison: comparison.ref };
  }
  if (input.expectedEvidence && hash(input.expectedEvidence) !== hash(evidence)) throw new JudgmentError("evidence_conflict", "Evidence changed since preparation; inspect current bytes before judging", 409);
  const receipts = ledger(dir, io);
  const intent = hash([item.id, input.expectedRevision, actor, input.verdict, input.reason, evidence, subject]);
  const operationId = input.operationId ?? hash([intent, input.replace ? input.expectedPrevious : null]);
  const priorOperation = receipts.find(r => r.operationId === operationId);
  if (priorOperation) {
    if (priorOperation.intent !== intent) throw new JudgmentError("operation_conflict", "Operation identity already records different contents", 409);
    return { judgment: priorOperation, readiness: readSliceReadiness(dir, io, defaultPolicyRead, projectRoot), replayed: true };
  }
  const latest = receipts.filter(r => r.itemId === item.id).at(-1);
  if (input.expectedRevision !== item.revision || input.expectedPrevious !== (latest?.id ?? null)) throw new JudgmentError("revision_conflict", "Item or correction changed; inspect rig proof show and judge the current evidence", 409);
  const payload = { version: 1 as const, scope: path.relative(root, dir).split(path.sep).join("/"), sequence: receipts.length + 1, operationId, itemId: item.id, itemRevision: item.revision, policyRevision: current.policy.revision, policySource: path.relative(root, current.policy.source), previous: latest?.id ?? null, actor, provenance, at: clock.now(), verdict: input.verdict, reason: input.reason, evidence, subject, intent };
  const judgment: Judgment = { ...payload, id: hash(payload) };
  const home = contained(root, path.join(dir, "proof", "judgments"), io);
  io.publishExclusiveReceipt(home, `${String(payload.sequence).padStart(8, "0")}.md`, `---\n${YAML.stringify(judgment)}---\n\n${input.reason}\n`);
  return { judgment, readiness: readSliceReadiness(dir, io, defaultPolicyRead, projectRoot), replayed: false };
}

/**
 * Evaluates readiness for a mission by reading its composition and resolving member slices.
 *
 * @param missionDir - Path to the mission directory containing mission.yaml.
 * @param io - Filesystem port for reading manifests, slices, and proof receipts.
 * @param readPolicy - Reader function for determining applicable proof policy.
 * @returns Evaluated mission readiness, including revision, state, slices, and any issues.
 */
export function readMissionReadiness(missionDir: string, io: ProofReadFs, readPolicy: ProofPolicyRead = defaultPolicyRead, root?: string): MissionReadiness {
  const issues: string[] = [], slices: MissionReadiness["slices"] = [];
  let historicalStatus: string | null = null;
  try {
    const doc = manifest(io, path.join(missionDir, "mission.yaml"));
    if (!doc) return { revision: hash("legacy"), state: "legacy", slices, issues, historicalStatus };
    const metadata = doc["metadata"] != null ? mapping(doc["metadata"], "mission metadata") : {};
    historicalStatus = typeof metadata["status"] === "string" ? metadata["status"] : null;
    const members = validateMissionComposition(doc, path.join(missionDir, "mission.yaml"), {
      exists: (p) => io.exists(p),
      isSymbolicLink: (p) => io.isSymbolicLink(p),
      realpath: (p) => io.realpath(p),
    }).filter(m => m.active);
    for (const member of members) {
      const dir = path.dirname(member.path), data = manifest(io, member.path);
      const execution = data?.["execution"] as { depends_on?: unknown } | undefined;
      const depends = execution?.depends_on ?? [];
      if (!Array.isArray(depends) || depends.some(x => typeof x !== "string")) throw new JudgmentError("dependencies_invalid", `${member.path}: execution.depends_on must be a list`);
      const id = (data?.["metadata"] as { id?: unknown } | undefined)?.id ?? path.basename(dir);
      if (typeof id !== "string" || !id || slices.some(s => s.id === id)) throw new JudgmentError("dependency_identity", `${member.path}: missing or repeated slice identity`);
      slices.push({ scope: path.basename(dir), id, readiness: readSliceReadiness(dir, io, readPolicy, root), dependsOn: depends as string[], eligible: null });
    }
    const memo: Map<string, boolean | null> = new Map();
    const visit = (s: MissionReadiness["slices"][number], visiting = new Set<string>()): boolean | null => {
      if (visiting.has(s.id)) throw new JudgmentError("dependency_cycle", `Cycle involving ${s.scope}`);
      const cached = memo.get(s.id);
      if (cached !== undefined) return cached;
      const next = new Set(visiting).add(s.id);
      const dependencies = s.dependsOn.map(name => {
        const dep = slices.find(x => x.id === name);
        if (!dep) throw new JudgmentError("dependency_missing", `${s.scope}: unknown dependency ${name}`);
        const upstream = visit(dep, next);
        return upstream === null || ["unknown", "legacy"].includes(dep.readiness.state) ? null : upstream && dep.readiness.state === "ready";
      });
      const eligible = ["unknown", "legacy"].includes(s.readiness.state) || dependencies.includes(null) ? null : dependencies.every(Boolean);
      memo.set(s.id, eligible);
      return eligible;
    };
    for (const s of slices) s.eligible = visit(s);
  } catch (e) { issues.push(e instanceof Error ? e.message : String(e)); for (const s of slices) s.eligible = null; }
  const state = issues.length || slices.some(s => ["unknown", "legacy"].includes(s.readiness.state)) ? "unknown" : slices.length && slices.every(s => s.readiness.state === "ready") ? "ready" : "not-ready";
  return { revision: hash([slices, issues, historicalStatus]), state, slices, issues, historicalStatus };
}

export function readProjectReadiness(missionsRoot: string, io: ProofReadFs, readPolicy: ProofPolicyRead = defaultPolicyRead, root?: string): ProjectReadiness {
  const missions = io.listDir(missionsRoot).filter(n => io.isDirectory(path.join(missionsRoot, n))).map(name => ({ name, ...readMissionReadiness(contained(missionsRoot, path.join(missionsRoot, name), io), io, readPolicy, root) }));
  const active = missions.filter(m => ["active", "release-candidate"].includes(m.historicalStatus ?? ""));
  return { revision: hash(active), state: active.length && active.every(m => m.state === "ready") ? "ready" : active.some(m => m.state === "unknown") ? "unknown" : "not-ready", missions, basis: "Active mission readiness; distinct outcome judgment and publication remain separate" };
}
