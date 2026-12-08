// workspaces-egy6.1 S3 (HEX-001): the context-pack library reaches the disk only through this port, in the context's own words.
// A node adapter (adapters/node-context-pack-shelf.ts) implements it; the composition root hands it to the library service.
// The rules (what a pack is, the leaf rule, the reserved staging prefix, the namespace refusals, the ref safety) stay in the domain; the shelf answers facts and does the one placement.

/** Size and mtime of a file inside a pack, or of a pack's manifest. */
export interface PackFileFacts {
  readonly sizeBytes: number;
  readonly modifiedMs: number;
}

export type PackSourceRead =
  | { readonly kind: "read"; readonly content: Buffer }
  /** `message` is the disk's own wording (or "source is not a regular file"). */
  | { readonly kind: "failed"; readonly message: string };

/** Whether something already occupies a path (a dangling symlink counts). */
export type PackPlacement = "free" | "taken";

/** What occupies a path on the shelf, links followed: a link whose target is gone, nothing, a directory, or anything else.
 *  A looping link is "present": something is there, and reading it fails. */
export type PackEntry = "link-to-nothing" | "absent" | "directory" | "present";

/** What one segment of a pack's namespace is on the shelf. */
export type NamespaceSegment = "absent" | "directory" | "link-or-other";

export interface PackPlan {
  readonly members: ReadonlyArray<{ readonly relativePath: string; readonly content: Buffer }>;
  /** Discovery marker: written only after every member is in place. */
  readonly manifestText: string;
}

export type PackPlacementResult =
  | { readonly kind: "placed" }
  /** Another creator holds the directory; nothing of theirs was touched. */
  | { readonly kind: "exists" }
  /** The attempt failed and its own partial directory was removed. */
  | { readonly kind: "failed"; readonly error: Error };

/**
 * Whether a configured library root names one folder (workspaces-ijg2). A spelling such as `link/..` names two: the OS
 * walks the link first, a lexical reading collapses the `..` first. `unknowable` when the OS location cannot be read
 * (a dangling link on the way, a loop, no permission).
 */
export type RootPlace =
  | { readonly kind: "one" }
  | { readonly kind: "two"; readonly lexical: string; readonly osResolved: string }
  | { readonly kind: "unknowable"; readonly reason: string };

/** Where context packs are stored: a pack is a directory with a manifest, found under a library root. */
export interface ContextPackShelf {
  /** Whether `rootPath` names one folder, read lexically and as the OS walks it; never throws. */
  rootPlace(rootPath: string): RootPlace;
  rootExists(rootPath: string): boolean;
  /** Names of the directories directly under `dir` (a symlinked directory is not one), in listing order; none when `dir` cannot be listed. */
  subdirectoryNames(dir: string): string[];
  hasManifest(dir: string): boolean;
  /** The real location of a pack directory or file after resolving links, or null when it cannot be resolved. */
  physicalLocation(path: string): string | null;
  /** The pack manifest's text; thrown when it cannot be read. */
  readManifestText(packDir: string): string;
  /** A pack file's text; thrown when it cannot be read. */
  readFileText(path: string): string;
  /** Size and mtime of a file, or null when it cannot be inspected. */
  factsOf(path: string): PackFileFacts | null;
  /** Remove a pack directory and everything in it; absent is fine. */
  removePack(dir: string): void;
  sourceExists(path: string): boolean;
  /** What occupies `path`, in the shelf's own words (no error codes); never throws. */
  entryAt(path: string): PackEntry;
  /** Read one composition source; anything but a regular file is a failure. */
  readSource(path: string): PackSourceRead;
  /** Whether `path` is taken (links included); a failure other than absence is thrown. */
  placementOf(path: string): PackPlacement;
  /** What the namespace segment at `path` is; a failure other than absence is thrown. */
  namespaceSegment(path: string): NamespaceSegment;
  /** Create the directory exclusively and publish the plan into it (members first, manifest last); own failure leaves nothing behind. */
  placePack(dir: string, plan: PackPlan): PackPlacementResult;
}
