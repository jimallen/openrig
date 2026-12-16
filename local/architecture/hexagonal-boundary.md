# The daemon's hexagonal boundary (fork-owned)

**Fork-owned.** This page, `hexagonal-baseline.txt` beside it, `packages/daemon/test/fork-hexagonal-boundary.test.ts` and
`packages/daemon/test/helpers/fork-hexagonal-boundary.ts` exist only on the fork (jimallen/openrig). Upstream
(mvschwarz/openrig) has none of them and none of them is proposed upstream. In the fork's clones the git remote `origin`
is the fork itself, not upstream (see *Which commit is upstream*, below). OF-223; Jim's decision: "enforce + ratchet".
Measured at fork commit `eb2fe398`.

Why here and not in `ARCHITECTURE.md`: that file is upstream's, and this rule is the fork's. `local/` is the fork's directory for what is not for upstream
(`local/README.md`). `docs/` is not used: its guard admits only `docs/as-built/`, `docs/reference/` (which ships to every
user) and `docs/releases/`, and their indexes are upstream files. No upstream file links here; the census test's failure
message names this page, which is how a contributor who trips the rule finds it.

## The model

- **The domain** is `packages/daemon/src/domain/`: every file under it that the daemon build compiles (`.ts`, `.tsx`,
  `.mts`, `.cts` and their `.d.*` forms, read from `packages/daemon/tsconfig.json` through the compiler), nested folders
  included. It holds OpenRig's
  behaviour: services, orchestrators, the rules about rigs, seats, the queue and delivery.
- **A port** is an interface or type the domain declares for something it needs from the outside world (a terminal, a
  process, a file, the database, the clock). The domain owns its ports: they are declared in `src/domain`, in the domain's
  language, and shaped by what the domain needs, not by what one implementation happens to offer.
- **An adapter** implements a port against the outside world. Adapters live in `src/adapters/`.
- **The composition root** is `src/startup.ts` (`createDaemon()`): it constructs each adapter and hands it to the domain
  services that take the port, usually through a constructor. `src/routes/`, `src/middleware/`, `src/server.ts` and
  `src/index.ts` are the driving side (HTTP in); they may import both the domain and the adapters.

## The rule

A file in `packages/daemon/src/domain/` must not import:

1. **an adapter**: any module under `packages/daemon/src/adapters/` or `packages/daemon/src/middleware/` (rule `domain-imports-adapter`);
2. **the database layer**: any module under `packages/daemon/src/db/` (rule `domain-imports-db`);
3. **an infrastructure module** (rule `domain-imports-infrastructure`): `better-sqlite3` (and its subpaths), `hono` (plus `hono/*` and `@hono/*`, workspaces-ktio),
   and every Node built-in module in `module.builtinModules` (`node:` and bare forms, including subpaths) **except** the closed allowlist
   `ALLOWED_DOMAIN_NODE_BUILTINS` (`node:buffer`, `node:crypto`, `node:path`, `node:path/posix`,
   `node:string_decoder`, `node:url`, `node:util`) (`workspaces-j8q5z`, `workspaces-4irw9`). Everything else — including
   `node:fs`, `node:fs/promises`, `node:child_process`, `node:net`, `node:http`, `node:os`, `node:worker_threads`,
   `node:async_hooks`, `node:perf_hooks`, `node:timers/promises`, and every other Node builtin — is refused by default. The bare names (`fs`, `os`, `async_hooks`,
   `worker_threads`, ...) are normalized to their `node:` form and treated as the same modules.
4. **the global `fetch`** (rule `domain-uses-global-fetch`, workspaces-o9o.183): HTTP from the domain needs no import, so the
   import rules alone let it pass. A domain file that reaches the global `fetch` as a value is a violation, recorded as the
   pseudo-target `global:fetch` with kind `value`: a call `fetch(...)`, passing or storing it (`opts.fetchImpl ?? fetch`,
   `{ fetch }`), and `globalThis.fetch` or `globalThis["fetch"]` (also through `global`, `self` and `window`). Not counted:
   `fetch` in a type position (`typeof fetch` names the shape of a port, not the I/O), a property or member named `fetch`
   (`deps.fetch(...)`, `{ fetch: f }`), a `fetch` bound in an enclosing scope (a parameter, a variable, a function, a class
   or an import of that name), and a string or a comment. The fix is the same as for an import: the domain declares the
   HTTP it needs as a port (`SlackTransport` in `domain/gateway/slack/slack-api.ts` is one), an adapter implements it
   (`src/adapters/slack-http-transport.ts`), and the composition root hands it in.
5. **`Response` / `Request` construction** (rule `domain-constructs-http-message`, workspaces-ktio): building or reaching
   the global HTTP `Response` or `Request` as a value anywhere under `packages/daemon/src/domain/` — directly (`new Response(...)`,
   `Response.json(...)`, `new Request(...)`), through `globalThis`/`window`/`self`/`global` (`globalThis.Response.json(...)`),
   through an alias or destructuring (`const R = Response; R.json(...)`, `const { Response } = globalThis`), or through element
   access (`globalThis["Response"]["json"](...)`, `Response["json"](...)`) — is recorded as `global:Response` or `global:Request`
   with kind `value` (baseline 0). Type positions (`Promise<Response>`, `Pick<Response, "body">`, `RequestInit`), strings, comments,
   and locally shadowed constructors are not counted; out of scope is deliberate obfuscation (`eval`, dynamic import strings, code
   generation). HTTP status/body mapping for domain errors (`DeliveryGuardError`, `UnreadableRowError`) belongs at the HTTP edge
   (`src/middleware/json-body-error.ts` and `src/routes/`).
6. **an infrastructure module one hop away** (rule `domain-reaches-infrastructure`, workspaces-pocg.32.6, baseline 0): a
   domain value-import of a top-level daemon module (`src/x.ts`) or of anything under `src/lib/`, whose own value imports
   include a module of rule 3. The violation is recorded against the module the domain imports (`src/compat.js`, as the
   specifier names it, kind `value`), and the message names the infrastructure modules it reaches. A type-only import of
   the module, and a module whose infrastructure import is type-only, do not count. A top-level or `src/lib` import that
   resolves to no compiled file fails closed: the scan cannot show it free of I/O. Measured at `14205b91c`: the domain
   value-imports four such modules (`src/build-info.ts`, `src/shared-docs-root.ts`, `src/transport-budget.ts`,
   `src/lib/pane-envelope.ts`), none of which imports infrastructure.

"Import" means every form that loads or names a module: a static `import` (side-effect `import "x"` included), `import
type`, an import whose specifiers are all inline `type`, `export ... from` and `export * from`, `import x = require("x")`,
a dynamic `import("x")`, `require("x")`, and the type-position `import("x").T`. A module named only in a string, a template
or a comment is not an import.

**Type-only imports count.** `import type { TmuxAdapter } from "../adapters/tmux.js"` and `import type Database from
"better-sqlite3"` are violations, recorded with the kind `type` beside the kind `value`, so the two are counted and
ratcheted separately. Reasoning:

- The dependency the rule forbids is a dependency of **design**, not of the bundle. A domain file that names
  `TmuxAdapter` or `Database` is written against that adapter's or that library's shape; replacing the adapter means
  editing the domain. That is exactly what a port prevents. A type import is erased at run time, so it costs nothing at
  load time, but it costs the same at change time.
- Counting them separately keeps the number honest: 152 of the 157 `better-sqlite3` triples and 48 of the 106 adapter
  triples are type-only, a different and cheaper class of fix (declare the port type in the domain; often no code moves)
  than a value import (a behaviour dependency).
- A `value` import that becomes type-only is progress: the check then asks for the baseline line to be **tightened** from
  `value` to `type`. A `type` line never permits a `value` import of the same target.

Precisely, for the check: one violation is the triple (domain file, target, kind), where target is the path under
`packages/daemon` for an adapter or db module (`src/adapters/tmux.js`, as the specifier names it) and the normalised module
name for an infrastructure module (`node:fs`), and kind is the statement's: `type` for a type-only statement, otherwise
`value` (a file with both kinds of import of one target has two triples). Several statements of the same triple are one violation,
so a baseline line survives edits that only move or split import statements. The cost of that choice: a second statement
of a target the file already has at the same kind is not new, and is not caught.

**What to do instead.** Declare what the domain needs as a port (an interface or type) in `src/domain`, implement it in
`src/adapters`, and wire the adapter in `src/startup.ts`; the domain service takes the port in its constructor.
`src/adapters/pi-resume.ts` already takes its file system as an injected interface (`readFile`, `writeFile`), which is the
shape.

### Where repositories belong

A repository is a port: the domain declares the interface (what it reads and writes, in domain terms) in `src/domain`.
The SQLite implementation is an adapter: it goes under `src/adapters/` (for example `src/adapters/sqlite-<name>-repository.ts`)
and is the only code that sees `better-sqlite3`; `src/db/` stays the schema (connection, migrations). New repositories
follow this. Today the 11 files named `*-repository.ts` (`bootstrap`, `chat`, `discovery`, `install`, `package`, `pod`,
`queue`, `queue-wake`, `rig`, `snapshot`, `watchdog-jobs`) are SQLite implementations living in `src/domain`, and SQLite
reaches much further than the files with that name: 156 domain files import `better-sqlite3`, 151 of them type-only (the
`Database` handle passed through constructors). They are in the baseline and stay where they are (below).

## The routes rule (workspaces-pocg.16)

`src/routes` is the driving side. No domain file and no adapter file imports it, by any import form (`import`, `import type`,
`export ... from`, a dynamic `import()`): a concept both layers need (the first one was `IdentityProvenance`, now
`src/domain/identity-provenance.ts`) is declared in the domain and the route imports it. The domain half is
`classifyEdge`'s `domain-imports-routes` rule, so the shrink-only baseline governs it (it holds no such line); the adapter
half is `scanAdapterRouteImports`, with no baseline; it fails closed: a computed `import(specifier)` or `require(specifier)` in an adapter could name a route, so it is a violation unless listed in `ALLOWED_UNRESOLVED_ADAPTER_IMPORTS` with its proof (none today; the domain pins its unresolved list exactly). `test/layering-routes-census.test.ts` runs both over the real tree and
over synthetic probes.

## What the rule does not cover yet

- **Other packages**: `packages/cli`, `packages/ui`, `packages/tui` and `packages/test-system` have no boundary rule and
  no check.
- **The rest of the daemon**: `src/routes`, `src/server.ts`, `src/startup.ts`, `src/index.ts`, `src/adapters`,
  `src/db`, `src/lib`, `src/terminal` and the `*-surface.ts` files are not checked for what THEY import (the routes
  rule below covers only who imports the routes), except as far as rule 6 reads a top-level module or `src/lib` module
  the domain imports.
- **Indirect paths beyond one hop.** Rule 6 reads one hop: the domain file's import of a top-level or `src/lib` module,
  and that module's own imports. Not counted: a module in any other folder (`src/terminal/`, `src/registry/`, ...), the
  second hop (a top-level module importing another module that does I/O), and a computed `import()` or `require()` inside
  the module one hop away. The two paths this list held at `eb2fe398` are closed: no domain file imports
  `src/openrig-compat.ts` at `14205b91c`, and `src/domain/project-classifier.ts` no longer type-imports a route (see the
  routes rule).
- **Modules allowed for now.** Under rule 3's default-deny Node built-in policy (`workspaces-j8q5z`, `workspaces-4irw9`), only the closed 7-module
  allowlist `ALLOWED_DOMAIN_NODE_BUILTINS` is permitted in the domain: `node:buffer`, `node:crypto`, `node:path`, `node:path/posix`,
  `node:string_decoder`, `node:url`, and `node:util`. Non-builtin `tar` (1 site) also remains for now.
  `hono` (`workspaces-ktio`), `node:worker_threads` (`workspaces-pocg.32.7`), `node:async_hooks` (`workspaces-j8q5z`, moved behind
  `DeliveryLeaseScope` to `src/adapters/node-delivery-lease-scope.ts`), `node:perf_hooks` (`workspaces-4irw9`, moved behind
  `MonotonicClock` and `EventLoopProbe`), and `node:timers/promises` (`workspaces-4irw9`, moved behind `LoopYield`) are forbidden domain-wide under rule 3 (baseline 0).
- **Code the scanner cannot see.** The `String.raw` worker in `src/domain/slow-op-recorder.ts` moved behind the `SlowOpSink`
  port to `src/adapters/slow-op-worker-sink.ts` (`workspaces-pocg.32.7`), leaving 0 forbidden modules named inside strings
  in the domain. Two forms remain invisible to the static import scanner and not reported as unresolvable: a `require` made
  with `createRequire(...)` (`createRequire(import.meta.url)("node:fs")`) and code compiled at run time with
  `new Function(...)`. There are 0 of either in the domain at `eb2fe398`.
- **An import the parser cannot resolve**: a dynamic `import()` or `require()` whose argument is not a string literal. At
  `eb2fe398` there is one, `src/domain/skill/skill-mirror-drift.ts` (`import(pathToFileURL(scriptPath).href)`); the test pins
  that list, so a new one fails the test.
- **Three seat-messaging repositories, deferred as fork debt (workspaces-f34, CoS 2026-11-19).** `seat-directory.ts`'s
  `DbSeatDirectory` moved to `src/adapters/sqlite-seat-directory-repository.ts` behind the domain `SeatDirectory` port;
  its only consumer was the composition root (`startup.ts`), so the move was self-contained. The other three
  seat-messaging repositories that name `Database.Database` — `message-store.ts`, `message-ledger.ts`
  and `seat-occupant.ts` — stay in the domain for now. Each is read by domain files that keep `better-sqlite3` for their
  own queries — `session-transport.ts`, `outbox-handler.ts` and `rig-lifecycle-service.ts` — so porting one is a larger,
  multi-file unit (extract the port, move the SQLite implementation to an adapter, thread it through each consumer) that
  does not on its own retire those consumers' `better-sqlite3` lines. Each is its own later unit; this one was scoped to
  the single clean move. The later 4h0f.1.2 unit moved SessionTransport's own reads and transactions to ports and retired
  its baseline entry; MessageLedger remains a separate domain debt, composed by a per-send factory.

## Targets that look misplaced

Classified by each target's own value-import closure within `src/` (does it reach an infrastructure module?) and by
reading it for `process.*` and exec calls. These are recorded in the baseline like every other target; the observation is
that they may be domain code living in the adapters folder, so moving them (in a unit that already touches them) would
remove violations without writing a port.

| Target | Domain statements | Reading |
|---|---|---|
| `shell-quote.js` | 15 | A 4-line pure string function. Domain code in the wrong folder. |
| `pi-runner-protocol.js` | 3 | Same shape: protocol definitions, plus argv building for the runner's child. |
| `runner-terminal-ended.js`, `hc-delivery-token.js`, `hc-dialog-input.js`, `seat-gate-marker.js`, `hc-version.js` | 1 to 3 each | No infrastructure import in their closure and no process access: parsing, constants or types. Candidates for the domain. |
| `yolo-mode.js`, `hc-seat.js` | 2, 1 | No infrastructure import; they default a parameter to `process.env`. Pure apart from that ambient read. |
| `tmux.js` | 35 (the largest) | A real adapter (`node:fs/promises`, `node:os`), the retained tmux implementation kept for rollback. 29 of its 32 triples are type-only (by a line grep, most name `TmuxAdapter`; four name `ExecFn`). A port type for "the seat host" would retire most of these. |

## How the rule applies: fix on touch

Upstream (mvschwarz/openrig) is a source of ideas, not a merge target: the fork does not merge upstream's main whole; a good upstream
change is ported selectively, as a fork unit. So no daemon domain file has special status because of where it came from.

- **New violations** are forbidden in every domain file.
- **Existing violations** are fixed on touch: a unit that already touches a domain file may fix that file's violations
  within its own scope (declare the port, implement it in an adapter, wire it in `src/startup.ts`) and delete the
  baseline lines it retires. No unit is opened only to fix one, and no unit widens its scope to fix one.
- **A rename, move or split is a touch**, so the unit doing it may fix the file's violations, like any other touch.
  Renaming a domain file that has a baseline line makes the census report the old line stale and the import at the new
  path new. Commit the rename, then run `sync`:
  - for an `upstream`-origin line, `sync` follows the committed rename to upstream's copy of the file, prunes the old line
    and re-records the import at the new path as `upstream` (exit 0). That re-recording is accepted: `sync` reproduces
    the line, so the review rule for added lines below holds;
  - for a `fork`-origin line, no upstream copy has the import, so `sync` prunes the old line and refuses the new one
    (exit 1, nothing written). Only here must the unit fix the import, in the same change.
  A rename git does not detect (under 50% similar), or a split into a new file, reads as the fork's, and is refused the
  same way.

### The `upstream` and `fork` tags: history only

Each baseline line carries an origin tag, recorded once when the baseline was seeded. It is history, not a rule: it says
whether the violation came from upstream's code or the fork's, and nothing treats the two differently. A line is
`upstream` when an upstream copy of the file has the same target at the same or a stronger kind (`value` is stronger than
`type`); otherwise it is `fork`. The upstream copies are the upstream ref's (`--upstream`) and the merge base's, each read at the file's own
path, at the path it had before a fork rename, and at the path upstream renamed it to; each copy's relative imports are
resolved from its own path. The attribution scans the upstream blobs with the same parser (no blame, so a moved or
reformatted line still matches).

At `eb2fe398` the seed tagged 346 lines `upstream` and 102 `fork`. A rename git does not detect (under 50% similar)
reads as the fork's; a fork import that upstream's copy also has reads as upstream's.

## The check

`packages/daemon/test/fork-hexagonal-boundary.test.ts` runs in the daemon suite (`npm test -w packages/daemon`). It parses
every domain file the daemon's tsconfig compiles (so a new `.tsx`, `.mts` or `.cts` file is read like a `.ts` one), compares the violations with `hexagonal-baseline.txt`, and fails on:

- a violation not in the baseline (naming the file and lines, the target, the kind and the rule, and how to fix it), a
  use of the global `fetch` included;
- a stale line, whose violation is gone (naming the baseline line to delete);
- a `value` line whose import became type-only (to tighten);
- a non-literal dynamic import it cannot read, other than the known one;
- a malformed, duplicate or unsorted baseline line.

It reads no git state, so it behaves the same in any checkout. That also means it cannot tell a line `sync` wrote from
one written by hand: a new violation plus a hand-added line passes it. The baseline only shrinks; the one way a line is
added is `sync`, when a unit ports an upstream change (below) or renames a file with an `upstream`-origin line (above),
and only for violations upstream's own code has. **Never add a line by hand.**

**The review rule for a diff that adds a baseline line.** The reviewer deletes the added lines and runs `sync` (from the
repository root, with the same `--upstream <ref>` the unit names in its hand-back). A genuine upstream line comes back
byte-identical; a fork line is refused with exit 1 and nothing is written. Only lines `sync` reproduces are accepted.

The same scanner runs from the command line (from the repository root):

```sh
node --import tsx packages/daemon/test/helpers/fork-hexagonal-boundary.ts check   # what the test compares, as text
node --import tsx packages/daemon/test/helpers/fork-hexagonal-boundary.ts sync --upstream f8f3aff68   # or another local upstream ref
```

### Which commit is upstream

In the fork's clones `origin` is the fork (jimallen/openrig). `sync` and `init` used to default to `--upstream origin/main`,
which there is the fork's own main, and the merge base of HEAD with it is a fork commit too: `sync` compared the fork with
itself, so a fork violation already on the fork's main would have been tagged `upstream` and accepted (workspaces-3bz).
Now both commands decide the ref before they scan or write anything:

- with no `--upstream`, when `origin` is the fork or there is no `origin`, they refuse (exit 2, nothing written);
- an explicit ref on a remote whose URL is the fork (`origin/main` in a fork clone) is refused the same way;
- any other explicit ref is used as given; it must already resolve in this clone, because the tool fetches nothing;
- in a clone whose `origin` is not the fork, `origin/main` is still the default.

The ref every fork clone has is the **fork base, `f8f3aff68`** (named in workspaces-3bz): an upstream commit, authored by
upstream's maintainer, that the fork's history contains. With it the merge base is that same commit, so the upstream copies are upstream's code as of the
fork base. An upstream change made after the fork base therefore reads as the fork's and is refused; porting newer
upstream code needs a local ref that holds it. Nobody fetches from or pushes to mvschwarz/openrig for this (the house
no-touch rule). If a port needs upstream code this clone does not have, that is a question for Jim, through the CoS.

## Porting an upstream change

A unit that ports a change from upstream brings upstream's code into the fork, and with it any violation that code has.
The ported code is upstream's design; whether to fix it now or keep it as upstream wrote it is the porting unit's call,
within its scope.

1. Port the change (cherry-pick, or rewrite it) as a fork unit, from a commit this clone already has (*Which commit is
   upstream*, above).
2. If the census test reports new violations in what you ported and you keep them, run
   `node --import tsx packages/daemon/test/helpers/fork-hexagonal-boundary.ts sync --upstream <ref>`, with the upstream
   commit you ported from (or the fork base `f8f3aff68` when that holds the code), and name the ref in your hand-back. It:
   - **prunes** every stale line and **tightens** lines whose import became type-only, printing each;
   - **adds**, tagged `upstream`, each new violation that an upstream copy of the file (the ref's, or the merge base's,
     following renames) also has;
   - **refuses** the rest (exit 1, printed with the fix, and nothing written): an import upstream's copy does not have is
     the fork's own, and the fork adds no new violation. Fix it with a port, then run `sync` again.
3. Run the census test, and commit the baseline change with the port; the reviewer sees each added line in the diff.

When nothing was ported and no file with an `upstream`-origin line was renamed, `sync` only prunes and tightens, so it is
also the quick way to clear stale lines after any change. After a committed rename of such a file it also re-records that
file's lines at the new path, tagged `upstream`.
In a fork clone it needs `--upstream <ref>` (without one it refuses, exit 2, and writes nothing); the test reads no git
state.

## Shared kernel and core context (DDD-001)

The shared kernel is the explicit, value-only member set in `domain-contexts.json`. The remaining files directly under
`packages/daemon/src/domain/` form the `core` bounded context; each child directory is a separate context. A context's
published cross-context contract is its `ports.ts`. Architecture reviews apply DDD-001 to core imports as well as
folder-to-folder imports, including type-only and dynamic forms. The compiler-resolved census
`packages/daemon/test/kernel-core-boundary-census.test.ts` reports every core-to-context bypass for assessment; it does
not treat unremediated findings as an accepted baseline. `enforcedCoreContexts` records the contexts whose core imports
have been cleaned and are subject to the green per-context rule. A context is added only after its bypasses reach zero.
The seat context is enforced after its core imports were routed through its contract; the list is not an edge-level exception list.
