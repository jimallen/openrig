import { statSync } from "node:fs";

/**
 * A fingerprint of the settings file that changes whenever its content is replaced or rewritten:
 * inode (an atomic rename), size, and the modification and change times in nanoseconds.
 * A missing or unreadable file is its own value.
 */
export function settingsFileSignature(configPath: string): string {
  try {
    const s = statSync(configPath, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return "absent";
  }
}
