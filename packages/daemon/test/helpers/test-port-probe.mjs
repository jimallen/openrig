// Static helper script extracted from test-ports-core.mjs (workspaces-qfr4f R192 Option A):
// probes a single loopback port on 127.0.0.1 and closes immediately; exit 0 when free, exit 1 on error.
import { createServer } from "node:net";

const port = Number(process.argv[2]);
const srv = createServer();
srv.once("error", () => process.exit(1));
// loopback only, spelled out for the loopback census (test-listen-loopback-census)
srv.listen(port, "127.0.0.1", () => srv.close(() => process.exit(0)));
