"""The member's home on a GPU machine, layout C (DESIGN.md 5.0; William approved Dec 5): the whole home is saved, except
the fast local disk ~/local, the tool caches ~/.cache, the team's ~/team and the course's ~/project.

prepare() runs as root after the member exists and before the agent host starts (it restores the home, then serves),
while no member process runs (the #330 gate; sec2's B4/P1).  It makes, each only if absent:
- the targets outside the home: /local/<member> (the member's, 0700), /sagebrush/team (the member's, 0700) and
  /sagebrush/project (root's, 0755: read-only to the member) (sec2's R2);
- in the home: the links ~/local, ~/team and ~/project to them (owned by the member), and ~/.cache (the member's, 0700).
The host's restore leaves entries its snapshot doesn't hold, and its save leaves these out (literal excludes), and
stores a link, never its target: so none of them is ever saved into the member's snapshot or counted in its quota.
An entry the member already has (a directory where a link would go, a link of their own) is left as it is.  Every path
is reached from an O_NOFOLLOW directory descriptor: a link where a directory must be, a home not the member's, or any
other surprise is ProvisionError("home"), and the start fails closed.

walk() is the home's size estimate for the heartbeat's `home` field (gpu1's shape; sent only once control's parser is
on DEV): read only (lstat), never following a link, never leaving the home's filesystem, skipping the layout's
unsaved entries, bounded in time (past it, what was counted, marked partial)."""
import os
import stat
import time

from sbgpu_agent import provision as prov

LOCAL_ROOT = "/local"
SHARED_ROOT = "/sagebrush"
# (in the home: link name -> its target's key in prepare(); the targets' owners and modes are there)
LINKS = (("local", "local"), ("team", "team"), ("project", "project"))
CACHE = ".cache"
# (the home's entries the save leaves out, so the walk does too: the links above and the caches.  ~/AGENTS.md and
#  ~/CLAUDE.md are the member's and saved like any file (@sagebrush, Dec 5): members and their agents edit them)
UNSAVED = frozenset(("local", "team", "project", ".cache"))
ETC_ROOT = "/etc/sagebrush"
MACHINE_DOC = "MACHINE.md"  # (the layout's own description: outside the home, rewritten at every start, never saved)
MACHINE_TEXT = """This is a rented GPU machine. It is deleted when it stops; only the saved folders come back the next time you start it.
- `~` (your home) is **saved** when the machine stops and restored when it starts again. It counts toward your storage quota.
- `~/local` is fast local disk that is **not saved**: everything there is lost when the machine stops. It has no quota. Put big downloads, datasets and caches there.
- `~/.cache` (pip, Hugging Face and other tool caches) is **not saved** either, and doesn't count toward your quota.
- `~/team` is your team's shared folder. It is saved, and your teammates see what you put there.
- `~/project` holds your instructor's course files. It is read-only.
- Coding agents' state, including their sign-in tokens (`~/.codex`, `~/.claude`), is saved with your home, encrypted, so conversations continue after a restart.
"""
AGENTS_DOC = "AGENTS.md"
CLAUDE_DOC = "CLAUDE.md"  # (a link to AGENTS.md)
AGENTS_TEXT = ("This is a rented GPU machine. Read /etc/sagebrush/MACHINE.md for where files go: your home is saved when "
               "the machine stops; ~/local and ~/.cache are not. This file is yours: edit it freely, and it is saved with "
               "your home.\n")
WALK_BUDGET_S = 10.0
TOP_N = 3
TOP_NAME_MAX = 200  # (bytes of UTF-8 in "~/" + name: gpu1's parser's bound)
LONG_NAME = "~/(long name)"
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def _fail():
    return prov.ProvisionError("home")


def _open_dir(path, uid=None, dir_fd=None):
    """`path` opened as a real directory, never through a link at ANY component (an absolute path is walked from "/"
    one name at a time, each O_NOFOLLOW: Codex at 6332a2a, 2), or one name relative to dir_fd; owned by `uid` when
    given.  Anything else fails the start."""
    if dir_fd is None:
        if not os.path.isabs(path):
            raise _fail()
        names = [n for n in path.split("/") if n]
        try:
            fd = os.open("/", _DIR_FLAGS)
        except OSError:
            raise _fail()
        for n in names:
            if n in (".", ".."):
                os.close(fd)
                raise _fail()
            try:
                nxt = os.open(n, _DIR_FLAGS, dir_fd=fd)
            except OSError:
                os.close(fd)
                raise _fail()
            os.close(fd)
            fd = nxt
    else:
        try:
            fd = os.open(path, _DIR_FLAGS, dir_fd=dir_fd)
        except OSError:
            raise _fail()
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode) or (uid is not None and st.st_uid != uid):
        os.close(fd)
        raise _fail()
    return fd


def _ensure_dir(parent_fd, name, uid, gid, mode):
    """`name` in parent_fd: made if absent; then, whether made now or found, it must be a real directory (never a link),
    and it is given exactly `uid`:`gid` and `mode` through its own O_NOFOLLOW descriptor."""
    try:
        os.mkdir(name, 0o700, dir_fd=parent_fd)
    except FileExistsError:
        pass
    except OSError:
        raise _fail()
    fd = _open_dir(name, dir_fd=parent_fd)
    try:
        os.fchown(fd, uid, gid)
        os.fchmod(fd, mode)
    except OSError:
        raise _fail()
    finally:
        os.close(fd)


def _absent(parent_fd, name):
    try:
        os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        return False
    except FileNotFoundError:
        return True
    except OSError:
        raise _fail()


def _write_new(dir_fd, name, data, uid, gid, mode):
    """`name` in dir_fd, created here (never one already there, never through a link) with `data`, `uid`:`gid` and
    `mode`.  Returns False if something is already there."""
    try:
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dir_fd)
    except FileExistsError:
        return False
    except OSError:
        raise _fail()
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data.encode("utf-8"))
            os.fchown(f.fileno(), uid, gid)
            os.fchmod(f.fileno(), mode)
    except OSError:
        try:
            os.unlink(name, dir_fd=dir_fd)
        except OSError:
            pass
        raise _fail()
    return True


def write_machine_doc(etc_root=ETC_ROOT, root_uid=0, root_gid=0):
    """/etc/sagebrush/MACHINE.md, root's and 0644, written afresh at every start (a temporary name, then renamed over
    the old one), so the machine's description of its layout is always current."""
    parent, base = os.path.split(etc_root.rstrip("/"))
    pfd = _open_dir(parent or "/")
    try:
        _ensure_dir(pfd, base, root_uid, root_gid, 0o755)
        dfd = _open_dir(base, uid=root_uid, dir_fd=pfd)
    finally:
        os.close(pfd)
    try:
        tmp = ".%s.%d.tmp" % (MACHINE_DOC, os.getpid())
        try:
            os.unlink(tmp, dir_fd=dfd)
        except FileNotFoundError:
            pass
        except OSError:
            raise _fail()
        if not _write_new(dfd, tmp, MACHINE_TEXT, root_uid, root_gid, 0o644):
            raise _fail()
        try:
            os.replace(tmp, MACHINE_DOC, src_dir_fd=dfd, dst_dir_fd=dfd)
        except OSError:
            try:
                os.unlink(tmp, dir_fd=dfd)  # (never left behind: Codex backlog at 6332a2a)
            except OSError:
                pass
            raise _fail()
    finally:
        os.close(dfd)


def first_start_docs(member):
    """The default ~/AGENTS.md (the member's, 0644) and ~/CLAUDE.md linked to it, each only if absent.  Called ONLY
    when control's own record says the member area has no snapshot (the launcher's restore point is None: sec2's
    F1), never from what the pod finds; a later start restores the member's own copy, so the two never collide."""
    hfd = _open_dir(member.home, uid=member.uid)
    try:
        _write_new(hfd, AGENTS_DOC, AGENTS_TEXT, member.uid, member.gid, 0o644)
        if _absent(hfd, CLAUDE_DOC):
            try:
                os.symlink(AGENTS_DOC, CLAUDE_DOC, dir_fd=hfd)
                os.chown(CLAUDE_DOC, member.uid, member.gid, dir_fd=hfd, follow_symlinks=False)
            except OSError:
                raise _fail()
    finally:
        os.close(hfd)


def prepare(member, local_root=LOCAL_ROOT, shared_root=SHARED_ROOT, etc_root=ETC_ROOT, root_uid=0, root_gid=0):
    """Layout C's directories and links for `member` (a provision.Member), as described above, and the machine's
    MACHINE.md.  Returns the member.  (The roots and root ids are parameters for tests, which can't own files as
    root.)"""
    write_machine_doc(etc_root, root_uid, root_gid)
    targets = {}
    for top, entries in ((local_root, (("local", member.name, member.uid, member.gid, 0o700),)),
                         (shared_root, (("team", "team", member.uid, member.gid, 0o700),
                                        ("project", "project", root_uid, root_gid, 0o755)))):
        parent, base = os.path.split(top.rstrip("/"))
        pfd = _open_dir(parent or "/")
        try:
            _ensure_dir(pfd, base, root_uid, root_gid, 0o755)
            tfd = _open_dir(base, uid=root_uid, dir_fd=pfd)
        finally:
            os.close(pfd)
        try:
            for key, name, uid, gid, mode in entries:
                _ensure_dir(tfd, name, uid, gid, mode)
                targets[key] = os.path.join(top.rstrip("/"), name)
        finally:
            os.close(tfd)
    hfd = _open_dir(member.home, uid=member.uid)
    try:
        for name, key in LINKS:
            if _absent(hfd, name):
                try:
                    os.symlink(targets[key], name, dir_fd=hfd)
                    os.chown(name, member.uid, member.gid, dir_fd=hfd, follow_symlinks=False)
                except OSError:
                    raise _fail()
        if _absent(hfd, CACHE):
            _ensure_dir(hfd, CACHE, member.uid, member.gid, 0o700)
    finally:
        os.close(hfd)
    return member


def _top_path(name):
    """A top-level entry's name as the field's path: "~/" + name, or LONG_NAME when it can't be said within gpu1's
    rules (at most TOP_NAME_MAX bytes of UTF-8, no NUL, "/" or newline)."""
    try:
        p = "~/" + os.fsdecode(name) if isinstance(name, bytes) else "~/" + name
        b = p.encode("utf-8")
    except UnicodeError:
        return LONG_NAME
    if len(b) > TOP_NAME_MAX or "\0" in p or "\n" in p or "/" in p[2:]:
        return LONG_NAME
    return p


def walk(home, budget_s=WALK_BUDGET_S, clock=time.monotonic, wall=time.time, fstat=os.fstat):
    """The home's size: {"bytes", "files", "partial", "measuredAt" (ms, wall clock), "top": [{"path", "bytes"}]}.
    bytes are allocated bytes (st_blocks * 512: what the save's storage costs, a sparse file by its blocks), files
    counts every entry but the home itself.  It descends by directory fd (os.fwalk, links never followed: a directory
    swapped for a link mid-walk is not entered, so root's trees are never sized for the member: sec2's W1), and each
    entry is lstat'ed relative to its directory's fd.  Other filesystems are not entered, the layout's unsaved
    top-level entries are skipped.  Past `budget_s` the walk stops and says partial (its counts are then a lower
    bound).  A home that isn't a directory is None."""
    deadline = clock() + budget_s
    home = os.fsdecode(home)  # (a bytes path would miss the str names of UNSAVED)
    try:
        root = os.lstat(home)
    except OSError:
        return None
    if not stat.S_ISDIR(root.st_mode):
        return None
    dev = root.st_dev
    total = files = 0
    sizes = {}
    partial = False
    seen = set()  # (inodes with other names already counted: a hard link's blocks once)
    unread = []

    def onerror(e):
        unread.append(e)  # (a directory that couldn't be read: its contents are missing, so the count is partial)
    tree = os.fwalk(home, follow_symlinks=False, onerror=onerror)
    try:
        for dirpath, dirnames, filenames, dfd in tree:
            if partial:
                break
            rel = os.path.relpath(dirpath, home)
            top = None if rel == "." else rel.split(os.sep, 1)[0]
            if fstat(dfd).st_dev != dev:  # (a mount below the home: counted as itself by its parent, never entered)
                dirnames[:] = []
                continue
            if top is None:
                dirnames[:] = [n for n in dirnames if n not in UNSAVED]
                filenames = [n for n in filenames if n not in UNSAVED]
            for n in dirnames + filenames:
                if clock() > deadline:  # (checked per entry: one huge directory is bounded too)
                    partial = True
                    break
                try:
                    st = os.stat(n, dir_fd=dfd, follow_symlinks=False)
                except OSError:
                    continue  # (gone since it was listed)
                files += 1
                if st.st_nlink > 1 and not stat.S_ISDIR(st.st_mode):
                    if (st.st_dev, st.st_ino) in seen:
                        continue
                    seen.add((st.st_dev, st.st_ino))
                size = st.st_blocks * 512
                total += size
                key = n if top is None else top
                sizes[key] = sizes.get(key, 0) + size
    except OSError:
        return None
    finally:
        tree.close()
    biggest = sorted(sizes.items(), key=lambda kv: (-kv[1], kv[0]))[:TOP_N]
    partial = partial or bool(unread)
    return {"bytes": total, "files": files, "partial": partial, "measuredAt": int(wall() * 1000),
            "top": [{"path": _top_path(k), "bytes": v} for k, v in biggest]}
