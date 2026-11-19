# OpenRig UI digital-twin harness (OPR.0.4.1.11.1)

Builds the **real** `@openrig/ui` App with dummy data into ONE self-contained,
double-clickable `intent.html` — so an agent can fork a feature-version, change the one
thing a slice proposes, and emit a clickable mockup that is **1:1 with the live UI by
construction** (it IS the real components; it never needs manual re-syncing).

## Per-slice authoring loop (~2 steps + capture)

1. **Change the one thing** the slice proposes — edit a value in `twin/fixtures.ts` (a
   data/state proposal) or the component/variant under proposal in `src/`. The diff of that
   edit is the durable essence of the change.
2. **`npm run twin:build`** (in `packages/ui`) → emits `twin-out/intent.html` (single file).
   Target a surface with `TWIN_ROUTE`, e.g.
   `TWIN_ROUTE=/topology/rig/rig_delivery npm run twin:build`.
3. **(capture)** screenshot it → `intent.png`:
   `"<chrome>" --headless=new --window-size=1440,900 --virtual-time-budget=9000 --screenshot=intent.png "file://$PWD/twin-out/intent.html"`

Per-slice durable record = the `change.diff` + `intent.png` (the heavy `intent.html` is
regenerable on demand; `twin-out/` is gitignored).

## Seams (daemon-free, NOT MSW)

The twin renders the real App with three thin seams installed before any `@openrig/ui`
module imports (`twin-main.tsx`):

- **cache-seed** (`seed.ts`) — seeds the react-query cache from typed fixtures under the
  exact queryKeys, with `staleTime:Infinity`/`retry:false`. Instant first paint.
- **fetch stub** (`fetch-stub.ts`) — a `globalThis.fetch` override answering `/api/*` from
  the SAME typed fixtures. Required because several hooks hardcode `staleTime:0 +
  refetchInterval` (`useNodePreview`/`useSessionPreview`, `useSettings`, `useSpecLibrary`,
  `useContextFleet`, `useFiles`) and background-refetch even when seeded. NOT MSW / no
  service worker. Benign 404 "unavailable" default so nothing rejects.
- **EventSource stub** (`eventsource-stub.ts`) — no-op for live SSE, EXCEPT it emits a fixed
  set of seeded activity events on `/api/events` so the SSE-driven For-You feed +
  topology activity render cards 1:1.

## Drift guard (FR-4 / D-2)

`twin:build` runs `tsc -p tsconfig.twin.json` first. Fixtures are typed against the REAL
exported hook interfaces (`RigSummary`, `NodeDetailData`, `SliceListResponse`, …), so a
real-interface change BREAKS the twin build = compile-time drift detection. (Proven: a
`string` where a `number` is required fails with `TS2322`.)

## Surfaces seeded (1:1 verified)

| Surface | Route | Driven by |
|---|---|---|
| Dashboard | `/` | rigs/summary, ps, spec-library |
| Topology graph | `/topology/rig/<rigId>` | rig/<id>/graph (xyflow nodes/edges) |
| Live node details | `/rigs/<rigId>/nodes/<logicalId>` | NodeDetailData + session-preview (terminal) |
| For-You feed | `/for-you` | seeded SSE activity events + slices (storytelling) |
| Workspace | `/project` | /api/slices + workspace.root setting |
| Library | `/specs` | spec-library |

## Adding a new surface

1. Add a typed fixture in `twin/fixtures.ts` (against the real hook interface).
2. Seed its queryKey in `seed.ts` and/or add an `/api/*` route in `fetch-stub.ts` (for
   force-refetch hooks). For SSE-driven surfaces, add events to `feedEvents`.
3. `TWIN_ROUTE=<route> npm run twin:build` and screenshot.

## Accessibility scan: `npm run twin:a11y` (workspaces-o9o.130)

```
CHROME_BIN=<chrome> npm run twin:a11y -- --out <dir> [--no-sandbox] [--only <surface id>[,<id>...]] [--start-timeout-ms <ms>] [--all-rules]
```

Builds the twin for every surface in `twin/capture/a11y-report.ts` (each route of `src/routes.tsx`, plus the dialogs the
twin can open), opens it in headless Chrome, and runs axe-core's own `axe.min.js` with its **default rules** (none
disabled or filtered) in light and dark. Writes `a11y-report.md` (violations by rule, then the surfaces and themes each
hit) and `a11y-report.json`.

- A route the twin has no fixture for is listed in `NOT_SCANNED` with the reason; a test fails if a route is in neither list.
  Since workspaces-tfl every route is scanned (`twin/fixtures-coverage.ts` holds the fixtures that made the last four reachable).
- A surface can carry scripted **steps** (workspaces-tfl), run in order before the scan: `click`, `focus` (keyboard focus,
  checked against `:focus-visible`) or `hover` (checked against `:hover`) on the first element matching a selector, then wait
  for an `expect` selector. A dialog surface's steps open the dialog; a `state: ` surface's steps leave a row expanded, a card
  open or an element focused or hovered. A step whose element is missing, or whose focus or hover does not take, fails the scan
  with its number, so a scan never silently measures the wrong state. A page surface whose first step only `expect`s an element
  proves its fixture rendered rather than an empty or error state.
- The app's menus are native `<select>`s: their open list is drawn by the browser, not the DOM, so there is no open-menu state
  to scan.
- `--all-rules`: a one-off audit with every rule axe-core has, the ones off by default (`target-size`,
  `color-contrast-enhanced`, ...) and the experimental ones too. Each scan checks that axe evaluated every rule. Its findings are
  filed as beads, not added to any baseline, so `--check` and `--update` refuse it (exit 2).
- Dialogs are every component in `src` that renders one (a hand-written `role="dialog"`, a Radix `DialogContent`, a
  `VellumSheet`), not only the Radix ones. Each is scanned through a dialog surface, or listed in `DIALOGS_NOT_SCANNED`
  with the reason the twin cannot open it; a test fails if one is in neither. Since workspaces-tfl only dialogs nothing in
  `src` opens are listed there (the drawer's "system" kind, `SnapshotPanel`, `TestsVerificationTab`'s viewer), and a test
  checks that they still have no opener.
- If Chrome does not start or answer within `--start-timeout-ms` (default 20000), the scan exits 1 (2 under `--check` or
  `--update`: the run cannot judge) and leaves neither Chrome nor its profile behind.
- A page that crashes to the router's error screen is a failed scan with the error, never a scan of the error screen.
- `--no-sandbox`: only where Chrome cannot use its sandbox (unprivileged user namespaces disabled, e.g. Ubuntu 23.10+).
- It is a manual script, not part of `npm test` (one twin build per route). The fast check that axe runs at all,
  `test/a11y-axe.test.tsx`, is part of `npm test`.

### The regression gate: `--check` against `test/a11y-baseline.json` (workspaces-e7e)

```
CHROME_BIN=<chrome> npm run twin:a11y -- --out <dir> --check [--no-sandbox] [--baseline <file>]
```

`test/a11y-baseline.json` records every violation the scan accepts today: per axe rule, per scan (`<surface> [<theme>]`),
the offending elements' selectors. `--check` runs the whole scan and compares:

| Exit | Meaning |
|---|---|
| 0 | Pass: every violation is in the baseline, and every baseline entry is still violated. |
| 1 | Drift, and only drift: a violation not in the baseline (a fixed rule came back, or a new one), or a baseline entry no longer violated (stale). |
| 2 | Cannot judge: a scan failed or did not run, Chrome did not start, no baseline file, or a bad flag. Never read this as a regression. |

Without `--check` or `--update` the scan only reports: it exits 0, or 2 when any scan failed or did not run. Any run refuses
an unknown flag, a stray argument, a value after a flag that takes none, or a flag missing its value, with exit 2.

- **The baseline only shrinks.** `--update` (instead of `--check`) rewrites it from the run, refuses an incomplete run, and
  refuses a new violation unless `--accept-new` is given too. Recording a new violation is a reviewed decision, never a way to
  turn a red gate green.
- **Stale fails.** The change that fixes a baselined violation shrinks the baseline (`--update`) in the same change.
- `--check` and `--update` need the whole scan, so they refuse `--only`.
- The decision is pure and unit-tested without a browser (`twin/capture/a11y-baseline.ts`, `test/a11y-baseline.test.ts`,
  part of `npm test`, which also fails on a baseline that is not in canonical form or names a scan the gate does not run).
- The browser run takes about 15 minutes and needs Chrome, so it is not part of `npm test`: run it before merging a change
  to `packages/ui`, on a machine shared by several agents under its heavy-job queue.
- Selectors come from axe and can change when a baselined element's markup changes; that reads as one new and one stale
  entry. Once the change is reviewed, re-run `--update --accept-new`: `--update` alone refuses the new selector.

## Known follow-up

Graph rigNode badges read STALE/UNKNOWN — the per-node LIVE activity comes from the SSE
topology-activity baseline + clock-freshness, not the static graph fixture. Seeding live
node-activity events is a separate small task; the graph STRUCTURE renders 1:1.

## Gotcha — font stacks in component-scoped CSS (test-invisible footgun)

`@fontsource-variable/*` packages register the family name **`<Family> Variable`**
(`Space Grotesk Variable`, `JetBrains Mono Variable`), NOT the plain name — that
is what `main.tsx` imports and what `tailwind.config.ts` `fontFamily` points at.
A component-scoped CSS file (e.g. a per-surface `*.css`) whose `font-family`
leads with the plain `"JetBrains Mono"` / `"Space Grotesk"` falls through to the
system font **silently**: no build error, jsdom can't catch it in a unit test,
and it surfaces only as visual drift vs the twin/mockup (wrong headline +
mono weight). Lead component-scoped stacks with the registered Variable family
first, mirroring the tailwind tokens, e.g.
`"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace` and
`"Space Grotesk Variable", "Space Grotesk", system-ui, sans-serif`. When you
capture against a mockup, eyeball the headline/mono fonts before declaring a
fidelity PASS. (Surfaced OPR.0.4.1.14.)
