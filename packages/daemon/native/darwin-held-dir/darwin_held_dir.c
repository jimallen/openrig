/*
 * workspaces-xhgb1 / workspaces-rlah5: Race-free held-directory and C4 file-open
 * primitives for macOS (Darwin), compiled to ABI-stable N-API v8 binaries.
 *
 * Security invariants (verify-sec review conditions 1-5):
 *   1. Explicit root-fd proof on EVERY operation, including rel="" and openFileAt:
 *      open(rootReal, O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC), verify allowed
 *      local filesystem via fstatfs(apfs|hfs|exfat), verify fcntl(rootfd, F_GETPATH)
 *      === rootReal (catches root-ancestor swaps before walking any component).
 *   2. Component-wise openat(cur, comp, O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
 *      after single-component validation (no "", ".", "..", "/", NUL). On Darwin,
 *      O_DIRECTORY|O_NOFOLLOW on a symlink returns ENOTDIR (errno 20); both ENOTDIR
 *      and ELOOP map cleanly to absent (null) without ever following a link.
 *   3. Final fcntl(dirfd, F_GETPATH) exact byte equality against expectedDirAbs
 *      (strict fail-closed on case/normalization mismatch or directory/ancestor move),
 *      plus fstatfs allowlist check on every stepped descriptor so crossing a mount
 *      point onto an unmeasured filesystem (smbfs, nfs, fuse, etc.) fails closed.
 *   4. Every directory operation (fdopendir+readdir, fstatat(AT_SYMLINK_NOFOLLOW),
 *      readlinkat) runs exclusively against the held dirfd and closes ALL directory
 *      descriptors inside C before returning to JS (fdopendir takes ownership of
 *      dirfd; closedir closes it without double-closing).
 *   5. listDir stops immediately inside C at maxEntries + 1 entries (budget_exceeded)
 *      without allocating excess entries in JS.
 *   6. openFileAt opens the leaf via openat(dirfd, name, O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC),
 *      verifies S_ISREG + allowed fstype + fcntl(fd, F_GETPATH) === expectedFileAbs,
 *      closes dirfd, and returns { fd, size }.
 */
#define NAPI_VERSION 8
#include <node_api.h>

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/stat.h>
#include <unistd.h>

static void throw_msg(napi_env env, const char *msg) {
  napi_throw_error(env, NULL, msg);
}

static void throw_errno(napi_env env, const char *prefix, int err) {
  char buf[512];
  const char *code = "EIO";
  if (err == ENOENT) code = "ENOENT";
  else if (err == ENOTDIR) code = "ENOTDIR";
  else if (err == ELOOP) code = "ELOOP";
  else if (err == EACCES) code = "EACCES";
  else if (err == EPERM) code = "EPERM";
  else if (err == EINVAL) code = "EINVAL";
  else if (err == ENAMETOOLONG) code = "ENAMETOOLONG";
  else if (err == ENOTSUP) code = "ENOTSUP";
  snprintf(buf, sizeof(buf), "%s: %s", prefix, strerror(err));
  napi_throw_error(env, code, buf);
}

static bool get_utf8_string(napi_env env, napi_value val, char *buf, size_t cap, size_t *out_len) {
  napi_valuetype t;
  if (napi_typeof(env, val, &t) != napi_ok || t != napi_string) return false;
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) return false;
  if (len + 1 > cap) return false;
  if (napi_get_value_string_utf8(env, val, buf, cap, &len) != napi_ok) return false;
  if (strlen(buf) != len) return false;
  if (out_len) *out_len = len;
  return true;
}

static bool is_valid_single_component(const char *s, size_t len) {
  if (len == 0) return false;
  if (strcmp(s, ".") == 0 || strcmp(s, "..") == 0) return false;
  if (memchr(s, '/', len) != NULL) return false;
  if (memchr(s, '\0', len) != NULL) return false;
  return true;
}

static bool is_absent_errno(int err) {
  return err == ENOENT || err == ENOTDIR || err == ELOOP;
}

/*
 * Empirically measured Darwin filesystems (workspaces-xhgb1 Condition 5):
 * APFS, HFS+, and ExFAT were each measured on stu for openat(O_DIRECTORY|O_NOFOLLOW)
 * -> ENOTDIR on symlinks, F_GETPATH exact match + rename detection, d_type, fstatat,
 * and readlinkat. Any unmeasured filesystem (smbfs, nfs, fuse, etc.) is refused fail-closed.
 */
static bool verify_allowed_fstype(napi_env env, int fd) {
  struct statfs sfs;
  if (fstatfs(fd, &sfs) != 0) {
    throw_errno(env, "held_directory_unsupported", errno);
    return false;
  }
  if (strcmp(sfs.f_fstypename, "apfs") == 0 ||
      strcmp(sfs.f_fstypename, "hfs") == 0 ||
      strcmp(sfs.f_fstypename, "exfat") == 0) {
    return true;
  }
  char msg[256];
  snprintf(
    msg,
    sizeof(msg),
    "held_directory_unsupported: filesystem %s is not in the measured macOS set (apfs, hfs, exfat)",
    sfs.f_fstypename
  );
  throw_msg(env, msg);
  return false;
}

static bool prove_fd_path(napi_env env, int fd, const char *expected, const char *err_prefix) {
  char got[MAXPATHLEN];
  memset(got, 0, sizeof(got));
  if (fcntl(fd, F_GETPATH, got) != 0) {
    throw_errno(env, "fd_verification_failed", errno);
    return false;
  }
  if (strcmp(got, expected) != 0) {
    char msg[MAXPATHLEN * 2 + 128];
    snprintf(msg, sizeof(msg), "%s: the path at %s changed while it was opened", err_prefix, expected);
    throw_msg(env, msg);
    return false;
  }
  return true;
}

/*
 * Walks rootReal -> relComponents[0..n-1] via openat(O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC),
 * proves rootfd via F_GETPATH === rootReal, proves every stepped descriptor is on an allowed
 * local filesystem, and proves final dirfd via F_GETPATH === expectedDirAbs.
 *
 * Returns:
 *   fd >= 0 on success (caller MUST close(fd) or pass ownership to fdopendir)
 *   -1 with *absent = true when any component is absent, non-directory, or symlink
 *   -1 with *absent = false when a JS error has already been thrown
 */
static int open_and_prove_dir(
  napi_env env,
  const char *root_real,
  napi_value comps_arr,
  char *expected_out,
  size_t expected_cap,
  bool *absent
) {
  *absent = false;
  size_t root_len = strlen(root_real);
  if (root_len == 0 || root_real[0] != '/' || root_len >= expected_cap) {
    throw_msg(env, "invalid_path: rootReal must be an absolute path");
    return -1;
  }

  bool is_arr = false;
  if (napi_is_array(env, comps_arr, &is_arr) != napi_ok || !is_arr) {
    throw_msg(env, "invalid_path: relComponents must be an array");
    return -1;
  }
  uint32_t count = 0;
  if (napi_get_array_length(env, comps_arr, &count) != napi_ok) {
    throw_msg(env, "invalid_path: failed to read relComponents length");
    return -1;
  }

  size_t pos = root_len;
  while (pos > 1 && root_real[pos - 1] == '/') pos--;
  memcpy(expected_out, root_real, pos);
  expected_out[pos] = '\0';

  int cur = open(expected_out, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (cur < 0) {
    int err = errno;
    if (is_absent_errno(err)) { *absent = true; return -1; }
    throw_errno(env, "open_root_failed", err);
    return -1;
  }

  /* Condition 1: explicit root-fd proof on EVERY op, including rel="" and openFileAt. */
  if (!verify_allowed_fstype(env, cur) || !prove_fd_path(env, cur, expected_out, "directory_moved")) {
    close(cur);
    return -1;
  }

  for (uint32_t i = 0; i < count; i++) {
    napi_value elem;
    if (napi_get_element(env, comps_arr, i, &elem) != napi_ok) {
      close(cur);
      throw_msg(env, "invalid_path: failed to read component");
      return -1;
    }
    char comp[NAME_MAX + 1];
    size_t clen = 0;
    if (!get_utf8_string(env, elem, comp, sizeof(comp), &clen) || !is_valid_single_component(comp, clen)) {
      close(cur);
      throw_msg(env, "invalid_path: invalid path component");
      return -1;
    }
    if (pos + 1 + clen >= expected_cap) {
      close(cur);
      throw_msg(env, "invalid_path: path exceeds MAXPATHLEN");
      return -1;
    }
    int next = openat(cur, comp, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int err = errno;
    close(cur);
    if (next < 0) {
      if (is_absent_errno(err)) { *absent = true; return -1; }
      throw_errno(env, "openat_failed", err);
      return -1;
    }
    cur = next;
    if (pos > 1) expected_out[pos++] = '/';
    memcpy(expected_out + pos, comp, clen);
    pos += clen;
    expected_out[pos] = '\0';

    if (!verify_allowed_fstype(env, cur)) {
      close(cur);
      return -1;
    }
  }

  /* Final F_GETPATH proof on the target held directory descriptor when count > 0 (root already proved above). */
  if (count > 0 && !prove_fd_path(env, cur, expected_out, "directory_moved")) {
    close(cur);
    return -1;
  }

  return cur;
}

static bool invoke_optional_hook(napi_env env, napi_value hook) {
  if (!hook) return true;
  napi_valuetype t;
  if (napi_typeof(env, hook, &t) != napi_ok || t != napi_function) return true;
  napi_value undef, ret;
  napi_get_undefined(env, &undef);
  return napi_call_function(env, undef, hook, 0, NULL, &ret) == napi_ok;
}

static const char *kind_from_mode(mode_t m) {
  if (S_ISLNK(m)) return "symlink";
  if (S_ISREG(m)) return "file";
  if (S_ISDIR(m)) return "dir";
  return "other";
}

static const char *kind_from_dtype(int dirfd, const char *name, uint8_t d_type) {
  switch (d_type) {
    case DT_REG: return "file";
    case DT_DIR: return "dir";
    case DT_LNK: return "symlink";
    case DT_FIFO:
    case DT_CHR:
    case DT_BLK:
    case DT_SOCK:
    case DT_WHT:
      return "other";
    default: {
      struct stat st;
      if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) == 0) {
        return kind_from_mode(st.st_mode);
      }
      return "other";
    }
  }
}

static napi_value make_entry_obj(napi_env env, const char *name, const char *kind) {
  napi_value obj, v_name, v_kind;
  napi_create_object(env, &obj);
  napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &v_name);
  napi_create_string_utf8(env, kind, NAPI_AUTO_LENGTH, &v_kind);
  napi_set_named_property(env, obj, "name", v_name);
  napi_set_named_property(env, obj, "kind", v_kind);
  return obj;
}

/* listDir(rootReal, relComponents, maxEntries, onHeldHook?) -> Array<{ name, kind }> | null */
static napi_value fn_list_dir(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 3) {
    throw_msg(env, "invalid_args: expected (rootReal, relComponents, maxEntries)");
    return NULL;
  }

  char root_real[MAXPATHLEN];
  if (!get_utf8_string(env, argv[0], root_real, sizeof(root_real), NULL)) {
    throw_msg(env, "invalid_path: rootReal must be a string");
    return NULL;
  }
  int64_t max_entries = 0;
  if (napi_get_value_int64(env, argv[2], &max_entries) != napi_ok || max_entries < 0) {
    throw_msg(env, "invalid_args: maxEntries must be a non-negative integer");
    return NULL;
  }

  char expected[MAXPATHLEN];
  bool absent = false;
  int dirfd = open_and_prove_dir(env, root_real, argv[1], expected, sizeof(expected), &absent);
  if (dirfd < 0) {
    if (absent) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    return NULL;
  }

  if (argc >= 4 && !invoke_optional_hook(env, argv[3])) {
    close(dirfd);
    return NULL;
  }

  /* fdopendir takes ownership of dirfd; closedir(dp) closes it (never double-close). */
  DIR *dp = fdopendir(dirfd);
  if (!dp) {
    int err = errno;
    close(dirfd);
    throw_errno(env, "fdopendir_failed", err);
    return NULL;
  }

  napi_value out_arr;
  napi_create_array(env, &out_arr);
  uint32_t out_idx = 0;
  bool exceeded = false;

  for (;;) {
    errno = 0;
    struct dirent *de = readdir(dp);
    if (!de) {
      if (errno != 0) {
        int err = errno;
        closedir(dp);
        throw_errno(env, "readdir_failed", err);
        return NULL;
      }
      break;
    }
    if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) continue;
    /* Stop at maxEntries + 1 inside C so large directories never allocate beyond the budget. */
    if ((int64_t)out_idx >= max_entries) {
      exceeded = true;
      break;
    }
    const char *kind = kind_from_dtype(dirfd, de->d_name, de->d_type);
    napi_set_element(env, out_arr, out_idx++, make_entry_obj(env, de->d_name, kind));
  }

  closedir(dp);
  if (exceeded) {
    throw_msg(env, "budget_exceeded: directory has more than maxEntries entries");
    return NULL;
  }
  return out_arr;
}

/* lstatAt(rootReal, parentComponents, name, onHeldHook?) -> WorkTreeStat | null */
static napi_value fn_lstat_at(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 3) {
    throw_msg(env, "invalid_args: expected (rootReal, parentComponents, name)");
    return NULL;
  }

  char root_real[MAXPATHLEN];
  if (!get_utf8_string(env, argv[0], root_real, sizeof(root_real), NULL)) {
    throw_msg(env, "invalid_path: rootReal must be a string");
    return NULL;
  }
  char name[NAME_MAX + 1];
  size_t nlen = 0;
  if (!get_utf8_string(env, argv[2], name, sizeof(name), &nlen) || !is_valid_single_component(name, nlen)) {
    throw_msg(env, "invalid_path: name must be a single path component");
    return NULL;
  }

  char expected[MAXPATHLEN];
  bool absent = false;
  int dirfd = open_and_prove_dir(env, root_real, argv[1], expected, sizeof(expected), &absent);
  if (dirfd < 0) {
    if (absent) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    return NULL;
  }

  if (argc >= 4 && !invoke_optional_hook(env, argv[3])) {
    close(dirfd);
    return NULL;
  }

  struct stat st;
  int rc = fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW);
  int err = errno;
  close(dirfd);
  if (rc < 0) {
    if (err == ENOENT || err == ENOTDIR) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    throw_errno(env, "fstatat_failed", err);
    return NULL;
  }

  napi_value obj, v;
  napi_create_object(env, &obj);
  napi_create_string_utf8(env, kind_from_mode(st.st_mode), NAPI_AUTO_LENGTH, &v);
  napi_set_named_property(env, obj, "kind", v);
  napi_create_uint32(env, (uint32_t)((uint64_t)st.st_size & 0xffffffffULL), &v);
  napi_set_named_property(env, obj, "size", v);
  napi_get_boolean(env, (st.st_mode & 0100) != 0, &v);
  napi_set_named_property(env, obj, "executable", v);
  napi_create_int64(env, (int64_t)st.st_ctimespec.tv_sec, &v);
  napi_set_named_property(env, obj, "ctimeSec", v);
  napi_create_int64(env, (int64_t)st.st_ctimespec.tv_nsec, &v);
  napi_set_named_property(env, obj, "ctimeNsec", v);
  napi_create_int64(env, (int64_t)st.st_mtimespec.tv_sec, &v);
  napi_set_named_property(env, obj, "mtimeSec", v);
  napi_create_int64(env, (int64_t)st.st_mtimespec.tv_nsec, &v);
  napi_set_named_property(env, obj, "mtimeNsec", v);
  napi_create_uint32(env, (uint32_t)((uint64_t)st.st_dev & 0xffffffffULL), &v);
  napi_set_named_property(env, obj, "dev", v);
  napi_create_uint32(env, (uint32_t)((uint64_t)st.st_ino & 0xffffffffULL), &v);
  napi_set_named_property(env, obj, "ino", v);
  napi_create_uint32(env, (uint32_t)st.st_uid, &v);
  napi_set_named_property(env, obj, "uid", v);
  napi_create_uint32(env, (uint32_t)st.st_gid, &v);
  napi_set_named_property(env, obj, "gid", v);
  return obj;
}

/* readlinkAt(rootReal, parentComponents, name, onHeldHook?) -> Buffer | null */
static napi_value fn_readlink_at(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 3) {
    throw_msg(env, "invalid_args: expected (rootReal, parentComponents, name)");
    return NULL;
  }

  char root_real[MAXPATHLEN];
  if (!get_utf8_string(env, argv[0], root_real, sizeof(root_real), NULL)) {
    throw_msg(env, "invalid_path: rootReal must be a string");
    return NULL;
  }
  char name[NAME_MAX + 1];
  size_t nlen = 0;
  if (!get_utf8_string(env, argv[2], name, sizeof(name), &nlen) || !is_valid_single_component(name, nlen)) {
    throw_msg(env, "invalid_path: name must be a single path component");
    return NULL;
  }

  char expected[MAXPATHLEN];
  bool absent = false;
  int dirfd = open_and_prove_dir(env, root_real, argv[1], expected, sizeof(expected), &absent);
  if (dirfd < 0) {
    if (absent) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    return NULL;
  }

  if (argc >= 4 && !invoke_optional_hook(env, argv[3])) {
    close(dirfd);
    return NULL;
  }

  struct stat st;
  if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) < 0) {
    int err = errno;
    close(dirfd);
    if (err == ENOENT || err == ENOTDIR) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    throw_errno(env, "fstatat_failed", err);
    return NULL;
  }
  if (!S_ISLNK(st.st_mode)) {
    close(dirfd);
    napi_value null_v;
    napi_get_null(env, &null_v);
    return null_v;
  }

  char lbuf[MAXPATHLEN * 4];
  ssize_t got = readlinkat(dirfd, name, lbuf, sizeof(lbuf));
  int err = errno;
  close(dirfd);
  if (got < 0) {
    if (err == ENOENT || err == ENOTDIR || err == EINVAL) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    throw_errno(env, "readlinkat_failed", err);
    return NULL;
  }

  napi_value out_buf;
  void *data = NULL;
  napi_create_buffer_copy(env, (size_t)got, lbuf, &data, &out_buf);
  return out_buf;
}

/*
 * openFileAt(rootReal, parentComponents, name, onHeldHook?) -> { fd, size, verifiedPath } | null
 * Closes workspaces-rlah5 (macOS C4 file-open TOCTOU): walks parentComponents through held
 * O_DIRECTORY|O_NOFOLLOW fds, proves root + parent via F_GETPATH, opens leaf with
 * openat(dirfd, name, O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC), proves regular file +
 * allowed fstype + F_GETPATH(fd) === expectedFileAbs.
 */
static napi_value fn_open_file_at(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 3) {
    throw_msg(env, "invalid_args: expected (rootReal, parentComponents, name)");
    return NULL;
  }

  char root_real[MAXPATHLEN];
  if (!get_utf8_string(env, argv[0], root_real, sizeof(root_real), NULL)) {
    throw_msg(env, "invalid_path: rootReal must be a string");
    return NULL;
  }
  char name[NAME_MAX + 1];
  size_t nlen = 0;
  if (!get_utf8_string(env, argv[2], name, sizeof(name), &nlen) || !is_valid_single_component(name, nlen)) {
    throw_msg(env, "invalid_path: name must be a single path component");
    return NULL;
  }

  char expected_dir[MAXPATHLEN];
  bool absent = false;
  int dirfd = open_and_prove_dir(env, root_real, argv[1], expected_dir, sizeof(expected_dir), &absent);
  if (dirfd < 0) {
    if (absent) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    return NULL;
  }

  if (argc >= 4 && !invoke_optional_hook(env, argv[3])) {
    close(dirfd);
    return NULL;
  }

  int fd = openat(dirfd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  int err = errno;
  close(dirfd);
  if (fd < 0) {
    if (err == ENOENT || err == ENOTDIR) {
      napi_value null_v;
      napi_get_null(env, &null_v);
      return null_v;
    }
    if (err == ELOOP) {
      throw_msg(env, "symlink_denied: target file is a symbolic link");
      return NULL;
    }
    throw_errno(env, "openat_file_failed", err);
    return NULL;
  }

  struct stat st;
  if (fstat(fd, &st) != 0) {
    int ferr = errno;
    close(fd);
    throw_errno(env, "fstat_failed", ferr);
    return NULL;
  }
  if (!S_ISREG(st.st_mode)) {
    close(fd);
    throw_msg(env, "not_regular_file: target is not a regular file");
    return NULL;
  }

  if (!verify_allowed_fstype(env, fd)) {
    close(fd);
    return NULL;
  }

  char expected_file[MAXPATHLEN];
  size_t dir_len = strlen(expected_dir);
  int printed = (dir_len == 1 && expected_dir[0] == '/')
    ? snprintf(expected_file, sizeof(expected_file), "/%s", name)
    : snprintf(expected_file, sizeof(expected_file), "%s/%s", expected_dir, name);
  if (printed < 0 || (size_t)printed >= sizeof(expected_file)) {
    close(fd);
    throw_msg(env, "invalid_path: file path exceeds MAXPATHLEN");
    return NULL;
  }

  if (!prove_fd_path(env, fd, expected_file, "fd_verification_failed")) {
    close(fd);
    return NULL;
  }

  napi_value obj, v_fd, v_sz, v_path;
  napi_create_object(env, &obj);
  napi_create_int32(env, fd, &v_fd);
  napi_create_int64(env, (int64_t)st.st_size, &v_sz);
  napi_create_string_utf8(env, expected_file, NAPI_AUTO_LENGTH, &v_path);
  napi_set_named_property(env, obj, "fd", v_fd);
  napi_set_named_property(env, obj, "size", v_sz);
  napi_set_named_property(env, obj, "verifiedPath", v_path);
  return obj;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor descs[] = {
    { "listDir", 0, fn_list_dir, 0, 0, 0, napi_enumerable, 0 },
    { "lstatAt", 0, fn_lstat_at, 0, 0, 0, napi_enumerable, 0 },
    { "readlinkAt", 0, fn_readlink_at, 0, 0, 0, napi_enumerable, 0 },
    { "openFileAt", 0, fn_open_file_at, 0, 0, 0, napi_enumerable, 0 },
  };
  napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
