import { HC_GENERATION, HcError, HcOutcomeUnknownError, HcUnavailableError, type HcHello } from "./hc-protocol.js";
import { HC_TESTED_VERSION, judgeHcVersion, parseHcVersionOutput } from "./hc-version.js";

/** The verification record hc gets: its runtime status, the installed version, and what the running core reported. */
export interface HcRuntimeVerdict {
  status: "verified" | "degraded" | "error";
  version: string | null;
  capabilitiesJson: string | null;
  error: string | null;
}

/**
 * Judge hc as a runtime from its `hc --version` output and one `hello` to its core (workspaces-43k2.38: moved here from the runtime
 * verifier, so which hc versions and generations are accepted stays in the terminal context). The installed version and the running
 * core are each judged on their own; no core running is "degraded", not a failure. A `hello` that fails in a way hc does not name is
 * rethrown for the caller to record.
 */
export async function judgeHcRuntime(versionOutput: string, hello: () => Promise<HcHello>): Promise<HcRuntimeVerdict> {
  const version = parseHcVersionOutput(versionOutput);
  if (!version) {
    return { status: "error", version: null, capabilitiesJson: null, error: "unparseable version output" };
  }
  const installed = judgeHcVersion(version);
  if (installed.verdict === "refused") {
    return { status: "error", version, capabilitiesJson: null, error: `${installed.reason}; hc is installed at ${version}` };
  }
  let core: HcHello;
  try {
    core = await hello();
  } catch (err) {
    if (err instanceof HcUnavailableError) {
      return { status: "degraded", version, capabilitiesJson: null, error: "no hc core is running" };
    }
    if (err instanceof HcError && err.kind === "unsupported_generation") {
      return { status: "error", version, capabilitiesJson: null, error: `the hc core refused generation ${String(HC_GENERATION)}: ${err.message}` };
    }
    if (err instanceof HcError || err instanceof HcOutcomeUnknownError) {
      return { status: "error", version, capabilitiesJson: null, error: `the hc core could not be read: ${err.message}` };
    }
    throw err;
  }
  if (core.generation !== HC_GENERATION) {
    return { status: "error", version, capabilitiesJson: null, error: `the hc core speaks generation ${String(core.generation)}, this build ${String(HC_GENERATION)}` };
  }
  const running = judgeHcVersion(core.version);
  if (running.verdict === "refused") {
    return { status: "error", version, capabilitiesJson: null, error: `the running hc core is refused: ${running.reason}` };
  }
  // Each is judged on its own; the warning names the one that is not the tested version (both when both are not).
  const warnings = [installed, running].flatMap((j) => (j.verdict === "untested" ? [j.warning] : []));
  const untested = warnings.length > 0;
  return {
    status: "verified", version,
    capabilitiesJson: JSON.stringify({ generation: core.generation, coreVersion: core.version, ...(untested ? { testedVersion: HC_TESTED_VERSION, untested: true } : {}) }),
    error: untested ? [...new Set(warnings)].join("; ") : null,
  };
}
