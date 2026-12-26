# OpenRig Changelog

Agent-readable release notes for coding agents and human operators installing,
upgrading, or operating OpenRig.

Versioning: pre-1.0 minor releases may include contract additions,
deprecations, and behavioral changes. Breaking changes are called out explicitly.

---

## [Unreleased]

### The confined git reader keeps up with git packing refs and deleting packs while it reads (workspaces-ov8jm)

- Symptom: when git packed the branches during a read, a branch could come back as an unknown revision, `git branch` could print nothing, and a branch could resolve to an older commit without any error. When git deleted a pack during a read, the read failed with "disappeared", although the objects were in the new pack.
- Cause: the reader kept its first copy of `packed-refs` for the whole call, and did not look for an object again when its pack was gone.
- Fix: the reader reads `packed-refs` again whenever a branch has no file of its own. It calls an object missing only when it is in no pack and no file, and the packs did not change while it looked.

### The confined git reader finds an object that git repacks while it reads (workspaces-hswxw)

- Symptom: a git read could fail with "object ... is not in the repository" or "names no commit or tag" for an object that git itself resolves.
- Cause: git starts maintenance in the background after a commit or a merge. It may move loose objects into a new pack, and the reader listed the packs only once in a call.
- Fix: when an object is not found, the reader lists the packs again before it reports the object as missing.

### `daemon.record_blocks` no longer goes silent and can no longer end the daemon (workspaces-snpsk)

- Symptom: with the setting on, the recording could stop after a few lines without a word, and about an hour and a half later the daemon aborted with `JavaScript heap out of memory`.
- Cause: a look at the blocked thread could wait for ever for an answer that Node never sends. The debugger then stayed on, and the recording thread kept one entry for each database query until its memory ran out. Node ends the whole process when that happens in one large step.
- Now each look waits until the thread has gone on before it asks for the next one, only scripts that have a file are remembered, and a look that has not ended 5 seconds after the daemon moves again stops the recording with one line in `daemon.log` (`look-failed`). The daemon goes on.

### Start-up sweeps give the daemon its turn while they run (workspaces-bh7w0)

- Symptom: with a long history, the daemon could stop answering `healthz` and `rig send` for seconds at a time, most of all in the first minutes after a start.
- The clean-up of old usage samples read the whole table before each batch of 500: more than 5 s for each batch at a million samples. It now looks only at samples past their age, a bounded number in one batch. The newest sample of each seat ever seen is kept for good, so there can be many of those to pass over.
- The provider usage windows read half of the same table on every look. They now read a few index entries for each seat.
- The stuck sweep and the context monitor give the daemon its turn after each queue item and each seat. The stuck sweep looks through the queue in steps of at most 200 items, where it used to read every overdue or undelivered item before its first pause (0.7 s and 1.1 s at 3,000 items). It judges an item again in the same step in which it files a finding, and again before it closes one, so a progress note, an answer or a wake that arrives while it runs counts. It never runs twice at once. It also puts what it found in order 200 items at a time, and looks up the finding it already made for an item by key, where it used to read every finding ever made (1.5 ms per lookup at 10,000 findings, now 0.02 ms at any number).
- The lookup of the recovery made for a stuck item read and sorted every recovery that names the item (213 ms at 100,000 of them). It now reads one, however many there are, and gives the same answer. The first start after the update rebuilds the lookup table once.
- Not changed: which samples are kept, and what the stuck sweep reports. On a busy machine the daemon can still stall for other reasons: this removes the work found so far, not every stall.

### `rig worktree gc` and `sweep --apply` keep a worktree that a hidden process may stand in (workspaces-hsx5w)

- Symptom: on Linux a running Codex does not show its working directory. Both commands only counted such a process, so they could remove a merged, clean worktree while the process stood in it.
- Now a process of your user that hides its working directory keeps every worktree, with the new reason `in-use-unknown` and its pid. A Codex seat keeps only the worktree it was launched in, so cleaning up still works while seats run. That place comes from a record the launch shell writes just before it starts Codex, in the new folder `codex-launches` of the OpenRig home. It counts only for that very process.
- Without such a record a Codex keeps every worktree until it ends: one started by hand, a paste seat restarted in place, and a seat launched before this version. Relaunch such a seat to clean up beside it. If the processes of your user cannot all be inspected, on Linux or macOS, every worktree is kept too.

### The parked-owner watchdog no longer reads the whole history of a seat's queue (workspaces-ay9ya)

- Symptom: a seat with a long queue history could keep the daemon from answering for hundreds of milliseconds at each look of the parked-owner watchdog, and on each `GET /api/activity/parked`. Both used the full queue listing, which works out the waiting state of every row from its history.
- Now both read only the open items of the seat: id, state, summary and target. A full queue listing reads the recent wake attempts of a seat once for all its rows, and only those inside the retry window.
- Not changed: what the watchdog, the route and the queue listings show, and when a wake is tried again.

### A running Codex no longer makes the worktree sweep report an unreadable process table (workspaces-31yzx)

- Symptom: on Linux, while a Codex seat ran, each worktree sweep notice said `the process table could not be read` with EACCES and the pid, every idle tree was `UNREADABLE`, and each new Codex process could send another notice.
- Now the sweep names such a process in a `Note` line and files no notice because of it. Dirty trees and trees without an owner marker keep their own class. A clean tree whose owner is stopped is still `UNREADABLE` while the process runs: the sweep does not call a tree idle that the process could be using.
- Any other failure to read the process table is still an error in the notice.

### The watchers of live seats no longer build every seat ever made (workspaces-8d24v)

- Symptom: on a host with many archived rigs, the accept-setting watch and the model-error-loop notice could keep the daemon from answering for a second or more at each look. Each built every seat of every rig, archived ones included, and measured the conversation of each seat, which neither of them reads.
- Now a reader of the live seats builds only the seats of rigs that are not archived, and measures the conversation or compares the persona only where it reports it: the two health sources that do so. The listing of all rigs measures neither. What any of them shows is unchanged.
- The lookup of a Codex conversation in the state file of Codex waited up to five seconds for a file that another process held, once per seat, with the daemon standing still. It now waits 100 ms, once for all seats that share the file, and remembers the answer until the file changes. While the file is held, a conversation not looked up before reads as unknown.
- A restart of a Codex seat does not take that for an answer. It looks again for up to five seconds, with the daemon serving others, before the seat is started again. A message whose arrival is still not known then is not confirmed: the daemon settles it once the file can be read, and sends it again if the conversation does not hold it.

### Build products of Swift dependencies no longer count as secrets (workspaces-z95ks)

- Symptom: `rig worktree gc` listed compiler output such as `TokenConsumer.o` of swift-syntax or `CredentialSourcePolicy~partial.swiftmodule` as `secret-looking-ignored-file`.
- Now `~partial.swiftmodule` files of tracked sources, and the build products of a dependency whose clone is in `.build/checkouts`, are recognised by name and by their bytes, as other build products already were. `rig worktree sweep` follows the same rule. A real secret beside them is still listed and keeps the tree.
- Not changed: SwiftPM's clone of a dependency keeps the tree as a nested repository, so a tree that built a package with dependencies is still not freed. Not noticed before, and now a reason to keep the tree as a nested repository: a bare repository anywhere in an ignored folder, such as SwiftPM's mirror in `.build/repositories`, and a symbolic link where SwiftPM keeps its clones or mirrors.

### Looking a message up in a long conversation no longer holds the daemon (workspaces-l3ukg)

- Symptom: to tell whether a Claude or Codex seat had received a message, the daemon read the whole transcript or rollout of the seat in one go, and answered nobody meanwhile. The longer the conversation, the longer that took.
- Now the message pump reads the file in pieces of 1 MB and answers others between them. The checks that still read in one go, such as those at a seat restart, search the file for the marker first and parse only the lines that hold it.
- Which messages count as received is unchanged. The file is still read whole at every lookup.

### The daily clean-up of old activity events no longer reads the recent ones (workspaces-8uxot)

- Symptom: with very many recent activity events the daemon answered nobody for up to a second at a time, several times in a row, just after it started and once a day. Each batch of the clean-up read the recent events of a seat again to find that they were too young to delete.
- Now a batch reads old events only, the oldest first. When one clean-up cannot remove them all, the oldest of all seats go first; before, one seat was finished before the next.
- What may be deleted is unchanged: activity events older than 48 hours, but never the newest 200 of a seat.

### The daemon can record what blocks it (workspaces-bh7w0)

- New setting `daemon.record_blocks`, off by default and read at daemon start. While it is on and the daemon stops answering for a second or more, `logs/slow-operations.jsonl` gets a line naming the functions that held it, or saying that it was not JavaScript.
- The line also says how long the whole block lasted (`elapsedMs`) and how much processor time the main thread (`cpuMs`) and the whole daemon (`processCpuMs`) had in it (workspaces-wl7pq). That tells slow work from a thread that stood waiting, for example for a processor on a busy host.
- The line holds function names and positions in the code of the daemon, and numbers, only. With the setting off, nothing of this runs.
- How to read the line: `docs/reference/inventory-request-diagnostics.md`, *What held the daemon*.

### Checks of a seat no longer read the whole command line of every process (workspaces-bh7w0)

- Symptom: on a host whose processes had very long command lines, for example many Swift compilers, one check of a seat could keep the daemon from answering for seconds. A compiler names every source file of its module on its command line, and the checks split all of it.
- Now such a check tells which program a process runs from the first 4,096 characters of its command line, whatever the rest holds, and reads the whole line only of a process that runs the agent looked for. This covers the identity, occupancy, resume, relaunch and Codex process checks.
- A program named only after the first 4,096 characters of a command line is no longer recognised. Which process counts as a seat's agent is otherwise unchanged. A daemon that stops answering for another reason is not helped by this.

### `rig usage edg` answers in time on a busy host (workspaces-3ap17)

- Symptom: on a host under load `rig usage edg` could fail with `timed out after 5000ms`, more often as the Codex seats ran more Code Mode cells. The daemon parsed every live Codex seat's cells again for every summary.
- Now a cell is parsed once and its counts are remembered while the daemon runs, so a summary parses only the cells added since the last one. The first summary after a daemon start is still the slowest.
- One malformed cell could also fail the whole summary with `Graph records could not be read.` Such a cell now counts under `nestedUnknownCells`.
- Counts, availability fields and the 5 s client timeout are unchanged.

### A Claude seat launched without the accept setting is found before a message is sent to it (workspaces-9oyay)

- Symptom: OpenRig noticed a running Claude seat without the accept setting only when a long message to it could not go. With nothing waiting, nobody was told. Such a seat takes short messages by paste, but a long one waits 5 minutes and then goes in parts.
- Now the daemon looks once a minute at the Claude in each running seat's own pane. One that lacks the setting on two looks in a row is shown in `rig ps` (`lacksSetting` in `--json`), whether or not a message waits. `rig seat queued` gives the full text and the relaunch command, also when nothing is queued.
- The rig's Chief of Staff and the human inbox get one notice per Claude process. A Chief of Staff is not told about its own seat.
- It reports a seat however it was launched, and nothing while `transport.native_claude` is off. A pane or a process that cannot be read is never reported.

### Merged trees are no longer kept over copies and build products of a tracked source (workspaces-5k4o4)

- Symptom: `rig worktree gc` kept a merged tree for good as `secret-looking-ignored-file` because of files such as `CredentialSourcePolicy.o`, or copies of `CredentialSourcePolicy.swift` in an ignored build folder. The check went by name only.
- Now such a file does not keep the tree when it is a byte copy of a tracked file with the same name (or of an earlier version in the tree's own history), or a compiler's product of a tracked source with that name whose bytes are of that type. `rig worktree sweep` follows the same rule.
- A real secret still keeps the tree: `.env.local`, a key file, a credentials file that matches no tracked content. So does any file the check cannot read or classify.

### Code Mode says when a listing or a search is incomplete (workspaces-q7124)

- Symptom: `ws.listFiles` stops at 2000 files and `ws.grep` at 500 matches, and `ws.grep` searches only the files that listing holds and none over 256 KiB. Nothing in the result said so, so a seat reported 2000 files for a folder of 2433 and 5 matches where there were 9, both as complete.
- Now the `openrig_code_exec` result has `incompleteReads` beside `value` when a listing or a search was cut or passed something over: `truncated`, the `limit` it stopped at, how many entries were skipped by reason (an excluded folder, a secret path, a symbolic link, too large, unreadable), and the first three files that were too large to search. It is there whatever the script returns.
- `truncated: true` means there is more. A read that only passed something over, such as `node_modules`, says `truncated: false`. A run whose reads were whole has no such field.
- The lists a script gets, and the limits, are unchanged. Skipped secret paths are counted and never named.

### `rig ps` and `rig seat queued` say why a seat holds messages (workspaces-wdrmu)

- Symptom: `rig ps` showed only `21 held, oldest 2h40m` for a seat whose Claude process OpenRig had not launched, so nobody looking there saw that the seat needed a relaunch. `rig seat queued` showed the raw code `long_no_socket (socket: seat_lacks_accept_setting)` with no meaning.
- Now, when the first waiting message is paused until someone acts (no working socket, no agent, a stopped terminal, a picker on screen, a far seat with no gate), the held line in `rig ps` adds the cause in a few words and where to read the rest: `21 held, oldest 2h40m: Claude launched without the accept setting, see rig seat queued <seat>`. The `heldMessages.line` field in `--json` carries it too.
- `rig seat queued` prints the full cause and what ends it once above the list, in the words `rig health` uses. When only a relaunch brings the socket back, it adds the `rig seat launch` command and says that this starts a blank conversation. `--json` has them as `blocked` and `relaunchCommand`.
- Not covered: a seat with nothing waiting is still not checked.

### Code Mode reads git status in a repository with a large tracked file (workspaces-yqlx2)

- Symptom: `ws.gitRead(["status", "--porcelain"])` answered `git_budget_exceeded: work-tree file ... is over 8388608 bytes` in a repository that tracks a file over 8 MiB, so a seat could not read its status at all. It could work in one work tree and not in another of the same repository.
- Cause: a file whose recorded time does not match exactly is read again to compare it, and that read had an 8 MiB limit. The reader compares times to the nanosecond where git compares seconds, so git could call the file clean and never refresh the record, and the refusal stayed.
- Now such a file is compared in small pieces, whatever its size, within the call's 5 second limit. The same goes for `ls-files -m` and for a `diff` in which the large file did not change.
- A `diff` that has to show the content of a file over 8 MiB still refuses, and names the file.
- The tool description now says that `ws.gitRead` takes one array of string arguments, and that `status` needs `--porcelain` or `-s`.

### A Claude seat showing only its prompt suggestion reads idle again (workspaces-i29ry)

- Symptom: after a finished turn, Claude Code shows a grey suggestion in its input line. `rig ps` read it as a typed draft (`needs_input`, `prompt_draft`), so the seat looked like it needed a person, and anything that waits for the seat to be idle kept waiting. Message delivery reads the input line another way and already knew the suggestion.
- Cause: OpenRig tells a suggestion from a draft by its text styling, and discards a screen that holds a terminal sequence it does not know. A live seat's screen ends with one that the earlier fix had not seen (win32 input mode off), so the check never answered there.
- Now that one sequence is accepted. Typed text still reads as a draft and still holds messages, and any other unknown sequence still leaves the draft standing.

### rig usage edg says when a native Code Mode total is partial (workspaces-7k6e8)

- Symptom: `GET /api/graphs/summary` (`rig usage edg --json`) said `claudeNativeReplAvailability: "complete"` while some transcripts were read only in part. An all-time count could be smaller than the 24-hour count asked for right after it, because each request reads a bounded amount and the next one reads further back. Codex totals had the same fault, and the text printed them as exact.
- Now `claudeNativeReplAvailability` and `codexNativeExecAvailability` say `partial` when a selected live seat's read does not cover the window. `codexRolloutUncoveredSeats` counts those Codex seats, as `claudeTranscriptUncoveredSeats` does for Claude, and each of them has a row in `byRigSeat`.
- `rig usage edg` and System > Cost print such a Codex total as a lower bound with the reason: `codex_exec: cells>=N (...; rollout not covered for 2 seat(s))`. The seat's own line uses `>=` too. Claude totals already did.
- The CLI and the TUI show an availability value they do not know by its name, and the counts beside it as lower bounds. **A TUI older than this release refuses the `partial` value and shows the EDG section as unavailable**: update it together with the daemon it reads.
- The read limits are unchanged. A Codex rollout is read from its last 16 MiB on every request, so the total of a seat with a longer one stays partial for an all-time window.

### Code Mode reads the repository a seat works in (workspaces-wm5tu)

- Symptom: a Pi or Agy seat in `<repository>/.workspaces/<seat>` (the house layout) could not inspect its own project with `openrig_code_exec`. `ws.readText`, `ws.listFiles` and `ws.grep` answered `outside_workspace` for the repository and its `.rig-worktrees`, and `ws.gitRead` answered `git_repo_denied` in every form.
- Now such a seat reads its enclosing repository and every tree in its `.rig-worktrees`, whichever seat owns the tree. `ws.gitRead` reads the enclosing repository as from its root (a seat folder that is its own repository keeps it), and a leading `-C <dir>` names the repository root or one `.rig-worktrees` tree.
- Still read-only, with the same symlink, secret-path and open-descriptor checks. A linked worktree is read only when its `.git` file names a registration in the enclosing repository that names that tree back. Nothing is granted when the repository's `.git` is a link or a file, or when the repository is or holds the home directory. A seat outside this layout keeps the roots it had.
- Listing or searching the repository root leaves out `.rig-worktrees` and `.workspaces`; name one to list it.

### An interrupted `rig graph run` stops its running step and says so (workspaces-wp0fx)

- Symptom: Ctrl-C (or a `SIGTERM`, or a closed terminal) ended `rig graph run` at once, but the step it had started ran on to its end with nobody waiting for it, and `rig graph inspect` still showed the run as `running`. Under a wrapper that caps heavy work, the slot was freed while the heavy step kept working.
- Now `rig graph run` and `rig graph resume` first stop every running step and everything it started: `SIGTERM`, then `SIGKILL` for what is left after 5 s. The run is saved as halted with the reason `interrupted` (the signal and the steps it stopped), and the packet prints the `rig graph resume` command.
- A stopped step keeps no receipt, so a resume from any step runs it again, even when it answered the stop with exit 0. A step that had already finished keeps its receipt.
- The exit code is 130 for `SIGINT`, 143 for `SIGTERM` and 129 for `SIGHUP`. Before, the process died of the signal, which a shell shows as the same numbers.
- `rig usage edg` counts these runs under the fallback cause `interrupted`.
- Not covered: a `SIGKILL` sent to `rig graph run` itself still leaves its step running and the run marked `running`. A process that a step detached from itself is not stopped.

### rig usage edg counts Claude Code's native Code Mode (workspaces-vf4pb.5)

- Symptom: `rig usage edg` (and System > Cost in the TUI) showed every Claude seat as `openrig_code_exec: calls=0`, even after thousands of `REPL` cells, and `code_mode_share` could not count a Claude seat's Code Mode graph as verified. Only OpenRig's own executor and Codex `exec` cells were counted.
- Now each live Claude seat shows `claude_repl: cells=N (tool_calls=M)`: the `REPL` cells its model ran and the tool calls made from inside them, read from the seat's own current transcript. A repeated record counts once, and history a forked conversation copied from its parent is not counted. The totals carry the same line, and a Claude seat's cells verify its Code Mode graphs in `code_mode_share`.
- A transcript that is missing, unreadable or not read far enough back is never shown as 0: the seat reads `claude_repl: unknown (transcript <status>)`, or `cells>=N` when some were found. A transcript counts only when it is the file of the session id recorded for the seat; any other is `unreadable`.
- One request reads at most 64 MiB of transcripts over all seats and starts no read after 1.5 s, so a first request over long histories can say `transcript truncated`. The daemon keeps what it counted, reads only what was appended since, and each later request goes on from where the last one stopped, also in the middle of a record longer than one request may read. A record over 128 MiB is passed over: the rest is counted, and the seat reads `transcript partial`, for any window that record may fall in.
- Not counted: earlier conversations of a seat, seats that are no longer live, and tool calls of in-session subagents.
- `GET /api/graphs/summary` adds `claudeNativeRepl`, `claudeNativeReplAvailability` and `claudeTranscriptUncoveredSeats`, and `claudeNativeRepl` and `claudeTranscriptCoverage` per seat. An unread Claude seat now has a row in `byRigSeat` even with no graphs.

### `rig send --verify` no longer says "not sent" when the text is already at the prompt; new exit code 76 (workspaces-5zkyt)

- Symptom: `rig send --verify` typed the message, saw it still staged at the prompt, and its one guarded Enter failed (a stalled daemon, an unfinished peer proof, a lost answer). The command then printed "The command and credential were not sent" with advice to retry, and exited 1. A sender that believed it sent the message twice. In a fan-out the same failure also dropped every other recipient's result.
- Now a failed Enter is reported as the Enter's failure: `Typed to <seat>, still staged (not submitted)` (or `Submitted to <seat>, unconfirmed` when the Enter may have arrived), "Do not resend", and the `rig capture` command to look with. JSON carries `ok: false`, the outcome, and `effectCheck.remedy` (`submit-not-sent` is new). A fan-out reports every recipient.
- **Behaviour change:** every `--verify` send whose text was seen at the prompt and not confirmed submitted now exits **76** instead of 1, on one seat, a fan-out, and an http or ssh `--host`. 1, 2 and 75 keep their meaning, and only 75 proves that nothing was sent: after 1 or 2, read each recipient's line before any resend. `rig send --help` lists all of them. A caller that tests only for non-zero is unaffected.

### A Codex seat's Code Mode is Codex's own code mode (workspaces-vf4pb.4)

- Symptom (measured 2026-12-19 on Codex 0.178.0): Codex seats declared `code_mode: true` never called `openrig_code_exec`; its MCP server had zero CPU time after hours of work. Codex already runs its own code mode: its only working tool is `exec`, which runs JavaScript that composes the other tools (one live seat: 194 `exec` cells, 71 of them batching several calls). Inside `exec` the `openrig_code_mode` MCP tool was deferred, missing from the described tool list, with an empty namespace description, and could read only the seat folder, not the repositories and worktrees a seat works in.
- Now (Jim, "Native counts"): for a Codex member `code_mode: true` means Codex's native code mode. Every Codex launch of the seat (fresh, fork, restore, keep-conversation restart, legacy resume, the socket app-server) adds `--enable code_mode_host`, the feature without which Codex says its Code Mode "will fail closed" (on by default; pinned so a profile cannot turn it off), and OpenRig no longer attaches `-c mcp_servers.openrig_code_mode=...`. The code-mode driver for `codex` is `native_codex` (on `rig seat set-code-mode` results and `node.code_mode_changed` events). Agy and Pi keep `openrig_code_exec`. A seat without `code_mode` launches byte-identically; that does not turn Codex's code mode off, because Codex 0.178.0 offers `exec` by default (measured with no flag, `--disable code_mode` and `--enable code_mode`).
- A Codex conversation started under the old launch resumes with the new flags; it loses the deferred `openrig_code_exec` tool, which it was not calling.

### Host registry add refuses case, whitespace, and nested secret-shaped fields and legacy bearer case variants (workspaces-43k2.90)

- P2 secret-value rejection moved from `POST /api/hosts/add` into the daemon domain (`hosts-registry-writer.ts`) and its CLI twin (`host-registry.ts`), running before any registry read or write.
- **Stricter matching (CoS ruling R214 F1).** Secret-shaped fields (`token`, `password`, `bearer_value`, `bearer_token`, `secret`) are now refused (`400 no_secret_values`) case-insensitively, after trimming surrounding whitespace (e.g. `" token "`), and inside nested objects or arrays, and legacy bearer keys (`bearer_env`, `bearer_file`) are refused (`400 invalid_host_entry`) case-insensitively (e.g. `Bearer_Env`). Previously, stray case/whitespace/nested variants were silently dropped by the loader while writing the entry. No legitimate host registry field (`id`, `transport`, `target`, `user`, `url`, `notes`) is affected.

### A send or nudge no longer types onto a Claude composer of faint words around a plain space (workspaces-i7zx4)

The activity read that decides whether a Claude seat may take a message read faint words around a plain space (or with a plain
space before or after them) as Claude's own suggestion, so it called the composer empty: the default send, `--wait-for-idle`, a
send behind an older idle hook and a nudge then typed onto it. It now uses the paste route's rule: only the one separator cell after
the prompt glyph is exempt, and any plain cell, a space included, keeps the composer a draft, so those sends are refused as for any
draft. The seat's displayed activity follows the same read (needs input, not idle). A real Claude painting such a frame has not been
observed; the rule fails closed either way.

### Claude's own faint suggestion no longer holds a message as a draft (workspaces-6lw1)

The Claude paste route read Claude's grey suggestion in the composer (a startup `Try "..."` hint, or the post-turn suggestion) as a
person's draft, paused with `draft`, and waited out its timeout. A composer the plain screen read calls a draft is now read once more,
with its styling, from one observer first paint: when that paint shows the same text and every cell of it, spaces included, is faint, the paste
goes. Anything else (other text, any cell not faint, a body of more than one line, a paint not of the measured shape) stays a draft,
so a person's draft is still never pressed or overwritten. Measured live: the post-turn suggestion on a Claude seat, and the startup
placeholder on a private Claude 2.1.351, both all faint. A pasted-text placeholder, an image placeholder, a multi-line paste and typed
text were measured with no faint cell, so they stay drafts.

### Enabling human delivery records the reason its caller gave (workspaces-43k2.11)

- `POST /api/gateway/slack/enable` now refuses a request without a reason (`400 reason_required`) before any change, as disable already did. Before, the route recorded "enable human delivery" in the lifecycle receipt for a caller that gave no reason.
- `rig slack enable` is unchanged: its `--reason` option keeps its documented default, so the CLI always sends a reason.

### A teardown keeps a Compose project its live successor generation still uses, and stops when it cannot tell (workspaces-43k2.4.4)

- **Behaviour change (services teardown; Jim's decision, 2026-12-12).** `rig unarchive` can bring an older generation back beside its live successor on the same Compose project. Tearing that older generation down used to run `compose down` on the shared project, removing the successor's services. It now keeps the project when a same-name, unarchived generation that supersedes it still uses it. A generation supersedes the torn-down one when the torn-down one is archived, or when it was created later (by creation time, then insertion order). The newest live generation's teardown always runs, so a project is never left running with no owner to stop it. Two different-name rigs that set the same `services.project_name` are unchanged: each teardown takes the shared project down.
- **Fails closed.** When the rig records needed for that decision cannot be read, the services teardown now returns `services_successor_unreadable` and runs no `compose down`; `rig down` reports it as a service teardown warning. Before, an unreadable archive state was treated as "no successor" and the project was torn down.

### A workflow re-route of a packet parked on a human no longer fails with a 500 (workspaces-h5yos.5)

- `rig workflow route` of a packet parked on a human (`human@kernel`, `human@host`, `*@external`) re-parks the successor with a summary and evidence: the packet's own summary, else the route's `--reason`, and the packet's evidence, else `rig workflow trace <instance>`. A packet parked before these fields were required has neither; with no `--reason` the re-route now refuses with `reroute_park_summary_required` (HTTP 400) and changes nothing, instead of failing inside the queue write with an HTTP 500.

### Seat-credential revocation is decided by one domain rule (workspaces-43k2.4.7)

- Which credential a revocation applies to, which a respawn's give-back restores, and what archiving a rig revokes are now one domain rule (`domain/seat-identity/seat-credential-revocation.ts`); the SQLite stores read each record's stored revocation and write what the rule decides.
- Behaviour is unchanged: any stored revocation time, even one no reading parses, keeps a credential revoked, and only a reason of exactly `respawn` is re-recorded by a later operator revocation or rig archive, or restored by a give-back.
- A record carrying a revocation reason but no revocation time (a damaged pair) is now revoked under that reason: it no longer resolves as the seat, `liveIds` and `hasLive` leave it out, and a give-back never restores it (verify-sec review). Before, only the missing time was read, so such a record stayed live.

### The Pi model-error-loop state machine is a domain object (workspaces-43k2.4.8)

- The OF-286 state machine (per-turn errors and answers, the run of failed turns, the 15-minute window, giving up, the provider-rejected reason, and clearing) moved verbatim from `adapters/pi-model-error-loop.ts` into `domain/model-error-loop-state.ts` (`ModelErrorLoopState`, with a clock port). The adapter reads the runtime's events and feeds what they observed.
- The flag's shape has one definition (`ModelErrorLoopFlag`); `PiModelErrorLoop` and `PublishedModelErrorLoop` name it. Behaviour is unchanged, including for a clock that runs backwards or gives an unreadable time.

### Seat-messaging notices to a sender carry a summary and evidence (workspaces-h5yos.2)

- A message returned to its sender, the messages returned after a target replacement, and a blocked-seat notice now carry a one-line summary and an `evidence_ref` naming the stored message or head id, for every destination. A notice to an `@external` sender is therefore admitted once the human-route enforcer covers it. The replacement return still rolls back with its transaction.
- A seat name shown in such a summary is collapsed to one line and cut at 120 characters, so text a sender chose cannot add a line; message bodies and ids never enter a summary.

### Reading a seat lease no longer holds the daemon (workspaces-ckoha)

- The `ps` read of a lease holder's start time now runs off the daemon's event loop. While it runs, which can take seconds on a loaded host, the daemon goes on answering other requests. Before, every request waited behind it.
- The 3 s bound and the fail-closed result are unchanged: a `ps` that does not finish in time is killed, and the lease reads as unknown (a warning, never a refusal). The error it raises is now `ChildProcessTimeoutError` (code `CHILD_PROCESS_TIMEOUT`).
- Restore plans (`rig up --plan`, the rig status and launch-plan views, startup resume) read every seat's lease before building the plan. Their output is unchanged.

### Daemon log lines carry a leading timestamp (workspaces-2zel)

- Daemon output lines in `daemon.log` now start with a UTC timestamp. Startup lines move their existing timestamp from after `[startup]` to the start of the line: `<ISO> [startup] <phase>`.
- On an uncaught error, a timestamped `[uncaught]` line precedes Node's native fatal trace. The native trace itself and output written directly to inherited file descriptors are outside this timestamping path.

### agy startup accepts a credits footer (workspaces-c90m)

- An agy seat can finish launch or continue when its loaded model footer includes `· AI Credits: <number>`. Draft detection and the checks for an unfinished startup remain in place.

### Broadcast refuses contradictory interaction and wait options (workspaces-43k2.9)

- A broadcast request that combines the interactive override and idle wait options is now refused before resolving recipients or sending input, just as a single send is. The same rule applies to direct transport callers.

### Deferred handovers work for agy seats (workspaces-43k2.12)

- An agy seat's `--when-idle` handover now proceeds after two idle sweeps and the final idle recheck. Previously it remained pending because its background jobs were classified as a failed read.
- Registered runtimes without a background-job reader use the same two-sweep path; an unknown runtime still waits for evidence.

### A stop that leaves sessions running records `rig.stop_partial`, not `rig.stopped` (workspaces-ac3z)

- **Behaviour change (event log).** `rig down` (stop, not delete) used to record `rig.stopped` even when some of the rig's sessions could not be killed, so the log, replay and the activity feed said the rig had stopped while it was still running.
- Such a stop now records `rig.stop_partial` with `killFailures` (the number of sessions still live). `rig.stopped` is recorded only when every session was ended. A delete blocked by a kill failure still records neither, as before.
- The TUI re-reads on it like any `rig.*` event, and the parked-owner reconcile runs on it as it does on `rig.stopped`.

### One rule decides whether a repeated message id is the same message (workspaces-865n)

- **Behaviour change (message idempotency).** Re-offering a message id now gets the same answer on every entry path: local `rig send` (the message ledger), the pump's accept, typing-guard retention, the cross-host `/api/messages/accept` routes, the far-send readback and the transport's held-row readbacks. The rule: sender and class always count; destination and body count unless the message is frozen (a watchdog fire, a model-monitor alert, a compaction step); a target node, far binding or guard binding counts where the path supplies one.
- **Now refused (narrowing):** a replay that differs only in class, on every path except `/accept` (which already refused it); and a frozen id re-sent by a different sender, which the ledger used to accept.
- **Now accepted (widening):** a frozen id re-sent naming a different seat than its row. The message pump deliberately moves an open message to a seat's successor (`moveToSuccessor`), so a frozen message's seat is not part of its identity. A post-restart notice re-fired after such a move is now `accepted` instead of `already_sent`.
- **The one accepted widening at `/accept`:** a row stored with no class (written before every writer declared one) is read as `content`. A cross-host replay with class `content` under such a row's id is now the same message; before, `/accept` refused it. No current writer stores a row without a class (post-restart notices, the handover pointer, `/api/queue/outbox/record`, native claims and the transport's retained rows now declare theirs), so only rows already on disk can meet it. Stored rows are not migrated.
- A stored class value OpenRig does not know is never matched: the replay is refused.

### `POST /api/rigs` no longer creates a rig (workspaces-oz5y)

- **Behaviour change (HTTP API).** `POST /api/rigs` created a bare rig from a name alone, around the rigspec instantiator: it did not refuse a name already used by a running rig, and it wrote no `rig.created` event. No `rig` command, TUI or UI called it.
- It now answers `405` with `Allow: GET`, code `rig_create_needs_spec` and nothing written, naming the supported path: `'rig up <spec.yaml>'`. `GET /api/rigs` is unchanged.

### The seats' `git` shim takes `<repo>` as the main working tree, so a linked worktree can add seat worktrees (workspaces-g6bt)

- Symptom: `git worktree add <main>/.rig-worktrees/<name>` run from inside a linked worktree (eztrack's `<main>/.rig-worktrees/ui-baseline`) was refused with `seat worktrees go in <linked>/.rig-worktrees/<name>`: the shim took the linked tree as `<repo>` and asked for a nested tree. Measured at release-7 `195a231c9`.
- Now `<repo>` is the main working tree of the repository's shared git directory: the first record of `git worktree list`, as `rig worktree gc` reads it. From a linked worktree (or `git -C <linked>`), `<main>/.rig-worktrees/<name>` is made, and the refusal line names `<main>/.rig-worktrees`.
- A path inside another linked worktree is refused like a path outside `.rig-worktrees`, from any tree: `<linked>/.rig-worktrees/<name>` no longer nests a tree inside a tree. A plain folder under `.rig-worktrees` that is not itself a worktree still holds trees (`.rig-worktrees/<group>/<name>`).
- A linked worktree of a bare repository has no main working tree, so no `.rig-worktrees`: its `worktree add` is refused (`openrig git shim: refusing worktree path <path>: this repository has no main working tree, so it has no .rig-worktrees`), and so is one where `git worktree list` names no main working tree. A main checkout whose git cannot answer `git worktree list --porcelain -z` is judged as before, without the linked-tree check.

### The daemon removes the database ownership lock files nobody holds (workspaces-lwpv)

- **Behaviour change.** Once per start, after it has claimed its own database and opened its listeners, the daemon sweeps the identity lock root `~/.local/state/openrig/db-owner` (in the account's passwd home) and deletes every `<device>-<inode>.owner` file that no process holds, with its `-journal`. It logs one line: `[db-owner] lock sweep: removed N, held by another process N, left N (reasons)`. Before, these files were only ever created, one per database identity claimed, and accumulated.
- **Test daemons delete too.** Spawned test daemons use the same root (they have no test-home signal), so any daemon start, a test daemon's included, now deletes unheld lock files there, where before it only created them. A lock another process holds is never removed: the only criterion is that no process holds it now, checked by taking its lock without waiting.
- Left alone: this daemon's own lock, any name that is not an identity lock (the legacy URL-encoded names and other files), a journal without its lock, anything that is not a regular file of this user with one link, and a file younger than 60 seconds (so concurrent sweeps do not spend a fresh claim's retries).
- **Claim change.** A claimer that does not wait (`rig destroy`) and finds the lock busy now looks again three times, 5 ms apart, before it reports the database as owned elsewhere, so a sweep's brief hold is not read as a live owner.
- A claimer that waited on a lock file the sweep then removed may replace and later delete a new holder's `-journal` by name. The holder keeps its lock, and so its ownership; a lock file's journal never holds data. This is documented in the ownership port and pinned by a test.

### Trust the tailnet: the daemon listens only on its tailnet address and holds no tokens (workspaces-06u5)

**Breaking.** Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token".

- **One listener, on the tailnet.** By default the daemon listens only on this host's tailnet address. It no longer listens on
  `127.0.0.1`. With no tailnet address it has no listener (so no `/healthz` either) until Tailscale gives the host one, and clients
  name the missing address instead of a bare connection refusal.
- **An explicit bind** (`--host`, `daemon.host`, `OPENRIG_BIND_HOST`) must be one of this host's tailnet addresses; any other value
  (a LAN address, `0.0.0.0`, `127.0.0.1`) refuses the start with the reason.
- **Clients find the daemon at that address.** The CLI, the TUI, seats and `/healthz` readers dial this host's tailnet address, never a
  loopback default. A tool that dials `http://127.0.0.1:7433` gets a refused connection; take the address from `rig daemon status --json`.
- **Upgrade: relaunch seats at their next rotation.** A seat launched before this release carries `OPENRIG_URL=http://127.0.0.1:<port>`
  in its environment. So that such a seat can still run `rig` until it is relaunched, the CLI and the TUI read a loopback `OPENRIG_URL`
  (any `127.0.0.0/8` address, `::1`, `localhost`) on this home's daemon port as this home's own daemon, and dial its tailnet address. Any
  other loopback `OPENRIG_URL` is refused before anything is sent, naming the cause ("the daemon listens only on the tailnet"), and
  `rig daemon status` prints that cause instead of "Daemon stopped". A seat relaunched after the upgrade gets the daemon's current
  address. The TUI's `--url` and non-loopback addresses are taken as given.
- **Claude seats' hooks need no relaunch.** The hook relay is read fresh on every hook. A loopback `OPENRIG_URL` on the port of the
  address the daemon recorded in `<OPENRIG_HOME>/activity-endpoint.json` is sent to that address, so a pre-upgrade Claude seat's
  activity and native-delivery acks reach the daemon at once; a loopback `OPENRIG_URL` on another port gets nothing posted, as the CLI
  refuses it. A Pi or stub runner still reads `OPENRIG_URL` as given: relaunch those
  seats for their activity reports.
- **An SSH tunnel on loopback is refused.** On a home whose daemon listens on the tailnet (the default home), a loopback `OPENRIG_URL`
  on another port, such as a local port forwarded over SSH to a remote host's daemon, is now refused, with no override. Dial the remote
  daemon's tailnet address instead, or use a separate `OPENRIG_HOME` that names no daemon of its own, where `OPENRIG_URL` is taken as given.
- **Trust by socket address.** A request is trusted by its connection's addresses alone: an in-process call, this host, or another
  tailnet host (100.64.0.0/10, fd7a:115c:a1e0::/48). Anything else, an unreadable address, and any request carrying a proxy mark
  (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Tailscale-Funnel-Request` and the rest) is refused 403 on every route, `/healthz`
  included. A hostile tailnet node is out of scope: any tailnet peer may act.
- **No tokens.** The terminal token, the operator token and the activity hook token are gone: the daemon makes, reads and checks none,
  and the CLI, TUI and web UI send none. `OPENRIG_AUTH_BEARER_TOKEN` and `OPENRIG_TERMINAL_BEARER_TOKEN` are ignored, and the
  `x-openrig-activity-token` header and the WebSocket `?token=` are no longer read. A `terminal-token` file an older daemon left in
  the home stays refused by the file routes, and is never read.
- **Removed CLI options and verbs.** `rig host pair` (and the daemon's pairing routes) is gone: a host is added by its URL alone with
  `rig host add --id <id> --transport http --url <url>`. `rig host add --bearer-env/--bearer-file`, `rig queue resolve --bearer`,
  `rig mode unset --bearer` and `rig spec-source set --bearer` are removed.
- **`hosts.yaml`.** An old entry's `bearer_env` or `bearer_file` is ignored when the registry loads, and the next write drops it. A new
  entry naming either is refused.
- **`/healthz`** gives every trusted peer, with no token, `status`, `pid` and, on a stamped build, `semver`, `commit`, `dirty` and
  `builtAt`.
- **`rig daemon start`** waits for a reported listener that is still binding: while its own child lives, a listener that refuses or
  answers unhealthy is polled until the 180 s startup ceiling, and only then fails the adoption gate. A different process on a reported
  listener still fails at once.
- **Tests and hand probes.** A loopback listener exists only for tests: `OPENRIG_TEST_LISTENER=loopback`, honoured only when
  `OPENRIG_HOME` is not the account's default home, and never beside `OPENRIG_BIND_HOST`.
- **Not yet measured on macOS.** The same-host peer address (a client dialing the host's own tailnet address) is measured on Linux only;
  do not release to a Mac before it is measured there.

### A stalled daemon no longer kills its own process-table read (workspaces-0z7p)

- **Behaviour change.** The process-table read (`ps`) used by the liveness, identity and native-delivery checks is now stopped only after `ps` has printed nothing for 10 s. Before, it was stopped 10 s after it started. A listing larger than the pipe (measured on a Mac with booted iOS Simulators: about 744 KB) holds `ps` until the daemon reads it, so a daemon whose event loop stalled for a few seconds killed a `ps` that was still printing, and every check that read the table saw it as unavailable. Seen as `ps -A -ww ... was killed (SIGKILL)` in the daemon log.
- A `ps` that prints nothing, or stops printing, is still killed with SIGKILL after 10 s, and the read still fails naming it.

### `rig worktree gc`: opt-in removal of merged seat worktrees (workspaces-hcp4)

- **New command.** `rig worktree gc --merged --older-than <age> [--into <branch>] [--dry-run] [--repo <path>] [--json]` removes the repo's linked worktrees under `<main checkout>/.rig-worktrees` that pass the same placement rule as `rig worktree sweep` (clean, unlocked, not in use, older than the age). Both `--merged` and `--older-than` are required (exit 2 otherwise), and it removes unless `--dry-run`.
- A tree is merged when HEAD is an ancestor of the target or every commit is patch-equivalent on it, so rebased and cherry-picked units count. The target is `origin/HEAD` unless `--into` names an integration branch.
- It keeps a tree outside `.rig-worktrees`, one reached through a symlink, a detached HEAD that no other ref reaches, and one that changed between its check and its removal. The delete is `git worktree remove` without `--force`; branches are never deleted. `rig worktree sweep` is unchanged.

### Storage retention Phase 2: live 48h ephemeral `events`, 24h quiet-skip `watchdog_history`, and keep-latest `usage_samples` (workspaces-vxhz)

- Enabled the Phase 2 storage retention lanes in `buildDaemonRetentionPolicy` (shared by `startQueueRetentionScheduler` and `GET /api/db/prune/dry-run`):
  - **`events` (48h):** prunes only the explicit 5-type ephemeral allowlist (`agent.activity`, `seat.activity_changed`, `watchdog.evaluation_skipped`, `snapshot.created`, `view.changed`), preserving the newest `ACTIVITY_SCAN_ROWS` (200) `agent.activity` rows per node and retaining all durable events forever.
  - **`watchdog_history` quiet skips (24h):** prunes non-audited `outcome = 'skipped'` rows older than 24h while honoring the keep-50-per-job floor, preserving audited skip reasons (`AUDITED_WATCHDOG_SKIP_REASONS`) for `>= 8` days, and protecting rows with non-empty `newlyBlind` (guarded with `json_valid`).
  - **`usage_samples` (14d default, `>= 8d` floor):** enables `usageKeepLatestPerLane`, preserving `MAX(id)` per `seat_session` (`context`) and per `(seat_session, window, source)` (`provider_window`).
- Bounded each **physical table** (`events`, `watchdog_history`, `queue_transitions`, `usage_samples`) to `DEFAULT_DAEMON_MAX_BATCHES_PER_TABLE = 200` shared across all lanes writing that table (yielding between batches), and enforced a hard `>= 50` rows/job keep floor on the 24h quiet-skip watchdog lane even if `retention.watchdog_keep_per_job` is lowered below 50.
- **Offline space reclamation:** `VACUUM` is never run on a live daemon tick. After backlogs drain, the operator reclaims file size offline while the daemon is stopped: back up with `sqlite3 ~/.openrig/openrig.sqlite "VACUUM INTO '<backup>'"` → `sqlite3 ~/.openrig/openrig.sqlite "VACUUM;"` → start the daemon.

### A Codex seat whose own home cannot be made is not launched (workspaces-o5hv)

- **Behaviour change.** A Codex seat's own `CODEX_HOME` (under `codex-seats/`) that cannot be made now stops the launch: for example a permission error, a file where a folder must go, a read-only disk, a link that cannot be made, or another unexpected error. `rig up`, a fresh launch and a seat handover fail before any session is created or the old seat is touched, and the result names the failure (the launcher's own code is `codex_seat_home_failed`; `rig up` reports the seat as failed, a fresh launch as `launch_failed`, a handover as `successor_create_failed`). A fresh launch (`rig seat launch --fresh --stop`) makes the seat's own home before it stops a running Codex seat, so a home that cannot be made is refused while the seat still runs (workspaces-xitf). Before, the seat warned and launched on the shared `CODEX_HOME`, where it could take another seat's app-server identity (Jim's decision, 2026-12-01; it reverses workspaces-o9o.151's fallback for this case).
- A shared asset that is simply absent (an optional file or folder in the shared Codex home) is still skipped, and a withheld profile is still only a warning.

### Direct loopback access without the daemon bearer (workspaces-98yn)

- Direct loopback API requests no longer require the daemon terminal bearer. Non-loopback requests retain their bearer checks, and configured operator tokens remain required for operator routes; activity-hook and per-seat identity checks remain separate.
- Loopback connections carrying a forwarding or proxy marker are treated as remote. A raw TCP forward (such as `socat` or `ssh -R`) carries no such marker and is indistinguishable from a direct local connection; protect the daemon port when using one.

### Storage retention Phase 1: hexagonal port, dry-run inspection, and narrowed `retention.usage_samples_days` minimum (workspaces-vxhz)

- **Narrowed setting:** `retention.usage_samples_days` now requires an integer `>= 8` (previously `>= 1`; default remains `14`), protecting RSI D6's 7-day context high-water lookback.
- Added `domain/retention` (`RetentionWindow`, `RetentionPolicy`, `planRetentionCutoffs`, `RetentionSweepService`, `StorageRetentionPort`) and `adapters/sqlite-storage-retention.ts` with index-backed per-node/per-lane query plans; wired `startQueueRetentionScheduler` and RSI D15 behind the single port. New `events` (48h, keep 200 `agent.activity`/node) and 24h quiet-skip `watchdog_history` lanes remain switched off in Phase 1.
- Added `GET /api/db/prune/dry-run` and `rig db prune --dry-run [--json]` to inspect prunable row counts per lane without deleting rows.

### Daemon reads require a token on every listener (workspaces-uxth)

- **Breaking for tokenless API readers.** Reads from loopback and remote listeners require a terminal or operator bearer held by the daemon, including POST routes classified as read-only. The pairing poll remains available before a host receives a token. A tokenless `/healthz` returns only `{ "status": "ok" }`; a held bearer receives the detailed response.
- The web UI page and assets remain available without a token. Its existing unauthenticated API reads and event streams no longer work in local or remote browsers; `workspaces-a70p` tracks that limitation. Terminal WebSocket upgrades retain their existing terminal-token check.
- Paired hosts need a configured bearer to read detailed health and API data. A status-only remote health response is treated as unknown capability, rather than assuming an older daemon. Check host bearer configuration before rollout.

### Protected paths are matched with case folded, on every surface (workspaces-97wz)

- On a case-insensitive volume (macOS APFS, a casefold ext4 folder), a request for `.CLAUDE.json` or `SECRETS/host.token` opens the
  protected file, and the file, plugin and skill routes served it, because the comparison was byte-exact. Every protected-path check
  now compares both paths after Unicode NFC normalisation and lower-casing, for files and folders, and answers `403 path_protected`.
- The cost, accepted: on a case-sensitive volume (most Linux), a distinct file whose path differs from a protected one only in case,
  such as a real `~/.CLAUDE.json` beside `~/.claude.json`, is refused too.
- `PathSafety`'s `caseFold` option is gone; the TUI's local reader, its only user, gets the same rule as the daemon.

### Every daemon holds a token, and every write presents it, from loopback too (workspaces-lxf5)

- **Breaking for tokenless local callers.** Another OS user on the same host reaches `127.0.0.1:<port>` like any local process, so a
  loopback peer is no longer trusted. Every daemon now holds its terminal token on every bind, an explicit loopback bind
  (`OPENRIG_BIND_HOST=127.0.0.1`) included, and makes `<OPENRIG_HOME>/terminal-token` at start when it is absent.
- Every request but GET and HEAD needs `Authorization: Bearer <token>` for a token the daemon holds, from loopback as from the tailnet.
  Unchanged: in-process calls, the open-read POSTs, the pairing request, and the activity routes the same host's hooks and runners post
  to, which check the activity hook token in their handler (`domain/hook-checked-post-routes.ts`). `POST /api/wake-resolve` (it can
  return a resume token) needs the bearer from loopback too.
- Terminal-class routes (transport, messages, compaction, the terminal WebSocket, seat operations, transcripts, ask) require the terminal
  token from every peer, GETs included, since every daemon now holds one. Other GET reads stay open (follow-up workspaces-uxth).
- The file, plugin and skill routes refuse, under every root and by real path, the terminal token, the activity hook token, the
  activity endpoint file and the paired host tokens folder (`<OPENRIG_HOME>/secrets`): `403 path_protected`, for reads and writes.
- Nothing to do for `rig` and the TUI on the daemon's host: they already send the token on every request. A script of your own that
  writes to the local daemon now gets 401 with "missing Authorization header"; send the token from `<OPENRIG_HOME>/terminal-token`.
- Known gap: the web UI's writes answer 401 until its pages send the token (follow-up workspaces-nrr0).

### On macOS the worktree recovery sweep reads process cwds with lsof (workspaces-o2ic.3)

- The daemon's worktree recovery sweep (o2ic U2) now reads this user's process working directories on macOS with
  `/usr/sbin/lsof -a -u <uid> -d cwd -Fpn` (lsof and ps are run from the system directories with `LC_ALL=C`, not from the daemon's
  PATH). Before, macOS answered "unsupported", so every worktree that would have been idle was reported UNREADABLE with that error line.
- lsof's answer is checked against `ps -U <uid> -o pid=` taken before and after: a process of this uid in both listings that lsof gave no
  cwd for is asked for once more by pid; one still running without a cwd makes the read a named failure, and the trees stay UNREADABLE.
  lsof exit 1 is accepted when that check passes; lsof or ps missing, any other exit status, output that is not lsof field output, or more
  than 200 missing processes is a named failure.
- Linux is unchanged (`/proc`). Not yet run on a real Mac: the parser is pinned on a record captured on stu and the runner on stub commands.

### Beyond loopback every write needs a token the daemon holds (workspaces-annq review F1)

- Security fix. Any request but GET/HEAD/OPTIONS that a non-loopback listener carries (the tailnet bind at startup, or the tailnet
  listener opened later) now needs `Authorization: Bearer <token>` matching a token this daemon holds: its terminal token, or its operator
  token (`OPENRIG_AUTH_BEARER_TOKEN`) when one is configured. A daemon holding no token refuses such writes (401), and so does a connection
  whose remote address cannot be read. Before, every route without its own guard (queue, rigs, seat, workflow, up, down, files, config and
  more: 130 write routes in 37 route files) took writes from the tailnet with no token.
- Operator routes (Mission Control, hosts add/pair, rig mode, spec source) on a daemon with no operator token now refuse every request
  from beyond loopback, instead of passing it; from loopback they pass as before. The terminal token still never authorises them.
- Reads stay open on the tailnet; requests from the daemon's own host over loopback are unchanged. `POST /api/hosts/pair-request` stays
  reachable without a token (it is the pairing bootstrap and refuses on its own when the daemon has no operator token).
- The POST routes that only read stay open on the tailnet with no token, as GET does (workspaces-annq review F2): `agents/validate`,
  `rigs/import/validate`, `specs/review/rig`, `specs/review/agent`, `workspace/validate` and `workspace/doctor`, so the web UI's
  validate and review screens keep working from the tailnet address. `POST /api/wake-resolve` also writes nothing but can return a
  resume token, so beyond loopback it needs the token, as a write does. The list is the daemon's own
  (`domain/read-only-post-routes.ts`); the CLI imports it rather than keeping a copy.
- The rig CLI sends the home's terminal token on every write to its own daemon (not to a `hosts.yaml` remote, which carries that host's
  bearer), so a CLI that reaches its daemon over the tailnet keeps working. A `hosts.yaml` entry with no `bearer_env`/`bearer_file`
  can no longer write to another host's daemon: point it at a copy of that daemon's terminal token.
- Precondition: a local proxy that forwards remote callers to the daemon over loopback (for example `tailscale serve` to `127.0.0.1`)
  makes them loopback peers, which this gate passes.

### A daemon that started before its tailnet address existed opens the tailnet listener when the address appears (workspaces-annq)

- Symptom (measured on sparky, 2026-11-25): the host rebooted with Tailscale logged out, the host's wait for the tailnet address gave up
  after 60 s, and the daemon bound `127.0.0.1` only and never rebound. Every message from another host to that daemon failed silently
  while messages in the other direction worked; the only sign was a journal warning on the host.
- Now a default bind (no `OPENRIG_BIND_HOST`) with no tailnet address at start logs that it listens on loopback only, re-checks for the
  address every 15 s, and opens that listener when it appears (a listener that fails to open is retried). An explicit bind never does.
- `/healthz` `bind` gains `tailnet`: `off` (explicit bind), `waiting` (loopback only, unreachable from other hosts) or `bound`, and
  `bind.hosts` includes a late tailnet listener once it is up. `rig status` prints a `Listening:` line, and `rig host list` warns above
  its table when this host's daemon is loopback-only. `rig host list --json` is unchanged.
- Behaviour change (Jim, 2026-11-26: "Always hold the token"): a default bind now holds the terminal token
  (`<OPENRIG_HOME>/terminal-token`, made when absent) even while it listens on loopback only, so the late tailnet listener is never
  tokenless. The same host's CLI, TUI and `rig mcp serve` already send that file. Only an explicit loopback bind
  (`OPENRIG_BIND_HOST=127.0.0.1`) stays tokenless.

### The worktree removal rule moves into the daemon's domain; `rig worktree sweep` is unchanged (workspaces-o2ic.2)

- `rig worktree sweep`'s judgement (merged into the target, clean, unlocked, not in use, old enough, and its guards for secret-looking ignored files,
  nested repos, an operation in progress and hidden index flags) is now one pure rule, `packages/daemon/src/domain/worktree-removal.ts`, reached through
  the daemon package's `@openrig/daemon/worktree-removal` surface. The CLI's git and process probes are the adapter of its facts port; the removal
  (`git worktree remove`, never `--force`) stays in the CLI.
- No behaviour change: the same trees are kept and removed, with the same reasons, in the same order and words, and the same output.
- A later automatic removal (o2ic U3, which needs Jim's go) is meant to call the same rule.

### A seat's worktree records which seat made it (workspaces-o2ic U1)

- New: when a seat's `git worktree add` makes a tree inside `<repo>/.rig-worktrees`, the rig-bin `git` shim writes `openrig-owner` into that tree's admin
  directory, `<git-common-dir>/worktrees/<id>/openrig-owner`, with three lines: `session=<OPENRIG_SESSION_NAME>`, `node=<OPENRIG_NODE_ID>` and
  `created=<UTC time>`. It is the ownership record the coming worktree recovery sweep reads (workspaces-o2ic U2); nothing reads it yet.
- The file is invisible to `git status` in the tree, and `git worktree remove` deletes it with the tree.
- It is written only after git exits 0, only for a caller with a seat identity (`OPENRIG_SESSION_NAME` set), only into a directory git names as
  `.../worktrees/<id>`, never over an existing marker, and not at all when a value holds a CR or LF. A marker that cannot be written is skipped silently.
- For that call git now runs as a child of the shim instead of replacing it; its exit status and output are unchanged. Every other git call is still `exec`'d.
- Trees made before this release, or by a shell whose `git` is not the shim, have no marker.
- The shim's sha256 changes, so every installed `rig-bin/git` is rewritten at the next daemon start.

### A queue row's `target_repo` must be absent, null or a non-empty string; anything else is refused (workspaces-pocg.8 F5)

- Symptom: `queue create`, `handoff` and `handoff-and-complete` (and the cross-host forms) skipped the source-workspace check for any falsy `targetRepo`
  (`0`, `false`, `""`): the request body is not schema-checked, so the value went straight into the row and was stored as a non-empty text target. Found by
  verify-sec on the F5 review; present before the refactor.
- Now `targetRepo` is validated first, on every path: absent or `null` is allowed; a non-empty string is decided by the source rig's workspace as before; anything
  else (`0`, `false`, `""`, `true`, a number, an object, an array) is refused with `400 {"error":"invalid_target_repo","message":"target_repo must be a non-empty string when it is given"}`,
  before anything is written or forwarded. This is a deliberate behaviour change: an empty string, which was accepted and ignored, is now refused.

### The ask-in-modal guard flags only real asks, not statements that mention the reader (workspaces-mtyb)

- Symptom: on a seat that declares `ask_in_modal: true`, the Stop hook sent turns back for sentences that asked nothing: "a question to the user means it's waiting on you", "a seat that's waiting on you would show late", "the install is still waiting on you to run the deploy command on stu", and a sentence that only quoted the phrase "waiting on you". Each block cost a turn and pushed the seat toward an unneeded modal.
- Now "waiting on you" / "waiting for your" is an ask only when a seat reports that it is waiting on the human for an input a modal can take: "is waiting on you for the key", "waiting for your go to push", "I'm waiting on you to confirm". It is not an ask in a relative clause ("a seat that's waiting on you"), in a definition ("means it's waiting on you"), or before an action only the human can do ("waiting on you to run the deploy command"; only a giving verb such as decide, confirm, approve, answer or send keeps it an ask). Text inside double quotes, straight or curly, is a mention, not an ask, for every asking phrase (`"waiting on you"`, `"please confirm"`, `"Want me to"`); backticks already were. Every other rule is unchanged.
### The crash cart names each rig, not its id (workspaces-vvpq)

The fleet-restore status frame (`GET /api/crash-cart/restore-fleet/:id`) now carries each rig's `rigName` beside its `rigId`, on
every sequence row and every triage (attention) row; `rigId` stays for every consumer that keys on it, and the addition is
additive. The TUI's restore view reads the rig by name in its progress rows, in `<seat>@<rig>` on a triage row and on a
not-attempted rig, and shows the id only when the daemon served no name (an older daemon, or an empty name).

### A seat's startup status has an owner and a transition table (workspaces-pocg.11)

- Symptom: `SessionRegistry.updateStartupStatus(id, status)` was a bare setter, and the context monitor wrote the same column with two raw `UPDATE`s of its own, so any caller could put any of the four words (`pending`, `ready`, `attention_required`, `failed`) onto any row. No live illegal write was found: this is the structural counterpart of the session-status change above, not a defect fix.
- Now `src/domain/startup-status.ts` owns the rule, and `SessionRegistry.transitionStartup` is its only writer (the monitor's two writes moved behind it). The table was measured, not assumed: an instrumented run logged every change across the whole daemon suite (5073, each with its caller). `pending` ends in `ready`, `attention_required` or `failed`; a `ready` seat can drop to `attention_required` or start again as `pending`; `attention_required` goes back to `ready` or `pending`; `failed` recovers to any of the other three. A write onto the status the row already has is a no-op. `ready -> failed` and `attention_required -> failed` are refused (nothing writes them: `failed` means a startup attempt failed, so it is reachable only from `pending`): nothing is written and a warning names the move and the caller.
- `onlyFrom` is a precondition on the row's own state (a set of states): the context monitor marks a seat `ready` only from `failed` or `attention_required`. A miss writes nothing and logs nothing, since the monitor evaluates it on every poll. The monitor's separate check that the node has no newer pending startup stays in the monitor.
- Tests: `startup-status.test.ts` (every cell of the 4x4 table), `session-registry-startup-guard.test.ts` (the registry's writes, refusals, no-ops and `onlyFrom`), `startup-status-census.test.ts` (only the registry writes the column). 93 fixture calls in 43 test files go through the new `forceStartupStatus` helper.

### A session row's status has an owner and a transition table (workspaces-pocg.6)

- Symptom: `SessionRegistry.updateStatus(id, status: string)` was a bare setter: any caller could write any word onto any row, and it always cleared the stop intent. `rig unclaim <session>` found an adopted row with no status filter and wrote `detached` onto it, so unclaiming a row that was already `superseded` or `exited` rewrote its history (and an `exited` row stopped on purpose lost the stop mark).
- Now `src/domain/session-status.ts` owns the rule: six words (`unknown`, `running`, `idle`, `exited`, `detached`, `superseded`), three tiers (live `{running, idle, unknown}`; parked `{detached}`; closed `{exited, superseded}`), and the legal moves (a live row can end; `unknown`/`idle` can start running; a parked or exited row can only be superseded, when a relaunch or a fresh launch replaces it; a superseded row is never moved; `rig down` can record the stop mark on a parked or exited row). `SessionRegistry.transition` is the only forward write: a move onto a row already at the target or already terminal is an explicit no-op that touches only `last_seen_at` (so `rig unclaim` of an ended row leaves it as it was and still frees the discovery claim), and any other move is refused, writes nothing and logs a warning. `restoreStatus` is the one named backward write, used by restore's launch-failure rollback and rig down's put-back. The terminal and live status lists that were written out again in several TypeScript sets and SQL lists across the daemon and in the CLI's `rig down` are generated from the owner, and a census test keeps them that way.

### A stopped session reads ○ on the graph, as the rig table reads it (workspaces-m1gh)

- Symptom: a seat whose session was stopped (not stopped on purpose) read `○ stopped` in the rig table and `✕` on the graph tab, as if it had failed.
- Now the graph draws it `○`, held or not, so one seat has one mark on both views. `✕` stays for a failed session and for a launch that failed or did not complete.

### A held seat reads `held` in the rig table, as the graph draws it (workspaces-0xml)

- Symptom: a seat the daemon holds (not running; a `node.held` event gives the reason, for example `waiting for operator`) read `? unknown` in the rig table while the graph drew it `◐`. The node route serves the reason, but the TUI's table never read it.
- Now the rig table, the Explorer and the seat detail header read `◐ held`, and the seat detail's NEEDS YOU names the reason. The graph's `✕` still wins: a launch that failed or did not complete, or a session that failed or stopped, reads as before, and a seat stopped on purpose stays `stopped`. Held seats count among the seats that need attention.

### A rig's state reads what its seats say (workspaces-yqr2)

- Symptom: a rig whose seats were blocked launches read `(needs you)` in the Explorer while each of its seats read `✕ blocked`. The daemon serves a rig `attention_required` when any of its seats is, and the TUI gave that one word, `needs you`.
- Now a rig in that state reads its seats' word: `needs you` when any seat needs you, else `blocked` when a launch is blocked, else `failed` when a seat failed, in the Explorer, the host table and OVERVIEW, the rig OVERVIEW, the GRAPH section rule, a spec's consumers and Connections. When no loaded seat says so, it reads the neutral `attention`, which claims no person is needed and fits where the rig state shows (the Explorer, the host table's state column). That covers the views that load no seats for a rig (the TOPOLOGY home, another rig's view and Connections) as well as loaded seats that explain nothing. The seat words have one source, which the rig table's states and the rig's word both read.

### An approved permission prompt on a Codex hc seat clears when the call runs, not at the turn's end (workspaces-bode)

- Symptom: after about an hour of agreement, a Codex hc seat's hooks are promoted to authoritative, and hooks outranked Codex's own status for needs-input. Codex posts no hook when an approved call starts, so the PermissionRequest hook's count of one held until Stop: the seat read needs-input for the rest of the turn. A hook that said running could also hide a dialog Codex still reported as open.
- Now a live self-report decides needs-input above hooks, as it already does for working and idle; visible chrome stays on top. Live means its latest answer makes a needs-input claim and is inside its own bound. A self-report answer that makes no claim (Claude's `busy`, `idle`) leaves the hooks deciding, so Claude seats keep their hook-carried prompts. One Claude change: while Claude's own pid.json says `waiting`, the seat reads needs-input even if a later hook said running.
### The Explorer marks a rig whose seats all ended as not live, not "?" (workspaces-qtwx)

- Symptom: a rig whose agent seats were all failed launches, detached seats or superseded sessions read `?` (presence unknown) in the `rig tui` Explorer, though the daemon knew none of them was live. The rig summary (`GET /api/rigs/summary`) served `hasLiveAgents: null` for those session states, and so did it for a running session whose terminal is confirmed missing, which the inventory reads as detached.
- Now `hasLiveAgents` is `false` when every agent seat's session has ended (no session, stopped, exited, detached, failed or superseded), and the Explorer draws the dim rig mark. It is `true` when any agent seat is running or idle, as before. `null` (`?`) is left for a session whose state the daemon cannot tell: `unknown` (a launch not yet reported) or a status it does not recognise.

### A Codex seat in an hc terminal shows working, idle and needs-input instead of unknown (workspaces-oqvx)

- Symptom: a Codex seat held as an hc terminal read `unknown` for its whole life. hc has no activity clock, so it had no sampling, and Codex's hooks enter at trial and are promoted only by agreeing with another trusted source, of which it had none. Its permission prompts were visible only through the TUI's hook fallback.
- Now Codex's own status, which it writes to its terminal and herdr-core keeps (read from the daemon's live view of the core, with no extra call), is the seat's self-report: `working` through a silent tool call, `idle` or `done` at the prompt, `blocked` as one needing input that clears when the dialog is answered, and a finished terminal (Codex exited or was killed) as `unknown` at once. Measured on a real Codex 0.166.0 in a private hc core. A Codex seat in tmux is unchanged.

### The graph route serves the seat state the node route serves (workspaces-fmfe)

- Symptom: a seat whose session was gone read `○ detached` in the TUI's rig table and `✕` on its graph tab. The node route (`GET /api/rigs/:id/nodes`) served `sessionStatus: detached`; the graph route (`GET /api/rigs/:id/graph`) served the raw session row (`status: running`) with its own re-derived identity down-rank (`startupStatus: attention_required`), which the graph reads as a blocked launch. A held seat's reason (`heldReason`) was also served by the node route only, so its graph card read `○` where the reason draws `◐`.
- Now the graph route serves each seat's session status and startup status as the node route computes them (`getNodeInventory`, one derivation): a session confirmed missing reads `detached`, and a running session with a mismatched or missing pane still reads `attention_required` (no false green), and a held seat carries its reason. Every field the graph's seat data shares with the node route's entry agrees (a route test compares them all). The TUI's graph card and table row agree on a seat whose session is gone.
- Changed for the web UI, accepted: the graph route no longer clears `startupStatus` for a seat that is not running, so the web UI's detail panel can show the stored startup label (for example `Ready`) beside a non-running status. The web UI's code is unchanged.

### The TUI says states, evidence and counts in words, not the daemon's tokens (workspaces-m4z)

- Symptom: the Explorer read `held-rig (attention_required)` where the rig table says `needs you`; a seat detail header read `agent verify.qa · needs_input`, its activity line `needs_input`, its reason `permission_prompt` and its signal `tmux_session · session_missing`; the rig OVERVIEW listed pods as `idle · needs_input` and `active`; counts read `1 seats`, `1 agents`, `1 rigs` and `1 need attention`.
- Now a rig that needs a person reads `needs you` everywhere it appears (Explorer, host table and OVERVIEW, rig OVERVIEW, the GRAPH section rule, a spec's consumers, Connections); other rig states read as words (`running`, `recoverable`, `stopped`, `degraded`).
- A seat's state reads in the rig table's words wherever it is printed: the detail header carries the table's mark (`◐ needs you`, `○ stopped`), and the activity line, the OVERVIEW pod rows and `seats running spec` read `needs you`, `working`, `idle`.
- Evidence sources have names (`runtime hook`, `pane text`, `terminal activity`, `terminal session`, `external CLI`, `session registry`, `runner sidecar`), and reasons read with spaces (`permission prompt`, `session missing`).
- The seat detail's `decided by` line names the evidence that decided the seat's activity in the same words: `runtime hooks`, `terminal activity`, `the runtime's self-report`, `an input prompt on screen`, `a background job` (it printed `lifecycle-hooks`, `window-sampling`).
- Counts agree with their number (`1 seat`, `1 rig`, `1 pod · 1 member · 1 edge`, `1 needs attention`), and the pod OVERVIEW counts seats, as every other count does.
- Unchanged: identifiers the operator copies into a command (queue items, transition ids), config keys, and seat names. The Feed's health line still shows the scope the daemon builds from ids, and the seat posture line is the daemon's prose (follow-up workspaces-9cx).

### A seat whose launch runner exited is told to start fresh, not to continue (workspaces-dln)

- Symptom (measured by build-ux on a private daemon, release-7 e7d9e7394): a fresh launch whose runner exited at launch (its terminal gone) read `attention_required`, and its fix said "After resolving it in <seat>, run: rig seat continue <seat>". That command then refused `binding_changed`, because the context it delivers has no terminal to go into.
- Now the startup orchestrator checks the seat's terminal when such a launch stops. If it has ended, the fix names a fresh relaunch of that one seat (`rig seat launch '<seat>' --fresh --reason "<why>"`, the same command every fresh-start suggestion names). If it is still there, or cannot be checked, the fix is continue, as before. `rig ps --nodes` keeps the relaunch fix outside the table's clipped cells, as it does for continue.

### Times show in this machine's timezone by default, in one local form (workspaces-9z6)

- Symptom: with `ui.timezone` unset, the TUI showed every time in America/Los_Angeles (on a Europe/Berlin host the header read `last 2026-11-20 06:06:35 PST` at 15:06 local time), and views mixed three forms: the seat detail's posture line in UTC (`since 14:11Z`) beside `changed: 2026-11-20 06:11:31 PST`, and the Feed's raw ISO stamps (`2026-11-20T14:14:31.234Z`, `Read at 2026-11-20T14:14:36.145Z`).
- Now an unset (or invalid) `ui.timezone` means this machine's timezone (`TZ`, else the system zone; UTC when it names none), in `rig config get ui.timezone`, the daemon's settings (`/api/config`, the TUI's CONFIG page) and the TUI. A zone set in `config.json` or `OPENRIG_UI_TIMEZONE` is kept as set, Los Angeles included: nothing is migrated, since no command ever wrote the old default into the file.
- The seat detail's posture line shows its times in the TUI's zone, at the daemon's minute precision (`since 08:05 PST`, with the date when it is not today), so the tool line no longer repeats its start in UTC. `rig ps` and `rig send` keep the daemon's UTC line.
- The Feed's item times, Observed, Delivered and Read at, and the local reading's Read at, show in the same local form as the header. A served value that is not a time is shown as served.
- Unchanged: System > Usage, Usage across hosts and Cost keep their times as the daemon serves them, matching `rig provider status --json` (follow-up workspaces-9fa); the Recent detail's labelled `raw time` stays raw.

### The TUI's seat detail no longer says "activity: unknown" for a seat whose hook says it waits on input (workspaces-2dr)

- Symptom: for a seat waiting on a permission prompt, the detail header read needs_input and the posture read "needs input: permission_prompt", but the activity line read "unknown". The daemon arbitrates activity from runtime hooks only for claude-code and codex (workspaces-adn), so a pi or stub seat stays unknown there.
- Now, when the arbitrated activity is unknown and the seat's runtime hook knows its state, the activity line shows the hook's state and names it as the source. A served arbitrated state is shown unchanged.

### The TUI no longer offers run ▸ on a seat whose launch is blocked (workspaces-daw)

- Symptom: a seat whose launch did not complete offered run ▸ (a relaunch) in `rig tui`, while the daemon's fix is `rig seat continue`. On a private daemon that relaunch was refused (`no_usable_snapshot`) and changed nothing.
- Now the row offers only term ▸. When the reason names a rig command, the seat's LAUNCH · blocked section adds a line saying it runs in a shell, because the TUI has no action for it.

### The TUI's rig and host summaries count unreadable seats apart from those needing attention (workspaces-fr2)

- Symptom: a seat whose activity the daemon could not read ("? unknown") was counted under "need attention" in the rig and host summaries. One seat asking a question and one unreadable seat read "2 need attention", and a rig whose hooks could not be read at all read "N need attention" with nobody asking anything.
- Now "need attention" counts needs you, blocked and failed seats, and unreadable seats get their own count, for example "4 seats · 1 working · 1 need attention · 1 unknown · 0 open rows". With no unreadable seat the summary is unchanged. On a narrow pane the host summary wraps rather than being clipped.

### BREAKING: the activity-only event relay `GET /api/activity/events` is removed (workspaces-2ml)

- The daemon no longer serves `GET /api/activity/events` (it answers 404). It streamed only `seat.activity_changed`, `seat.rung_health` and `proof.*`, with no replay after a reconnect.
- Read changes from `GET /api/events` instead: every change, the same activity and proof notices included, with seq ids and `Last-Event-ID` replay; `?since=latest` starts at the newest event with no history. The TUI has used it since workspaces-di2. Nothing else in OpenRig read the relay.

### The TUI no longer says a change was reported when its change stream connects (workspaces-zed)

- Symptom: each time `rig tui` connected to the daemon's change stream, the command line showed "Change reported · refreshing…" once, though nothing had changed: the stream's first frame only says it is live.
- Now that frame re-reads the view with "Refreshing…". A real change still reads "Change reported · refreshing…".

### The TUI shows a stopped seat, a question, queue items and seat changes within a second (workspaces-di2, 9ll, azi, w90)

- Symptom: `rig tui` learned of a seat stopping, a question to you and its answer, a queue item, or a seat added or removed only on its 30-second re-read, while it said the view was current: up to 30 s late. A seat's active/idle from its hooks could be missed for a whole turn.
- Now the TUI listens to the daemon's change stream (`GET /api/events`, with replay after a reconnect) and re-reads on each change: about 0.1-0.25 s for those changes, about 1 s for a working seat's activity (coalesced, so a busy seat costs about 7 requests a second). A view that is not current says why: `Change reported · refreshing…`, `Live updates down · reconnecting`, `Live updates unavailable`, `Last refreshed <time>`, or `Could not refresh` when a read failed.
- Daemon: `GET /api/events?since=latest` starts at the newest event with no history; its first frame is `stream.ready`.

### The TUI graph draws an edge past the seats between its ends, not through them (workspaces-vzb)

- Symptom: in the GRAPH tab a pod stacks its seats in one column. An edge between two seats of a pod with another seat stacked between them (arch delegates to impl, ux between) was drawn as one vertical line through the middle card, so it read as arch -> ux -> impl.
- Now such an edge leaves the source card's right side, runs beside the column in its own lane, and enters the target card's right side with ◂. The pod widens by two columns for each lane. An edge between neighbouring cards keeps its straight ▾ connector. The optional braille style box-draws edges within a pod column the same way; its diagonal crossed the column.

### The TUI graph and Explorer mark an idle seat ·, not the working seat's ● (workspaces-5ny)

- Symptom: the GRAPH tab's cards and the Explorer tree drew a working seat and an idle seat with the same ●, told apart by colour only, so with `--no-color` or for a colour-blind operator they looked the same. The rig table already marked them apart.
- Now graph cards and Explorer rows use the rig table's marks, without its motion: working ●, idle ·. The colours are unchanged. Jim's decision, 2026-11-20.

### A seat's resume id is only ever its own occupant's, for every launch and every runtime (workspaces-sl1)

- Symptom: a successor's SessionStart hook that reported its conversation id while a handover was still launching wrote it to the retiring occupant's row, so the running successor had no resume id. A fork's Codex hook could also record the fork parent's id, already held by another row, on the running row. A relaunch's first hook landed on the old occupant's row in the same way.
- Now the daemon decides a Claude or Codex hook's id in one place:
  - A hook from a superseded occupant generation (a retiree's late hook) writes nothing.
  - A forked seat never takes an id another row holds.
  - A hook from a launch still in flight (handover or relaunch) is held, and lands on the new session row when the launch registers it.
  - A failed launch leaves nothing behind.
  - If the daemon restarts mid-launch, that launch's hooks are refused rather than written to the wrong row; the id is recorded from the next hook.
  - Hooks with no generation (seats OpenRig adopted) and a seat's first-ever launch behave as before.
- Pi and OMP keep their own stricter checks (follow-up workspaces-kpp).

### The TUI shows a seat stopped on purpose as stopped (workspaces-7nh)

- Symptom: after `rig down`, the rig's seats read "? unknown" in `rig tui`, though the daemon serves `intentionallyStopped` for them and the Explorer labelled the rig "(stopped)".
- Now such a seat reads "○ stopped" in the rig tables and in its detail header. A session that exited without a deliberate stop reads as before.

### The TUI says unknown, not idle, when the daemon does not know what a seat is doing (workspaces-6j1)

- Symptom: a running seat with no activity evidence (no hook the daemon could tie to its launch, no observed pane) read "· idle" in `rig tui`, the same as a seat confirmed idle. The graph also drew it ● in the idle colour.
- Now it reads "? unknown" in the rig tables, and ○ in the graph and the Explorer. "idle" needs evidence: a hook that says idle, or a pane observed quiet.

### TUI: seat, pod and rig names use the width available (workspaces-tnr)

- Symptom: the rig table cut seat and pod names to about 10 characters at every width, even at 200 columns where about 40 columns of each row stood empty, and two seats sharing a long prefix (`release-coordinator-primary`, `release-coordinator-secondary`) read the same; the Explorer stayed at most 32 columns wide however long a name was.
- Now the SEAT, POD and RIG columns of the rig table and the instance table widen to the longest name shown, first into width the table leaves unused, then from NOW and WORK (which keep at least 14 and 8 columns). A name that still does not fit keeps its start and its end (`rel…rimary`, `rel…ondary`). Columns whose names fit keep their usual width.
- The Explorer widens past 32 columns when a label needs it, as far as its longest label and never past a quarter of the screen.

### The TUI shows a seat whose launch did not complete as blocked, with the daemon's reason and fix (workspaces-f4v)

- Symptom: a seat whose launch failed (its runner exited) or never reported ready read "◐ needs you" in `rig tui`. That is the same as a seat asking a question, and the reason appeared nowhere in the TUI, though the daemon serves it as `latestError` together with the command that resumes the seat.
- Now such a seat reads "✕ blocked" in the rig tables, and ✕ in the Explorer and the graph. "blocked" is painted in the error colour. Its detail page is headed "✕ blocked" and opens with a LAUNCH section that shows the daemon's `latestError` in full, for example "... runner said: not logged in; After resolving it in <seat>, run: rig seat continue '<seat>'". A seat waiting on input still reads "◐ needs you", and a launch the daemon marks failed still reads "✕ failed".

### TUI: a command error is shown under the command bar, in full, at every width (workspaces-eay)

- Symptom: a command error (no such agent, no such rig) appeared only at the end of the bottom status line, after the breadcrumb, so a long rig name cut it off at 120 columns, an 80-column screen did not show it at all, and a second TUI's status line (which starts with its control-socket path) pushed even a short error out. The operator pressed Enter and saw nothing happen.
- Now the error stands right under the command bar, where the operator just typed, wrapped onto further lines rather than cut, on every screen with a command bar (the main view, Pulse, and the startup, restore and crash-cart screens). The status line keeps its copy. Control characters in an error are shown as spaces.

### TUI: the keyboard selection in a long content list stays on a shown row (workspaces-i2k)

- Symptom: in a content pane longer than the screen (a rig with many seats), Down ran the selection onto the "scroll ↑/↓" line (the marker was drawn into it as "scroll ↑›↓") and then off screen, while each further Down scrolled the view; Enter acted on that hidden target (the indicator's ↑ zone), so it opened nothing and jumped the view back to the top.
- Now the scroll indicator is mouse-only: its ↑/↓ still scroll on a click, but it is never a keyboard selection target. At the last shown row Down scrolls the view with the selection, the marker stays on a shown row, and Enter opens the row shown as selected. A content pane that scrolls but shows no target yet can still be focused with →, and ↑/↓ scroll it to the rows that have one.

### A skill catalog's Git directory is judged too (workspaces-g9q)

- Symptom: the catalog root and the folders above it were judged (workspaces-n31), but a skill loadout then runs Git in the catalog's repository. A Git directory another user could write could take a commit the catalog then reads as clean, and a writable `.git/config` can name a command (`core.fsmonitor`, `core.hooksPath`) that `git status` runs.
- Now the Git directory, its common directory (a linked worktree's objects and refs), every object store it borrows through `objects/info/alternates`, and the folders above each must be yours or root's, with nothing in them writable by group or others and no link inside. Otherwise the loadout fails with `catalog_git_unprotected`, naming the path and the fix. `rig skill loadout`, `rig context work-install` and a launch all judge it. A folder that resolves inside the OpenRig home is not judged, as for the root.
- `rig doctor` reports it in a new `skill_catalog_git` row, after `skill_catalog_root`.
- Each path an alternates file names is judged as written, even when it reaches a store already judged; a store outside the OpenRig home is judged even when the git directory that borrows it is inside; and a repository git cannot resolve (a malformed config, say) is refused, never taken for no repository.
- On Sparky the one live catalog root (the default under the OpenRig home) is empty and not a Git repository (a read-only census before this landed), so nothing live is refused.

### A skill catalog root set outside the OpenRig home is judged before anything is read from it (workspaces-n31)

- Symptom: the managed skill catalog was read from whatever `skills.root` (or `OPENRIG_SKILLS_ROOT`) named, checking only that the root was a real folder. The default root sits under the OpenRig home, which is kept private; a root configured anywhere else could be writable by other users, who could then change the skills every seat loads.
- Now a skill loadout judges the catalog root first, by the same owner and mode rule as spec folders: every folder of its path, as written and as resolved, up to `/`, must be yours or root's and not writable by group or others. Otherwise nothing is read from it, not even `catalog.yaml` or a skill that discovery would find there (the root is also discovery's shared library), and the loadout fails with `catalog_root_unprotected`, naming the folder and the fix. `rig skill loadout` and `rig context work-install` judge it the same way. A root that does not exist is not judged (nothing is read from it). The catalog is a Git checkout, so the spec rule's location half (no Git work trees) does not apply.
- `rig doctor` reports the configured root in a new `skill_catalog_root` row, after `spec_source_folders`.
- On Sparky no instance configures a root outside the home (a read-only census of every config.json, the running daemon and the user units before this landed).

### The concept card's compare table names its headers (workspaces-zv9)

- Symptom: the concept card's compare table (Old / New) had an empty first column header, and each row's label was an ordinary cell, so a screen reader announced an unnamed column and read the Old and New values without the row they belong to (axe `empty-table-header`, 2 elements in the a11y baseline).
- Now the first column header is named "Aspect" for assistive technology only, and each row's label is that row's header. Nothing changes on screen: the table renders pixel-identical in light and dark. The a11y baseline is empty.

### A question a Code Mode seat asks from code takes its (Recommended) answer when the wait ends (workspaces-0k8)

- Symptom (measured in o9o.122's private trial, Claude Code 2.1.328): a Code Mode seat started background code, then asked a question from code. When the background code finished, the model replied and the turn ended while the dialog stayed open. OpenRig closed the question as abandoned at that turn end, so the rig's wait never answered it (due 10:59:01, still open at 11:01:34). A plain seat with the same sequence was answered on time.
- Now, on a seat whose conversation runs in Code Mode (`sessions.code_mode`), the end of a turn and a typed prompt leave an open question open. Its own answer settles it, the seat's process ending or starting anew closes it, and otherwise it takes its answer when the wait ends, through the dialog's own hook. Every other seat is unchanged.

### The detail drawer's title is a level-two heading (workspaces-9sg)

- Symptom: the drawer opened from a rig spec's member row titled the referenced spec with an h3 while the page's last heading was its h1, so a screen reader's heading list skipped a level (axe `heading-order`, 2 elements in the a11y baseline).
- Now the drawer's three viewers (the referenced spec, a file, a queue item) title themselves with an h2, which follows any page's h1. The baseline drops those 2 elements.

### The skill and plugin pages' file trees and the Explorer are named landmarks (workspaces-tzq)

- Symptom: on a skill page, a skill file page and a plugin page, a screen reader listed two identical unnamed "complementary" regions: the app's Explorer and the page's file tree (axe `landmark-unique`, 6 elements in the a11y baseline).
- Now the Explorer is the landmark "Explorer" and the trees are "Skill files" and "Plugin files", beside the viewers' existing "Skill file" and "Plugin file". The baseline drops those 6 elements.

### Internal changes with no change in behaviour (workspaces-c2w)

- c2w: the culture-file guard and the recorded-spec judge no longer import node:fs (hexagonal boundary). Every service that reads a culture, spec, plugin or guarded startup file (the instantiator, preflight, startup delivery, restore guidance, the spec library, plugin discovery, the spec-source judge) is handed the shared guarded file reader, or the `SpecSourceFiles` port, by the daemon's startup wiring, and a missing wiring no longer compiles. The reads, their order and their refusals are the same.

### The UI accessibility scan reaches every route, the dialogs it skipped, and the states a click opens (workspaces-tfl)

- Symptom: `twin:a11y` never scanned four routes (a workflow instance, a skill and its file page, a plugin) or five dialogs, scanned only what each page shows on load, and the spec library pages scanned their error state, because the twin answered none of `/api/specs/library`.
- Now the twin has fixtures for all four routes, the rig spec's member rows (the sub-spec drawer), a feed card's proof screenshots (ProofImageViewer) and a slice's proof captures (the Proof tab's Lightbox), and it serves the spec library and its reviews. A surface can carry scripted steps (click, keyboard focus, hover, then wait for an element), so the scan covers expanded tree, portfolio and agent rows, opened cards, a focused and a hovered control. A step that cannot be done fails that scan by name.
- `--all-rules` runs a one-off audit with every axe rule, the ones off by default and the experimental ones too, and checks that axe evaluated each. The gate judges axe's default rules, so `--check` and `--update` refuse it (exit 2).
- Still not scanned, because nothing in the app opens them: the drawer's "system" kind, `SnapshotPanel` and `TestsVerificationTab`'s viewer.
- `test/a11y-baseline.json` records what the new surfaces found under axe's default rules, 10 elements, each filed: landmark-unique on the skill, skill file and plugin pages (workspaces-tzq), heading-order in the sub-spec drawer (workspaces-9sg), empty-table-header in the storytelling card (workspaces-zv9).

### A file OpenRig rewrites beside a credential is never reported written when another entry was swapped in at its temp name (workspaces-ct2)

- Symptom: the guarded rewrite (workspaces-o9o.182) creates its temp file exclusively and sets its mode on the file itself, then renames it into place. The rename moves whatever is at the temp name, so an entry swapped in there after the create (a link to another file, or another file) landed at the target, and the write still reported success. Affected: the Claude settings and MCP config, the Codex config and profile copies, the host bindings, the Codex seat registry, the Slack connector config and the managed skill `.gitignore` (workspaces-727, whose own after-write link check this replaces).
- Now the temp file stays open across the rename, and the entry at the target afterwards must be that same file (device and inode, without following a link). Anything else is refused, naming the file: the write reports `swapped_during_write` (or fails, where the caller treats a failed write as an error), and the swapped-in entry is left as it is, never written through and never deleted.
- The new file must also have exactly one name after the rename: a second name hard-linked to the temp file is refused the same way (the extra name is left as it is).
- A swap at a Codex seat home's profile copy now stops the seat's launch or handover (`seat_credential_refused`) like any credential refusal, instead of falling back to launching on the shared Codex home.
- Swapping the temp name needs write access to the folder the file is in.

### The skill projection never writes through a link at its staged copies or its manifest's temp name (workspaces-rbn)

- Symptom: projecting a skill loadout copied each skill file into its staging folder with a plain write and then set its mode by path, and wrote the ownership manifest (`.openrig/skill-loadouts/<runtime>.json`) to a temp file with a plain write before renaming it into place. A link waiting at either name was followed: the file it pointed to was overwritten (and, for a staged copy, had its mode changed), and the manifest became that link.
- Now each staged file is created exclusively, never through a link at its name, with the source file's mode set on the file itself; and the manifest is written through the same guarded replacement as the files beside a credential (a fresh temp file created exclusively, 0644, renamed into place). A link at either name fails the projection, which is rolled back.
- Each staged folder is made by OpenRig, exclusively, inside the private staging folder (this user's, 0700), and a folder that is no longer the one it made (replaced, or a link) is refused before anything is written into it.
- Each skill source file is opened without following a link and must be the very file just checked (device and inode); its bytes and mode come from that open file, so a file swapped in between the check and the read is refused, never staged.
- A Git ignore file write that is refused after it was renamed into place is now rolled back with the rest of the projection.
- The ownership manifest is read the same way: opened without following a link, as one plain file of this user's. A link at its name (a dangling one too, such as a refused swap leaves), anything but a regular file, a hard-linked or an oversize manifest is refused, named; only a manifest that is truly absent counts as empty.
- Planting at those names needs write access to the project's own folders. A swap by the same user inside the private staging folder is an accepted residual.

### Internal changes with no change in behaviour (workspaces-yx6)

- yx6: the persona-file guard, the bundled-file guard (its single reads and folder walk) and `rig spec-source` read files through ports in their own words (the shared guarded file reader, the vendored file and tree ports, `SpecSourceFiles`), bound to node:fs in one adapter (`adapters/node-guarded-file-reader.ts`), so those three domain modules no longer import node:fs (hexagonal boundary). The reads, their order and their refusals are the same; the spec source is still read with a plain read. The culture-file guard and the recorded-spec judge followed in workspaces-c2w (above).

### A tmux seat's live terminal view no longer writes its output to a guessable file in the shared temp directory (workspaces-rxn)

- Symptom: on a tmux host, the terminal view's pipe-pane output went to `openrig-term-<session>-<ms>.log` directly in the system temp directory (normally /tmp), created without an exclusive open. Another local user could pre-create that name (a link, or a file of their own) and read or redirect a seat's terminal output.
- Now the output lives in a private directory (an unpredictable name, mode 0700, yours) and the file is created exclusively, never through a link, at 0600, as the tmux send-script file already was. At teardown the file is unlinked and its directory removed only when empty; nothing is deleted recursively. hc hosts were not affected: they stream the view.

### A symlinked managed skill .gitignore is refused, never replaced by a world-writable file (workspaces-727)

- Symptom: when the `.gitignore` OpenRig manages beside a projected skill loadout was a symbolic link (a dotfiles layout), a rewrite took the replacement's mode from the link itself (0777) and renamed it over the link: the link was replaced by a world-writable file and the file it named was left behind.
- Now planning refuses a symlinked managed Git ignore file before anything is projected, naming it (replace the link with the file itself), as it already refuses an unmanaged or a tracked one.
- The file is written through the same guarded rewrite as the files beside a credential (workspaces-o9o.182): it is judged first (a link, another user's file or a hard-linked one is refused and left as it is), and the new content goes to a fresh temp file created exclusively, never through a link, with the file's own mode set on that file itself (0644 for a new one), then renamed into place. A link swapped in at the temp name can no longer have its target's mode changed, and a link found at the path after the write fails the projection, which is rolled back, instead of being reported as done.

### The TUI says what world it is showing (workspaces-o9o.172)

- Symptom: the TUI's control socket could say where the screen is (`state`) and which commands exist (`commands`), but not what it shows, so nothing could check that the TUI agrees with `rig ps` and `rig queue`.
- Now a third read-only query, `view`, returns a digest of the world the TUI renders: every rig it holds, with its host and its agents (name, session, status), the hosts it could not read, and `readAt`, when it last confirmed its read. It carries names and status only (no pane text, paths or credentials), is bounded (500 rigs, 200 agents a rig, 2000 agents, 100 down hosts, 100 characters a string, and the whole reply at 1,000,000 UTF-8 bytes, `truncated` when anything is cut), and never changes the view. Every reply carries the instance id, so a TUI refuses an `--instance` over 128 UTF-8 bytes when it starts, naming the limit. Scenarios read it as the `tui_view` surface.

### A message to a Pi seat arrives once, even while its runner is still starting (workspaces-d7l)

- Symptom: text sent to a Pi seat before its runner read its input could arrive split, its body without the marker the seat's gate reads, so the gate could not stop a second copy. Sends that bypassed the message pump typed straight into the pane in that window, and a send under an id containing `@` (built from a session name) was never handed to the pump at all: the model monitor's notice to a launching seat was refused with `runner_starting`, its channel marked failed, and it was not sent again.
- Now a Pi launch declares its gate before its command is typed, so pump messages wait as `runner_starting` until the runner reads its input, and every direct send refuses with nothing typed. Ids the daemon builds from a session name or a queue item id carry that part in the marker alphabet (`dev@rig` becomes `dev_40rig`): the model monitor's notice, each recipient's id in a `rig send --id` fan-out, and a queue item's nudge and wake ids.
- Behaviour change, upgrade edge: ids stored before the upgrade are not aliased to their new form. A `rig send --id` retry that itself spans the upgrade (sent under the same id once before and once after) may be delivered twice, because the pre-upgrade row keeps its `@` id and the retry gets the new one.

### The UI accessibility scan is a regression gate: `twin:a11y --check` against a committed baseline (workspaces-e7e)

- Symptom: the twin accessibility scan (`npm run twin:a11y`) only wrote a report. Nothing failed when a fixed axe rule came back, and no CI job runs the scan.
- Now `packages/ui/test/a11y-baseline.json` records every violation the scan accepts (per rule, surface and theme, the offending selectors), and `twin:a11y --check` compares a full run with it. It exits 0 on a match; 1 on drift only (a violation not in the baseline, or a baseline entry no longer violated); and 2 when the run cannot judge (a failed or missing scan, Chrome not starting, no baseline, a bad flag), so a broken browser never reads as a regression.
- `--update` rewrites the baseline, but only downwards. It refuses an incomplete run, and a new violation needs `--accept-new` as well. Both modes refuse `--only`.
- The baseline starts with the 116 `label-content-name-mismatch` elements on 13 surfaces that remain at release-7 642b92090; no other default rule is violated there. The decision logic is pure and tested in `npm test` (`test/a11y-baseline.test.ts`). The browser run takes about 15 minutes and is a pre-merge step for UI changes (twin README, test-layers).
- Every run refuses an unknown flag, a stray argument, a value after a flag that takes none, and a flag missing its value (exit 2), so a misspelled `--check` cannot quietly run a plain scan. A plain scan in which any scan failed or did not run exits 2; a complete one exits 0.

### A seat whose guard cannot run refuses kill commands, and `rig doctor` names it (workspaces-o9o.173)

- Symptom: when a Claude seat's rig-body guard could not run (its node or guard script missing, for example after a node upgrade removed the daemon's node, or the guard crashing or timing out), the wrapper's degraded check refused only a `rig` command with a backtick or `$(`. Every other command ran, broad kills included: `pkill -f vitest` stopped other seats' processes as if no guard existed.
- Now, while the guard cannot run, a command with `kill`, `pkill` or `killall` as a whole word is refused (`tmux kill-session` and `kill-port` are not kill words). The check reads the command as the shell would: quotes, backslashes and JSON escapes do not hide the word, at any length. A kill by pid is refused too while the guard is down; the refusal says why, names the missing node or script, and says to relaunch or restore the seat. Every other command still runs, so a seat in this state can still look into it.
- `rig doctor` has a new row, `running_seats_guard` (Linux): it reads each running Claude seat's guard node and script from the seat's own command line and warns "seat guard unavailable" with the seat and the missing paths, so the state is visible before a refusal shows it. Elsewhere the row is skipped with the reason.

### A non-default OPENRIG_HOME never reaches or starts on the default daemon (workspaces-o9o.181)

- Symptom: with a temporary `OPENRIG_HOME` that had no `daemon.json` and no configured port, the CLI used the built-in `127.0.0.1:7433`, which on a seat's host is the live daemon. Twice on 2026-11-18 a probe with a temporary home read and wrote the live daemon that way. `rig destroy` in such a home would inspect the default port's daemon and could signal its process.
- Now one resolver says which daemon a home means, and every path asks it before any probe, request or bind: the client, `rig daemon status` and `stop`, `rig doctor`, `rig crash-cart`, `rig destroy`, the preflight and every start (`rig daemon start`, `rig start`, `rig up`, and the commands that start the daemon for you). A home means `OPENRIG_URL`, then its `daemon.json`, then its configured `daemon.port` / `daemon.host`; the default home `~/.openrig` keeps the built-in `127.0.0.1:7433`.
- A home other than `~/.openrig` that names none of these resolves no daemon: requests are refused before anything is sent, status reports it stopped with the reason, stop has nothing to stop, doctor fails its port check without probing, and destroy probes and signals no listener.
- Behaviour change: with a custom `OPENRIG_HOME` and a fresh config, starting a daemon now asks for a port. Set `OPENRIG_PORT`, `rig config set daemon.port <port>`, or pass `rig daemon start --port <port>`; or set `OPENRIG_URL` to the daemon you mean. See [Instance layout](docs/reference/instance-layout.md).

### The files OpenRig rewrites beside a credential are judged first and never written through a link (workspaces-o9o.182)

- Symptom: OpenRig read-modify-writes several files that choose a credential or a command a seat runs, and did so with a plain read and a plain write: Claude's `.claude/settings.local.json` and `.mcp.json` (settings and MCP fragments, the status line, the activity hooks), Codex's shared `config.toml` (feature flag, activity hooks and their trust, workspace trust, config fragments, the seat hook-trust mirror) and its `*.config.toml` profiles copied into seat homes, the CLI's `host-bindings.json` and `rig auth`'s seat registry, and the Slack connector config. A symbolic link at any of them, or at a predictable temp name beside one, was written through to its target.
- Now each is judged by the credential rule before it is changed (a link refused unless the file's policy follows one, a regular file with one name, owned by you, capped) and written as a fresh file (created exclusively, never through a link) renamed into place, keeping the file's own mode. A refused file is left exactly as it is and the refusal names the file and the fix: a Claude or Codex projection reports it, `rig host doctor` fails its binding row, `rig auth seats set`, `list` and `show` answer `unsafe_path` with the refusal (the file and the fix), and `rig auth seats report` prints it as `registry_refused`. A linked or non-regular shared Codex profile is refused by name rather than silently left out, and a replacement takes its mode from the file it judged and read, never from the path again.
- Per file: Claude's files are never chmod-ed and are not refused for group or other write (every live one on sparky was 0664 under a user-private group); Codex's `config.toml` keeps its rule (refused when others can change it, never chmod-ed; a dotfiles link at the shared config is followed to its real file, which keeps its mode and its link); OpenRig's own `host-bindings.json` is narrowed (go-w) and the seat registry kept 0600. A copied Codex profile is written 0600, and a shared one others can change is not copied.
- A Codex config that cannot be read is now left as it is; before, the workspace-trust write replaced it with the trust entries alone.
- `.claude.json` (the onboarding and trust bootstrap, Code Mode's answer) is workspaces-o9o.176's.

### The seat guard reads Code Mode's REPL code (workspaces-o9o.131)

- Symptom (verify-sec2, from o9o.122): in Claude Code's Code Mode each piece of code reaches `PreToolUse` as tool `REPL` with the JavaScript in `tool_input.code`, but `rig-body-guard` was installed on `Bash` only and read only `tool_input.command`. The shell calls inside the code arrive as `Bash` and were checked; the code itself was not. Measured on Claude Code 2.1.327: in Code Mode every shell call goes through REPL code (a direct `Bash` call is refused with "Bash is only available inside REPL").
- Now the guard is installed on `Bash|REPL`, both in the launch `--settings` every managed Claude seat carries and in the openrig-core plugin's `hooks/claude.json`, and it reads REPL code. Every string and template literal in the code is judged by the same rules as a Bash command (a `rig send` body with a command substitution, a broad kill); a `${...}` reads as an unknown value. Code that names `child_process`, `process.binding`, `process.dlopen` or a Function-constructor chain (`.constructor(`, `.constructor.constructor`, `new Function`, `Function(`) is refused. Code the guard cannot read (an unterminated string, template or comment) is refused when it names a rig command, a kill or one of those APIs. Measured end to end: a REPL call running `` $`false && pkill -f ...` `` was refused at `PreToolUse:REPL` before the code ran.
- The guard decides STRUCTURALLY, parsing the REPL code with a real JavaScript parser (vendored acorn 8.19.0, byte-identical to the npm registry's `dist/acorn.js`, MIT; a sibling `acorn.VENDORED` note records the version, tarball integrity and sha256, and a test pins that sha256 so it cannot be edited in place). On the AST it refuses: any reference to the GLOBAL `Function` value read as a value and not bound in any enclosing scope, and `globalThis`/`self`/`window`.Function in any member form; any `.constructor` member access; any member access resolving to `process.binding`/`process.dlopen`; and `child_process` named in a real `import()`/`require()` call. Comments, whitespace, parentheses, computed/optional member forms and string escapes all collapse in the AST, so the earlier regex normaliser's blind spots are gone. A local binding named `Function` (or `require`), `obj.Function`, a member method named `import`/`require`, a class `constructor(){}` method and identifiers like `myFunction` are NOT references and are allowed. Code the parser cannot parse is refused (fail closed). Every string and template-literal value is still scanned by the shell/broad-kill rules (code builds its commands as strings). Rebuilt on the parser at Jim's decision after the regex approach missed review three times.
- When the guard cannot run, a REPL call is refused outright (FAIL F2): the degraded shell check cannot parse JavaScript, so it fails closed on the REPL path rather than guess. The Bash path of the degraded check is unchanged (its broad-kill hardening is workspaces-o9o.173).
- This is defence in depth over Claude Code's own refusal, not a sandbox. Claude Code refuses module loading in REPL code itself (measured: "Module loading (require) is not available in REPL — the vm context is sealed"). The one residual: a name assembled at run time (`globalThis["child_" + "process"]`, a computed non-literal key) is not resolved by the parser and is not seen. When the guard cannot run, the degraded shell wrapper refuses ANY event whose `tool_name` is REPL, whatever the JSON whitespace (fail closed).

### A write whose reply was lost says its outcome is UNKNOWN, never "not delivered" (workspaces-o9o.169)

- Symptom: when the connection dropped after the daemon had read a write (it committed, then restarted or died), `rig queue handoff`, `handoff-and-complete`, `update` and every other CLI write except `rig queue create` printed "The command was not delivered." `rig send` and `rig broadcast` printed "The message was not sent." A seat told that may redo work that is already done.
- Now the CLI's daemon client marks every write as an unknown outcome unless the failure proves nothing was sent: the connection was refused, the name did not resolve, there was no local address, the connect itself timed out, or fetch refused the port itself (its bad-port list). A reset, a closed socket, a route loss or no cause at all reads as UNKNOWN. The rule is shared with the remote host operations, `rig queue create` and `rig host pair`, so a refused or bad-port request is never UNKNOWN there either.
- A write is defined by what it does, not by its HTTP method: a POST is a read only if its handler writes no durable state of any kind (rows, events, files). Seven daemon POST routes qualify and never report an unknown write: agent and rig spec validation, the rig and agent spec reviews, workspace validate and doctor, and wake-resolve. Every other POST is a write, including ones that look like reads but record something: pane capture (a missing pane records a verdict), bundle inspect, package validate and plan, workflow validate and compile, ask, bootstrap plan, import preflight, the seat launch and restart previews, and the handover dry run.
- Each message names the re-read where the CLI knows it: `rig queue show '<id>' --json` for every write on one queue item, `rig health diagnosis show '<id>' --json` for a health record or notify, and the policy, checkpoint or list read for the other health writes. `rig send` and `rig broadcast` say delivery is UNCONFIRMED and name the `rig capture` of their real targets. `rig host select` and `rename` name `rig config get <key> --show-source`; `rig startup-proof submit` names the `rig ps --nodes --session` read of its oriented field; `rig host pair` names the target's pending pairing items. The MCP server's write tools return the same outcome and re-read instead of the bare connection error.
- The queue-handoff skill says "not delivered" now means nothing was sent, and that an older CLI's "not delivered" is still not proof.

### The files that choose where a token goes are read under the same rule (workspaces-o9o.160)

- Symptom: `daemon.json` and `config.json` choose the address the CLI sends the terminal token to, `slack-connector.json` names the Slack secrets file, and Codex's `config.toml` chooses the provider credential; each was read by path with no check, so a symlinked `daemon.json` routed the CLI to wherever it pointed.
- Now each is read under the credential file rule from workspaces-o9o.151: a plain file owned by you, which nobody else can change, under a size cap. OpenRig's own files (`daemon.json`, `config.json`, `slack-connector.json`) that others can change are narrowed (`chmod go-w`) rather than refused, and OpenRig now creates them that way. A `daemon.json` that is a link, or belongs to another user, is not used (the CLI says so once): not for the daemon address, not for the database the local origin is read from (that origin is then unknown rather than taken from the default database), not by `rig crash-cart` (which refuses, naming the file and the fix, instead of judging by its pid or copying its database), and not as a sibling home's evidence in `rig daemon status`. `config.json` may still be a link (its writer follows one by design); the link's target is judged and narrowed. A refused `slack-connector.json` leaves Slack off.
- Codex's `config.toml` is Codex's file, so OpenRig never changes its mode: one that others can change, or belongs to another user, is refused. It may be a link (a dotfiles layout): the file it points at is what is judged. The shared Codex login `auth.json` may not be a link; that asymmetry is deliberate (a login versus configuration). `rig doctor` and `rig setup` then fail the `codex_auth` check, naming the file and the fix (`chmod go-w <file>`, or replace the link with the file); the kernel boot does not count Codex as ready; a seat restart reports the credential store as unreadable. A Codex seat's `config.toml` is linked to the shared one only when the shared file passes, and a seat link someone made to another file refuses the launch instead of being replaced.
- The rule's procedure now lives in the domain as one function over injected file operations, so the daemon modules that do their own file I/O run the same checks.

### Credential and token files are read only as plain, private files of yours (workspaces-o9o.151)

- Symptom: bearer files, the terminal token, the activity-hook token and endpoint snapshot, the Slack secrets file, Pi and Codex credential files and `hosts.yaml` were read by path: a symlink, a file other users could read, another user's file or a FIFO was used as found. A FIFO at `activity-endpoint.json` hung every reader of it, the seats' hook scripts included.
- Now one rule reads them all: the file is opened without following a link, it must be a plain file owned by you that no one else can read (for `hosts.yaml`: no one else can change), under a size cap, and it is read from the same open file. A refusal names the file and the fix: `chmod 600 <file>` (`chmod go-w` for `hosts.yaml`), or replace the link with the file itself.
- Files OpenRig writes for itself (the terminal and activity-hook tokens, a Pi seat's own `auth.json` and `models.json`) are narrowed to `600` instead of refused; a link or another user's file still stops the daemon's start or the seat's launch.
- The only links followed are the seat credential links OpenRig makes (a Pi seat's `auth.json` and `models.json` to the operator's, a Codex seat's `auth.json` to the shared login), and only to that exact file, which must pass the rule. A Codex seat's link is made only when the shared login itself passes (a shared `auth.json` that is a symlink is refused too), and a link someone made to another file refuses the launch instead of being replaced.
- A Codex seat whose login fails the rule is not launched: `rig up` and a seat handover fail with `seat_credential_refused`, naming the file and the fix, before any session is created or the old seat is touched. Other seeding problems still fall back to the shared Codex home, as before.
- A credential file with a second name (a hard link) is refused, so tightening one never changes another file's permissions; make it a separate copy.
- A refused Slack secrets file turns Slack off and the daemon still starts; `rig doctor` shows a `slack_secrets` WARN row with the fix. A refused bearer file fails that host's request, naming the file. Switching the Codex profile refuses a profile outside `CODEX_HOME` or readable by others.
### Section headings no longer skip a level (workspaces-o9o.158)

- Symptom: the For You feed's cards, the slice and mission review bands and the lab preview's cards sat two levels below their page title (an h3 straight under the h1), so a screen reader's heading outline had a gap; the accessibility scan flagged the first gap on each page.
- Now each set of sibling sections moves up a level together (the feed cards and review bands are second-level headings; the mission review's board-row headings and the lab's step titles sit one below), so the outline matches the page. Nothing changes visually: no style targets a heading's tag.

### Status dots, rings and the progress bar are named for assistive technology (workspaces-o9o.154)

- Symptom: the twin accessibility scan (workspaces-o9o.130) found 42 elements on 6 surfaces (/context, /lab/card-previews, /rigs/rig_alpha, /topology and two topology drill-downs) breaking axe's aria-prohibited-attr rule: an aria-label on a plain span or div, whose role cannot carry a name, so screen readers ignored it. They were the context ring, the activity dot on rig and topology nodes, and the progress card's bar.
- Now each names itself through a role that allows it: the dots, rings, glyphs, heatmap cells and the queue-count chip are images, and the progress bar is a progressbar with its value. Every other span or div that did the same (ten in all) is fixed too: the acceptance pill keeps its visible text as its name, and a specs leaf's extra detail is read as hidden text. No accessibility rule is turned off.

### No new hard-coded palette colours in the web UI (workspaces-o9o.164)

- A hard-coded Tailwind palette colour class (`text-red-600`, `bg-white`, `border-stone-100`, ...) is the same colour in light and dark, so it ignores the theme. The 565 in `packages/ui/src` today (classified on the o9o.164 bead) are recorded per file and class in `packages/ui/test/palette-class-baseline.json`.
- `palette-class-baseline.test.ts` fails on a palette class above that baseline, and on a baseline entry above today's count, so the baseline can only shrink. After removing palette classes, run `npx tsx test/palette-classes.ts --update` from `packages/ui`; it refuses a rise. No colour changed.

### The CLI checks its Node.js version and SQLite binding itself (workspaces-o9o.180)

- Symptom: npm 11 (bundled with Node.js 24 and 26) skips third-party install scripts on a global registry install, so `npm install -g @openrig/cli` no longer ran the CLI's postinstall check. On Node.js 20 or an odd-numbered release the CLI ran with no refusal, and a binding built for another Node crashed it with a raw stack.
- Now every `rig` command first checks the Node.js major, from the one list in `scripts/node-support.json` that the postinstall, `rig doctor` and `rig preflight` also read. An unsupported major is refused with exit 1 and names the supported versions; `rig doctor`, `--version` and `--help` still run after the message. The first run with each CLI version and Node.js version also loads the SQLite binding and opens a database in a child process, with the postinstall's own messages, and records the pass in `OPENRIG_HOME/cli-runtime-check.json`. That record is a 0600 file of the user's own, read and written as a credential file is (never through a link; a record that is a link, shared, another user's or oversized is ignored and the check runs again). Measured on Node 22: the first run takes about 30-50 ms, and a recorded run adds about 0.01 ms.
- `rig doctor` adds a `node_sqlite` row: the binding opens a database on this Node.
- No CLI module imports the SQLite binding at load time any more (`src/sqlite-binding.ts` loads it on first use), so the check runs before the binding does.
- Residual: with an `OPENRIG_HOME` that cannot be written, the first-run check repeats on every command (about 40 ms each).

### Node.js 26 is a supported version (workspaces-o9o.121)

- The engines range widens to `^22 || ^24 || ^26` (root and `@openrig/daemon`; `@openrig/cli` stays `>=22`), and the Node support policy — `check-abi.mjs` `SUPPORTED_MAJORS`, `node-support.ts` `SUPPORTED_NODE_MAJORS` (used by `rig doctor`/`rig preflight`), and `check-engines.test.mjs` `LTS_ENGINE` — now lists 22, 24 and 26. Jim's call (2026-11-18).
- Why it is safe: better-sqlite3 13 is Node-API (one platform prebuild, no ABI suffix, no native build at install), so Node 26 loads the same binary as 22/24; the full suite is green on Node 26 after workspaces-o9o.133 fixed the Node-26 proof-source watcher. The docs stating the supported range are updated; the frozen release notes are left as history.
- Residual (filed as a separate unit): npm 11 (bundled with Node 24 and 26) gates a registry package's install scripts by default, so `npm install -g @openrig/cli` skips the `check-abi.mjs` postinstall guard — the native binding still loads from the prebuild, but the Node-major check belongs in the CLI runtime, not only the postinstall.

### Every page of the web UI has one top-level heading (workspaces-o9o.157)

- Symptom: 25 pages had no level-one heading, so a screen reader had no page title to announce or jump to. The accessibility scan (workspaces-o9o.130) flagged 22 of them; its rule passes any page where it thinks a dialog is open, which hid the topology host and pod pages and `/context`.
- Now the shared workflow page header and every page whose own title was a second-level heading use a first-level one, with their section headings moved up one level so no level is skipped. The topology canvas pages, the legacy rig graph and the discovery placeholder, and the loading and error states of the agents, fleet and legacy package pages, carry a title for screen readers only. Nothing changes visually: no style targets a heading's tag, and captures of the changed pages in both themes are identical.

### A markdown document never adds a second h1 to its page (workspaces-o9o.171)

- Symptom: `/project/mission/<id>` rendered two h1 elements: the page title, and the steering document's own `# ...` heading.
- Every markdown document in the web UI is shown inside a page that has its own h1 title, so a document's headings now sit one level below it: `#` renders as h2, `##` as h3, and so on. Their size and test ids are unchanged. An h1 census of all 51 twin page routes, before and after, changes on exactly one route: the mission page goes from 2 h1s to 1, and no route loses its only h1.

### The test suites run on vitest 4 and vite 7 (workspaces-o9o.150)

- vitest 3.2.4 becomes 4.1.12 in every workspace, and the UI's vite 6.4.1 becomes 7.3.8. tinypool and vite-node leave the tree. The lock is written with npm 11, because npm 10 cannot resolve it, and kept in npm 10's form; CONTRIBUTING says how.
- The hc scratch tripwire still fails a run. vitest 4 prints an error thrown in a global teardown but exits 0, so a leaked private hc core root no longer failed daemon, cli or tui runs. The teardown now also sets the exit code.
- vitest 4 caps workers with `VITEST_MAX_WORKERS` and ignores `VITEST_MAX_FORKS`; `--maxWorkers` works on both versions.
- Tests changed with it: two tui tests run their entry with tsx instead of vite-node; proof-policy-reuse takes the real `readFileSync` from `vi.importActual` and resets its `fs` mock after each test; and mocks declared as `ReturnType<typeof vi.fn>` or `vi.spyOn` are typed by the slot they fill, which turned up a transport fake returning the wrong result shape (never reached by its rows; now the transport's own).

### The detail drawer adds no second banner landmark (workspaces-o9o.175)

- Symptom: the shared detail drawer's viewers (queue item, file, sub-spec) head their content with a `<header>`. Inside the drawer, which is a dialog over the page, that `<header>` was a second banner landmark: axe reported `landmark-banner-is-top-level`, `landmark-no-duplicate-banner` and `landmark-unique` on both drawers in both themes.
- Now the sheet's content sits in a `<section>`, so a header inside it heads the sheet and the page keeps one banner. The twin scan of both drawers, light and dark, no longer reports those three rules. With o9o.155 in the tree, it reports no `color-contrast` violation in either drawer.

### An accessibility scan of the web UI, and its first fixes (workspaces-o9o.130)

- New: `npm run twin:a11y` (in `packages/ui`) runs axe-core's default rules (none disabled) over every route of the UI twin and the dialogs it can open, in light and dark, and writes a report by rule and surface (`twin/README.md`). A test fails if a route is neither scanned nor listed as not scanned with a reason, and a page that crashes in the twin is a failed scan rather than a scan of the error screen. axe-core 4.14.1 is a dev dependency of `packages/ui`; `test/a11y-axe.test.tsx` checks it runs, as part of `npm test`.
- Fixed from the first scan: the audit history filters' verb select had no accessible name (critical) and its since/until fields were named only by a tooltip; four detail panes (files, a slice's docs, plugin and skill files) nested their own `main` landmark inside the app's.
- The dialogs scanned are every component that renders one, not only the Radix ones: the shared detail drawer (for a queue item and for a file) and the image lightbox are scanned too, and the dialogs the twin cannot open are listed with the reason. The drawer had no accessible name (serious): it is now named for what it shows. If Chrome does not start or answer within `--start-timeout-ms`, the scan exits and leaves neither Chrome nor its profile behind.
- Filed: the remaining 7 rules (workspaces-o9o.152 to .158) and the twin's /settings crash (workspaces-o9o.159). First scan: 104 scans, 24 clean, 12 rules, 299 elements; with the fixes: 26 clean, 7 rules, 287 elements.

### A seat can run in Claude Code's Code Mode: `code_mode` (workspaces-o9o.123)

- Symptom (measured on Claude Code 2.1.327, o9o.122): a session started in Code Mode resumes or forks only with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`; OpenRig's resume line without it printed "This session was started in Code Mode (experimental), which is off, so it can't be resumed" and exited 1, leaving the seat's pane at a shell. The first Code Mode launch in a Claude home also stops at a one-time "turn on Code Mode" picker.
- Now a Claude Code member may declare `code_mode: true`. It is stored on the node (migration 133, `nodes.code_mode`), like `remote_control` and `ask_in_modal`, and every launch of the seat sets the variable: fresh, resume, fork, restore (resume and fresh relaunch), the handover successor, and the resumability probe's throwaway resume. A seat that does not declare it launches byte-identically to before.
- The code_mode/own-home invariant holds at every mutation, not only the spec load (verify-sec2 round 2): `rig seat apply-spec` refuses enabling `code_mode` on a node with no `claude_config_dir` (apply-spec does not set the home — `rig seat set-claude-home` does), and `rig seat set-claude-home --clear` refuses to clear the home of a `code_mode` seat; both name `code_mode` and the way out (set a home, or `code_mode: false`).
- The no-follow write refuses a HARD link and a non-regular file too, not only a symbolic link (verify-sec2 round 2): it opens without `O_TRUNC` and with `O_NONBLOCK`, fstats the fd, and writes only a regular file with `nlink === 1` (then truncates) — so a hard link to another file, a device, and a reader-less FIFO (which used to block) are all refused.
- The launch (and the restore) records the picker's answer, `codeModeCaveatsAcceptedV1` and `codeModeAutoModeCaveatAcceptedV1` (both `true` in `.claude.json`), only in the seat's own Claude home (`claude_config_dir`), so `code_mode: true` without one is refused by the spec load. Measured: with either key alone the picker still showed; with both, OpenRig's generated launch started in Code Mode with no picker. It writes only keys that are absent (every other field kept), never through a symbolic link (lstat on the home and the file, and an O_NOFOLLOW write), and never into HOME/.claude.json or the daemon's selected home. A present answer that is not `true`, a link, or a state file that cannot be read is left as it is; the launch goes ahead and shows a warning naming the file (and key) on the launch, restore or handover result (verify-sec2's review).
- `code_mode: true` with `remote_control: true` on one member is refused by the spec load: Claude Code turns Code Mode off under Remote Control. `rig seat apply-spec` carries `code_mode` to an existing seat (with `remote_control` and `ask_in_modal`).
- Code Mode belongs to the conversation (verify-sec2's review, CoS ruling). Migration 133 also adds `sessions.code_mode`: each session records the mode it was launched in. Every launch that continues a conversation runs in that recorded mode, never the seat's current declaration: a restore (resume), a `rig up` resume, a handover fork, a re-adopted process and the resumability probe. A fresh launch, a resume's fresh fallback, and a fresh or rebuilt handover successor take the declaration. So `rig seat apply-spec` withdrawing `code_mode` no longer strands a live Code Mode conversation (its resume would exit 1), and declaring it never forces Code Mode onto an existing one. Measured earlier: a resume of a non-Code-Mode session with the variable said "Code Mode is on, but this session isn't using it ... New sessions use Code Mode".
- The resume line OpenRig shows (`rig ps` `resumeCommand`, a node's recovery guidance, the picker fallback) carries `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` for a Code Mode conversation. The first cut of this change set it only on the probe.

### The queue-handoff skill says what to do when a close's outcome is unknown (workspaces-o9o.166)

- Symptom: a seat whose `rig queue handoff`, `handoff-and-complete` or `update --state done` ended in a daemon error had no guidance. These verbs print "The command was not delivered." when the connection drops after the request was sent, even if the close had committed (only `queue create` marks that as an unknown outcome). In the 2026-08-05 incident, completed work was read as not done for about 5 hours.
- Now the shipped `queue-handoff` skill has a section, "When a closing write's outcome is unknown": never redo the work, wait for the daemon, re-read the item with `rig queue show --json`, retry the close once only while it is still open, and cite the receipt (`--evidence-ref` on `update`, `--note` on a handoff, where `--evidence-ref` belongs to the new item). `openrig-user` points at it from its handoff entry.
- A CLI test checks that every command in the section names a real subcommand with declared options.

### A test's private hc core no longer outlives a killed test worker (workspaces-o9o.163)

- Symptom: the two test helpers that start a private hc core (`packages/daemon/test/hc-private-core.ts` and `test/helpers/hc-private-core.ts`) stopped it only from `stop()`, in an `afterAll`. A worker that died first (SIGKILL, a stopped run, a timeout) left the core and its terminal programs running; a census on 2026-11-18 found such leftovers.
- Now both arm the owner-death reaper hc-scratch uses (o9o.90) before the core starts, and `stop()` disarms it only once no process carries the core's runtime dir. The reaper selects the core's processes by `XDG_RUNTIME_DIR=<root>/r`, and refuses a runtime dir outside the core's own fresh root, which could name other processes. The two helpers have different APIs, so they share the guard (`test/helpers/private-core-guard.ts`) rather than being merged.
- On a host without `/proc` or `ps -E` the guard arms nothing, as before.

### The daemon refuses an hc core that is not this instance's (workspaces-o9o.165)

- Symptom: the daemon joined whatever hc core answered at its socket, judged only on generation, version and the id it saw first. On Linux the socket is the runtime dir's (`XDG_RUNTIME_DIR/herdr-core/<session>.sock`), while a core's id and its registry of terminals are its state dir's (`<state dir>/herdr-core/<session>/core.json`). So a core started with another HOME or XDG_STATE_HOME in the same runtime dir answered at this instance's socket with another registry, and the daemon took it for its own. Measured with hc 0.1.18: the id stays the same across restarts of one state dir, and a core of another state dir at the same socket has another one.
- Now the daemon reads its own state dir's `core.json`. A core at its socket that answers with another id is refused (`core_not_this_instance`), and the daemon does not start, as for a refused version. A `core.json` that cannot be read as one also refuses. With no `core.json` (a state dir that has never held a core, such as a test harness's or the scenario scaffold's private core), the core is joined as before. When the file names an id, that id is pinned from the start rather than the first core that answers.
- `rig doctor`'s `hc_core` check reports the same refusal without a running daemon. It names both ids and the file.
- `core.json` is read the way a credential file is (verify-sec review). A link, even a dangling one, or anything but a regular file (a FIFO, a folder, a file over 64 KiB) cannot be read as one, so it refuses rather than counting as no file. Only a path that is not there counts as none. An unreadable file refuses before the daemon starts any core.
- A core that does not report its id (an older hc) cannot be verified. The daemon joins it, logging that (`core_identity_unverified`), only while no id has ever been known for this instance's core. Once one is known, from `core.json` or from the first hello that carried one on any handshake (the watch's probe, its stream, its re-read of a terminal, or a call's own), a core without an id is refused as `core_changed`, and `rig doctor` fails it (workspaces-87f).
- On macOS the socket lives in the state dir, so the core at it is always the state dir's own, and nothing changes there.

### Low-contrast text found by the accessibility scan is readable in both themes (workspaces-o9o.155)

- Symptom: the twin accessibility scan (workspaces-o9o.130) found 15 elements on 6 surfaces below WCAG AA, measured by axe in Chromium: the For You level control's header note (3.04:1 light, 1.93:1 dark) and its amber highlights (3.72:1 dark); the compaction policy form's fields and the audit history filters, browser-white with light text in dark (1.23:1, 1.07:1); the restore dialog's unselected policy option, a fixed white in dark (3.27:1); and the Open-in-terminal group labels (3.1:1 light, 4.45:1 dark).
- Now each uses the theme's colours (the inverse foreground, the warning ink, the surface and text tokens, the full muted colour), and the scan finds no color-contrast violation on those surfaces in either theme.

### The Settings page shows a setting the daemon does not report, instead of crashing (workspaces-o9o.159)

- Symptom: the web UI's Settings page crashed ("Cannot read properties of undefined (reading 'value')") when the daemon's `/api/config` answer lacked a key the page lists. The UI twin sent 3 of the 13 and crashed; a daemon of another version can omit a key too, and the daemon leaves `ui.terminal.max_live_terminals` unset.
- Now such a row says it was not reported by this daemon and names the `rig config get` command, with no Edit button; every other row renders as before. The settings response type now marks every key as optional, so code that reads a setting must handle a missing one; the other readers already did.
- The UI twin's `/api/config` sends every fixed key, typed, at the daemon's defaults, so its Settings page renders in full.

### The daemon runs on @hono/node-server 2; the terminal WebSocket uses its built-in support (workspaces-o9o.125)

- `@hono/node-server` 2.1.9 replaces 1.x in the daemon and its CLI mirror. `@hono/node-ws` is dropped: its last release, 1.3.1, accepts only node-server 1, and its README now says the package is deprecated in favour of node-server 2's own `upgradeWebSocket`. `ws` becomes a direct dependency, because the daemon now builds the WebSocketServer itself.
- Each listener's `serve()` gets its own `WebSocketServer`, from `createAppWithWebSocket`'s `listenerOptions` (`adapters/node-websocket.ts`). Closing one listener therefore leaves the others' upgrades working. With the web UI off, no listener answers an upgrade, as before.
- The browser boundary is still OpenRig's own Host and Origin check. 1.x refused `Host: LOCALHOST` with 400 before the app ran; 2.x passes it, and `localhost.`, to the boundary. The boundary compares names lowercased with one trailing dot removed, so it accepts both as `localhost` and records the decision. An unknown name stays refused in any case and with a trailing dot. 2.x also answers an upgrade whose Host it cannot turn into a URL (empty, malformed such as `a b`, or rejected by the URL standard such as `1.2.3.4.5`) with its own 400 or 500 before the app runs. So each listener's server sends such an upgrade through the app first, and the boundary refuses it 403 with its decision, as over plain HTTP. One measured residual: an IPv6 literal the URL standard rewrites (`[::ffff:127.0.0.1]`) is one the boundary accepts, so it is not diverted, and the adapter refuses it 400. No refusal is missed and nothing opens.
- The terminal WebSocket is unchanged for its clients. On a real listener it refuses an upgrade without the terminal token, or with a wrong one, when the daemon has one (beyond loopback, workspaces-o9o.78), opens with it, and opens tokenless on a loopback-only daemon. The boundary refuses an unknown Origin or Host first.
- The `serveStatic` advisory GHSA-rmxm-3fg6-px4f is fixed in 2.x; the daemon never used `serveStatic`. `@modelcontextprotocol/sdk` still resolves its own `@hono/node-server` 1.19.11, which its range (`^1.19.9 || ^2.0.5`) allows.

### Green text is readable on every light surface (workspaces-o9o.120)

- Symptom: green text (approved plan entries, running seats, success marks) used the brand green, 3.78:1 on the light page and 3.03:1 on the darkest light surface; measured 3.78:1 rendered in the install plan and the topology table.
- Now, by Jim's o9o.113 rule (text gets its own ink, fills keep the brand colour), green text uses `--success-ink`: on light a darker green that clears 4.5:1 on every surface (worst 4.88:1; rendered 6.09:1 on the page), on dark the brand green (7.88:1 or more). Green dots, rails and fills are unchanged.
- The other tones used as text already clear 4.5:1 on every surface of both themes (red/destructive at least 4.98:1, secondary 4.70:1, primary 4.94:1, amber through its own ink); tests now pin that, and a guard refuses a bare `text-success`.

### An install plan's no-op entries are readable (workspaces-o9o.119)

- Symptom: in the install plan table a `noop` entry's status was drawn at 50% of the muted ink: measured in a rendered browser, 2.16:1 on the light page and 2.94:1 on the dark one.
- Now it uses 90%: 4.86:1 (light) and 6.84:1 (dark), still a little dimmer than a deferred entry. The twin now renders the install flow up to its plan, with one entry of every policy status, so the plan table can be checked on screen.

### Text on green and red fills is readable in both themes (workspaces-o9o.117)

- Symptom: text on a solid success or destructive fill was below 4.5:1. Measured in a rendered browser on the package page: APPLIED 3.19:1 (light) and 1.80:1 (dark), FAILED 1.94:1 and 2.65:1, because those badges inherited the surface text; white on the success fill was 4.01:1 (light) and 2.23:1 (dark), and on the dark destructive fill 3.28:1.
- Now, as for amber (workspaces-o9o.115), each fill has its own text ink: `--on-success` (dark on both themes: 4.66:1 light, 8.40:1 dark) and `--on-tertiary` for the tertiary (= destructive) fill (white on light, 6.59:1; dark on dark, 5.70:1); `--destructive-foreground` follows it in dark. The install badges, the success and stop verbs, the destructive button, the rig card's hover action and the approval card's hover action use them. There is no info fill: the "info" tone is only ever a dot.

### The install stepper's steps not yet reached are readable (workspaces-o9o.118)

- Symptom: on the package install page the steps not yet reached (`[ 2 VALIDATE ]` to `[ 5 APPLY ]` at the start) were drawn at 30% of the muted ink: measured in a rendered browser, 1.55:1 on the light page and 1.82:1 on the dark one.
- Now they use 90% of it: 4.86:1 (light) and 6.84:1 (dark), still a little dimmer than a completed step, which also carries its ✓.

### The web UI keeps both a custom font size and a text colour on one element (workspaces-o9o.116)

- Symptom: `cn()` (tailwind-merge) did not know the theme's custom font sizes (`text-label-sm` and the 8 others in `tailwind.config`), so a custom size and a text colour in the same `cn()` call counted as one conflict and only the later one survived. Every table header lost its muted colour; the package install stepper's labels lost their 10px size and wrapped onto two lines; the bundle inspector's DIGEST and INTEGRITY lines and two install-plan cells lost theirs; a text field given a custom size lost its own text colour.
- Now `cn()` knows the 9 sizes: a custom size and a colour both stay, and two sizes give the later one, as for Tailwind's own sizes. A test keeps `cn()`'s list equal to the config's.
- Visible changes: table headers are in their muted header colour; the restore modal's plan-table headers keep 12px (they no longer add their own 9px; Jim, 2026-11-17) in that colour; the install stepper is 10px on one line; the rollback dialog's title takes its headline size's own line height.

### Text on an amber fill is readable (workspaces-o9o.115)

- Symptom: text set on the amber fill (`bg-warning`) was white or inherited: the "hold" verb button (white on amber when active, and on hover) at 2.05:1 on light and 1.68:1 on dark, and a package's "ROLLED BACK" install badge at 1.36:1 on dark.
- Now text on the amber fill uses `--on-warning` (`text-on-warning`), a near-black on both themes: 9.1:1 on light amber, 11.1:1 on dark. The fill keeps the brand amber (Jim, 2026-11-17).
- A test checks the token against the fill in both themes, and a guard fails if any solid amber fill carries white text again.
- The UI twin has a package page (`/packages/pkg_relay`) with applied, rolled-back and failed installs.

### Amber text is readable on the light theme (workspaces-o9o.113)

- Symptom: amber text used the brand amber (`--warning`, hsl(40 90% 50%)), which measures 2.05:1 on white, below WCAG AA's 4.5:1 at any size. That covered the "partial" status badge, the restore modal's "will fail" note and stale/unverified token tones, the launcher's notes, and alert and inline warning text: 22 uses in 11 files. In the dark theme, the rig page's status control was a hard-coded white box, so its badge read 1.68:1.
- Now amber text uses its own ink, `--warning-ink` (`text-warning-ink`): hsl(40 90% 27%) on light, which clears 4.5:1 on every light surface (worst 4.54:1, on surface-container-highest), and the brand amber on dark (10.4:1). Borders and fills keep the brand amber (Jim, 2026-11-17). The status control takes the theme's surface colour in every state.
- A test reads the tokens from `globals.css` and fails if the ink drops below 4.5:1 on any surface of either theme, and a guard fails if any source file uses `text-warning` as a text colour again.

### A rig page says when its status cannot be read, and offers a retry (workspaces-o9o.114)

- Symptom: when `GET /api/rigs/:id/status` failed (a 404 or 500), or answered something that is not a rig status, the rig page's status control said "Loading rig status…" for good, so a failure read as a slow load.
- Now it says `Rig status unavailable — <reason>` (the HTTP status, or "the daemon's answer is not a rig status") beside a Retry button that asks again. Retry is keyboard-reachable and reads "Retrying…" while it asks. The 10 s poll keeps asking too, so a status that comes back replaces the message on its own. A request still in flight shows "Loading rig status…" as before.
- The message uses the theme's surface and text colours (12.8:1 on light, 14.2:1 on dark).

### The web UI's restore modal shows a seat's plan warning (workspaces-o9o.112)

- Symptom: a restore plan node can carry `warning`, which restore reports for that seat while still starting it (today: its leases could not be read, so they were not judged; workspaces-o9o.111). `rig up --plan` prints it under the seat, but the web UI's restore modal showed only the seat's prompt or reason and dropped it.
- Now the modal's Prompt / note cell shows it under that seat's prompt or reason, as `warning: <text>`, and nowhere else. The text is in the primary text colour (about 11.6:1 on the light theme's white, 14.4:1 on dark); the warning amber, about 2:1 at that size, only marks it as a left rule.
- The UI twin (`npm run twin:build`) answers `/api/hosts`, so its rig pages no longer stay at "Resolving selected host…" and the dashboard no longer shows "host registry unreadable: HTTP 404". It also has a rig status for acme-build and acme-comms, and a restore plan for acme-comms whose fresh seat carries this warning.

### Seats are refused a kill that is not by PID (workspaces-o9o.108)

- Symptom: on 2026-11-17 at 17:28:56Z a seat ran `pkill -f 'unittest discover -s Tests/ScriptTests'` to stop its own run and stopped four other seats' runs. Every seat on a host runs as the same user, so a kill chosen by name, pattern or process group reaches the other seats too. `~/.agents/scripts/bash-guard` refuses `pkill -f`, but it is not wired into any seat (measured on Sparky: no `PreToolUse` entry in `~/.claude/settings.json`, no `~/.local/bin/bash-guard`).
- Now `rig-body-guard`, the guard every managed Claude seat (its `PreToolUse` Bash hook) and every Pi seat (the pi-runner's `tool_call` extension) already runs, refuses `pkill -f`/`--full`; `pkill` with a name pattern or an owner, group or session selector; `killall`; `kill` of a negative pid, `-1` or `0`; and `kill` of what `pgrep` or `pidof` selects (`kill $(pgrep -f x)`, `` kill `pidof node` ``, `pgrep -f x | xargs kill`). The reading is bash-guard's, ported, and rides the same traversal as the `rig send` rule: quoting, `$'...'`, a name in a variable, wrappers (`sudo`, `env`, `nohup`, `timeout`, `nice`, `command`, `exec`, `xargs`, `find -exec`, `docker exec`), `sh -c`, `su -c`, `eval`, `ssh`, `watch`, `script -c` and a here-document fed to a shell. An unparseable command that names `pkill` or `killall`, or a group-shaped `kill`, is refused too.
- Still allowed: `kill <pid>` (any signal), `kill %job`, `kill -l`, `pkill -F <pidfile>`, `pkill -P <pid>` or `-P $$`, `pgrep` on its own, help and listing, and any command that only mentions a kill (echo, grep, a commit message). The refusal says to find the pid with `pgrep -af '<the exact path or command line>'`, confirm it is yours (its command line or `readlink /proc/<pid>/cwd`), then `kill <pid>`.
- A `kill` target that is a variable assigned in the same command reads as its value, including inside `sh -c` and `eval` bodies: `pids=$(pgrep -f x); kill $pids` and `pids=$(pidof node); kill $pids` are refused as kills by pattern, and `pid=-1; kill -9 "$pid"`, `pid=-4242; kill "$pid"` and `pid=0; kill "$pid"` as kills of a group. A variable the command does not assign (`kill $pid`) stays allowed.
- Residual (declined): a pid carried in from an earlier command or a file, a loop variable (`for p in $(pgrep -f x); do kill $p; done`), and an alias or shell function that hides `pkill` or `kill` are not traced and are allowed. A runner the guard does not model whose own subcommand is `kill` is read as a kill, so `docker kill 0` and `npm run kill -- -1` are refused.
- Known over-refusal (accepted, fail closed): assignments in one command are judged without their order, so `kill "$pid"; pid=0` with an inherited pid, a variable reassigned from a refused value to a safe one before the kill, and a later `pgrep` assignment are refused. Kill by the PID itself instead.

### `rig up --plan` shows the warning apply gives when a seat's leases cannot be read (workspaces-o9o.111)

- Symptom: when a seat that `rig up --existing` would start fresh had a lease file that could not be read, apply warned (`Node <seat>: its leases were not judged: …`) and started the seat, but `--plan` said nothing about it.
- Now the plan carries the same warning on that seat (`warning` on the plan node, from every route that plans a restore), and `rig up --plan` prints it under the seat. Nothing else in the plan changes.

### `npm test` runs the web UI suite too (workspaces-o9o.107)

- Symptom: `packages/ui`'s 203 test files ran in no local gate and no release run. `npm test` (`test:workspaces`) named only daemon, cli and tui, and `scripts/gate-tiers.mjs` used the same three.
- Cause: upstream keeps the UI suite out of `npm test` because its pull-request CI runs it as `package-tests (ui)`. This fork merges and releases locally without that CI, so nothing ran it.
- Now `test:workspaces` includes `packages/ui`, gate-tiers' tier 2 selects UI tests and tier 3 runs them, and the test-listen loopback census covers the UI test tree. `npm run test:ui` still runs the UI suite alone. `scripts/test-workspaces.test.mjs` keeps every package with a test script in `test:workspaces`, and gate-tiers' list the same.
- Measured at release-6 578992143 before the change: the UI suite passes, 203 files and 1766 tests.

### A seat handover is refused while the seat's work holds a lease or still runs (workspaces-o9o.93)

- Symptom: `rig seat handover` (and `rig handover`) with the fresh, fork or rebuild source launches the successor into the retiring occupant's own pane, which ends the live occupant, but it never ran the checks `rig seat launch --fresh --stop` runs first. So a lease the seat's work held (a UI test host, say) did not stop it, and a build the agent was running was ended with it.
- Now those handovers run the same checks before anything is captured or stopped, with the seat's own `relaunch_checks` settings: a lease that is held, or a process the agent runs beyond its MCP servers, language servers, caffeinate and the seat's `ignore_children`, refuses the handover (`relaunch_check_held`, naming the holder or the process). `--despite lease` and `--despite children` hand over anyway; the handover's `--reason` is recorded. A check that cannot be read warns and never refuses. `--dry-run` shows what the handover would be refused for.
- A `discovered:<id>` handover adopts a successor the operator already made and stops nothing, so it is not judged.

### A daemon that listens beyond loopback requires its terminal token (workspaces-o9o.78)

- **Breaking for cross-host http entries. Provision before upgrading.** Decision (Jim, 2026-11-17): "Token when non-loopback". Terminal-class routes (attach, type into a seat, read its screen, its transcripts and `/api/ask`) now require the daemon's terminal token whenever it listens beyond loopback, the tailnet included. Before, a default install (loopback plus the tailnet) took no token, so any tailnet peer could use them. A daemon that listens on loopback only stays tokenless.
- The token is `OPENRIG_TERMINAL_BEARER_TOKEN` when set; else `<OPENRIG_HOME>/terminal-token`, which the daemon makes at start when absent (owner-only). The rig CLI, the TUI and `rig mcp serve` on the same host already send it.
- **Changed for public-bind daemons:** the operator token (`OPENRIG_AUTH_BEARER_TOKEN`) no longer stands in for the terminal token. A daemon on an explicit LAN or `0.0.0.0` bind used to take the operator token on terminal routes; it now takes the token file like any bind beyond loopback. Its own host's CLI follows automatically; a remote peer that sent the operator token on terminal routes takes the provisioning step below. The terminal token never authorises an operator (mission-control) route.
- An explicit IPv4-mapped loopback bind (`::ffff:127.0.0.1`) is loopback for every bind check: it starts with no operator token and stays tokenless.
- **What another host needs:** copy the daemon host's `<OPENRIG_HOME>/terminal-token` to the calling host (owner-only), and set `bearer_file: <path to the copy>` on that daemon's entry in the caller's `hosts.yaml`. Without it, `rig send --host`, `rig walk` to a remote seat, `rig doctor --host` and the daemons' message pump get a 401, which names this step. ssh hosts need nothing.
- The web UI gets the token only when opened on the daemon's own machine (at `/`, `/index.html` or any deep link). Opened from another device, its terminal features (attach, send, transcripts) answer 401.
- A listener that comes up beyond loopback with no token stops the daemon, rather than serving those routes openly.

### OpenRig's Codex hook block keeps Codex's plugin tables and a person's own hooks (workspaces-o9o.88)

- Symptom: measured on Codex 0.166.0, `codex plugin add` appended its `[marketplaces.*]` and `[plugins."<plugin>@<market>"]` tables inside OpenRig's managed block in `CODEX_HOME/config.toml` (between `# BEGIN/END OPENRIG MANAGED ACTIVITY HOOKS`) when the block was last in the file. OpenRig's next hook write, or turning its hooks off, replaced the whole block and deleted the plugin's registration.
- Now the block owns only OpenRig's own four hook stanzas: the `[[hooks.<event>]]` groups whose command runs exactly the relay path OpenRig wrote (the current one, or the one it recorded under `$OPENRIG_HOME/state/codex-activity-hooks/relay-path`), never any script that only shares the name `activity-relay.cjs`. Everything else between the sentinels is kept in its order: what came before OpenRig's stanzas moves above the block, what came after moves below it. Turning the hooks off leaves it in place. A header counts only at the top level of the file, so a header-looking line inside a multiline string (an MCP server's `args`, say) stays part of its string.
- A block written by a daemon older than the record (no record yet) is read by the one relay path shape OpenRig has ever written, `.../daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs` (an installed CLI's `@openrig/cli/daemon/`, or a checkout's `packages/daemon/`). So a changed relay path replaces OpenRig's hooks instead of adding a second set, and a person's own group anywhere in the block, with any other path, is kept. A record that exists but cannot be read is unknown: the shape is not used, and the older stanzas are kept rather than claimed.
- Residual: the block is still found by its sentinel text, so that text inside a TOML string would be taken for the block. Codex does not write it there.

### The running install's own bundled specs are trusted inside Homebrew's git checkout (workspaces-o9o.91)

- Symptom: on stu, `rig doctor` failed `/opt/homebrew/lib/node_modules/@openrig/cli/daemon/specs` as "inside the /opt/homebrew git work tree". Measured on a fake Homebrew-style prefix: with a `.git` at the prefix, the spec-source judge refused the install's own kernel spec, both recording and reading it back (`spec_untrusted`); without the `.git`, the same install passed. The kernel boot records that bundled spec as the kernel's source, so a fresh relaunch of a kernel seat from it (`rig seat launch --fresh`, a `--fresh` restore), `rig seat set-mcp` and `rig spec-source set` were refused (`startup_source_untrusted`). First launches and `--startup-from stored` replays were not judged, which is why rigs still started.
- Now a git work tree or `.workspaces` directory that encloses the running install's daemon folder does not count against a spec inside that folder. The daemon runs code from that folder, so whatever could change its specs could change the code it runs. The folder is matched by identity (dev:ino; a link elsewhere that leads into the install is not the install), a git work tree inside it still counts, and every other rule stays: owned by you or root, nothing writable by group or others, not in a temporary directory, not in a seat's folder. Only this one location rule is waived.
- `rig doctor`'s spec-folder row judges the running install the same way, and its fix line now matches the kind of finding: a git work tree or temporary-directory finding says to move the folder or record a reviewed copy, never `chmod` or `chown`; a mode finding keeps `chmod go-w`.
- Residual: an install owned by another user, or one that is group-writable, is still refused by the ownership or mode rule. That would be Linuxbrew's own user, say, or an older Homebrew under a group-writable `/usr/local`. Whether any host installs OpenRig that way has not been measured.
- The waiver applies only to a path with no symbolic link in it, so a path typed through a link (a checkout's link to the install's package folder, or an `npm link` install) is judged without it; name the install by its real path. lstat follows every component but the last, so a link at or above the daemon folder would otherwise have reached the install's own identity and ended the check early (found in verify-sec's review).
- Residual, declined by design: a bind mount of the install into a git checkout carries the install's identity without a link. Making one needs mount privileges, which a seat does not have; an unprivileged user-namespace mount was refused on Sparky.

### The seats' `git` shim refuses a worktree outside `.rig-worktrees` instead of moving it there (workspaces-o9o.102)

- Symptom: `git worktree add <path>` from a seat whose `git` is the rig-bin shim, with `<path>` outside `<repo>/.rig-worktrees`, created the tree at `<repo>/.rig-worktrees/<name>`, printed nothing and exited 0. A caller that then used the path it asked for failed later, after its own side effects: `openrig-deploy` would push and then find no build tree (o9o.101), and test fixtures failed far from the cause (o9o.77). Measured at release-6 `8edc194e7`.
- Now such a call is refused: exit 128, nothing created, git not run, and one line on stderr: `openrig git shim: refusing worktree path <path>: seat worktrees go in <repo>/.rig-worktrees/<name>`. The path and the folder are quoted with bash's `%q`, so a newline or a control character stays on the one line. There is no bypass.
- A call the shim cannot judge is refused too (exit 128, git not run), where it used to pass through with a "worktree path not checked" notice: an option of `worktree add` the shim does not know, since git reads a unique prefix of a long option as that option (`--det` is `--detach`) and a cluster such as `-fd` may hide one (`openrig git shim: refusing worktree add with option <word>: spell the option in full`); an unknown global option before `worktree add` (the same line); `--git-dir`, `--work-tree` or `--bare` before it, and `GIT_DIR` or `GIT_WORK_TREE` in the environment, which move the repository (`... : it moves the repository; run worktree add without it`). The shim does not see `core.worktree` set in a config file or passed with `-c`.
- A symlink under `.rig-worktrees` that is dangling or points at a file is outside: a path through it is refused (git follows a dangling one and makes the tree at its target). A symlink to a directory is judged by where it leads, as before.
- A relative path from a folder whose physical path ends in a newline is judged against that folder; it used to lose the newline and refuse an inside path.
- Unchanged: a path inside `.rig-worktrees` (judged on the physical path, so `..` and symlinks out of it are outside), every option the shim knows, and every git call that is not `worktree add`.
- The shim's sha256 changes, so every installed `rig-bin/git` is rewritten at the next daemon start. The deploy script's own half (run git without the seat shim, add the build tree before the push) is workspaces-o9o.103.

### A plain permission prompt is cleared by its own tool's end (workspaces-o9o.37)

- Symptom: a plain permission prompt (a seat not in bypass mode asking to run a tool) names no tool, so the daemon cleared it with any tool end stamped more than 2 s after it. An end of an earlier call that was relayed late could clear a prompt still waiting for its answer.
- Now Claude seats relay `PermissionRequest` for every tool (synchronously; it names the tool), and the prompt is cleared only by an end of that same tool, with no time window. `question-wait` (the hook that answers a question with its recommended option) stays on `AskUserQuestion`; the every-tool hook group runs the relay only and never answers a prompt.
- A Claude seat picks this up at its next launch. Until then it keeps the 2 s rule. Seats in bypass mode (`builtin:yolo`) see no plain permission prompts, so nothing changes for them.

### `agents-release:` agent refs name a persona of the deployed agents release on any host (workspaces-o9o.53)

- Symptom: a spec that names a persona of the user's deployed agents release had to spell the home folder (`path:/Users/<user>/.agents-release/current/agents/rsi-steward`), so the kernel's improve pod worked on one Mac and nowhere else. `shipped:` cannot express it (that is the running OpenRig install, not the user's release), and `local:` cannot either, because `rig-here` boots the kernel from a generated copy of its spec outside the release.
- New scheme `agents-release:<relative>`, for a member's `agent_ref` and an AgentSpec import, relative to `<home>/.agents-release/current` (the daemon's own home): `agents-release:agents/rsi-steward`. The shape rule is `shipped:`'s: relative, and no `..` that climbs out.
- Confined like `shipped:`, by the same function (`confineUnderRoot`, now shared): the target as written and as resolved must lie inside the release, and so must the persona's own `local:` imports. Because the release lives in the user's home and is not trusted by identity, the persona folder must also pass the rule spec and MCP files already use: owned by you or root, no group- or other-writable folder on the way, and not inside a git checkout, a `.workspaces` folder or a temp folder. A deployed release (a read-only export) passes; `current` pointed into a checkout is refused.
- Recorded through `current`, so a restore or a fresh launch follows `current` to the next release, and a fresh launch refreshes the seat's recorded persona version and hash as it does for `path:` and `shipped:`.
- A GitHub bundle refuses an `agents-release:` ref as it refuses `shipped:` ("GitHub bundles take local: or path: refs; agents-release: is not allowed"). The web UI names such a persona after its folder and never matches it to a library entry by name.
- Deploy order: a spec using `agents-release:` must not reach a host before that host runs a fork build with this change.

### A Codex seat's message gate reads its current session's rollout (workspaces-o9o.87)

- Symptom: after a Codex seat was relaunched fresh, and before its new session's thread was known, the seat's message gate read the previous session's rollout. A message the seat had received read as not received, so the message pump would deliver it again.
- Cause: the gate found a Codex seat's rollout by the newest session row that had a resume token, which is the previous session's while the current one has none yet.
- Now one lookup, used by both the gate and the running-tool read (workspaces-o9o.31), takes only the seat's current session row. With no token yet there is no rollout from it, and the gate reads the file the seat's current Codex process declared at its start (the gate's existing fallback).
- Census of every lookup of a resume token by seat: this was the only one that fell back to an earlier session. The pda binding lookups keep "the most recent session that has a token" on purpose, because that is the row a restore resumes from.

### An explicit `--hand-over-since` wins over the seat's handover file (workspaces-o9o.94)

- Symptom: `rig seat launch --hand-over-since <time>` was ignored when the seat's folder held an older `HANDOVER*.md`. The successor's hand-over started at the file's time, not the operator's (seen on release 5 on stu).
- Cause: the daemon took the earliest of three times (the launch, the handover file, `--hand-over-since`), so an explicit time later than the file always lost.
- Now an explicit `--hand-over-since` is used as given. The handover file's time and the launch time are only the default, and the earlier of those two still wins when no time is given.
- The launch result carries `handoverFileWrittenAt` beside `handoverFile`, and the CLI says which since-time it used; when an older handover file was passed over, it names the file and its time and says it was not used.
- A fresh launch that fails after the old occupant was stopped has already handed its messages over. Its error output now prints the same since-time line, and names the handover file it did not use, beside the error.
- No stub scenario covers this. No scenario step runs `rig seat launch` (the runner's restart verb restarts the daemon, `daemon: {op: restart}`, and the launch-failure scenarios of workspaces-o9o.29 expect `rig up` to fail), and the stub agent cannot consume a message (test-layers.md, "Consuming a message"). `relaunch-message-race.test.ts` stands in: it runs the real `launchFresh` with the real MessageStore, MessagePump and PumpHandOff.

### The running tool stays visible at every width, and the agent detail's two lines name the same start (workspaces-o9o.32)

- Symptom: at 120 columns the seat table's NOW cell cut a long tool name and lost its age and the `?` that marks an unconfirmed call (`⚙ WebSearc…`); at 84 and 100 columns the table has no NOW column, so the running tool showed only in the agent detail.
- Now, decided by Jim: a table with no NOW column shows the running tool in STATE (12 cells wide there, in place of the state word the seat's mark already gives). Wherever a tool cell is short, one rule applies: the space after `⚙` goes first, then the tool's name shortens; the age, the `?` and `+N` never do (`⚙WebS… 18m?`). This applies in the rig table and in the instance table's narrower layouts.
- Symptom: the TUI's agent detail showed a running tool's start in the TUI's time zone (`since 2031-03-04 08:05:41 PST`) right above the daemon's posture line, which is UTC (`(since 16:05Z)`), so the same instant read as two different times.
- Now the tool line also gives the start in the posture line's own UTC form: `since 2031-03-04 08:05:41 PST (16:05Z)`, with the date added once the start is on an earlier UTC day (`(03-04 16:05Z)`). The posture line stays the daemon's text, word for word.

### A rig's culture_file may name a file in the running OpenRig install (`shipped:`) (workspaces-o9o.52)

- Symptom: the kernel rig spec reached its culture through a symlink to an install path (`/opt/homebrew/...` on a Mac, `~/.local/...` on Linux), so each host needed its own copy of the spec. `culture_file` took only a path relative to the rig root, and `shipped:...` was read as a folder named `shipped:` there.
- Now `culture_file: shipped:<relative>` (for example `shipped:rigs/launch/kernel/culture/CULTURE.md`) names a file in the running install's own specs folder, whatever its prefix, so one spec serves every host. It is confined to that folder (no `..` and no symlink out), its content goes through the guarded culture reader at `rig add` and at every delivery, and it is recorded under the install so an upgraded or moved install is followed. `rig up`, `rig add --culture` and preflight take it, and a bundle keeps it as a reference and vendors nothing for it. A plain culture_file works as before.

### `rig seat launch` and `rig seat continue` show what the launch pane said (workspaces-o9o.35)

- After o9o.3, a failed launch's pane tail reached `rig up` and restore output but not `rig seat launch --fresh` or `rig seat continue`. Both now print `pane: <last lines>` after the error, and their `--json` carries `paneTail`. The fresh start an operator accepts at `rig up` or `rig start` prints it too (`<seat> pane: ...`).
- The tail stays transient, as in o9o.3: it rides the response only, already redacted by the shared redaction list, and no stored row gains it.

### A shell's send over ssh is labelled with the shell's own name and host, not the far host's operator (workspaces-o9o.34)

- Symptom: `rig send --host <ssh host>` from a shell (not a seat) reached the far seat as `From: <the FAR host's operator_seat_name>`. The ssh transport runs `rig send` again on the far host, and that CLI, finding no seat identity, used its own host's operator name. Measured on two real daemons with an ssh stand-in.
- Now the relay sets `OPENRIG_ORIGIN_HOST_ID` (this host's own id) and `OPENRIG_ORIGIN_SHELL_LABEL` (the shell's own `workspace.operator_seat_name`, when set) on the far command line. The far `rig send` labels the envelope with that label and states the origin to its daemon, as the http transport does. The far seat then sees `From: <label> (a shell on <host>)` and that no rig address answers a shell, as with http (workspaces-o9o.16).
- Unchanged: a seat's send over ssh (it carries its seat identity), raw sends, and http hosts. A far host on an older release ignores the two variables and labels as before.

### `rig up` shows the seats' pane tails when every seat needs attention (workspaces-o9o.89)

- Symptom: when every seat of a pod rig stopped at an attention gate (a trust prompt, for example), `rig up` answered 409 with the attention nodes but without the seats' last pane lines, while a failed launch (workspaces-o9o.3) carried them. The operator saw that a seat was waiting, not what its pane said.
- Now the all-attention outcome carries `paneTails` (`{logicalId, paneTail}[]`, redacted with the shared list) beside `attentionNodes`, one per seat with a tail, a seat that failed beside the waiting ones included, and the bootstrap's `import_rig` stage detail returns them in the 409 body. `rig up` prints each as `<logicalId> pane: <tail>` after the three-part error, as it already did for instantiate_error.
- Transient, as in workspaces-o9o.3: the tails ride the response only. They are never put in the stage `message`, `attentionNodes`, `errors` or any stored row; a test scans every table for the tail after the run.

### `rig walk` confirms a piece by its raw text, not by how it redacts (workspaces-o9o.82)

- Symptom: since the generation record is served redacted (workspaces-o9o.60), `rig walk` accepted a record whose text equalled the piece once redacted. A different message holding a different secret redacts to the same text, so it could confirm, and close the turn of, a piece that was never consumed.
- Now each suffix read sends `pieceSha256`, the sha256 of the piece's canonical text. The daemon hashes each user message's raw text and marks the one that matches with `"openrigPieceMatch": true`; it removes any such field the record already carried, and it never serves a digest. When the daemon answers `pieceMatching: true`, walk counts only a marked record as the piece. An older daemon does not answer that, so walk keeps the text rule there.
- Not a served digest: since workspaces-o9o.48 a short UPPER_SNAKE value (`DB_PASSWORD=hunter2`) is redacted, and a raw digest served next to the rest of the message would let anyone hash guesses offline until one matched. The match runs on the daemon, one yes or no per authenticated request, for a whole message the caller must already know.
- The piece is the first matching user message after walk's snapshot, and only that message's own turn can close it. A later message with the same text (the daemon marks it too) closing its turn does not close the piece's.
- Known limit: the daemon marks every message whose raw text matches, so a caller learns how many times its own message was sent within the window. It already knows the whole message.

### A Codex seat's status names the tool it is running (workspaces-o9o.31)

- Symptom: while a Codex seat ran a tool, `rig ps` and the `rig send` answer said only `busy: turn running, last hook UserPromptSubmit …`, where a Claude seat says `busy: running Bash for 3 min (since 16:05Z)` (workspaces-o9o.4).
- Cause: Codex relays no tool hook (its OpenRig hooks are SessionStart, UserPromptSubmit, Stop, PostCompact and PermissionRequest), so the daemon had no open call to name.
- Now the daemon reads the end (256 KiB) of a Codex seat's rollout, the current thread's file it already finds by the seat's resume token, and takes the calls of the current turn that have no output yet. The line is the same as for Claude: `busy: running exec for 12 s (since 16:05Z)`, with `+N more` for parallel calls. The tool shows under Codex's own name for it (`exec`); its command is never shown.
- The rollout shape is measured (structure only) on this host's Codex 0.137 to 0.158 rollouts and one 0.166.0 turn: a call is a `custom_tool_call` with a `call_id`, closed by a `custom_tool_call_output` with the same `call_id`, inside `task_started` … `task_complete`. The Responses API spelling (`function_call`, `function_call_output`) counts the same. That the call is written when it starts is argued from 0.158 rollouts, where a call's record comes before its output by the run time; on 0.166.0 it is not measured.
- A call older than the window, or a rollout the daemon cannot read, shows today's `turn running` line, never a wrong tool.

### A 401 names the token its route checks (workspaces-o9o.85)

- Symptom: a route that checks the daemon's terminal token (sending to a seat, reading its screen, running a shell, transport, messages, compaction) answered a bad or missing token with "Mission Control auth failed" and told the caller to set `OPENRIG_AUTH_BEARER_TOKEN`, the operator token, which that route does not check.
- Now each route states which token it checks, and its 401 names that one. Terminal routes say "Terminal auth failed" and point to the terminal token the daemon was started with (`OPENRIG_TERMINAL_BEARER_TOKEN`; the rig CLI sends that, or the contents of `<OPENRIG_HOME>/terminal-token`). Mission Control, hosts, rig mode and spec-source routes keep the operator wording. The check itself is unchanged: copy only.

### Internal changes with no change in behaviour (workspaces-o9o.58, workspaces-o9o.69, workspaces-o9o.83)

- o9o.58: two code comments about accepted residuals (o9o.25's plugin-copy prune, o9o.44's lab migration) now say the answer was OpenRig's 15-minute auto-answer under Jim's 2026-11-08 rule, not a choice Jim made live.
- o9o.69: transcript storage and rotation reach the filesystem through a `TranscriptFiles` port (hexagonal boundary), with the same modes, redaction and atomic replace as before; a store or rotation built without the port is refused instead of silently doing nothing.
- o9o.83: the change-based test selection (`scripts/gate-tiers.mjs`, tier 2) also picks census tests that scan source for a method call the diff newly adds, including the ones that parse source as an AST, and treats a changed `.test.mjs` or `.test.js` as a test.

### Restore packets name the redaction list they were written with: `openrig-v1` (workspaces-o9o.51)

- Restore packets have been redacted with the widened list since workspaces-o9o.28, but their `restore-summary.json` still said `redaction_policy_id: "openrig-v0"`. The writer now records `openrig-v1`.
- Compatibility: a validator from before release 5 accepts only `velocity-v1` and `openrig-v0`, so it rejects a packet this writer makes. This change ships only once release 5 is live on every host. Packets that say `openrig-v0` still validate.

### `rig doctor` checks a host before its first launch (workspaces-o9o.11)

- Symptom: Sparky's first launch of a team failed four ways that no check reported beforehand: an oh-my-zsh "update? [Y/n]" question in the login shell read the typed launch as its answer; Pi was on the daemon's PATH but not on the seat's; `pi.operator_login_dir` was unset, so Pi refused for lack of a credential; and a spec folder was writable by group, so the spec source was refused.
- Now `rig doctor` has host rows. `seat_shell` starts one probe terminal shaped like a seat's (the login shell and environment a seat gets, the daemon's metadata-probe door), types a short command the way a launch does, and fails if it has not run within 10 s, quoting the terminal's last lines with secrets redacted. `seat_runtime_<runtime>` resolves each runtime's program the way its runner does (first executable, real path, through a mise shim) on that shell's PATH and on the daemon's, through the one runtime probe that spec preflight's Pi notice now uses too, and runs its `--version`: missing in the seat fails when `--spec` has such seats and warns otherwise; two different copies warn; an alias or function the shell runs counts; a lookup that fails is `skipped`, never "not installed". The probe's result is framed by a per-run nonce and read only between its markers, and the script calls its utilities through `command`, so login-profile output and functions cannot change it. `spec_source_folders` judges every trusted spec folder by the rule a launch applies (owned by you or root, nothing writable by group or others). `pi_operator_login`, `inotify_headroom` (Linux; counted with readlink and fdinfo, never by opening an fd), `git_info_exclude` (a warning, for hosts still on release 3) and `remote_hosts` (it points at `rig host doctor <id>`; it probes nothing) are read locally.
- The shell check runs the login profile once, as any seat launch does, and says so; `--no-seat-shell` skips it. The probe terminal is always removed. Doctor changes nothing: each problem row names the command that fixes it. `rig setup`'s checks are unchanged and start no probe shell.
- The daemon answers the shell, runtime and spec-folder rows at `POST /api/doctor/host`. Because it runs a login shell, the route sits behind the terminal guard, like every route that acts on a terminal; the CLI sends the terminal token (`OPENRIG_TERMINAL_BEARER_TOKEN`, or `<OPENRIG_HOME>/terminal-token`), and a refusal (401) is a failure that says so. A daemon that cannot be reached, or an older one without the route, makes those rows read `skipped`, never `pass`. An inotify count with an unreadable entry for a live process reads `skipped` (unknown), never a pass.

### A seat's plugin copy drops the files its source dropped (workspaces-o9o.25)

- Symptom: a seat's copy of a plugin (`.claude/plugins/<id>`, `.codex/plugins/<id>`) kept every file the plugin's source no longer has, so a removed helper lingered in seat folders even after o9o.17 made the source copy exact.
- Now projection removes such a file, narrowly, because a delete in a seat folder cannot be undone: only a file OpenRig's projection manifest (`projection_manifest`) records writing there, only while it still holds exactly the bytes OpenRig wrote (an operator's edit is kept, and a warning names it), and never through a link (every folder below the seat folder must be a real directory and the file a regular file). Files OpenRig never wrote are never touched.
- Seats can share a working folder, and so a plugin copy: each seat's projection now records which files it projects (a new table, `plugin_copy_claims`, migration 132), and a file is removed only by a seat that projected it before and no longer does, and only when no other seat still projects it. A file stays while any seat sharing the folder still wants it (verify-sec review). A projection's copy, its claims, the check and the delete run as one unit under the database's write lock, so another projection (in this daemon or another process using the same database) cannot claim between the check and the delete; the claims are checked again right before each delete, and a seat's removal drops only its own claim. A claim left by a seat that was removed only keeps files, never deletes one.
- Every plugin file a projection writes or confirms is recorded, so a seat copy made before this change is adopted at its next projection; a file that was already stale before then has no claim and stays.

### The plugin refresh replaces the whole tree, so a full disk cannot leave a mixed copy (workspaces-o9o.55)

- Symptom: the daemon-start refresh of `OPENRIG_HOME/plugins/openrig-core` replaced it file by file. Each file was atomic, the tree was not: a full disk (ENOSPC) partway through left the copy mixed, some files new, some old, files the package dropped still present, for that whole boot. The same failure also skipped the global skill seed refreshes, which shared its try block.
- Now the package is copied into a private staging folder beside the copy, verified, and swapped in with two renames; the old tree is then removed. A failure before the swap leaves the installed copy exactly as it was; a failed swap puts the old copy back; staging and old folders a crash left are removed at the next start; a copy that already matches is not rewritten. Nothing is written or removed through a link: a link inside the old copy is removed, never followed.
- A failed refresh is reported and no longer skips the global seed refreshes.
- Known limit: between the swap's two renames the copy's path briefly does not exist, so a seat reading `OPENRIG_HOME/plugins/openrig-core` at that instant of a daemon start gets ENOENT and reads it again later. That moment is the cost of never showing a mixed copy.
- The temp file behind every single-file write stays exclusive (O_EXCL), now pinned by a test.

### The generation record `rig walk` reads is served redacted (workspaces-o9o.60)

- Symptom: `GET /api/sessions/:name/generation-record?sinceBytes=N`, the record `rig walk` reads to confirm each piece was consumed, returned the seat's native conversation record (Claude JSONL, Codex rollout) from that offset as raw bytes, with no transcript redaction.
- Now the served `suffix` is a redacted view at raw offsets. `totalBytes` and `sinceBytes` still address the record's bytes on disk (`rig walk` takes every offset from `totalBytes`, never from the text). Only complete lines are served, so a line still being written, or one cut by the 8 MiB cap, is held back. Every string in a JSON line, object keys included, is redacted with the shared transcript policy, and a line that is not JSON is redacted as text. A `sinceBytes` that falls inside a line serves from the next line start, so the rest of a token cut by the offset is never served.
- `rig walk` recognises a piece that holds a secret-shaped string in its redacted form, and still in its raw form when it talks to an older daemon.
- Not in this change: by default the terminal routes, this one included, take no bearer token, while the default bind includes the tailnet when it is active. That config policy is filed as workspaces-o9o.78.
- Known limit: redaction works within one JSON string value or one line. A token split across separate string values, or across JSONL lines, is not redacted. Providers do not write tokens that way.

### Pane evidence uses the one transcript redaction list (workspaces-o9o.48)

- Symptom: launch-failure pane text (restore attention evidence, resume-failure quotes, runner ERROR lines) had a redaction list of its own. Its NAME=value rule redacted any value after a name ending in `KEY` or `TOKEN`, in any case, so it ate prose and code (`the key: ensure tests pass` became `the key: [REDACTED] tests pass`, and so did `{ key: value }`, `MONKEY=`, `SORT_KEY=` and `primary_key:`). It also missed the JSON form `"client_secret": "…"`.
- Now `redactPaneText` is the shared transcript policy (`redactTranscriptContent`), so pane text, transcripts and restore packets are redacted by one list. The pane-only token shapes were already in that list.
- An UPPER_SNAKE secret-named assignment (`DB_PASSWORD=`, `MY_API_KEY=`, `SESSION_TOKEN=`) now redacts any value that is not a reference, however short (`hunter2`, `t0k`), in pane text, transcripts and restore packets alike. Lower-case, camelCase and kebab names keep the 8-character floor, so prose stays (`password: none`). **Changed from the entry above:** `TOKEN: abc` was kept and is now redacted.

### Transcript redaction covers more credential shapes, on both twins (workspaces-o9o.28)

- Symptom: transcript text redacted only `sk-`, GitHub, `Bearer` and long base64 shapes. AWS key ids, Google keys, Slack, GitLab and npm tokens, short JWTs, URL passwords and `NAME=value` secrets passed through. So did a token wider than its tmux pane: the transcript held it as two fragments, each too short to match.
- The daemon's `redactTranscriptContent` (transcript reads, queued-message previews, launch-failure pane tails) and the CLI's restore-packet `redact` / `hasSecretPattern` share one list, and a test fails if they drift. Added to it: Slack (`xox?-`, `xapp-`), GitLab, npm, JWT, AWS (`AKIA`, `ASIA`) and Google (`AIza`) shapes; the password in `scheme://user:password@host`; and the value of a secret-named assignment (`DB_PASSWORD=`, `"client_secret": "…"`, `accessToken:`, `password:`). A quoted value is redacted whole, spaces and all. `Bearer` matches in any letter case.
- Kept visible: a standalone 40- or 64-character hex hash (git shas, sha256), as Jim decided on 2026-11-16 ("Keep shas, exempt hex 40/64"). A hex run joined to a prefix or a suffix by `-` or `_` (`token-<40hex>`, `<40hex>-prod`) is a token and is redacted, and so is a 40+ run right after an `_`. Prose and code (`the key: …`, `{ key: value }`, `SORT_KEY=`, `primary_key:`), variable references (`$VAR`, `${VAR}`, `<placeholder>`) and values under 8 characters are left alone.
- Transcript rotation now captures with soft-wrapped rows joined (tmux `capture-pane -J`, batched or per session; hc reads were already joined), so a wrapped token reaches redaction whole.
- The restore-packet validator and schema accept `redaction_policy_id: "openrig-v1"`. The writer still emits `openrig-v0`, so an older CLI never rejects a newer packet.

### The shared-docs tree follows OPENRIG_HOME (workspaces-o9o.46)

- Symptom: a scratch daemon started with its own `OPENRIG_HOME` created `~/.openrig/shared-docs/rigs/<rig>/state/<pod>` in the operator's real home and gave that folder to a Codex seat as a writable `--add-dir`. So an instance meant to be isolated wrote into the live one's tree.
- Cause: eight places built the shared-docs path, two ways. Five used the account's home (`~/.openrig/shared-docs`) whatever `OPENRIG_HOME` said: the Codex queue-state `--add-dir`, the team workspace the daemon prepares for a Codex seat, the legacy topology fallback in the daemon and the CLI, and restore-check's spec lookup (which also ignored `OPENRIG_SHARED_DOCS_ROOT`). Two used `OPENRIG_HOME`: the trusted rig-spec folder of `rig spec-source` and its judge. `rig heartbeat` read only the variable.
- Now there is one rule, in one place (`@openrig/daemon/shared-docs-root`): `OPENRIG_SHARED_DOCS_ROOT` when set, else `<OPENRIG_HOME>/shared-docs`. All eight use it. The trusted spec folder now honours `OPENRIG_SHARED_DOCS_ROOT` too, so it is always the same tree the Codex state folders live in. `rig heartbeat` uses the same rule and nothing else, so it finds `<OPENRIG_HOME>/shared-docs` with no variable set. `RIGX_SHARED_DOCS_ROOT` is the older name of `OPENRIG_SHARED_DOCS_ROOT`, used only when that is unset. A value of either that is not an absolute path is not used: one warning names the variable and the default is used, because a relative path would name a different folder from the daemon's and from each seat's working folder.
- **Behaviour change.** It reverses the choice recorded in the code ("NOT $OPENRIG_HOME: boxes with a non-default home still carry their legacy tree at ~/.openrig/shared-docs"). With the default home (`~/.openrig`) the path is unchanged; every live host measured on 2026-11-16 uses the default. On a box with a non-default `OPENRIG_HOME` whose tree is still at `~/.openrig/shared-docs` and has none at `<OPENRIG_HOME>/shared-docs`, the daemon (at start) and the CLI print one warning naming the old tree. Nothing is moved or copied. To keep using it, set `OPENRIG_SHARED_DOCS_ROOT=~/.openrig/shared-docs`.

### Every daemon start refreshes the seats' `git` shim (workspaces-o9o.50)

- Symptom: after a deploy, running seats kept the old `OPENRIG_HOME/rig-bin/git`. After releases 1 and 2 on 2026-11-16, stu and mbp still ran the shim with the `command -v -a` bug (sha256 `a2067e86…`) although the daemon ran the fixed code. Every seat runs that file on every git call.
- Cause: the shim was written only when a seat launched, so a host where no seat launched after the upgrade kept the old one.
- Now, at every daemon start, `rig-bin/git` is made to match the running package: the same bytes and mode 0755. The start logs one line: `created`, `replaced` (old and new sha256), `mode-fixed` (old and new mode) or `unchanged`. If the refresh is refused or fails, it is logged on stderr and the daemon still starts. Running seats pick up the new file on their next git call.
- Never through a symlink, at daemon start and at seat launch alike: if `rig-bin` or `rig-bin/git` is a symlink, or is not a directory or regular file, the refresh is refused and nothing is written. This is the rule the `openrig-core` refresh applies (o9o.17). **Behaviour change at seat launch:** a symlinked `rig-bin` or `rig-bin/git` used to be written through. Now the launch refuses it and the seat starts without the shim on its PATH, with the launch's existing warning. A write is atomic: a temp file is created in `rig-bin` (O_EXCL) with its mode set, then renamed over `git`. A failed write leaves the old file whole and removes the temp. The same residual Jim accepted for o9o.17 applies: `rig-bin` swapped for a symlink between the check and the write.

### The relaunch preview's Pi notice names the Pi a login shell resolves, not the daemon's (workspaces-o9o.65)

- Symptom: the relaunch preview said "Pi version 1.5.0 answered on the daemon's PATH" (`~/.local/bin/pi`), while every seat ran `~/.pi/agent/bin/pi` 1.4.0 (sparky, 2026-11-16).
- Cause: a seat's Pi runner resolves `pi` on the PATH of its terminal, a login shell whose profile can put another folder first. The preview ran `pi --version` with the daemon's own PATH.
- Now the preview asks the daemon's `SHELL` as a login shell, with the environment a seat's terminal gets, for its PATH. It resolves `pi` the way the runner does (first executable, real path, through a mise shim), runs that file's `--version`, and names the path: "Pi 1.4.0 at <path>, as a non-interactive login shell resolves it".
- Reconciled in workspaces-o9o.11: the PATH no longer comes from `$SHELL -l -c`, a non-interactive login shell that skips `.zshrc` and `.bashrc`. It comes from the probe terminal `rig doctor` uses, a login shell started the way a seat's terminal is (interactive, on a pty), so a PATH set in those files counts. The notice now says "as a login shell started the way a seat's is resolves it". If that shell cannot run a typed command (a startup prompt), the Pi version is reported unknown and `rig doctor` says why.

### Transcript text is redacted on every read route, and searches match the redacted text

- Symptom: `GET /api/transcripts/<session>/tail` and `/grep` returned a seat's transcript as stored, so a key or token a seat printed reached `rig transcript`, the UI's transcript panel (which opens on tail) and any API caller. Only `/full` redacted. `POST /api/ask` (`rig ask`) returned rig, seat and session excerpts unredacted too.
- Now every transcript read (tail, grep, full) is redacted with the shared transcript policy (`redactTranscriptContent`) where the daemon reads it, and so is every `rig ask` excerpt and seat hit. `/grep` tests its pattern against the redacted lines, and `rig ask` keeps an excerpt only if the question still matches it once redacted, so a pattern or keyword that only a secret's raw characters satisfy finds nothing. A caller cannot recover a secret by probing it a few characters at a time.
- Not changed: `GET /api/sessions/<name>/generation-record`, which serves a seat's native Claude or Codex record byte for byte to `rig walk` behind terminal auth; redacting it would break its byte offsets (tracked as workspaces-o9o.60). Chat-message excerpts in `rig ask` are messages, not transcripts.

### A stray plugin folder no longer stops the daemon (workspaces-o9o.44)

- Symptom: on 2026-11-16 an operator's backup copy, `~/.openrig/plugins/openrig-core.bak-20261021-stale`, sat beside the real `openrig-core`. Its hooks duplicated the real ones, the daemon threw "Duplicate hook registration" while starting, and systemd restarted it 55 times in about 11 minutes. Every seat's `rig` CLI was down until the folder was moved out by hand.
- Now the daemon starts. Of two folders that register the same hook, it keeps the canonical `openrig-core` folder (the one seats load) whenever it is one of them; otherwise the one whose manifest names the folder, then the first in folder order. It ignores the other. The log names the ignored folder, the shared hook and the folder kept. `/api/plugins` leaves the ignored folder out. Nothing is moved or deleted.
- The obsolete `openrig-lab` refocus migration that runs at daemon start no longer writes through a symlink: if the lab folder, its hooks file or manifest, or `OPENRIG_HOME/plugins` itself is a link, it writes nothing and says why. Before, a symlinked `plugins/openrig-lab` let a daemon start rewrite the hooks file it pointed at, outside `OPENRIG_HOME`.
- `rig doctor` has a new `vendored_plugins` check that warns with the same folders and says to move them out. It reads the folder from disk, so it works while the daemon is down.
- A read-only `openrig-lab` folder whose obsolete refocus hook can't be retired is reported and ignored too, instead of stopping the daemon.
- Changed contract: two different plugins that register the same hook no longer fail daemon start; the later one is ignored and reported.

### An unreadable process table no longer drives a resume, a rotation or a refusal reason (workspaces-o9o.72)

- Follows o9o.67, which made an unreadable process table "unavailable" for the identity verdicts. Five more consumers judged it as "no such process" (census during o9o.67); each now treats it as unknown:
  - Claude resume: a shell foreground with Claude's prompt on screen was answered `retry_fresh` (start a new conversation) when the process proof could not be read. It is now `attention_required`, and the launch is retained.
  - The first SessionStart hook of a resume launch consumed the armed launch with no rotation recorded when the launching process could not be read. The launch now stays armed.
  - `rig seat restart --keep-conversation` refused with "No single Codex process ... could be tied to the stored conversation", and its verify with "no longer the process the restart started". Both now answer `process_table_unavailable` (HTTP 502), and nothing is stopped.
  - Restore reconciliation answered `process_lineage_mismatch` or `pane_not_usable`. It now answers `process_table_unavailable`, and nothing is recorded.
  - A Claude status-line sidecar was captured as the current session id while the pane's process could not be read. That cycle now skips (skip reason `process_table_unavailable`) and the next one retries; every other unknown start time still captures, as before.

### A busy host's process table no longer blinds liveness, identity and delivery checks (workspaces-o9o.67)

- Symptom: during a process spike on Sparky (2026-11-16) `ps` printed 85,038 lines, 17.4 MB. Both full-table process listers had an 8 MiB output buffer, so both failed outright: one returned no processes and the other rejected, and every liveness, identity and delivery check lost every row at once, with nothing in the log.
- Now every full process-table read (the native process lister, the resume-metadata lister behind the process census, and the native inbox's two listers, which had 64 MiB) reads `ps` as a stream through one reader, `readProcessTable`, bounded at 256 MiB. Past the bound it fails at once with a named error, `ProcessTableTooLargeError`, and stops `ps`; it never truncates the table.
- The daemon log now says when a lister cannot read the process table and why (once per reason, not once per poll), and says again when it can.
- An unreadable table is "unavailable", never "no processes". `listNativeProcesses` now rejects with `ProcessTableUnavailableError` instead of returning `[]`, and the two writers of a durable identity verdict (the identity reconciler and `rebindAndVerifyPaneIdentity`, which restore, lifecycle and attention-clear share) record the new verdict `process_table_unavailable` instead of `mismatch`. Like `tmux_unavailable`, it does not down-rank a running seat; a rebind on it still refuses, with that reason. Before, a failed `ps` wrote a durable mismatch for a live Codex seat.
- Two consumers that only ever read `[]` as unknown keep that behaviour through an explicit `listNativeProcessesBestEffort`: the Codex runtime adapter's default lister (the fresh thread id stays pending; a launch that ran is never reported failed) and `seat restart --keep-conversation` (it refuses before anything stops, rather than answering 500).
- Every `ps` read now has a finite timeout and is killed with SIGKILL when it passes: 10 s for a full table, 5 s for the per-process reads (`ps eww` for a Codex home, and the CLI's process-state read), so a hung `ps` can no longer leave a caller pending.

### Projection keeps generated plugin files out of `git add` in a repo with no `.git/info` (workspaces-o9o.70)

- Symptom: in a repo made with a git template that has no `info/` directory (a custom or empty template; git does not guarantee `.git/info/exclude` exists), projection did not write the exclusion for the generated `openrig-core` plugin files. It logged `generated_file_exclude_skipped: ... ENOENT ... .git/info`, and `git add .` then picked the generated files up.
- Cause: the exclusion resolved the real path of `.git/info` before creating it.
- Now a missing `info/` (or `info/exclude`) is created when there is something to write, only inside the repository's real common Git directory, and never through a link: an `info/` or `info/exclude` that is a symlink (resolving nowhere, or to another file inside the Git directory) is refused with the same warning, and nothing is written at its target: only the repository's own regular `info/exclude` is appended to. Known limit: an `info/exclude` that is a hard link to a file elsewhere is that same file, so the exclusion is written to it, as git itself would; making one needs a process of the same user writing inside `.git`, which is outside the threat model (decided by the CoS, 2026-11-17). `rig up`'s exclusion of `.workspaces/` already created a missing `info/`; it is now pinned.

### `rig seat launch --fresh --stop` checks the seat's unfinished work before it stops anything (workspaces-o9o.8)

- Symptom: operators checked by hand before a relaunch. They looked for a UI test host lease the seat held, for builds or test runs still running under the seat's agent, and for the seat's handover file. A launch that stopped a seat mid-test left the shared host's lease held for every other seat. A build left running under the agent kept writing into the worktree.
- Now the launch refuses with `relaunch_check_held`, naming each holder or process, while a check is held:
  - a lease registered with the new `rig seat lease <seat> --holder <name> --pid <pid> [--reason] | --release` is held by its live process (the same pid and the same start time, so a reused pid does not count);
  - the seat's agent is still running anything other than MCP servers, language servers and caffeinate. These are recognised by what runs, never by an argument; the agent is recognised per runtime, including OpenRig's Pi/OMP runner and the `pi` or `omp` it starts.
- `--despite lease` and `--despite children` launch anyway, one check each; the launch event records them. A check that cannot be read only warns, so a broken seat can still be recovered. `--plan` shows every verdict.
- The seat's newest `HANDOVER*.md` (in its folder) moves the hand-over time back to when it was written, and the fresh occupant is sent its path. This applies only when the file was written during the retiring occupant's tenure. A file from an earlier tenure, one whose tenure is not recorded, or a folder that cannot be read is named in a warning and not used.
- A seat's spec can name its own handover file and add processes its agent keeps running, with the member field `relaunch_checks: { handover_file: "NOTES-*.md", ignore_children: [sccache] }` (workspaces-o9o.64). It is read at each fresh launch from the rig's recorded spec source, and is not stored, so `rig export` does not carry it. The defaults (`RELAUNCH_CHECK_DEFAULTS`) stay the floor.
- A fresh launch of a seat with no live pane checks the seat's leases too (workspaces-o9o.71): the TUI's explicit fresh action and `rig seat launch --fresh` on a stopped seat. While a lease is held it refuses before anything is cleaned or started; `--despite lease` overrides it. The children check does not apply there, since no agent is running.
- `rig up --existing` and `rig start` (a restore) check the leases of each seat they start fresh rather than resume. A leased seat is not started; its row says `relaunch_check_held`, naming the holder, and every other seat starts as usual (there is no whole-rig refusal). Not checked: a resumed seat, a rig's first launch from its spec, the kernel's boot and its never-occupied seats, a handover successor, and the per-node launch route for a seat outside any pod (workspaces-o9o.71, the startup guide lists them).
- Known limit: a holder's pid reused by another process within the same second as the holder's start reads as alive, so the launch refuses until `--despite lease` overrides it (it fails safe).
- Known limit: a `HANDOVER*.md` written in the same whole second as the retiring occupant's tenure began is accepted, so at most that second's messages are re-delivered, labelled as re-deliveries.

### A Pi seat recovers from a failed model connection on its own (workspaces-o9o.13)

- Symptom: after a model connection failure a Pi seat stopped with its task undone and stayed stopped until it was relaunched. Two causes were observed. On 2026-11-13..16 (verify-sec@eztrack and verify-sec@cel-identity) every turn ended on `{"detail":"Bad Request"}` after one WebSocket failure. On 2026-11-16 (verify-qa@openrig) a turn ended on `Responses websocket connection limit reached (60 minutes)`.
- Cause, read from Pi 1.4.0's Codex provider (1.5.0 is the same): one WebSocket failure keeps that session on HTTP for the rest of the Pi process, and the provider rejected those requests with a 400 that Pi does not retry. The 60-minute connection limit, when it hits mid-reply, is not retried either, although the next request opens a new connection.
- Now the runner restarts Pi on the same session file when a turn ends on a non-retryable 4xx after a failed WebSocket connection in that process, at most once per launch. A new process sends the full history over WebSocket, which the provider accepted (measured on one live turn, workspaces-o9o.22). For the 60-minute limit, the runner asks the same process to continue. Either way Pi then gets one fixed prompt, marked as from OpenRig, to continue its task. A message that arrives during the restart goes to the new process instead, through the seat gate, so a repeat of its marker is still dropped. If the restarted Pi opens a different session file, nothing is sent to it: the runner stops, the seat shows as exited, and the pane lists the messages it did not send. Nothing is retried again until a turn has answered. The restart writes no `exited` record and keeps the launch, the pane and the session. The sidecar records the latest recovery (`transportRecovery`).
- If the restarted Pi is rejected again, the seat stays flagged as provider-rejected and the pane says to relaunch it fresh, as before.

### A seat relaunched from its saved startup files says when its skills no longer match its spec

- Symptom: a seat relaunched with `--startup-from stored` (or `snapshot:<id>`) kept the skills its last spec launch projected, because a replay never updates skills. After the spec narrowed a seat's `plugin_skills`, the old skills stayed in its skill folder and nothing said so.
- `rig seat launch --fresh` and `rig up --existing --fresh <seat>` from stored files or a snapshot's copy (and their `--plan` and restore checks) now compare the seat's own recorded skill selection with the one its spec gives now, through a read of the spec that writes nothing, and warn when they differ: `skills_drift: … (no longer in the spec: …; in the spec but not projected: …). To bring them in line with the spec, run: rig seat launch '<seat>' --fresh --stop --reason "<why>"`. The launch itself is unchanged. If the spec cannot be read, the warning is `skills_drift_unchecked: …` with the reason.
- Visible change: `rig seat status` has a `Skills drift:` line (`skills_drift` in `--json`): the newest drift a replay found, or `none known`. A later fresh launch from the spec, or a replay that finds the skills in line, clears it. A new event, `seat.skills_drift_observed`, records each drift and each clear.

### A message from another host says which host it came from, and whether a reply can reach it (workspaces-o9o.16)

- Symptom: on 2026-11-16, three sends from Jim's operator shell on stu reached a seat on Sparky as `From: <unknown sender>` with `↩ Reply: rig send <unknown sender> '...'`. When stu labelled them `openrig-23`, the reply line became `rig send openrig-23 '...'`, which on Sparky answers "Session 'openrig-23' not found".
- Cause: the sending CLI writes the envelope, and it cannot know the receiving host's registry. A shell's label went out bare, with no host, and the receiving daemon, which knows both the origin host and its own registry, delivered the envelope unchanged.
- Now the receiving daemon rewrites two lines of a cross-host arrival: the From line, and the closing reply line. It names the origin host as its own registry does (an alias, an entry's `hostId`, or the self-id `rig` learned for an entry in `host-bindings.json`, the same order `rig send member@rig@<host>` resolves). A seat's reply line is a command that works from here (`↩ Reply: rig send build-impl@openrig@stu '...'`), or says why there is none (`↩ No reply path from this host: host-148dbc2f is not in this host's registry ('rig host ls')`). A shell is shown as one (`From: openrig-23 (a shell on stu)` or `From: a shell on stu`), and its reply line says no rig address answers it.
- This applies to a message carried by the pump (`/api/messages/accept`) and to the CLI's direct send (`--verify`, `--force`, `--wait-for-idle`, or a far daemon without the accept route), which now states its origin. The body, the `To:` and `Sent:` lines, raw sends, nudges and local sends are unchanged. A far daemon on an older build ignores the new field and shows the envelope as before.
- A seat name the sending daemon claims is used only when it is a valid session name. Otherwise the From line reads `a sender on stu whose seat name is not valid`, and the reply line gives no command (`↩ No reply path: the sender's seat name is not valid; no rig address answers it`). A reply command's target is also shell-quoted when it holds anything but name characters, so a pasted reply is always one command.
- The registry is read on each arrival, so a host added with `rig host add` is named from the next message on. The origin host is still the sending daemon's claim, and a shell's label is still its own.

### Seats get the running OpenRig's `openrig-core` plugin, not an older copy (workspaces-o9o.17)

- Symptom: after an upgrade, seats kept loading old `openrig-core` skills and plugin files. Measured on 2026-11-16 on 0.6.10: `~/.openrig/plugins/openrig-core` was a copy from 10-21 that differed from the installed package in 16 files (its `hooks/claude.json` had no PreToolUse guard), and every Claude seat projected that day got that copy's skills. The global `openrig-skills` seed in `~/.claude/skills` and `~/.agents/skills` was stale too.
- Cause: the daemon replaced the copy only when the bundled plugin's manifest version was strictly newer, and the plugin's content changed across releases without a version bump.
- Now, at every daemon start, `OPENRIG_HOME/plugins/openrig-core` is made to match the running package byte for byte, whatever version the installed copy declares, and then verified. Files the package no longer ships are removed, the replaced version is logged, and any path that still differs is reported on stderr. Writes and removals stay inside the plugin folder: right before each one, every folder from `OPENRIG_HOME` down to the file is checked, and a symlink anywhere on that path (`OPENRIG_HOME/plugins` itself included) refuses the write and reports it. Each file is replaced atomically (a temp file in the same folder, renamed over it), so a failed write (a full disk) leaves the old file whole and no temp behind.
- **Reverses an earlier promise.** The 0.5.x note "an older runtime cannot silently overwrite newer installed guidance" no longer holds. Decision (Jim, 2026-11-16): "Running package wins". A rollback now also rolls the installed plugin back, and logs that it did.
- Global skill seeds that OpenRig marked (`.openrig-vendor-version`) follow the same rule, and are copied from the running package itself, never from `OPENRIG_HOME/plugins` (a copy the refresh refused would otherwise carry its old seed). A seed root that is a symlink (`~/.claude/skills` -> elsewhere) is not written. A seed installed another way (no marker) or one that is a symlink is still left unchanged, and so is any seed inside a git work tree (marked or not, existing or not): the repo is its authority, and a daemon start never edits a tracked file or leaves the repo dirty. The skip is logged. For example, if `~/.agents` is a git repo, the `openrig-skills`, `refocusing` and `rigs` seeds there stay as committed.
- Residual, accepted on 2026-11-16 by OpenRig's 15-minute auto-answer: the question to Jim went unanswered, so OpenRig took its Recommended option, "Accept the residual", at 18:21Z (queue record qa-f5c084b1679e94516e44aff1e88a8361). Under Jim's 2026-11-08 rule that counts as his go. The residual is a parent folder swapped for a symlink between the last check and the mkdir, open, chmod, rename or delete that follows it. Node has no `openat`/`renameat`/`unlinkat` on a folder handle, so the window cannot be closed in Node. The rename and the delete act on the file itself, never through a link at its name. It needs a concurrent process running as the same user, writing inside the managed tree at that moment; such a process is outside the threat model, since it can already write the managed files directly.
- Seat copies (`.claude/plugins/…`, `.claude/skills/…`, `.codex/plugins/…`) pick up the refreshed content at each seat's next start.

### Proof readiness no longer says "watching" while its file watch is dead (workspaces-o9o.38)

- Symptom: when the inotify watch limit was reached (Sparky hit 65,364 of 65,536 on 2026-11-16), proof readiness stopped pushing changes, yet the daemon still reported its source watch as `watching`.
- Cause, measured on Node v22.23.4: a recursive `fs.watch` on Linux that cannot add a single inotify watch is silently dead (no throw, no `error`, no events). One that misses some paths reports it only when a change arrives, and a file's own watch is what delivers that file's edits. So every gap went unseen.
- Now the watch is `watching` only while the kernel shows a live watch on every path under the watched tree. It checks after arming, after each burst of changes and every 30 s, and writes nothing into the workspace. A gap gives `unavailable` with a `cause` (in `observation()` and the daemon log), and only full evidence returns it to `watching`. Evidence it cannot read fails closed the same way: a path it cannot check (for example a symlink to a file behind a directory it may not search) or an unreadable `/proc` gives `unavailable` with the error. A path that is gone (a dangling symlink) is skipped. On platforms without inotify the behaviour is unchanged.

### A Claude seat with its own home and no model is warned; a handover prints its successor's warnings

- Symptom: a Claude seat with its own `CLAUDE_CONFIG_DIR` home and no model of its own started with no `--model`, and nothing said which model Claude would pick. A seat whose home's `settings.json` sets no model then ran on whatever its other sources gave it, often the account's default.
- `rig up`, restore, `rig seat launch --fresh`, a handover's successor and `rig seat set-claude-home` now warn when the seat (`claude-code`, or its `stub` stand-in) has a home of its own, no model of its own, and the home's `settings.json` sets no model (missing, unparseable or empty). The warning names Claude's other model sources in Claude Code's documented order (`ANTHROPIC_MODEL`, a `model` setting in managed, project or local settings, the organization's default, `ANTHROPIC_DEFAULT_MODEL`), then the account default, links https://code.claude.com/docs/en/model-config, and gives `rig seat set-model <seat> --model <model> --reason <why>`. A warning only: the launch goes on.
- Visible change: `rig seat handover` now prints the successor launch's warnings (`Warning: …`), and the handover result's JSON carries them as `warnings`. Before, the handover dropped them, including the codex seat-home and tmux-default warnings a fresh launch already printed.

### Seat status names the running tool and how long it has run

- Symptom: `rig ps`, `rig send` and the TUI said a seat was working through a 20-minute tool call, with nothing to tell a hung tool from a long one (2026-11-16).
- Claude seats now relay `PreToolUse` too (async, so a tool call never waits on it: measured on Claude Code 2.1.325, median 26 ms per call against 21 ms with no hook), and each tool event carries its call id (Claude's `tool_use_id`, the same on a call's start and end). The Pi and pda runners post a `PostToolUse` at the end of each top-level call, with their `toolCallId`. The daemon keeps the set of the turn's calls that started and have not ended.
- The posture line (the REASON cell of `rig ps`, and `rig send`'s hand-off note) names the oldest open call: `busy: running Bash for 3 min (since 16:05Z)`, with `+1 more` when others are open. A call counts as running only while its own start is within the 5-minute hook freshness window. Past it the line reads `Bash started 16:05Z, 20 min ago, no end recorded`, whatever else is fresh: `unknown: …` when the seat is silent, `busy: turn running; …` when another call's hooks still arrive, and for a Pi seat whose hc status shows its run working, `busy: working since 16:04Z (hc status); bash started …, no end recorded` (hc's status belongs to the run, not to the call).
- A waiting prompt is never hidden by a late hook: a tool start never displaces it; a question to the human (AskUserQuestion) is cleared only by a Stop, the next prompt, or the end of one of the current turn's own AskUserQuestion calls (matched by call id) once none of them is still open, so a late end of an earlier question never answers a newer one (an end with no call id, from a seat on the older relay, keeps the old rule until the seat is relaunched); a plain permission prompt, which names no call, only by a tool end stamped more than 2 s after it (the relay's stamp lag measured 13-28 ms, idle and during a full test suite; heavier load is unmeasured).
- A question also stays waiting while its turn has asked more questions than have ended (workspaces-o9o.59): a follow-up question whose dialog is reported before its own start arrives is no longer shown as busy by the earlier question's late end, and the OF-278 auto-answer still sees it as asked. The same holds for a seat on the older relay. Questions are counted by what they ask (a digest of their questions, now also sent with the dialog's PermissionRequest), so the relay's and the question-wait hold's records of one question count once, and of two different questions twice. Known residual: a seat still on a relay copy from before sends no digest; its records are matched against the hold's so nothing counts twice, which can count two questions as one until the seat is relaunched with the new relay (then the call-id rule above decides).
- A prompt is not lost behind many late hooks (workspaces-o9o.57): the latest-hook read and the socket input point look through a seat's newest 200 activity rows, as the open-call read already did, not 20. Before, a question, a permission prompt or a Stop followed by 20 or more async rows (parallel tool calls relayed late) read as busy. Known limit: a prompt behind more than 200 async rows still reads busy.
- The TUI's seat table shows `⚙ Bash 20m` in the NOW column (`?` once the call is past the freshness window, `+1` for other open calls), and the agent detail adds `tool` and `posture` lines.
- Not relayed: a subagent's tool events (they would never close on the main turn). The start of `AskUserQuestion` is relayed for its call id only: the dialog is still reported by its `PermissionRequest` (OF-278), and the question is never shown as the running tool. Codex seats relay no tool events and keep the turn line. Events from an older relay or runner carry no call id and keep the old rule: only a newest tool start names a tool.
- One copy of each OpenRig hook per event (workspaces-o9o.33): on a Claude seat that also loads the openrig-core plugin (installed from a marketplace or with `--plugin-dir`; a copy OpenRig only projects into `.claude/plugins/` is not loaded), the plugin's `activity-relay.cjs` and `question-wait.cjs` step aside for every event whose managed copy the project's `.claude/settings.local.json` runs. Measured on Claude Code 2.1.326: both copies ran for every event, so each hook reached the daemon twice, one question was held twice (two identical rows, which are never auto-answered), and the second seat gate blocked a socket-delivered prompt as a repeat. If the plugin copy cannot read the project's settings it still runs, so an event never has no copy. Known limits: a seat started without its local settings (for example `--setting-sources` without `local`) would have no relay at all while the plugin is loaded; `rig-body-guard` still runs twice there (a guard, so harmless); on a Codex seat with the plugin installed from a marketplace (a copy only projected into `.codex/plugins/` is not loaded, measured on Codex 0.166.0), the plugin's relay steps aside for every event whose managed copy the OpenRig block of `CODEX_HOME/config.toml` runs (workspaces-o9o.76): the file is read as TOML (text inside a string never counts), and the stanza must run exactly the relay path OpenRig recorded when it wrote the block (`$OPENRIG_HOME/state/codex-activity-hooks/relay-path`, mode 0600, removed with the block); anything unread or unsure leaves the plugin's relay running. Known limit, accepted: someone who can write both that `config.toml` and the record (the same user) can make the plugin's relay step aside. A `config.toml` holding an invalid value elsewhere still counts as running the managed copy; Codex refuses to load such a file at all (measured on Codex 0.166.0), so no copy of the relay runs there.
- Upgrading: a Claude seat launched before this change has no `PreToolUse` relay entry until it is relaunched; `rig restore-check` shows its hooks yellow, `missing relay entries for: PreToolUse`, with "Relaunch the seat" as the remedy. Until then its posture is unchanged.

### Claude seats can't start an untracked shell background job

- Symptom: a Claude seat ran a long job as `( swift test …; echo rc=$? ) > log 2>&1 &` (or `nohup x &`) inside a normal Bash call. The call returned at once, nothing woke the seat when the job ended, and it sat idle (about 40 minutes on 2026-11-15).
- The rig-body guard's Claude `PreToolUse` hook on `Bash` now also refuses, when the call is not `run_in_background: true`, a command with a top-level `&` that backgrounds a job and no later `wait`, or with `nohup`, `disown` or `setsid` as a command word. The refusal tells the seat to use the Bash tool's `run_in_background: true` (the harness re-invokes it when the command exits) or Monitor.
- Allowed: `&&`, `&>`, `>&`, `<&`, `|&`, `2>&1`, `&` in quotes, here-document bodies and comments, `a & b & wait`, and any command the guard cannot parse (`((` arithmetic, an unterminated quote). Same node process as the rig-body check: no extra start per Bash call. Pi seats are unchanged.

### A role can choose which of a plugin's skills its seats get (`uses.plugin_skills`)

- Symptom: every seat that selects `shared:openrig-core` got all 19 of its skills in its skill folder (25 in the kernel workspace, with the kernel seats' own `uses.skills`), and each skill's description sits in every prompt. Builders and reviewers carried operator guides they never use (`forming-an-openrig-mental-model`, `mission-slice-sop`, `retiring-and-inheriting-a-seat`, …).
- New optional agent-spec field `profiles.<name>.uses.plugin_skills`: a map from a plugin in `uses.plugins` (written the same way) to the names of the skills to project, for example `shared:openrig-core: [claude-compaction-restore, messaging-the-human]`. An empty list projects none. A plugin the map doesn't name keeps all its skills, so specs without the field behave exactly as before.
- Only the seat's skill folder (`.claude/skills`, `.agents/skills`) is filtered. The plugin folder is still projected whole, so hooks and the files they read under the plugin's `skills/` folder (`claude-compaction-restore/scripts/precompact-hook.mjs`, `refocusing/references/refocus.md`, `refocusing/scripts/trace-to-root.py`) keep working.
- A name the plugin has no skill for fails `rig spec preflight`, `rig up` and launch with the plugin's real skill names. `rig agent validate` checks the shape (a map, keys in `uses.plugins`, lists of non-empty unrepeated names).
- On relaunch with a narrower list, skills OpenRig projected and nobody edited are removed and their ignore entries dropped; an edited copy is left in place, unmanaged (`plugin_skill_kept`); folders OpenRig didn't project are never touched. Seats sharing one working directory get the union of their lists. An older daemon ignores the field and projects every skill.

### A Claude seat can be held to asking the human in a modal (`ask_in_modal: true`)

- Symptom: Chief of Staff seats ended turns with a question to the human written in prose (for example a long report ending in `Should the target be "beat Odoscope" ... or simply "no worse than Odoscope"?`), although their role says every question goes in an `AskUserQuestion` modal. The rule was in the instructions only, and seats ignored it.
- New member field `ask_in_modal` (boolean, Claude Code only, default off; refused on another runtime and on any member of the rig named `kernel`). Migration 131 stores it (`nodes.ask_in_modal`), so fresh launch, resume, restore, fork, `rig seat` relaunches and handover successors all keep it.
- A declaring seat's every Claude launch carries a `Stop` hook (`openrig-core/hooks/scripts/ask-in-modal-guard.cjs`) in its one `--settings`, after the rig-body guard. Seats that do not declare the field get the same settings as before. A kernel-authority launch never gets the hook.
- The hook reads the turn's final reply (`last_assistant_message`, or the transcript when that field is missing). It sends the turn back once when the reply asks the human something in prose: a sentence outside code, block quotes, headings and tables that ends in `?`, or that ends in `?.`, `?—`, or a `?` inside a closing quote that ends a sentence opening like a question. It also asks when a sentence opens with a stock ask, which may follow an address ("Jim, want me to ..."): "Want me to", "Shall I", "Should I", "Let me know", "Tell me if/whether/which", "Say when/if", "Would you like", "Do you want", "If you want, I'll ...". So does a sentence that holds "it's your call", "Your call:", "Please confirm", "I need your go", or "waiting on you" / "waiting for your" (not "nothing is waiting on you"). The hook continues the turn with `hookSpecificOutput.additionalContext`, Claude Code's non-error Stop continuation, so the human sees no hook-error notice. Its text tells the model to ask in `AskUserQuestion` (one question per modal, one "(Recommended)" option, self-contained) or to rephrase the sentence as a statement. With `stop_hook_active` the hook never blocks, so it costs at most one extra turn. It fails open: unreadable input, input over 8 MB or a parse error lets the turn end. In the transcript fallback any user entry that is not a tool result starts a turn (cross-session messages and heartbeats included), and only an AskUserQuestion call after the final text excuses it.
- Measured on a real `claude -p` (2.1.325): the `--settings` `Stop` hook ran and received `last_assistant_message` and `stop_hook_active`. Both `decision: "block"` and `additionalContext` continued the turn, and the second stop (`stop_hook_active: true`) ended it. Over the 2,761 turns in two Chief of Staff transcripts on this host, it would have sent back 96 (3.5%). Most asked the human something; about five were statements that mention "your call" or "waiting on you".

### A Pi or OMP seat whose model requests keep failing is marked in `rig ps`, named in `rig health`, and reported to the Chief of Staff (OF-286)

- Symptom: on openai-codex a Pi seat's model requests were cut off after 78-125 s with no output ("terminated", "WebSocket error", "fetch failed"). Pi retried on its own, steps often succeeded in between, and the seat read busy for up to an hour, so a coordinating seat only found out by reading panes and relaunched seats (losing their context). On 11-10 verify-qa and verify-sec@eztrack had 80 failed requests, 76 of them in 10 turns of 3-16 failures each with answers between most of them; Pi stops after 3 consecutive failed retries and any answer resets its own count, so no "N in a row" rule sees this. The cut is between the runtime and the provider, not in OpenRig; this change only makes the loop visible.
- A Pi or OMP seat with 3 failed model requests within 15 minutes, whether or not something succeeded in between, is flagged. The flag is kept when the runtime gives up (the turn ends on the error) and is cleared only by a turn that completes with no model error in it. Seats started before this change publish no flag until relaunched.
- `rig ps`: the seat counts in ATTN and its reason says `looping on model errors: 11 failed requests since 04:29Z (52m), last "terminated" 3m ago` (plus when the runtime gave up). `--json` carries `modelErrorLoop` on that seat. The seat's ACTIVITY, readiness and send gating are unchanged: it is still working through its retries.
- The rig's Chief of Staff gets one queue item (from `daemon@kernel`, waking it) every time a seat's flag is raised, and one (no wake) when the same runner's flag clears after a clean turn. A relaunch is not a recovery: it sends nothing, and a loop that starts after it is announced again. There is no rate limit; the item ids derive from the seat and the loop's first failure, so a daemon restart inside a loop does not re-wake the Chief of Staff. No item when the rig has no Chief of Staff or the looping seat is the Chief of Staff. A start item that could not be filed is tried again on the next pass.
- `rig health` lists a `seat.model-error-loop` finding (warning, scoped to the seat; can be disabled with `disabledDetectors`). Nothing is stopped or relaunched.

### A Pi seat gets the operator's login by a declared link, and a launch with no credential is refused (OF-279)

- Symptom: a new rig's Pi seats each got a 2-byte `{}` `auth.json` (written by Pi itself), so verify seats failed on their first message with "No API key found for openai-codex", and a seat that needs the operator's custom provider (`ollama`) also had no `models.json` and exited at launch.
- New host setting `pi.operator_login_dir` (env `OPENRIG_PI_OPERATOR_LOGIN_DIR`; default unset = no link): at every launch the runner links the seat's `auth.json` to `<dir>/auth.json`. Absent: linked. The 2-byte `{}` stub: replaced by the link (the one allowed read). Any other regular file holds a login: left alone and used. A link elsewhere: left alone, named in the launch log.
- New member field `pi: { link_operator_models: true }` links `models.json` too. A member declaring it beside `model_overrides` is refused at spec time (the message names the conflict). Migration 127 stores it (`nodes.pi_link_operator_models`).
- Never a dangling link: a missing or non-regular `<dir>/auth.json` (or `models.json`) refuses the launch, since Pi would otherwise write `{}` through the link into the operator's folder.
- A Pi launch with no credential is refused before Pi starts, exit 78, one line naming the provider and the fixes, but only for a provider whose every Pi 1.4.0 credential source is an environment variable we can see by name (a table re-derived by behaviour with `scripts/measure-pi-credential-env.mjs`; it includes anthropic's workload identity federation names and cloudflare's multi-name credentials, and `openai-codex`, which is oauth only), when none of those names is present (an `env_passthrough` name counts), no Pi extension is configured, and the seat's Pi reports exactly 1.4.0 (read with one `pi --version` only when a refusal is the verdict; any other version gets a log line that the table needs re-measuring). Any other provider (ollama and other custom providers, google-vertex, amazon-bedrock, anything newer), and "unknown" states, keep the advisory notice. This changes the previous launch-continues advisory.
- The operator's `auth.json` / `models.json` must resolve, by the platform's canonical path (case included), outside the Pi state root (a link into a seat dir, or to the seat's own file, is refused). The runner's credential check parses the linked file to classify the source; nothing is printed, copied or written.
- Each launch that uses the link logs that the login is shared with the operator's own Pi and every other linked seat. **Concurrent token refresh across them is not proven safe**: Pi 1.4.0 replaces the refresh token on each refresh (`pi-ai/dist/auth/oauth/openai-codex.js:99-107`; `resolve.js:53-56`), and its refresh lock is `<own auth path>.lock` with `realpath: false` (`pi-coding-agent/dist/core/auth-storage.js:91`), so two seats sharing one target do not exclude each other (measured with dummy files); what the provider does with a refresh token presented twice is unmeasured. Details and the evidence: `docs/reference/pi-operator-login.md`.

### An unanswered question takes its recommended answer, and the messages waiting behind a question are counted (OF-278)

- Symptom: on 2026-11-07 a coordinator opened an `AskUserQuestion` to the human; seven rig messages waited 160 to 382 minutes behind it, the seat was reported as
  `permission_prompt`, and nothing said that messages were piling up.
- A Claude seat's question now reads `question_dialog` (state `needs_input`): the `PermissionRequest` hook for `AskUserQuestion` is relayed (it fires ~15 ms after the tool call and
  carries the question, 6.5 s ahead of the Notification, measured on Claude Code 2.1.319), and the Notification that follows keeps the reason. Other permission requests are not relayed.
- New rig key `question_policy: { auto_answer_after: <minutes> }` (default 15, 0 = off, at most 20, the longest measured): after the wait an unanswered question takes its `(Recommended)` option, for every question,
  irreversible ones included (Jim, 2026-11-08). A dialog with any multi-select question, or any question without exactly one recommended option, stays held and is named in `rig health`.
  Each answer is an event `seat.question_auto_answered`, one queue item to `human@kernel`, and a line in `rig health`; the item is filed, then the event is written, then the answer is sent; `rig health` says an answer "took" only when the seat reported it landed. A rig that turns the policy off while a question waits gets no answer; a question whose text is `__proto__`, `constructor` or `prototype` is held. The daemon refuses a request with no live start time and caps held waits (4 per seat, 64 in all). See `docs/reference/question-policy.md`.
- `rig ps`, `rig send` and `rig health` say `N held, oldest Xm` for a seat with messages waiting more than a minute.
- Migration 128 adds `seat_questions` and `rigs.question_auto_answer_minutes`. Seats launched before this build have no question hook and keep today's behaviour until they are relaunched.
- The hook-script delivery now writes a second script (`question-wait.cjs`) beside the relay and gives an event group its tool matcher; the permission-stall detector ignores the new
  AskUserQuestion `PermissionRequest` row so a dialog is still counted once.

### The rig-body guard reads a rig command name assembled at run time, `script -c` and `tmux send-keys` text (OF-264, OF-265); the Claude launch census sees four more shapes (OF-258)

- Guard (`rig-body-guard.cjs`, Claude hook and Pi extension): `rig${IFS}send`, `R=rig; $R send`, `C="rig send"; $C ...`, `export R=rig`, `${R:-rig}`, `S=bash; $S <<EOF`, ANSI-C quoting of the name or the
  subcommand (`$'\x72ig' send`, octal, `\u`), `$"rig"`, and `script -c`, `-qc`, `-c"<script>"`, `--command <script>`, `--command=<script>` are now judged as the rig command they spell (known gaps: a getopt abbreviation such as `--comm=<script>`, and a repeated `-c`, where util-linux runs the last one and the guard reads the first). They are refused only
  when the same command carries a live substitution in the guarded text, exactly as a plain `rig send "...$(x)..."` is. Plain assignments in the same command are followed (every reading tried, not scope-aware);
  an unknown variable directly before a guarded rig command word (`$R send ...` with `R` set in an earlier command) is an unknown prefix, like `$(command -v rig) send`. A safe quoted-here-document send still passes.
  Bounds: more than 8 values for one variable, more than 16 readings of one name word or a name word over 4,096 characters is a parse failure (refused where the command holds a backtick or `$(`).
- Still not modelled: `eval "$x"` built elsewhere, shell functions, globs and brace expansion that spell the name, a variable set in an earlier command and used anywhere but directly before a guarded word,
  text typed into another pane that does not start with a guarded rig command (or starts a later line), `${V:-path/rig}` with a nested expansion, a variable-held rig name behind `xargs` or `find -exec`, Codex and OMP seats.
- `tmux send-keys` and the other tmux subcommands that type or run text (send-keys, run-shell, new-window, split-window, new-session, respawn-pane and respawn-window, if-shell, pipe-pane, display-popup, with their aliases; OF-265): text given to them is read as shell text, as `hc send` text already was; display-message, set-buffer, set-option and the rest are unchanged. Example: `tmux send-keys -t p 'rig send s "$(id)"' Enter` is refused. Anchored at a guarded rig command
  (at the start of the text or after `;`, `&`, `|`, `(`), so prose typed into an agent pane that merely mentions `rig send` and backticks still passes. A newline in the typed text is not read as a separator (residual).
- Census (`claude-launch-guard-census.test.ts`): a binary held in a constant (also exported from another file, a default parameter, an object key, a class field), a conditional or `??` / `||` "claude",
  `Bun.spawn([...])` / `Bun.spawn({ cmd: [...] })`, and an array that starts with the binary and is joined or spawned later through its variable are found, each with positive fixtures and negative controls.
  Spawn-style calls (`spawn`, `execFile`, `fork`, `execa`, ...) count on any receiver (`this.deps.spawn("claude", ...)`); a bare `.exec` counts only on `child_process` / `cp` / `Bun` / `Deno`, not on a RegExp or a db handle. No new site in the tree.

### The testbed image and CI install hc from its pinned tarball, not from upstream's install.sh (OF-254)

- Symptom: the installer script at `https://releases.herdr.dev/core/install.sh` changed without an hc version bump, so the sha256 pinned on it (`4d052d13...`) no longer matched
  (live `ac94d641...`, 119 lines) and the CI package-tests job and the testbed image build failed for every change, whatever it touched. The pin would have gone stale again
  whenever the script changed.
- Fix: `docker/testbed/hc-pin.env` pins the hc version and the sha256 of the release tarball for each of `linux-x86_64`, `linux-aarch64` and `macos-aarch64`, read from
  `https://releases.herdr.dev/core/0.1.17/manifest.json` (manifest sha256 `a7668813...`) and checked by downloading each tarball. `docker/testbed/install-pinned-hc.sh` downloads that one tarball from the
  version's own path on `releases.herdr.dev`, refuses it unless its checksum equals the pinned literal, and installs nothing unless the binary reports `hc <pinned version>`. The Dockerfile, the
  workflow and `scripts/testbed-hc-pin.test.mjs` read the same pin file; a wrong literal, a missing target or a non-hex value fails the test and the install.
- What the replacement no longer does that `install.sh` did (named here on purpose): the bundled-app install path (`Herdr Core.app` via `--hc-install-bundle`, macOS user installs under `$HOME` only), the
  `codesign --verify` check of that app (`dev.herdr.core`, team `2W9652Q7QR`), the `?src=install` download-counter mark, and the update/downgrade comparison. The bundle path runs only when the tarball holds the app (and, on macOS, the install dir is under `$HOME`, as the CI runner's is), so none of it ran for the CI or Docker installs at 0.1.17:
  the tarballs for all three targets hold `herdr-core`, `LICENSE` and `THIRD-PARTY-NOTICES` and no app bundle. A future hc release that ships the bundle in the tarball would need this installer revisited.
- What CI downloads changed: the installer script and the manifest are no longer fetched; the tarball is, from the same host and the same URL the manifest gave. Bumping hc is a deliberate edit of
  `hc-pin.env` and of the values restated in the test.

### One ambiguous seat no longer refuses the whole rig on `rig up --existing` (OF-263)

- Two things made one seat's unsettled occupant refuse every seat of the rig: a snapshot that records a seat as ambiguous over fewer than two rows (a fresh-launch record that names a row the
  seat cannot resume, a damaged one, or two that contradict each other) was judged not restore-usable, so none of its seats could be restored from it; and the current-state fallback
  refused the rig for that seat's missing startup context or token although restore fails an ambiguous seat before starting anything in it.
- Now the refusal is the seat's alone. Restore starts the other seats and reports the ambiguous one as `failed` with its reason (`Active-occupant ambiguity: N candidate session rows ... Seat unrecoverable until resolved`;
  with fewer than two rows the reason says the snapshot could not settle the seat's occupant, not that it recorded several). A snapshot that records a seat ambiguous also matches a present state that is
  ambiguous for that seat; one that names an occupant, or none, does not. How an operator resolves the ambiguous seat is unchanged (it was already a per-seat failure when the seat had two or more candidate rows).
- A duplicated candidate id, or a candidate that is not a row of that seat, still makes a snapshot unusable.

### A seat whose occupant of record has ended is a seat with no live occupant in the restore preview and the eligibility gate too (OF-260)

- The OF-255 capture already records such a seat (its `rig seat launch --fresh` successor was stopped, or a deliberate stop came after its last live row) as having no occupant. Two
  other readers of the current state did not: the plan that `rig up --existing --plan` and `rig restore-check` show when there is no snapshot forecast it as `Active-occupant ambiguity: N
  candidate session rows`, and the gate in front of the current-state fallback refused the whole rig for it ("no startup context or resume token", because it looked only at live rows).
- Now both follow the capture's rule: the plan forecasts the seat as awaiting a decision ("Original session not resumed"), and a seat that restore stops for a decision (no occupant,
  a resume token in its history) cannot make the rig ineligible. A fresh-launch record that names a row the seat does not hold stays a loud ambiguity.
- Stored snapshots are not changed. One `auto-pre-down` snapshot written before OF-255 still records six seats as having no occupant although each has a `detached` row
  (`01M6R2MB838F15WSE4HQAQ3R9F`, eztrack, 2026-11-06); ten newer `auto-periodic` snapshots outrank it, so restore does not select it.

### `rig up <rig> --existing` no longer needs `rig down` first when the host restored empty shells (OF-259)

- Symptom (laptop, after a reboot): the terminal host (Herdr) restored each seat's terminal as an empty shell that still carried its `openrig.seat` label, so restore read
  those seats as live and `rig up --existing` stopped with `rig_not_stopped`; `rig down` was needed first.
- Measured on a private hc 0.1.18 core (Linux): the foreground name alone cannot tell an empty shell from a running agent. Claude started from the pane shell shows foreground
  `bash` (a subshell) with `claude` below it; Codex shows foreground `sh` at the terminal's own pid with `codex` as its child; a program that replaced the shell (Pi, the stub)
  is itself the foreground. What does separate them is the process tree under the terminal's pid: an idle seat shell, and a kept terminal whose program was lost, have no child.
- Fix: a present terminal of a `claude-code`, `codex`, `pi`, `omp` or `pda` seat reads as not running when its foreground is a shell and nothing descends from its pid.
  `rig up --existing` then restores the seat, ending the empty shell first (the shell holds the seat's name, so the launch would otherwise be refused as a duplicate), and
  `rig restore-check` forecasts the same. A `terminal`-runtime seat (operator-human) IS a shell and stays live. Anything unreadable (no foreground name, no pid, a process
  listing without the terminal's pid) stays live, as before. If ending the empty shell fails, the restore result carries a warning naming the seat and the error.
- Not measured: a shell restored by the real Herdr app. Pi, omp and pda were not run (Pi's shape is `exec`, so its foreground is the program).

### `rig up <rig> --existing` after a reboot no longer refuses a rig whose seats were relaunched fresh (OF-255)

- Symptom (laptop, eztrack, 2026-11-06): two seats were relaunched with `rig seat launch --fresh`, the host shut down, and `rig up eztrack --existing` refused
  with "restore snapshots name an older occupant" and `Active-occupant ambiguity: 0 candidate session rows` for exactly those two seats; `--fresh` met the same refusal.
  Restoring a hand-picked earlier periodic snapshot (`rig restore <snapshot-id> --rig <id>`) was the only way back.
- Cause: after the reboot, a Herdr-restored empty shell still carried a seat's `openrig.seat` label, so two seats read as live and the others were detached. `rig down`
  (needed first, since restore refuses a rig with live seats) then captured its `auto-pre-down` snapshot with the running-only rule, which recorded every detached seat as having
  no occupant. For a fresh-relaunched seat that contradicts current state (its successor is the occupant), so the snapshot was refused as naming an older occupant, and the
  current-state fallback had nothing left to read, because `rig down` had ended every row.
- Fix: the `auto-pre-down` snapshot reads occupants as a capture after a host loss does: a `detached` row, an `idle` or `unknown` row (live statuses, as `rig down` counts them), and a
  fresh successor are the seat's occupant. `manual` and `auto-periodic` snapshots are unchanged.
- A stopped seat stays stopped. These are recorded with no occupant (never as an ambiguity), so `rig up --existing` leaves the seat awaiting a decision instead of resuming it or refusing the rig:
  a seat with no non-ended row; a seat whose fresh successor was then stopped (`rig seat stop`, or ended); and a seat whose last deliberate stop (an `exited` row with the stop mark) is newer than
  its `detached` row. A plain observed exit without the stop mark does not override a detached row.
- Behaviour you may notice: a rig stopped while some seats were `detached` (not only after a reboot) now brings those seats' conversations back on `rig up --existing`, where it
  used to leave them awaiting a decision ("Original session not resumed"), unless the operator stopped the seat afterwards.

### Every managed Claude launch carries the rig-body guard (OF-250)

- The OF-249 guard reaches Claude seats through the launch itself: `operationalLaunchArgs` merges it into the launch's ONE `--settings` JSON as a PreToolUse
  group on `Bash` (after the native-inbox key, in that fixed order). A launch with no settings of its own gets a `--settings` holding only the guard.
  Fresh, resume, fork, handover successor, restore and remote-control launches all go through it (7 command sites, pinned by an AST census).
- Never two `--settings`: Claude Code 2.1.318 does not merge them (the last wins and the other is dropped, measured), so a second flag would have dropped a team or kernel
  permission hook. The guard is appended after the existing hook groups; permission rules and hooks of the launch, the user and the project all stay.
- Nothing is written to disk: it is a launch argument, not a config file. The hook script is the one shipped in the daemon's assets
  (`assets/plugins/openrig-core/hooks/scripts/rig-body-guard.cjs`); if it is missing, the launch is refused and nothing is typed into the pane.
- The hook runs the daemon's own node by absolute path (`process.execPath`, shell-quoted), like the team permission hook. A bare `node` failed open on a seat whose PATH has
  no node (measured on Claude 2.1.318: the command ran unguarded).
- OF-253: the hook is an inline `sh -c` wrapper around the guard, so the guard no longer fails open when it cannot run. Measured on Claude Code 2.1.319 (fake model server, private HOME):
  only exit 2 (or a deny decision) blocks a tool call; a missing interpreter (127), a missing script, exit 1, a SIGKILL and a timeout all let the command run. The wrapper therefore applies a
  degraded check of its own when node or the script is missing (a package directory or node replaced under a running seat), when the guard crashes or exits non-zero, and when it outruns a
  3 s watchdog (plain sh, no `timeout` binary needed; the hook timeout stays 5 s): a command that mentions `rig` AND holds a backtick or `$(` is refused with exit 2 and a message, everything
  else runs. **Cost of degraded mode:** a safe quoted-heredoc `rig send` whose text holds backticks is refused too until the seat is relaunched or restored; the message says to write the text to a
  file with a command that does not mention rig and send it with `--file <path>`. Residual: the `sh` binary itself missing, Claude killing the hook before the 3 s watchdog fires on a host so loaded
  that sh cannot start, and Claude versions other than 2.1.319 (not measured).
  Re-review (68f3b6c8) hardening of the wrapper: the hook command names `/bin/sh` by absolute path; the script starts with `set +e` (an inherited `SHELLOPTS=errexit` could end it on the guard's
  exit code) and prefixes PATH with `/usr/bin:/bin`; the degraded check uses shell builtins only (no grep), decodes the JSON escapes for backtick, `$`, r, i, g and strips quotes and backslashes
  before looking for the word `rig`, so `r""ig`, `r\ig` and `'r'ig` count (a hook text over 16 KB is not decoded and counts as mentioning rig when it holds a backtick or `$(`); a guard that
  ignores TERM is KILLed one second after the watchdog's TERM.
  Round 2 and 3: the degraded check decodes the JSON escapes, drops backslash-newline, quotes and backslashes, and refuses when the text holds a backtick or `$(` AND mentions rig: the substring `rig` anywhere, OR
  a guarded rig subcommand word (`send`, `queue`, `seat`, ... the guard's own tables) as a whole word (so `r$''ig send s "$(x)"` is refused, and a TAB, newline or CR between the pieces counts as a separator, not as nothing; "host" or "mode" next to a substitution is refused too, an accepted
  over-refusal while the guard is unavailable). It reads the command's value only (a cwd such as `.../openrig` does not count), is linear in plain sh (field splitting instead of per-occurrence loops; 0.17 s at the 16 KB
  limit on macOS `/bin/sh`), and over 16 KB with a backtick or `$(` the command is refused. The hook now also carries `onFailure: "block"` (Claude Code 2.1.317 and 2.1.319: a hook that fails to run, times out or is killed blocks the tool call):
  **a seat whose wrapper itself fails (for example `/bin/sh` missing) now refuses EVERY Bash call until it is relaunched or restored**, instead of running commands unguarded.
  The guard also reads a printf format and its arguments as the text it produces, `ssh host sh`, `bash /dev/stdin`, `source /dev/stdin` as shells that read the pipe, and `env -iS "<string>"`;
  a pipeline of shells is scanned once (40,000 `| sh` is linear).
- Not guarded: a Claude started outside OpenRig, or by a host whose daemon is older than this change; seats already running until they are relaunched or restored; Codex, OMP, and
  Claude tools other than `Bash`.
- Also in this unit (OF-249 review F1, `17d58da`; narrowed by OF-251): the script word given to `ssh`, `sh -c` or `eval` is judged in the local shell's quoting, so
  ``ssh host "rig send s '`x`'"`` is refused. Only a substitution that lands in the words (or the stdin) of a guarded rig command is refused: an unrelated one next to
  plain rig text, e.g. `ssh host "cd $(pwd) && rig send s hi"`, is allowed, as it is when run locally. A script given to `eval` in several words is read as one script
  (``eval rig send s "'`x`'"`` was not refused before OF-251).
- OF-251 review follow-ups, same guard: a rig command behind a leading substitution word (``$(true) rig send s hi $(date)``, ``$(command -v rig) send ...``) and behind `xargs`,
  `watch`, `find -exec`, `parallel`, `su -c`, `script`, `docker exec` or any other runner (any word `rig` followed by a guarded command among a runner's arguments) is judged as if it were run
  directly, locally and inside ssh / `sh -c` / `eval`. An unquoted here-document fed to a shell is expanded by this shell first, so a substitution inside its single quotes is refused too.
  The marker character is chosen per command from the private-use range and a literal U+E000 in a message is plain text. The mask is one linear pass; a script word with more than 20,000
  substitutions or 262,144 bytes (with a substitution) is not masked and is refused where it names a guarded rig command (Claude Code fails open on a hook that times out).
  Re-review (68f3b6c8) fixes: an unquoted here-document fed to a shell is scanned ONCE, as the text the shell hands on (substitutions run, `\$`, `` \` ``, `\\` unescaped), so nested
  `sh <<D1` / `sh <<D2` / ... is linear, not 2^depth (700 KB took 3.8 s, past the hook's watchdog, and an obfuscated `r""ig` slipped through the degraded check). `check()` now has a 1.5 s work
  budget; when it runs out, or the parse fails, or the command nests past the depth limit, is oversize or has an unterminated construct, the guard could not analyse it and
  **refuses any command that contains a backtick or `$(`, with no look for the word rig** (round 3: every spelling match of the name, quotes, backslashes, backslash-newline, was bypassed by another way
  to write it, e.g. `r$''ig` or `r"$(:)"ig` behind nine nested substitutions). The refusal says so in plain words: rewrite the command without substitutions, or send the text with `--file`. Only pathological
  or unparseable inputs get there, so the over-refusal is accepted. **Threat model:** this guard stops ACCIDENTAL shell expansion in message bodies; it is not a sandbox against a deliberately obfuscated
  command (whoever can write a command can run the substitution without rig at all). Residuals include run-time assembly (`rig${IFS}send`, `R=rig; $R send`, functions, positional parameters), ANSI-C
  quoting of the name (`$'\x72ig'`), globs and brace expansion that spell it (`./r?g`, `r{i,}g`), `tmux send-keys`, and a name AND subcommand both spelled apart in degraded mode.
  A shell or ssh that reads its script from a pipe is judged on what `echo`, `printf` or `cat <<EOF` print into it; `env -S "<string>"`, `watch "<string>"`, `script -c "<string>"` and a script string
  starting with a guarded rig command given to any other runner (`docker exec c "rig send s $(x)"`) are read as shell text. The `xargs` table entry is gone: the runner rule judges
  `xargs rig send ...` the same way (it was redundant). Still not modelled: a command assembled at run time (`rig${IFS}send`, `R=rig; $R send ...`, ANSI-C quoting of the name, a shell function or
  positional parameter that carries the text), `tmux send-keys` (types into another pane), and a script string that does not start with the rig command.
- OF-252: the launch-time merge fails closed on off-shape settings. A `PreToolUse` that is not an array, or `hooks` that is not an object, refuses the launch (it used to be
  replaced, dropping a caller's hook). `--settings=<json>` is recognised as a settings flag, counts toward exactly one, and is merged in its own form. A flag with no value, a value
  that is not a JSON object (a file path is not read) or malformed JSON refuses the launch with a clear error. No launch builder in the repo emits any of these today. The launch census
  now also finds `spawn("claude", ...)` (and its exec siblings) and `["claude", ...].join(" ")`.

### A `rig send` body with backticks or `$(...)` in double quotes is refused before the shell runs it (OF-249)

- The shell expands a command substitution before `rig` starts, so nothing inside `rig send` can stop it. In one run a double-quoted body ran an unbounded
  test suite in the repository; earlier ones ran `rig down` and pasted a whole `bd show` into a message. The guidance (OF-246) did not stop it, so the guard now
  sits in the agent harness, before the command runs.
- Pi seats: the pi-runner starts every Pi with `--extension <openrig-core>/pi/rig-body-guard.cjs`, which refuses a `bash` tool call with a command substitution
  (backticks or `$(...)`) in double quotes or unquoted in the text of `rig send`, `rig queue ...`, `rig broadcast`, `rig chatroom`, `rig stream`, and the other
  commands that carry free text, or in an unquoted here-document (`<<EOF`) or `echo`/`printf` piped into them. The model reads the refusal as the tool result: put the
  text in a quoted here-document, `rig send <session> --file - <<'EOF'` (`--body-file -` for `rig queue`). A runner that cannot find the file does not start Pi.
- Claude Code: `hooks/claude.json` of the `openrig-core` plugin gains a blocking `PreToolUse` hook on `Bash` that runs the same parser
  (`hooks/scripts/rig-body-guard.cjs`). **This alone protects no Claude seat**: it takes effect only where the plugin is installed in the Claude config, and it is
  not installed on the hosts measured. Claude seats are guarded by the launch-time delivery of OF-250 (above), not by the plugin. Claude tools other than `Bash`
  (a monitor-type tool, if enabled) do not match the hook.
- Safe forms are not touched: single-quoted text, a quoted here-document (`<<'EOF'`), `--file <path>`, `--file -` fed by a pipe or here-document, a `$` inside
  single quotes. Codex seats and `hc send` are not covered.

### A message sent to a seat whose agent dies can no longer run in a login shell (OF-200, hc)

- On herdr-core the core holds a `rig send` for 0.45 s to several seconds and checks only that the terminal is live when it writes. A seat's agent used
  to run under the login shell its terminal started with, so an agent that died inside that hold left a shell, which read the paste and the Enter and ran
  the message as a command (measured: every kill from 0 to 300 ms into the send, on zsh).
- The agent is now the terminal's own program. The launch line is `exec /bin/sh <script>`, which replaces the login shell in the same process, terminal and
  address; a classic Claude launch, which has to be sourced in the shell so an rc alias or function still resolves, ends the shell as its last step. When
  the agent ends, the terminal ends, and the core refuses the send as `finished` instead of typing it.
- A crashed seat now reads as a lost seat (`rig ps` shows it detached; restore relaunches it and resumes its conversation, as after a reboot) instead of a
  seat with an idle shell that a person had to decide about. Nobody gets a prompt in a seat's pane after its agent exits.
- OpenRig does not restart a lost seat on its own. `rig health --instance` now lists it as a `seat.lost` finding (critical when a message waits for it, warning
  otherwise), naming the seat, how many messages wait, and the command that brings it back on its own conversation, `rig launch <rig id> <logical id>`, or
  starts only that seat fresh. A seat stopped on purpose (`rig down`, `rig seat stop`), held by a restore, or in an archived rig raises nothing. `rig ps` and
  `rig seat status` no longer say "tmux session missing" for it: they say the agent and its terminal ended and give the same two commands.
- A resumed Claude or Codex whose terminal ends inside the resume settle window is reported gone (the seat is relaunched fresh when its conversation is
  missing), not unreadable or held.
- A seat respawned after the daemon restarted (`rig seat restart --keep-conversation` on a Codex launched this way) keeps its activity-hook token and the
  worktree shim first on PATH: the daemon rebuilds them from its own launch env, as a label cannot hold a token.
- `rig seat restart --keep-conversation` on a Codex launched this way reports pane shape `script_backed`: it stops Codex, waits for the terminal to end and
  respawns it with the resume command. A respawn carries the seat's own launch env. Seats launched before this build keep their login shell until they are
  launched again.
- The tmux host is unchanged: its shell stays above the agent.

### cmux support removed (hc cutover)

- OpenRig no longer drives cmux. Gone: the cmux adapter and provider, `POST /api/rigs/:rigId/cmux/launch`,
  `POST /api/rigs/:rigId/nodes/:logicalId/open-cmux`, `POST /api/rigs/:rigId/nodes/:logicalId/focus`,
  `GET /api/adapters/cmux/status`, the `cmux` runtime check, the `cmux_shell` and `cmux_daemon` checks in `rig doctor`,
  the `cmux:` line in `rig status`, the cmux buttons in the UI, and the `openrig-cmux` skill.
- Herdr is the only terminal provider. A request that names another provider, `cmux` included, gets
  `unknown_provider`; one that names none opens Herdr, with no fallback.
- The `cmux_workspace` and `cmux_surface` columns of `bindings` stay in the database (no migration was added or edited);
  nothing reads or writes them.

### Rig down with duplicate live sessions, and a seat with no cwd at restore (OF-116, OF-128, OF-125, fork)

- `rig down` ends a seat's older duplicate live sessions before it takes its `auto-pre-down` snapshot, so the snapshot
  records one running occupant and `rig up --existing` no longer fails that seat as an "Active-occupant ambiguity". An
  adopted older session is still left running, with its row ended.
- A launched older row that shares an adopted row's name no longer kills the adopted session (`rig down`, `rig remove`).
  `rig remove` says when older sessions were already killed before a newest-session failure, and stops warning about an
  adopted session it just killed.
- When a seat has no cwd of its own at restore, it is started in the cwd the snapshot saved for it, and the restore plan,
  `rig restore-check` and pre-restore validation judge that same folder. `rig restore-check` names an unusable folder only
  for a seat restore would actually start.
- A restore blocked by a tmux session it did not start now says so, and what to do, instead of a bare `duplicate`.

### Fresh seats re-read their rig's spec (OF-32, fork)

- A seat you ask to start fresh, by `rig seat launch --fresh` or by listing it with `rig up --existing --fresh <seat>`,
  takes its role, culture and startup files from the rig's recorded spec as it is now. Every other seat a restore
  starts fresh (by restore policy, with no history, rebuilt from a checkpoint) comes back on its own saved startup
  files exactly as before, without reading the spec. A spec library link is followed again,
  so a new persona release reaches the seat without archiving the rig. Only rigs created after migration `111`
  record a spec; older rigs replay each seat's saved startup files and say so in a warning.
- `--startup-from stored` (on `rig seat launch` and `rig up --existing`) replays the files saved by the seat's last
  successful launch instead. A resumed seat keeps its saved files either way.
- Each seat a restore starts fresh names its source in the restore result (`startupSource`), in the
  `restore.completed` event, and under the seat in `rig up` / `rig start`: the spec path and the agent version it
  moved from and to, the saved files, or the snapshot's copy.
- A seat listed with `--fresh` whose spec can no longer start it (moved, unparsable, a different runtime, agent or
  profile, a missing required file) is reported `failed` before its launch, with the reason and the per-seat
  `--startup-from stored` command; its siblings are restored. Seats not listed are never refused for their spec.
- A restore never writes a snapshot's older startup files over the seat's newer saved files.
- Behaviour change: a seat listed with `--fresh` on a restore no longer reinstalls catalog skills from its saved
  selection, as `rig seat launch --fresh` already did not (other fresh seats still do). Skills already in its working folder stay; a working folder that
  lost its skill folders does not get them back from a restore, and a new release's added skills are not installed
  by a re-read.

### Pi 1.3.0 is the qualified baseline (fork)

- OpenRig's tested Pi baseline moves from 0.87.1 to 1.3.0. A Pi older than 1.3.0 (including 0.87.1) now gets the
  "older than OpenRig's tested baseline" launch notice; launch still continues, and nothing is refused.
- Qualified on a scratch seat with Pi 1.3.0 and an `openai-codex` stored sign-in: the runner reached READY, two
  dependent turns answered, `rig down` then `rig up --existing` resumed the same Pi session file and the seat answered
  from memory, and the recorded usage (18 assistant turns, 45091 in / 902 out / 682752 cache-read tokens) equals a
  re-sum of the session file. No OpenRouter charge applies to `openai-codex` turns. This qualifies the supervised path only;
  unattended operation remains unverified.

### pda seats (fork)

- A rig-spec member can declare `runtime: pda` with a `pda: { agent, base_url }` block, and the seat is launchable: its
  pane runs OpenRig's pda runner, which drives that one existing agent on a loopback pda server. One agent is driven by
  one seat; a second launch or restore of the same agent is refused. Restore resumes the same agent. A pda seat has no
  fresh start, no handover and no startup content. See `docs/reference/rig-spec.md` ("pda seats").
- `rig seat pda-release <session> --reason <text>` retries a pda seat's held message once more (audited; it may
  deliver that message twice).
- `usage.pda_cost_facts` (off by default) lets pda seats report their agent's assistant-entry usage to
  `rig usage cost`.
- Migrations `115` (`nodes.pda_binding`) and `116` (`pda_usage_entries`).
- Exercised end to end against a fake pda server only. Not yet qualified against a real pda server.

## [0.6.10]

0.6.10 is a fix release, most of it from the community. Setup can be told
which agent harnesses a person uses, a resumed Claude seat whose session ID
changed proves and restores, sends reach Codex seats behind a launcher and
Claude seats showing a suggested prompt, restore puts back the guidance `rig
down` removed, and attach commands name the tmux server the daemon actually
uses. It is built from the commit tagged `v0.6.10`. The changes since 0.6.9:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). Two migrations run on the first start. `099` adds one partial
  index to the queue table (`idx_queue_items_recovery_tags`)
  ([#1073](https://github.com/mvschwarz/openrig/pull/1073)). `101` adds four
  empty columns to `sessions` for a resumed Claude conversation's new ID
  ([#1080](https://github.com/mvschwarz/openrig/pull/1080)). Neither changes
  existing data, and there is no migration `100`. openrig-core goes from 0.1.8
  to 0.1.9 ([#1080](https://github.com/mvschwarz/openrig/pull/1080)).
- Read `rig capture --lines N` as the last N lines, with stderr saying how
  many earlier lines were cut. In `--json`, `lines` is then the count returned,
  with new `requestedLines` and `omittedLines`. `--history-plus-pane` keeps the
  old N history lines plus the whole pane, and the old JSON without those two
  fields; without `--lines` nothing changes
  ([#1136](https://github.com/mvschwarz/openrig/pull/1136)).
- Expect compact `rig queue list`, `overdue` and `undelivered` rows to carry
  `summary`, and to leave out `body`, `evidenceRef`, `humanDetail`, `waiting`,
  `chainOfRecord`, `replyTo`, `humanQuestions` and `humanAnswers` entirely,
  instead of `null` or `""`. `fieldsElided` names them
  ([#1096](https://github.com/mvschwarz/openrig/pull/1096)).
- Expect `rig launch <rigId> <seat>` (or `--seats`) on a seat whose agent
  exited to a shell in its kept pane to return `attention_required` and exit
  1, naming the ways back, instead of reporting it already running
  ([#1070](https://github.com/mvschwarz/openrig/pull/1070)).
- Expect `rig up <rig> --existing` to report the rig `partially_restored` and
  exit 1 when a seat is still missing part of its OpenRig guidance; the node
  lists `guidanceGaps` ([#1068](https://github.com/mvschwarz/openrig/pull/1068)).
- Read `lastNudgeResult` as `claimed` on a claimed row whose wake wasn't
  confirmed; the recorded value is in the new `lastNudgeWireResult`
  ([#1094](https://github.com/mvschwarz/openrig/pull/1094)).
- Expect `rig chatroom history` without `--after` or `--since` to return the
  newest messages, still listed oldest first; `--after` and `--since` still
  page forward ([#1057](https://github.com/mvschwarz/openrig/pull/1057)).

### Highlights

- Choose the harnesses at setup with `rig setup --providers claude`, `codex`,
  `both` or a comma list. One not chosen isn't installed or checked and reads
  `skipped`, never failed. The first hour also stops echoing tmux's
  "error connecting to …" at daemon start, and the next steps say the remaining
  steps are part of the install ([#1065](https://github.com/mvschwarz/openrig/pull/1065)).
- Prove a resumed Claude seat whose conversation continued under a new
  session ID, when its first SessionStart hook from the launched process
  reports `source: "resume"`. It restores as `resumed` and sends without the
  "launch identity differs" warning. Resume commands now carry
  `OPENRIG_RESUME_LAUNCH`, and the plugin must be 0.1.9
  ([#1080](https://github.com/mvschwarz/openrig/pull/1080)).
- Deliver `rig send` and queue wakes to a Codex seat whose `codex` is a
  launcher that starts Codex as a child; the deepest `codex` on one process
  chain counts as the seat ([#1088](https://github.com/mvschwarz/openrig/pull/1088)).
- Treat Claude's faint suggested prompt in an empty input box as empty, not
  as a person's draft, so a send to that idle seat isn't refused as
  `prompt_draft`. Typed text is still refused
  ([#1139](https://github.com/mvschwarz/openrig/pull/1139)).
- Put back the OpenRig guidance blocks `rig down` removed from `CLAUDE.md`,
  `CLAUDE.local.md` or `AGENTS.md` before a resumed seat starts, without
  touching the person's own text ([#1068](https://github.com/mvschwarz/openrig/pull/1068)).
- Name the daemon's tmux server in every printed attach command (`-L <name>`
  or `-S <path>`) when it runs on a non-default socket; the default server's
  commands are unchanged ([#1083](https://github.com/mvschwarz/openrig/pull/1083)).
- Report a seat's wake result and any claim from `rig queue create --verify`
  as soon as one is recorded, as `outcome`, `wakeResult` and `claim`, instead
  of `still-pending` after 30 seconds
  ([#1029](https://github.com/mvschwarz/openrig/pull/1029)).
- Start the daemon for the first time after a timed-out health probe when the
  port is free, as on WSL2; refuse only when the port is really held, naming
  `--port` ([#1061](https://github.com/mvschwarz/openrig/pull/1061)).

### Seats and restore

- Show a seat whose tmux session is confirmed gone as `detached`, with
  activity reason `session_missing`, and say in `rig ps --nodes` and `rig seat
  status` to restore or relaunch it; the stored status isn't rewritten
  ([#1074](https://github.com/mvschwarz/openrig/pull/1074)).
- Read a Codex usage-limit banner as activity `unknown` with reason
  `usage_limit` instead of idle; `rig provider signals` can show a
  provider-event signal for that seat's account that allows a switch decision
  ([#973](https://github.com/mvschwarz/openrig/pull/973)).
- Accept a rig name in `rig add`, as `rig down` does; a name shared by two
  active rigs is refused with `rig_ambiguous` and the candidates
  ([#1027](https://github.com/mvschwarz/openrig/pull/1027)).
- Say why `rig start` skipped an existing kernel and how to bring it back
  (`rig up kernel --existing`) ([#1060](https://github.com/mvschwarz/openrig/pull/1060)).
- Refuse a restore's proof from a launcher that isn't Claude when the Claude
  it starts names a different conversation; such a seat reads `attention_required`
  instead of a false resume ([#1091](https://github.com/mvschwarz/openrig/pull/1091)).
- Keep a Codex seat's last context reading when the newest usage record holds
  only quota numbers ([#1124](https://github.com/mvschwarz/openrig/pull/1124)).
- Keep git metadata paths that end in a space or tab in a fresh Codex launch's
  `--add-dir` ([#1134](https://github.com/mvschwarz/openrig/pull/1134)).

### Sends and queue

- Stop the queue's recovery and stuck-sweep lookups scanning every row
  ([#1073](https://github.com/mvschwarz/openrig/pull/1073)).
- Match `rig view show <lens> --rig <name>` as a literal session suffix, so
  `_` and `%` in a rig name are no longer wildcards, in all seven lenses
  that filter by rig
  ([#1126](https://github.com/mvschwarz/openrig/pull/1126),
  [#1165](https://github.com/mvschwarz/openrig/pull/1165)).
- Match `rig ask` chat keywords such as `config.json` or `C++` literally
  ([#1127](https://github.com/mvschwarz/openrig/pull/1127)).
- Read CRLF queue files in `rig heartbeat`
  ([#1120](https://github.com/mvschwarz/openrig/pull/1120)), and pick its
  latest proof with a timestamp that names no zone read as UTC
  ([#1121](https://github.com/mvschwarz/openrig/pull/1121)).

### Slack

- Reply once in the thread when a decision click isn't recorded, saying why
  and, where it helps, to answer in words. A recorded click still gets its
  usual reply. Best effort; it needs the Slack bot token
  ([#1067](https://github.com/mvschwarz/openrig/pull/1067)).

### Terminal and attach

- Open a terminal view in cmux when a caller of the daemon's terminal API
  names no provider and Herdr isn't available, and say so. `rig terminal open`
  without `--provider`, and the TUI's "Open terminals", still open Herdr, or
  plain tmux when Herdr is missing, never cmux; the TUI's preview now asks for
  the same provider as the window it opens
  ([#1071](https://github.com/mvschwarz/openrig/pull/1071), [#1167](https://github.com/mvschwarz/openrig/pull/1167)).
- Recognise a tmux started inside a Herdr pane by Herdr's own markers, so
  `rig terminal open --window` opens in the current Herdr
  ([#1130](https://github.com/mvschwarz/openrig/pull/1130)).

### CLI output

- Return 400, not 500, for a `?limit=` that isn't a number
  ([#586](https://github.com/mvschwarz/openrig/pull/586)).
- Print the daemon's error as JSON from `rig usage top --json` and `rig usage
  series --json` ([#1075](https://github.com/mvschwarz/openrig/pull/1075)), and
  have `rig usage top` read every sample in its window
  ([#1116](https://github.com/mvschwarz/openrig/pull/1116)).
- Show the instance and packet the daemon returns in `rig workflow
  instantiate` and `rig workflow project`
  ([#1102](https://github.com/mvschwarz/openrig/pull/1102)).
- Keep a line ending in `%`, and drop a repeated prompt, in `rig transcript
  --tail` ([#1104](https://github.com/mvschwarz/openrig/pull/1104)).
- Ignore `--json` after `--` when printing an error
  ([#1106](https://github.com/mvschwarz/openrig/pull/1106)), and print the
  daemon's error from `rig env` instead of a JavaScript one
  ([#1115](https://github.com/mvschwarz/openrig/pull/1115)).
- End a truncated file read at a whole UTF-8 character, with
  `truncatedAtBytes` saying where ([#1119](https://github.com/mvschwarz/openrig/pull/1119)).

### TUI

- Count CR+LF as one Enter ([#1111](https://github.com/mvschwarz/openrig/pull/1111)),
  keep an emoji whole at a wrap ([#1112](https://github.com/mvschwarz/openrig/pull/1112)),
  page directory listings in Local reading by 10 with PageUp and PageDown
  ([#1113](https://github.com/mvschwarz/openrig/pull/1113)), and skip fenced
  examples when opening a file at a heading
  ([#1114](https://github.com/mvschwarz/openrig/pull/1114)).

### Scope and progress

- Add a progress row only under a matching `##` heading
  ([#1107](https://github.com/mvschwarz/openrig/pull/1107)), and update
  frontmatter only inside its exact `---` delimiters
  ([#1110](https://github.com/mvschwarz/openrig/pull/1110)).
- Report a capability delta expired only when its successor is a readable
  file ([#1123](https://github.com/mvschwarz/openrig/pull/1123)).
- Ignore headings and checkboxes inside fenced examples in a slice's detail
  panes ([#1125](https://github.com/mvschwarz/openrig/pull/1125)) and in the
  progress tree ([#1128](https://github.com/mvschwarz/openrig/pull/1128)).

### Guidance

- Keep a team's own first steps and checks from stopping for approval: plain
  `rig` commands, the file tool instead of a heredoc, and the project's test
  command first ([#1082](https://github.com/mvschwarz/openrig/pull/1082)).
- Have the operator say what launching a team into the person's folder
  changes for their own agent there, before they agree
  ([#1086](https://github.com/mvschwarz/openrig/pull/1086)), and tell the person
  which seat is waiting on a prompt and what it asks
  ([#1087](https://github.com/mvschwarz/openrig/pull/1087)).
- Look for a managed guidance block's closing marker only after its opening
  one in `rig package install`
  ([#1135](https://github.com/mvschwarz/openrig/pull/1135)).

### Off by default

- Add `queue.wake_human_rung`: `explicit-only` keeps the wake ladder's last
  escalation off the person's Slack unless the row is addressed to a person;
  the default, `always`, changes nothing
  ([#1090](https://github.com/mvschwarz/openrig/pull/1090)).

### Dependency and install-script changes

- No npm dependency or lockfile change beyond OpenRig's own version, the same
  `postinstall`, and the same `node >=22`.

### Tests and repository checks

- Add a scenario for the `rig up` round trip
  ([#1092](https://github.com/mvschwarz/openrig/pull/1092)); keep the docs guard
  exact on unusual file names ([#1105](https://github.com/mvschwarz/openrig/pull/1105))
  and the portability report on header-shaped added text
  ([#1108](https://github.com/mvschwarz/openrig/pull/1108)); list same-second
  bootstrap runs newest first in `GET /api/bootstrap`
  ([#1132](https://github.com/mvschwarz/openrig/pull/1132)).

## [0.6.9]

0.6.9 is a quick fix release for what people meet in their first hour and in
the Slack channel: a Slack connection that stops delivering is caught and
replaced, a typed Slack answer is kept, Slack status shows what waits to be
retried, a kernel that recovered reads ready, and a cross-host send or a long
chatroom wait no longer reports failure when the work went through. It is
built from the commit tagged `v0.6.9`. The changes since 0.6.8:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). Migration `098` adds an index on `(qitem_id, transition_id)`
  to the queue's transition history, and openrig-core stays at 0.1.8.
- Stamp the work tree named by `rig scope <tier> approve --workspace <path>`,
  and refuse a named workspace with no `missions/` folder instead of stamping
  the configured one ([#997](https://github.com/mvschwarz/openrig/pull/997)).
- Give a cross-host `rig send --host` to an http-registered host a 30-second
  request budget, plus any `--wait-for-idle` time, and report a send that may have arrived as
  `remote-outcome-unknown` ("Delivery UNCONFIRMED", exit 1) with the check to
  run before any resend; only a host never reached reads as unreachable
  ([#1048](https://github.com/mvschwarz/openrig/pull/1048)).

### Highlights

- Keep a typed Slack reply to a decision with structured questions in
  `humanAnswers`, as a tagged typed reply placed under the first unanswered
  question; typed text that matches an option's ID is never read as a click,
  and closing still isn't approval ([#1045](https://github.com/mvschwarz/openrig/pull/1045)).
- Show in `rig slack status` how many retained inbound retry records wait,
  covering messages, reactions and click answers, or that the count is unknown
  and why ([#1036](https://github.com/mvschwarz/openrig/pull/1036)).
- Drop a retained Slack alert, replayed at gateway start, whose row has left
  the active states, and record why on the row; open rows' alerts,
  decision-resolved notices and digests still post ([#1051](https://github.com/mvschwarz/openrig/pull/1051)).
- Detect a Slack Socket Mode connection that stays open while events stop,
  by server pings and by the echo of OpenRig's own posts, and replace it,
  opening the new connection first and at most once every 5 minutes. Name the
  delivery state beside "connected" in `rig slack status` and the connections
  view ([#1052](https://github.com/mvschwarz/openrig/pull/1052)).
- Report a kernel ready once every declared seat recovered from a failed start,
  with the earlier failure on its own line in `rig status` and as
  `last_boot_failure` from `/api/kernel/status`; list each kernel seat once
  ([#1044](https://github.com/mvschwarz/openrig/pull/1044)).
- Keep a long `rig chatroom wait` going through a slow or restarting daemon
  until its `--timeout` ([#1047](https://github.com/mvschwarz/openrig/pull/1047)).

### Dependency and install-script changes

- No npm dependency or lockfile change beyond OpenRig's own version, the same
  `postinstall`, and the same `node >=22`.

### Seats

- Recognise a Nix-wrapped Claude Code as the seat runtime, so its seats read
  `running` ([#1053](https://github.com/mvschwarz/openrig/pull/1053)).

### Off by default

- Add the refocus work packet, off by default; no change unless enabled
  ([#1043](https://github.com/mvschwarz/openrig/pull/1043)).

### Docs

- Say that `rig launch` takes a rig ID, from `rig ps --json`, in the capability
  map and the what-changed note.

## [0.6.8]

0.6.8 is mostly fixes, most of them from the community: one skill being edited
in the managed catalog no longer stops every seat's skills, a launch plan can
never start a seat, Slack replies stay in their thread, and a workflow that
could never finish is caught at validate. It is built from the commit tagged
`v0.6.8`. The changes since 0.6.7:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). There are no migrations, and openrig-core stays at 0.1.8.
- Move the TUI's footer toggle to `F`, and the selected Scopes view's
  mini-requirements and narrative keys to `M` and `N`, so `find`, `feed`,
  `mission`, `narrative` and `needs` type whole on an empty command line
  ([#1020](https://github.com/mvschwarz/openrig/pull/1020)). Move the selection down and up with `j` and `k` on an empty
  line ([#1019](https://github.com/mvschwarz/openrig/pull/1019)).
- Report `step_cannot_finish` from `rig workflow validate`, and refuse to
  instantiate, when no allowed exit can finish a step or route onward. An
  allowed mapped exit is valid; in a dependency graph, `handoff` can finish a
  sink without a next step. A spec that validated on 0.6.7 can be refused now
  ([#1012](https://github.com/mvschwarz/openrig/pull/1012)).
- Report a selected skill skipped for uncommitted catalog content with exit 1
  from `rig context work-install --runtime <runtime>` and `rig skill loadout
  --runtime <runtime>`. Inspection is the default; applying with
  `--apply-skills` or `--apply`, respectively, still reconciles the remaining
  clean skills ([#1031](https://github.com/mvschwarz/openrig/pull/1031)).
- Refuse `rig launch --plan` against a daemon older than 0.5.9, which would
  ignore the plan and launch ([#1024](https://github.com/mvschwarz/openrig/pull/1024)).

### Highlights

- Skip a managed catalog skill with uncommitted or untracked content by itself,
  with a named warning, instead of making the whole catalog unavailable for `rig
  context work-install`, `rig up`, launch and restore preflight. A seat keeps
  the copy it already has until the catalog change is committed or restored and
  a later applied projection refreshes it, no runtime gets the uncommitted
  files, and launch only warns. Uncommitted `catalog.yaml` still makes the
  catalog unavailable ([#1031](https://github.com/mvschwarz/openrig/pull/1031)).
- Preview a single seat's launch with `rig launch <rig> <seat> --plan`, locally
  or over `--host` ([#1023](https://github.com/mvschwarz/openrig/pull/1023)). Read the daemon's version before any plan, and
  exit non-zero, naming `rig ps --nodes -A`, when an answer isn't a plan but
  shows the daemon acted ([#1024](https://github.com/mvschwarz/openrig/pull/1024)).
- Post an agent's `--human-intent update --reply-to <reply row>` answer in the
  Slack thread where the person replied; the `messaging-the-human` skill says
  how ([#1021](https://github.com/mvschwarz/openrig/pull/1021)). Wait out a Slack rate limit of 10 seconds or less and retry
  the post once ([#1026](https://github.com/mvschwarz/openrig/pull/1026)). Keep the bot token on Slack's hosts inside the
  private-file download itself ([#1006](https://github.com/mvschwarz/openrig/pull/1006)).
- Deliver the turn boundary, restore request and read-depth audit to a Claude
  seat that stays quiet after a managed `/compact`, instead of waiting for its
  next turn. Each stage still waits for an idle screen ([#1035](https://github.com/mvschwarz/openrig/pull/1035)).

### Dependency and install-script changes

- No npm dependency or lockfile change beyond OpenRig's own version, the same
  `postinstall`, and the same `node >=22`.
- Finish the CLI and TUI build output with `scripts/prepare-workspace-build.mjs`
  instead of `chmod`, `mkdir` and `cp`, so building from source no longer needs
  POSIX shell tools; not yet run on Windows. Originally contributed by
  @dajiaohuang in #956 ([#1033](https://github.com/mvschwarz/openrig/pull/1033)).

### Launch, seats, queue and scope

- Confirm a Claude seat's identity when it was launched with `--remote-control`
  ([#1025](https://github.com/mvschwarz/openrig/pull/1025)). Save `rig down`'s recovery snapshot even when finding one seat's
  resume details fails ([#1030](https://github.com/mvschwarz/openrig/pull/1030)).
- Show a handed-off task's summary, on one line of up to 120 characters, in its
  wake ([#1028](https://github.com/mvschwarz/openrig/pull/1028)).
- Accept slice folders numbered 100 and above in `rig scope audit` ([#1016](https://github.com/mvschwarz/openrig/pull/1016)).
  Keep a leading UTF-8 byte-order mark in `rig proof add --file` ([#270](https://github.com/mvschwarz/openrig/pull/270)).

### Docs

- Add a topology naming reference and point the rig spec, bundle and authoring
  guides to it ([#1000](https://github.com/mvschwarz/openrig/pull/1000)). Bring the architecture and CLI reference docs to
  0.6.7 ([#1015](https://github.com/mvschwarz/openrig/pull/1015)).

## [0.6.7]

0.6.7 is about the first hour: after install or start, the agent opens the
OpenRig TUI and the kernel's operator for you, laid out for your terminal, and
the operator asks fewer permission questions. It is built from the commit
tagged `v0.6.7`. The changes since 0.6.6:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). The first start runs two migrations, the team install folder
  ([#901](https://github.com/mvschwarz/openrig/pull/901)) and the Slack thread-part map ([#947](https://github.com/mvschwarz/openrig/pull/947)); installs openrig-core 0.1.8,
  which running seats pick up at their next launch ([#928](https://github.com/mvschwarz/openrig/pull/928), [#965](https://github.com/mvschwarz/openrig/pull/965), [#972](https://github.com/mvschwarz/openrig/pull/972), [#975](https://github.com/mvschwarz/openrig/pull/975)); and
  copies the `rigs` and `refocusing` skills into `~/.claude/skills` and
  `~/.agents/skills`, refreshed on every upgrade, leaving a skills.sh copy of
  `rigs` alone ([#967](https://github.com/mvschwarz/openrig/pull/967), [#928](https://github.com/mvschwarz/openrig/pull/928)).
- Install herdr by default in `rig setup` on macOS and Linux with herdr's own
  installer (`--no-herdr` declines; a failed install falls back to plain tmux),
  offer Ghostty on a Mac (`--ghostty`, `--no-ghostty`), and stop installing or
  configuring cmux. `rig setup --json` drops `cmux_install` and adds
  `herdr_install` and `ghostty_install` ([#936](https://github.com/mvschwarz/openrig/pull/936)).
- Open a desktop window by default from `rig terminal open <view>`; pass
  `--provider herdr|cmux` to add tiles to an open workspace ([#954](https://github.com/mvschwarz/openrig/pull/954)). Lay out the
  default `saved:kernel` view by terminal width; a saved `kernel` view still
  wins ([#978](https://github.com/mvschwarz/openrig/pull/978), [#998](https://github.com/mvschwarz/openrig/pull/998)). Use a personal herdr config unchanged ([#969](https://github.com/mvschwarz/openrig/pull/969), [#998](https://github.com/mvschwarz/openrig/pull/998)).
- Check Claude Code and Codex installs, and a login or configured provider
  credential, in `rig doctor`, with four new rows, and exit 1 when either is
  missing or has neither, including an unused harness. A pass means a local
  credential is available ([#924](https://github.com/mvschwarz/openrig/pull/924)).
- Default `agents.advisor_session` to the kernel's advisor seat, and target the
  seat's own rig in `rig restore-packet write` ([#937](https://github.com/mvschwarz/openrig/pull/937)). Name bundles after
  `rig.yaml`'s `name` in `rig bundle create` and `rig up <link>` ([#985](https://github.com/mvschwarz/openrig/pull/985)). Fire a
  periodic reminder one interval after registration ([#860](https://github.com/mvschwarz/openrig/pull/860)). Resolve `rig
  package` paths and `--target .` from the caller's folder ([#754](https://github.com/mvschwarz/openrig/pull/754)). Turn off
  Codex's startup update check for managed launches ([#986](https://github.com/mvschwarz/openrig/pull/986)).
- Rewrite a Claude seat's status-line command with quoted paths ([#852](https://github.com/mvschwarz/openrig/pull/852)) and move
  its activity relay to `$OPENRIG_HOME/state/claude-activity-hooks/` ([#870](https://github.com/mvschwarz/openrig/pull/870)) at
  its next launch. Add a command hook to Claude team seats' launch settings
  ([#927](https://github.com/mvschwarz/openrig/pull/927)) and to the kernel's Claude seats, with a wider allowance ([#983](https://github.com/mvschwarz/openrig/pull/983)); no
  settings file is written.

### Highlights

- Open the OpenRig TUI and operator as the step after install or start, with
  `rig terminal open saved:kernel --window`: the operator leads under 120
  columns, the dashboard and operator share the first tab from 120, and the
  advisor has its own tab ([#978](https://github.com/mvschwarz/openrig/pull/978), [#998](https://github.com/mvschwarz/openrig/pull/998)). Open in the caller's terminal: a herdr
  `openrig kernel` space, a new Terminal window copying your front window's size
  when available, a Ghostty tab, or from Claude Desktop, iTerm or VS Code on a
  Mac a new Ghostty or Terminal window at the app's default size; on Linux GNOME
  Terminal, Konsole or xterm at a readable size ([#952](https://github.com/mvschwarz/openrig/pull/952), [#970](https://github.com/mvschwarz/openrig/pull/970), [#998](https://github.com/mvschwarz/openrig/pull/998)). Reuse an
  open herdr view ([#957](https://github.com/mvschwarz/openrig/pull/957)) and never resize existing windows ([#958](https://github.com/mvschwarz/openrig/pull/958)). Without a
  display, say why and print the command to run ([#954](https://github.com/mvschwarz/openrig/pull/954), [#970](https://github.com/mvschwarz/openrig/pull/970)). Use the same
  launcher for the TUI's **Open terminals**, with attach commands when no window
  can open ([#959](https://github.com/mvschwarz/openrig/pull/959)). Point help, setup and onboarding at the command ([#950](https://github.com/mvschwarz/openrig/pull/950)).
- Carry the install-to-operator route in the `rigs` skill: finish the install,
  hand over the goal, folder and branch, relay the operator's questions, and
  give a command when no window opens; drop the macOS-prompt warning ([#909](https://github.com/mvschwarz/openrig/pull/909),
  [#964](https://github.com/mvschwarz/openrig/pull/964), [#971](https://github.com/mvschwarz/openrig/pull/971), [#982](https://github.com/mvschwarz/openrig/pull/982), [#988](https://github.com/mvschwarz/openrig/pull/988)).
- Publish a one-command install with a stable link and a `--dry-run` preview
  ([#917](https://github.com/mvschwarz/openrig/pull/917)). Tell an installing agent to show a refusal from its own permission
  rules instead of reporting a failure ([#950](https://github.com/mvschwarz/openrig/pull/950)).
- Run lifecycle help (`--help`, `-h`) and common spellings of allowed commands
  without a prompt in Claude team seats; lifecycle actions still ask ([#927](https://github.com/mvschwarz/openrig/pull/927)).
  Allow the kernel operator's routine inspection commands and WebFetch ([#983](https://github.com/mvschwarz/openrig/pull/983)),
  read `/rigs` pages with WebFetch ([#994](https://github.com/mvschwarz/openrig/pull/994)), and run first-boot checks as separate
  commands ([#932](https://github.com/mvschwarz/openrig/pull/932)). Match setup's permission text to the team default ([#916](https://github.com/mvschwarz/openrig/pull/916)), and
  point prompt-weary users to the workshop team ([#939](https://github.com/mvschwarz/openrig/pull/939)).
- Refuse a `rig send` or wake to a Claude seat whose unrecognised screen follows
  a hook saying it is waiting for a person, and escalate the wake ([#1001](https://github.com/mvschwarz/openrig/pull/1001)). Keep
  a seat waiting at an approval counted as needing attention after a daemon
  restart ([#885](https://github.com/mvschwarz/openrig/pull/885)).
- Add `rig slack channel-map list|set|remove` for a channel per rig or seat,
  checked by `rig slack verify` and shown in the TUI ([#944](https://github.com/mvschwarz/openrig/pull/944)). Deliver an emoji
  reaction on any message posted for an ask to the asking seat ([#931](https://github.com/mvschwarz/openrig/pull/931), [#947](https://github.com/mvschwarz/openrig/pull/947)).
  Post a long ask as numbered thread replies, and tell the seat when it still
  can't be posted ([#929](https://github.com/mvschwarz/openrig/pull/929)). Route "Also send to #channel" replies ([#910](https://github.com/mvschwarz/openrig/pull/910)). Retry a
  Slack socket that fails or stalls while opening ([#942](https://github.com/mvschwarz/openrig/pull/942)).
- Ship a what-changed note for agents, `rig context get reference/whats-new.md`,
  read by the `openrig-upgrade` skill's last step ([#934](https://github.com/mvschwarz/openrig/pull/934), [#1010](https://github.com/mvschwarz/openrig/pull/1010)). Refresh the
  capability map for 0.6.6 ([#905](https://github.com/mvschwarz/openrig/pull/905)) and 0.6.7 ([#1010](https://github.com/mvschwarz/openrig/pull/1010)).
- Let `rig seat handover` run again on the same seat ([#987](https://github.com/mvschwarz/openrig/pull/987)). Teach seats to
  write their recap with `rig context recap-write` before a handover ([#1002](https://github.com/mvschwarz/openrig/pull/1002)),
  and include a Codex predecessor's messages in the recap ([#848](https://github.com/mvschwarz/openrig/pull/848)). Deliver
  refocus with the restore request, also when wrapped as pasted text, and post
  one stream issue after three failures in a row ([#928](https://github.com/mvschwarz/openrig/pull/928), [#972](https://github.com/mvschwarz/openrig/pull/972), [#975](https://github.com/mvschwarz/openrig/pull/975)). Move a
  finished restore map into place from the daemon ([#965](https://github.com/mvschwarz/openrig/pull/965)).
- Publish the built-in starter and factory leads' rosters at first start ([#918](https://github.com/mvschwarz/openrig/pull/918)).
  Show each first-team choice's graph in the shared TUI ([#948](https://github.com/mvschwarz/openrig/pull/948)). Name the file in
  each `rig bundle check` finding ([#985](https://github.com/mvschwarz/openrig/pull/985)). Retrieve shallowly by default in `rig
  context add --git`, falling back to a full clone with a warning when the
  server refuses, and name `openrig-registry` for submissions ([#951](https://github.com/mvschwarz/openrig/pull/951)).

### Behaviour changes

- Back up and replace conflicting files on a bundle reinstall only in the team's
  recorded install folder ([#901](https://github.com/mvschwarz/openrig/pull/901)). Always run the bundle safety check, even with
  `--skip-version-check --force` ([#876](https://github.com/mvschwarz/openrig/pull/876)). Return HTTP 400 with a `code` for a
  conflicting-file install refusal, and 409 with codes for the others ([#926](https://github.com/mvschwarz/openrig/pull/926)).
- Clear a claimed task's blocker; `rig queue update <id> --state blocked`
  without `--blocked-on` reuses it ([#761](https://github.com/mvschwarz/openrig/pull/761)). Show a parked task's real wake time,
  never 1970 ([#946](https://github.com/mvschwarz/openrig/pull/946)). Print an error for an invalid `--wake-after` such as `7d`
  ([#945](https://github.com/mvschwarz/openrig/pull/945)).
- Rerun the steps that depend on a sent-back step when it completes again
  ([#817](https://github.com/mvschwarz/openrig/pull/817)). Refuse `rig workflow resume --occurrence` with no matching failure
  ([#757](https://github.com/mvschwarz/openrig/pull/757)). Exit 3 from `rig workflow run` and `watch` for an aborted run ([#847](https://github.com/mvschwarz/openrig/pull/847)).
  Use the workflow file in the caller's folder ([#845](https://github.com/mvschwarz/openrig/pull/845)).
- Exit 2 from `rig down --host` when the remote teardown reports errors ([#756](https://github.com/mvschwarz/openrig/pull/756)),
  and print each agent's last known activity before human-mode `rig down` stops
  them ([#922](https://github.com/mvschwarz/openrig/pull/922)). Exit 1 from `rig chatroom wait` at its deadline ([#968](https://github.com/mvschwarz/openrig/pull/968)). Refuse a
  `rig chatroom history --since` value SQLite can't read ([#930](https://github.com/mvschwarz/openrig/pull/930)), and escape C1
  control characters in its error ([#991](https://github.com/mvschwarz/openrig/pull/991)). Pass `rig skill audit` on a clean
  install, with new `--json` fields ([#807](https://github.com/mvschwarz/openrig/pull/807)). Report malformed pods, members and
  edges as validation errors ([#846](https://github.com/mvschwarz/openrig/pull/846)). Say OpenRig supports one configured human
  in `rig gateway human` messages ([#961](https://github.com/mvschwarz/openrig/pull/961)).
- Read `attention_required` for a running seat whose pane fails its identity
  check, keep the stored result in `storedStartupStatus`, and name the verdict
  in `rig restore-check` ([#940](https://github.com/mvschwarz/openrig/pull/940)).
- End a context section at an empty heading, and stop an inline triple-backtick
  span from hiding later headings ([#962](https://github.com/mvschwarz/openrig/pull/962)).
- Check a mission's folded rung against `arrangement.source.integration_ref`
  when `mission.yaml` declares it ([#682](https://github.com/mvschwarz/openrig/pull/682)).

### Dependency and install-script changes

- npm dependencies: none added, removed or changed; only OpenRig's own versions
  moved to 0.6.7 ([#1005](https://github.com/mvschwarz/openrig/pull/1005)). Node requirement unchanged (`node >=22`).
- Install scripts: unchanged (`postinstall: node scripts/check-abi.mjs`).
- `rig setup` runs herdr's installer (`curl -fsSL https://herdr.dev/install.sh |
  sh`) unless `--no-herdr`, runs `brew install --cask ghostty` only with
  `--ghostty`, and no longer installs cmux ([#936](https://github.com/mvschwarz/openrig/pull/936)).
- The repository's `scripts/install.sh` (not in the package) is published with a
  stable link ([#917](https://github.com/mvschwarz/openrig/pull/917)); its closing and plan text changed ([#916](https://github.com/mvschwarz/openrig/pull/916), [#950](https://github.com/mvschwarz/openrig/pull/950)).
- Database: migrations `096_rig_install_root` ([#901](https://github.com/mvschwarz/openrig/pull/901)) and `097_thread_part_map`
  ([#947](https://github.com/mvschwarz/openrig/pull/947)).
- Bundled plugin: openrig-core 0.1.8 ([#928](https://github.com/mvschwarz/openrig/pull/928), [#965](https://github.com/mvschwarz/openrig/pull/965), [#972](https://github.com/mvschwarz/openrig/pull/972), [#975](https://github.com/mvschwarz/openrig/pull/975)).
- Files written outside the project: the `rigs` and `refocusing` skills ([#967](https://github.com/mvschwarz/openrig/pull/967),
  [#928](https://github.com/mvschwarz/openrig/pull/928)), a refocus health file under `$OPENRIG_HOME/refocus/` ([#928](https://github.com/mvschwarz/openrig/pull/928)), the Claude
  activity relay under `$OPENRIG_HOME/state/claude-activity-hooks/` ([#870](https://github.com/mvschwarz/openrig/pull/870)), and
  a private herdr config only when you have none ([#998](https://github.com/mvschwarz/openrig/pull/998)). Exclude generated
  `.codex/plugins/shared:openrig-core/` files in `.git/info/exclude` ([#919](https://github.com/mvschwarz/openrig/pull/919)).

### Kernel, setup and first run

- Explain a Codex seat that needs a newer Codex and offer to update it ([#916](https://github.com/mvschwarz/openrig/pull/916)).
  Give the order for stopping everything, kernel last, then `rig daemon stop`
  ([#932](https://github.com/mvschwarz/openrig/pull/932)). Drop retired team names from help and guides ([#935](https://github.com/mvschwarz/openrig/pull/935)).

### Claude, Codex and Pi

- Read a Claude seat's session correctly with inline permission settings, fixing
  0.6.6's known issue [#921](https://github.com/mvschwarz/openrig/issues/921) ([#933](https://github.com/mvschwarz/openrig/pull/933)). Quote the Claude resume token ([#798](https://github.com/mvschwarz/openrig/pull/798)). Keep
  `$$` and similar literal in rewritten managed blocks ([#908](https://github.com/mvschwarz/openrig/pull/908)).
- Report a late Codex sign-in or client notice at restore, and retry fresh on a
  late "no saved session" ([#759](https://github.com/mvschwarz/openrig/pull/759)). Find a Codex conversation when its home path
  has spaces ([#851](https://github.com/mvschwarz/openrig/pull/851)).
- Report the Pi version and a seat's credential readiness before launch ([#938](https://github.com/mvschwarz/openrig/pull/938)).
  Forward `MINIMAX_API_KEY` to `minimax/<id>` Pi seats when allowlisted ([#891](https://github.com/mvschwarz/openrig/pull/891)).

### Launch, seats and terminal

- Restore a fresh-launched seat after a clean `rig down` ([#955](https://github.com/mvschwarz/openrig/pull/955)). Keep a plugin
  skill copy whose remembered source can no longer be projected, with a
  `plugin_skill_kept` warning, instead of failing the launch; a seat selecting
  that plugin refreshes it at its next launch ([#819](https://github.com/mvschwarz/openrig/pull/819)). Look up names containing
  `%` correctly ([#844](https://github.com/mvschwarz/openrig/pull/844)). Keep tmux session names with `|` or edge spaces ([#752](https://github.com/mvschwarz/openrig/pull/752)),
  and read launch settings from the exact session ([#755](https://github.com/mvschwarz/openrig/pull/755)). Wait up to 45 seconds
  for `rig terminal open` ([#758](https://github.com/mvschwarz/openrig/pull/758)). Close a failed terminal attach without
  stopping the daemon ([#907](https://github.com/mvschwarz/openrig/pull/907)).

### Chat, usage, transcripts and retention

- Keep `rig chatroom watch` messages in order ([#760](https://github.com/mvschwarz/openrig/pull/760)). Scope `rig usage top` to
  each seat's own run ([#835](https://github.com/mvschwarz/openrig/pull/835)) and compare `rig usage series` cutoffs as moments
  ([#840](https://github.com/mvschwarz/openrig/pull/840)). Read a consistent transcript copy during replacement ([#843](https://github.com/mvschwarz/openrig/pull/843)). Keep the
  right watchdog history entries at tied timestamps ([#753](https://github.com/mvschwarz/openrig/pull/753)), and prune long
  snapshot histories in one query ([#836](https://github.com/mvschwarz/openrig/pull/836)).

### Scope, projects and TUI

- Handle workspace paths starting with `-` ([#974](https://github.com/mvschwarz/openrig/pull/974)), keep mission membership on
  failed moves ([#976](https://github.com/mvschwarz/openrig/pull/976)), check slice edits by literal path ([#1003](https://github.com/mvschwarz/openrig/pull/1003)), copy text
  literally into new missions and slices ([#977](https://github.com/mvschwarz/openrig/pull/977)), update frontmatter by its real
  YAML key ([#979](https://github.com/mvschwarz/openrig/pull/979)), and resolve a hinted slice past an unrelated folder ([#1004](https://github.com/mvschwarz/openrig/pull/1004)).
- Prefer the deeper project over one declared at `/` ([#857](https://github.com/mvschwarz/openrig/pull/857)).
- Resolve a rig, host, pod or agent address from any TUI page ([#984](https://github.com/mvschwarz/openrig/pull/984)).

### Docs

- Bring the reference guides ([#903](https://github.com/mvschwarz/openrig/pull/903)) and architecture docs ([#902](https://github.com/mvschwarz/openrig/pull/902)) to 0.6.6, and
  add the 0.6.6 changelog section ([#906](https://github.com/mvschwarz/openrig/pull/906)). Cover kernel seats failing at first
  start on a crashing tmux ([#999](https://github.com/mvschwarz/openrig/pull/999)). Name WSL2 as the Windows route, with one
  user's working setup and both Pi credential routes ([#960](https://github.com/mvschwarz/openrig/pull/960), [#963](https://github.com/mvschwarz/openrig/pull/963)). Bring the
  README and reference guides to 0.6.7 ([#1009](https://github.com/mvschwarz/openrig/pull/1009)).

## [0.6.6]

0.6.6 is about getting to your agents fast: after install, the kernel's operator
asks what you want to build, offers three teams and launches one, and teams can
be shared and installed from a GitHub folder link. It is built from main at
`2620dea8` (after [#900](https://github.com/mvschwarz/openrig/pull/900)). Work merged to main after that point isn't included.
The changes since 0.6.5:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then
  `rig daemon start`). The first start adds the saved non-interruptive choice
  to rigs ([#737](https://github.com/mvschwarz/openrig/pull/737)) and installs openrig-core 0.1.4, which running seats pick up at
  their next launch ([#685](https://github.com/mvschwarz/openrig/pull/685), [#829](https://github.com/mvschwarz/openrig/pull/829)).
- Rename the built-in teams: `starter` (a Claude Code builder and a Codex
  reviewer; `first-project` is an alias), `factory`, `code-review` (was
  `adversarial-review`), `research` (was `research-team`) and `pm` (was
  `pm-team`), with no alias for the last three. Remove `conveyor`, `demo`,
  `implementation-pair`, `product-team`, `first-project-claude`,
  `first-project-mixed` and `factory-rsi` from the shelf; keep `secrets-manager`
  and the kernel. Existing rigs created from removed specs keep restoring. Stop
  loading test-driven-development by default ([#864](https://github.com/mvschwarz/openrig/pull/864), [#866](https://github.com/mvschwarz/openrig/pull/866), [#868](https://github.com/mvschwarz/openrig/pull/868)).
- Give Claude Code and Codex seats outside the kernel, with no member or rig
  `permission_policy`, no saved seat choice and no named Codex profile, a team
  default at their next launch: Claude Code runs `rig`, project reads and common
  test commands without prompts and asks before lifecycle commands; Codex can
  also write the workspace folder and its pod's state folder. Set an explicit
  policy, such as `permission_policy: none`, to keep the old behaviour ([#893](https://github.com/mvschwarz/openrig/pull/893)).
- Give seats of the rig named `kernel`, with no explicit choice, policy or Codex
  profile, an operational default: Claude Code in `acceptEdits` with an allow list
  for file tools, reads under home and operational commands; Codex with
  `-s danger-full-access -a never` ([#820](https://github.com/mvschwarz/openrig/pull/820), [#858](https://github.com/mvschwarz/openrig/pull/858)).
- Derive a new rig's default Docker Compose project from its rig ID, not its name;
  existing rigs keep theirs. Bring a newly started project down (never with
  volumes) when boot fails, refuse conflicting replaced generations with
  `compose_project_conflict`, and exit 2 from `rig down` when it keeps a project a
  live same-name rig still uses ([#481](https://github.com/mvschwarz/openrig/pull/481)).
- Leave a launch-created `AGENTS.md` or `CLAUDE.md` visible to Git, with a
  warning naming the exclude line, and exclude new files under
  `.codex/plugins/openrig-core/` in a marked `info/exclude` block ([#721](https://github.com/mvschwarz/openrig/pull/721), [#727](https://github.com/mvschwarz/openrig/pull/727)).
- Set a once-only Slack recovery checkpoint per channel on the first start, and
  deliver top-level messages missed during a gap as "Recovered after a gap" tasks
  ([#742](https://github.com/mvschwarz/openrig/pull/742)).
- Write managed compaction restore maps in the seat's launch folder under
  `.openrig/compaction/`, git-ignored, with the OpenRig home as a fallback ([#685](https://github.com/mvschwarz/openrig/pull/685)).

### Highlights

- Have the kernel's operator greet first, ask the goal once, offer starter,
  workshop and factory with one recommendation and a drawing, adapt the team to
  the providers present, launch on a yes, show the team and hand the goal to the
  lead ([#858](https://github.com/mvschwarz/openrig/pull/858), [#862](https://github.com/mvschwarz/openrig/pull/862), [#880](https://github.com/mvschwarz/openrig/pull/880), [#884](https://github.com/mvschwarz/openrig/pull/884), [#890](https://github.com/mvschwarz/openrig/pull/890)). Read the workshop pin fresh from the
  registry's raw file ([#900](https://github.com/mvschwarz/openrig/pull/900)). Start the lead from that goal, with one light
  mission and slice for continuing work ([#865](https://github.com/mvschwarz/openrig/pull/865)). Keep the kernel when an agent
  installs OpenRig and pass the goal to the operator ([#873](https://github.com/mvschwarz/openrig/pull/873)); print the operator
  handoff after every setup result ([#859](https://github.com/mvschwarz/openrig/pull/859), [#886](https://github.com/mvschwarz/openrig/pull/886)). Stop assuming macOS in the
  advisor's startup context ([#770](https://github.com/mvschwarz/openrig/pull/770)).
- Open a new terminal space with the kernel's TUI, advisor and operator after
  install ([#821](https://github.com/mvschwarz/openrig/pull/821)). Provide a default `saved:kernel` view showing all three for
  every kernel runtime mix ([#830](https://github.com/mvschwarz/openrig/pull/830), [#854](https://github.com/mvschwarz/openrig/pull/854)). Give exact tmux or `ssh -t` attach
  commands when herdr or cmux isn't available ([#831](https://github.com/mvschwarz/openrig/pull/831), [#833](https://github.com/mvschwarz/openrig/pull/833), [#878](https://github.com/mvschwarz/openrig/pull/878)). Open the TUI's
  work views without a running rig ([#818](https://github.com/mvschwarz/openrig/pull/818)), and show rig specs as graphs with
  Launch ([#867](https://github.com/mvschwarz/openrig/pull/867), [#874](https://github.com/mvschwarz/openrig/pull/874)).
- Accept public GitHub folder links in `rig up` and `rig bundle create`,
  `inspect` and `install`, pinned to one commit ([#708](https://github.com/mvschwarz/openrig/pull/708)). Declare and pick bundle
  configurations with `rig bundle configurations`, `--preset` and `--seat`
  ([#704](https://github.com/mvschwarz/openrig/pull/704)). Show what a bundle will do before install: posture, files, startup
  actions, writes, domains, preconditions and per-seat facts ([#710](https://github.com/mvschwarz/openrig/pull/710), [#717](https://github.com/mvschwarz/openrig/pull/717), [#723](https://github.com/mvschwarz/openrig/pull/723),
  [#738](https://github.com/mvschwarz/openrig/pull/738), [#892](https://github.com/mvschwarz/openrig/pull/892)). Route bundle contents before seats launch, add
  `rig bundle install --cwd` ([#692](https://github.com/mvschwarz/openrig/pull/692), [#705](https://github.com/mvschwarz/openrig/pull/705), [#720](https://github.com/mvschwarz/openrig/pull/720), [#722](https://github.com/mvschwarz/openrig/pull/722)), check bundles with
  `rig bundle check` ([#708](https://github.com/mvschwarz/openrig/pull/708)), and carry a context pack or a project with
  `--context-pack` and `--project-dir` ([#694](https://github.com/mvschwarz/openrig/pull/694), [#700](https://github.com/mvschwarz/openrig/pull/700), [#716](https://github.com/mvschwarz/openrig/pull/716)). Record the real
  assembler version ([#718](https://github.com/mvschwarz/openrig/pull/718)). Offer use, replace or cancel when a team is already
  installed, backing up a stopped team's edited files ([#877](https://github.com/mvschwarz/openrig/pull/877)). Install
  `.rigbundle` files through `rig bootstrap` ([#709](https://github.com/mvschwarz/openrig/pull/709)). Document the v1 bundle
  formats and the publishing guide ([#702](https://github.com/mvschwarz/openrig/pull/702), [#750](https://github.com/mvschwarz/openrig/pull/750), [#751](https://github.com/mvschwarz/openrig/pull/751), [#777](https://github.com/mvschwarz/openrig/pull/777), [#810](https://github.com/mvschwarz/openrig/pull/810)).
- Save `--non-interruptive` on the rig for full-bypass seats, clear it with
  `--no-non-interruptive`, default it with `launch.non_interruptive`, and accept
  `non_interruptive:` in a rig spec ([#737](https://github.com/mvschwarz/openrig/pull/737), [#741](https://github.com/mvschwarz/openrig/pull/741), [#892](https://github.com/mvschwarz/openrig/pull/892)). Continue a Claude seat's
  startup after its bypass warning with `rig seat continue` ([#740](https://github.com/mvschwarz/openrig/pull/740), [#748](https://github.com/mvschwarz/openrig/pull/748)). Add the
  `builtin:auto` policy ([#680](https://github.com/mvschwarz/openrig/pull/680), [#733](https://github.com/mvschwarz/openrig/pull/733)) and describe every built-in policy ([#713](https://github.com/mvschwarz/openrig/pull/713)).
  Accept `--operator` on `rig seat set-permissions` ([#689](https://github.com/mvschwarz/openrig/pull/689)).
- Copy a selected plugin's skills into Claude Code and Codex seats' skill folders
  ([#815](https://github.com/mvschwarz/openrig/pull/815), [#823](https://github.com/mvschwarz/openrig/pull/823)).
- Add `rig roster list`, `show` and `find` ([#697](https://github.com/mvschwarz/openrig/pull/697)), and
  `rig telemetry events`, `transitions` and `tenures` ([#696](https://github.com/mvschwarz/openrig/pull/696)).
- Pick the `rig context work-install` project by rig, then working folder, then
  the only unclaimed project, with candidate commands when still ambiguous ([#690](https://github.com/mvschwarz/openrig/pull/690),
  [#688](https://github.com/mvschwarz/openrig/pull/688), [#772](https://github.com/mvschwarz/openrig/pull/772)), and list a project's declared worlds ([#691](https://github.com/mvschwarz/openrig/pull/691)). Use the same catalog
  and selection in operating posture ([#693](https://github.com/mvschwarz/openrig/pull/693), [#712](https://github.com/mvschwarz/openrig/pull/712)).
- Type `rig send --dangerously-interact` answers as keystrokes, so numbered menus
  get the digit ([#663](https://github.com/mvschwarz/openrig/pull/663)).

### Behaviour changes

- Return `rig queue create`, `handoff` and `handoff-and-complete` once saved; the
  wake follows, and `--verify` waits for it ([#776](https://github.com/mvschwarz/openrig/pull/776)).
- End `rig doctor` by naming what it didn't check instead of "System checks look
  good." ([#855](https://github.com/mvschwarz/openrig/pull/855)).
- Print setup's next steps before the permission menu and add `nextSteps` to
  `--json` ([#886](https://github.com/mvschwarz/openrig/pull/886)); list each failed step with its fix ([#842](https://github.com/mvschwarz/openrig/pull/842)); report macOS-only
  steps as skipped in a Linux dry run ([#769](https://github.com/mvschwarz/openrig/pull/769)).
- Report attention when a bundled prompt reveals a provider gate ([#684](https://github.com/mvschwarz/openrig/pull/684)), and
  `bypass_consent_gate` until `rig seat continue` ([#740](https://github.com/mvschwarz/openrig/pull/740)).
- Send Claude seats a short startup-proof line after their startup text ([#719](https://github.com/mvschwarz/openrig/pull/719),
  [#743](https://github.com/mvschwarz/openrig/pull/743), [#747](https://github.com/mvschwarz/openrig/pull/747)), check later Claude startup files the same way, and surface
  staged or unverified startup text as warnings ([#736](https://github.com/mvschwarz/openrig/pull/736)).
- Read idle Claude panes under warning rows in every permission mode, and live
  work beside the mode bar as working ([#735](https://github.com/mvschwarz/openrig/pull/735), [#814](https://github.com/mvschwarz/openrig/pull/814)); recognise tall question
  pickers ([#745](https://github.com/mvschwarz/openrig/pull/745)).
- Never merge a bundle's context pack into an installed one ([#694](https://github.com/mvschwarz/openrig/pull/694)); refuse unsafe
  entries in `rig bundle inspect` ([#695](https://github.com/mvschwarz/openrig/pull/695)); record the configuration ID and
  assembler in every `bundle.yaml` ([#708](https://github.com/mvschwarz/openrig/pull/708)); refuse an escaping legacy `project`
  block ([#716](https://github.com/mvschwarz/openrig/pull/716)); prefer a profile's selected skill over a differing catalog copy,
  with a warning ([#720](https://github.com/mvschwarz/openrig/pull/720), [#722](https://github.com/mvschwarz/openrig/pull/722)).
- Refuse package skill or agent names that would write outside the install
  target ([#725](https://github.com/mvschwarz/openrig/pull/725)).
- Warn instead of failing preflight when `pi` isn't on the daemon's PATH ([#655](https://github.com/mvschwarz/openrig/pull/655)).
- Pass an allowlisted provider base URL to OMP seats of that provider ([#744](https://github.com/mvschwarz/openrig/pull/744)).
- Keep guidance files a surviving seat still uses when `rig down` can't stop it
  ([#662](https://github.com/mvschwarz/openrig/pull/662)).
- Delete service volumes through the API only for a JSON boolean `volumes: true`
  ([#668](https://github.com/mvschwarz/openrig/pull/668)).
- Cap an infinite or overflowing `rig host pair --timeout` at about 25 days
  ([#734](https://github.com/mvschwarz/openrig/pull/734)).
- Open rig specs on the TUI's graph tab ([#867](https://github.com/mvschwarz/openrig/pull/867)).
- Split `rig seat set-permissions` errors ([#689](https://github.com/mvschwarz/openrig/pull/689)), and print the permission source
  in `rig seat status` ([#680](https://github.com/mvschwarz/openrig/pull/680)).

### Dependency and install-script changes

- No npm dependency changes; `node >=22` and the postinstall check are unchanged.
- Add the optional repository script `scripts/install.sh`, not in the package
  and not yet documented ([#832](https://github.com/mvschwarz/openrig/pull/832), [#841](https://github.com/mvschwarz/openrig/pull/841), [#853](https://github.com/mvschwarz/openrig/pull/853)).
- On macOS, the daemon may run `/usr/bin/osascript` to verify a version-named
  Claude process ([#724](https://github.com/mvschwarz/openrig/pull/724), [#730](https://github.com/mvschwarz/openrig/pull/730)).
- Run the user's `git` for GitHub link import ([#708](https://github.com/mvschwarz/openrig/pull/708)) and generated-file hygiene
  ([#721](https://github.com/mvschwarz/openrig/pull/721), [#727](https://github.com/mvschwarz/openrig/pull/727)).
- Add one database migration ([#737](https://github.com/mvschwarz/openrig/pull/737)), and ship openrig-core 0.1.4 ([#685](https://github.com/mvschwarz/openrig/pull/685), [#829](https://github.com/mvschwarz/openrig/pull/829)).

### Kernel, setup and first run

- Say `--no-kernel` skips the operator too ([#873](https://github.com/mvschwarz/openrig/pull/873)); offer the kernel view before
  a team ([#859](https://github.com/mvschwarz/openrig/pull/859)); use the new team names in shipped text ([#866](https://github.com/mvschwarz/openrig/pull/866)); explain what
  stopping or restarting a live team does ([#895](https://github.com/mvschwarz/openrig/pull/895)).
- Document `rig seat continue`, startup attention, readiness timeouts, Claude's
  bypass warning and `builtin:auto` in getting started and the help guide ([#779](https://github.com/mvschwarz/openrig/pull/779));
  document Node 22 or 24 on Linux, npm 11's postinstall warning and macOS-only
  cmux ([#839](https://github.com/mvschwarz/openrig/pull/839)).

### Claude, Codex, Pi and Oh My Pi

- Verify shell-wrapped, version-named Claude processes by executable path ([#724](https://github.com/mvschwarz/openrig/pull/724),
  [#730](https://github.com/mvschwarz/openrig/pull/730)). Keep Claude activity hooks across `rig up --existing` ([#731](https://github.com/mvschwarz/openrig/pull/731)) and warn
  when a restore can't reapply them ([#746](https://github.com/mvschwarz/openrig/pull/746)). Quote the fork parent ID ([#773](https://github.com/mvschwarz/openrig/pull/773)).
- Recognise Codex 0.160's update menu header ([#861](https://github.com/mvschwarz/openrig/pull/861)).
- Keep Pi seats' daemon routing ([#666](https://github.com/mvschwarz/openrig/pull/666)), explain Pi credential errors ([#667](https://github.com/mvschwarz/openrig/pull/667)) and
  incompatible flags ([#655](https://github.com/mvschwarz/openrig/pull/655)), and report how OMP exited at startup ([#646](https://github.com/mvschwarz/openrig/pull/646)).

### Launch, queue and Slack

- Add `runtime.readiness_timeout_seconds` ([#643](https://github.com/mvschwarz/openrig/pull/643)). Name the reached daemon when
  `rig whoami` can't find the seat ([#660](https://github.com/mvschwarz/openrig/pull/660)). Trace inventory requests that carry a
  diagnostic header ([#726](https://github.com/mvschwarz/openrig/pull/726)).
- Clarify `rig queue block --on` and external gates ([#664](https://github.com/mvschwarz/openrig/pull/664)). Sort less for the
  TUI's recent queue activity ([#816](https://github.com/mvschwarz/openrig/pull/816)).
- Keep Slack gateway records after an interrupted write ([#669](https://github.com/mvschwarz/openrig/pull/669)), and show live
  connection and recovery state in `rig slack status` ([#742](https://github.com/mvschwarz/openrig/pull/742)).

### CLI, services and terminal

- Start a stopped local daemon for `rig context add` ([#784](https://github.com/mvschwarz/openrig/pull/784)); find a context-pack
  folder created after startup ([#686](https://github.com/mvschwarz/openrig/pull/686)); accept `.mjs` and `.py` pack helpers
  ([#706](https://github.com/mvschwarz/openrig/pull/706)).
- Accept `--actor` on `rig project shadow-drain` and `shadow-stop` ([#665](https://github.com/mvschwarz/openrig/pull/665)); refuse
  FIFO inputs in `rig project experimental` ([#670](https://github.com/mvschwarz/openrig/pull/670)); show empty `rig capture`
  panes as empty ([#671](https://github.com/mvschwarz/openrig/pull/671)); close `rig mcp serve` at end of input ([#674](https://github.com/mvschwarz/openrig/pull/674)) and keep
  its reached daemon address ([#676](https://github.com/mvschwarz/openrig/pull/676)); quote mission names in `NOTES.md` ([#768](https://github.com/mvschwarz/openrig/pull/768)).
- Keep `rig env logs --tail 0` ([#673](https://github.com/mvschwarz/openrig/pull/673)); survive a corrupt cached service receipt
  in `rig env status` ([#675](https://github.com/mvschwarz/openrig/pull/675)); start terminal tiles with the daemon's tmux and
  report panes that exit at once ([#715](https://github.com/mvschwarz/openrig/pull/715)); apply backspace runs in transcripts
  ([#677](https://github.com/mvschwarz/openrig/pull/677)).

### Skills

- Point `rig compact-plan` at `claude-compaction-restore` and drop dangling skill
  references ([#683](https://github.com/mvschwarz/openrig/pull/683)); send agents changing OpenRig to `developing-openrig` ([#829](https://github.com/mvschwarz/openrig/pull/829)).
- Add the `rigs` skill to the repository, for `npx skills add mvschwarz/openrig
  --skill rigs` ([#872](https://github.com/mvschwarz/openrig/pull/872), [#881](https://github.com/mvschwarz/openrig/pull/881)).

### Docs

Refresh the developer documentation for this release, checking each claim
against the code at the time; a final pass against the release commit lands
separately.

- Refresh the README, CONTRIBUTING, SUPPORT and SECURITY ([#782](https://github.com/mvschwarz/openrig/pull/782)).
- Refresh the reference pages for specs, projects, bundles, operations and process
  ([#777](https://github.com/mvschwarz/openrig/pull/777), [#783](https://github.com/mvschwarz/openrig/pull/783), [#785](https://github.com/mvschwarz/openrig/pull/785), [#788](https://github.com/mvschwarz/openrig/pull/788), [#789](https://github.com/mvschwarz/openrig/pull/789), [#791](https://github.com/mvschwarz/openrig/pull/791), [#795](https://github.com/mvschwarz/openrig/pull/795), [#797](https://github.com/mvschwarz/openrig/pull/797), [#823](https://github.com/mvschwarz/openrig/pull/823), [#825](https://github.com/mvschwarz/openrig/pull/825)).
- Refresh the architecture pages and regenerate the CLI reference ([#775](https://github.com/mvschwarz/openrig/pull/775), [#778](https://github.com/mvschwarz/openrig/pull/778),
  [#781](https://github.com/mvschwarz/openrig/pull/781), [#787](https://github.com/mvschwarz/openrig/pull/787), [#790](https://github.com/mvschwarz/openrig/pull/790), [#792](https://github.com/mvschwarz/openrig/pull/792), [#793](https://github.com/mvschwarz/openrig/pull/793), [#794](https://github.com/mvschwarz/openrig/pull/794), [#799](https://github.com/mvschwarz/openrig/pull/799), [#804](https://github.com/mvschwarz/openrig/pull/804), [#805](https://github.com/mvschwarz/openrig/pull/805), [#826](https://github.com/mvschwarz/openrig/pull/826), [#856](https://github.com/mvschwarz/openrig/pull/856)), and update
  ARCHITECTURE, DESIGN and the TUI README ([#796](https://github.com/mvschwarz/openrig/pull/796), [#803](https://github.com/mvschwarz/openrig/pull/803), [#806](https://github.com/mvschwarz/openrig/pull/806)).
- Use `npm ci` in contributor setup ([#714](https://github.com/mvschwarz/openrig/pull/714)); ask contributors whether an agent
  could do a behaviour before adding code, and point them at the capability map
  ([#827](https://github.com/mvschwarz/openrig/pull/827), [#828](https://github.com/mvschwarz/openrig/pull/828)).

Thanks to everyone whose pull requests are in this release; they are listed in
the release notes. See [0.6.6 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.6.6) for how it
was tested and known issues.

## [0.6.5]

0.6.5 collects what was merged to main since 0.6.4. It is built from main at
`b345706b` (after [#651](https://github.com/mvschwarz/openrig/pull/651)), plus eight changes merged to main afterwards: [#652](https://github.com/mvschwarz/openrig/pull/652),
[#653](https://github.com/mvschwarz/openrig/pull/653), [#654](https://github.com/mvschwarz/openrig/pull/654), [#656](https://github.com/mvschwarz/openrig/pull/656), [#657](https://github.com/mvschwarz/openrig/pull/657), [#658](https://github.com/mvschwarz/openrig/pull/658), [#679](https://github.com/mvschwarz/openrig/pull/679) and [#681](https://github.com/mvschwarz/openrig/pull/681) (ported as [#687](https://github.com/mvschwarz/openrig/pull/687)). Work merged to
main after that point isn't included.
The changes since 0.6.4:

### Before you upgrade

- If your shell rc sets a `CODEX_HOME` different from the daemon's, align them
  (or unset the daemon's explicit selection) before upgrading. Managed resume
  now uses the daemon-selected home and does not search the other home for an
  earlier thread. With `CODEX_HOME` unset, a second install still shares
  `~/.codex`; set an absolute `CODEX_HOME` when starting a daemon to give it its
  own Codex home ([#638](https://github.com/mvschwarz/openrig/pull/638)).
- Restart the daemon after upgrading the CLI (`rig daemon stop`, then
  `rig daemon start`); the running daemon keeps its old build. The first start
  updates the database, including two new usage-sample indexes whose build time
  on very large histories hasn't been measured ([#569](https://github.com/mvschwarz/openrig/pull/569)), and installs openrig-core
  0.1.3, which running seats pick up at their next launch ([#568](https://github.com/mvschwarz/openrig/pull/568), [#591](https://github.com/mvschwarz/openrig/pull/591)).
- Give Codex seats on the default `workspace-write` sandbox network access
  inside the sandbox unless your Codex config or a managed requirement says
  otherwise; set `network_access = false` under `[sandbox_workspace_write]` to
  keep it off ([#608](https://github.com/mvschwarz/openrig/pull/608)).
- Re-apply the daemon's OpenRig settings and its matching `rig` at every seat
  launch, so shell startup files can't redirect a seat ([#618](https://github.com/mvschwarz/openrig/pull/618)).

### Highlights

- Set reasoning effort per seat with `effort` on a pod member, in profile
  `preferences` or in agent `defaults`; passed to Claude as `--effort` and to
  Codex as `model_reasoning_effort`, unchecked, and ignored by Pi ([#320](https://github.com/mvschwarz/openrig/pull/320)).
  Recognize `--effort` in Claude identity proof, so an effort-set seat passes
  the exact identity check without an unverified-identity warning ([#681](https://github.com/mvschwarz/openrig/pull/681)).
- Let Codex seats reach the local daemon under the default sandbox, after a
  short read of the Codex configuration (about 0.1 to 1.5 seconds; network stays
  off if it takes over 4 seconds). Not checked with real logins, managed policy
  bundles or on Linux ([#608](https://github.com/mvschwarz/openrig/pull/608), toward [#275](https://github.com/mvschwarz/openrig/issues/275)). Name a blocked daemon connection as
  blocked instead of advising a new daemon ([#504](https://github.com/mvschwarz/openrig/pull/504)).
- Save the current Claude conversation before shutdown, so `rig down` and
  `rig up` after `/clear` restore it. For an archived rig, the refresh skips
  another rig's live namesake and the archived row keeps its own saved
  conversation. Shutdown adds two process checks and a small file read, and a
  stalled process listing or file system can delay it. `/clear` followed
  immediately by `rig down` with no new message was checked with a real Claude
  session on Linux; a change between that read and shutdown is unverified
  ([#658](https://github.com/mvschwarz/openrig/pull/658)).
- Record the assigned session ID for fresh Claude launches ([#656](https://github.com/mvschwarz/openrig/pull/656)); confirm
  wrapped and natively installed Claude seats from the native process and the
  saved conversation ID during restore, readiness, identity checks and
  `rig seat clear-attention` ([#264](https://github.com/mvschwarz/openrig/pull/264), [#335](https://github.com/mvschwarz/openrig/pull/335), [#520](https://github.com/mvschwarz/openrig/pull/520), [#554](https://github.com/mvschwarz/openrig/pull/554)); show acknowledged
  continuity as unverified without strict restore proof ([#652](https://github.com/mvschwarz/openrig/pull/652), [#651](https://github.com/mvschwarz/openrig/pull/651)); deliver to
  Claude launcher shim chains ([#567](https://github.com/mvschwarz/openrig/pull/567)).
- Wait for an attempt-specific restore map before managed Claude compaction
  sends `/compact`: up to 25 minutes for automatic compaction, after which that
  attempt stops and automatic compaction stays off until `rig compact` runs
  again. Add `rig compact --state`, `--cancel` and `--skip-map` ([#610](https://github.com/mvschwarz/openrig/pull/610), [#633](https://github.com/mvschwarz/openrig/pull/633)).
  Stop with `occupant_generation_unavailable` when the occupant is unknown
  ([#645](https://github.com/mvschwarz/openrig/pull/645)). Teach the bundled restore skill a ranked restore map ([#591](https://github.com/mvschwarz/openrig/pull/591)). Load a
  post-compaction profile without a seat recap, with a warning ([#597](https://github.com/mvschwarz/openrig/pull/597)). Act only
  on fresh context readings ([#464](https://github.com/mvschwarz/openrig/pull/464)). Not tested against a real Claude compaction.
- Add `rig ps --resources` for host load and transcript capture cost, back idle
  capture off to once every 6 seconds, and apply transcript line and interval
  settings to running seats without a restart ([#556](https://github.com/mvschwarz/openrig/pull/556), [#624](https://github.com/mvschwarz/openrig/pull/624), [#536](https://github.com/mvschwarz/openrig/pull/536)).
- Batch tmux reads in the activity, identity and structural sweeps ([#293](https://github.com/mvschwarz/openrig/pull/293), [#309](https://github.com/mvschwarz/openrig/pull/309)).
  Defer full queue views in Slack sweeps until an item needs a post: much faster
  on a synthetic 200-row queue with few posts, about 11% slower when none had
  been posted, and still a scan of active rows. Based on [korallis/agent-stack#139](https://github.com/korallis/agent-stack/pull/139)
  by korallis and Lee ([#642](https://github.com/mvschwarz/openrig/pull/642)). Find the latest usage sample through an index,
  based on [korallis/agent-stack#137](https://github.com/korallis/agent-stack/pull/137) ([#569](https://github.com/mvschwarz/openrig/pull/569)). Run execution-view Git checks
  without blocking the daemon ([#557](https://github.com/mvschwarz/openrig/pull/557)), start fewer processes in the refocus hook
  ([#499](https://github.com/mvschwarz/openrig/pull/499)), and keep each session-boundary marker once ([#545](https://github.com/mvschwarz/openrig/pull/545)).
- Add clickable Slack questions on human decisions; older Slack apps must turn
  on Interactivity by hand ([#195](https://github.com/mvschwarz/openrig/pull/195)). Thread follow-up updates with
  `rig queue create --human-intent update --reply-to <id>` ([#155](https://github.com/mvschwarz/openrig/pull/155)). Upload local
  evidence files again, and attach video and PDF up to 50 MiB ([#298](https://github.com/mvschwarz/openrig/pull/298), [#305](https://github.com/mvschwarz/openrig/pull/305)).
  Tested against a simulated Slack only.
- Add the Oh My Pi runtime (`runtime: omp`) with per-seat state; no live
  provider session was run, and full-restore recovery of OMP seats is still open
  ([#35](https://github.com/mvschwarz/openrig/pull/35), [#41](https://github.com/mvschwarz/openrig/issues/41)).
- Check the real queue store and selected Claude hooks in `rig restore-check`
  ([#328](https://github.com/mvschwarz/openrig/pull/328)), run restore's own pre-checks against the snapshot it would use ([#636](https://github.com/mvschwarz/openrig/pull/636)),
  and report an unlocated rig spec as yellow "not checked" ([#631](https://github.com/mvschwarz/openrig/pull/631)).
- Pick and print the queue create ID before sending, and warn when a same-ID
  retry's body wasn't saved ([#495](https://github.com/mvschwarz/openrig/pull/495)). Accept `--source` outside a seat as a
  self-declared source ([#440](https://github.com/mvschwarz/openrig/pull/440)). Name the daemon asked when a queue ID isn't found
  ([#654](https://github.com/mvschwarz/openrig/pull/654)).
- Teach the route to the current project's context in onboarding and the
  bundled restore and reorientation skills: `rig context work-install` lists
  what the project declares, `--deliver` prints it all, and with several
  projects it stops with `project_required` until `--project <id>` picks one.
  Add placement guidance for project knowledge ([#679](https://github.com/mvschwarz/openrig/pull/679)).
- Validate rig specs locally without a daemon ([#566](https://github.com/mvschwarz/openrig/pull/566)).

### Behaviour changes

- Deliver a Claude send with an "unverified conversation" warning when the only
  objection is one mismatched launch token, such as after `/clear` ([#607](https://github.com/mvschwarz/openrig/pull/607)).
- Refuse `@` in pod and member IDs; `rig spec validate` can still pass such a
  spec, so run `rig spec preflight` ([#473](https://github.com/mvschwarz/openrig/pull/473)).
- Print a request-ID line to stderr on every `rig queue create` ([#495](https://github.com/mvschwarz/openrig/pull/495)).
- Exit 1 or 2 on failed daemon reads in `rig bootstrap`, `rig requirements`
  ([#202](https://github.com/mvschwarz/openrig/pull/202)), `rig env status` ([#382](https://github.com/mvschwarz/openrig/pull/382)), `rig plugin list`, `rig agent-image list`,
  `rig context list`, `rig specs ls` ([#577](https://github.com/mvschwarz/openrig/pull/577)), `rig start --all` ([#578](https://github.com/mvschwarz/openrig/pull/578)),
  `rig mode cite` ([#426](https://github.com/mvschwarz/openrig/pull/426)), `rig chatroom history` and `wait` ([#476](https://github.com/mvschwarz/openrig/pull/476)),
  `rig config reset` ([#284](https://github.com/mvschwarz/openrig/pull/284)) and `rig compact-plan` ([#579](https://github.com/mvschwarz/openrig/pull/579)); refuse
  `rig gateway human remove` when its queue lookup fails ([#531](https://github.com/mvschwarz/openrig/pull/531)); exit 1 from
  `rig plugin used-by` for an unknown plugin ([#262](https://github.com/mvschwarz/openrig/pull/262)).
- Refuse blank, non-numeric or negative `rig chatroom wait --timeout` values; a
  suffix is not a unit, so `30s` is 30 seconds and `2m` is 2 seconds ([#355](https://github.com/mvschwarz/openrig/pull/355),
  [#650](https://github.com/mvschwarz/openrig/pull/650)). Validate `rig ask --wake-timeout` ([#356](https://github.com/mvschwarz/openrig/pull/356)).
- Keep the rig record and block `--delete` when `rig down` can't confirm a
  session is absent ([#513](https://github.com/mvschwarz/openrig/pull/513)).
- Detach terminals viewing a seat session that ends, even with
  `detach-on-destroy off` ([#187](https://github.com/mvschwarz/openrig/pull/187)).
- Write Claude onboarding and trust to `<CLAUDE_CONFIG_DIR>/.claude.json` for
  permission-mode launches ([#565](https://github.com/mvschwarz/openrig/pull/565)) and to both files for classic launches when
  the daemon has `CLAUDE_CONFIG_DIR` set ([#592](https://github.com/mvschwarz/openrig/pull/592)); leave an already-provisioned
  file unwritten ([#595](https://github.com/mvschwarz/openrig/pull/595)) and a malformed one untouched ([#565](https://github.com/mvschwarz/openrig/pull/565)).
- Keep a user's own Claude status line and an unparseable settings file; such a
  seat reports unknown context usage and skips resume-token capture ([#497](https://github.com/mvschwarz/openrig/pull/497),
  [#500](https://github.com/mvschwarz/openrig/pull/500)).
- Take Claude terminal and locale variables from the seat's pane ([#326](https://github.com/mvschwarz/openrig/pull/326)), and
  pass `USER` and `LOGNAME` to seats ([#564](https://github.com/mvschwarz/openrig/pull/564)).
- Rename restore-check `seat.<s>.queue-file` to `seat.<s>.queue-store` ([#328](https://github.com/mvschwarz/openrig/pull/328));
  move an unlocated spec from red to yellow ([#631](https://github.com/mvschwarz/openrig/pull/631)); add the
  `rig.<name>.restore-preconditions` check ([#636](https://github.com/mvschwarz/openrig/pull/636)).
- Flag `handed_off_to` closures to a seat with no linked successor in a fixed
  24-hour window ([#604](https://github.com/mvschwarz/openrig/pull/604), [#341](https://github.com/mvschwarz/openrig/pull/341)); record one `closure-overdue` transition per claim
  ([#593](https://github.com/mvschwarz/openrig/pull/593)); warn on queue writes to unknown local seats ([#337](https://github.com/mvschwarz/openrig/pull/337)).
- Evaluate the 200 busiest families and mark `rig health` PARTIAL instead of
  failing ([#357](https://github.com/mvschwarz/openrig/pull/357)); name failed health sources as unavailable ([#626](https://github.com/mvschwarz/openrig/pull/626)).
- Turn notifications off with a warning for an invalid ntfy or webhook URL, and
  move URL credentials into a Basic Authorization header ([#149](https://github.com/mvschwarz/openrig/pull/149)).
- Refuse rig files that resolve outside the rig folder through a symlink when
  bundling ([#507](https://github.com/mvschwarz/openrig/pull/507)); refuse backslash-traversal and drive-letter entries and skip
  links when unpacking ([#292](https://github.com/mvschwarz/openrig/pull/292)); warn about missing or unreadable declared skills
  ([#259](https://github.com/mvschwarz/openrig/pull/259), [#274](https://github.com/mvschwarz/openrig/pull/274)).
- Bind a second TUI's control socket separately ([#205](https://github.com/mvschwarz/openrig/pull/205)); activate TUI controls
  on primary clicks only ([#549](https://github.com/mvschwarz/openrig/pull/549)).
- Parse local context pack names as YAML ([#370](https://github.com/mvschwarz/openrig/pull/370)); treat `my.host:/path` as remote
  for registered dotted hosts ([#368](https://github.com/mvschwarz/openrig/pull/368)); resolve single-quoted Slack secrets ([#376](https://github.com/mvschwarz/openrig/pull/376));
  give colon-version workflows new Library IDs ([#441](https://github.com/mvschwarz/openrig/pull/441)); stop writing kernel seat
  roles into shared `CLAUDE.md` or `AGENTS.md` ([#562](https://github.com/mvschwarz/openrig/pull/562)); keep blank lines in
  `rig transcript` ([#639](https://github.com/mvschwarz/openrig/pull/639)); print full rig names with `rig ps --full` ([#600](https://github.com/mvschwarz/openrig/pull/600)).

### Messaging and delivery

- Submit with tmux's named `Enter` key instead of `C-m` ([#540](https://github.com/mvschwarz/openrig/pull/540)).
- Retry an unreadable observation until the wait-for-idle deadline ([#603](https://github.com/mvschwarz/openrig/pull/603)), and
  report only observed facts in the `producer-link:` advisory ([#606](https://github.com/mvschwarz/openrig/pull/606)).
- Write pasted text through an owner-only temporary file ([#292](https://github.com/mvschwarz/openrig/pull/292)).
- Find panes whose working folder contains `|` ([#216](https://github.com/mvschwarz/openrig/pull/216)).
- Deliver subscriber-generated events once and in order ([#527](https://github.com/mvschwarz/openrig/pull/527)).
- Answer malformed JSON request bodies with 400 ([#587](https://github.com/mvschwarz/openrig/pull/587)).
- Compare `rig chatroom history --since` as instants ([#208](https://github.com/mvschwarz/openrig/pull/208)), and keep truncated
  ntfy titles ASCII ([#217](https://github.com/mvschwarz/openrig/pull/217)).

### Queue

- Escalate prompt-blocked work as one operator alert and resume wake retries
  once the prompt clears; keep unresolved operator routes for re-resolution
  instead of exhausting them ([#619](https://github.com/mvschwarz/openrig/pull/619), [#644](https://github.com/mvschwarz/openrig/pull/644)).
- Keep the retry path for an unclaimed baton whose wake the typing guard held
  ([#623](https://github.com/mvschwarz/openrig/pull/623)).
- Preserve shared watchdogs across park transitions ([#505](https://github.com/mvschwarz/openrig/pull/505)), and record fired
  receipts only for the latest park ([#210](https://github.com/mvschwarz/openrig/pull/210)).
- Skip stuck findings for asks already posted to their person ([#518](https://github.com/mvschwarz/openrig/pull/518)).
- Report unverified handoff custody on rows closed without a local successor
  ([#341](https://github.com/mvschwarz/openrig/pull/341)).
- Report a remote body cut off mid-response as an unknown outcome ([#336](https://github.com/mvschwarz/openrig/pull/336)).
- Keep writes addressed to this daemon's own host ID local ([#588](https://github.com/mvschwarz/openrig/pull/588)).
- Report a human-closed alert's real delivery outcome ([#296](https://github.com/mvschwarz/openrig/pull/296)).
- Retire stopped-session activity evidence ([#288](https://github.com/mvschwarz/openrig/pull/288)).
- Answer a non-numeric `whoami` recent limit with 400 ([#647](https://github.com/mvschwarz/openrig/pull/647)).

### Seats, launch and restore

- Skip damaged snapshots ([#207](https://github.com/mvschwarz/openrig/pull/207)), and order same-second snapshots and
  checkpoints by insertion ([#206](https://github.com/mvschwarz/openrig/pull/206), [#601](https://github.com/mvschwarz/openrig/pull/601)).
- Use the whole readiness allowance before timing out ([#530](https://github.com/mvschwarz/openrig/pull/530)).
- Relaunch a rig's last seat after `rig seat stop` ended the tmux server ([#325](https://github.com/mvschwarz/openrig/pull/325)).
- Remove members whose session already exited in `rig shrink` ([#431](https://github.com/mvschwarz/openrig/pull/431)).
- Address tmux sessions by exact name ([#449](https://github.com/mvschwarz/openrig/pull/449), [#614](https://github.com/mvschwarz/openrig/pull/614), [#625](https://github.com/mvschwarz/openrig/pull/625)), including sessions
  literally named `=name` ([#515](https://github.com/mvschwarz/openrig/pull/515)).
- Report failed Compose teardown ([#533](https://github.com/mvschwarz/openrig/pull/533)), and keep capture until a seat's
  termination is confirmed ([#538](https://github.com/mvschwarz/openrig/pull/538)).
- Keep periodic snapshot intervals longer than about 24.8 days ([#548](https://github.com/mvschwarz/openrig/pull/548)).
- Report a mutating handover's timeout as an unknown outcome ([#198](https://github.com/mvschwarz/openrig/pull/198)).
- Resolve `rig seat status` by canonical name ([#340](https://github.com/mvschwarz/openrig/pull/340)).
- Skip non-object transcript lines in `rig restore-packet write` ([#291](https://github.com/mvschwarz/openrig/pull/291)).
- Keep the previous recap when a recap write fails ([#209](https://github.com/mvschwarz/openrig/pull/209)).
- Report the identity hook's `tokenPersisted` from stored state ([#40](https://github.com/mvschwarz/openrig/pull/40)).

### Claude, Codex and Pi

- Press Enter once more on a visibly staged Claude startup prompt, and start
  with a warning instead of failing ([#598](https://github.com/mvschwarz/openrig/pull/598)); distinguish an unrecognized input
  box from a text mismatch ([#634](https://github.com/mvschwarz/openrig/pull/634), [#617](https://github.com/mvschwarz/openrig/pull/617)).
- Report the later reset when both Claude limits are used up ([#455](https://github.com/mvschwarz/openrig/pull/455)).
- Recognize the Codex 0.157 and 0.158 empty composer as idle, and a far
  status row as active ([#295](https://github.com/mvschwarz/openrig/pull/295)).
- Stage long Pi commands outside the terminal line limit ([#212](https://github.com/mvschwarz/openrig/pull/212)), reject failed
  Pi startup responses ([#213](https://github.com/mvschwarz/openrig/pull/213)), and run runtime version probes from a valid
  folder with a stated failure reason ([#471](https://github.com/mvschwarz/openrig/pull/471)).

### Slack

- Render ordinary https evidence links as links ([#89](https://github.com/mvschwarz/openrig/pull/89)).
- Search up to 10 history pages before re-posting an ambiguous post ([#395](https://github.com/mvschwarz/openrig/pull/395)).
- Warn about missing optional scopes in `rig slack verify` ([#334](https://github.com/mvschwarz/openrig/pull/334)), and explain
  an unavailable person registry in `rig slack enable` ([#332](https://github.com/mvschwarz/openrig/pull/332)).
- Redact upload titles ([#302](https://github.com/mvschwarz/openrig/pull/302)), and stop private downloads at their size bound
  ([#333](https://github.com/mvschwarz/openrig/pull/333)).
- Scope inbound deduplication by channel ([#452](https://github.com/mvschwarz/openrig/pull/452)), keep concurrent dead-letter
  work ([#377](https://github.com/mvschwarz/openrig/pull/377)), and settle a stopped socket loop ([#387](https://github.com/mvschwarz/openrig/pull/387)).

### TUI

- Back off repeated stream drops ([#380](https://github.com/mvschwarz/openrig/pull/380)), bound stream header waits ([#546](https://github.com/mvschwarz/openrig/pull/546)),
  follow standard SSE framing ([#535](https://github.com/mvschwarz/openrig/pull/535)), and close refused or late streams ([#204](https://github.com/mvschwarz/openrig/pull/204),
  [#543](https://github.com/mvschwarz/openrig/pull/543)).
- Recognize application-cursor arrow keys ([#429](https://github.com/mvschwarz/openrig/pull/429)), keep command argument
  whitespace ([#443](https://github.com/mvschwarz/openrig/pull/443)), and decode control-socket UTF-8 across chunks ([#203](https://github.com/mvschwarz/openrig/pull/203)).
- Keep the local reader's selection in range ([#434](https://github.com/mvschwarz/openrig/pull/434)).
- Label retired and deferred slices ([#350](https://github.com/mvschwarz/openrig/pull/350)), show the served wave-map source
  ([#428](https://github.com/mvschwarz/openrig/pull/428)), show daemon adoption as N/A for a selected project ([#552](https://github.com/mvschwarz/openrig/pull/552)), and list
  current evidence before retained proof rounds ([#553](https://github.com/mvschwarz/openrig/pull/553)).

### CLI and hosts

- Count pane-only permission prompts in the `rig ps` attention total ([#180](https://github.com/mvschwarz/openrig/pull/180)).
- Say the daemon didn't respond, instead of calling it stopped, in `rig status`
  ([#349](https://github.com/mvschwarz/openrig/pull/349)), `rig start` ([#437](https://github.com/mvschwarz/openrig/pull/437)), `rig bootstrap`, `rig discover`, `rig workflow`
  and `rig workspace` ([#439](https://github.com/mvschwarz/openrig/pull/439)).
- Bound kernel readiness waits ([#363](https://github.com/mvschwarz/openrig/pull/363)) and workflow stream connection waits
  ([#381](https://github.com/mvschwarz/openrig/pull/381)).
- Keep remote daemon health verdicts in `rig host doctor` ([#396](https://github.com/mvschwarz/openrig/pull/396)), render remote
  `rig up` errors ([#329](https://github.com/mvschwarz/openrig/pull/329)), print `rig terminal open` HTTP errors ([#229](https://github.com/mvschwarz/openrig/pull/229)), and
  keep remote terminal session quoting ([#369](https://github.com/mvschwarz/openrig/pull/369)).
- Refuse out-of-range `rig usage top` windows ([#483](https://github.com/mvschwarz/openrig/pull/483)), and report seats with
  missing counters as unknown ([#582](https://github.com/mvschwarz/openrig/pull/582)).
- Refuse self-dependencies ([#286](https://github.com/mvschwarz/openrig/pull/286)) and stale mission composition plans ([#339](https://github.com/mvschwarz/openrig/pull/339)),
  warn about dangling dependencies after a slice move ([#263](https://github.com/mvschwarz/openrig/pull/263)), read CRLF
  frontmatter ([#378](https://github.com/mvschwarz/openrig/pull/378)), and stop seeding progress checkboxes ([#338](https://github.com/mvschwarz/openrig/pull/338)).

### Files, transfer and context

- Write config files atomically where the folder allows ([#576](https://github.com/mvschwarz/openrig/pull/576)), and keep the
  saved `rig.yaml` when `rig export` fails ([#640](https://github.com/mvschwarz/openrig/pull/640)).
- Stage local context packs before publishing them ([#583](https://github.com/mvschwarz/openrig/pull/583)).
- Recognize headings indented up to three spaces ([#584](https://github.com/mvschwarz/openrig/pull/584)), and keep fenced
  examples intact in the shipped address script ([#388](https://github.com/mvschwarz/openrig/pull/388)).
- Canonicalize context root aliases ([#436](https://github.com/mvschwarz/openrig/pull/436)), and report dangling symlinks only
  when they are ([#585](https://github.com/mvschwarz/openrig/pull/585)).
- Publish complete agent images, manifest last ([#580](https://github.com/mvschwarz/openrig/pull/580)).
- Make transcript tail reads progress on damaged UTF-8 ([#581](https://github.com/mvschwarz/openrig/pull/581)).
- Explain an unresolved refocus work node and fall back to the project chain
  ([#484](https://github.com/mvschwarz/openrig/pull/484)), and use `topology.root` in the shipped `compose.py` ([#486](https://github.com/mvschwarz/openrig/pull/486)).

### Specs, bundles, proof and workflows

- Preserve file modes ([#321](https://github.com/mvschwarz/openrig/pull/321)), handle read-only sources ([#575](https://github.com/mvschwarz/openrig/pull/575)) and create output
  folders ([#258](https://github.com/mvschwarz/openrig/pull/258)) in `rig bundle create`.
- Include built-in libraries in `rig plugin used-by` ([#262](https://github.com/mvschwarz/openrig/pull/262)).
- Resolve `openrig-home:` plugin paths ([#620](https://github.com/mvschwarz/openrig/pull/620)), and load the built-in core plugin
  from a custom `OPENRIG_HOME` ([#627](https://github.com/mvschwarz/openrig/pull/627)).
- Add `orientation: role` startup files and a role line in
  `rig queue whoami --json` and the refocus hook ([#562](https://github.com/mvschwarz/openrig/pull/562)).
- Support nested mission folders in lifecycle compilation ([#211](https://github.com/mvschwarz/openrig/pull/211)), proof
  evidence ([#394](https://github.com/mvschwarz/openrig/pull/394)) and the proof watcher ([#373](https://github.com/mvschwarz/openrig/pull/373)); include mission status in
  readiness revisions ([#366](https://github.com/mvschwarz/openrig/pull/366)); count slice-local review records ([#427](https://github.com/mvschwarz/openrig/pull/427)); include
  `README.md` nodes in execution views ([#438](https://github.com/mvschwarz/openrig/pull/438)); remove temporary receipts after
  failed proof writes ([#383](https://github.com/mvschwarz/openrig/pull/383)).
- Keep cached workflow versions through parse errors ([#508](https://github.com/mvschwarz/openrig/pull/508)) and while
  unfinished work uses them ([#512](https://github.com/mvschwarz/openrig/pull/512)), recover repaired rows in place ([#442](https://github.com/mvschwarz/openrig/pull/442)),
  detect same-second edits ([#435](https://github.com/mvschwarz/openrig/pull/435), [#572](https://github.com/mvschwarz/openrig/pull/572)), and keep cache removal within the
  scanned folder ([#433](https://github.com/mvschwarz/openrig/pull/433)).
- Probe bracketed IPv6 service targets ([#215](https://github.com/mvschwarz/openrig/pull/215)), and require every Compose
  replica to be healthy ([#218](https://github.com/mvschwarz/openrig/pull/218)).
- Treat folders starting with two dots as inside their parent ([#459](https://github.com/mvschwarz/openrig/pull/459), [#524](https://github.com/mvschwarz/openrig/pull/524)).

### Platform and setup

- Bracket IPv6 daemon hosts in CLI ([#461](https://github.com/mvschwarz/openrig/pull/461)) and daemon ([#509](https://github.com/mvschwarz/openrig/pull/509)) URLs, and probe
  IPv6 registered hosts ([#398](https://github.com/mvschwarz/openrig/pull/398)).
- End open event streams after a short grace period in `rig daemon stop`
  ([#324](https://github.com/mvschwarz/openrig/pull/324)).
- Sanitize pairing requester names and prune expired pairing requests ([#149](https://github.com/mvschwarz/openrig/pull/149)).

### Docs and skills

- Ship the README in the npm package ([#272](https://github.com/mvschwarz/openrig/pull/272)), and describe OpenRig as a network
  of agents ([#297](https://github.com/mvschwarz/openrig/pull/297), [#304](https://github.com/mvschwarz/openrig/pull/304)).
- Correct the help guide's known problems, the capability page and the rig-spec
  runtime list ([#468](https://github.com/mvschwarz/openrig/pull/468)); document Pi seat folders, models and environment ([#469](https://github.com/mvschwarz/openrig/pull/469))
  and HTTP readiness ([#214](https://github.com/mvschwarz/openrig/pull/214)).
- Remove unshipped references from shipped skills ([#467](https://github.com/mvschwarz/openrig/pull/467), [#510](https://github.com/mvschwarz/openrig/pull/510)), route simple
  seat additions to `rig grow` ([#406](https://github.com/mvschwarz/openrig/pull/406)), and explain attention checks and token
  correction ([#651](https://github.com/mvschwarz/openrig/pull/651)).
- Clarify help for `rig seat handover` ([#351](https://github.com/mvschwarz/openrig/pull/351)), `rig gateway human add` ([#354](https://github.com/mvschwarz/openrig/pull/354)),
  `rig broadcast --pod` ([#322](https://github.com/mvschwarz/openrig/pull/322)) and `rig context trace --seat` ([#323](https://github.com/mvschwarz/openrig/pull/323)).
- Explain cmux's socket mode change in the README ([#609](https://github.com/mvschwarz/openrig/pull/609)).
- Add contributor architecture maps, a `developing-openrig` skill and a roadmap
  ([#282](https://github.com/mvschwarz/openrig/pull/282), [#539](https://github.com/mvschwarz/openrig/pull/539)).

### Web UI

- Keep terminal UTF-8 intact across reads ([#456](https://github.com/mvschwarz/openrig/pull/456)).
- Write `metadata.status: complete` when completing a mission ([#386](https://github.com/mvschwarz/openrig/pull/386)).
- Show the newest recent observations ([#506](https://github.com/mvschwarz/openrig/pull/506)), report unobserved CLI versions as
  unknown ([#523](https://github.com/mvschwarz/openrig/pull/523)), and return 400 for unknown audit verbs ([#501](https://github.com/mvschwarz/openrig/pull/501)).

Thanks to everyone whose pull requests are in this release; they are listed in
the release notes. See [0.6.5 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.6.5) for known
issues.

## [0.6.4]

0.6.4 is the code tested and published as the 0.6.4-rc.1 release candidate, now the normal release. Only its version and these notes changed.

```
npm install -g @openrig/cli
```

It was cut from main at `afde814f`, and since then it has changed only by the bounded changes described here: the repairs below, the web UI default, and browser access with its docs page. If something breaks for you, please open an issue.

### Two changes you might notice

**The web UI is off by default.** The daemon no longer serves the web UI's pages or its terminal connection unless you turn it on with `rig config set ui.enabled true` and then stop and start the daemon. While it's off, opening the page shows those steps, and `rig ui open` prints them. The web UI is in maintenance mode; the CLI and the TUI are the supported ways to use OpenRig.

**The daemon checks which address and which web page a request comes from.** Nothing changes for the CLI, the TUI, agents, the queue, Slack, or other OpenRig hosts that reach this machine by its IP address, its own hostname or its own Tailscale name. Two cases now need one setting:

- If you reach the daemon by a custom DNS name, an `/etc/hosts` alias or a reverse-proxy domain, add that name to `OPENRIG_ALLOWED_HOSTS`.
- If a local app or development server on another port calls the daemon from a browser, add its origin to `OPENRIG_ALLOWED_ORIGINS`.

Each refusal says which setting to add, and both need a daemon restart. The details are in [Browser access and allowed addresses](https://github.com/mvschwarz/openrig/blob/v0.6.4/docs/reference/browser-access.md) ([#358](https://github.com/mvschwarz/openrig/pull/358), [#372](https://github.com/mvschwarz/openrig/pull/372)).

### Repairs made after the candidate was cut

These repairs went into the candidate after it was cut.

- **Bundles keep binary files intact.** `rig bundle create` re-encoded binary files in agent packages ([#245](https://github.com/mvschwarz/openrig/issues/245), [#257](https://github.com/mvschwarz/openrig/pull/257)).
- **Local commands reach the daemon you started.** A daemon started with `rig daemon start --port` is now the one other commands talk to ([#246](https://github.com/mvschwarz/openrig/issues/246), [#266](https://github.com/mvschwarz/openrig/pull/266)).
- **A rig's only seat can be relaunched fresh.** `rig seat launch --fresh --stop` on a single-seat rig no longer refuses after stopping the seat ended the tmux server ([#265](https://github.com/mvschwarz/openrig/issues/265), [#267](https://github.com/mvschwarz/openrig/pull/267)).
- **More time for Claude's capability check.** A managed Claude launch with an explicit permission mode first reads `claude --help`. That check now gets five seconds instead of one. Answers arriving within the longer budget can succeed; a timeout can still refuse the launch. Slow answers were reported when several seats started at once ([#260](https://github.com/mvschwarz/openrig/issues/260), [#271](https://github.com/mvschwarz/openrig/pull/271)).
- **Seats launch after an upgrade removes the old version.** Fresh launches and restores use the running version's built-in startup files instead of failing on paths into the removed install ([#261](https://github.com/mvschwarz/openrig/issues/261), [#269](https://github.com/mvschwarz/openrig/pull/269)).
- **Claude seats take messages after a full down and up.** When a managed Claude seat resumes in auto mode, it accepts ordinary messages again once OpenRig confirms the same Claude process is running in its pane. A resume it can't confirm asks for your attention instead of starting a fresh conversation ([#287](https://github.com/mvschwarz/openrig/pull/287), toward [#273](https://github.com/mvschwarz/openrig/issues/273)).
- **Natively installed Claude is recognized.** OpenRig recognizes a native Claude install behind its managed shell wrapper, including versioned install paths. When it can't observe the runtime, ordinary delivery goes ahead with a warning; a pane that is plainly an idle shell, or the wrong recipient, is still refused ([#310](https://github.com/mvschwarz/openrig/pull/310), a follow-up to [#197](https://github.com/mvschwarz/openrig/issues/197)).
- **Restoring an older Claude seat keeps an uncertain launch.** If the resume check can't tell whether the conversation came back, the restore keeps the new session and asks for attention instead of closing it ([#345](https://github.com/mvschwarz/openrig/issues/345), [#346](https://github.com/mvschwarz/openrig/pull/346)).
- **Replacing proof files doesn't write through links.** `rig proof add --replace` now swaps in a new file, so a symlinked or hard-linked artifact no longer overwrites the other path's contents ([#307](https://github.com/mvschwarz/openrig/pull/307)).
- **Slack keeps long messages, and retry errors stay contained.** A message from a registered person is stored with its complete text; before, anything past 1,800 characters was lost. A storage error while the gateway retries undelivered events is now logged instead of escaping ([#361](https://github.com/mvschwarz/openrig/issues/361), [#375](https://github.com/mvschwarz/openrig/issues/375), [#404](https://github.com/mvschwarz/openrig/pull/404)).

### Everything else since 0.6.3

**Messaging and delivery.** An unverified runtime is reported separately from a stopped agent ([#240](https://github.com/mvschwarz/openrig/pull/240)). tmux reads use printable separators and a shell-free command path ([#179](https://github.com/mvschwarz/openrig/pull/179), [#167](https://github.com/mvschwarz/openrig/pull/167)). Native process checks no longer depend on your locale ([#239](https://github.com/mvschwarz/openrig/pull/239)). Event subscriptions cancelled during replay are released ([#233](https://github.com/mvschwarz/openrig/pull/233)). CLI request deadlines cover the whole response, and a body that fails after its headers is reported as an unknown outcome ([#201](https://github.com/mvschwarz/openrig/pull/201)).

**Queue, seats and rigs.** A blocked row keeps its park timer through a seat handover, and a rerouted row's periodic timer is retired ([#242](https://github.com/mvschwarz/openrig/pull/242)). Closed queue items show the right pickup state ([#176](https://github.com/mvschwarz/openrig/pull/176)). Discovery claims survive background rescans ([#237](https://github.com/mvschwarz/openrig/pull/237)). A seat launch that times out reports an unknown outcome ([#191](https://github.com/mvschwarz/openrig/pull/191)). Attaching accepts runtime guards for existing nodes ([#228](https://github.com/mvschwarz/openrig/pull/228)). Kernel Claude seats get the shared activity hooks ([#178](https://github.com/mvschwarz/openrig/pull/178)). An unset native Claude config selection stays unset ([#225](https://github.com/mvschwarz/openrig/pull/225)). Importing YAML over a stopped rig with the same name archives the old one and shows its ID and unarchive command ([#196](https://github.com/mvschwarz/openrig/pull/196)).

**Files, transfer and context.** SSH, rsync and Herdr output keeps UTF-8 intact across chunks ([#230](https://github.com/mvschwarz/openrig/pull/230), [#241](https://github.com/mvschwarz/openrig/pull/241)). Local rsync directory operands are preserved ([#231](https://github.com/mvschwarz/openrig/pull/231)). Atomic file edits keep the executable bit ([#235](https://github.com/mvschwarz/openrig/pull/235)). File-shaped entries are projected instead of failing ([#185](https://github.com/mvschwarz/openrig/pull/185)). Oversized suffix ranges are clamped ([#234](https://github.com/mvschwarz/openrig/pull/234)). Headings inside fenced examples aren't treated as context addresses ([#236](https://github.com/mvschwarz/openrig/pull/236)). `rig env status` says when a service receipt is stale ([#232](https://github.com/mvschwarz/openrig/pull/232)).

**Platform and setup.** Codex readiness works with providers other than OpenAI ([#222](https://github.com/mvschwarz/openrig/pull/222)). Removing Codex activity hooks leaves the rest of your config untouched ([#186](https://github.com/mvschwarz/openrig/pull/186)). Daemon liveness on Windows no longer uses `ps` ([#173](https://github.com/mvschwarz/openrig/pull/173)). Module URLs and transcript paths are portable ([#168](https://github.com/mvschwarz/openrig/pull/168)). `ps` rows whose command name contains spaces are kept ([#82](https://github.com/mvschwarz/openrig/pull/82)).

**Onboarding and repository.** The onboarding text that new seats read now covers both ways a build goes wrong, and the skills router says a project, rig or machine may add its own skills ([#303](https://github.com/mvschwarz/openrig/pull/303)). Release checks skip tag diffs when old tags are absent ([#152](https://github.com/mvschwarz/openrig/pull/152)), and security and integration PRs are asked for practical scenarios ([#224](https://github.com/mvschwarz/openrig/pull/224)).

Fixes merged to main after this candidate was cut, including many community contributions, aren't in this release. They'll ship in the next release, with their credits.

### How it was tested

Most installed and real-agent results below come from earlier builds of this candidate. The final package received the package-content/stock check and the affected Slack component checks; unchanged-path evidence was carried forward through checked package deltas.

- **Required checks:** the integrated release changes passed their recorded CI runs. The release checks cover build and packaging, types, repository checks, package test suites and an installed-package scenario.
- **Scripted checks without real agents:** installed copies of candidate builds ran the repository's scripted checks. Three known failures remain: two cases in plugin usage reporting ([#251](https://github.com/mvschwarz/openrig/issues/251), fixed on main for the next release), and `rig proof add --file` dropping a leading byte order mark from the stored file ([#250](https://github.com/mvschwarz/openrig/issues/250)).
- **A fresh first-time install** ran Claude-only, Codex-only and mixed teams through useful work, with seats handing work and review results to each other, then a warm resume and a graceful reboot. The tester approved the providers' ordinary permission prompts as a first-time user would.
- **Real Claude Code agents on a test server:** after a full down and up, a Claude seat took and answered an ordinary message, carried on with its own queue work, and kept its conversation through a daemon restart.
- **The final package's Slack checks:** tests of the installed Slack components kept long inbound messages whole. In both retry-fault cases, the gateway logged the error, kept running and delivered the event once on the next automatic retry. These used synthetic connections on Linux with the package's existing dependencies. They aren't a live Slack test or a fault trial of the whole daemon.

**Tested environments**, from the run receipts. Unlisted versions are not established by this summary.

| Run | Platform | Versions |
|---|---|---|
| Fresh install | macOS on Apple silicon | Claude Code 2.1.286, then 2.1.287 after the warm resume (the launcher version changed between phases); Codex 0.159.3; Node 24.21.0 |
| Test server | Ubuntu Linux, x86-64 | Claude Code 2.1.220, Codex 0.145.0 |
| Final Slack checks | Linux, x86-64 | Node 22.22.1; no providers |

The tested release-candidate package's SHA-256 is `5344a48a747629f71d4427ce52d24e6e1034e9097b4d5d34ec125d5396fa66b6`; 0.6.4 differs from it only in its version and release notes. The 0.6.4 package SHA-256 is `251f3622587eef7f84289292a90547dec3cc5b53a89c93600c3296da91d7445f`.

### Known limits

- **A restore can report a problem with a seat that works.** In the test-server run, `rig up` after a full down exited with an error, reporting that the Claude seat needed attention, while that seat went on to take and answer an ordinary message. `rig restore-check` also reported a failure for that rig ([#273](https://github.com/mvschwarz/openrig/issues/273)).
- **Codex under its default sandbox.** In the test-server run, Codex 0.145.0 under its default workspace-write sandbox could not reach the local daemon, blocking its queue work ([#275](https://github.com/mvschwarz/openrig/issues/275)). That run did not prove cross-seat queue handoffs; its successful queue continuation was Claude working its own row.
- **After a reboot** the daemon doesn't come back on its own. Start it with `rig daemon start`, then bring your rig back with `rig up <name>`.
- **Stopping the daemon** can report a timeout while closing connections ([#166](https://github.com/mvschwarz/openrig/issues/166)).
- **Setup's optional cmux step** can report an error.
- **Browser access** protects against unknown web pages and names. It isn't complete browser isolation, so keep the daemon on loopback or your tailnet. The browser-access page lists its other limits.
- **Windows** wasn't tested.

### Thanks

To the people whose pull requests are in this release: [@rudycelekli](https://github.com/rudycelekli), [@nvtoan0201-swe](https://github.com/nvtoan0201-swe), [@MTG-Thomas](https://github.com/MTG-Thomas), [@hobostay](https://github.com/hobostay), [@hoklims](https://github.com/hoklims), [@mvdpoel](https://github.com/mvdpoel), [@oodadoudou](https://github.com/oodadoudou) and [@Coder8124](https://github.com/Coder8124).

And to the people whose reports shaped it: [@m3ac-AllbrittenJ](https://github.com/m3ac-AllbrittenJ) for [#260](https://github.com/mvschwarz/openrig/issues/260) and [#261](https://github.com/mvschwarz/openrig/issues/261), [@rudycelekli](https://github.com/rudycelekli) for [#361](https://github.com/mvschwarz/openrig/issues/361) and [#375](https://github.com/mvschwarz/openrig/issues/375) and their fixes, [@korallis](https://github.com/korallis) for the park-timer finding in [korallis/agent-stack#61](https://github.com/korallis/agent-stack/pull/61), and [@dmelo](https://github.com/dmelo) for [#197](https://github.com/mvschwarz/openrig/issues/197).

## [0.6.3]

- Recognize running managed Claude Code seats behind OpenRig's shell wrappers
  using pane lineage, foreground process and native session identity checks.
  This repairs the 0.6.2 messaging refusal reported by
  [@dmelo](https://github.com/dmelo) in
  [#197](https://github.com/mvschwarz/openrig/issues/197)
  ([#220](https://github.com/mvschwarz/openrig/pull/220)).
- Clean up unusable snapshot helpers when their ownership is proven, instead
  of accumulating them on repeated attempts. Thanks to
  [@z4cc](https://github.com/z4cc) for
  [#188](https://github.com/mvschwarz/openrig/issues/188)
  ([#189](https://github.com/mvschwarz/openrig/pull/189)).
- Keep archived duplicate rigs out of seat-reference resolution and preserve
  another live seat's session and queue work when removing a stale node.
  Thanks to [@Farkinell](https://github.com/Farkinell) for
  [#174](https://github.com/mvschwarz/openrig/issues/174)
  ([#181](https://github.com/mvschwarz/openrig/pull/181)).

- Protect proof media from artifact writes: reject binary artifact bodies and
  require an explicit `--replace` to overwrite an existing Markdown artifact
  ([#177](https://github.com/mvschwarz/openrig/pull/177)). Repository script tests
  also run serially to prevent interference from shared build outputs
  ([#221](https://github.com/mvschwarz/openrig/pull/221)).

See [0.6.3 release notes](docs/releases/v0.6.3.md) for the verification limits.
Source regression coverage does not establish installed Claude/Fedora delivery.

## [0.6.2]

- Start with two Claude Code agents, two Codex agents, or a Claude owner and
  Codex checker, using the same first-project task and review path. Agent-guided
  setup recommends a scoped `rig` command allowance after your explicit choice;
  broader permissions remain separate
  ([#147](https://github.com/mvschwarz/openrig/pull/147)).
- Install schema-version-2 bundles into `--target` and launch from those retained
  files. Local CLI bundle paths resolve from your working directory; conflicting
  target files are preserved ([#146](https://github.com/mvschwarz/openrig/pull/146)).
  Without `--target`, `rig up <file>.rigbundle` installs into your current directory, so run it from the project folder you want.
- Refuse message delivery into a bare shell where an agent runtime should be
  running ([#150](https://github.com/mvschwarz/openrig/pull/150), fixes
  [#142](https://github.com/mvschwarz/openrig/issues/142)).
- Preserve the named target during managed launches after a tmux/host restart,
  instead of confusing it with an old bare pane binding; existing identity checks
  remain. Thanks to [@diaztunjano](https://github.com/diaztunjano) for reporting
  [#141](https://github.com/mvschwarz/openrig/issues/141), addressed by
  [#151](https://github.com/mvschwarz/openrig/pull/151).
- Repair self-host sender identity, tmux window parsing, Codex hook-path
  canonicalization, Pi input editing, TUI health display and restore diagnostics;
  carry runtime hints to Herdr and allow configured Anthropic endpoint forwarding.
  See the [community fixes and credits](docs/releases/v0.6.2.md#community-fixes).

See [0.6.2 release notes](docs/releases/v0.6.2.md) for usage and compatibility.
Installed first-use and reboot/power-loss verification remain pending; these
source changes do not establish those outcomes.

## [0.6.1]

- One version-matched agent help guide: `rig context get help`, also available
  inside the installed package when the CLI cannot run. It links setup, restart,
  permissions and instance guidance, with a support route at hello@openrig.dev
  ([#113](https://github.com/mvschwarz/openrig/pull/113)).
- `rig view show execution --project <catalog-id> --mission <mission>` selects
  a catalogued project's missions. Thanks to
  [@dajiaohuang](https://github.com/dajiaohuang)
  ([#105](https://github.com/mvschwarz/openrig/pull/105)).
- Recognize the Codex `»` conversation prompt during startup/resume checks,
  including after a dismissed hook-review panel. Unresolved menus remain gates.
  Thanks to [@dajiaohuang](https://github.com/dajiaohuang)
  ([#111](https://github.com/mvschwarz/openrig/pull/111)).
- Repair the bundled Vault skill's frontmatter and check shipped skill headers
  ([#115](https://github.com/mvschwarz/openrig/pull/115)); remove historical
  development evidence from the public source tree
  ([#118](https://github.com/mvschwarz/openrig/pull/118)) and the retired TUI
  drivability prototype ([#119](https://github.com/mvschwarz/openrig/pull/119)).
- Run eight PR test jobs, including the UI suite and one installed queue-durability
  scenario with an intentional failure control
  ([#117](https://github.com/mvschwarz/openrig/pull/117)). This does not cover all
  historical scenarios or every platform.
- Parse SQLite boot timestamps as UTC on non-UTC hosts so current identity and
  context readings are compared with the correct generation start time. Thanks
  to [@Coder8124](https://github.com/Coder8124)
  ([#124](https://github.com/mvschwarz/openrig/pull/124)).
- Recognize headerless Codex conversations with custom status-line field order
  and mixed-case model names ([#125](https://github.com/mvschwarz/openrig/pull/125));
  thanks to [@Hexgunner69](https://github.com/Hexgunner69) for the report and
  [@Aummadour](https://github.com/Aummadour) for regression cases. The separate
  stale restore-warning issue is not fixed by this change.
- Resolve a linked worktree's Git metadata directories for Codex fresh launches
  instead of passing its `.git` file as a directory
  ([#126](https://github.com/mvschwarz/openrig/pull/126)); thanks to
  [@mgall-ibizdigital](https://github.com/mgall-ibizdigital) for the report and
  suggested approach.

See [0.6.1 release notes](docs/releases/v0.6.1.md) for changes and compatibility
limits. Slack manifest/setup assistance and Rig Stream classification remain
experimental; no new validation of those experiments is claimed.

## [0.6.0]

- **Breaking:** OpenRig requires Node.js 22 or 24 and uses better-sqlite3 13.
  Node 20 is no longer supported, and the install check refuses it; Node 26 is
  untested. Switch Node, then reinstall the CLI; existing
  data is migrated in place. See [Moving off Node 20](README.md#moving-off-node-20).
  Thanks to [@jimallen](https://github.com/jimallen) for reporting the Node 26
  install failure and proposing the upgrade ([#16](https://github.com/mvschwarz/openrig/pull/16)).
- Choose permissions per seat for future launches with
  `rig seat set-permissions <seat> --mode <mode> --reason <text>`. Codex
  `full_bypass` now also sets `-a never`; Claude Code modes such as `auto` are
  accepted only when the managed executable supports them. Rig-level verbs move
  to `rig policy permissions …`, with the old verbs kept as aliases. Thanks to
  [@DoowanKang](https://github.com/DoowanKang) ([#30](https://github.com/mvschwarz/openrig/issues/30))
  and [@djogss](https://github.com/djogss) ([#33](https://github.com/mvschwarz/openrig/issues/33)).
- Protect a seat where you type by hand with `rig seat set-typing-guard`. While it
  is on, automatic messages and wakes are held instead of typed in; the default is
  unchanged. Thanks to [@some-marketing](https://github.com/some-marketing)
  ([#48](https://github.com/mvschwarz/openrig/issues/48)).
- Experimental: `rig slack manifest` prints the Slack app manifest offline, with a
  prefilled create-app link, and a new setup guide describes the manual steps.
  Creating the app remains a step you do in Slack, and the steps have not been
  confirmed against a real app creation. The existing Slack connector is not
  experimental.
- Open a whole rig in Herdr from the TUI (`term ▸ rig <name>`), up to 16 seats per
  tab in a workspace named after the rig; the empty starting tab is closed only
  when that is confirmed safe. Thanks to [@shintaii](https://github.com/shintaii)
  ([#26](https://github.com/mvschwarz/openrig/issues/26)).
- Pi seat activity reports carry the occupant generation and are accepted only
  for the seat's current occupant. Thanks to
  [@DoowanKang](https://github.com/DoowanKang) ([#29](https://github.com/mvschwarz/openrig/issues/29)).
- The kernel starter summary identifies the library preview and explains automatic
  runtime-variant selection. Thanks to [@tgrundtvig](https://github.com/tgrundtvig)
  ([#21](https://github.com/mvschwarz/openrig/issues/21)).
- Codex seats launch with `--no-daemon` when supported. Thanks to
  [@reisalbuquerque](https://github.com/reisalbuquerque) ([#69](https://github.com/mvschwarz/openrig/issues/69)).
- Missions without a `metadata` block no longer fail the readiness reader. Thanks
  to [@shravansumanthanan](https://github.com/shravansumanthanan) for the fix and
  [@kainne44](https://github.com/kainne44) for the report
  ([#72](https://github.com/mvschwarz/openrig/issues/72)).
- Experimental and optional, off by default: a classifier seat can have Jev,
  through OpenRouter, label Rig Stream observations. Check, turn on or turn off
  with `rig project experimental status|enable|disable --config <file>`, then run
  one bounded foreground `rig project wake … --experiment <file>`. Labels are
  advisory, with no accuracy or reliability claim, and the feature may be
  incomplete. See [stream classification](docs/reference/stream-classifier-worker.md).
- Report problems with either experiment through a
  [GitHub issue](https://github.com/mvschwarz/openrig/issues/new/choose) or a pull
  request ([CONTRIBUTING.md](CONTRIBUTING.md)).

Includes [#77](https://github.com/mvschwarz/openrig/pull/77),
[#84](https://github.com/mvschwarz/openrig/pull/84) by
[@mvdpoel](https://github.com/mvdpoel), [#91](https://github.com/mvschwarz/openrig/pull/91)
and [#94](https://github.com/mvschwarz/openrig/pull/94).

Release preparation: [#109](https://github.com/mvschwarz/openrig/pull/109).
An ordinary candidate-tarball install with real postinstall passed on fresh
macOS 15 ARM64 / Node.js 22.22.1, including SQLite 13, all 89 migrations,
write/reopen and unauthenticated daemon startup/shutdown. Fresh Node 24 install
and authenticated native fresh/resume/fork permission enforcement were not
completed. See the [verification scope](docs/releases/v0.6.0.md#verification-scope)
and [known limitations](docs/releases/v0.6.0.md#known-limitations). The final
artifact will be separately bound to the merged release commit.

## [0.5.17]

- Install the CLI with Bun as well as npm: `bun add -g @openrig/cli`. The package
  no longer depends on the unpublished `@openrig/daemon`; it imports the daemon
  copy it already ships, which also makes the package smaller. OpenRig still runs
  on Node.js, and Bun may block the package's postinstall check. Thanks to
  [@drewpayment](https://github.com/drewpayment) for reporting this
  ([#66](https://github.com/mvschwarz/openrig/issues/66)).

Includes [#68](https://github.com/mvschwarz/openrig/pull/68). The Node support
range and SQLite version are unchanged.

## [0.5.16]

- Let a rig write Claude Code's managed instruction blocks to `CLAUDE.local.md`
  instead of a tracked `CLAUDE.md`, with `managed_blocks: { claude-code: CLAUDE.local.md }`.
  The default stays `CLAUDE.md`, and Codex stays on `AGENTS.md`. Blocks already
  written to `CLAUDE.md` are not moved; remove them by hand after switching.
  Thanks to [@hvpaiva](https://github.com/hvpaiva) for reporting and proposing
  this ([#25](https://github.com/mvschwarz/openrig/issues/25)).
- Add an advisory portability report for pull requests. It lists added lines
  that contain machine-, network- or account-specific values. Findings never
  fail the check; operational errors, such as a git failure, still do.
- Show badges and a short demo of agents working in the README.

Includes [#54](https://github.com/mvschwarz/openrig/pull/54) and
[#56](https://github.com/mvschwarz/openrig/pull/56) by
[@mvschwarz](https://github.com/mvschwarz). The Node support range and SQLite
version are unchanged.

## [0.5.15]

- Recognize Codex through shell and Node launchers during startup and recovery,
  while keeping uncertain process identity visible.
- Skip recognized Codex update notices without installing provider updates, and
  give clearer startup recovery guidance, including `rig up <name> --existing`.
- Add the OpenRig Software Factory recipe and worked example for continuing
  reviewed work, with incremental team growth using `rig grow`.
- Guide agents through user-chosen command permissions, preserving existing rules
  and explaining project versus user scope. Permission defaults are unchanged.
- Explain provider hooks, workspace trust and other machine changes before the
  first launch.
- Show Pi replies and tool progress, retain managed OpenRig context in shell
  tools, and report bounded provider errors without exhausted-retry duplicates.
- Submit pasted Pi messages explicitly and handle input beyond the terminal's
  canonical buffer limit, including cancellation and oversized-input recovery.
- Add a guarded retry for an added seat whose first startup failed during resource
  projection; retain its complete original configuration for recovery.

Pi support remains qualified and supervised: controlled coding and continuity
were verified, but ordinary useful-task completion and unattended teamwork remain
unverified. Shipped permission defaults, the Node support range and SQLite version
are unchanged; project work-policy features are outside this release.

Includes [#37](https://github.com/mvschwarz/openrig/pull/37) by
[@danielkuykendall23-boop](https://github.com/danielkuykendall23-boop), and
[#38](https://github.com/mvschwarz/openrig/pull/38),
[#39](https://github.com/mvschwarz/openrig/pull/39),
[#45](https://github.com/mvschwarz/openrig/pull/45) and
[#46](https://github.com/mvschwarz/openrig/pull/46) by
[@mvschwarz](https://github.com/mvschwarz).

**Known compatibility limitation:** on macOS arm64 with Node 24, SQLite dependency
installation can fail when a suitable prebuilt binary is unavailable, and
compiler-built SQLite has also shown runtime cleanup failures. Use Node 22 on
that platform for now; the declared Node support range is unchanged.
See [the release notes](docs/releases/v0.5.15.md) for starting commands and guidance.

## [0.5.14] - 2026-09-14

VM inspection was accepted: generally zero-to-two-second loading with
occasional timeouts, formatting, icon colors and default views. This is an
observed result, not a general latency or availability guarantee. The completed
single-consumer Slack/phone exercise remains evidence for unchanged notifications.

- Enter a confirmed running rig directly, with responsive Help, Skip and Local
  during slow or unverified startup.
- Keep the navigator and labelled useful content during page/rig changes, slow
  reads and failures; preserve scope identity, passive prior content and confirmed
  removal semantics. Read the selected rig before unrelated fleet details.
- Send complete bounded human briefs with related thread detail, distinguish
  quiet FYIs from decisions, and retain delivery/reply correlation.
- Find instance-wide Human requests and delivered Updates in Feed; open Health,
  Configuration and Connections under System, with six top-level entries.
- Browse Feed categories, explicitly expand Specs kinds and Derived terminal
  views, and find Saved views without expanding the whole catalog.
- Read mission outcomes, current or planned owner, blockers and next dependencies
  above slice boxes at both terminal widths. Native accepted judgments drive
  completion; assigned or reopened work and mission lifecycle remain distinct.
- Reduce repeated terminal inventory work while preserving saved-view preview
  and explicit Herdr Open; no general latency improvement is claimed.
- Keep primary queue facts readable when optional blocker descriptions fail;
  bound fleet reads across stages and avoid duplicate policy/receipt read work.
- Reduce restore/startup inventory scans with selective event indexes, preserving
  history and projection results; private replay is not a live latency guarantee.
- Preserve nullable identity provenance during queue-history archival. Shared
  history, RECENT and OWNER/receipt readers now include archived records;
  unknown historical provenance stays null rather than being reconstructed.

Root, CLI, daemon and web UI are `0.5.14`; terminal TUI remains `0.1.0`.
Migration head advances to `084_inventory_event_indexes`, following review read
indexes in 083, archive identity provenance in 082 and explicit human-intent fields
in migration 081. Private installed review and controlled notification checks
retain their exact candidate and
runtime attribution. See [the release notes](docs/releases/v0.5.14.md) for
operator guidance and verification limits.

Known limitations: the inherited CLI health-check deadline can reject a queue
command before its request is sent; that defect and occasional server delay are
not fixed here. Same-candidate recovery did not establish durable responsiveness.
Bundled Workflow Specs can disappear from discovery when an upgrade changes the
install directory; that fix is explicitly deferred beyond 0.5.14. Recorded
shutdown/config-preservation uncertainties and the prior recorder-write failure
remain disclosed.

## [0.5.13] - 2026-09-10

**Status**: release candidate, unpublished. Exact-cut substance review,
release verification and publication remain pending; live adoption is separate.

- Enter the TUI with useful Help, Skip and local intent reading even while
  the daemon is unavailable or its state is unverified.
- Choose a project, read its current sources and follow links, then return
  to the same place without confusing projects that share a name.
- Separate requests needing human action from updates in ATTENTION, and
  inspect their source without implying approval.
- Preview saved or derived terminal views before deliberately opening them;
  navigate CONFIG, Help and health with readable values at narrow widths.
- Choose scoped human-led or delegated oversight and retain current context,
  assessment and action evidence without claiming improved behavior.
- Update Git-backed context through an explicit merge that preserves local
  authorship, conflicts and the distinction between selected and consumed bytes.

Root, CLI, daemon and web UI are `0.5.13`; terminal TUI remains `0.1.0`.
Migration head advances to `080_scoped_operating_posture`. Natural behavioral
effect remains **UNOBSERVED** and human time cost **UNMEASURED**. The default
multi-client control-socket limitation remains disclosed and unfixed.
See [the full release notes](docs/releases/v0.5.13.md) for usage and proof limits.

## [0.5.12] - 2026-09-09

**Status**: release candidate; exact-cut review, final verification and
publication remain pending.

- Record authorized proof judgments and corrections once; derive affected
  slice, mission and project readiness with attributable evidence.
- Inspect authored versus running graphs, deliberately adopt supported
  revisions, and reconcile ambiguous operations without duplicate work.
- Discover exception ownership before failure; admit dependency-failure
  tasks/wakes atomically and recover one occurrence without hiding another.
- Keep healthy unchanged waits quiet while preserving change-driven wake,
  bounded recovery and explicit expansion of compact reads.
- Enter through bare interactive `rig` for normal startup and selective
  return, preserving conversation history or requesting an explicit fresh start.
- Browse general instance settings and provenance in CONFIG, with Slack as
  one subsection and passive, secret-safe inspection.

Root, CLI, daemon and web UI are `0.5.12`; terminal TUI remains `0.1.0`.
Migration head remains `079_workflow_lifecycle_parallel`. Accepted development
and native evidence retains its original attribution; release preparation does
not imply a new human usability study, full-platform run or public adoption.
See [the full release notes](docs/releases/v0.5.12.md) for operational guidance
and known limits.

## [0.5.11] - 2026-09-07

**Status**: release candidate; final verification and publication remain pending.

- Start useful repository work with the focused `first-project` owner/checker
  team and an attachable shared kernel TUI.
- Inspect workflow owners and waits, declared spec purpose, effective instance
  configuration, and human connection state in the ordinary TUI.
- Navigate with command completion, readable Recent activity, and persistent
  timezone selection. Unverified daemon probes no longer read as confirmed down.
- Reuse project release profiles that retain both the release ceremony and the
  actual post-release boundary, independently of successor scope.
- Preserve context delivery and generation evidence; honor authored startup
  proof selection; improve exception routing, bounded shutdown receipts,
  startup child identity, and cross-host origin attribution.
- Diagnosis `show`/`list --json` now return summaries; use `--full --json`
  for complete evidence. Queue previews also print an exact full-read command.

Root, CLI, daemon, and web UI are `0.5.11`; terminal TUI remains `0.1.0`.
Migration head remains `079_workflow_lifecycle_parallel`.

The health-agent experiment remains a POC, and the Herdr journey requires no
plugin. Neither is a new cold-agent architecture or a plugin/adoption claim.
See [the full release notes](docs/releases/v0.5.11.md) for operational guidance
and the retained verification limits.

## [0.5.7] - 2026-09-01

**Status**: release-cut candidate. Final release-wide verification and public
publish remain release-manager gates.

### Summary For Installing Agents

- **Package versions**: root, CLI, daemon, and web UI are `0.5.7`; the terminal
  TUI remains `0.1.0`.
- **Migration**: head advances `076` → `077_node_session_source`; normal daemon
  startup applies the ordered migration list automatically.
- **Theme**: elastic topology lifecycle and coherent work delivery.

### Elastic topology lifecycle

- Create a rig without hand-authored YAML; grow existing or new pods in single
  or batch operations; and preserve faithful spec show/export, including a
  member's declared agent-image source.
- Refuse unsafe shrink while work is active. Explicit drain fallback preserves
  queue identity and state, checks that the destination session is live, and
  removes only the intended target; ordinary cleanup stays direct.

### Coherent work delivery

- Compose product-journey SDLC context across world, project, mission, and
  slice layers, with useful non-overwriting scaffold defaults.
- Accept optional project YAML enrichment with explicit warnings and default
  fallback, load Markdown by section address, and support explicit project
  selection, switching, root isolation, and ambiguity refusal.
- Project the complete catalog of public plugin-only skills together with the
  helper files their instructions reference.

### Deferred and post-release

- Restore honesty is deferred to `0.5.8`.
- Cleaned parent-host two-project dogfood runs after release.

See [`docs/releases/v0.5.7.md`](docs/releases/v0.5.7.md) for the full notes.

## [0.5.6] - 2026-08-30

**Status**: shipped; **"world-building as context engineering."** OpenRig 0.5.6 ships the context system's next layer, makes long-running agents durable, and makes messages to humans trustworthy. Three themes: the context a seat runs on is structured, tagged, and verifiable; an agent seat can now outlive its own context window without a human managing the transition; and anything routed to a human carries proof of delivery. **v0.5.6 contains v0.5.5 in full.**

### Summary For Installing Agents

- **Package version**: bumps from `0.5.5`.
- **Migrations**: THREE new (apply automatically on daemon start; no manual steps). Head advances `073` → `076`:
  - `074_context_usage_watchdog.ts`
  - `075_context_usage_watchdog_generation.ts`
  - `076_owner_notification_levels.ts`
- **Node engines**: unchanged.
- **API surface**: existing commands remain; additive verbs and configuration below.
  - New verbs: `rig view show execution`, `rig scope resolve-notes`.
  - New watchdog condition: `usage-threshold` (`rig watchdog`).
  - New continuity policy: `compaction_strategy` in the AgentSpec (four modes) with a declared `mechanic`.
  - New reference docs at stable paths: `docs/reference/sdlc-conventions.md`, `docs/reference/mission-install.md`, `docs/reference/lore-routing.md`, `docs/reference/planning-dial.md`, `docs/reference/wave-sdlc.md`, `docs/reference/release-boundary.md`, `docs/reference/product-management-pass.md`.
- **Context packs**: 41 ship (up from 39).
- **Delivery defaults**: deliberately wide open (post at `NOTICE` and above, interrupt at `ALERT` and above). Tune down from measured volume with the two dials rather than pre-filtering.
- **Continuity modes**: opt-in per seat; unconfigured seats keep today's behavior exactly.

### The context system: structured, tagged, verifiable

- **The mission install.** A documented five-layer convention (`docs/reference/mission-install.md`) for installing project context into a seat: the pieces, their arrangement, the seat's own position, the current contract, and a derive-your-own-delta step that proves the install was consumed rather than skimmed.
- **Lore routing.** What a seat learns locally routes into addressable, rig-local lore packs (`docs/reference/lore-routing.md`) — carried with a maturity stage from birth, and structurally excluded from anything that ships.
- **Taxonomy everywhere.** Every pack entering `rig context` carries its class — WORLD / LORE / SKILLS / MISSION — surfaced in listings, with a loud refusal for untagged packs.
- **A public world pack with checkable claims.** The public onboarding pack is authored as atoms whose claims each carry a check that can fail, with the verifier shipped inside the pack — public content that cannot rot silently.
- **A complete, self-retrievable skill index.** The skill router's index now covers the full shipped set, is retrievable through the routes it teaches, and carries a recurrence test so coverage gaps stay found.
- **A substance gate for what ships.** A whole-surface review pass over every packaged file (bundle and npm surfaces included) runs as a named release step; this release shipped with all 5,316 packaged files passing.

### Continuity: seats that outlive their context windows

- **Continuity policies in the agent spec.** `compaction_strategy` is now live configuration with four modes: `default-compaction`, `managed-compaction`, `handover`, and `apprentice-handover`. Modes apply to Claude seats (positive runtime matching — Codex seats keep their native behavior) and resolve through the same spec-default < profile < member precedence as the rest of the agent spec.
- **The apprentice handover, automated.** A seat declaring `apprentice-handover` gets two armed triggers: near its context threshold, the system creates a fresh successor seat and runs its onboarding install; nearer the wall, it mints an owned handover work item for the seat that executes the swap. The executing seat is declared configuration (`mechanic:` on the policy) — never inferred from topology, and arming refuses loudly if it is missing.
- **Managed compaction with honest restores.** Seats in `managed-compaction` mode get a pre-compaction prep nudge (deposit your state before the window closes) and, after a configured restore, a durable receipt recording how much usable context the restore actually recovered — so a restore that silently refills the window instead of recovering width is visible.
- **Context-usage triggers as a primitive.** `rig watchdog` gains a usage-threshold condition: fire any command when a seat's context usage crosses a calibrated per-seat threshold. The continuity modes are built on it; your own automation can be too.

### The human layer: delivery you can prove

- **No more silent fall-through.** One destination resolver classifies every dispatch: terminal-bound seats use the terminal; registered humans and virtual seats route through the gateway; nothing falls through to a terminal lookup that cannot succeed. Unregistered external addresses get a structured, teaching refusal.
- **Delivery receipts on the work item.** Every gateway post writes its receipt atomically on the queue row: `posted` (with the message timestamp and channel), `transport-failed` (with the error), or — derivably — `never-posted`. `rig queue undelivered` now consults that ledger first and returns only genuine failures. "Did this reach them?" is one read.
- **Notification levels, one vocabulary.** Queue transitions classify as `RECORD` < `NOTICE` < `ALERT` at write time — a human-required decision is `ALERT`; system ceremony events are `NOTICE`; the rest is durable record. Two independent dials configure the minimum level that posts and the minimum level that interrupts.
- **A delivery-rules engine.** Stored per-human preferences and availability decide how each message class is delivered. An `off` preference suppresses interruption — never the durable record, the post, or the receipt. Away windows defer routine traffic into digests (4-hour and daily), with exactly-once delivery by construction: durable episode identities, retry until a real receipt, and structurally non-overlapping digests.
- **Files dropped in Slack become work.** A file or image upload lands as a work item with the file transferred to local storage and referenced by path — authenticated download, size-bounded, per-file failures named, and no URL or token ever written to a row. A park blocked on a registered human automatically enters the alert path and posts exactly once per episode.

### Operational honesty

- A rate-limited seat gets exactly one timed wake at its stated reset.
- A seat holding claimed live work while sitting idle gets woken by the system, consuming the arbitrated activity oracle — with exactly one wake per park episode.
- Refocus state keys to the current occupant of a seat; a fresh occupant never inherits a predecessor's baselines.
- `rig ps` counts claimed in-progress work as assigned work.
- Sends refuse empty bodies; unknown daemon API routes return JSON 404s.
- Stuck-sweep findings stop re-minting after closure; cross-host custody verification completes durably instead of refreshing forever.
- Blocker actuation is unified: one helper, cross-host closure honest, delivery after the transaction commits.
- Rig expansion and serialization preserve what they were given: `session_source` versions, `services`, and member overrides survive round-trips; fork forwards model, role, restore policy, and label.
- `rig view show execution` derives who is building what, what is next, and each item's completion rung (locked / built / reviewed / folded / adopted) at read time — unknowns render as INDETERMINATE, never as idle or done.

### Process and reference

- The SDLC conventions document is now a component menu: choose per mission from the simple flow, the wave model, or the rigorous overlay, with planning rigor as a dial. Four full references ship at `docs/reference/`: `planning-dial.md`, `wave-sdlc.md`, `release-boundary.md`, and `product-management-pass.md`, joined by `mission-install.md` and `lore-routing.md`.

---

## [0.5.5] - 2026-08-27

**Status**: shipped; **"the ambient-attention release"** — the fleet notices, retries, escalates, diagnoses, and onboards on its own so you can stop hand-babysitting the work in flight. **v0.5.5 contains v0.5.4 in full** — one reconciled lineage.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.4`.
- **Migrations**: TWO new. Head advances `071` → `073`:
  - `072_thread_seat_map.ts`
  - `073_queue_transition_wakes.ts`
- **Node engines**: unchanged.
- **API surface**: existing commands remain. New verbs: `rig parked [seat]`, `rig seat handover --source fork:|rebuild` (execute path, was dry-run), `queue block --on <blocker>` (park-with-wake), `rig gateway human` fragment-lifecycle verbs, `rig view show escalations`. `rig ps` gains a typed `ACTIVITY` column.

### Headline

**Stop babysitting the work.** `rig parked <seat>` diagnoses "is anyone silently stuck" with confidence and teaching inline; the standing stuck-sweep runs without you and routes findings. Baton wakes retry, aggregate, and escalate on their own — hand off the row and stop chasing nudges. Parks carry their own wake and read HEALTHY. `rig ps` gains a typed ACTIVITY column from one oracle. The Slack human layer is live end-to-end, and fresh installs onboard themselves.

### What you can now do

#### Diagnose silent-stuck without capture arithmetic

`rig parked [seat]` answers "is anyone silently stuck" as a derived diagnosis — activity × open obligations, with per-input confidence and remedy taught inline. **Reach for it when:** a seat looks idle and you suspect dropped work; before any `claimedAt` arithmetic or pane capture.

#### Hand off work; stop babysitting nudges

Failed baton wakes retry, aggregate, and escalate on their own (transitions ARE the ladder state, restart-safe; per-destination aggregation; rungs deliver-and-advance; unconfirmed-with-no-pickup escalates without re-send). **Reach for it when:** you hand off work — the row is enough. Watch `rig view show escalations` for the aggregates.

#### Consume the standing stuck sweep instead of running it

Overdue + undelivered become routed findings with derived evidence inline. **Reach for it when:** you used to hand-run `queue overdue` / `undelivered` on a timer — stop; consume its findings instead.

**Caveat (5.6 backlog):** cross-host successor visibility is a proven false-positive class; treat cross-host-lineage findings as unverified until the 5.6 detector fix. Contained fleet-wide one-per-condition; delta teaches the caveat.

#### Park a row on a real blocker without waking the attention machinery

`queue block --on <blocker>` records the wake; held-with-live-wake is not flagged; auto-unparked owners get an honest wake. **Reach for it when:** imminent-but-blocked work; for not-imminent work use the workspace instead (the queue is a conveyor).

#### Read seat activity from one oracle

`rig ps` carries a true `ACTIVITY` column — typed taxonomy (working / idle-at-prompt / needs-input-as-count+reason / unknown) with evidence ladder + visible rung degradation, seat-keyed across swaps. **Reach for it when:** any "is it thinking or stuck" question — the oracle beats capture; the TUI reads the same truth.

#### Execute seat handover, not just plan it

`rig seat handover --source fork:` (carries live context) or `rebuild` (primes from the durable chain and names its priming artifacts). Mid-swap failures record honestly. **Reach for it when:** replacing an occupant — no more dry-run-only planning surface.

#### Reach human decision owners directly through Slack

Gateway running, thread-per-seat, exactly-once inbound reconciliation, escalation loudness (mention) distinct from routine. Humans are addressable members; `rig gateway human` has full fragment-lifecycle verbs. **Reach for it when:** anything must reach a human decision owner — an escalation-class send arrives loud on their phone.

#### Onboard fresh installs without hand-walking

Fresh installs get focused onboarding packs by default (config off; existing rigs untouched). **Reach for it when:** standing up a new rig or seat — stop hand-walking the eight pieces.

#### Trust refocus to fire only when it should

Refocus fires at a context threshold or on demand — NEVER at session start (post-compaction both runtimes; usage threshold Claude-only). **Reach for it when:** a long session loses the plot — trigger it. A fresh seat getting a refocus is now a bug to file, not noise to ignore.

#### Author scopes with the one-file convention

`scope mission create` → `NOTES.md` + intent-bearing `SPEC`; `slice create` → `SPEC`-only (no IMPLEMENTATION-PRD) + acceptance `PROGRESS`; release missions get a capability-delta scaffold. `repair` is ADDITIVE — stamps append, never rewrite author frontmatter. **Reach for it when:** creating any scope node — stamp verification is a mechanical strip again.

#### Bind daemons safely from any managed environment

Daemon bind intent has provenance: an inherited `OPENRIG_HOST` never selects single-bind; adoption gates test ALL required listeners. **Reach for it when:** daemon maintenance from any managed environment — no more `env -u` ceremony.

### What to STOP doing (each was correct under 0.5.4 and is wrong now)

1. **STOP the per-lock author-reconstruction protocol.** `scope repair/approve` used to rewrite author frontmatter; now stamps APPEND — strip-reconstruction is mechanical; the protocol is retired.
2. **STOP diagnosing parks by `claimedAt` arithmetic + capture.** `rig parked` derives the diagnosis with confidence and teaching; capture is a fallback glance, not the method.
3. **STOP storing deferred work as queue rows.** The queue is a conveyor for imminent sequential work; deferred work lives in the mission workspace and re-mints when due.
4. **STOP authoring `IMPLEMENTATION-PRD.md` and `MISSION_NOTES.md` on new work.** `SPEC.md` is the one spec file; `NOTES.md` is the chain name; locks bind SPEC-only.
5. **STOP routing contact through an orchestrator by default.** Any agent escalates directly; orchestrators/PMs also send judgment-worthy updates.

### Landed, not yet drivable (recorded so nobody reaches for it)

- Delivery preferences + availability (stored, validated) — no rules engine consumes them yet (0.5.6 slice 01).
- S01 operator rung — human-layer connector delivery leg lands in 0.5.6 (S11 territory). Escalation view + daemon health carry the floor now.
- `@external` addresses on the direct send path fall through to tmux (routing fix in 0.5.6 wave-2). Reach humans via the gateway path (queue/escalation), not raw `rig send` to `@external`.
- Multi-human topology — single-human ships as an honesty marker; multi-human is 0.5.7.

### Known Limitations (0.5.6 backlog)

- **Cross-host successor visibility false positives** in the stuck-sweep detector — 39 active findings at census (20 proven FP, 19 unverified); contained fleet-wide; fix lands in 0.5.6 wave 1.
- **`@external` direct-send routing** — 0.5.6 wave-2 routing fix.
- **Delivery preferences → rules engine** — 0.5.6 slice 01.

---

## [0.5.4] - 2026-08-26

**Status**: release candidate; **"the honesty release"** - commands distinguish absence, uncertainty, staging, and completed effects instead of collapsing them into reassuring output. **v0.5.4 contains v0.5.3 in full** - one reconciled lineage, no product divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.3`.
- **Migrations**: none in this release. Migration head stays at 071 (matching 0.5.3).
- **Node engines**: unchanged.
- **API surface**: existing commands remain; new seat lifecycle verbs are `rig seat set-model`, `rig seat stop`, and `rig seat clean`.

### Headline

**Trust what the command says, including when the answer is uncertain.** Transport probes now classify found, absent, and indeterminate outcomes through one resolution path. Delivery verification distinguishes text staged in a prompt from text consumed by an agent. Queue, refocus, preview, import, and lifecycle surfaces preserve the state and refusal that actually occurred.

### What you can now do

#### Resolve transport failures without inventing a missing seat

Send, capture, nudge, and walk use one classified session probe. A transport blip is reported as indeterminate rather than `Session not found`, while genuine absence remains explicit. Recovery output names what was checked and what action is available.

#### Tell staged delivery from consumed delivery

`rig send --verify` classifies the pane effect instead of equating typed text with a completed turn. Single-recipient, fan-out, and JSON results derive from the same outcome model, so a staged prompt is not reported as consumed.

#### Deliver unknown-sender messages honestly

An unattributable message is delivered with an unknown-sender notice instead of being refused. Where a reply path exists, the sender is told that attribution was unavailable and should follow up with a signed message.

#### Manage one seat through supported lifecycle verbs

`rig seat set-model`, `rig seat stop`, and `rig seat clean` provide audited, single-seat operations. Stop and clean refuse when any affected session is live or indeterminate; set-model is proven against a real managed successor rather than only stored configuration.

#### Trust state-preserving queue and refocus behavior

Adding a queue note no longer changes terminal state. Envless owned queue listing refuses instead of silently changing scope. Refocus keeps due state until delivery is visible. Bounded previews say they are bounded.

#### Refuse duplicate running rig names at every import path

Create and import routes now share one running-name guard. A duplicate running name returns a teaching `409 rig_name_running` refusal instead of spending resources or degrading into a generic server error.

### Stability and authority fixes

- Startup boundaries are hermetic across scratch/test environments.
- The bundled `openrig-core` plugin has an explicit advancing authority, so an older runtime cannot silently overwrite newer installed guidance.
- Stale lab refocus registrations are retired.
- CLI and daemon refusal codes survive route and import boundaries without fallback noise.

### Known Limitations (0.5.5 backlog)

- **Writer-layer disk cap** - the one-time VM cleanup recovered headroom, but the permanent cap at the layer that writes snapshots is unfinished.
- **Repair/approve frontmatter rewrite** - the known rewrite defect remains outside this release.
- **Observation pipeline performance** - shared pane/process observation remains measurement-gated; 0.5.4 does not claim the broader polling/census redesign.

---

## [0.5.3] - 2026-08-26

**Status**: shipped; **"the context release"** — pull exact context by address instead of reading files. **v0.5.3 contains v0.5.2 in full** — one lineage, no divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.2`.
- **Migrations**: none in this release. Migration head stays at 071 (matching 0.5.2). Nothing to apply on a v0.5.2→v0.5.3 upgrade.
- **Node engines**: unchanged.
- **API surface**: preserved from v0.5.2; no CLI-command or flag removals or renames.
- **New CLI verbs**: `rig context get`, `rig context list`, `rig context profile`, `rig context recap-write`.

### Headline

**Pull exact context by address instead of reading files.** `rig context get <pack-ref>/<file>#<H2-slug>[/<H3-slug>]` returns the exact span bytes of one section. The `openrig-skills` router teaches the three-step: ask → ref → load. Refocus resolves refs automatically. Handovers write a durable, superseded-chain seat recap. Composition is by reference, so there is no second copy to drift.

### What you can now do

#### Pull exact context by address, not by reading files

`rig context get <pack-ref>/<file>#<H2-slug>[/<H3-slug>]` returns the exact span bytes of one section. The `/<file>` component is required even in a one-file pack. A bogus slug fails loud and lists the addressable sections. `rig context list` shows every shipped entry's ref and name; `rig context show` inspects one. Refs are canonical full paths (e.g. `skills/<namespace>/<name>`). Cross-source access (`seat:` / `mission:` atoms) is an authoring affordance: declared in pack manifests and granted via `rig context profile --rig/--seat/--mission` during composition — not an ad-hoc argument to `get`.

**Reach for it when:** you need one section of a shipped skill or library entry and would previously have read or copied the whole file.

#### Discover context by asking, not by guessing paths

The `openrig-skills` router teaches the three-step: ask → ref → load. Run `rig context list` for refs, match your moment to an entry's `when`, load by ref.

**Reach for it when:** you don't know which skill or context applies, or nothing is projected after a cold boot.

#### Write a durable seat recap

`rig context recap-write` maintains a seat-scoped `RECAP.md` beside `LEARNED` with a collision-safe superseded chain; restore packets carry an authored-recap pointer.

**Reach for it when:** handover, compaction boundary, or any moment your successor would otherwise re-derive your state from scrollback.

#### Trust refocus to resolve refs

The refocus hook resolves library refs automatically (ref beats file), fails loud but non-blocking, and delivers pointers — the shipped channel for pointing running seats at new content.

#### Fetch bounded domain expertise on demand

`rig context get` serves expertise packs by path-like ref, e.g. `skills/process/context-engineering`. The old `context-pack:` colon form was removed and the CLI says so.

**Caveat that pack:** it is titled "Traditional Context Engineering — 2024-2025 Snapshot" for a reason — provisional, historical, non-normative by the project owner's ruling. Current OpenRig skills, explicit user rulings, and measured practice outrank it on any conflict.

### What to STOP doing (each was correct under 0.5.2 and is wrong now)

1. **STOP copying library content into seat or mission files to compose context.** Compose by ref — addressing means there is no second copy to drift. Nothing catches the copy automatically; it is still a defect by rule.
2. **STOP treating a `MODEL DIVERGENCE` proclamation as alias noise.** The canonicalize-then-compare fix ended the pinned=fable / effective=claude-fable-5 false-positive class, and the monitor now isolates per-seat throws. A proclamation on this runtime is a real escalation — act on it.
3. **STOP confusing explicit-path requirements with permission.** The guards described in this release demand explicit paths (e.g. `OPENRIG_SKILL_CANON_ROOT`); that mechanism does not grant authorization. **Historical guidance correction (2026-09-10):** the earlier approval statement was project-specific, not a universal rule. Current project and mission authority determines whether local commits, apply operations, pushes or PRs require approval.
4. **STOP hand-placing evidence or trusting a placeholder PRD as the proof contract.** `rig proof add` pairs evidence to the contract, and a pristine scaffold PRD can never silently become that contract: the authored SPEC serves with a named advisory (`contractSource` in the echo tells you which source bound).

### Landed but not yet drivable (recorded so nobody reaches for it)

Eval CASES ship (14 selection/loading cases), but no runnable grading pass exists today. `--provider rig` is the live proof-contract door and is NOT YET DRIVEN — it says so itself and redirects to fake (the wiring is exactly the convergence-test driver work in flight). `--provider fake` replays only transcripts supplied via `--transcripts <map.json>` and errors every case without one. When the live door is driven, the next release promotes this to a capability.

### Known Limitations (5.4 backlog)

- **Reply-hint self-qualify** — still open from 5.2; reply-hints on some cross-host messages address themselves via machine-ID rather than registered host name; substitute the registered host name from `rig host list`. Fix in 5.4.
- **Eval grading pass** — CASES ship; no runnable grading pass yet. Driven `--provider rig` lands in 5.4.
- **`rig send --verify` does not detect staged-unsent** for multi-line sends toward Claude seats — carried from 5.2 backlog.
- **Claude transcripts thin under fullscreen upsell** — carried from 5.2 backlog.
- Plus internal debt items ledgered for maintenance.

---

## [0.5.2] - 2026-08-22

**Status**: shipped; test system exercises for real, crash-cart fleet-restore conductor, reliability fixes shipped through the test system. **v0.5.2 contains v0.5.1 in full** — one lineage, no divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.1`.
- **Migrations**: none in this release. v0.5.1 shipped migrations 068-071 (068 CREATE + 071 DROP-IF-EXISTS pair, net no-op for any v0.5.0→v0.5.1 upgrader); v0.5.2 stays at 071.
- **Node engines**: unchanged.
- **API surface**: preserved from v0.5.1; no CLI-command or flag removals or renames.
- **New bundled skills**: none (this release is crash-cart + reliability focus).

### Headline

**A test system that catches real bugs on its own product, plus a crash-cart fleet-restore conductor.** The reliability fixes in this release were found and validated by scenarios that drive the real product through the same commands a person uses. Type bare `rig` at a dead daemon and you now reach a truthful cockpit; one Enter restores the fleet kernel-first with surviving tmux panes adopted.

### Crash-cart fleet-restore conductor

Type bare `rig` at a dead daemon and reach a truthful cockpit — no cryptic error, no silent failure. One Enter restores the fleet kernel-first, adopts any surviving tmux panes (never clobbers them), and presents an exact per-seat remediation walkable in one keystroke. Cancel is honest. Destructive restore is only offered when adoption cannot succeed. Ten build rounds, four independent gates, non-author QA door test.

### Daemon event-loop no longer hangs under load

A class of daemon event-loop freeze under load is fixed and measured. If your daemon was going unresponsive under fleet-wide activity, that's this class.

### Unattended Claude seat handover

Outgoing Claude seat writes a recap and submits its packet automatically at handover (compaction, session boundary, explicit handover); incoming seat picks up with the recap in hand rather than a cold start. Door-proven end-to-end.

### `rig policy` honest under adversarial input

Malformed or hostile policy input now produces honest structured errors rather than silent failure or unexpected behaviour. Three review rounds.

### Cross-host messages carry their machine of origin

Messages sent across hosts now include the machine they came from, so multi-host coordination reads correctly at the receiving end. Enforced end-to-end via door tests.

### Codex model-config drift detector

A new detector for a class of Codex model-config drift that would previously go unnoticed. Caught real cases on landing.

### Test-integrity

- Test runner refuses to run against a dirty tree — a green run means green source.
- Hermetic test roots.
- Flaky fixtures isolated.

### Governance in code

- Plan locks are explicit (chosen when you ask for one), not inherited from ambient state.
- Wake is opt-in.

### Container tar-file hang eliminated at the seam

A class of container tar-file hang is dead by construction — not worked around, but the seam that made it possible is closed.

### Known Limitations (5.3 backlog)

- **Reply-hint self-qualify** — reply-hints on some cross-host messages address themselves via machine-ID rather than registered host name; using the reply-hint directly may fail with "no registered host X". Substitute the registered host name from `rig host list`. Fix in 5.3.
- **`rig queue handoff --summary`** warns yet the field is unsettable on its own output. Fix in 5.3.
- **`rig send --verify` does not detect staged-unsent** for multi-line sends toward Claude seats. Multi-line sends can stage silently.
- **Claude transcripts thin under fullscreen upsell** — upstream fullscreen upsell writes `"tui":"fullscreen"`; one accepted prompt can re-flip a fleet. Fix + pin + prevention in 5.3.
- **Test runners can silently skip on unbuilt trees** — a final-gate rule (build CLI + assert zero skips) is adopted for the release ceremony; product-side fix in 5.3.
- **`seat-handover` model-fidelity real-Codex end-to-end** fails identically on main (environment-vs-product distinction unrooted). Isolation fix in 5.3.
- Plus internal debt items ledgered for maintenance.

---

## [0.5.1] - 2026-08-12

**Status**: shipped; a test system for the product, plus reliability fixes shipped through it. **v0.5.1 contains v0.5.0 in full** — one lineage, no divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.0`.
- **Migrations**: additive only. Existing v0.5.0 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **API surface**: preserved from v0.5.0; no CLI-command or flag removals or renames.
- **New bundled skills**: none (this release is test-system + reliability focus).

### Headline

**A test system for the product, plus reliability fixes shipped through it.** Scenarios drive the real product through the same commands a person uses, so it can prove its own behaviour without a human checking by hand. The reliability fixes of this window ship through the test system — proving its value on its first cycle.

### Test system

- **Stub runtime for tests** — a fake agent runtime that scenarios can drive. Lets scenarios exercise the daemon end-to-end without needing a real Claude or Codex process.
- **Scenario format + runner** — a text-based scenario format and an executor that runs scenarios against the real product. Includes a real fix that surfaced from writing the runner: text-matching against a pane or transcript could never match its two intended surfaces; now it does.
- **Seed scenarios** — three seed scenarios that run green end-to-end against the real product. See Known Limits for the seed-scenario one that could not be built.

### Container test bed — scaffolding

- **Scaffolding for container mode** — argument builders, image-identity stamping, runbooks, and a unit suite. **The runner does not yet execute in containers** — this is scaffolding you will see in the tree but that no test currently drives. Container-mode execution is scoped forward.

### Reliability fixes shipped through the test system

- **Honest render for daemon transport failures** — the operator sees the actual failure rather than a silent no-op or generic error.
- **Queue-persistence** — two fixes ensuring queue records reflect what actually happened after they were written.
- **Cross-machine send regression** — found and fixed during verification. The test system doing its job: proving product behaviour across machines and catching a regression before release.

### Small features

- **Per-agent model from spec** — each agent's model comes from its spec rather than a fleet-wide default, so different agents can run on different providers or models.
- **Token usage tracked over time** — the daemon records token use so operators can see trends and predict when a seat is approaching a usage limit.
- **Machine-of-origin on messages** — messages carry the machine they came from, so multi-host coordination is legible.

### Other

- **UI timing hardening** — UI tests no longer fail on load-timing flakes.
- **Queue records tell the truth after they are written** — a class of wrote-it-and-it-did-not-stick issues closed.
- **Unreached-message visibility** — show messages that never reached an agent. On landing, this surfaced nine real handoffs that had been silently lost since 8 August.

### Known Limits

- **Container mode is scaffolded but not driven** — no test currently executes in a container. Scoped forward.
- **Seed scenarios: three of the intended set run green** — the tenth cannot be built without two capabilities that do not yet exist in the product (a scenario cannot mutate the running system's shape; the terminal interface exposes navigation state rather than fleet inventory). Both scoped forward.

---

## [0.5.0] - 2026-08-06

**Status**: shipped; mission control TUI + context library + permission-policy built-ins + provider usage observability + plan amendment + honest CLI + build discipline. **v0.5.0 includes everything from v0.4.8** — there is no divergence between the two releases.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.8`.
- **Migrations**: additive only.
- **Node engines**: unchanged.
- **New bundled skills**: `applying-a-permission-policy` and `delegating-work` join the shipped set alongside the v0.4.8 skills. Two additional skills (`retiring-and-inheriting-a-seat` and `oversight-team`) are still at draft stage and will land in a future release once they mature.
- **Behavior change**: `rig.yaml` startup `context_pack` entries are no longer delivered at instantiation — they are rejected with a teaching error pointing at `rig context compose` + a delivery command.

### Headline

**Mission control in the terminal + context library + permission-policy built-ins.** Typing `rig` (or `rig tui`) opens the new TUI: file-tree navigator, dense agent detail (working directory, runtime, context %), a topology graph with the whole fleet on one screen, honest status/activity language, motion design, working scrolling, and honest width-clip indicators throughout. The context library ships as a first-class store-and-compose noun (`rig context`) with paced delivery via `rig walk` and attached-context on `rig send` / `rig broadcast` / `rig queue create` via `--context` / `--body-context`. The v0.4.8 permission-policy foundation gets its **four built-in templates** (`locked`, `standard`, `open`, `yolo`) plus `none` as a deliberate no-policy choice, plus an agent-driven translator skill.

### Permission policies — built-in templates + custom + agent-driven translation

Building on the v0.4.8 permission-policy foundation, v0.5.0 ships the built-in policy templates plus the skill that applies them:

- **Four built-in policy templates**: `locked`, `standard`, `open`, `yolo`. Read-only from the package; copy to customize. Plus `none` as a deliberate no-policy choice.
- **`rig setup --policy <name>`** — records the chosen policy into a rig spec. Takes a built-in name (`locked | standard | open | yolo | none`) or a path to a custom policy file (custom policies live as `.policy.md` files you author).
- **`applying-a-permission-policy`** (bundled skill) — reads the policy spec at rig setup / preflight, checks the seat's current harness version, shows the concrete diff before writing, and lands the config into Claude `~/.claude/settings.json` and/or Codex `config.toml`. Never blind writes. Agent-driven on purpose — harness permission formats change frequently across versions, so a deterministic writer would break the moment the harness surface shifts.
- **Two surfaces**: the **launch-flag** surface (Claude `--permission-mode`, Codex sandbox/bypass, Pi `--approve` / `--no-approve`) is stable and OpenRig-set for you — the floor (Claude `acceptEdits`, Codex workspace-write) and the full-bypass YOLO mode live here. The **config-file** surface (Claude `~/.claude/settings.json`, Codex `config.toml`) is where allow/ask/deny rules live and where the skill applies your chosen policy.
- **Deterministic vs best-effort**: the launch-flag floor and YOLO are deterministic. Fine-grained config-file rules are best-effort because harness rule grammars vary; the skill surfaces the caveats (prefix collisions, target-first leaks, Claude's lack of a native network gate) via the diff-before-write flow. If a translation is uncertain, hand-editing the harness's own settings file — or falling back to YOLO / floor as blunt instruments — remains a valid path.

### Permission-writer guarantee, now test-pinned

- **OpenRig writes zero permission entries into your `~/.claude/settings.json`** — pinned by a permanent guard test plus an empty-writer sweep. The one sanctioned exception is the project-local `acceptEdits` floor that v0.4.8 itself defines.
- **Warning ordering during permission-policy discovery** — pre-existing main-floor warnings emit first, then the permission-policy attachment warning. Presentation-only; semantic fence unchanged.

### Context library

- **`rig context`** — stores and composes context packs. Nouns store and compose; `rig context` never delivers on its own.
- **`rig walk`** — delivers a stored context pack paced.
- **`--context` / `--body-context`** — attach a stored context pack (by reference) to `rig send`, `rig broadcast`, or `rig queue create`. Snapshot + provenance preserved.
- **Grammar (strict)**: nouns store and compose; verbs deliver. The old v0.4.x context-window usage viewer is removed; the `rig context` name now belongs to the library.

### Behavior change (v0.4.8 → v0.5.0)

- **`rig.yaml` startup `context_pack` entries are no longer delivered at instantiation.** They are rejected with a teaching error pointing at `rig context compose` + a delivery command (`rig send --context`, `rig broadcast --context`, `rig walk`, or `--context` / `--body-context` on `rig queue create`). The bundle router still stores the pack; it just doesn't auto-deliver it at startup. Users who adopted startup `context_pack` on v0.4.8 (shipped days ago; small window) should migrate to the compose + delivery-command pattern.

### Provider usage observability

- **`GET /api/provider/usage`** + **`rig provider status`** — the daemon tracks account-level usage per host so operators can answer "am I about to hit a usage limit". Explicit-unknown when the provider doesn't report it; conflict-shows-both-facts when signals disagree. Codex account-switch flows are preserved.

### Plan amendment done right

- **`rig scope slice approve --re-approve --reason "..."`** — re-stamps a locked plan with an append-only audit trail, replacing an earlier workaround where an already-approved status forced a Status-note edit.

### Honest CLI output

- **`rig ps`** — says when it is showing one rig of many rather than silently limiting.
- **`rig send --json`** — returns structured errors as `{fact, consequence, action}`.
- **Activity-hook fix** — ends the fleet-wide "producer link stale" advisories that were firing on every send. Operator-facing quality improvement.

### Build discipline

- **Contributor gates and lanes** have a single source of truth at `docs/reference/developing.md`.

### UI status (unchanged from v0.4.7)

- **Web UI remains in maintenance mode** as introduced in v0.4.7 — still ships, still runs, no new feature work. CLI/TUI is the primary surface; v0.5.0's TUI (`rig` / `rig tui`) is where mission-control investment lands going forward. The UI is not deprecated and not removed; existing deployments continue to work.

### Known Issues

- **Codex `HOME` fix not landed in v0.5.0** — a permission-posture fix that ensures the daemon and Codex seats agree on the `HOME` environment (so the posture writes reach the seat) was accepted for v0.5.0 but was inadvertently omitted from the shipped build. It ships as an early bug-fix in v0.5.1. In the meantime, the v0.4.8 deployment note applies: **the daemon's `HOME` must equal the seat's tmux `HOME`** for the permission-posture writes to reach Codex seats — verify this on any remote-host upgrade.

---

## [0.4.8] - 2026-08-05

**Status**: shipped; permission-posture fast-follow + permission-policy foundation.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.7`.
- **Migrations**: additive only. Existing v0.4.7 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Default launch posture changed**: from hardcoded `--permission-mode acceptEdits` to configurable, default `dontAsk`. If a seat needs the prior behavior, `acceptEdits` remains selectable; a deliberate `bypassPermissions` is preserved untouched across writes.

### Headline

**Permission-posture fast-follow + permission-policy foundation.** Launch posture is configurable, the deny set writes at a level project-local approvals can't override, and dangerous operations are gated by explicit prefix rules that actually hold under the current Claude harness. The **permission-policy foundation** (harness-neutral schema + `rig setup --policy` flag) lands as the framework the built-in templates + `applying-a-permission-policy` skill ride on top of in v0.5.0.

### Configurable launch posture

- **`--permission-mode` no longer hardcoded** — replaced by a configurable posture defaulting to `dontAsk`. This closes the class of freezes where an autonomous seat could get stuck on a modal permission prompt with nobody to click through it. `dontAsk` is the default because it matches what an autonomous seat can actually respond to; `acceptEdits` remains selectable when a seat needs the prior behavior.

### Deny set that project-local approvals can't override

- **Writes go to user-level `~/.claude/settings.json`** instead of the project-local approval file — so **deny wins over project-local approvals**. Writes are additive (never destructive to sibling keys) and forward-migrate a legacy `acceptEdits` value into the new schema. A deliberate `bypassPermissions` value is preserved.

### Bounded-dangerous deny set

- **Four dangerous operations gated by default**: `git push`, `gh pr create`, `npm publish`, and `rig down`.
- **`rig down` gated via the prefix rule `Bash(rig down:*)`** — the current Claude harness (2.1.220) only supports prefix matches on Bash rules, and flag-only patterns provably don't gate target-first forms such as `rig down <rig> --force`. The prefix rule is the only shape that actually holds. Plain `rig down` is gated in v0.4.8; selective allowance (e.g. `rig down <rig>` for a specific target) is deferred to v0.5.0 server-side enforcement.

### `rig up` un-gated

- **The prior release's ask-gate on `rig up` is removed** — `rig up` is a reversible operation and doesn't warrant an interactive gate.

### Permission-policy foundation (built-ins land in v0.5.0)

- **Harness-neutral policy schema** — the permission-policy spec is a harness-neutral surface with `default_posture`, `floor`, and `allow` / `ask` / `deny` expressed as **semantic actions** (`push_to_remote`, `force_push`, `delete_files`, `read_secrets`, `create_pr`, `publish_package`, and so on) rather than raw shell-command patterns.
- **`rig setup --policy <name>`** — a new flag on `rig setup` records a permission-policy choice into an existing rig spec. Takes a built-in name or a path to a custom policy file. The **built-in policy files themselves land in v0.5.0**; v0.4.8 ships the framework that consumes them.
- **Two surfaces**: the **launch-flag** surface (Claude `--permission-mode`, Codex sandbox / bypass flags, Pi `--approve` / `--no-approve`) is stable and OpenRig-set for you — the floor and full-bypass YOLO live here. The **config-file** surface (Claude `~/.claude/settings.json`, Codex `config.toml`) is where allow/ask/deny rules live; because harness rule grammars change frequently across versions, this surface is applied interactively by an agent-driven skill (that skill ships in v0.5.0 as `applying-a-permission-policy`).

### Deployment Note (operators read this)

- **The daemon's `HOME` must equal the seat's tmux `HOME`** for the posture writes to reach seats. This is a Claude 2.1.220 settings-path invariant that matters for the remote-host leg of any upgrade. Local-only hosts satisfy this automatically; remote-host upgrades should verify HOME parity between the daemon process and the tmux seat process before treating the upgrade as complete. (v0.5.0 documents this as a Known Issue for Codex `HOME` divergence; the product fix ships in v0.5.1.)

### Superseded

- **An initial v0.4.8 attempt was withdrawn on final review** — it baked `dontAsk` as a **platform default** rather than an OpenRig-side default. The shipped v0.4.8 is a re-scoped permission-agnostic base plus a policy-spec system. Nothing from the withdrawn attempt shipped.

---

## [0.4.7] - 2026-08-03

**Status**: shipped; recovery honesty + starter bootstrap + skills wave + Slack connector + UI maintenance-mode milestone.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.6`.
- **Migrations**: additive only. Existing v0.4.6 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Rig-spec starter behavior change**: rigs instantiated before v0.4.7 need re-instantiation (or spec-level patching) to pick up the starter fixes — the loader and audit changes apply immediately, but starter-spec content lands at instantiation.
- **Web UI**: frozen in maintenance mode at this release (see below).

### Headline

**Recovery honesty is the through-line.** On a resumed restore, the startup sequence now loads a seat's applicable skill preloads before the role-defining first message — so a resuming seat knows its skills before it starts working. Compaction recovery is honest: transcript ingest exposes degraded states explicitly, and a post-compact restore-and-audit is gated on the seat being idle so "restore-sent" actually means "delivered". Daemon liveness reporting is honest; CLI probes report uncertainty honestly. Alongside recovery, the release lands starter-bootstrap hygiene, a broad skills-inventory wave, a first-class Slack connector, tightened CLI contract honesty, and the **UI maintenance-mode milestone** (CLI is primary from here forward).

### Recovery honesty

- **Startup skill-preload ordering** — on a resumed restore, applicable skill preloads are loaded before the seat's role-defining first message. The sequencing (not timing) guarantees the "load skills before doing anything" preload arrives first, before the seat starts working from its role.
- **Claude transcript ingest** — exposes degraded states explicitly so a stale capture no longer looks like a quiet transcript.
- **Post-compact restore-and-audit is idle-gated** — restore-sent actually means delivered.
- **Seat-liveness API** — consumers should key seat liveness off the honest lifecycle state (updated every few seconds) rather than the older session-status field, whose staleness cleanup is tracked for a subsequent release.
- **Daemon `rig ps` + daemon-status** — report liveness honestly: a dead seat drops effective running to 0 and reports `attention_required`; `rig send` and `rig capture` return an explicit "session missing" error when the seat is gone.
- **CLI probes report uncertainty honestly** — unconfirmable status returns `UNKNOWN` with no false start advice; confirmed-stopped fails with actionable guidance.

### Starter bootstrap

- **Product-team starter bootstrap hygiene** — plus a skill-preload for starter seats on both fresh-start and restore.
- **Default culture loads at startup** — rig specs are audited at load time.
- **Rig-spec migration path** — rigs instantiated before v0.4.7 need re-instantiation (or spec-level patching) to pick up the starter fixes; loader and audit changes apply immediately, but starter-spec content lands at instantiation.

### Skills wave

- **Bundled skill layer** — gains public routing + a default projection, plus public-skill strip and mirror controls, plus a plugin fix that keeps the documented skill count honest.
- **Bundled skill inventory** — grows substantially, from a handful to broad coverage across core, PM, pod, and process families.

### Slack connector + human queue

- **First-class Slack connector** — CLI `rig slack` commands + supporting library. Hosted create crosses an inconclusive local probe to the real configured-daemon result.

### CLI contract honesty

- **`--json` errors, flag validation, and scoped overdue behavior** tightened for machine-readable use.

### UI — moved to maintenance mode (milestone)

- **The web UI is frozen at this release in maintenance mode.** Wording is CLI-primary — never "deprecated". The UI still ships and still runs; it is no longer receiving new feature work. CLI/TUI is the primary surface going forward.
- What lands in v0.4.7 to make this explicit:
  - A dismissible in-app banner in the web UI announcing the maintenance-mode status.
  - A `rig ui open` stderr notice at launch time, so operators driving the CLI see the status before they open the browser.
  - Documentation positioning updated across README and user-facing docs.
- Existing v0.4.6 deployments keep working; nothing is removed. The substantive product investment shifts to the CLI and, from v0.5.0, the terminal TUI.

### Queue, topology, review polish

- Queue compact-list rows mark elided fields so "omitted" is distinguishable from "empty".
- Nested Approve posts a missions-root-relative scope path.
- Mission review card composition is polished.
- Unverified delivered items read "artifact-recorded" rather than "nothing delivered".
- The drawer file viewer resolves inline in-body images via the file-asset API.
- Proof-of-work Markdown links open in the in-app drawer.
- Docs guard encodes the root-placement rule for `docs/DESIGN.md`.

### Host sizing guidance

- **Swap + per-box seat budget** — recommended: add swap on the host, and plan for roughly ~2 GB RSS per seat as an observed baseline.

---

## [0.4.6] - 2026-07-09

**Status**: shipped; workflows + multi-host coordination + factory foundations theme. 0.4.5 was skipped (no cut).

### Summary For Installing Agents

- **Package version**: bumps from `0.4.4`. 0.4.5 was skipped.
- **Migrations**: additive only — `049_workflow_instance_version`, `050_workflow_spec_json`, `051_workflow_resume`, `052_workflow_instance_bound_rig`, `053_sessions_node_id_index`, `054_queue_transitions_archive`. Existing v0.4.4 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **New bundled skills**: `openrig-herdr` and `openrig-cmux` ship in canonical shared source + bundled openrig-core plugin, byte-parity guarded.

### Headline

**Workflows + multi-host coordination + factory foundations.** OpenRig gains a rock-solid deterministic workflow engine — spec language, CLI, web UI, exception + human-gate model — plus the self-driving factory starter that runs on top of it. Multi-host coordination lands the full happy path: hosts register + select, remote workspaces read, cross-host queue routing, cross-host direct coordination verbs (`rig send` / `rig capture` / `rig transcript` / `rig broadcast`), and a fleet-attention rollup. Terminal provider first-class treatment and daemon read-path hardening ride alongside; a new Pi agent runtime adapter joins Claude and Codex as a first-class runtime.

### The rock-solid deterministic workflow engine

- **Migrations**: additive only — 049 `workflow_instances.version` (optimistic concurrency, default 0), 050 `workflow_specs.spec_json` (full parsed spec at cache time; legacy rows self-heal on next read-through and degrade with a visible advisory until then).
- **Behavioral**: `loop_guards.max_hops` is now ENFORCED at projection (exceeding converts the handoff to an honest structured failure — instances that silently looped will now fail loud at the guard); workflow spec validation is STRICT (unknown keys reject at parse; unreachable steps and unguarded cycles fail validation — declare `loop_guards.max_hops` to sanction a loop); waiting-exit replays are absorbed (exact duplicates return the stored outcome with zero writes); `rig workflow continue` is relabeled to its real read-only inspector semantics (the wire was always read-only; the label lied).
- **New**: per-instance workflow-keepalive watchdog jobs auto-arm in the routing transaction and disarm at terminal (deadline-gated: quiet while healthy, stuck-steering nudge when a step is overdue — 4h threshold on the routine-tier SLA); a startup sweep re-arms keepalives, reissues nudges lost to the commit-then-crash window, and surfaces stuck instances.
- **Advisories (fail-open)**: declared-but-unenforced spec keys (`invariants.*` except `allowed_exits`, `closure.*`, `gates[]`, `skill_refs`, `next_hop.mode: prefer`, `spawn_budget`) warn `declared_not_enforced_v1` at validation; exit code unchanged.

### The full-featured workflow spec language

- **The workflow spec DSL** the engine parses ships full-featured: step definitions with `role`/`target.rig`/`preferred_targets`, `next_hop.on` branch semantics, `invariants.allowed_exits`, `loop_guards.max_hops`, `exception_routing`, `closure.*`, `gates[]`, `skill_refs`, `spawn_budget`. Strict-keyset validation at parse (unknown keys reject; unreachable steps + unguarded cycles fail); shipped-spec compat pinned by fixture round-trip. Composes with the workflow-to-rig binding + the exception model.

### The workflow CLI

- **Migrations**: none.
- **New verbs**: `rig workflow run <spec>` (instantiate + follow live to a terminal state; exit 0 = completed, exit 3 = workflow failed — distinct from transport 1/2, so `run && next-thing` is honest) · `rig workflow watch <instance>` (read-only mid-flight attach; snapshot-first so fast early steps still render exactly once; drops reconnect then degrade to an announced poll fallback) · `rig workflow status` (the needs-attention rollup: counts + one row per failed/stuck/waiting instance with combined reasons and the next action; proven-empty on a clean fleet) · `rig workflow route <instance> --to <session>` (re-target the current frontier step: honest handed_off_to closure + successor recreate + frontier rebind in one transaction; the step does NOT advance; the old owner's stale project is structurally rejected with `packet_not_on_frontier`).
- **Behavioral**: `trace`/`list`/`show` human output is now formatted (per-step tree, columns, status glyphs, ATTN markers) — `--json` payloads are byte-identical to before; named daemon rejections render as what/why/fix in human mode (`--json` keeps the raw body).
- **Guard**: out-of-band TERMINAL closure of a live workflow-frontier packet (raw `rig queue update`, Mission Control route/handoff) now rejects with `workflow_frontier_packet` (HTTP 400) naming the correct workflow verbs. Non-workflow queue items are unaffected. The predicate is injected at startup (the queue layer does not import the workflow domain).
- **Events**: `workflow.routing_table_changed` extended additively with `{instanceId, stepId, from, to}` on route emissions; existing `{rigName, cause}` consumers unaffected.

### The workflow web UI

- **New pages + components**: `WorkflowsPage` (workflow catalog + instantiate flow), `WorkflowInstancePage` (per-instance detail + trail), `WorkflowInstancesBand` (in-band rollup surface), `WorkflowTopologyGraph` (visual topology renderer), `InstanceTrailTimeline` (packet + step trail).
- **New hooks**: `useWorkflow`, `useWorkflowSse` (workflow SSE stream, unscoped by rig — never `?rigId=`); workflow events cross-rig aggregate.
- **Behavioral**: workflow layout math is extracted as pure exports (`buildLauncherViews` / `suggestLayout`) for unit tests; permutation-invariant edge-handle assignment (`computeStepDepths` / `assignEdgeHandles`); post-merge borderRadius design-compliance fix landed. Twin fixture backfill for these routes is routed as a non-blocking 0.4.7 hygiene fast-follow; UI acceptance is carried by per-cut real screenshots + the two-host integration proof.

### The exception + human-gate model

- **Migrations**: `051_workflow_resume` — two additive columns on `workflow_instances` (`resume_count`, `hops_baseline`, both NOT NULL DEFAULT 0; no backfill; behavior byte-identical until the first resume).
- **New verb**: `rig workflow resume <instance> [--decision <text>]` — redrive a FAILED instance from its failed step: back to active, rebound, fresh packet to the step's RE-RESOLVED owner (a replaced dead seat receives the redrive — the recorded stale destination is never copied); completed steps never re-run; one fresh `max_hops` window per resume (`hops_baseline`); the resolved exception occurrence closes; a repeat failure raises a NEW occurrence-distinct item.
- **Exceptions are durable attention items now**: an unmapped `failed` close creates the item IN THE SAME transaction as the failure (no item-less failed window); stuck/overdue instances get their item at sweep/keepalive detection, occurrence-deduped. Items carry plain-language summary, a trace evidence pointer, the resume affordance, and structured tags (`workflow:`/`instance:`/`step:`/`exception:`/`occurrence:`) for query-side joins.
- **The maturity dial**: exception routing is configurable per class / per workflow (`exception_routing:` in the spec — strict-keyset validated) and per host (`rig config set workflow.exception_routing orchestrator|human_only`). Default = ORCHESTRATOR-FIRST: the item routes to the workflow's declared `orchestrator_role` target while the human band shows an AWARENESS row (holder + age — visibility, not a to-do). `human_only` classes/workflows route `human@host` first and gate there. No resolvable target = `human@host`, never lost. Orchestrator-routed items carry an ordinary tier — they never leak into the human attention legs; the shipped attention predicate is unchanged.
- **The attention band is workflow-aware**: failed/stuck instances with no item render a backstop row naming the missing-item anomaly; a frontier referencing a closed packet renders an anomaly row (the detection twin of the CLI close-path guard); healthy fleets render zero workflow rows.
- **Happy-path guarantee unchanged**: a healthy run creates zero exception items of any routing and involves no orchestrator — pinned by test and proof.
- **Events**: additive `workflow.resumed` (`{instanceId, workflowName, stepId, resumedBy, decision, resumeCount}`).

### Add / select hosts — host registry + dashboard

- **Host registry verbs** (shipped at 0.4.4) gain the dashboard-side complement: `HostConfigCard` surfaces each registered host's declared transport, health, and identity; `HostIndicator` shows the current selection at the operator field of view. New hooks: `useHosts`, `useFleet` (registry read + fleet-wide rollup).
- **`rig host select` persists a sticky selection** consumed by the observe/interactive verbs (see cross-host coordination verbs, below); durable writes never follow the selection (deliberate asymmetry — see cross-host queue routing, below).

### View remote workspace

- **A remote host's workspace surfaces are readable from a local operator** — the workspace observability tabs shipped at 0.4.1 gain `--host <id>` scope; the registry + bearer path fans out per-host reads. Read-only for this pass; cross-host writes are the queue-routing and coordination-verb sections below.

### Cross-host queue routing

- **A queue item can now be sent — and a hot-potato handed off — to a destination on ANOTHER host.** `rig queue create/handoff/handoff-and-complete` gain `--host <id>` and the host-qualified destination form `member@rig@<host>` (both resolve to the same out-of-band `hostId` envelope; the session string stays `member@rig`). The local daemon forwards the write to the target host's daemon over the host registry + bearer (the shipped mission-control forward-then-strip WRITE, generalized); **the qitem lives in the target host's DB** and that host's own nudge wakes the destination agent on ITS tmux.
- **Explicit-only routing**: queue verbs never follow the persisted `rig host select` selection — a durable write does not silently re-home on a sticky selection (deliberate asymmetry with the observe/interactive verbs).
- **At-least-once + idempotent, never exactly-once**: the forwarding daemon mints the qitem id before the first forward; a cross-host handoff's successor id is derived deterministically (`qitem-xh-…`) from (source, destination, host) so retries absorb on the target's primary key. Cross-host handoffs create the successor FIRST and close the local source SECOND (never-drop); the source close records the opaque three-part `closure_target=member@rig@<host>` (audit metadata, never parsed) and the successor carries the continued `chain_of_record` (opaque lineage ids on the target). Re-drives absorb on a matching `closure_target`; a mismatch is a structured `cross_host_close_conflict` (409).
- **Failure honesty**: unknown / ssh-declared / unreachable / auth-failed hosts each surface a distinct structured `remote_queue_write_failed` error naming the host; nothing is written on either side. Transport is http-only (daemon→daemon); the `rig send --host` ssh shell-out is untouched.
- **No migrations. Local (no-host) queue behavior is byte-identical.** Claim/update/inbox stay local-by-principle; sender-side ops on a forwarded item are a named follow-up.

### Cross-host agent coordination

- **The direct coordination verbs now cross hosts — send, observe, coordinate JUST WORK.** `rig send` and `rig capture` gain an **http transport branch**: an http-registered host (the kind the shipped `rig host pair` front door creates) is reached CLI-DIRECT via the shipped `runRemoteHttpOp` against the remote daemon's EXISTING `/api/transport/send|capture` routes — **zero daemon-side changes**; the ssh path stays byte-verbatim for ssh-registered hosts (the host entry's declared transport dictates the path; never a fallback). `rig transcript` and `rig broadcast` gain their FIRST cross-host affordance the same way (`--host <id>`, http-only): transcript reads the remote daemon's tail/grep routes with origin output verbatim; broadcast posts to the remote daemon's own fan-out engine, printing its per-target results verbatim (a partial fan-out exits non-zero, exactly as local) under its own named 30s deadline.
- **The `agent@rig@host` target form is CLI-edge sugar, uniform on the session-target verbs** (send/capture/transcript): the suffix is host-qualified IFF it matches a REGISTERED host id, else the target passes through unchanged with a loud host hint on failure (adopted/raw names containing `@` keep working — deliberately different from the queue verbs' always-strip rule; both documented side-by-side in cli-reference). Precedence: explicit `--host` > target sugar > the persisted host selection; a `--host`-vs-sugar conflict is a structured error. Broadcast's positional is message text (never parsed as a target), so it takes `--host`/selection only. Every session string that reaches any daemon stays `member@rig`.
- **Failure honesty per branch:** the http branch names its own steps (unknown-host / permission-gate / remote-daemon-unreachable / remote-command-failed, with the remote route's own error text surfaced); the ssh branch keeps its shipped taxonomy. `send --verify` over http prints the REMOTE route's verdict verbatim — never a locally synthesized "Verified: yes". Named terminal-bearer posture: default/tailnet = pass-through; a remote enforcing a different terminal bearer surfaces as the structured permission-gate step (remedy documented; no new auth machinery).
- **No migrations. No daemon changes. Local (no-host, no-selection) behavior of all four verbs is byte-identical.** Durable cross-host coordination remains the queue; the coordination verbs add no queue surface.

### Fleet-attention altitude

- **A fleet-altitude attention surface** — the attention band gains a fleet-wide altitude rollup (`FleetBand` + `FleetPage`): aggregates attention counts across every registered host, per-host status, drill-down to the per-host attention list. Composes with the host registry + the remote-workspace read. New hooks: `useFleet`, `useReviewAgents`.

### The workflow-to-rig binding layer

- **Migrations**: `052_workflow_instance_bound_rig` — one additive nullable column on `workflow_instances` (`bound_rig` TEXT; NULL = unbound = byte-identical prior behavior; no backfill).
- **Point a workflow at a rig at INSTANTIATION**: `rig workflow instantiate|run … --rig <name>` overrides the spec's `target.rig` DEFAULT; the binding persists on the instance (`boundRig` in `--json`, rendered by `show`/`trace`). Unknown-rig validation splits by provenance: an explicit `--rig <unknown>` is a hard `bound_rig_unknown` naming the registered rigs; an unknown spec-default `target.rig` DEGRADES to unbound with a loud instantiate advisory (surfaced in `--json` `advisories` + on stderr) — shipped/example specs that carry a descriptive `target.rig` and route via `preferred_targets` (e.g. `conveyor`) instantiate byte-identically to prior behavior (zero-regression).
- **Roles resolve to SEATS by capability**: pod members may declare `role: <name>` (rig.yaml, `rig expand` fragments, `rig add` fragments — opt-in per seat; charset-validated; rejected on terminal members; round-trips through export). On a bound instance, a workflow role with **no `preferred_targets`** resolves at step-close to a live capable seat on that rig: running agents declaring the role, managed seats only (adopted seats excluded loudly with `adopted_seat_not_role_resolvable_v1`), harness-pin-aware runtime match, least pending backlog, deterministic coordinate tiebreak. Declared `preferred_targets` stay the explicit override tier, byte-identical and never liveness-filtered; every previously-shipped spec behaves identically.
- **Resolve-once, record-in-the-packet**: resolution happens once inside the close+create transaction and records as the packet destination; replays consume the record (zero inventory reads); `rig workflow resume` re-resolves by design and is now capability-aware. Roles bind to the stable seat coordinate `{pod}-{member}@{rig}` — an agent handover behind the seat never strands the workflow.
- **Honest failures**: no live capable seat = structured `next_owner_unresolved` with per-candidate disqualifiers + fix line; zero-declaring rigs get a named message; instantiate hard-fails only on STRUCTURAL zero-role coverage (`bound_rig_role_uncovered`) — a declared-but-not-yet-running seat is fine (factory rigs warm up). Never a spawn, never auto-`add_member`, never a dead-seat route.
- **Exception routing rides the binding**: the exception model's orchestrator-role position resolves capability-aware on the bound rig (never-lost human@host fallback unchanged).
- **Scale-out = add a member under a role** (`rig add` fragments carry `role`); auto-scale-out is explicitly NOT built.

### The self-driving factory starter (`factory-rsi`)

- **New shipped starter: `rig up factory-rsi`** — the single-rig recursive-self-improvement factory MVP. One rig, seven seats (`plan-planner`, `build-implementer`, `check-qa`, `review-reviewer`, `dogfood-tester`, `release-manager`, `orch-lead`), running the new `factory-rsi` workflow. A launch-tier product starter (a `product-team` sibling), workspace-agnostic — point `--cwd <repo>` at whatever the loop should improve.
- **New builtin workflow: `factory-rsi`** — the inner loop `plan → implement → qa_check → review → release`, with `qa_check`/`review` `failed` → `implement` (bounded remediation), engine-routed — never an orchestrator relay. Dogfood is **decoupled** from this gated loop: the dogfood seat runs out-of-band against the **shipped** product and feeds its findings into the next plan (the RSI edge, ungated — no loop-stop in the MVP; the continuous out-of-band runtime mechanism is refined in a later release). The remediation loops are sanctioned only by the enforceable `loop_guards.max_hops`; a trip is an exception routed orchestrator-first (`exception_routing`), and `rig workflow resume` grants one more bounded window.
- **Recorded-state cycles**: the next plan's input is the *recorded* dogfood findings (`evidence_ref` / the packet trail), never a seat's chat memory — the RSI feedback is durable recorded state.
- **Publish stays a human act**: the release leg is two steps — `release_prep` (the release-manager PREPARES notes/docs/PR and records the evidence; un-gated, runs first) hands off to `release_signoff`, which holds the ship decision at the configured human gate target. Prepared artifacts exist before sign-off; no seat pushes, tags, publishes, or upgrades a host.
- **Rides the merged engine, no new machinery**: runs on the workflow engine + spec language + exception model as shipped, with the v0 hardcode seam (`target.rig: factory-rsi` + `preferred_targets` pin each role 1:1 to a seat) — no binding-layer dependency, no engine change. Runtime config: seats inherit their runtime's default model (no per-seat pin); plan/build/release/orch run on claude-code, and qa/review/dogfood run on codex for cross-runtime diversity against the builder.
- **No migrations. No breaking changes.**

### The member-exists instantiate advisory + cross-rig wrapping workflow

- **Mis-routed workflow destinations are caught loudly at instantiate, never silently orphaned.** A declared `preferred_target` that names a rig registered on this daemon but a MEMBER that does not exist (a typo or a stale seat name) now surfaces **ONE loud, aggregated advisory** on the shipped instantiate `advisories` list — naming the destination, every declaring step/role pair, the consequence (the work will not be claimed; it will surface as a stuck exception), and the fix hint (`rig ps` / add the member). Rendered exactly where advisories already render: the route body + CLI stderr. **No new surface, no new flag** — the shipped `target.rig`-degrade list simply gains a second producer.
- **ADVISORY, never a deny**: instantiate always proceeds; the queue transport gate stays rig-exists-only (unchanged). Scope guards: human-seat refs are classified before parse and skipped; raw/adopted (non-canonical) destinations are skipped (legitimate — the inventory cannot vouch for them); an unregistered rig keeps its existing loud transport rejection (no double advisory). Existence is structural — any lifecycle state, any member kind (a declared-but-not-launched seat or an explicitly named terminal member is a legitimate destination; liveness stays a projection-time concern).
- **Cross-rig wrapping workflow**: workflows declared on one rig may `preferred_target` a seat on another registered rig; the routing packet travels via the cross-host queue routing path (host-qualified destination form) and lands in the target host's DB. Local-rig-only workflows are byte-identical.
- **No migrations. No CLI changes. No breaking changes.** Advisory-free specs instantiate byte-identically.

### Pi agent runtime adapter

- **New runtime adapter: Pi** — an agent runtime beyond Claude/Codex, joining the shipped runtime dial as a first-class option in rig specs (`runtime: pi`) and pod member declarations. The adapter honors the standard runtime contract (identity via `rig whoami`, startup guidance, hooks, transcript path). Pi runtime seats participate in all workflow / role / queue / send / capture surfaces exactly like Claude/Codex seats.

### Terminal provider first-class treatment

- **The terminal provider dial gets first-class treatment across the terminal-facing surfaces** — the terminal launcher (`TerminalLauncher`), send/capture/broadcast surfaces, and the new `openrig-cmux` skill's `--provider cmux` seam honor a declared terminal provider per member with best-effort fallback. Existing seats using cmux keep their behavior byte-identical; declared-provider seats now route deterministically.

### Daemon read-path hardening

- **The daemon's read-path is hardened for the multi-host + workflow load** — SSE stream backpressure guards, projection caches, and additive indices for read-side query performance. **No functional behavior change** — reads that returned correct results before return the same results now, faster.
- **Migrations**: `053_sessions_node_id_index` (additive index) + `054_queue_transitions_archive` (archive table for read-side query performance). Additive only.

### New bundled skills (canonical + plugin, byte-parity guard)

- **`openrig-herdr`** — the full rig terminal open/views/status model: verbs, view grammar (`rig | pod:<rig>/<pod> | mission:<id> | slice:<id> | saved`), honest-partial/degrade reading, read-only policy (rig/pod interactive, mission/slice read-only-by-construction, saved per-member), scroll/copy + never-retroactive-flip honesty, same-size-only duplicate limit, terminal-views.yaml schema. AGPL clean-room rail — no herdr source text vendored. Ships in `skills/_canonical/core/openrig-herdr/` + `packages/daemon/assets/plugins/openrig-core/skills/openrig-herdr/`.
- **`openrig-cmux`** — the provider-agnostic vs cmux-specific delta (`--provider cmux`) with shipped-integration open-or-focus rule, patterns only (no arm's-length constraint pointing at openrig-herdr for the shared model). Ships in `skills/_canonical/core/openrig-cmux/` + `packages/daemon/assets/plugins/openrig-core/skills/openrig-cmux/`.

### Known Follow-ons

- **Save-verb** — did not land in 0.4.6; rides 0.4.7.
- **Twin fixture backfill** for the new workflow + multi-host UI routes (WorkflowsPage, WorkflowInstancePage, FleetPage, FleetBand, TerminalLauncher, HostConfigCard, HostIndicator, etc.) — non-blocking 0.4.7 hygiene fast-follow; UI acceptance carried by per-cut real screenshots + the two-host integration proof.
- **Carry-forwards from 0.4.4**: `openrig-user` bundled plugin stale-copy sweep, `whoami --all-hosts` silent host filter, managed-stop SIGTERM-escalation brittleness (recurred at 0.4.4 cutover), post-cutover reconcile-settle-visibility signal on `/healthz`.
- **iOS Safari** (Living Notes composer verification) — carry-forward from 0.4.4.
- **Wider mission-template prose sweep** — post-cut sequencing.
- **Continuous out-of-band dogfood runtime** — the factory-rsi RSI edge ships ungated in the MVP; the continuous mechanism is refined in a later release.

---

## [0.4.4] - 2026-07-06

**Status**: shipped; multi-host + Living Notes theme.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.3`.
- **Migrations**: additive only. Existing v0.4.3 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Backward compatibility**: `rig ps` default view flips to a consolidated all-active-rigs compact projection (the v0.4.0 current-rig-only default is retired); progressive-disclosure via `--full` / `-A` / `--rig <name>` returns the v0.4.3 default shape. `--json` shape unchanged (scope-not-shape). `rig host` gains three new verbs (`add` / `list` / `doctor`); transport posture documented (no behavior change).

### Headline

**Multi-host + Living Notes.** A shared rig topology can now span multiple hosts with staged whole-topology spin-up, real cross-host file movement, and a consolidated For-You feed that aggregates activity across every registered host. Living Notes ships as the durable INTENT → PLAN → DELIVERED signal layer with a one-structure review contract (single vertical stack, delete-not-demote) and cheap composer surfaces. Operator UX picks up `rig ps` consolidated default (with progressive disclosure), an agent-altitude coordination panel, and the operationalize-SDLC control plane. As-built docs closeout catches everything up.

### The SDLC control plane ships in source (OPR.0.4.4.23 — release requirement)

- **Conventions SSOT**: `docs/reference/sdlc-conventions.md` (copied into the assembled CLI package) — the section names the Living Notes UI projects (`## Intent` / `## Mini-requirements` / `## Proof contract`), the proof-contract format + `plannedRef` mockup pairing, the two staged-approval locks, the C1 proof header + closed sets, the three role contracts, the curation rule, the elastic-middle doctrine, and the advisory fail-open audit posture. Once shipped, the repo doc is the living SSOT; the corrective-redesign spec it derives from is the historical design record.
- **Scaffold**: `rig scope slice create` emits the convention sections + `proof/` + `PROOF.md` + an `IMPLEMENTATION-PRD.md` skeleton (elastic-middle note in its header) for **EVERY template kind** — enumeration-tested, so a future kind fails until covered. Mission templates carry the conventions pointer.
- **Advisory audit**: `rig scope audit` (both byte-identical classifier copies) gains `missing_intent_section` / `mini_requirements_missing_or_malformed` / `proof_contract_missing_or_malformed` / `ui_slice_missing_mockup` (mockup ref = a real image ref or plannedRef token, never bare prose) — low/info severities by construction (the exit code flips on HIGH findings only; records-and-advises, never gates). `rig workspace doctor` gains check #8 (`sdlc_convention_sections`, advisory warn) — the 7-check diagnostic is now 8.
- **Skill**: `mission-slice-sop` now ships in the canonical product skill source (+ `skills/_canonical` mirror), updated to teach the full flow: intent → mini-requirements + proof contract → mockups (UI slices) → plan-lock (`--scope spec`) → build the locked set → QA mockup↔delivered visual compare → `rig proof add` C1 drops → proof-lock (`--scope delivery`). The bundled openrig-core plugin's copy is now pinned by a CI byte-parity test. **Census (verbatim)**: before this slice, `mission-slice-sop` was absent from the canonical shared skill source and `skills/_canonical` mirror; the bundled plugin carried a stale orphan copy (from `c7f501a7`) with no guard — that orphan is replaced and parity-guarded. KNOWN residue: the plugin's `openrig-user` copy remains a wholesale-stale older edition with no mechanical guard (routed as a follow-up candidate, not swept here).
- **Bootstrap**: the shipped `openrig-start.md` overlay (the CLAUDE.md/AGENTS.md floor every managed seat sees) + the product-team and pm-team rig-spec cultures point fresh seats at the SOP skill and the SSOT at boot.
- **CLI help**: `rig proof`, `rig scope slice create`, and `rig scope slice approve` help text teach the flow and cite the SSOT; cli-reference gains the SDLC control-plane verbs section (`approve` locks, `rig proof add`, the audit advisories).

### `rig host` verbs + the documented multi-host transport posture (OPR.0.4.4.13)

- **New verbs (capped at exactly three)**: `rig host add` (registry writes validated by the loader's own rules — no more hand-edited YAML for the standard path), `rig host list` (config pointers, never secret values), `rig host doctor <id>` (stepwise distinct errors: transport → remote rig binary → daemon health → identity) with `--posture product-factory-vps` — the ONE built-in security baseline, three-valued per item (UNKNOWN is never pass).
- **Transport posture DECIDED + documented** (no behavior change): ssh carries pane ops (`send`/`capture`), http-bearer carries daemon REST (`up`/`down`/`launch`), `ps`/`whoami` follow the host's declared transport, fan-out is http-only; NO cross-transport fallback; NO http parity for send/capture in 0.4.4. Per-command table in cli-reference §Cross-host execution.
- **Product-factory bootstrap**: `scripts/bootstrap-product-factory-vps.sh` (fresh Ubuntu VPS → factory-ready; smoke-tested VPS posture as encoded defaults).

### BREAKING: `rig ps` consolidated all-rigs default + explicit disclosure ladder (OPR.0.4.4.21)

- **Default scope flips**: bare `rig ps` now shows **every ACTIVE rig on the host** as one compact O(rigs) row (the v0.4.0 current-rig-only default is retired — it hid running rigs from the operator's field of view). New display elements: the host rollup line ("N rigs · M seats · K need attention"), the archived/stopped count line, the drill-ladder footer, and an ATTN column (additive `attentionCount` JSON field).
- **`--json` is scope-not-shape**: still a bare array with the existing per-entry keys; scope widens to ALL non-archived rigs INCLUDING stopped ones (only the human table folds stopped rigs into the count line). Scripts that assumed current-rig-only add the existing `--rig <name>` flag — same schema, wider scope. **One-line migration for the old fleet firehose: `rig ps --nodes -A --full`.**
- **`-A`/`--all-rigs` keeps exactly ONE meaning** — the `--nodes` fleet widener. Bare `rig ps -A` is now a structured teaching error (all-rigs IS the default; archived history stays behind `--include-archived`).
- **`--nodes` names its scope everywhere**: session default applies locally only; `rig ps --host <id> --nodes` requires an explicit `--rig` or `-A` (implicit scope defaults don't cross host boundaries); multi-host fan-out is rollup-only by default; the full explicit ladder (`--all-hosts --nodes -A`, `--full` for complete records) fans out per-node with hostId-stamped projected rows.
- **`--all-hosts`/`--hosts --json` shape change**: emits the intra-P4 shared `AggregatedPayload` — `items` (per-host O(rigs) rows stamped with their origin `hostId`) + `hosts` (closed-enum per-host statuses: `ok | unreachable | unsupported-transport | auth-failed`).

### Multi-host foundation (OPR.0.4.4.11 + 13 + 15 + 18)

- **Shareable whole-topology staged spin-up (S11)** — a rig topology can be brought up in stages across multiple hosts; the spec + the daemon coordinate to reach a green whole-fleet state without requiring single-host bring-up.
- **VPS product-factory multi-host hardening (S13)** — `rig host` verbs (above) + the documented transport posture harden the fresh-Ubuntu-VPS → factory-ready flow. Product-factory bootstrap script + runbook ship for the smoke-tested VPS posture.
- **Multi-host consolidated For-You feed (S15)** — the For-You feed aggregates activity across all registered hosts in the topology. Real-host feed-subscription capture is sequenced as a lifecycle-post-publish belt-and-suspenders proof.
- **`rig file` cross-host movement (S18)** — files move across registered hosts via the `rig file` surface. Real registered-host two-host round-trip proves the flow on top of the VM stand-ins already merged.

### Living Notes signal layer (OPR.0.4.4.19 + 20 + corrective rebuild)

- **Living Notes signal layer (S19)** — durable agent-authored notes at mission and slice altitude; INTENT / PLAN / DELIVERED entries thread down the mission tree with agent authorship + timestamps.
- **Living Notes composer surfaces (S20)** — cheap authoring surfaces make Living Notes the first-class place agents record decisions, plans, and delivered work.
- **One-structure review contract §3.1 (corrective rebuild)** — the review surface reads left-to-right as a single vertical stack (INTENT above, PLAN + mockup in the middle, DELIVERED with paired proof at the bottom); a plan change **deletes** the old plan and writes a new one — never demotes / stacks multiple competing plans. Replaced an earlier three-column layout after human review.

### Operator UX (OPR.0.4.4.22)

- **Agent altitude coordination panel (S22)** — a coordination surface scoped to the right altitude (workspace / mission / slice) so the operator sees actual coordination state without drowning in per-seat detail. Composes with the workspace observability tabs shipped at 0.4.1.

### Docs closeout (OPR.0.4.4.24)

- **As-built docs closeout (S24)** — the as-built documentation family (`docs/as-built/architecture.md`, `docs/as-built/cli-reference.md`, codemaps) is caught up to what shipped through 0.4.4.

### Known Follow-ons

- **R2 — iOS-Safari S20** — deferred to 0.4.5 for iOS Safari verification.
- **R4 — S18 symlink footgun** — routed to the 0.4.5+ backlog.
- **`openrig-user` stale plugin copy + `whoami --all-hosts` silent host filter** — 0.4.5 candidates.
- **Wider mission-template prose sweep** — post-cut sequencing.
- **Belt-and-suspenders real-host proofs (R13-1 / R1 / R3)** — published-npm Linux install smoke, real registered-host two-host e2e for S13 + S18, and S15 real-host feed-subscription capture sequenced as post-publish lifecycle validation lanes. Shipped code already proven via VM/SSH stand-ins per PM rulings; real-host lanes are defense-in-depth belt-and-suspenders, not release gates.

---

## [0.4.3] - 2026-07-03

**Status**: shipped; "rigs that survive" theme.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.2`.
- **Migrations**: additive only. `045_resume_verification`, `046_seat_identity_verdicts`, `047_events_node_type_index`. Existing v0.4.2 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Backward compatibility**: `rig send` default posture changes — unknown / stale / missing / busy activity signals now advise-and-send instead of default-blocking; only `needs_input` (a real interactive picker on the target pane) is a hard send-refuse. `--dangerously-interact --reason "..."` override still available for intentional prompted-seat driving.

### Headline

**Rigs actually survive.** Crash-restore ledger (FR-3 → FR-7) survived a real hard power-off → reboot → `rig start`: both Claude and Codex seats restored to their **original** sessions with recalled pre-crash markers, zero fresh-prime. That's the load-bearing "rigs survive" claim, and it's proven at the operating-system level, not just in unit tests.

### Survival Backbone

- **Crash-restore resume-token ledger (FR-3 → FR-7 + FR-6.1)** — capture-on-adoption / snapshot-refresh / restore-target-pin / freshness threshold (1h advisory, `--fresh` re-verify, FR-6.1 periodic re-stamp) / **no-silent-fresh-prime** guarantee on the restore path.
- **Fixture-home isolation guard** — a fresh-prime that would clobber a live rig's home dir is refused loudly.
- **Liveness PID-verify** — daemon distinguishes a live seat from a dead-PID ghost.
- **Daemon event-loop health + terminal broker resilience** — health signal exposed; `TerminalSessionBroker` recovers cleanly across daemon restarts.
- **Startup-proof** — challenge-verified orientation read; seat can't skip past its orientation material.

### The Deny-by-Default `rig send` Reversal

The 0.4.1 3-layer guard was too strict at the fleet level — unknown / stale / missing / busy all default-blocked, requiring `--dangerously-interact` for routine coordination. Corrected:

- **Only `needs_input` hard-refuses** — that's the actual footgun-point.
- **Unknown / stale / missing / busy advise-and-send** — peer sends land; operator sees the advisory in output.
- **`--dangerously-interact --reason` override** — unchanged for intentional prompted-seat driving.

Also: **Codex activity-signal hardening** so idle Codex takes normal sends while the genuine prompt block holds; **hook-trust autoclear** fast-follow for fully-unattended Codex restore.

### `rig send` Unified Targeting

Multi-recipient list + `--pod` + `--rig` — reuses broadcast fan-out + per-recipient guard. Backward-compatible.

### Wave-2 UI + Theming

- **Rig-status + launch-control UI** — start / stop / recover a rig from the workspace surface; launch modal for mixed-plan rigs.
- **Switch-client view-retarget** — a switch-client action lands on the correct target view.
- **Dashboard theming (Vellum Dark opt-in)** — `light` = existing `:root` (byte-identical); `dark` = first shipped alternate; token-block + registry scales to N. Uses Tailwind `darkMode: 'selector'`.

### Recovery + Seat Lifecycle

- **Seat-handover full-cycle** — outgoing seat delivers captured context to a fresh successor; resume marker carries via FR-3; loud-unwind on both lanes on failure.
- **Seat-forking closeout** — fork lifecycle terminates on the shared checkpoint; predecessor + successor named.
- **Idle-gate watchdog** — idle seat holding a claimable gate qitem is woken with bounded skip-recording.

### Hardening + Bug Pile-ins

- **Session-admin mutation auth-guard** — admin mutation surface no longer reachable without the correct auth posture.
- **Secret-boundary B1 hardening (`rig auth`)** — fd-first: open the fd + operate on the fd, never re-resolve the path. Closes the check-then-use gap under interruption / concurrent-legitimate-rig-process scenarios (TOCTOU class closed as a consequence). Leak-hunt regression against the real credential file.
- **`rig queue show` bounded body preview** — long qitem bodies truncated in show view; full body inspectable via the queue-item drawer.
- **Manual configurable compaction trigger + same-seat guard** — Claude Code seats can be compacted from outside the seat; same-seat mutation refused.

### Doctrine

- **`mission-slice-sop` skill** ships — per-file rules for `PROGRESS.md` / `PROOF.md` / `MISSION_NOTES.md` / `MISSION_BRIEF.md` / `README.md`, the SCAFFOLD/POPULATE/PROJECT/VERIFY lifecycle, hot-potato queue handoffs, `rig scope audit` backstop.

### Known Follow-ons

- Slice-04 real-provider handover VM-marker — code proven at runtime; real-provider end-to-end VM-round-trip is a fast-follow proof capture (not a claim gap; the load-bearing survival proof is the crash-restore capstone).
- `rig ps` consolidated-default + progressive disclosure — captured for 0.4.4.
- Deploy-identity: git SHA via `/healthz` + `rig --version` (version-truth-vs-commit-truth observability gap) — captured for 0.4.4 Discovery.
- Managed-hooks-via-`requirements.toml` — later fast-follow.
- Skill-layer cut depth (slice-25) + dashboard glyph swap (slice-24) — deferred.

---

## [0.4.2] - 2026-07-01

**Status**: shipped; targeted CLI hotfix.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.1`.
- **Migrations**: none — no schema changes ship in `0.4.2`.
- **Node engines**: unchanged.
- **Backward compatibility**: no CLI surface, daemon, or dependency changes. `rig daemon status` no longer false-negatives during the daemon's post-start listener-bind window; genuine-down reporting is unchanged.

### Fixed

- **`rig daemon status` false-negative after restart** — the probe's single `/healthz` fetch lost to the post-restart HTTP-listener bind window (process up, not yet accepting), causing a false "Daemon not running" / "healthz failed" report even though `/healthz` was returning `200`. Fixed by wrapping the three `getDaemonStatus` `/healthz` branches in a status-probe-local bounded settle (max 5 attempts, 200ms backoff, hard-bounded). Genuine-down still fails all attempts and is reported stopped / unhealthy after the budget — never masked, never an unbounded wait.

### Scope

- `packages/cli/src/daemon-lifecycle.ts` — three probe branches now go through `probeHealthzWithSettle`.
- `packages/cli/test/daemon-lifecycle.test.ts` — focused probe-layer tests: transient-then-healthy settles to running / healthy; pid-alive-but-never-answers stays `healthy: false`; genuine-down still reported stopped after the hard-bounded budget.

No dependency, script, config, or behavioral package-field changes beyond the CLI hotfix and version bumps.

---

## [0.4.1] - 2026-06-30

**Status**: shipped; observability + operator-UI overhaul.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.0`.
- **Migrations**: additive only. Migration 044 adds a nullable `queue_items.summary` column; pre-0.4.1 items degrade cleanly to a body-fallback label. Existing v0.4.0 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Backward compatibility**: `rig send` defaults now refuse a send when the target pane is at an interactive prompt or permission block (3-layer guard: L0 default-blocked, L1 `--raw` still guarded, L2 `--dangerously-interact --reason "..."` audited override). `rig queue create` + `rig queue handoff` gain an optional `--summary` field with WARN-on-author (does not hard-break existing callers). Cosmetic Project tab renames: Topology → Workflow (test-id stable as `project-tab-topology`); Queue folds into Story.

### Headline

OpenRig v0.4.1 is the **workspace-as-mission-cockpit** release: a coherent altitude projection (workspace → mission → slice), a Mission **Steering** landing tab (`STEERING.md` + `MISSION_BRIEF.md`), a **Story** queue-item DAG git-graph that reconstructs what actually happened on a mission, a **Workflow** spec visualizer, a **Proof** tab, a Workspace **Portfolio** panel, an **Artifacts** navigator, and a **Progress** heat-map — all derived through a new UI digital twin so visual intent can be approved before any UI slice is built.

### New Top-Level CLI Verbs

- **`rig auth`** — product-native, CLI-local Codex auth-profile management with a hardened secret boundary (refuses symlinked active auth, hardlink + symlinked-parent escapes out of `CODEX_HOME`). List / show / switch / capture / forget profiles under `~/.openrig/codex-auth/`.

### `rig send` — Interactive-Prompt Guard

- **L0 (default)** — blocks `rig send` when the target pane is at an interactive prompt or permission block. Hook-primary (Codex `PermissionRequest`) with a hardened capture-pane fallback (12-line trailing-content scan + 15-second send-readiness freshness).
- **L1 — `--raw`** — exact keystrokes; the L0 guard still applies.
- **L2 — `--dangerously-interact --reason "..."`** — explicit override, implies `--raw`, requires `--reason`, writes an audit row.

### Workspace Observability Surfaces

- **Mission Steering tab** — landing tab when you click into a mission. Panel 1 projects `STEERING.md` (what agents are currently being told to do); Panel 2 projects the new mission `MISSION_BRIEF.md` doctype (the locked 7-section template).
- **Mission Brief doc-type + projection** — `rig scope init-workspace` / `rig scope mission create` emit a root `MISSION_BRIEF.md` from the 7-section template (Brief / What & why / Building / Progress / Proven / Needs you / Pointers); the Steering tab renders it markdown → UI.
- **Story tab — queue-item DAG git-graph** — scrollable, upward-growing git-graph derived from `chain_of_record` + handoff lineage; single-parent edges only (no invented merge state); one-line rows over a curved gutter; Tier-3 drawer with the full agent-speak body + chain. Mission + slice altitudes; client-side from `/api/queue` (no new surface). Queue tab folds into Story.
- **Workflow tab — spec visualizer** — finishes the half-built Project Topology tab into a real read-only visualizer of the configured workflow spec (dotted-grid canvas, dark-header step cards, per-step state dot, dagre LR layout, amber reject → rework loop-back). Label rename Topology → Workflow (`project-tab-topology` id-stable). Mission + slice altitudes.
- **Proof tab** — per-slice proof galleries + empty-state for scaffolded-but-unpopulated slices; reads from each slice's `proof/` directory and an optional `PROOF.md` summary.
- **Progress heat-map** — Project Progress tab consolidates to the heat-map (per-slice rollup cards retired).
- **Artifacts navigator** — slice-altitude `ArtifactsNavigator` replaces the prior `SliceArtifactsTab` card wall; resolves via the existing `/api/files/*` surface; Decisions surface routes through Story (decision-of-record items are Story nodes).
- **Workspace portfolio** — workspace parent-altitude cross-mission portfolio panel (mission list + steering glance on expand, lazy `MISSION_BRIEF.md` fetch); rollup metric counts *proven* (from `hasProofPacket`) rather than `done`.

### UI Digital Twin + Visual-Intent Convention

- **UI digital twin (harness)** — a derive-from-source twin renders all six real Project UI surfaces 1:1 daemon-free from typed fixtures (cache-seed + a thin fetch override + a seeded SSE stream; **not** MSW). One self-contained `intent.html` per surface; tsc compile-time drift-guard; ~2-step per-slice authoring loop; production-isolated dev-only target. Per-surface build: `TWIN_ROUTE=<route> npm run twin:build`.
- **`rig scope` intent-visual slot** — `rig scope slice create` scaffolds an `## Intent visual` slot in the slice `README.md` (with `[change.diff]` + the `TWIN_ROUTE=<route> npm run twin:build` rebuild command). Non-visual slices get an explicit `N/A` line.
- **Visual intent → proof convention** — adopted alongside the harness.

### Topology + For-You

- **Topology edge-flow animation** — when a real queue handoff or `rig send` travels an edge, the edge animates in the handoff direction, brightens while live, then settles static after TTL. Animates **only** on a real queue/send signal (no workflow DAG, no ambient motion); reduced-motion omits the flow.
- **For-You phone restyle + real-data fidelity** — the Dashboard restyle reaches For-You as a phone-friendly cards layout with an altitude-dial level filter (All activity → Highlights → Needs you). The internal `source.type` wrapper string no longer renders, and the vestigial storytelling-preview band that ignored the level filters is removed.

### Reliability + Correctness

- **Fresh-install daemon-start fix** — `@hono/node-ws` is now declared in `@openrig/cli` (the CLI vendors the built daemon and does not depend on `@openrig/daemon`, so its `package.json` must mirror the daemon runtime deps for a global install to resolve them). A packaging-completeness gate now fails the test suite if a daemon runtime dep is not mirrored in the CLI.
- **Table / hybrid terminal-action reliability** — terminal-action errors surface as a visible alert instead of silent failure on the topology Table view + the hybrid surface; the Table terminal now opens cleanly.
- **Queue-item human-readable summary** — additive nullable `summary` field on queue items (migration 044). The Story-row label prefers the authored summary and degrades to the body fallback for pre-0.4.1 items. The agent-speak body remains the source of truth and is inspectable in the queue-item drawer.
- **Seat-scoped post-compaction restore** — Claude Code seats get a scoped, idempotent restore packet derived from the JSONL transcript.
- **Table-view crash fix** — null-safe TanStack filter + an `ErrorBoundary` on all three topology Table mounts (host / rig / pod).
- **Dashboard route refresh** — cosmetic visual overhaul of the welcome / home launcher route (paper-draft launcher grid + six cards + Field Environment).

### Conventions Adopted

- **Visual intent → proof** (the digital-twin convention) — derive-from-source twin (no MSW), one `intent.html` per surface, twin-data-freshness as the residual release-close check.
- **Release-durability close AC-9 — skill-cascade integrity**.
- **Release-durability close AC-10 — twin-data-freshness**.

### Known Limitations + Follow-ons

- The skill-layer cut still awaits a decision on the load-bearing set; the cut does not execute in this release. The shipping cascade-drift checker (slice 04.3) is not in this cut.
- Convention drift control (slice 28) is partially delivered (convention ratified + folded into the release-close gate; product skill + audit-code in flight).
- Twin capture tooling (slice 11.2) is in flight; the twin harness ships.
- Workspace UX architecture (slice 15) design-discovery scope is approved; remaining mockups are in flight.
- For-You embedded terminal phone-UX is a non-gating polish check, not yet phone-verified.
- `rig send` hook-primary `PermissionRequest` path lands with this release; the fallback capture-pane guard is fully proven; the hook-primary path rides its full proof on the next iteration.
- `rig auth` deeper structured secret-boundary follow-on is tracked separately, not in this cut.
- Inherited cascade-metadata hygiene from v0.4.0 remains the documented residue; bulk fix is a separate work item.

### Carry-Forward From v0.4.0

The v0.4.0 cascade-metadata hygiene findings (`missing_provenance` + `missing_verified` on the skill layer) remain the documented residue. Other v0.4.0 known issues (managed-seat Codex hook-trust ID-scrape, resume auto-capture-on-reconcile, post-host-adoption smoke for `rig seat clear-attention` + Codex resume posture) carry forward to subsequent releases.

---

## [0.4.0] - 2026-06-20

**Status**: wrap-gate CLEAR; lifecycle push / npm publish / tag held for authorization from the project owner.

### Summary For Installing Agents

- **Package version**: bumps from `0.3.4` at the lifecycle wrap step.
- **Migrations**: additive only; no schema-breaking migrations. Existing v0.3.4 databases upgrade by running `rig daemon start`.
- **Node engines**: unchanged.
- **Backward compatibility**: read-command DEFAULTS change (compact-by-default for `rig ps`, `rig whoami`, `rig queue list`, `rig restore-check`, `rig context`); `--full` returns the v0.3.4 default shapes. `rig queue list` adopts docker / kubectl-aligned grammar (`-a` / `-A` / `--full` / `-o json|wide` / `--mine` / `--source` / `--destination`); the prior unscoped firehose default is retired (opt-in via `-A -a --full`). Existing flag forms continue to work and compose with the new grammar.

### Token-Efficient Defaults (headline)

Five read-commands flip from firehose-by-default to compact-by-default — closes a ~225,000-token aggregate context-window cost on aged hosts.

- **`rig ps`** — compact TL;DR per node (slice 25); `--full` for v0.3.4 shape; `--rig <name>` / `--session <sess>` filters. **Slice 34** breadth default flipped to current-rig (derived from `OPENRIG_SESSION_NAME`'s `@<rig>` suffix); `-A`/`--all-rigs` for fleet breadth; all-states default preserved (topology/readiness signal, unlike queue-list); `--full` JSON now emits `resumeTokenPresent` boolean instead of the resume-token value (security fix). Daemon-side payload source-dedup (slice 26): `recoveryGuidance` no longer duplicated per-node; `contextUsage` compact in list payload.
- **`rig whoami`** — compact identity-recovery essentials by default (~192 tokens vs ~909); `--full` (alias `--verbose`) returns v0.3.4 payload. Allowlist projection — future fields default to `--full`.
- **`rig queue list`** — docker / kubectl grammar (slices 28 + 32): `-a` for history, `-A` for cross-rig breadth, `-o json|wide` for encoding, `--mine` / `--source` / `--destination` for scope. Default is active + compact + current-rig.
- **`rig restore-check`** — summary counts + not-ready seats only by default (slice 29); `--full` for complete per-seat detail. Closes the largest measured bomb (~79,000 → low thousands).
- **`rig context`** — compact summary by default (slice 30); `--full` for complete payload.

### New Top-Level CLI Verbs and Subcommands

- **`rig skill audit`** (slice 10) — read-only audit of the skill cascade. Detects `missing` / `stale` / `self-referential` / `invalid-date` / `mirror-drift` across canonical → product mirror → hub cwd → installed plugin. False-green prevention: emits `unable-to-audit` exit `2` rather than reporting `clean` when evidence unavailable.
- **`rig scope mission|slice progress`** (slice 33) — deterministic `PROGRESS.md` updates through the command surface rather than hand-edited markdown. `rig scope mission|slice create` now scaffold `PROGRESS.md` automatically.
- **`rig scope mission|slice stage / verified / reconcile`** (slice 35) — maturity vocabulary from `conventions/scope-and-versioning` §2 enforced through commands. `stage <id> <new-stage>` sets `stage` (wip / provisional / established / canonical / superseded / retired); `superseded` REQUIRES `--successor`; invalid stages rejected. `verified <id> --against "<source>"` stamps `verified: <today> against <source>`; `--against` MANDATORY (bare timestamps rejected — the anti-stale keystone). `reconcile <id>` is the idempotent repair verb (backfills `PROGRESS.md` + conforms `id`/`stage`/`verified` frontmatter + repairs id-registration ghosts). `create` now writes mandatory `stage` (default `wip`) + a `verified` placeholder. `show` derives read-time effective-reliability projection from (stage × verified) — stale-`verified` `canonical` reported as effectively `provisional`. Composes with slice 33 to make `rig scope` the deterministic convention-enforcer.
- **`rig seat clear-attention`** extended to derived projection staleness (slice 16) — reaches the second class of projection staleness (`restoreOutcome=failed` on a live ready session) that v0.3.4 couldn't.

### UI + Topology + Identity

- Real (interactive) terminals (slice 01) — per-seat terminals are interactive; read-only 3-second snapshot view retired for local-host seats. Global `LiveTerminalRegistry` caps concurrently-live terminals (`ui.terminal.max_live_terminals` config); `LiveTerminalProvider` + `ProgressiveTerminal` interaction model — live where the user is looking, static smoked-glass thumbnails everywhere else; in-place multi-live in the topology grid; shared smoked-glass styling across focused / popover / grid / node-detail.
- Real-terminal session broker (slice 38) — release-critical reliability: a daemon-owned `TerminalSessionBroker` keyed by canonical `sessionName` (one tmux pipe-pane per session, N WebSocket subscribers, output fanout, session-level seed + shared scrollback ring, input-owner semantics, honest cleanup). Closes the "second view steals output from the first" failure mode (tmux's one-pipe-pane-per-pane constraint). `terminal-ws` is now a thin broker subscriber. Resize policy = canonical fixed geometry (120×40); subscribers fit/scroll their container, no per-subscriber tmux resize.
- Unified static/live terminal component (slice 39) — shared `StaticTerminalPlate` + opaque mirror + static line-return fix + 90×27 mirror geometry (fit-to-container projection of the broker's 120×40 live stream); fontSize-scaling for selection on scaled views (not CSS transform); geometry-comment sweep (behavior-neutral).
- Agent Images library polish (slice 07) — Fork-now + row metadata + nested-failure rendering.
- Attention / activity detection elite tier (slice 09) — richer `agentActivity` consumption.
- Topology graph-view ghost render fix (slice 21).
- Reliable active/idle node state (slice 18) — DOT→terminalActive fallback; dead `pane_silence_flag` retired.
- Multi-host dogfood hardening (slice 02).
- Native Codex session-identity capture (slice 11) — foundation for 0.4.1 identity refactor.
- Codex resume preserves approval posture (slice 17).
- Scope-backed progress rails (slice 15).

### Bug-Fix Wrap

- Wrap convergence fixes (slice 24) — P1 For-You drill captured/live contract + P2 daemon test-harness WebSocket registration.

### Known Limitations / Carry-Forward

- **Plugin-lineage drift in `openrig-core`** — the openrig-core plugin skill lineage is divergent/stale; full re-sync is OPR.0.4.1.4 (rides 0.4.1). Boot-path layers (canonical + hub cwd) verified current in wrap-gate AC-3 sweep. `rig skill audit` (slice 10) is the runtime mechanism for future drift detection.
- All earlier "PUSHED to 0.4.1" carry-forwards from the original wrap-gate were RESTORED to 0.4.0 during the wrap: slice 34 (`rig ps` current-rig default + `-A`/`--all-rigs` + `resumeTokenPresent`) landed — see Token-Efficient Defaults; slice 35 (`rig scope` stage/verified/reconcile) landed — see New Top-Level CLI Verbs. Real-terminal-related slices 38 + 39 also shipped via the project owner's live-dogfood forward-fix authorization on 2026-06-21. Nothing of substance carries forward to 0.4.1 from the original wrap-gate set.

### What To STOP Using

- Stop using `rig ps --nodes --json` as the casual status check assuming v0.3.4 shape; compact default IS the casual check.
- Stop using bare `rig queue list` as the cross-rig firehose; default is now active + current-rig.
- Stop using `rig whoami --json` for the heavy payload on boot; default is compact.
- Stop using `rig restore-check` as a per-seat-detail fleet scan; default is summary + not-ready only.
- Stop hand-editing `PROGRESS.md` markdown; use `rig scope ... progress`.
- Stop applying the `token-efficiency-boot-guardrail` pack's CLI-command prohibitions on hosts running 0.4.0 (host-version workarounds; CLI-prohibitions half retires at host-upgrade). The pack's bounded-local-search + scope/over-flag discipline GRADUATE to a standing convention.

### Verification

- Wrap worktree clean on `8d55ea60`.
- CLI surfaces source-verified against the command modules at the release SHA.
- The historical CLI→skill cascade sweep reported the internal canonical skill source → product mirror at `packages/daemon/specs/agents/shared/skills/core/openrig-user/SKILL.md` → hub cwd `.claude/skills/openrig-user/SKILL.md` + `.agents/skills/openrig-user/SKILL.md` as byte-identical (reported md5 `e2aa9176`). This records the historical report, not a fresh mirror check.
- cli-reference.md updated for 6 changed commands + new `rig skill` section; `last-verified-against-source` bumped to `8d55ea60`.
- Stale-pattern grep (`dumps everything` / `--notify required` / `rig down 404`) returned 0 hits across active SKILL.md locations.
- The historical AC-6 self-check evidence was internal and is not a public reproducible receipt.

---

## [0.3.4] - 2026-06-15

**Status**: released. npm `@openrig/cli@0.3.4` (latest); GitHub Release
`v0.3.4`; git tag `v0.3.4`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step;
  CLI reports the new version after `npm publish`.
- **Migrations**: no new schema-bumping migrations in 0.3.4. Existing
  databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged from 0.3.3 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon
  route paths, RigSpec/AgentSpec schemas, and persisted settings
  remain backward compatible. New routes are additive
  (`POST /api/rigs/:id/up` plan / apply path is the same path 0.3.3
  shipped; `POST /api/sessions/:session/reconcile` is new;
  `POST /api/sessions/:session/clear-attention` is new;
  `POST /api/rigs/:rigId/nodes/:nodeRef/launch` and
  `POST /api/rigs/:rigId/nodes/launch-subset` are new). New CLI
  commands (`rig start`, `rig reconcile-session`,
  `rig seat clear-attention`) are additive. `rig up` flips from
  fresh-by-default to resume-original-by-default — callers that
  implicitly relied on fresh-prime as the default must now name
  `--fresh <seats...>` explicitly.

### `rig start` — Recovery Entry Point (slice 01)

New top-level command. Sequences existing primitives: daemon-start
-> kernel auto-boot wait -> candidate listing -> picker / flags ->
per-rig restore (`/api/rigs/:id/up`) + reconcile:

```
rig start                            Interactive: daemon + kernel + pick-and-restore
rig start --last                     Headless: restore all rigs that were last running
rig start --all                      Headless: restore all rigs with restore-usable snapshots
rig start --rigs <name> [<name>...]  Headless: restore only the named rigs
rig start --json                     JSON output for agents
```

- **Id-grounded end-to-end**: candidate preview and apply both go
  through `POST /api/rigs/:id/up`. Same-name rigs surface as
  separate candidates; selection carries `rigId` so the name-based
  `/api/up` route is never consulted in the recovery path (no
  `ambiguous_name` 409).
- **Re-codes nothing**: same `/api/rigs/:id/up` that
  `rig up <existing>` uses; same five-term vocabulary on the
  seat-level outcome.

### `rig up` — Resume Original By Default (slice 02)

`rig up <existing-rig>` resumes original sessions by default.
`--fresh <seats...>` is now the explicit per-seat opt-in for
operation B (deliberate fresh-prime):

- **Default**: seats resume; outcome reports `resumed`.
- **`--fresh <logicalId> [<logicalId>...]`**: deliberate fresh-
  prime for the named seats; outcome reports `fresh-primed`.
- **`awaiting-decision`**: when the daemon cannot resume and the
  operator has not opted into fresh. TTY callers get a per-seat
  `[y/N]` prompt; headless callers get the explicit hint
  `rig up --existing <source> --fresh <logicalId>`. ZERO session
  started for `awaiting-decision` seats.
- **Backward-incompatible default flip**: callers that implicitly
  depended on fresh-prime as the default must now name `--fresh`
  explicitly. The `--existing` flag (treat `<source>` as a rig
  name) is unchanged.

### `rig reconcile-session` — Adopt a Hand-Resumed Session (slice 03)

New top-level command. Adopts a LIVE, hand-resumed canonical
session back into its persisted node without launching:

```
rig reconcile-session <session>
rig reconcile-session <session> --rig <rigId> --node <logicalId>
rig reconcile-session <session> --no-launch
rig reconcile-session <session> --json
```

- **NEVER launches / relaunches / kills / replays startup / presses
  resume menus / compacts / types into the pane.** The only mode
  this command has; `--no-launch` is accepted for explicitness.
- **Same node id, no re-key**: the live process binds back to its
  OWN persisted node.
- **Honest reporting**: projection drift is a list of unproven
  metadata fields; conversation continuity is reported as a status
  string, never claimed as proven.
- **Daemon route**: `POST /api/sessions/:session/reconcile`.

### `rig up --plan` — Read-Only Restore Preview (slice 04)

```
rig up <existing-rig> --plan [--json]
```

- **No mutation**: returns the restore plan only.
- **Per-node `intendedAction`**: `resume` / `fresh-prime` /
  `awaiting-decision` keyed to the five-term vocabulary.
- **Snapshot the plan would consume**: surfaced in the response so
  the operator can verify the floor before apply.
- **Honest async timeout**: when the preview cannot complete
  within bound, the response says so rather than claiming a clean
  plan.

### Pod-Aware Claude Resume-Selection Menu (slice 05 rev1 BLOCKING)

`ClaudeCodeAdapter.verifyResumeLaunch` now treats a Claude
resume-selection menu the same way it treats the Codex
unresolved-gate case (the 0.3.3 slice 21 FR-2 pattern):

- Returns immediately with `recovery: attention_required` and
  last-12-line pane evidence on BOTH the inner poll loop and the
  final-probe exit path.
- ZERO numeric selection keystrokes are ever sent.
- Routes into the existing `HarnessLaunchResult` ->
  startup-orchestrator `startupStatus: attention_required` ->
  `ps` / `status` projection — same path the Codex case uses.

### Five-Term Restore Status Vocabulary (slice 06)

The seat-level status on `rig up`, `rig restore`, and `rig ps` is
now ONE of:

- **`resumed`** — original session continuity proven by the
  native-resume probe.
- **`fresh-primed`** — operator opted into deliberate fresh-prime
  (operation B); a brand new session started instead of resumed.
- **`awaiting-decision`** — daemon could not resume and operator
  has not opted into fresh. ZERO session started. The honest
  zero-session state.
- **`attention_required`** — seat is live or parked but needs
  operator action (auth gate, model-selection menu, trust prompt,
  stuck recovery). NEVER reported as `failed`.
- **`failed`** — the launch transport itself failed.

Replaces the prior 2-3 term collapsed model that hid edge cases.
`awaiting-decision` is new and replaces the prior pattern where
zero-session outcomes were either misreported as success or as
failure.

### Codex Profile-V2 Preflight (slice 07 rev1 BLOCKING)

Profile-load check on profile-bearing launch and restore
surfaces, with narrowed legacy-profile detection:

- **Legacy detection requires legacy-specific patterns only**:
  `contains legacy`, `[profiles.<name>]`, `cannot be used while.*
  legacy`, `legacy profile selector`. The prior generic match
  against `failed to load configuration` was also catching
  invalid-TOML stderr and giving the wrong migration hint.
- **Invalid TOML surfaces the parse reason**: up to 3 stderr
  lines (e.g. `expected newline`) with a generic TOML-validity
  hint instead of a wrong hint pointing at
  `[profiles.<profile>]`.
- **Stale comment in `codex-runtime-adapter.ts` corrected**:
  absent `.config.toml` passes (Option B), not fails.

### cmux Launch Readiness (slice 08)

Launch path no longer silently produces a partial cmux workspace:

- **Honest partial-workspace state**: when cmux comes up with a
  subset of expected windows / panes, the seat surfaces an honest
  partial state instead of being projected as launched-clean.
- **One-click open-missing affordance**: UI surfaces the one-click
  path to open the missing workspace pieces.

### Periodic Snapshots (slice 09)

`PeriodicSnapshotScheduler` ships as the crash-insurance floor
under event-driven and teardown snapshots:

- **`snapshots.periodic.enabled`** (default `true`): master
  switch.
- **`snapshots.periodic.interval_seconds`** (default `300`):
  per-rig snapshot interval.
- **`snapshots.periodic.retention_keep`** (default `10`):
  per-rig `auto-periodic` retention count.
- **`auto-periodic` snapshot kind**: captured per enabled rig on
  interval; pruned by `retention_keep`.
- **Restore selector**: treats `auto-periodic` and `auto-pre-down`
  symmetrically — the newer wins. A daemon crash between teardown
  snapshots no longer loses arbitrary lifecycle state.
- **`rig ps` / status**: surfaces last-snapshot / floor so the
  operator can see the crash-insurance floor at a glance.

### `rig seat clear-attention` (slice 10)

New subcommand on `rig seat`. Evidence-gated, operator-attested,
audited reconcile of a stuck `attention_required` seat back to
`ready`:

```
rig seat clear-attention <session>
rig seat clear-attention <session> --reason "<operator attestation>"
rig seat clear-attention <session> --json
```

- **Without `--reason`**: clear requires daemon-side evidence the
  seat is back to a clean state.
- **`--reason <text>`**: operator-attestation override of the
  evidence gate; the attestation string lands in the audit row
  verbatim.
- **Daemon route**: `POST /api/sessions/:session/clear-attention`.
- **Output**: `Cleared <session>: <from> -> ready (<clearedBy>)`.
- **Replaces** the hand-edit-SQLite / fake-clear pattern. Node id
  is unchanged.

### Node-Granular Managed Partial Restore (slice 11)

`rig launch` relaunches a seat or subset by logical id through
orchestration:

```
rig launch <rigId> <nodeRef>                  Single seat
rig launch <rigId> --seats <a,b,c>            Subset (comma-separated)
rig launch <rigId> --seats <a,b> --hold-reason "<text>"
rig launch <rigId> --seats <a,b> --json
```

- **Single target**:
  `POST /api/rigs/:rigId/nodes/:nodeRef/launch`.
- **Subset**: `POST /api/rigs/:rigId/nodes/launch-subset`.
- **Partial outcomes never collapsed**: `launched`, `held` (with
  reason), `alreadyRunning`, and `failedTargets` (liveness
  unknown) reported separately.
- **Retires** the v0.3.x-era `pod_aware_launch_unsupported`
  dead-end and the "use `rig up` instead" workaround that lost
  per-seat control.

### Slow Codex Resume Classification (slice 13)

Internal classification tweak in `verifyResumeLaunch` for slow
but genuinely-resuming Codex sessions:

- Previously the slow path mis-categorized through the
  unresolved-gate branch.
- Now correctly classifies through the five-term vocabulary and
  reaches `resumed` when the readiness probe confirms.

### What to STOP Using

- `rig up <existing-rig>` is no longer fresh-by-default. Use
  `--fresh <seats...>` for deliberate fresh-prime.
- A live or parked seat is NEVER `failed`. Use
  `attention_required`. The honest zero-session state is
  `awaiting-decision`.
- `pod_aware_launch_unsupported` / "use `rig up` instead" for
  per-seat relaunch is RETIRED. Use `rig launch <rigId> <nodeRef>`
  or `rig launch <rigId> --seats <a,b>`.
- Hand-editing SQLite or fake-clearing a stuck
  `attention_required` seat is RETIRED. Use
  `rig seat clear-attention <session>` (evidence-gated) or
  `rig seat clear-attention <session> --reason "<attestation>"`
  (operator-attested, audited).
- Relying only on event-driven or teardown snapshots for crash
  safety is RETIRED. The periodic snapshot scheduler is the
  floor; tune `snapshots.periodic.*` to taste.
- Classifying invalid TOML as a legacy-profile problem is
  RETIRED. The Codex profile-v2 preflight surfaces the actual
  parse reason.
- Restoring a hand-resumed session by relaunching the whole rig
  is RETIRED. Use `rig reconcile-session <session> --no-launch`.

### Known Limitations / 0.3.4 Carry-forwards

- **`rig view list/show --json` flag inconsistency** —
  wrapper-layer routing path remains; the daemon's
  `view show <name>` route returns JSON correctly when invoked
  directly. Workaround: human-readable output for now.
- **`docs/DESIGN.md` docs-guard ledger** — design-doc update
  ledger carries forward; no runtime impact.
- **Slice-21 FR-1 (native Codex session-id hook)**: scope-tipped
  to 0.4.0 after build-time forensic. Carried forward from 0.3.3.
- **Slice-13 component 3 (auto-rollout dispatcher)**: skill-layer
  landing remains; product-code dispatcher / invocation is
  intentionally out of the shipped runtime bundle. Carried
  forward from 0.3.3.
- **Slice-05 sub-scopes carried forward**: agent / port /
  managed-app collision detection (Item 4.3); broader
  install-into-existing-rig pathway acceptance (Item 4.4);
  `--target-name` CLI flag for install-time rig-name overrides.
- **Slice-21 FR-4(d) accepted-queue-state schema**: deferred from
  0.3.2; carried forward.
- **Onboarding journey + battle-hardening**: slices 04
  (new-user-journey), 08 (hooks-elite), 10 (rig-self), 11
  (personal-rig) carried forward to a later release.
- **Workspace symlink alignment**: daemon-side workspace-resolver
  alignment with operator symlinked workspace roots remains a
  follow-up; non-blocking for 0.3.4.
- **Slice-13 permission-block-routing-architecture remains held**:
  big-green-light gated by operator review; `rigx-experimental`
  only; not split-deferred (stays held).
- **0.3.4 host-upgrade flow held**: operators installing v0.3.4
  fresh from npm have full access immediately; existing-host
  upgrade follows the standard daemon-restart flow. The named
  host-upgrade flow is held for separate sequencing.

### Quick Verification Commands

```bash

# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts cleanly (no new migrations to apply in 0.3.4)
rig daemon start

# Confirm rig start surface is wired
rig start --help

# Confirm rig up --plan + --fresh are wired
rig up --help | grep -E "(plan|fresh)"

# Confirm rig reconcile-session is wired
rig reconcile-session --help

# Confirm rig seat clear-attention is wired
rig seat clear-attention --help

# Confirm rig launch supports single-seat + subset relaunch
rig launch --help

# Confirm five-term vocabulary on rig ps
rig ps --help | grep -i attention
```

---

## [0.3.3] - 2026-06-11

**Status**: released. npm `@openrig/cli@0.3.3` (latest); GitHub Release
`v0.3.3`; git tag `v0.3.3`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step;
  CLI reports the new version after `npm publish`.
- **Migrations**: one new migration in 0.3.3 — `042_rig_archive`
  (`ALTER TABLE rigs ADD COLUMN archived_at TEXT` + `idx_rigs_archived`;
  append-only, non-destructive, no rigs-row restructure). Existing
  databases upgrade by running `rig daemon start`.
- **Node engines**: unchanged from 0.3.2 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon
  route paths, RigSpec/AgentSpec schemas, and persisted settings
  remain backward compatible. New routes are additive
  (`/api/rigs/:id/archive`, `/api/rigs/:id/unarchive`,
  `/api/rigs/:rigId/pods/:podNamespace/members`). New CLI commands
  (`rig archive`, `rig unarchive`, `rig add` / `rig add-member`) are
  additive. New `rig ps`, summary, and `rig up` flags
  (`--include-archived`, `?includeArchived=true`, `?archived=only`)
  are additive and default to existing exclude-archived behavior.

### Large Startup-File Transport (slice 16)

`TmuxAdapter.sendText` no longer caps at the OS `MAX_ARG_STRLEN`
limit:

- **Payloads over 100KB** are written to a unique temp file (Node
  `fs`, never shell-embedded), loaded into a unique tmux buffer,
  and pasted with `paste-buffer -d -r`. `-r` preserves raw LF so
  multi-line packs do not early-submit on every newline; `-d`
  drops the buffer on successful paste. The single trailing C-m
  stays the caller's separate `sendKeys(["C-m"])`.
- **Payloads under 100KB** keep the exact inline
  `tmux send-keys -t <t> -l <text>` command (behavior-preserving).
- **Cleanup**: temp file unlinked in `finally`; explicit
  `delete-buffer` on paste-error path; unique temp + buffer names
  per call so parallel `rig up` seats do not collide.
- **Backward-compatible constructor**: optional second arg supplies
  the file/buffer ops (default wires Node `fs` + `os.tmpdir`);
  `new TmuxAdapter(exec)` is unchanged.

### `send_text` Inline Dash Sentinel (slice 17)

Inline `tmux send-keys -t <t> -l <text>` now carries a `--`
end-of-options sentinel:

- Any small `send_text` startup payload whose content begins with
  `-` (notably `---` YAML frontmatter — the norm for per-seat
  packs) is no longer parsed by tmux as flags.
- Inert for non-dash content.
- The slice-16 large/buffer path is already immune (content
  travels via a file, never argv) and is untouched.

### cmux 0.64.x Compatibility (slice 18)

`surface.list` normalizer resolves the surface handle across cmux
0.64.x AND 0.63.x:

- cmux 0.64.x renamed the surface identifier: `list-panels --json`
  rows carry `ref` with no `id` (0.63.x carried `id`). Result:
  `surfaceId` came back undefined and cmux-transport never mapped
  `surface.sendText` -> `cmux send`, throwing
  "Unknown cmux method: surface.sendText" (HTTP 500
  `build_workspace_failed`).
- New `normalizeSurfaceRow` resolves the handle from
  `ref ?? surface_ref ?? surface_id ?? id`, normalizing every
  row regardless of array key (`panels` / `pane_surfaces` /
  `surfaces`).
- One resolution order serves both versions — no
  version-negotiation shim. Mirrors the existing
  `normalizeWorkspaceRow` and create/split handle patterns.

### `rig archive` Affordance (slice 19)

New top-level commands and a non-destructive archive lifecycle:

```
rig archive <rigId> [--force] [--json]
rig unarchive <rigId> [--json]
```

- **Non-destructive**: rig row preserved; `archived_at` set;
  `rig.archived` event fires. `unarchive` clears `archived_at`
  and fires `rig.unarchived`.
- **Default reads exclude archived**: `rig ps`,
  `/api/rigs/summary`, `/api/rigs`, `/api/ps`. Opt-in via
  `rig ps --include-archived` / `?includeArchived=true` /
  `?archived=only`. `rig ps` marks archived rows with `*` and
  renders a legend; the flag propagates through cross-host argv.
- **`rig up` archived-name refusal (AC-7)**: a name matching ONLY
  an archived rig is refused with a 3-part error pointing at
  `rig unarchive`; `--json` emits `rig_archived`. Never silently
  restores.
- **`--force` on archive**: required when a rig is running or
  degraded; surfaces a 3-part fact / consequence / action error
  without it (AC-6).
- **UI**: lazy collapsible "Archive" section under the localhost
  host node, fed by `useArchivedRigs` (separate query against
  `/api/rigs/summary?archived=only`), not by client-side
  filtering. `rig.archived` / `rig.unarchived` events drive
  global query invalidation (`["rigs","summary"]` +
  `["rigs","summary","archived"]` + `["ps"]` + `["nodes", rigId]`
  when present) so a CLI archive reactively refreshes other
  mounted UIs.
- **Migration `042_rig_archive`**: `ALTER TABLE rigs ADD COLUMN
  archived_at TEXT` + `idx_rigs_archived`. Append-only; mirrors
  the `023_stream_items` precedent.

### `rig add` / `rig add-member` (slice 24)

New top-level command for the `add_member` converge op:

```
rig add <rigId> <podNamespace> <member-fragment-path> \
    [--json] [--rig-root <root>]
```

- **Member fragment**: YAML or JSON; tolerates a bare member or a
  `{ member }` wrapper; uses the spec snake_case field names
  (`id`, `runtime`, `agent_ref`, `profile`, `cwd`, ...).
- **Daemon route**:
  `POST /api/rigs/:rigId/pods/:podNamespace/members`. Outcome ->
  HTTP: `rig_not_found` / `pod_not_found` -> 404,
  `member_conflict` -> 409, `validation_failed` /
  `preflight_failed` -> 400, success -> 201. Per-node launch
  status (`launched` / `failed` / `attention_required`) rides in
  the 201 body.
- **MCP tool**: `rig_add` ships in lockstep.
- **Honest edge validation**: non-array `edges` is REJECTED
  (CLI prints error + exits 1; route returns 400
  `validation_failed`; domain returns `validation_failed` as
  defense in depth). Edge `kind` is validated against the
  canonical `VALID_EDGE_KINDS` set exported from
  `rigspec-schema.ts` and reused (not duplicated). Edges still
  carry NO runtime behavior (the edge-runtime fence holds).
- **Built on the topology-converge spine**: `Op` union + differ +
  `convergeOp` scaffold (AC-6); `rig add` is imperative CLI
  sugar over the converge interface, not a bypass.

### `rig down` Accepts Name-or-Id (slice 22)

`rig down <name>` now works:

- `/api/rigs/summary?includeArchived=true` is fetched; id-match
  across ALL rigs (archived ids still reach teardown);
  name-match ACTIVE rigs only.
- Same-name active+archived pair resolves the ACTIVE rig (not
  ambiguous).
- Archived-only name does not resolve by name (use the id, or
  `rig unarchive` first).
- The packaged `openrig-user` skill is corrected across specs
  source + assets/plugins copy + `_canonical` mirror; the
  `down.ts` resolver comment is corrected. The historical v0.3.1
  and v0.3.2 CHANGELOG entries and release notes are left intact
  (the bug genuinely existed at those releases).

### Honest Codex Restore Gate (slice 21 FR-2)

`verifyResumeLaunch` no longer returns `ok:true` unless the
native-resume-probe proves the seat actually resumed:

- **Unresolved operator-action gates** (update that cannot
  auto-dismiss, trust, model-selection) and a bounded poll that
  never reaches `resumed` return `ok:false` with
  `recovery: attention_required` plus last-12-line pane evidence.
- **Routes into existing projection**: `HarnessLaunchResult` ->
  startup-orchestrator `startupStatus: attention_required` ->
  `ps` / `status` projection. Same path the Codex auth-refusal
  case already shipped; no new state machinery.
- **Auto-dismiss preserved**: a skippable update gate still
  auto-dismisses and continues to success; only UNRESOLVED gates
  fail loudly. The readiness loop (`checkReady`) stays the
  SECOND check that upgrades the seat to `ready` once it
  genuinely reaches the TUI.
- **Carry-forward**: FR-1 (native Codex session-id hook) scope-
  tipped to 0.4.0 after build-time forensic; FR-2 ships alone in
  0.3.3.

### `rig send --verify` Honest Delivery Outcomes (slice 99.0.6.3)

The three outcomes are now named in the response:

- **`delivered`**: `ok:true` + post-capture re-confirmed the
  snippet (the prior `Verified: yes`).
- **`rendered-unconfirmed`**: text + Enter both succeeded but
  the capture could not re-confirm (redraw race, or the capture
  threw). LANDED, NOT failure. Exit stays clean.
- **`failed`**: the transport itself failed (`send_failed` /
  `submit_failed` carry `outcome: "failed"`; HTTP mapping
  unchanged).

The legacy `Verified: yes/no` line is preserved verbatim
(parsers); a new `Delivery:` line carries the named outcome plus,
for `rendered-unconfirmed`, a `rig capture <session>`
confirmation pointer. `--json` carries `outcome` through.
Mid-work / wait-for-idle REFUSALS deliberately carry no outcome
(nothing was sent).

### `rig whoami` Peers Contract (slice 99.0.6.1)

`peers[]` is this rig's roster EXCLUDING self. It is NOT a
directionally-edged subset, and it is NOT host inventory.

- **`WhoamiResult.peersNote`** (required string, additive)
  carries the contract in-band, naming the three pointers:
  `peers[]` (roster), `edges{}` (directional graph),
  `rig ps --nodes` (inventory including self + live state).
- **CLI Peers header**: keeps the literal `Peers:` prefix
  verbatim (shipped parsers grep on it), then adds the
  in-band clarifier.
- **No new field**: `peers[]` name and shape are unchanged; no
  `roster` / `podRoster` field is added (peers[] already IS the
  roster).

### Workflow Instantiate By Name (slice 04.1)

`rig workflow instantiate <built-in-name>` (e.g. `conveyor`,
`basic-loop`) now resolves end-to-end:

- `WorkflowRuntime.instantiate` resolves the identifier against
  the seeded spec cache BY NAME first via the new
  `WorkflowSpecCache.resolveSourcePathByName`, falling back to
  literal-sourcePath only when no named spec matches.
- The cache returns the STORED path verbatim — no source-tree
  re-derivation — so the `dist/builtins` production layout
  stays safe.
- Diagnostic rows are excluded via `version != ''` (valid specs
  always carry a version) so resolution needs no dependency on
  the slice-11 status column / migration.

### Guided Golden Path State Clarity (slice 04.2)

The new-operator golden path now points at the correct discovery
verb:

- `rig workflow specs` lists built-in / seeded workflow specs
  (`(built-in)` tagged). USE THIS to discover names before
  `rig workflow instantiate <name>`.
- `rig workflow list` lists workflow INSTANCES; empty for a
  fresh operator.

Corrected in `docs/reference/getting-started.md` and in the
CLI's `setup` golden-path text (`goldenPathNextSteps()` step 4).

### For-You Manage-By-Exception (slice 20)

Feed-interaction UX on existing signals only (the 0.4.0
attention-detection layer is untouched):

- **Drill-to-terminal**: new `FeedCardTerminalDrill` in the card
  footer opens the resolved source/author session's terminal
  PREVIEW via `GET /api/sessions/:sessionName/preview`,
  reusing `TerminalPreviewPopover` over the same
  externally-owned-trigger event contract `TopologyTerminalView`
  uses. Session-NAME keyed ONLY. Honest framing — "terminal
  preview" / "captured snapshot, not live"; disabled with an
  honest title when no session resolves.
- **Decision-band sort**: `feed-classifier` exports
  `sortFeedByDecisionBand` — a stable two-band partition
  (action-required + approval above progress / observation /
  shipped) using the existing newest-first comparator within
  each band. Applied at the single `Feed.tsx` merge-consumption
  seam. Not a ranking engine.
- **One-click approve (approve-only)**: `VerbActions` gains an
  additive `oneClickVerbs` prop. APPROVE submits directly on
  click; deny/route stay select+confirm. Defense in depth:
  prop type narrowed to
  `Array<Extract<MissionControlVerb, "approve">>` so misuse is a
  compile error, and a runtime `ONE_CLICK_SAFE_VERBS = {"approve"}`
  allowlist rejects cast-forced `"deny"` / `"route"`. Reuses the
  same `performSubmit` path (identical optimistic receipt and
  held-error behavior).

### CLI Release-Surface Parser (slice 13.1)

Deterministic TypeScript Compiler API extractor that walks
Commander registrations in `packages/cli/src/commands/*.ts` at
two git refs and emits a structured release-surface-diff:

- Resolves both Commander idioms (chained inline subcommands
  and factory indirection through `addCommand(buildChildCommand())`).
- Emits the REGISTRATION name (`rig-policy.ts` surfaces as
  `policy`); option name-tokens taken from `.option()` arg[0]
  only so template-literal descriptions never drop an option.
- Reads batched via one `git cat-file --batch` per ref (fast,
  offline, deterministic).
- 3-part honest failure shape; never a silent empty diff.
- NOT registered as a `rig` verb at 0.3.3 — the module is
  product code with hermetic test fixtures (including a
  v0.3.1..v0.3.2 worked example checked in at
  `src/release-surface/release-surface-diff.v0.3.1-v0.3.2.yaml`).

### Skill <-> CLI-Surface Binding Index (slice 13.2)

Deterministic offline lookup that joins a release surface-diff
to "which skills are affected by this release":

- Composes with the slice 13.1 parser; invocation-agnostic.
- Implements the ratified join grammar: component-wise prefix
  match in either direction (so `up` does not match `update`);
  conservative over-include bias for the no-false-negative floor.
- Drops `--version` from the binding index (the canonical grammar
  is command paths only, not global flags); the skill body still
  documents `rig --version` as prose.
- Ships with the v0.3.2-affected-skills regression fixture
  derived from the corpus.

### Known Limitations / 0.3.4+ Deferrals

- **Slice-21 FR-1 (native Codex session-id hook)**: scope-tipped
  to 0.4.0 after build-time forensic.
- **Slice-13 component 3 (auto-rollout dispatcher)**: skill-layer
  landing for this release; product-code dispatcher / invocation
  is intentionally out of the shipped runtime bundle. 13.1
  parser + 13.2 binding index ARE shipped product code.
- **Slice-05 sub-scopes carried forward**: agent / port /
  managed-app collision detection (Item 4.3); broader install-
  into-existing-rig pathway acceptance (Item 4.4);
  `--target-name` CLI flag for install-time rig-name overrides.
- **Slice-21 FR-4(d) accepted-queue-state schema**: deferred from
  0.3.2; carried forward.
- **Onboarding journey + battle-hardening**: slices 04
  (new-user-journey), 08 (hooks-elite), 10 (rig-self), 11
  (personal-rig) carried forward to a later release.
- **Workspace symlink alignment**: daemon-side workspace-resolver
  alignment with operator symlinked workspace roots remains a
  follow-up; non-blocking for 0.3.3.
- **Slice-13 permission-block-routing-architecture remains held**:
  big-green-light gated by operator review; `rigx-experimental`
  only; not split-deferred (stays held).
- **`rig view list/show --json` flag inconsistency** — wrapper-
  layer routing path remains; the daemon's `view show <name>`
  route returns JSON correctly when invoked directly.
  Workaround: human-readable output for now.

### Quick Verification Commands

```bash

# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts and migration 042 applies
rig daemon start

# Confirm rig archive surface is wired
rig archive --help
rig unarchive --help

# Confirm rig add surface is wired
rig add --help

# Confirm rig down accepts name-or-id
rig down --help

# Confirm rig workflow specs lists built-ins
rig workflow specs

# Confirm rig send --verify carries the delivery outcome
rig send --help | grep -i verify

# Confirm rig whoami peers contract is stated in-band
rig whoami --json | jq '.peersNote'
```

---

## [0.3.2] - 2026-06-02

**Status**: released. npm `@openrig/cli@0.3.2` (latest); GitHub Release
`v0.3.2`; git tag `v0.3.2`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step; CLI
  reports the new version after `npm publish`.
- **Migrations**: one new migration in 0.3.2 — `041_rig_policy`
  (`CREATE TABLE` for the operator-context-mode bindings store; no impact
  on existing data; binding rows are operator-authored at runtime).
  Existing databases upgrade by running `rig daemon start`.
- **Node engines**: unchanged from 0.3.1 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon route
  paths, RigSpec/AgentSpec schemas, and persisted settings remain backward
  compatible. New routes are additive. New CLI commands (`rig policy`,
  `rig scope`, `rig workspace doctor`) are additive. New `rig queue create`
  flags (`--body-file`, `--mission`, `--slice`) are additive.

### Rigbundles First-Class

`rig bundle` ships cross-primitive bundling end-to-end:

- **Five content kinds routed**: skills + plugins (hybrid) +
  workflow_specs + context_packs + agent_images. Each kind lands in
  its canonical library under `$OPENRIG_HOME`; consumer-scan
  visibility preserved.
- **`bundle.yaml` author manifests** auto-detected when present.
  Vendoring uses both-sides path containment + symlink-escape
  protection + integrity hashing in the manifest.
- **`rig bundle create` new flags**: `--notes <text>`,
  `--min-daemon-version <ver>`, `--min-cli-version <ver>` — operator
  notes captured in bundle provenance metadata; min-version gates
  power the install-time compatibility check.
- **`rig bundle install` new flags**: `--skip-version-check` (operator-
  explicit override of the install-time compatibility check),
  `--force` (operator-explicit override of the install-time conflict
  check). NOT recommended for routine use; provided for known-good
  operator scenarios.
- **`rig bundle history`** — new subcommand reading
  `~/.openrig/bundle-audit.jsonl` with optional `--rig` /
  `--since` filters.
- **Install timeout bumped** — the prior 5-second cap was too short
  for tmux-session-bootstrapping installs.

### Workspace + Workflow GA

Operator-facing surface hardened:

- **`rig workspace validate --max-files`** — strict-int regex enforced;
  out-of-range values produce a 3-part error before `client.post`.
- **`rig workflow project --exit`** — enum guard against
  `handoff | waiting | done | failed`.
- **14 new discriminator tests** on validator paths.

### `rig up <starter>` Paper-Cut Fix-Round

Four bounded fixes unblocking the homepage quick-start on fresh
0.3.1→0.3.2 installs:

- **HTTP 4xx surface for pre-launch failures**: `cycle_error`,
  `preflight_failed`, `validation_failed`, `service_boot_failed` —
  replaces bare 500.
- **No orphan rig record on pre-launch failure**: instantiator
  re-ordered + rollback path + compose teardown order tightened.
- **Path-form `rig up <install-internal-spec>` defaults cwd**: closes
  the divergence between path-form and bare-form invocation; library
  specs now match path-form behavior.
- **`walkYamlFiles` skip standard noise dirs**: `.worktrees`,
  `node_modules`, `.git`, `dist`, `.turbo`, `.next`. Plus stale
  `workflow_specs` rows prune at startup with an install-root
  preservation guard (shipped built-in specs survive the prune).

### Coordination + First-User Setup Fix-Round (slice 21)

Five bounded follow-rounds:

- **FR-1 — Coordination-model boot instinct**: `rig send` vs
  `rig queue` vs `rig queue handoff` + §1b doctrine surfaced in
  `core/openrig-user/SKILL.md`.
- **FR-2 — First-user workspace + workflow setup teaching**: skill
  + docs content for the path from fresh install to first
  workflow_spec authoring.
- **FR-3 — MISSION_NOTES durable-pattern hardening**: convention
  codemap + auto-scaffold via `rig scope mission create` (uses
  `conventions/mission-notes/TEMPLATE.md`); `--no-mission-notes`
  opts out.
- **FR-4 — Queue ergonomics**:
  - `rig queue create --body-file <path>` (use `-` for stdin) kills
    the backtick-shell-corruption class for multiline bodies.
    Mutually exclusive with `--body`.
  - First-class `--mission <id>` / `--slice <id>` flags translate
    to `mission:<id>` / `slice:<id>` tags (compose with `--tags`).
  - `lastNudgeResult` wording fix; closure-vs-acceptance docs.
- **FR-5 — `rig workspace doctor`**: 7-check workspace-readiness
  diagnostic (workspace root, missions folder, file allowlist,
  daemon alignment, daemon reload, optional slice docs,
  MISSION_NOTES presence). Default exit-code: non-zero only on
  `fail`; `--strict` makes warn-or-fail non-zero. CLI overlays
  `OPENRIG_FILES_ALLOWLIST` from operator's shell env.

### Daemon Test Substrate-Path Scrub (slice 14)

Internal-team substrate path shape scrubbed from 4 daemon source
sites + 10 test files. Hook-constants de-duplicated. Privacy class
closed for tracked source + test surface.

### ConceptCard Data Source (slice 17)

`ConceptCard` wired to shaped backlog candidates; storytelling-adapter
completion deferred from 0.3.1 is now complete.

### For-You Priority Windowing (slice 20)

Server-side attention query (Option 3): SQL predicate pushdown +
exact-match attention regex + dismissal as string-keyed for
queue-derived cards.

### Operator Context-Mode Bindings (slice 09)

New `rig policy` command surface paired with daemon-side typed-primitive
store (migration `041_rig_policy`):

- **Six modes**: `sleep | desk | mobile | away | focus | debug`.
- **Four scopes**: `global_host | rig | workstream | qitem`.
- **Restate-and-confirm posture (HG-4)**: `set` is restate-only
  until `--confirm` is passed; scripts cannot silently apply a
  binding.
- **`--qualifier` strict reject for `global_host` (HG-7 guard
  finding)**: operators who type `--scope global_host --qualifier
  <id>` get an error and the daemon is never contacted.
- **Operator-edit verbs require bearer token**: `set --confirm`
  and `unset` require `--bearer <token>` (or
  `OPENRIG_AUTH_BEARER_TOKEN` env).
- **6 subcommands**: `set`, `show`, `effective`, `cite`, `unset`,
  `defaults`.

### Scope Tree Primitive (slice 12)

New `rig scope` command for operating the substrate scope tree
(missions, slices, sub-slices) per
`conventions/scope-and-versioning`:

- **Mission tier**: `ls`, `show`, `create` (auto-mints stable
  dot-IDs into mission frontmatter; auto-scaffolds MISSION_NOTES
  by default; `--template` auto-selects `release` when name matches
  `release-X.Y.Z`).
- **Slice tier**: `ls`, `show`, `create`, `ship`, `close`, `move`.
- **Templates ship under `dist/lib/scope-templates/`**: `release-
  feature`, `placeholder`, `mission-notes`, `bug-fix`,
  `research`, `backlog-deprecation`, `backlog-tech-debt`,
  `mission-placeholder`, `mission-release`.
- **Top-level option `--workspace <path>`** overrides workspace
  root (otherwise inferred from cwd or `$OPENRIG_WORK_ROOT`).

### Known Limitations / 0.3.3 Deferrals

- **Slice-05 Item-3 sub-scopes deferred to 0.3.3**: agent/port/managed-app
  collision detection (Item 4.3); broader install-into-existing-rig
  pathway acceptance (Item 4.4); the `--target-name` CLI flag.
  Design-contingent on the CLI surface decision.
- **Slice-21 FR-4(d) accepted-queue-state schema deferred to 0.3.3**:
  the new `accepted` queue state is a schema model change; carried
  forward per the release-triage philosophy.
- **Onboarding journey + battle-hardening deferred to 0.3.3**: slices
  04 (new-user-journey), 08 (hooks-elite), 10 (rig-self), 11
  (personal-rig) physically moved to the `release-0.3.3` mission tree.
- **Workspace symlink alignment**: daemon-side workspace-resolver
  alignment with operator symlinked workspace roots is a follow-up
  from slice-21 FR-5 QA; non-blocking for 0.3.2.
- **Slice-13 permission-block-routing-architecture remains held**:
  big-green-light gated by operator review; `rigx-experimental` only;
  not split-deferred to 0.3.3 (stays held).
- **`rig down <name>` still returns HTTP 404** at v0.3.2; use
  `rig down <rigId> --delete` instead.
- **`rig view list/show --json` flag inconsistency** — wrapper-layer
  routing path remains; daemon's `view show <name>` route returns
  JSON correctly when invoked directly. Workaround: human-readable
  output for now.

---

## [0.3.1] - 2026-05-15

**Status**: released. npm `@openrig/cli@0.3.1` (latest); GitHub Release
`v0.3.1`; git tag `v0.3.1`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step; CLI
  reports the new version after `npm publish`.
- **Migrations**: no schema-breaking migrations in 0.3.1. Existing databases
  upgrade by running `rig daemon start`.
- **Node engines**: unchanged from 0.3.0 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon route
  paths, RigSpec/AgentSpec schemas, and persisted settings remain backward
  compatible. New routes are additive. New ConfigStore keys are opt-in
  default-off.

### Claude Auto-Compaction Policy

The headline 0.3.1 feature: operator-configurable Claude session
auto-compaction with safe defaults.

- **Opt-in default-off**: with no policy configured, no behavior change. The
  daemon never sends an auto-`/compact` until the operator explicitly enables
  the policy.
- **7 new ConfigStore keys** in the `policies.claude_compaction.*` namespace
  (lockstep across CLI VALID_KEYS + daemon SETTINGS_VALID_KEYS): `enabled`,
  `threshold_percent` (strict integer 1-100), `compact_instruction` (default
  empty; appended to `/compact` slash-command args when set),
  `message_inline`, `message_file_path`, `pre_compact_instruction`,
  `post_restore_audit_instruction`. Strict validation across all source
  layers (`set/POST/env/file`) — invalid env values fall back to defaults
  with a warning to stderr rather than silently coercing.
- **5 operator-editable prompt surfaces** rendered in the
  Settings → Policies UI form: pre-compaction prep, compact instruction,
  post-compaction restore (inline), restore file path, post-restore audit.
  Daemon-owned wrappers (usage/threshold framing, trust-channel preservation,
  marker paths, read-depth enforcement, turn-boundary handshake, dedup +
  cooldown) are non-editable.
- **6-stage daemon-to-LLM lifecycle**:
  1. Pre-compact prep prompt — full-context Claude writes a mental-model
     restore map (annotated ASCII file/folder tree) before compaction
     ("save game before quit").
  2. `/compact` with operator instructions + trust-channel preservation
     embedded in args.
  3. Post-compact turn-boundary handshake — non-restorative acknowledgment
     creates an assistant-turn boundary so the subsequent restore prompt
     lands in the correct trust context.
  4. Restore prompt — explicit user-request shape; defense-in-depth
     fallback chain (marker → JSONL transcript path → session-id → generic).
  5. Compliance prompt — forces FULL/PARTIAL/NOT_READ read-depth audit
     table; counters Claude's deferred-execution + token-conservation
     instincts.
  6. Cooldown (10-minute default) — prevents re-fire while restore work
     is still consuming context.
- **PreCompact hook + SessionStart/UserPromptSubmit bridge**: the openrig-core
  plugin ships a marker-bridge that picks up pending-restore markers
  post-compaction and injects restore directives once. Templates live in
  the `claude-compaction-restore` skill and ship with the plugin.
- **Safety hardening**: SessionTransport classifies typed prompt drafts as
  attention state — auto-`/compact` retries later instead of overwriting
  human input. Send-failure does not advance dedup state (transient retry).
  Re-arm requires threshold-crossing (session must drop below threshold
  before next auto-compact).

### Library Explorer Finishing

The Library destination (skills + plugins + specs) became a fully
operator-facing surface:

- **No duplicate top-level entries**: `> SKILLS` and `> PLUGINS` rows
  removed from the top of `SpecsTreeView`. Bottom-row clicks now do
  dual-action (navigate to the matching index page + expand the tree).
- **Reorder**: Plugins above Skills.
- **OpenRig-managed skills discovery**: 32 shared skills now visible in
  the tree + on `/specs/skills` index. Previously the workspace-relative
  path lookup returned empty in production VM environments.
- **Daemon-owned library discovery API** (new):
  - `GET /api/skills/library` → consolidated `LibrarySkillPublic[]`
    (workspace + openrig-managed sources; absolute paths not leaked).
  - `GET /api/skills/:id/files/list?path=<rel>` + `/api/skills/:id/files/read?path=<rel>` —
    skill folder browse + content read.
  - `GET /api/plugins/:id/files/list?path=<rel>` + `/api/plugins/:id/files/read?path=<rel>` —
    plugin folder browse + content read.
  - `PluginEntry.skillCount` field added to plugin discovery
    serialization.
- **Real file-browser docs-browser on plugin and skill detail pages**:
  detail pages mount a `DirectoryTree` + `FileContentPanel` against the
  real plugin/skill folder. Markdown auto-renders; non-markdown files
  (e.g. `.ts`, `.json`) render as text. Folder navigation works (entering
  subfolders + listing files).
- **Rolled-up index pages**: `/specs/skills` lists all skills as flat rows
  with source label + file count + entry link. `/specs/plugins` lists all
  plugins as rows with version + runtimes + skill-count + entry link.

### Plugin Primitive v0

- **Plugin discovery**: vendored plugins under `$OPENRIG_HOME/plugins/`
  (default `~/.openrig/plugins/`) are discovered, validated, and
  surfaced through `rig plugin list` + `/api/plugins`.
- **Plugin install (v0)**: explicit operator copy or symlink to
  `$OPENRIG_HOME/plugins/<plugin-id>/`. A `rig plugin install
  <substrate-path>` verb is deferred to 0.3.2; see `OPENRIG-INSTALL.md`
  inside each plugin's source for the documented copy/symlink workflow.
- **CLI**: `rig plugin list` / `show` / `used-by` / `validate` subcommands
  available. No `install` subcommand at v0.
- **Plugins shipped as substrate references** (for plugin authors to
  copy-install): `gstack` (45 skills), `obra-superpowers` (14 skills).
  `openrig-core` ships bundled with the daemon (11 skills).

### Settings Destination Explorer

Settings became a 4-item Explorer destination matching Topology /
Project / Library / For-You pattern:

- `/settings` (general config keys form), `/settings/policies`,
  `/settings/log`, `/settings/status`.
- Old top-row tab nav removed.
- Shared `SettingsPageShell` chrome across all 4 sub-routes.
- Policies page is the home for the Claude auto-compaction policy form
  (see above).

### CMUX Launcher

- **Launch in CMUX button** on the rig-scope topology tab-bar trailing
  slot. Opens a cmux workspace for the rig with appropriate title +
  cwd parameters. Powered by new daemon route + cmux adapter
  extensions.

### Node-Page Overview + Details

- **Seat overview table** consolidated as 7-column horizontal layout with
  vertical grid lines (Claude/Codex agent + status + context + tokens +
  uptime + cwd + current-work).
- **Tab consolidation** + activity alignment on the node-detail surface.
- **Alert-only notification banner** (renders only on real-alert states:
  `failed`, `attention_required`, or `latestError !== null`); generic
  `recoveryGuidance` no longer triggers a banner on every seat.
- **cwd / current-work separation**: factored into a `SeatOverviewSecondary`
  primitive below the column table.

### Mobile Drawer Behavior

The Explorer drawer at 375px viewports now layers above the mobile rail
tray for Settings / Project / Library / For-You destinations
(previously hidden behind rail-tray; visible click path didn't register
on Explorer items). Topology mobile drawer is intentionally hidden in
0.3.1 (clicking the hamburger triggered a pre-existing
TopologyTableView renderer cascade); the topology mobile drawer is
scheduled for full restoration in 0.3.2 via a dedicated
TopologyTableView render-path slice.

### Dashboard And For You Visual Refresh

The Dashboard (`/`) and For You (`/for-you`) destinations got a coordinated
visual refresh to a "vellum" surface language — translucent stone-tinted
cards over a paper-grid background, ambient multi-stop shadow, mono+dot
kind indicators, and L-shaped corner-bracket registration marks. The
chrome vocabulary is consistent across destination cards (Dashboard) and
both feed-card systems (For You).

- **Dashboard** — full rewrite of `/` into a thin composition over new
  `dashboard/vellum/` primitives (`BackVellumSheet`, `MidLayerContent`,
  `TopLayerContent`, `DestinationsLayer`, `VellumDestinationCard`,
  `CornerBracket`, `graphics.tsx`, `marks.tsx`). Hero typography ("WELCOME
  BACK") at display-lg + headline-bold; tactical instrument-panel stats
  line with tabular numerals and a success-token active count. Six
  destination cards (Topology / Project / For You / Library / Search /
  Settings) share the same numeral-layout treatment. Real-data hooks
  thread through (`useRigSummary`, `usePsEntries`, `useSpecLibrary`,
  `window.location.hostname`).
- **For You** — both card systems unified to the same vellum recipe:
  - Storytelling band: `CardShell` rewritten to bg-stone-100/45 +
    backdrop-blur-[10px] + ambient shadow + corner brackets; design-token
    leading dots replace prior bg-emerald-50 / bg-amber-50 / etc.
    off-brand utilities. Title at 16px headline-bold; body at 12px.
  - Queue-item `FeedCard.tsx`: same outer chrome; `KIND_DOT` + `TONE_DOT`
    design-token maps; vellum bordered-no-fill action buttons
    (Approve/Deny/Route/Hold/Drop/Annotate/Handoff) with hover-invert and
    44px touch targets; `TONE_RECEIPT` strip is a subtle bg-stone-50/40
    with a leading colored dot.
- **Single source of truth** — `/dashboard` and `/lab/vellum-lab` both
  import from `packages/ui/src/components/dashboard/vellum/index.js`.
  Future visual changes hit one location.
- **Lab routes** — `/lab/card-previews`, `/lab/vellum-lab`,
  `/lab/vellum-bg/{a-large,b-small,c-allover}` are checked-in experiment
  surfaces for designer iteration. Reachable in production by direct URL;
  not linked from main nav. Useful when iterating on the visual system.

### For You Storytelling Adapter

The storytelling band (top of `/for-you`) now wires four card kinds to
real data:

- **Progress** — from `useMissionDiscovery` (first 2 active missions)
- **Shipped** — from `useSlices` (status = shipped/complete/done; capped at 3)
- **Incident** — from `useSlices` (status = blocked/failed/danger or fallback "info"; capped at 3)
- **Approval** — from `useActivityFeed` + `classifyFeed` (kind === "approval";
  capped at 2; qitemId extracted from event payload with snake_case alt
  and `FeedCard.id` fallback). Surfaces real queue items waiting on
  approval in a high-visibility band.

`ConceptCard` component is preserved in source but not emitted by the
production adapter — a deliberate data-source decision is scheduled for
0.3.2.

### Action Outcome And Inline Error Surface

Queue-item action buttons (`VerbActions` — Approve/Deny/Route/Hold/Drop/
Annotate/Handoff) now render outcomes immediately and surface failures
without silently reverting:

- **Optimistic outcome** — on mutation success, the
  `ActionOutcomePanel` ("Approved by X" / "Routed by X to Y") renders
  immediately. Audit-log roundtrip reconciles in background. Operator
  no longer waits for a query refetch to see what happened.
- **Inline error surface** — on mutation error, a tertiary-bordered
  error block renders below the verb buttons with the daemon's error
  message; verb-selection state is preserved so the operator can
  correct and retry. Replaces the prior silent-revert UX where errors
  were never displayed.
- **React-query callback discipline** — `submit()` split into separate
  `onSuccess` (optimistic outcome + reset selection) and `onError`
  (set error message; do NOT reset). Regression test guards the
  silent-revert class explicitly.

### Vendored Skill Provenance

Vendored skills shipped in `packages/daemon/specs/agents/shared/skills/`
now declare their upstream lineage via `metadata.openrig` frontmatter
and (when modifications exist) a companion `OPENRIG.md` sidecar:

- **vendoring_pattern**: `vendored-as-is` | `modify-the-file` |
  `add-supplementary-files`
- **vendored_from**: upstream source identifier
- **last_upstream_check**: most recent diff date
- **divergence_notes**: human-readable summary of OpenRig-specific changes

Applied to all 10 process-skill surfaces (agent-browser, executing-plans,
brainstorming, systematic-debugging, test-driven-development,
using-superpowers, verification-before-completion, writing-plans,
frontend-design, dogfood). `OPENRIG.md` sidecars added where the file
has been modified or supplemented (agent-browser + executing-plans +
brainstorming + using-superpowers + writing-plans). Convention is
documented in the `writing-skills-for-openrig` skill.

### Plugins And Skills On The VM (Operator Note)

Operators dogfood-testing 0.3.1 should expect:

- **Stock VM install**: only `openrig-core` plugin is bundled. The
  `/specs/plugins` UI list will show one plugin until the operator
  installs additional plugins per the v0 copy workflow.
- **Skills**: 32 OpenRig-managed shared skills ship under
  `packages/daemon/specs/agents/shared/skills/` (discovered via the
  daemon skill-library API; no operator action required).
- **User-installed skills**: skills the operator installs under
  `~/.openrig/skills/` or the workspace `.openrig/skills/` directory
  surface in the same list.

### Config + Settings

Continues from 0.3.0 with the slice 08 validation pass:

- `rig config get/set/reset/list` remains the canonical CLI surface.
- Lockstep CLI `VALID_KEYS` + daemon `SETTINGS_VALID_KEYS` byte-identical
  sets (verified in slice 08).
- Help-drift CI gate from slice 08 honored across all new keys added in
  0.3.1.

### SC-29 Exceptions

The SC-29 exception process tracks explicit scope expansions to release
contracts. Exceptions declared in 0.3.1:

- **#10 (slice 24)**: cmux launcher — `POST /api/rigs/:rigId/cmux/launch`
  + CmuxLayoutService + 4 CmuxAdapter RPC methods.
- **#10 (slice 27, numbering collision)**: Claude auto-compaction policy
  — 7 `policies.claude_compaction.*` ConfigStore keys. (Numbering
  collision with #10 above is a process-only inconsistency; both code
  scopes are correctly merged. Canonical `SC29-LEDGER.md` and ledger
  hygiene scheduled for 0.3.2.)
- **#11 (slice 28)**: Library Explorer daemon API — 5 new daemon GET
  endpoints (`/api/skills/library`, `/api/skills/:id/files/list`,
  `/api/skills/:id/files/read`, `/api/plugins/:id/files/list`,
  `/api/plugins/:id/files/read`) + 2 response shape additions
  (`PluginEntry.skillCount`, `LibrarySkillPublic`).

### Known Carry-Forwards (0.3.2 Candidates)

- **`rig plugin install <substrate-path>` verb**: explicitly deferred.
  Documented copy/symlink workflow is the v0 install path.
- **Topology mobile drawer**: hidden in 0.3.1 to avoid a pre-existing
  TopologyTableView renderer cascade at 375px viewports. Full
  restoration scheduled for 0.3.2 via dedicated render-path slice.
- **Plugin source-label taxonomy**: copy-installed plugins currently
  land in the `vendored` source kind; UI label says "No user-installed
  plugins" while listing them. Taxonomy refinement scheduled for 0.3.2.
- **`SC29-LEDGER.md`**: canonical SC-29 numbering ledger document.
  Authors currently self-assign exception numbers; documented ledger
  prevents collisions like the slice 24/27 #10.
- **VM PreCompact hook installer**: the documented install path for the
  `claude-compaction-restore` skill is operator-manual at v0; an
  automated installer is a 0.3.2 candidate.
- **`docs/DESIGN.md` docs-guard violation**: pre-existing
  `npm run test:repo` failure; tracked doc outside allowed paths;
  cleanup scheduled for 0.3.2 documentation hygiene pass.
- **Environment-dependent tests**: a small number of vitest suites fail
  on developer hosts due to port-conflicts (preflight) or live host
  Claude hook state (restore-check); focused-test gates pass these
  suites; cumulative-workspace runs surface the gaps. Isolation cleanup
  scheduled for 0.3.2.
- **Cross-daemon route awareness**: the VerbActions destination dropdown
  on `/for-you` currently lists session names without checking whether
  the local daemon can reach them. Routing to a non-local destination
  surfaces as an inline error (per the new error surface above) but the
  dropdown should ideally filter to local-daemon seats. 0.3.2 candidate.
- **ConceptCard data source**: `ConceptCard` component is preserved in
  source but not wired in the production adapter. A 0.3.2 slice will
  pick a deliberate data source (likely shaped backlog candidates or
  early-stage discovery items).
- **Warm error messages on demo surfaces**: daemon error strings (e.g.,
  "queue item not found") surface verbatim through the inline error
  surface. Demo-grade polish to humanize these on user-facing surfaces
  is scheduled for 0.3.2.

### Banked Discipline Patterns

0.3.1 surfaced a number of canonical agent-software-design patterns
during the Claude compaction iteration cycle and Library Explorer
finishing work. These are banked in operator-skill documentation for
agent-prompt design + daemon-to-LLM trust establishment:

- **Channel model**: normal user message is the only authorized action
  surface; hook stdout is informational-only; `/compact` args carry
  trust contracts that the post-compact prompt invokes.
- **Turn-boundary handshake**: when a daemon-driven action request
  would land too adjacent to local-command output, insert a
  non-committing acknowledgment message first to create an
  assistant-turn boundary.
- **Save-game-before-quit pattern**: full-context agent writes
  restoration breadcrumb before forced context loss; context-loss
  agent reads it on restore.
- **Structured-output forces completeness**: ask LLMs for explicit
  FULL/PARTIAL/NOT_READ accounting when thoroughness matters; counters
  token-conservation instincts.
- **Daemon-owned shared-resource discovery**: skill/plugin discovery
  belongs at the daemon layer with HTTP endpoint surfaces; UI consumes
  via typed API. Avoids workspace-cwd-relative path-resolution
  brittleness.

### Quick Verification Commands

```bash

# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts cleanly
rig daemon start

# Confirm new Claude compaction policy keys are visible
rig config list | grep policies.claude_compaction

# Confirm plugins discoverable
rig plugin list

# Confirm skills discoverable
curl -s http://localhost:7433/api/skills/library | jq 'length'
```

---

## [0.3.0] - 2026-05-10

**Status**: release candidate for public publish. This entry documents the
changes since `0.2.0`.

### Summary For Installing Agents

- **Package version**: package metadata is still `0.2.0` until the release
  manager performs the final version bump. The release contents documented here
  are the intended `0.3.0` payload.
- **Migrations**: fresh databases apply migrations through
  `039_queue_target_repo`. Existing databases migrate by running
  `rig daemon start`.
- **Node engines**: the published CLI accepts Node `>=20`. The root package and
  private daemon package remain constrained to active even-numbered Node lines.
- **Specs and primitives**: workflow specs, context packs, agent images,
  workspace scaffolds, file browsing, queue observability, context usage, and
  runtime skill discovery are all first-class product surfaces.
- **UI shell**: the operator UI has been rebuilt around the V1 shell:
  destination rail, explorer, center workspace, detail drawer, vellum surfaces,
  topology graph/table/terminal modes, and focused project observability.
- **Starter content**: `0.3.0` ships generic starter workflows and starter rigs.
  Project-specific automation recipes are intentionally not shipped in product
  source.
- **No schema-breaking release change**: existing CLI argument shapes, daemon
  route paths, RigSpec/AgentSpec schemas, and persisted settings remain
  backward compatible unless noted below.

### Quick Verification Commands

```bash

# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts and migrations apply
OPENRIG_DB=/tmp/openrig-030-verify.sqlite rig daemon start

# Confirm settings are readable
rig config list --with-source

# Confirm starter specs are visible
rig specs ls --json

# Confirm runtime identity and loaded context
rig whoami --json
```

If any verification fails, see "Failure Modes And Remediation" below.

---

### V1 Shell And Operator UI

The `0.3.0` UI moves from prototype surfaces to a coherent operator shell:

- Two desktop chrome regions: destination rail and explorer.
- Center workspace for full pages.
- Default-closed detail drawer for previews and referenced content.
- Topology graph/table/terminal modes at a single topology URL.
- Settings rendered as a center workspace page, not as a sidebar panel.
- Vellum surface primitives, 1px region borders, and black-glass terminal
  preview styling.
- Shared runtime graphics marks for agent/runtime/tool identity.
- Retired legacy surfaces: old sidebar shell, legacy dashboard page, and
  rig-detail drawer patterns.

### Starter Rigs And Workflows

OpenRig now ships starter content designed to be useful on a fresh install
without exposing project-specific automation recipes.

- `product-team` is the primary human-directed starter rig.
- `conveyor` is the primary workflow-oriented starter rig.
- `conveyor` includes two generic workflow specs:
  - **Conveyor**: each stage can process queued work independently, so multiple
    packets can be in flight at once and natural queue backpressure handles slow
    stages.
  - **Basic loop**: one packet advances hop-by-hop around a small loop, useful
    when the operator wants a slower, easier-to-watch workflow.
- Generic starter workflows use the workflow runtime and queue primitives. They
  are examples and building blocks, not a hidden project workflow.
- Project-specific workflow specs can still be installed from a user workspace
  or private spec directory; they do not need to be committed to product source.

### Mission-Shaped Workspace Defaults

Fresh installs now have a coherent default workspace path and scaffold:

- `rig config init-workspace` creates the default workspace structure.
- Workspace defaults include missions, slices, specs, proof/evidence locations,
  steering files, and user-editable docs.
- Existing installs are rebased at read time so newer defaults become available
  without destructive rewrites.
- Read-only mission/slice indexing supports nested mission-shaped workspaces
  while preserving compatibility with earlier flat-root layouts.

### Project Observability

Project and queue work is now easier to inspect from the UI:

- For You cards classify queue lifecycle events, shipped work, progress,
  observations, and approvals.
- Queue cards hydrate qitem bodies and proof previews.
- Story tabs emphasize qitem body content and paginate long activity streams.
- Queue rows preview bodies and open the detail drawer with full source,
  destination, state, tags, and created-time metadata.
- Tests tabs show diagnostics and proof assets when no proof is available.
- Workspace and mission rollup pages include scoped Progress, Artifacts, Queue,
  and Topology tabs.
- Current/archive grouping separates active project work from old seed or
  completed work.

### Mission Control And Queue Actions

Mission Control remains the operator surface for queue observability and
qitem actions:

- Views include personal queue, human gate, fleet, active work, recent ships,
  recent activity, and recent observations.
- Actions include approve, deny, route, annotate, hold, drop, and handoff.
- Mission Control audit outcomes are reflected back into For You cards so
  terminal or already-actioned items show evidence instead of stale controls.
- Audit browsing and action history are read-only inspection surfaces.
- Existing daemon endpoints are reused; no extra workflow-specific endpoint is
  required for the public starter content.

### Files, Markdown, Progress, And Proofs

The file and proof surfaces were expanded:

- File browser supports allowlisted roots, safe reads, asset reads, and
  conflict-checked writes.
- Markdown rendering supports frontmatter, code blocks, tables, images, and
  raw/rendered toggles.
- Progress views render status pills, hierarchy, and next-work markers.
- Proof screenshots open in an in-page viewer.
- File drawer headers, proof rows, queue related refs, and story rows use
  shared graphics marks for faster scanning.

### Workflow Runtime And Spec Library

Workflow primitives are available as general infrastructure:

- Workflow specs are cached from markdown/YAML sources.
- Workflow instances and step trails are persisted.
- Specs library includes workflow entries and graph preview.
- Slice and project story surfaces can render spec-aware topology when a slice
  is bound to a workflow instance.
- Cycle-aware traversal prevents graph rendering from hanging on looping specs.

### Context Packs And Agent Images

OpenRig now has additional reusable primitives for context and session state:

- `context_packs` package related context files into a coherent sendable bundle.
- `agent_images` capture reusable starter state from productive sessions.
- Library review surfaces can inspect these primitives and show safe summaries.
- AgentSpec startup can reference context packs and agent images.
- Resume-token data is redacted at route boundaries.

### Topology, Activity, And Context Usage

Topology is now a working operational surface rather than a static diagram:

- Graph/table/terminal views are available at the topology route.
- Host graphs can show multiple rigs on one canvas.
- Rig groups can expand/collapse, persist that state, and auto-expand for
  current rig/pod/seat URLs.
- Agent activity, queue handoffs, token telemetry, and context usage are visible
  in topology views.
- Codex context telemetry is read from local session state and reflected in
  topology table and terminal views when available.
- Detached Codex sessions can still expose the last readable context sample;
  Claude context remains running-session based.

### Terminal Preview

Terminal preview matured across several passes:

- Preview panes use existing session capture primitives.
- Compact terminal popovers are portal-mounted, clamp to viewport edges, and
  resize/reposition on scroll or viewport changes.
- The compact view strips unnecessary chrome and uses a black-glass visual
  language.
- The proof viewer and terminal preview share consistent drawer/popover
  behavior.

### Runtime Skill Discovery

Runtime skill discovery is now part of profile resolution:

- Rig-local skill references still win first.
- Skills can be discovered from runtime-specific and shared user skill roots.
- Structurally invalid `SKILL.md` files are rejected with precise reasons.
- Profile resolution surfaces rejected-skill reasons instead of treating every
  broken skill as merely missing.
- The behavior is intentionally strict: a skill must have frontmatter, non-empty
  `name`, non-empty `description`, and non-empty body content.

### CLI And Daemon Release Hardening

Several release-blocking polish items landed in the CLI/daemon:

- Transcript capture now uses bounded `tmux capture-pane` polling instead of an
  unbounded pipe file.
- `rig send` wraps delivered messages with sender/recipient context and a reply
  hint.
- Generated setup markers use OpenRig naming.
- Original runtime environment aliases keep deprecated `RIGGED_*` fallbacks for
  compatibility; newer typed settings use `OPENRIG_*` only.
- ConfigStore and SettingsStore remain lockstep for typed settings.
- No new plugin loader ships in `0.3.0`; plugin support is planned for a later
  release.

### Removed Or Not Included

- Project-specific workflow recipes are not included in product source.
- The old `demo` rig is no longer the recommended starter; public docs point to
  `product-team` and `conveyor`.
- The legacy `mental-model-ha` skill is removed from starter guidance.
- Root runtime projections such as `CLAUDE.md` are intentionally not tracked.
- Package-local `pnpm-lock.yaml` files are intentionally not restored; this repo
  uses npm workspaces and the root `package-lock.json` for release installs.
- Internal release artifacts and local dogfood packets are not part of the
  public release notes.

---

### Failure Modes And Remediation

**`rig daemon start` fails with an ABI mismatch**

- Cause: native dependencies were compiled against a different Node version.
- Remediation: use an active even-numbered Node release, or rebuild native
  dependencies from the installed package directory.

**Files browser or Progress view appears empty on a fresh install**

- Cause: workspace scaffold has not been initialized or the configured root is
  not where the operator expects.
- Remediation: run `rig config init-workspace`, then inspect
  `rig config list --with-source`.

**Mission Control views are empty**

- Expected on a rig with no queue items.
- Remediation: create or hand off a queue item, then refresh. If still empty,
  confirm daemon status and DB path with `rig daemon status` and
  `rig config get db.path`.

**A skill reference resolves as rejected**

- Cause: the target `SKILL.md` exists but failed structural validation.
- Remediation: fix the skill frontmatter and body. It must include delimited
  YAML frontmatter with non-empty `name` and `description`, followed by non-empty
  markdown body content.

**A public starter workflow is too simple for a specialized loop**

- Expected. `0.3.0` ships reusable primitives and generic starter workflows.
  Specialized workflow specs should live in user workspace or private rig
  packages.

---

## [0.2.0] - 2026-04-22

Baseline for this changelog. Key shipped capabilities at `0.2.0`:

- Pod-aware multi-agent runtime with RigSpec, AgentSpec, pods, and seats.
- Rig-scoped environment management.
- Filesystem-backed spec library for built-in and user roots.
- Daemon-backed stream, queue, project, view, watchdog, and workflow primitives.
- Cross-runtime restore packets for Claude Code and Codex sessions.
- Communication primitives: `rig send`, `rig capture`, `rig broadcast`, durable
  rig chat, and transcript inspection.
- Identity and lifecycle commands: `rig whoami`, adoption/bind/materialize
  flows, snapshot/restore, and post-command handoff.
- Operator surfaces: `rig ps`, `rig ps --nodes`, queue inspection, and daemon
  status.
- 32 SQLite migrations.

---

*This changelog is written for agents and humans. It should describe public
release behavior without depending on local workspace paths or private project
packets.*
