// Preload for of119-pi-runner-main-wiring.test.ts: runs the REAL pi-runner main() with (a) wall clock (Date.now / new Date())
// running 200x faster, so the alive tick's wall-clock cadence (60 s) is due at its first 5 s check, and (b) every fs.renameSync
// logged to $WIRING_RENAME_LOG, so the test can see that the sidecar is replaced through a rename. Nothing else is changed.
import fs from "node:fs";

const RealDate = Date;
const realNow = RealDate.now.bind(RealDate);
const t0 = realNow();
const fastNow = () => t0 + (realNow() - t0) * 200;

class FastDate extends RealDate {
  /** @param {[] | [value: number | string | Date] | [year: number, month: number, day?: number, hours?: number, minutes?: number, seconds?: number, ms?: number]} args */
  constructor(...args) {
    if (args.length === 0) super(fastNow());
    else if (args.length === 1) super(args[0]);
    else super(...args);
  }
  /** @override */
  static now() {
    return fastNow();
  }
}
Object.defineProperty(globalThis, "Date", { value: FastDate, writable: true, enumerable: false, configurable: true });

const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const log = process.env["WIRING_RENAME_LOG"];
  if (log) fs.appendFileSync(log, `${from} -> ${to}\n`);
  return rename(from, to);
};
