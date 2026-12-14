// workspaces-egy6.1 S3 (HEX-001): the agent-images context reaches the disk only through these ports, in its own words.
// A node adapter (adapters/node-agent-image-shelf.ts) implements them; the composition root hands them to the library service and the evidence guard.

/** What the shelf knows about one file inside an image directory. */
export interface ImageFileFacts {
  readonly sizeBytes: number;
  readonly modifiedMs: number;
}

/** Everything a fresh image directory holds, in the order it is published: stats first, the members, the manifest last. */
export interface ImageInstallPlan {
  readonly statsText: string;
  readonly members: readonly { readonly relativePath: string; readonly content: string }[];
  /** The scanner's discovery marker: written only after every member is in place. */
  readonly manifestText: string;
}

export type ImageInstallResult =
  | { readonly kind: "installed" }
  /** Another creator holds the directory; nothing of theirs was touched. */
  | { readonly kind: "exists" }
  /** The attempt failed and its own partial directory was removed; `error` is what the disk reported. */
  | { readonly kind: "failed"; readonly error: Error };

/** Where agent images are stored: one directory per image under a library root. */
export interface AgentImageShelf {
  /** Names of the image directories directly under `rootPath`, in listing order; none when the root is absent or unreadable. */
  imageDirectoryNames(rootPath: string): string[];
  hasImageDirectory(imageDir: string): boolean;
  hasManifest(imageDir: string): boolean;
  /** The manifest's text; thrown when it cannot be read. */
  readManifestText(imageDir: string): string;
  /** Size and mtime of a file, or null when it cannot be inspected. */
  factsOf(path: string): ImageFileFacts | null;
  /** The stats record's text, or null when it is absent or unreadable. */
  readStatsText(imageDir: string): string | null;
  /** Replace the stats record; thrown when it cannot be written. */
  writeStatsText(imageDir: string, text: string): void;
  isPinned(imageDir: string): boolean;
  /** Mark the image pinned, stamped with `stampText`; thrown when it cannot be written. */
  pin(imageDir: string, stampText: string): void;
  /** Remove the pin; an image that was not pinned is fine. Anything else the disk refuses is thrown, and the pin remains. */
  unpin(imageDir: string): void;
  /** Create the directory exclusively and publish the plan into it; own failure leaves nothing behind. */
  install(imageDir: string, plan: ImageInstallPlan): ImageInstallResult;
  /** Remove an image directory and everything in it; an absent one is fine, anything else the disk refuses is thrown. Which directory is
   *  the library's decision (AgentImageLibraryService.discardPending requires an owned install receipt; discard for an id resolves one root), never the shelf's. */
  discard(imageDir: string): void;
}

/** A YAML file in the spec library, as the evidence guard reads it. */
export interface SpecLibraryFile {
  readonly path: string;
  /** The file's text, or null when it cannot be read. */
  readonly text: string | null;
}

/** The spec library the evidence guard scans for references to images. */
export interface SpecLibrarySource {
  /** Every `.yaml`/`.yml` file under `root`, walked depth-first; a root that is absent or unreadable yields none.
   *  Files over 5,000,000 bytes, or whose size cannot be read, are not offered. */
  yamlFiles(root: string): SpecLibraryFile[];
}
