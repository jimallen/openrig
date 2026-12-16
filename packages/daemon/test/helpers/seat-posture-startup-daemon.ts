// A real daemon for seat-posture-startup.real.test.ts: createDaemon on a database file and a private core (the env says which), nothing stubbed.
// It asks the daemon two things about one seat and writes the answers to SPS_OUT: what the SessionTransport startup built would put on a
// "not yet received" answer, and what the node list route serves for the seat.
import { createDaemon } from "../../src/startup.js";
import { writeAnswersAtomically } from "./seat-posture-answers-io.js";

const { SPS_DB: db, SPS_OUT: out, SPS_SEAT: seat, SPS_RIG: rigId } = process.env;
if (!db || !out || !seat || !rigId) throw new Error("SPS_DB, SPS_OUT, SPS_SEAT and SPS_RIG are required");

const daemon = await createDaemon({ dbPath: db });
// Test-only clock for rendering after the real daemon has finished its startup work.
if (process.env["SPS_FIXED_NOW"] !== undefined) {
  const fixed = Number(process.env["SPS_FIXED_NOW"]);
  if (!Number.isFinite(fixed)) throw new Error("invalid SPS_FIXED_NOW");
  const RealDate = Date;
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) => {
      const value: unknown = Reflect.construct(target, args.length === 0 ? [fixed] : args, newTarget);
      if (!(value instanceof RealDate)) throw new Error("clock did not construct a Date");
      return value;
    },
    get: (target, property, receiver): unknown => property === "now" ? () => fixed : Reflect.get(target, property, receiver),
  });
}
const viaTransport = await daemon.deps.sessionTransport?.seatPostureFor(seat);
const list = (await (await daemon.app.request(`/api/rigs/${rigId}/nodes`)).json()) as { canonicalSessionName?: string; seatPosture?: unknown }[];
const viaRoute = list.find((n) => n.canonicalSessionName === seat)?.seatPosture ?? null;
writeAnswersAtomically(out, { hasReaderInDeps: typeof daemon.deps.seatTerminalStatus === "function", viaTransport, viaRoute });
process.exit(0);
