---
kind: as-built
title: Mission Control — Queue Observability + Verb Contract
status: active
topics: [coordination, observability]
domains: [engineering-advisor, operating-advisor, orchestrator, human-operator]
applies-when: |
  Need to know how the daemon-backed Mission Control surface works — the
  seven views, the eight write verbs, the action audit table, the
  peer-trust gate in front of it, or how queue observability maps to the
  coordination primitive's sources.
siblings: [coordination-primitive.md, workflow-runtime.md, ../ui/project-and-for-you.md]
prerequisite-reads: [../README.md, coordination-primitive.md]
last-verified-against-source: e8f0ab340db773392ec8be75b072d1c0f3068a50
last-updated: 2026-10-08
---

# Mission Control — Queue Observability + Verb Contract

Mission Control is the daemon's queue-observability and operator-action
surface, mounted at `/api/mission-control` over the coordination primitive's
`queue_items` and `stream_items` (see `coordination-primitive.md`). It has
seven views, eight verbs, a recent-ships cap of 10
(`mission-control-read-layer.ts:107`), and a daemon-backed action audit
table. In the web UI the old `/mission-control` page now redirects to
`/for-you`, and the For You feed carries the verb actions (§6).

> Verified against source at main `e8f0ab340db773392ec8be75b072d1c0f3068a50`. A bare file name such as
> `mission-control-read-layer.ts:31` is in
> `packages/daemon/src/domain/mission-control/`; `domain/…`, `routes/…`,
> `middleware/…`, `db/…`, `index.ts`, `server.ts` and `startup.ts` are under
> `packages/daemon/src/`. Each count sits beside the command that produces
> it; run the command from the repository root to refresh it.

## 1. The seven views

`MISSION_CONTROL_VIEWS` is the canonical view list
(`mission-control-read-layer.ts:31–39`): `my-queue`, `human-gate`, `fleet`,
`active-work`, `recent-ships`, `recently-active`, `recent-observations`.

Views: **7** — `sed -n '/^export const MISSION_CONTROL_VIEWS = \[/,/\] as const;/p' packages/daemon/src/domain/mission-control/mission-control-read-layer.ts | grep -c '^  "'`

All seven return rows in the 9-field phone-friendly content model,
`CompactStatusRow` (`mission-control-read-layer.ts:60`): rig/mission name,
current phase, active|idle|attention|blocked|degraded, next-action,
pending-human-decision, read-cost, last-update timestamp,
confidence/freshness, evidence link. The type's doc comment
(`mission-control-read-layer.ts:43–59`) makes the model non-negotiable across
all seven views: UI may render compact, JSON preserves all nine. Four further
optional fields carry the queue item's id and context.

Required row fields: **9** — `sed -n '/^export interface CompactStatusRow {/,/^}/p' packages/daemon/src/domain/mission-control/mission-control-read-layer.ts | grep -c -E '^  [a-zA-Z]+:'`

`MissionControlReadLayer.readView` (`mission-control-read-layer.ts:143`) maps
each view to its source:

- `my-queue` / `human-gate` / `active-work` / `recent-ships` query
  `queue_items` via `QueueRepository`. `my-queue` uses the `operatorSession`
  query parameter when given, else `workspace.operator_seat_name` (default
  empty), else the only registered human; when none is found, or more than
  one, it returns no rows and a `degradedFields` note rather than widening the
  view (`mission-control-read-layer.ts:137–141`, `:166–168`;
  `routes/mission-control.ts:521`).
- `fleet` calls `MissionControlFleetCliCapability.rollupFleet()`
  (`mission-control-read-layer.ts:197`;
  `mission-control-fleet-cli-capability.ts:109`), which walks the rig
  registry (`:110`), summarises each rig's `queue_items` (`:135`), and runs a
  per-rig CLI capability probe (`makeLocalCliCapabilityProbe`, `:77`, wired
  at `startup.ts:1597`).
- `recently-active` delegates to the view projector's built-in
  `ViewProjector.show("recently-active")` (`mission-control-read-layer.ts:246`).
- `recent-observations` reads the latest 50 `stream_items` via `StreamStore`
  with `direction: "latest"` (`mission-control-read-layer.ts:265–268`).

There is no filesystem fallback. When no `StreamStore` is wired,
`recent-observations` returns no rows with
`sourceFallback: "stream-store-not-wired"`
(`mission-control-read-layer.ts:258–262`), and `fleet` always reports
`sourceFallback: "daemon-internal-projection"`
(`mission-control-fleet-cli-capability.ts:156`).

> Scope note: this module describes the daemon's verb vocabulary. It does
> NOT enumerate which verbs the For You cards offer; that surface is
> described in `../ui/project-and-for-you.md`. The terminal UI opened by bare
> `rig` or `rig tui` is called the "mission-control TUI" in source
> (`packages/tui/README.md:1`), but it does not call these routes.

## 2. The eight verbs (the write contract)

`MISSION_CONTROL_VERBS` (`mission-control-action-log.ts:14–26`) is the verb
list. The verbs execute through `MissionControlWriteContract.act`
(`mission-control-write-contract.ts:131`); the closure mapping is
`verbToClosure` (`:509`).

Verbs: **8** — `sed -n '/^export const MISSION_CONTROL_VERBS = \[/,/\] as const;/p' packages/daemon/src/domain/mission-control/mission-control-action-log.ts | grep -c '^  "'`

| Verb | Effect |
|---|---|
| `approve` | `state="done"`, `closure_reason="no-follow-on"` |
| `deny` | `state="done"`, `closure_reason="denied"` |
| `route` | `state="handed-off"`, `closure_reason="handed_off_to"`, `closure_target`+`handed_off_to`=route target; creates a new queue item at the route target (1-hop) |
| `annotate` | no queue mutation; audit record only |
| `hold` | `state="blocked"`, `closure_reason="blocked_on"` |
| `drop` | `state="done"`, `closure_reason="canceled"` |
| `handoff` | same closure and new destination item as `route`; the 4-step shape (see below) |
| `resolve` | only for a `blocked` item parked on a human seat: moves it to `in-progress` with the required decision text as the transition note; no closure and no new item (`:369`, `:386`, `:410–411`). After commit it sends a best-effort nudge with the decision text to the item's owner unless `notify: false` (`:450–467`); the CLI wrapper is `rig queue resolve <qitemId> --decision <text>` (`packages/cli/src/commands/queue.ts:828`) |

`annotate` requires `annotation`, `hold` and `drop` require `reason`, `route`
and `handoff` require `destinationSession`, and `resolve` requires a non-empty
`decision`. A missing `annotation`, `destinationSession` or `decision` returns
400. A `drop` without `reason` passes the queue closure check and is refused by
the audit record instead; the wrapped `reason_required` error has no status
mapping, so it returns 500 (`mission-control-action-log.ts:128–133`,
`mission-control-write-contract.ts:245–248`). Items already `done` or
`handed-off` are refused with 409 `qitem_already_terminal`, except under
`resolve`, which answers 409 `qitem_not_leg1_parked` for any item not parked on
a human seat. An unknown item returns 404 `qitem_not_found`
(`routes/mission-control.ts:240–251`, `:330–341`).

Each verb is one atomic daemon transaction opened by `SqliteMissionControlWriteStore`
(`adapters/sqlite-mission-control-write-store.ts`, `applyClosure` `:82`,
`applyAnnotation` `:135`, `applyResolution` `:150`): the queue mutation via
`QueueRepository.updateWithinTransaction()` (`domain/queue-repository.ts:2371`,
which keeps the hot-potato closure validation — see
`coordination-primitive.md` §3), an audit row in `mission_control_actions`
(`:115`, `:140`, `:158`), and a persisted `mission_control.action_executed`
event via `appendEventInTransaction(this.db, ...)` (`:118`, `:141`, `:159`), all
in one `db.transaction`. After the transaction commits, the write store calls
`this.eventBus.notifySubscribers(...)` for each persisted event (`:129`, `:144`,
`:162`) so subscribers observe committed rows from the log only.

The 4-step `handoff` shape (source-update + destination-create + best-effort
notify + audit-record append) is shared by `route`. The destination item is
created in the same transaction (`createWithinTransaction`, `:173`), along
with the successor's wake intent (`stageWakeIntent`, `:195`, checked by
`assertTerminalClosureHasIntent`, `:242`). The wake itself runs after commit
(`deliverWakeForSuccessor`, `:264`). It is on unless the caller passes
`notify: false` (`domain/queue-repository.ts:1182`), and a notify failure
does NOT roll back durable mutations (`mission-control-write-contract.ts:272–275`).
A failed destination create rolls back the source closure, the audit row and
the new item together
(`packages/daemon/test/mission-control-write-contract.test.ts:220`).

## 3. The action audit table

`mission_control_actions` (`db/migrations/037_mission_control_actions.ts:58`
`CREATE TABLE IF NOT EXISTS mission_control_actions`) is append-only at the
API surface: `record()` is the only writer `MissionControlActionLog` exposes
(`mission-control-action-log.ts:113`). It records every operator action
through Mission Control with before/after queue item snapshots for forensic
reconstruction. Columns include `action_verb` (TEXT, app-layer enum
enforcement, `037_mission_control_actions.ts:60`) and `acted_at` (TEXT NOT
NULL ISO timestamp, `037_mission_control_actions.ts:63`);
indexes `(acted_at DESC, action_verb)`, `(qitem_id, acted_at DESC)`,
`(actor_session, acted_at DESC)` (`037_mission_control_actions.ts:72–77`).
One later migration adds a nullable `identity_provenance` column
(`db/migrations/065_identity_provenance.ts:18`). The acting session comes
from the `X-OpenRig-Session` header when present (the CLI sends it); a
headerless browser request falls back to the body `actorSession`. The row
records how the actor was established: `transport:v1`, `relay:v1` for a
forwarded request, `claimed:v1` for a headerless body actor, or
`origin-unknown:v1` (`routes/mission-control.ts:347–351`;
`routes/require-sender-identity.ts:120`).

Scope approvals (`POST /api/scope/approve`) also append `approve` rows through
the same `MissionControlActionLog`, with `qitem_id` null and the scope target
in `audit_notes_json` (`domain/scope/scope-approve.ts:292`). The audit browse
(§4) reads only this table.

## 4. Peer-trust gate, notifications, audit browse

- **Peer-trust gate** — `middleware/peer-trust-gate.ts` (workspaces-06u5;
  Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token").
  There is no token. The daemon listens only on this host's tailnet address
  (a test home: the loopback test listener), and `peerTrustGateMiddleware`
  (`:64`), mounted on every path at `server.ts:935`, trusts a request by its
  connection alone: an in-process call, this host, or another tailnet host
  goes on; anything else, an unreadable socket and any request carrying a
  proxy mark (`PROXY_MARKS`, `:18`) is refused 403 `outside_tailnet`, reads,
  writes and `/healthz` alike. The rule that names the peer is
  `requestPeerOf` in `domain/network/remote-write-policy.ts`. Mission Control's
  routes carry no auth of their own: `POST /action` and
  `POST /notifications/test` are open to every trusted peer. A hostile
  tailnet node is out of scope. Every `/api/*` request, Mission Control's
  included, then passes the browser boundary (`server.ts:918`;
  `middleware/browser-boundary.ts`): only known target host names, and, when
  an `Origin` header is present, only the daemon's own UI origin or an
  `OPENRIG_ALLOWED_ORIGINS` entry. Nothing waives either check.
- **Notification dispatcher** — two adapters
  (`adapters/notification-adapter-ntfy.ts`, `adapters/notification-adapter-webhook.ts`) plus
  `notification-dispatcher.ts`. `OPENRIG_NOTIFICATIONS_MECHANISM` selects
  `ntfy`, `webhook` or `none`, and the default is `none`
  (`startup.ts:1642`). A dispatcher starts only when
  `OPENRIG_NOTIFICATIONS_TARGET` is also set (`:1643`, `:1650`) and the
  target URL passes validation (`:1661`); an unrecognized mechanism with a
  target set throws during daemon startup (`:1656–1659`). The ntfy adapter
  posts to a topic URL that the ntfy phone app subscribes to
  (`adapters/notification-adapter-ntfy.ts:1–8`). Notifications fire when a
  `human-gate` queue item is created, and also on each completed verb when
  `OPENRIG_NOTIFICATIONS_INCLUDE_VERB_COMPLETION=1` (`startup.ts:1648–1649`);
  each item, trigger and mechanism is sent at most once per daemon run
  (`notification-dispatcher.ts:119–134`, `:156–158`). `POST
  /notifications/test` returns 503 `notifications_unconfigured` when no
  dispatcher is running (`routes/mission-control.ts:481–492`).

  Adapters: **2** — `git grep -l 'implements NotificationAdapter' -- packages/daemon/src | wc -l`
- **Read-only audit-history browse** — `MissionControlAuditBrowse.query`
  (`audit-browse.ts:78`) over `mission_control_actions`, exposed at
  `GET /api/mission-control/audit` (`routes/mission-control.ts:441`) with
  filters (including `scope_tier`, `scope_id`, `scope_path` and
  `approval_scope` for scope-approval rows) and `(limit, before_id)`
  pagination cursored on SQLite `rowid` (`audit-browse.ts:134`); the page size
  defaults to 50 and is capped at 200 (`audit-browse.ts:61–62`).

## 5. Mission Control events

The `RigEvent` union starts at `domain/types.ts:108`; its four
`mission_control.*` members are at `domain/types.ts:308–313`.

`RigEvent` members: **98** — `sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts | grep -c 'type: "'`

`mission_control.*` members: **4** — `sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts | grep -c 'type: "mission_control\.'`

- `mission_control.action_executed` — written by the write contract
  (`mission-control-write-contract.ts:225`).
- `mission_control.cli_drift_detected` — emitted by the fleet capability
  probe (`mission-control-fleet-cli-capability.ts:171`).
- `mission_control.notification_sent` / `mission_control.notification_failed`
  — emitted by the notification dispatcher (`notification-dispatcher.ts:174`,
  `:184`).
- *(retired)* `mission_control.view_refreshed` — retired per #490; views are
  read-on-demand queries without background refresh caching.

## 6. Route surface

`missionControlRoutes()` is mounted at `/api/mission-control`
(`server.ts:1080–1083`). Routes (`routes/mission-control.ts`): `GET /views`
(`:119`), `GET /cli-capabilities` (`:124`), `GET /destinations` (`:136`),
`GET /sse` and its alias `GET /watch` (`:163–164`; they forward
`action_executed` and `cli_drift_detected` events,
`:150–151`), `POST /action` (`:170`), `GET /audit` (`:293`),
`POST /notifications/test` (`:333`), and `GET /views/:view-name`
(`:361`). None is gated beyond the peer-trust gate (§4).

`POST /action` accepts an optional `hostId`: for a non-local host it forwards
the same verb to that host's daemon (http-transport host entries only; 10 s
timeout). The origin host writes the audit row and nothing is written
locally; a forwarding failure returns 502 `remote_action_failed` with a
`failureClass` (`routes/mission-control.ts:208–217`).

In the web UI (`packages/ui/src/routes.tsx`), `/mission-control` is a
redirect to `/for-you` (`:495–500`). `/for-you` renders the For You `Feed`
(`:130–134`), whose cards call `POST /action` through `VerbActions`
(`packages/ui/src/components/for-you/FeedCard.tsx:13`), and `/search` renders
`AuditHistoryView` over `GET /audit` (`routes.tsx:304–308`).
`MissionControlSurface`
(`packages/ui/src/components/mission-control/MissionControlSurface.tsx:9`)
still exists and renders the same `Feed`, but nothing imports it. UI detail
lands in `../ui/project-and-for-you.md`.

## See also

- `coordination-primitive.md` — the `queue_items`/`stream_items` sources
  Mission Control reads, and the hot-potato closure contract verbs honor.
- `workflow-runtime.md` — the workflow transactional-scribe runtime.
- `../ui/project-and-for-you.md` — the For You feed that carries the verb
  actions in the web UI.
- Source roots: `packages/daemon/src/domain/mission-control/`,
  `packages/daemon/src/middleware/peer-trust-gate.ts`,
  `packages/daemon/src/routes/mission-control.ts`,
  `packages/daemon/src/db/migrations/037_mission_control_actions.ts`.
