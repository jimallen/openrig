// workspaces-xquh: a stand-in for the daemon. It issues ONE send through HcDelivery (so the core holds it for a person), lets the caller's
// timeout elapse so the connection is HELD, prints the pending record as JSON, and then waits to be killed. argv: socket, seat, token.
import { HcClient } from "../../src/adapters/hc-client.js";
import { HcAttach } from "../../src/adapters/hc-attach.js";
import { HcInput } from "../../src/adapters/hc-input.js";
import { HcDelivery } from "../../src/adapters/hc-delivery.js";
import { systemClock } from "../../src/adapters/system-clock.js";

const [socket, seat, token] = process.argv.slice(2);
if (!socket || !seat || !token) throw new Error("usage: hc-held-send-owner.mts <socket> <seat> <token>");
const client = new HcClient(socket);
const delivery = new HcDelivery(client, new HcInput(client, new HcAttach(socket), { deliveryTimeoutMs: 800 }), { clock: systemClock });
const outcome = await delivery.deliver(seat, `owner text <${token}>`, { token });
process.stdout.write(`PENDING ${JSON.stringify({ state: outcome.state, pending: "pending" in outcome ? outcome.pending : null })}\n`);
setInterval(() => undefined, 1_000);  // alive, holding its connection, until the test kills it
