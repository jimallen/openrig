import { canonicalHash, fallbackCauseOfHalt, type EdgGraphSnapshotWire, type EdgReporter } from "@openrig/daemon/edg";
import { DaemonClient } from "../client.js";

/** A single bounded report, after the local attempt has been saved. No retry. */
export const EDG_REPORT_TIMEOUT_MS: number = 1_500;

const NO_REDIRECT_POLICY = { stopAt: () => Promise.resolve(true) };

/** Do not follow redirects and skip the /healthz locality probe: one bounded POST, peer-UID verified on loopback. */
export function edgDaemonClient(url?: string): DaemonClient {
  return new DaemonClient(url, {
    timeoutMs: EDG_REPORT_TIMEOUT_MS,
    redirectPolicy: NO_REDIRECT_POLICY,
    skipIdentityHeaders: true,
  });
}

type ReportInput = Parameters<EdgReporter["report"]>[0];
type Execution = EdgGraphSnapshotWire["executions"][number];

/** Translate only observed receipts; a skipped or pending step has no execution receipt to report. */
export function edgReportSnapshot(input: ReportInput): EdgGraphSnapshotWire {
  const { run } = input;
  const executions: Execution[] = [];
  for (const step of run.steps) {
    if (step.state !== "ran" || !step.receipt || !step.startedAt || !step.finishedAt) continue;
    const receipt = step.receipt;
    const outcome = receipt.outcome;
    const status: Execution["status"] = outcome.kind === "timed_out" ? "timeout"
      : outcome.kind === "exited" && outcome.code === 0 ? "ok" : "failed";
    executions.push({ executionId: canonicalHash([run.graphId, step.stepId, receipt.attempt]), graphId: run.graphId,
      nodeId: step.stepId, attempt: receipt.attempt, status, exitCode: outcome.kind === "exited" ? outcome.code : null,
      stdoutTail: receipt.stdoutTail, stderrTail: receipt.stderrTail, spillPath: null, receiptHash: canonicalHash(receipt),
      startedAt: step.startedAt, finishedAt: step.finishedAt });
  }
  return {
    graph: { graphId: run.graphId, graphHash: run.graphHash, scope: "in_seat", rigId: null,
      ownerSession: run.reportOwner ?? null, workflowInstanceId: null, rootQitemId: null, specJson: input.specJson,
      status: run.status === "complete" ? "completed" : run.status === "running" ? "active" : "aborted_fallback",
      // workspaces-q082e: the halt kind travels with the fallback, so the daemon can count a guard miss as a guard miss.
      fallbackCause: run.status === "halted" && run.halt ? fallbackCauseOfHalt(run.halt) : null,
      createdAt: run.reportCreatedAt ?? run.attemptStartedAt, updatedAt: input.reportedAt },
    executions,
    certificates: run.certificates.map(c => ({ certId: c.certId, graphId: c.graphId, graphHash: c.graphHash, nodeId: c.stepId,
      predReceiptHashesJson: JSON.stringify(c.predReceiptHashes), exactArgsHash: c.exactArgsHash, receiptHash: c.receiptHash,
      bypassedBoundary: c.bypassedBoundary, selectorKind: c.selectorKind, selectorTokens: c.selectorTokens, createdAt: c.createdAt })),
  };
}

export class EdgHttpReporter implements EdgReporter {
  private readonly client: () => Pick<DaemonClient, "post">;
  constructor(client: () => Pick<DaemonClient, "post"> = () => edgDaemonClient()) { this.client = client; }
  async report(input: ReportInput): Promise<void> {
    const response = await this.client().post("/api/graphs/record", edgReportSnapshot(input), {
      timeoutMs: EDG_REPORT_TIMEOUT_MS, signal: AbortSignal.timeout(EDG_REPORT_TIMEOUT_MS),
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`daemon returned HTTP ${String(response.status)}`);
  }
}
