#!/bin/sh
# Opt-in wrapper over the manual install commands. Also accepts a download piped
# to sh; define the complete program before starting any child commands.

install_failed() {
  install_exit=$1
  shift
  printf '\nFAILED %s (exit %s). See the command output above.\n' "$*" "${install_exit}" >&2
  exit "${install_exit}"
}

install_step() {
  install_label=$1
  shift
  printf '\n[%s] %s\n' "${install_label}" "$*"
  # Keep native output and the actual status; a formatting pipe would lose it.
  if "$@"; then
    return 0
  else
    install_failed "$?" "[${install_label}] $*"
  fi
}

# Remove group and other write from the installed package (an earlier install, or one npm wrote under another umask). workspaces-ix8, after
# verify-sec2's review and Jim's decision ("Close it properly"): no find and no chmod by path. A few lines of Node walk the package and,
# for each entry, open it without following a link (O_NOFOLLOW; O_DIRECTORY for a folder), check on the open descriptor that it is the
# entry the walk saw (device and inode), a folder or a regular file with one name, and this user's, then fchmod THAT descriptor. Each
# folder is narrowed before it is listed and is entered with chdir, checked against its descriptor, so every name inside is opened
# relative to the folder already checked. A link already in the package is left as it is, never followed or changed; an entry that
# turns into a link or another file between the walk and the open, a hard-linked file, another user's entry, or anything else stops the
# install, named. The package root must be a real folder (F3). It refuses to run as root. After each fchmod it reads the same
# descriptor again and stops, named, on any group or other write left (verify-sec2: a change that is accepted and does nothing must
# never read as narrowed). The same code (sha256 pinned in this repo's
# tests and in ~/.agents tests/test_openrig_deploy.py) narrows the deploys in ~/.agents scripts/openrig-deploy.
install_narrow_js=$(while IFS= read -r narrow_line; do printf '%s\n' "${narrow_line}"; done <<'NARROW_JS'
const fs = require("fs"), path = require("path");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;
const stop = (m) => { console.error(`not narrowed: ${m}`); process.exit(1); };
process.on("uncaughtException", (e) => stop(e && e.message ? e.message : String(e)));
const uid = typeof process.getuid === "function" ? process.getuid() : -1;
if (uid === 0) stop("refusing to run as root: install and narrow OpenRig as the user who runs it");
const root = path.resolve(process.argv[1] || "");
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
let narrowed = 0, checked = 0;
function open(name, at, judged, kind) {
  let fd;
  try { fd = fs.openSync(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (kind === "folder" ? O_DIRECTORY : 0)); }
  catch (e) { stop(`${at} changed after it was checked, or is a symbolic link (${e.code})`); }
  const st = fs.fstatSync(fd);
  if (!(kind === "folder" ? st.isDirectory() : st.isFile()) || !same(st, judged)) stop(`${at} was swapped for another entry after it was checked`);
  if (kind === "file" && st.nlink !== 1) stop(`${at} is hard-linked (another name reaches the same file); it is not changed`);
  if (st.uid !== uid) stop(`${at} belongs to another user`);
  checked += 1;
  if (st.mode & 0o022) {
    fs.fchmodSync(fd, st.mode & 0o7777 & ~0o022);
    const now = fs.fstatSync(fd);
    if (!same(now, st) || now.mode & 0o022) stop(`${at} is still writable by group or others after its mode was changed`);
    narrowed += 1;
  }
  return { fd, st };
}
function walk(at, here) {
  for (const name of fs.readdirSync(".")) {
    const p = path.join(at, name), seen = fs.lstatSync(name);
    if (seen.isSymbolicLink()) continue;
    if (seen.isFile()) { fs.closeSync(open(name, p, seen, "file").fd); continue; }
    if (!seen.isDirectory()) stop(`${p} is not a regular file or a folder`);
    const child = open(name, p, seen, "folder");
    process.chdir(name);
    if (!same(fs.statSync("."), child.st)) stop(`${p} was swapped after it was opened`);
    walk(p, child.st);
    process.chdir("..");
    if (!same(fs.statSync("."), here)) stop(`${at} was swapped while it was narrowed`);
    fs.closeSync(child.fd);
  }
}
let judged;
try { judged = fs.lstatSync(root); } catch (e) { stop(`the installed package ${root} does not exist (${e.code})`); }
if (judged.isSymbolicLink() || !judged.isDirectory()) stop(`the installed package ${root} is not a folder (a symbolic link, or something else)`);
const top = open(root, root, judged, "folder");
process.chdir(root);
if (!same(fs.statSync("."), top.st)) stop(`${root} was swapped after it was opened`);
walk(root, top.st);
console.log(`narrowed ${narrowed} of ${checked} files and folders in ${root}, each checked on its descriptor after the change; none is writable by group or others`);
NARROW_JS
printf '\n_'
)
install_narrow_js=${install_narrow_js%_}

install_narrow() {
  printf '\n[2/4] remove group and other write from %s (each entry opened without following a link and changed on its descriptor)\n' "$1"
  if node -e "${install_narrow_js}" "$1"; then :; else
    install_failed "$?" "[2/4] narrow the installed package $1"
  fi
}

install_main() {
  case "$#:$1" in
    0:|1:--dry-run) ;;
    1:--help|1:-h)
      printf '%s\n' 'Usage: sh install.sh [--dry-run]' 'For a piped preview: ... | sh -s -- --dry-run'
      return 0 ;;
    *) printf '%s\n' 'Usage: sh install.sh [--dry-run]' >&2; return 2 ;;
  esac

  printf '%s\n' \
    'OpenRig install plan (macOS or Linux):' \
    '  [1/4] Check node and npm on PATH; print their versions.' \
    '  [2/4] npm install -g @openrig/cli' \
    '        Installs the published CLI and dependencies into your npm global prefix, under umask 022.' \
    '        npm prefix -g locates that installation; its bin/rig is used below.' \
    "        Run node \"\$(npm root -g)/@openrig/cli/scripts/check-abi.mjs\" if present." \
    '        Check Node/SQLite explicitly even if npm skipped postinstall; report if unavailable.' \
    '        Remove group and other write from the installed package: each entry opened without following a link and changed on its descriptor;' \
    '        a linked or swapped entry, a hard-linked file or another user'"'"'s entry stops the install. Never run as root.' \
    '        A launch refuses a spec source in a folder others can change: after rig daemon start, rig doctor must pass spec_source_folders.' \
    '  [3/4] rig setup --dry-run' \
    "        Show the installed version's setup plan without applying it." \
    '  [4/4] rig setup' \
    '        Checks both Claude Code and Codex; may install missing tools.' \
    '        Checks tmux and writes its defaults. rig setup installs herdr by default;' \
    '        an unavailable herdr install is a warning.' \
    '        On macOS, an installing agent offers Ghostty; rig setup --ghostty attempts it after acceptance.' \
    'This broader setup is optional for the manual selected-provider path.' \
    'The wrapper does not log in, choose a permission policy, launch a team or open a kernel conversation.' \
    'Node advice: Node.js 22, 24 or 26 with npm; use 22 on Apple silicon.' \
    'Distribution packages can be older; check node --version.' \
    'Use the official Node installer, or the Linux route (NodeSource or nvm):' \
    'https://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md' \
    'The installed package checker owns compatibility checks: below 22 and odd majors' \
    'are rejected; later even majors warn as untested. No automatic Node or permission repair.'

  if [ "$1" = '--dry-run' ]; then
    printf '\n%s\n' 'Dry run: no commands executed or changes made.'
    return 0
  fi
  for install_tool in node npm; do
    if ! command -v "${install_tool}" >/dev/null 2>&1; then
      printf 'Missing prerequisite: %s. Install Node.js 22, 24 or 26 with npm, then retry.\nDistribution packages can be older; check node --version.\nUse the official Node installer, or the Linux route (NodeSource or nvm):\nhttps://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md\n' "${install_tool}" >&2
      install_failed 127 '[1/4] prerequisite check'
    fi
  done
  install_step 1/4 node --version
  # workspaces-ix8: never as root (a root install could narrow, or be steered to, any file on the host).
  node_uid=$(node -e 'process.stdout.write(String(typeof process.getuid === "function" ? process.getuid() : -1))')
  if [ "${node_uid}" = 0 ]; then
    printf '%s\n' 'Refusing to install as root: run this as the user who will run OpenRig (npm installs into that user'"'"'s prefix).' >&2
    install_failed 1 '[1/4] refuse to run as root'
  fi
  install_step 1/4 npm --version
  # workspaces-ix8: under a group-writable login umask (002) npm left the installed package 0775, and a launch then refuses the specs it
  # ships (spec_source_folders, startup_source_untrusted). The install runs under 022; the caller's umask is restored for setup.
  install_umask=$(umask)
  umask 022
  install_step 2/4 npm install -g @openrig/cli
  umask "${install_umask}"
  if install_prefix=$(npm prefix -g); then :; else
    install_failed "$?" '[2/4] npm prefix -g'
  fi
  install_rig="${install_prefix}/bin/rig"
  if [ ! -x "${install_rig}" ]; then
    printf 'Installed rig is not executable: %s\n' "${install_rig}" >&2
    install_failed 127 '[2/4] locate installed rig'
  fi
  PATH="${install_prefix}/bin:${PATH}"
  export PATH
  if install_modules=$(npm root -g); then :; else
    install_failed "$?" '[2/4] npm root -g'
  fi
  install_package="${install_modules}/@openrig/cli"
  install_narrow "${install_package}"
  install_checker="${install_package}/scripts/check-abi.mjs"
  if [ -f "${install_checker}" ]; then
    install_step 2/4 node "${install_checker}"
    printf '\n%s\n' 'Node/SQLite compatibility check passed.'
  else
    printf '\nNode/SQLite compatibility check SKIPPED: installed checker not found at %s\n' "${install_checker}" >&2
  fi
  install_step 3/4 "${install_rig}" setup --dry-run
  install_step 4/4 "${install_rig}" setup
  printf '\n%s\n' 'Follow the next steps printed by rig setup: start the daemon, open the OpenRig view, then tell the operator what you want to build.'
  printf '%s\n' 'Once the daemon runs, rig doctor must report spec_source_folders as pass (it reads the daemon; it has no row before then).'
}

# Setup prints policy guidance, not an input prompt. EOF keeps children from
# consuming the rest of a streamed script; no implicit answer is supplied.
install_main "$@" </dev/null
