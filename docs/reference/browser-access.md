
## Browser access and allowed addresses

The OpenRig daemon listens only on this machine's tailnet address, and it trusts a request by where
its connection came from: this machine or another host of your tailnet. There is no token. A request
from anywhere else, or one that came through a proxy, is refused. The daemon then answers its API
only when the request is addressed to this machine and, if it comes from a web page, only when that
page is the OpenRig UI or a page you allowed.

### What works with no setup

- The CLI, the TUI and agents on this machine. They find the daemon at its tailnet address on their
  own; `rig daemon status --json` shows it. The daemon does not listen on `localhost` or
  `127.0.0.1`.
- Other OpenRig hosts and clients on your tailnet that reach this daemon by its tailnet IP address,
  its own hostname, or its own Tailscale name (for example `my-machine.your-tailnet.ts.net`, or the
  short `my-machine`). The daemon learns its own Tailscale name automatically from Tailscale on this
  machine.
- The web UI, when it is turned on (`rig config set ui.enabled true`, then restart the daemon) and
  opened from this machine or another tailnet host over `http` on the daemon's own port, at any
  address the daemon accepts, including its Tailscale name. A UI page served from another origin
  also needs its exact origin in `OPENRIG_ALLOWED_ORIGINS`, then a daemon restart.

### When you see a refusal

The daemon answers `403` with a sentence that says what to do. There are three kinds:

- **The request is not from your tailnet** (`outside_tailnet`). It came from a host outside the
  tailnet, or it carries a proxy mark (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`,
  `Tailscale-Funnel-Request` and the like), which a reverse proxy or Tailscale Funnel adds. This
  applies to every path, `/healthz` included. Send the request from this machine or another tailnet
  host, directly to the daemon's tailnet address, with no proxy in between. No setting changes this.
- **The address is not recognized** (`untrusted_host`). You reached the daemon by a name it does not
  know as its own, such as a custom DNS name or an alias in `/etc/hosts`. Use the tailnet IP address
  or the machine's own name instead, or list the name you use: `OPENRIG_ALLOWED_HOSTS=rig.example.com`
  in the daemon's environment, then restart the daemon. Nothing else waives this check.
- **The web page is not allowed** (`browser_origin_refused`). A browser page that is not the
  OpenRig UI at the daemon's own address called the API. This includes another local app or
  development server on a different port. To allow a page, list its exact origin:
  `OPENRIG_ALLOWED_ORIGINS=http://my-machine:5173` in the daemon's environment, then restart the
  daemon. Nothing else waives this check.

`OPENRIG_ALLOWED_HOSTS` lists names you use to reach the daemon. `OPENRIG_ALLOWED_ORIGINS` lists
web pages allowed to call it. They are separate. Separate several entries with commas. Pages on
other origins cannot read the refusal; the message is for you, the CLI and agents.

### Limits

- If you rename the machine in Tailscale, the daemon keeps accepting its previous name until it
  restarts or until it next looks its name up after seeing an unrecognized one.
- If the daemon has not reached Tailscale's resolver since it started, its Tailscale name is
  refused until a lookup succeeds. A later failed lookup keeps the name it already learned. IP
  addresses keep working.
- With no tailnet address on this machine, the daemon has no listener until Tailscale gives the
  machine one.
- Any host of your tailnet may read and write. A hostile tailnet node is outside what this protects
  against.
- This protects against unknown web pages and unknown names. It is not complete browser isolation:
  a page on another site, open in a browser on a tailnet host, can still cause a simple read request
  to an address the daemon accepts, although it cannot read the answer.
