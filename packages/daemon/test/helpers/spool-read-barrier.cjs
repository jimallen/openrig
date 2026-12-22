// Test-only barrier: both hook processes observe the absent seen-record before either continues.
const fs = module.require("node:fs");
const path = module.require("node:path");
const exists = fs.existsSync;
/** @param {import("node:fs").PathLike} name */
fs.existsSync = (name) => {
  const present = exists(name);
  if (!present && typeof name === "string" && path.basename(path.dirname(name)) === "seen" && /^[a-f0-9]{64}$/.test(path.basename(name))) {
    const barrier = process.env["SPOOL_BARRIER"];
    if (barrier === undefined) throw new Error("SPOOL_BARRIER is not set");
    fs.writeFileSync(path.join(barrier, String(process.pid)), "");
    const deadline = Date.now() + 3000;
    while (fs.readdirSync(barrier).length < 2) {
      if (Date.now() >= deadline) throw new Error("spool barrier timed out");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  return present;
};
