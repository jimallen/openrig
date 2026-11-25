// workspaces-a01a: a ResumeProof for `sessionId`, minted the only way there is: the resume-proof rule, shown a prompt that
// proves the seat's current occupant. Store tests use it to drive the stores' own lift SQL.
import { confirmResumeProvenByPrompt, type ResumeProof, type ResumeProofPorts } from "../../src/domain/resume-proof.js";
import { nodeId as mintNodeId } from "../../src/domain/node-id.js";

const GENERATION = "33333333-3333-4333-8333-333333333333";

export function mintedResumeProof(sessionId: string): ResumeProof {
  let minted: ResumeProof | undefined;
  const ports: ResumeProofPorts = {
    seatLookup: { latestSessionOfSeat: () => ({ id: sessionId }) as ReturnType<ResumeProofPorts["seatLookup"]["latestSessionOfSeat"]> },
    sessionRecords: {
      currentTenureOf: () => ({ generationUuid: GENERATION }) as ReturnType<ResumeProofPorts["sessionRecords"]["currentTenureOf"]>,
      confirmResumeProven: (proof) => { minted = proof; return true; },
    },
  };
  confirmResumeProvenByPrompt(ports, { nodeId: mintNodeId("node-proof"), runtime: "claude-code", rawEvent: "UserPromptSubmit", generation: GENERATION });
  if (!minted) throw new Error("the resume-proof rule minted no proof for a proving prompt");
  return minted;
}
