import { nodePathJudgeIo, type NodePathJudgeIo } from "../../src/adapters/node-path-judge-io.js";

/** The real file-system reads of the path judge with the fixed temp roots only (no host temp directory): what the removed domain default was. */
export const NODE_PATH_JUDGE_IO: NodePathJudgeIo = nodePathJudgeIo(null);
