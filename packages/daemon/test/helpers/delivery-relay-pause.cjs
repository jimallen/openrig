// OF-229. Pauses the relay for good right after it links its gate record into a `seen` folder, and says so by creating DELIVERY_LINKED_FLAG.
// The stub seat kills the relay there: the text is on its stdout and the record is on disk, and the process never exits. Nothing else changes.
const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const link = fs.linkSync;
/**
 * @param {import("node:fs").PathLike} from
 * @param {import("node:fs").PathLike} to
 */
fs.linkSync = function patched(from, to) {
  link.call(fs, from, to);
  const flag = process.env["DELIVERY_LINKED_FLAG"];
  if (path.basename(path.dirname(String(to))) === "seen" && flag) {
    fs.writeFileSync(flag, "");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
  }
};
