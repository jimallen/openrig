// Test-only barrier: both hook processes observe the absent seen-record before either continues.
const fs = module.require("node:fs");
const path = module.require("node:path");
const exists = fs.existsSync;
fs.existsSync = (name) => {
  const present = exists(name);
  if (!present && typeof name === "string" && path.basename(path.dirname(name)) === "seen" && /^[a-f0-9]{64}$/.test(path.basename(name))) {
    fs.writeFileSync(path.join(process.env.SPOOL_BARRIER, String(process.pid)), "");
    const deadline = Date.now() + 3000;
    while (fs.readdirSync(process.env.SPOOL_BARRIER).length < 2) {
      if (Date.now() >= deadline) throw new Error("spool barrier timed out");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  return present;
};
