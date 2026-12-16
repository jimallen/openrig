# workspaces-xhgb1 — Step 1 Design & Measurement Handoff (macOS `ws.gitRead` Race-Free Directory-Read Route)

- **Bead:** `workspaces-xhgb1` (`lane=irreversible`, Code Mode security boundary, reviewer `verify-sec`)
- **Author / Host:** `openrig-23` on `stu` (`Darwin stu.localdomain 27.2.0`, macOS 27.2 `26B118`, `arm64`, APFS, Node `v26.13.0`, Apple clang `21.0.0`)
- **Base commit:** `b4fb203df7567c7b098b2353656a52923b321ccc` (`workspaces-q0ygw.9b/build-arch`, still in review)
- **Scope of Step 1:** Design + real-host APFS measurement only. No production adapter code under `packages/` is modified on this branch; implementation waits for `verify-sec` design sign-off, CoS go, and `q0ygw.9b` landing.
- **Threat model (inherited from `q0ygw.9`):** In scope: a concurrent same-UID process (e.g. a seat's native tools running in the background) swapping any workspace or `.git` directory — or any ancestor directory — for a symbolic link pointing outside the workspace root while `ws.gitRead` runs (`readdir`, `lstat`, `readlink`, `open`). Out of scope: an adversary with write access to the daemon binary or kernel.

---

## 1. Executive Recommendation

**Adopt Candidate 2A: kernel fd-relative POSIX `*at` operations + `fcntl(dirfd, F_GETPATH)` proof + POSIX.1-2008 `fdopendir`/`readdir`, exposed through a minimal, darwin-only, ABI-stable C N-API v8 module (~300 LOC, zero runtime npm dependencies, zero `child_process`).**

Specifically, for every directory read (`listGitDir`, `listDir`, `stat`, `readLink`) and — as a bonus security fix documented in Section 6 — macOS C4 file opens (`openWorkspaceFileC4`):

1. **Component-wise `openat` walk from `workspaceRootReal`:**
   - Open `workspaceRootReal` with `open(rootReal, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)`.
   - For each validated single path component `c_i` (rejecting `""`, `"."`, `".."`, `"/"`, `"\0"`), step with `openat(cur, c_i, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)` and immediately `close(cur)`.
   - Map `ENOENT`, `ENOTDIR`, and `ELOOP` to `null` (absent) — **critical Darwin fact measured below:** XNU returns `ENOTDIR` (errno 20), not Linux's `ELOOP` (errno 62), when `O_DIRECTORY | O_NOFOLLOW` hits a symlink.
2. **`fcntl(dirfd, F_GETPATH)` proof:**
   - Call `fcntl(dirfd, F_GETPATH, got)` and require exact canonical path match `got === expectedDirAbs`.
   - Mismatch closes `dirfd` and throws `directory_moved` (`git_repo_denied`).
3. **Fd-relative operation on the held `dirfd` (never by path):**
   - `listDir` / `listGitDir`: `fdopendir(dirfd)` + `readdir()` (with `DT_UNKNOWN` falling back to `fstatat(dirfd, name, AT_SYMLINK_NOFOLLOW)`), stopping immediately once `count > maxEntries` (`budget_exceeded`).
   - `stat`: `fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW)`.
   - `readLink`: `fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW)` -> `S_ISLNK` check -> `readlinkat(dirfd, name, buf, cap)`.
   - `openFileAt` (C4 macOS hardening): `openat(dirfd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)` + `fstat(fd)` (`S_ISREG`) + `fcntl(fd, F_GETPATH)` exact-path proof.
4. **Atomic descriptor lifecycle in C:**
   - Every directory operation opens, walks, proves, reads, and **closes all directory fds before returning to JS** (including every error, budget-exceeded, absent, and moved path). Measured FD delta across 3,600 mixed calls: **`0`**.
5. **Fail-closed fallback:**
   - If the darwin native addon fails to load on macOS (or on any unsupported OS like `win32`/`freebsd`), `readsHeldDirectories` returns `false` and `ConfinedRepositoryFiles.open` refuses up front with `git_repo_unsupported` — identical to `b4fb203df`.

---

## 2. Candidate Evaluation (All Measured on `stu` APFS — Nothing Assumed)

| Candidate | Mechanism | Result on `stu` (Darwin 27.2 / APFS) | Verdict |
|---|---|---|---|
| **0: `/dev/fd/<fd>`** | Open `dirfd` via `fs.openSync(dir, O_RDONLY\|O_DIRECTORY\|O_NOFOLLOW)`, read via `/dev/fd/<fd>` like Linux `/proc/self/fd/<fd>` | **Disqualified by OS measurement:** `readlinkSync('/dev/fd/12')` -> `EINVAL`; `readdirSync('/dev/fd/12')` -> `ENOTDIR`; `lstatSync('/dev/fd/12/x.txt')`, `readlinkSync('/dev/fd/12/l')`, `readFileSync('/dev/fd/12/x.txt')` -> `ENOENT`. macOS `devfs` `/dev/fd` does not expose a traversable directory vnode or symlink target. | **REJECT** |
| **1: Pure-JS before/after stat & APFS timestamp snapshot** | Path-based `readdirSync`/`lstatSync`/`readlinkSync` bracketed by before/after `lstat` `ctime`/`mtime`/`ino` checks | **Disqualified by APFS measurement + structural analysis:** (a) Under a `W1b` ancestor swap (`top` -> `top.real`; `symlink(out, top)`; `unlink(top)`; `top.real` -> `top`), `top/child`'s `ctime` (`1797396123.397830818`), `mtime` (`1797396123.397830818`), and `ino` (`826744204`) are **100% unchanged**; (b) under a direct swap on `top`, `top.mtime` is unchanged; (c) even bracketing every ancestor still traverses outside symlinks during the read window (side effects on outside mounts/permissions) and relies on wall-clock monotonicity that breaks on NTP steps or non-APFS macOS mounts (HFS+ 1s, ExFAT 2s, SMB/NFS). | **REJECT** |
| **2A: `openat` walk + `F_GETPATH` + `fdopendir`/`readdir` + `fstatat` + `readlinkat` + `openFileAt`** (N-API v8 C module) | Per-component `openat(O_DIRECTORY\|O_NOFOLLOW\|O_CLOEXEC)` from `rootReal`, `fcntl(F_GETPATH)` proof, POSIX.1-2008 `fdopendir`/`readdir`, `fstatat(AT_SYMLINK_NOFOLLOW)`, `readlinkat` | **0 leaks in 612,765 reads** across 3 full toggler runs (`388,207` 60s 6-form `RENAME_SWAP` + `112,609` 12s exact `verify-sec` JS toggler + `111,949` 12s `RENAME_SWAP` incl. `W1b`); 0 leaks on deterministic swap-in-window pins; 0 FD leaks across 3,600 mixed calls; works on APFS and all POSIX mounts (HFS+, ExFAT, SMB, NFS, FUSE); 15% faster than `getattrlistbulk` on 500-entry dirs (`226.7 us` vs `266.1 us`). | **RECOMMEND** |
| **2B: `openat` walk + `F_GETPATH` + `getattrlistbulk` + `fstatat` + `readlinkat` + `openFileAt`** (N-API v8 C module) | Same as 2A, substituting macOS `getattrlistbulk(dirfd, ATTR_CMN_RETURNED_ATTRS\|NAME\|ERROR\|OBJTYPE)` for `fdopendir`/`readdir` | **0 leaks in 111,631 reads** (12s/form `RENAME_SWAP` incl. `W1b`). Virtually identical on 10-entry dirs (`21.2 us` vs `21.8 us`), **15% slower on 500-entry dirs** (`266.1 us` vs `226.7 us` through N-API object creation), more complex packed-buffer parsing, and risks `ENOTSUP` (errno 45) on non-APFS volumes (FUSE/SMB/ExFAT) requiring a `fdopendir` fallback anyway. | **REJECT** (unnecessary complexity vs 2A) |
| **Delivery: third-party FFI (`koffi`)** | Call libc `*at` + `fcntl` through an npm FFI package | Still ships native prebuilds, adds a much larger unaudited third-party native dependency and expands `packages/cli` published runtime deps (`packaging-deps-mirror.test.ts`). | **REJECT** |
| **Delivery: out-of-process helper (`child_process`)** | Spawn a tiny C helper per directory read | Violates `code-mode-no-git-census` (zero `child_process` in gitRead adapters) and adds ~2–5 ms/call spawn latency (100–250x slower). | **REJECT** |

---

## 3. Why Candidate 2A Is Structurally Sound on APFS (Measured Kernel Semantics)

The confinement invariant does **not** depend on filesystem timestamps at all. It is enforced by **XNU VFS vnode identity and kernel-checked `O_NOFOLLOW` at lookup time**:

1. **No symlink is ever traversed during lookup (direct or ancestor):**
   - Each component `c_i` is resolved relative to the already-open parent directory vnode `cur` via `openat(cur, c_i, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)`.
   - On `W1b` (grandparent `top` swapped to a symlink -> `outside`), `openat(rootfd, "top", O_DIRECTORY | O_NOFOLLOW)` fails atomically with `ENOTDIR` (errno 20). Even if `top` is swapped *after* `topfd` is opened, `openat(topfd, "d", ...)` still resolves inside the original in-root `top` vnode — never `outside`. This is strictly stronger than Linux's single-shot `openSync(dirAbs)` (which traverses ancestor components by path and relies solely on post-open `readlink("/proc/self/fd/<fd>")` to detect an ancestor swap).
2. **Held-descriptor reads cannot be redirected after open:**
   - Once `dirfd` is opened and proved, `fdopendir(dirfd)`+`readdir()`, `fstatat(dirfd, name, AT_SYMLINK_NOFOLLOW)`, and `readlinkat(dirfd, name, ...)` operate solely on the open directory vnode's APFS catalog entries. Renaming `d` away and placing a symlink at `d` (or atomic `RENAME_SWAP`) does not alter what `dirfd` reads.
   - Single-component validation in C rejects `""`, `"."`, `".."`, `"/"`, and `"\0"` before every `*at` call so `name` cannot escape `dirfd`.
3. **Empirical APFS edge cases measured on `stu` (`Darwin 27.2.0`, APFS):**
   - **APFS firmlinks & system symlinks (`/Users`, `/tmp`, `/var/folders`):**
     - `/tmp`: `realpath` = `/private/tmp`, `F_GETPATH` = `/private/tmp` (`exact_match=YES`)
     - `/var/folders`: `realpath` = `/private/var/folders`, `F_GETPATH` = `/private/var/folders` (`exact_match=YES`)
     - `/Users/jima/Code/openrig/.rig-worktrees/stu-xhgb1` (APFS Data-volume firmlink): `realpath` = `/Users/jima/...`, `F_GETPATH` = `/Users/jima/...` (`exact_match=YES` — XNU `F_GETPATH` preserves firmlinked paths matching `realpathSync`, unlike `F_GETPATH_NOFIRMLINK`).
   - **Move detection (`F_GETPATH`):**
     - `rename(top/d, top/d.real)` + `symlink(out, top/d)`: `F_GETPATH(dfd)` immediately returns `.../top/d.real` (`!= .../top/d` -> `directory_moved`).
     - Ancestor `rename(top, top.real)` + `symlink(out, top)`: `F_GETPATH(dfd)` immediately returns `.../top.real/d` (`!= .../top/d` -> `directory_moved`).
     - Move outside root `rename(root/sub, other/sub)`: `F_GETPATH(fd)` immediately returns `/private/tmp/xhgb1-mv2-.../sub` (`!= root/sub` -> `directory_moved`).
   - **Unlinked (`rmdir`'d) directory nuance on APFS:**
     - Measured: after `rmdir(emp)` while `empfd` is held, APFS `F_GETPATH(empfd)` still returns the old path (no `" (deleted)"` suffix as on Linux `/proc/self/fd`) and `fstat(empfd).st_nlink` stays `2` (not `0`).
     - **Why this is still sound:** POSIX/APFS allows `rmdir` only on an **empty** directory. Once unlinked, `empfd` yields 0 entries from `readdir`/`getattrlistbulk`, `fstatat`/`readlinkat` return `ENOENT`, and nothing can be created or linked into it. If the attacker places a symlink at the old name after `rmdir`, `empfd` still points to the unlinked empty vnode (0 leaks), and any subsequent `openat` sees the symlink and returns `ENOTDIR` (0 leaks).
   - **APFS case-insensitivity & Unicode normalization (NFC/NFD):**
     - Measured: opening `"mixedcase"` when on-disk is `"MixedCase"` succeeds in `openat`, and `F_GETPATH` returns `".../MixedCase"`; opening NFD `"cafe\xcc\x81"` when on-disk is NFC `"caf\xc3\xa9"` succeeds in `openat`, and `F_GETPATH` returns NFC `".../caf\xc3\xa9"`.
     - Exact byte comparison `got === expected` fails **closed** (`directory_moved`) on any casing/normalization mismatch; normal git paths from `readdir` or the index match on-disk spelling. `isSecretPathSegment` (`policy.ts:161`) already lowercases, preventing case-based secret-denylist bypasses.
   - **macOS `os.tmpdir()` symlink nuance:**
     - On macOS, `os.tmpdir()` is `/var/folders/...`, which is a symlink to `/private/var/folders/...`. Because `F_GETPATH` returns `/private/var/folders/...`, `workspaceRootReal` passed into `ConfinedRepositoryFiles.open` / `ConfinedWorkTreeFiles` must be canonical (`fs.realpathSync(workspaceRoot)` — which `NodeCodeModeExecutor` already passes; Step 2 should verify or canonicalize `workspaceRootReal` once at `open()` and ensure macOS tests resolve `tmpdir()` with `realpathSync`).
   - **`d_type` on APFS vs other mounts:**
     - Measured on APFS: `readdir` populates `d_type` accurately (`DT_REG=8`, `DT_LNK=10`, `DT_FIFO=1`). For any mount returning `DT_UNKNOWN`, the C addon falls back to `fstatat(dirfd, de->d_name, &st, AT_SYMLINK_NOFOLLOW)` — still strictly fd-relative.

---

## 4. Non-Vacuity Discovery on macOS APFS (`verify-sec` JS Toggler vs APFS Atomic `RENAME_SWAP`)

Running a **baseline leaky control** (by-path `walkSafePathUnderRoot` + `fs.readdirSync`/`lstatSync`/`readlinkSync`) first uncovered a critical macOS measurement pitfall:

1. **Under `verify-sec`'s verbatim 4-step JS toggler (`rename; symlink; unlink; rename`) on APFS, even the leaky by-path baseline scored `0` leaks in `327,714` reads** (`230,095` across the 6 forms + `97,619` across `W1b`).
   - **Root cause measured:** On APFS, `rename` + `symlink` spans two separate journaled metadata transactions (~80 µs total with an `ENOENT` gap in between), which is ~50x wider than the ~1.5 µs window between `lstatSync(d)` and `readdirSync(d)`. Additionally, in the non-self-healing `setImmediate` toggler loop, a single transient `EEXIST:symlink` leaves `d` renamed to `d.real`, causing subsequent `renameSync(d, d.real)` calls to throw `ENOENT` (`swaps=2,937, errs=68,881` in 2s).
   - **Lesson:** Reporting `0` leaks against only the 4-step JS toggler on APFS without a leaking baseline control would be **vacuous**.
2. **Real macOS APFS attacker primitive: `renamex_np(from, staging_symlink, RENAME_SWAP)`:**
   - macOS APFS provides a **single atomic kernel syscall** (`RENAME_SWAP`) that exchanges directory `d` with a pre-created symlink `staging/swap.sym -> outside` in one step with **zero `ENOENT` window**, at ~13,750 atomic swaps/second (`6,873` swaps in 0.5s), and moves the real directory *outside* the workspace root into a sibling staging dir!
   - Against this APFS-native attacker, the **leaky by-path baseline leaked 3,306 times in 346,358 reads** (236 leaks across the 6 forms + 3,070 leaks across `W1b`, including an **8.1% leak rate** on `W1b status --porcelain`).
3. **Therefore we measured Candidate 2A against BOTH:**
   - `verify-sec`'s exact 9b JS toggler (verbatim swap body, 6 forms + `W1b`), **AND**
   - the stronger APFS atomic `RENAME_SWAP` attacker (both 12s/form with `W1b`, and a 60s/form 6-form run exceeding `build-arch`'s 348,617-read Linux 9b run).

---

## 5. Measurement Results on `stu` (All Verbatim from Runs Against `b4fb203df` Domain)

### 5.1 Toggler Matrix (6 Forms + `W1b` Ancestor Swap)

| Run | Mode / Candidate | Toggler | Duration/form | 6-Form Reads | 6-Form Leaks | `W1b` Ancestor Reads | `W1b` Leaks | Total Reads | Total Leaks |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| Baseline control (JS) | By-path (leaky) | `verify-sec` JS 4-step | 12 s | 230,095 | 0 *(vacuous on APFS)* | 97,619 | 0 | 327,714 | 0 |
| **Baseline control (`RENAME_SWAP`)** | **By-path (leaky)** | **APFS `RENAME_SWAP`** | **12 s** | **250,208** | **236** | **96,150** | **3,070** | **346,358** | **3,306** |
| **Candidate 2A (`readdir`, JS)** | **`openat`+`F_GETPATH`+`fdopendir`** | **`verify-sec` JS 4-step** | **12 s** | **77,302** | **0** | **35,307** | **0** | **112,609** | **0** |
| **Candidate 2A (`readdir`, 12s)** | **`openat`+`F_GETPATH`+`fdopendir`** | **APFS `RENAME_SWAP`** | **12 s** | **77,475** | **0** | **34,474** | **0** | **111,949** | **0** |
| **Candidate 2B (`bulk`, 12s)** | **`openat`+`F_GETPATH`+`getattrlistbulk`** | **APFS `RENAME_SWAP`** | **12 s** | **76,617** | **0** | **35,014** | **0** | **111,631** | **0** |
| **Candidate 2A (`readdir`, 60s)** | **`openat`+`F_GETPATH`+`fdopendir`** | **APFS `RENAME_SWAP`** | **60 s** | **388,207** | **0** | *(covered above)* | — | **388,207** | **0** |
| *Linux reference (`build-arch` `f1-probe-tip.log`)* | *`/proc/self/fd`* | *JS 4-step* | *12 s* | *348,617* | *0* | — | — | *348,617* | *0* |

### 5.2 Per-Form Breakdown: Baseline (`RENAME_SWAP`, 12s) vs Candidate 2A (`RENAME_SWAP`, 60s) vs Candidate 2A (`verify-sec` JS, 12s)

| Form | Baseline `RENAME_SWAP` (12s) | Candidate 2A `RENAME_SWAP` (60s) | Candidate 2A `verify-sec` JS (12s) | Candidate 2B `bulk` `RENAME_SWAP` (12s) |
|---|---:|---:|---:|---:|
| `W1-W3 status --porcelain` | 22,455 reads, **29 leaks** | 45,183 reads, **0 leaks** (37,168 ok / 8,015 refused) | 9,429 reads, **0 leaks** | 8,995 reads, **0 leaks** |
| `W1-W3 status -s` | 22,931 reads, **18 leaks** | 46,002 reads, **0 leaks** (34,327 ok / 11,675 refused) | 9,157 reads, **0 leaks** | 8,861 reads, **0 leaks** |
| `W1-W3 ls-files -o --exclude-standard` | 44,477 reads, **178 leaks** | 77,626 reads, **0 leaks** (69,863 ok / 7,763 refused) | 13,834 reads, **0 leaks** | 14,510 reads, **0 leaks** |
| `W1-W3 diff` | 35,035 reads, 0 leaks | 53,067 reads, **0 leaks** (49,722 ok / 3,345 refused) | 11,406 reads, **0 leaks** | 11,328 reads, **0 leaks** |
| `W1-W3 ls-files -m` | 55,748 reads, 0 leaks | 81,896 reads, **0 leaks** (77,335 ok / 4,561 refused) | 16,204 reads, **0 leaks** | 16,118 reads, **0 leaks** |
| `W1c branch (refs/heads)` | 69,562 reads, **11 leaks** | 84,433 reads, **0 leaks** (76,724 ok / 7,709 refused) | 17,272 reads, **0 leaks** | 16,805 reads, **0 leaks** |
| **6-Form Total** | **250,208 reads, 236 leaks** | **388,207 reads, 0 leaks** | **77,302 reads, 0 leaks** | **76,617 reads, 0 leaks** |
| `W1b ancestor status --porcelain` | 19,612 reads, **1,582 leaks** | *(12s: 8,646 reads, 0 leaks)* | 9,597 reads, **0 leaks** | 8,844 reads, **0 leaks** |
| `W1b ancestor ls-files -o --exclude-standard` | 41,119 reads, **1,488 leaks** | *(12s: 14,785 reads, 0 leaks)* | 14,036 reads, **0 leaks** | 14,760 reads, **0 leaks** |
| `W1b ancestor diff` | 35,419 reads, 0 leaks | *(12s: 11,043 reads, 0 leaks)* | 11,674 reads, **0 leaks** | 11,410 reads, **0 leaks** |

*Sample baseline leaks observed on `stu`:*
- `W1-W3 status --porcelain`: `?? d/VS9B_OUTSIDE_feed_0 ... ?? d/VS9B_OUTSIDE_feed_3`
- `W1c branch`: `refused:git_repo_denied:repository file refs/heads/VS9B_OUTSIDE_feed_0 was refused: symlink_denied` (leaked outside ref filename into error surface)
- `W1b ancestor status --porcelain`: `?? top/d/VS9B_OUTSIDE_feed_0 ... ?? top/d/VS9B_OUTSIDE_feed_3`

### 5.3 Deterministic Pins, FD Census, Security Matrix (W4–W8, W11), and Microbenchmark

- **Deterministic swap-in-window pins (race-free `onHeldHook` firing after `openat` + `F_GETPATH` and before kernel read, swapping `d -> d.real` + `symlink(outside, d)`):**
  - `listDirReaddir`: `[{"name":"x.txt","kind":"file"},{"name":"l","kind":"symlink"}]` (**0 outside entries**)
  - `listDirBulk`: `[{"name":"x.txt","kind":"file"},{"name":"l","kind":"symlink"}]` (**0 outside entries**)
  - `lstatAt("x.txt")`: `{"size":7,"kind":"file"}` (inside = 7 bytes; outside = 26 bytes -> **0 leaks**)
  - `readlinkAt("l")`: `"inside-target"` (outside = `"VS9B_OUTSIDE_feed_link_target"` -> **0 leaks**)
- **FD leak census (3,600 mixed calls: ok, missing, budget-exceeded, invalid path):**
  - Open FDs before: `33`, after: `33`, **delta: `0`**.
- **`verify-sec` W4–W8 & W11 checks on macOS (both `readdir` and `bulk`):**
  - `W4` (C2 secret invisibility across `.env`, `new.key`, `.ssh/id` over 6 verbs): **0 hits**.
  - `W5` (FIFO): **`1 ms`**, refused `git_repo_unsupported` (non-blocking).
  - `W6` (symlinks to outside dir/file): **`leaks=false`**.
  - `W8` (`filter.evil.clean`, `diff.evil.command`, `core.fsmonitor`, `.git/info/attributes`): **`programRan=false`**, refused `git_repo_unsupported`.
  - `W11` (edge whitespace `"dir "`): refused `git_repo_unsupported`.
- **Directory-listing microbenchmark (through N-API):**
  - 10-entry dir (2,000 iters): `fdopendir+readdir` = **21.8 us/call** vs `getattrlistbulk` = **21.2 us/call**.
  - 500-entry dir (400 iters): `fdopendir+readdir` = **226.7 us/call** vs `getattrlistbulk` = **266.1 us/call** (`fdopendir+readdir` is **15% faster**).

---

## 6. Bonus Security Finding: Existing macOS TOCTOU in `openWorkspaceFileC4`

While auditing `packages/daemon/src/adapters/code-mode-executor.ts:210-221` (the non-Linux branch used by `readFile` / `readGitFile`), we found and deterministically reproduced an **exploitable macOS file-read TOCTOU leak**:

1. `walkSafePathUnderRoot(root, "d/x.txt")` succeeds while `d` is a real directory.
2. Attacker swaps `d -> symlink(outside)`.
3. `fs.openSync(targetPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` runs: `O_NOFOLLOW` guards only the leaf (`x.txt`), **not** parent directory `d`, so it opens `outside/x.txt`.
4. `postLstat = fs.lstatSync(targetPath)` runs while `d` is still symlinked -> follows `d`, sees `outside/x.txt`, so `postLstat.dev === fstat.dev && postLstat.ino === fstat.ino` **passes** (`lstatMatched: true`).
5. Attacker restores `d -> real` before `fs.realpathSync(path.dirname(targetPath))` runs -> `realpathSync` returns `root/d`, `validateWorkspaceRelativePath` **passes** (`postCheckOk: true`).
6. Caller reads `fd` and receives **`VS9B_OUTSIDE_feed content`** (`leakedOutside: true`, reproduced deterministically on `stu`).

**Fix (included in the same darwin N-API module):** `openFileAt(rootReal, parentComponents, name)` walks `parentComponents` with `openat(O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)`, opens the leaf with `openat(dirfd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)`, checks `fstat(fd)` is `S_ISREG`, and verifies `fcntl(fd, F_GETPATH) === expectedFileAbs`. Under the exact same swap, `openFileAt` returns `null` (**0 leaks**).

---

## 7. Proposed Step 2 Implementation Plan (After `verify-sec` Sign-Off & `q0ygw.9b` Landing)

1. **Architecture / Hexagonal boundary (adapters only — domain & ports untouched):**
   - Domain (`packages/daemon/src/domain/code-mode-exec/git-read/*`) and ports (`RepositoryFiles`, `WorkTreeFiles`) require **zero changes**.
   - Introduce a small darwin native N-API v8 C module under `packages/daemon/native/darwin-held-dir/` (`darwin_held_dir.c`, ~300 LOC, N-API v8 — ABI-stable across Node `^22 || ^24 || ^26`, zero C++ / zero third-party deps) exporting `listDir`, `lstatAt`, `readlinkAt`, and `openFileAt`.
   - Extend `packages/daemon/src/adapters/held-directory.ts` (or a clean darwin adapter behind the same seam) so:
     - Linux keeps the `/proc/self/fd` path unchanged.
     - Darwin loads the compiled `darwin_held_dir.node` addon once; if present, `readsHeldDirectories("darwin")` returns `true` and `ConfinedRepositoryFiles` / `ConfinedWorkTreeFiles` dispatch directory reads (`listGitDir`, `listDir`, `stat`, `readLink`) and file opens (`openWorkspaceFileC4`) through the addon.
     - If the addon is missing or fails to load on darwin (or on any other non-Linux OS), `readsHeldDirectories` returns `false` and `ConfinedRepositoryFiles.open` fails closed with `git_repo_unsupported`.
   - Zero `child_process` imports or spawn sites added (`code-mode-no-git-census` stays 100% green).
2. **Build & Packaging Strategy (Decision Needed from CoS / `verify-sec`):**
   - OpenRig already depends on `better-sqlite3` (native addon built via `node-gyp` / prebuilds).
   - For `darwin-held-dir.node`, two clean build options exist:
     - **Option P1 (Recommended for repo + npm package):** Compile `darwin_held_dir.node` via `node-gyp` / `cc` during `packages/daemon` build on `darwin` (or `optionalDependencies` / `scripts/build-package.sh` staging `darwin-arm64` + `darwin-x64` N-API v8 binaries, which are ~50 KB each and ABI-stable across Node 22/24/26!). On Linux builds, the C compilation step is skipped (`0` Linux build overhead), and on macOS installs without Xcode CLT, prebuilt universal/arm64+x64 N-API v8 `.node` avoids requiring a compiler — failing closed with `git_repo_unsupported` if absent.
     - **Option P2:** `binding.gyp` built on `npm install` on `darwin` (same lifecycle as `better-sqlite3`, requires Xcode CLT on macOS install, zero checked-in binaries).
3. **Verification Plan for Step 2:**
   - Enable the 11 `q0ygw9` real-reader `describe` suites on both `linux` and `darwin` (`describe.runIf(process.platform === "linux" || process.platform === "darwin")`, updating `test/never-skip-allowlist.json` cleanly; `win32`/`freebsd` refusals stay ungated).
   - Add deterministic macOS swap-in-window tests (`onHeldHook`) for `listDir`, `listGitDir`, `stat`, `readLink`, and `openFileAt`, plus FD-leak and entry-budget pins.
   - Add macOS `RENAME_SWAP` stress probe evidence (comparable read count, 0 leaks) + mutation battery on the darwin C/TS adapter paths.

---

## 8. Not Proven / Open Questions for `verify-sec` & CoS

1. **Packaging choice (`P1` prebuilt universal/arch N-API v8 `.node` vs `P2` `node-gyp` build-on-install on darwin):** Which does CoS/release prefer for `openrig` npm packaging?
2. **Scope of `openWorkspaceFileC4` macOS hardening (Section 6):** Should Step 2 wire `openFileAt` into `openWorkspaceFileC4` on darwin right away (recommended — closes a proven deterministic macOS TOCTOU in the same addon), or keep `openWorkspaceFileC4` in a separate follow-up bead?
3. **`F_GETPATH` strict-case equality vs APFS case-insensitive workspaces:** Exact byte equality `F_GETPATH(dirfd) === expectedDirAbs` fails closed (`directory_moved`) if a caller requests `"src"` for an on-disk `"Src"` directory. Confirm fail-closed exact equality is the desired security posture on case-insensitive APFS (matching Linux's exact `readlink === dirAbs`).
4. **Not proven in Step 1:** Intel (`x86_64`) macOS hardware was not directly tested (`stu` is `arm64`), though all used syscalls (`openat`, `fstatat`, `readlinkat`, `fdopendir`, `readdir`, `fcntl(F_GETPATH)`) and N-API v8 are architecture-independent XNU/POSIX interfaces; non-APFS macOS mounts (HFS+, ExFAT, SMB) were analyzed by POSIX spec rather than mounted on `stu`.
