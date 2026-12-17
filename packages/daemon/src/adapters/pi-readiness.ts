// Thin Node/errno adapter shim over `domain/provider/pi/pi-credential-gate.ts` (workspaces-pocg.37, F620).
// Translates throwing `readFile` (ENOENT -> absent, other errors -> unreadable) into the domain `PiMetadataReader` port
// and re-exports the pure domain credential classification, launch gate, taint, and charge provenance functions.
import type { Clock } from "../domain/time-values.js";
import {
  piCredentialEvidenceWith,
  piCredentialNoticeWith,
  piCredentialSourceWith,
  type PiCredentialEvidence,
  type PiCredentialSource,
  type PiMetadataReader,
} from "../domain/provider/pi/pi-credential-gate.js";

export { piVersionNotice } from "../domain/provider/pi/pi-version-notice.js";
export {
  PI_CREDENTIAL_TABLES,
  PI_CREDENTIAL_TABLE_PI_VERSIONS,
  credentialTaint,
  formatPiCredentialNotice,
  judgeChargeProvenance,
  parsePiModelsJson,
  piCredentialEvidenceWith,
  piCredentialLaunchGate,
  piCredentialNoticeWith,
  piCredentialSourceWith,
  piVersionNumber,
  providerEntryAuth,
  type PiCredentialEvidence,
  type PiCredentialLaunchGate,
  type PiCredentialSource,
  type PiCredentialTable,
  type PiMetadataRead,
  type PiMetadataReader,
} from "../domain/provider/pi/pi-credential-gate.js";

function adaptReadFile(readFile: (file: string) => string): PiMetadataReader {
  return (file) => {
    try {
      return { kind: "read", content: readFile(file) };
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
      return { kind: "unreadable" };
    }
  };
}

export function piCredentialSource(opts: {
  model?: string | undefined;
  agentDir: string;
  env: Readonly<Record<string, string | undefined>>;
  readFile: (file: string) => string;
}): PiCredentialSource {
  return piCredentialSourceWith({
    model: opts.model,
    agentDir: opts.agentDir,
    env: opts.env,
    readMetadata: adaptReadFile(opts.readFile),
  });
}

export function piCredentialNotice(opts: {
  model?: string | undefined;
  agentDir: string;
  env: Readonly<Record<string, string | undefined>>;
  readFile: (file: string) => string;
}): string {
  return piCredentialNoticeWith({
    model: opts.model,
    agentDir: opts.agentDir,
    env: opts.env,
    readMetadata: adaptReadFile(opts.readFile),
  });
}

export function piCredentialEvidence(opts: {
  agentDir: string;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  clock: Clock;
  statId: (file: string) => string;
  listDir: (dir: string) => string[];
  readFile: (file: string) => string;
}): PiCredentialEvidence {
  return piCredentialEvidenceWith({
    agentDir: opts.agentDir,
    cwd: opts.cwd,
    env: opts.env,
    clock: opts.clock,
    statId: opts.statId,
    listDir: opts.listDir,
    readMetadata: adaptReadFile(opts.readFile),
  });
}
