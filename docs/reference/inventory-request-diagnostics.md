# Inventory request diagnostics

The private slow-operation log can correlate explicitly marked inventory reads.
This diagnoses future observations; it does not repair a timeout or establish the
cause of an earlier uncorrelated request.

Send exactly one `X-OpenRig-Diagnostic-Attempt` header containing a fresh lowercase
UUIDv4 on a `GET /api/rigs` or `GET /api/rigs/:id/nodes` request. The token is only a
correlation hint. It grants no authority, triggers no retry, and changes neither
the response nor its timeout. Invalid or duplicate tokens are ignored by the
observer. Do not copy the token to incidental identity or health checks.

Records use `schema: openrig.request-phase/v1` in the existing
`logs/slow-operations.jsonl`. Each process has an observation `epoch` and sequence
`seq`. An activation record carries the installed build stamp (`semver`,
`commit`, `dirty`, `builtAt`; each is null in an unstamped development build).
Each admitted request gets a distinct
`serverRequestId`, even if a caller reuses an `attemptId`. Routes are recorded as
`rigs_list` or `rig_nodes`, never a rig name or full URL.

The phases are:

- `node_arrival`: the existing Node HTTP request listener ran. This is after HTTP
  parsing and JavaScript scheduling, not a socket-arrival timestamp.
- `hono_enter` / `hono_exit`: application middleware started/finished.
- `handler_enter` / `handler_exit`: the actual inventory handler started/finished.
  Gate rejection or read-through may have no local handler entry.
- `sql_begin` / `sql_end`: the root list's SQLite prepare/read, excluding row mapping.
  Other node-inventory queries are not individually traced.
- `response_finish`: Node completed its server-side response writes; this does not
  prove that the client consumed the body.
- `response_close`: records `headersSent`, `writableFinished` and status. A normal
  close after finish is not failure. A premature close does not identify its cause.
- `request_aborted`: only when Node emits that incoming-request event. A GET client
  timeout often appears as response close instead. Handler work can finish later.
- `trace_expired`: diagnostic state expired; the request was not canceled.

`elapsedMs` is process-local monotonic time since observation activation;
`requestElapsedMs` is since the request event. `utc` is a dated anchor. Never
subtract monotonic times across processes. A client's useful counterparts are its
logical start, actual fetch invocation, headers received, body completion, signal
abort and final outcome. Fetch invocation does not prove a socket write.

The existing 250 ms event-loop tick provides bounded recent timing context and
`event_loop_gap` records for tick intervals of at least 500 ms. The gap is reported
when the loop resumes. An indefinite stall or killed process cannot report its
end. This does not change the existing lifetime histogram or health verdict.

## What held the daemon

A gap says how long the daemon was blocked, not by what. To record that, run
`rig config set daemon.record_blocks true`, then have the operator restart the daemon. It is off by
default, and while it is off nothing of it runs.

While it is on, a second thread watches the main one. When the main thread has not moved for 1 s, the
second thread looks at it five times, 40 ms apart, through the inspector built into Node, inside the process
(no port is opened). Each look stops the main thread for well under a millisecond on an ordinary host, longer
on a starved one. When the main thread is free again, one line with `phase: event_loop_block` is written:

- `began`: when the thread was last seen moving. It matches the `event_loop_gap` line of the same block: that
  line is written at the end of the block, `gapMs` later.
- `stuckMs`: how long it had been stuck when the block was noticed. `waitedMs`: how long the first look then
  took to come. `looks`: how many looks fell inside the block.
- `elapsedMs`: how long the whole block lasted. `cpuMs`: the processor time the main thread had in it.
  `processCpuMs`: the same for all threads of the daemon. `cpuMs` near `elapsedMs` is work that takes that long.
  `cpuMs` far below it means the thread stood waiting: for a processor on a busy host, a lock, a disk or a child
  process; the line does not say which. `cpuMs` is `null` on Node before 22.19, which cannot tell it.
- `heldBy`: `javascript`; `not-javascript` (the thread could not be reached for a second or more, for example a
  synchronous child process or one long database call); or `ended-first` (the block was over before it could be
  looked at twice).
- `calls`, for `javascript`: the calls that at least half of the looks agree on, outermost first. Each is a
  function name, the file and line it is written at in the code of the daemon, and the looks it was in (`5/5`).
  `...` stands for calls left out in the middle, and `(outside the daemon)` for any run of calls in code that is
  not the code of the daemon: a dependency, or Node itself.

A block of 3 s or more is always looked at; of shorter ones, one a minute; never more than 60 blocks an hour. The looks cover about 200 ms, not the whole
block. Beginning them lengthened a block by 60 to 90 ms on Linux with Node 24.
The line holds no arguments, no values, and no names or paths outside the code of the daemon. If a block cannot be
recorded, the daemon log says so once, with one of these reasons and never the text of an error: `worker-not-started`,
`worker-error`, `worker-ended`, `message-unreadable`, `look-failed` (the second thread has stopped, for example because a look had not ended 5 s after the main thread moved
again; blocks are not recorded until the daemon restarts), `record-refused` or `record-failed` (this record was lost; the next ones are
still tried).

Diagnostic limits: 128 admitted requests per monotonic minute, 128 active traces,
16 distinct phases per trace, 60-second observation lifetime, 40 recent ticks,
1 KiB per record and 1024 outstanding diagnostic writes. Overflow drops diagnostic
observations, never requests. The existing 1 MiB log plus three rotated files and
0600 file modes apply. The worker writes asynchronously; HTTP observation never
waits for fsync or the synchronous slow-operation BEGIN barrier.

Records carry cumulative `rejected` (admission refused), `expired` and
`observerErrors` counters and writer
`coverage` counters (`offered`, `enqueued`, `dropped`, `acknowledged`, `failed`,
`pending`, `recorderHealthy`). Writer counters describe the state sampled for that
record, not an acknowledgment of that record itself. Retained epoch/sequence
ranges can be read from the current and rotated logs; the log is not an archive.
A missing activation/tail, sequence loss, recorder failure, overflow, expiry or
rotated-away interval makes the corresponding coverage incomplete. Source tests
without the Node raw-request binding cannot establish Node arrival.

Missing arrival is unknown by default. Even a complete covered interval only
establishes that no matching JavaScript request event was observed there; it does
not distinguish a client that never sent from network, parser or event-loop delay.
HTTP status at handler exit is a prepared response, and status at finish/close is
server-side state. Neither replaces the client's header/body receipt.

The new format contains no payloads, auth or raw identity headers, URL parameters,
SQL text, bind values, native identifiers or raw exception messages. Legacy
slow-operation records keep their existing format: their `outcome: ok` indicates
completion of the observed operation and is not an HTTP-success assertion.
