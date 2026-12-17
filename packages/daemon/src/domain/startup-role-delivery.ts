import { resolveConcreteHint } from "./runtime-adapter.js";
import type { NodeBinding, ResolvedStartupFile, RuntimeAdapter, StartupDeliveryResult } from "./runtime-adapter.js";

/** Only adapter-reported delivery of one role with matching byte evidence establishes a persona. */
export type DeliveredRoleEvidence =
  | { kind: "single"; delivered: { absolutePath: string; realPath: string; digest: string } }
  | { kind: "none" | "ambiguous" | "incomplete" };

export function classifyDeliveredRoleEvidence(results: readonly StartupDeliveryResult[]): DeliveredRoleEvidence {
  if (results.some((result) => result.deliveredRoleFiles === undefined)) return { kind: "incomplete" };
  const roles = results.flatMap((result) => result.deliveredRoleFiles ?? []);
  const files = results.flatMap((result) => result.deliveredFiles ?? []);
  if (roles.length === 0 && files.length === 0) return { kind: "none" };
  if (roles.length > 1 || files.length > 1) return { kind: "ambiguous" };
  const [role] = roles;
  const [file] = files;
  if (role === undefined || file === undefined) return { kind: "incomplete" };
  if (role !== file.absolutePath) return { kind: "incomplete" };
  return { kind: "single", delivered: file };
}

/** Runtime adapters remain responsible for reading, delivering and reporting the bytes. */
export async function deliverStartupWithRoleEvidence(
  adapter: Pick<RuntimeAdapter, "deliverStartup">,
  files: ResolvedStartupFile[], binding: NodeBinding,
  send?: (text: string, file: ResolvedStartupFile) => Promise<void>,
): Promise<{ result: StartupDeliveryResult; roleEvidence: DeliveredRoleEvidence }> {
  const result = send === undefined
    ? await adapter.deliverStartup(files, binding)
    : await adapter.deliverStartup(files, binding, send);
  return { result, roleEvidence: classifyDeliveredRoleEvidence([result]) };
}

/** Resolve startup delivery phases with the same auto-hint fallback used by normal startup. */
export function partitionStartupFiles(files: readonly ResolvedStartupFile[], read: (file: ResolvedStartupFile) => string): { preLaunch: ResolvedStartupFile[]; postLaunch: ResolvedStartupFile[] } {
  const preLaunch: ResolvedStartupFile[] = [];
  const postLaunch: ResolvedStartupFile[] = [];
  for (const file of files) {
    const hint = file.deliveryHint === "auto" ? resolveConcreteHint(file.path, read(file)) : file.deliveryHint;
    (hint === "send_text" ? postLaunch : preLaunch).push(file);
  }
  return { preLaunch, postLaunch };
}
