// workspaces-egy6.1 S3b (HEX-001): profile sources (library pack, project/seat/mission trees) reach the disk only through this port, in the composer's own words.
// A node adapter (adapters/node-profile-source-shelf.ts) implements it. The shelf names what the disk holds; the policy
// ("a missing root is an unprovisioned root, never an absent file") stays in the domain.

import type { Instant } from "../time-values.js";

export type SourceRead =
  | { kind: "text"; text: string }
  | {
      kind: "failed";
      /** dangling-link: the path is a link whose target is gone. missing: nothing at the path. escapes-root: resolved path lies outside its pack root. unreadable: anything else. */
      entry: "dangling-link" | "missing" | "escapes-root" | "unreadable";
      /** Whether the root the path was resolved under is a directory (only meaningful with entry "missing"). */
      rootIsDirectory: boolean;
      /** The disk's own wording of the failure. */
      message: string;
      /** For `escapes-root`: the resolved physical target outside the pack. */
      realPath?: string;
      /** For `escapes-root`: the pack's resolved physical root. */
      rootRealPath?: string;
    };

export interface ProfileSourceShelf {
  /** Read the file at `path`, resolved under `root`. */
  read(path: string, root: string): SourceRead;
  /** Where the path really lives (links resolved), or null when it cannot be resolved. */
  realLocation(path: string): string | null;
  /** The file's modification time as a canonical Instant, or undefined when it cannot be read. */
  modifiedAt(path: string): Instant | undefined;
}
