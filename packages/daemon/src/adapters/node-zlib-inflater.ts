// workspaces-q0ygw.9a (G130): the node:zlib adapter for the git reader's ZlibInflater port. The output cap is node's own
// maxOutputLength, enforced while inflating, so a zip bomb is refused before its output is allocated.
import { constants as zlibConstants, inflateSync, type ZlibOptions } from "node:zlib";
import type { InflateOutcome, ZlibInflater } from "../domain/code-mode-exec/git-read/git-objects.js";

function inflateCapped(compressed: Uint8Array, options: ZlibOptions): InflateOutcome {
  try {
    return { kind: "inflated", bytes: inflateSync(compressed, options) };
  } catch (error) {
    // Node 24: output past maxOutputLength throws a RangeError; corrupt or truncated input throws a plain Error (measured).
    return error instanceof RangeError ? { kind: "over_cap" } : { kind: "corrupt" };
  }
}

export const nodeZlibInflater: ZlibInflater = {
  inflate: (compressed, maxBytes) => inflateCapped(compressed, { maxOutputLength: maxBytes }),
  inflatePrefix: (compressedPrefix, maxBytes) => inflateCapped(compressedPrefix, { finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: maxBytes }),
};
