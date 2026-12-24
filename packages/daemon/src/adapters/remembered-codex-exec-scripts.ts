// workspaces-3ap17: a CodexExecScriptAnalyzer that parses each cell's code once. A rollout only grows, so every summary meets the cells
// of the one before it again; what a cell's code says depends on that code alone, so a remembered answer is never out of date.
import { createHash } from "node:crypto";
import type { CodexExecScriptAnalyzer, CodexExecScriptFacts } from "../domain/code-mode-exec/ports.js";

/** The most cells remembered: far more than the bounded rollout tails of one host's live seats hold, at some 200 bytes each. */
export const REMEMBERED_CODEX_EXEC_SCRIPTS: number = 50_000;

export class RememberedCodexExecScripts implements CodexExecScriptAnalyzer {
  private readonly analyzer: CodexExecScriptAnalyzer;
  private readonly limit: number;
  /** By digest of the code, the longest unused first. */
  private readonly known: Map<string, CodexExecScriptFacts | null> = new Map();

  constructor(analyzer: CodexExecScriptAnalyzer, limit: number = REMEMBERED_CODEX_EXEC_SCRIPTS) {
    this.analyzer = analyzer;
    this.limit = limit;
  }

  analyze(script: string): CodexExecScriptFacts | null {
    const key = createHash("sha256").update(script).digest("base64");
    const remembered = this.known.get(key);
    const facts = remembered === undefined ? this.analyzer.analyze(script) : remembered;
    this.known.delete(key);
    this.known.set(key, facts);
    if (this.known.size > this.limit) {
      for (const oldest of this.known.keys()) {
        this.known.delete(oldest);
        break;
      }
    }
    return facts;
  }
}
