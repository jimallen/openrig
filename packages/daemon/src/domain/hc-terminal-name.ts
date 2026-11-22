import { createHash } from "node:crypto";

/** hc names are 1 to 32 of a-z 0-9 - _ . A digest keeps `name_taken`'s atomic refusal for any seat name. */
export function hcTerminalName(seat: string): string {
  return `s-${createHash("sha256").update(seat).digest("hex").slice(0, 24)}`;
}
