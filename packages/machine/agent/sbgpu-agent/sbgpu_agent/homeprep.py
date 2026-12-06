"""The member's home on a GPU machine, layout C (DESIGN.md 5.0; William approved Dec 5): the whole home is saved, except
the fast local disk ~/local, the tool caches ~/.cache, the team's ~/team and the course's ~/project.

prepare() runs as root after the member exists and before the agent host starts (it restores the home, then serves),
while no member process runs (the #330 gate; sec2's B4/P1).  It makes, each only if absent:
- the targets outside the home: /local/<member> (the member's, 0700) and /sagebrush/project (root's, 0755: read-only to
  the member) (sec2's R2);
- in the home: the links ~/local and ~/project to them (owned by the member), and ~/.cache (the member's, 0700).
  (~/team and /sagebrush/team come with control's team save: until then ~/team is an ordinary saved folder.)
The host's restore leaves entries its snapshot doesn't hold, and its save leaves these out (literal excludes), and
stores a link, never its target: so none of them is ever saved into the member's snapshot or counted in its quota.
An entry the member already has (a directory where a link would go, a link of their own) is left as it is.  Every path
is reached from an O_NOFOLLOW directory descriptor: a link where a directory must be, a home not the member's, or any
other surprise is ProvisionError("home"), and the start fails closed.

walk() is the home's size estimate for the heartbeat's `home` field (gpu1's shape; sent only once control's parser is
on DEV): read only (lstat), never following a link, never leaving the home's filesystem, skipping the layout's
unsaved entries, bounded in time and depth (past either, what was counted, marked partial)."""
import ctypes
import errno
import os
import secrets
import stat
import time

from sbgpu_agent import provision as prov

LOCAL_ROOT = "/local"
SHARED_ROOT = "/sagebrush"
# (in the home: link name -> its target's key in prepare(); the targets' owners and modes are there)
# (~/team is NOT made yet: nothing saves /sagebrush/team until control's team save (the lease) ships, so a link now
#  would lose the member's team files at stop (Codex final round at e997a95, 1).  Until then ~/team is ordinary,
#  saved with the home, and counted)
LINKS = (("local", "local"), ("project", "project"))
CACHE = ".cache"
# (the home's entries the save leaves out, so the walk does too: the links above and the caches.  ~/AGENTS.md and
#  ~/CLAUDE.md are the member's and saved like any file (@sagebrush, Dec 5): members and their agents edit them)
UNSAVED = frozenset(("local", ".cache"))  # (exactly the save's excludes: ruled Dec 6, sec2's P1)
# (the walk skips ~/project only while it is OUR link, to our target; a real one, or a link of the member's own, is saved
#  and counted: Codex final round at 07ff094, 2)
OUR_LINKS_SKIPPED = {"project": SHARED_ROOT + "/project"}
ETC_ROOT = "/etc/sagebrush"
MACHINE_DOC = "MACHINE.md"  # (the layout's own description: outside the home, rewritten at every start, never saved)
MACHINE_TEXT = """This is a rented GPU machine. It is deleted when it stops; only the saved folders come back the next time you start it.
- `~` (your home) is **saved** when the machine stops and restored when it starts again. It counts toward your storage quota.
- `~/local` is fast local disk that is **not saved**: everything there is lost when the machine stops. It has no quota. Put big downloads, datasets and caches there.
- `~/.cache` (pip, Hugging Face and other tool caches) is **not saved** either, and doesn't count toward your quota.
- `~/project` holds your instructor's course files. It is read-only.
- Coding agents' state, including their sign-in tokens (`~/.codex`, `~/.claude`), is saved with your home, encrypted, so conversations continue after a restart.
"""
NOTICE_DOC = "NOTICE"  # (/etc/sagebrush/NOTICE: this start's one-line notice for the banner, or absent)
LOCAL_RENAMED = ("Your old ~/local folder was moved to ~/%s (saved); ~/local is now fast local disk, not saved.\n")
RENAME_NOREPLACE = 1
AGENTS_DOC = "AGENTS.md"
CLAUDE_DOC = "CLAUDE.md"  # (a link to AGENTS.md)
AGENTS_TEXT = ("This is a rented GPU machine. Read /etc/sagebrush/MACHINE.md for where files go: your home is saved when "
               "the machine stops; ~/local and ~/.cache are not. This file is yours: edit it freely, and it is saved with "
               "your home.\n")
WALK_BUDGET_S = 10.0
WALK_MAX_DEPTH = 128  # (directory levels below the home held open at once; deeper is not walked, and says partial)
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


def _rename_noreplace(dir_fd, old, new, libc=None):
    """renameat2(RENAME_NOREPLACE) within dir_fd: True if renamed, False if `new` exists.  A system that can't do a
    no-replace rename fails the start (sec2: never land on an existing entry, never a plain rename)."""
    try:
        libc = libc or ctypes.CDLL(None, use_errno=True)
        renameat2 = libc.renameat2
    except (OSError, AttributeError):
        raise _fail()
    renameat2.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    if renameat2(dir_fd, os.fsencode(old), dir_fd, os.fsencode(new), RENAME_NOREPLACE) == 0:
        return True
    if ctypes.get_errno() == errno.EEXIST:
        return False
    raise _fail()


def _move_real_local(hfd, today):
    """A real ~/local directory (a home saved before layout C, or one the member made) would be dropped by the save's
    exclude at the next stop: it is renamed to ~/local.saved-<date> (or -<date>-<n>), which is saved, never onto an
    existing entry, never deleted or merged (ruled Dec 6, sec2's P2).  Returns the new name, or None if ~/local isn't a
    real directory."""
    try:
        st = os.stat("local", dir_fd=hfd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    except OSError:
        raise _fail()
    if not stat.S_ISDIR(st.st_mode):
        return None  # (a link (ours or theirs) or a file: left as it is)
    base = "local.saved-%s" % today
    names = [base] + ["%s-%d" % (base, n) for n in range(2, 1000)]
    names += ["%s-%s" % (base, secrets.token_hex(4)) for _ in range(100)]  # (never runs out: Codex final at 07ff094, 1)
    for name in names:
        if _rename_noreplace(hfd, "local", name):
            return name
    raise _fail()


def write_notice(etc_root, text, root_uid=0, root_gid=0):
    """/etc/sagebrush/NOTICE: `text` (root's, 0644) for the banner, or removed when this start has nothing to say."""
    dfd = _open_dir(etc_root.rstrip("/"), uid=root_uid)
    try:
        if text is None:
            try:
                os.unlink(NOTICE_DOC, dir_fd=dfd)
            except FileNotFoundError:
                pass
            except OSError:
                raise _fail()
            return
        tmp = ".%s.%d.tmp" % (NOTICE_DOC, os.getpid())
        try:
            os.unlink(tmp, dir_fd=dfd)
        except FileNotFoundError:
            pass
        except OSError:
            raise _fail()
        if not _write_new(dfd, tmp, text, root_uid, root_gid, 0o644):
            raise _fail()
        try:
            os.replace(tmp, NOTICE_DOC, src_dir_fd=dfd, dst_dir_fd=dfd)
        except OSError:
            try:
                os.unlink(tmp, dir_fd=dfd)
            except OSError:
                pass
            raise _fail()
    finally:
        os.close(dfd)


def prepare(member, local_root=LOCAL_ROOT, shared_root=SHARED_ROOT, etc_root=ETC_ROOT, root_uid=0, root_gid=0,
            today=lambda: time.strftime("%Y-%m-%d", time.gmtime())):
    """Layout C's directories and links for `member` (a provision.Member), as described above, and the machine's
    MACHINE.md.  Returns the member.  (The roots and root ids are parameters for tests, which can't own files as
    root.)"""
    write_machine_doc(etc_root, root_uid, root_gid)
    targets = {}
    for top, entries in ((local_root, (("local", member.name, member.uid, member.gid, 0o700),)),
                         (shared_root, (("project", "project", root_uid, root_gid, 0o755),))):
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
        moved = _move_real_local(hfd, today())
        write_notice(etc_root, LOCAL_RENAMED % moved if moved else None, root_uid, root_gid)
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


def _link_target(name, fd):
    try:
        return os.readlink(name, dir_fd=fd)
    except OSError:
        return None


def walk(home, budget_s=WALK_BUDGET_S, clock=time.monotonic, wall=time.time, lstat_at=None, max_depth=WALK_MAX_DEPTH,
         our_links=None):
    """The home's size: {"bytes", "files", "partial", "measuredAt" (ms, wall clock), "top": [{"path", "bytes"}]}.
    bytes are allocated bytes (st_blocks * 512: what the save's storage costs, a sparse file by its blocks; a hard
    link's once), files counts every entry but the home itself.  Iterative (no recursion, whatever the depth), one
    directory fd held per level: each entry is lstat'ed relative to its directory's fd, and a subdirectory is entered
    only if that lstat says it is a directory on the home's filesystem, opened O_NOFOLLOW, and the opened one is the
    one lstat'ed (a directory swapped for a link is never entered, so root's trees are never sized for the member:
    sec2's W1).  A mount is counted as itself and never listed.  The layout's unsaved top-level entries are skipped.
    Partial (the counts a lower bound) when the time budget runs out, a directory is deeper than `max_depth`, or
    anything couldn't be read.  A home that can't be opened as a directory is None."""
    lstat_at = lstat_at or (lambda name, fd: os.stat(name, dir_fd=fd, follow_symlinks=False))
    our_links = OUR_LINKS_SKIPPED if our_links is None else our_links
    deadline = clock() + budget_s
    home = os.fsdecode(home)  # (a bytes path would miss the str names of UNSAVED)
    try:
        hfd = _open_dir(home)
    except prov.ProvisionError:
        return None
    dev = os.fstat(hfd).st_dev
    total = files = 0
    sizes = {}
    partial = False
    seen = set()  # (inodes with other names already counted: a hard link's blocks once)
    frames = []  # ([fd, remaining names, top-level key or None]); one per level being walked

    def push(fd, top):
        nonlocal partial
        try:
            names = sorted(os.listdir(fd))
        except OSError:
            os.close(fd)
            partial = True  # (unreadable: its contents are missing)
            return
        if top is None:
            names = [n for n in names if n not in UNSAVED]
        frames.append([fd, names, top])
    try:
        push(hfd, None)
        while frames:
            fd, names, top = frames[-1]
            if not names:
                os.close(frames.pop()[0])
                continue
            if clock() > deadline:
                partial = True
                break
            n = names.pop(0)
            try:
                st = lstat_at(n, fd)
            except OSError:
                partial = True  # (gone since it was listed, or unreadable: the count misses it (Codex final, 3))
                continue
            if top is None and n in our_links and stat.S_ISLNK(st.st_mode):
                target = _link_target(n, fd)
                if target is None:
                    partial = True  # (gone or unreadable since its lstat: can't tell ours from theirs (Codex at 743f1c2))
                    continue
                if target == our_links[n]:
                    continue  # (our link: nothing of the member's; a real ~/project, or a link of their own, is counted)
            files += 1
            key = n if top is None else top
            counted = True
            if st.st_nlink > 1 and not stat.S_ISDIR(st.st_mode):
                counted = (st.st_dev, st.st_ino) not in seen
                seen.add((st.st_dev, st.st_ino))
            if counted:
                size = st.st_blocks * 512
                total += size
                sizes[key] = sizes.get(key, 0) + size
            if not stat.S_ISDIR(st.st_mode) or st.st_dev != dev:
                continue  # (a file, a link, or a mount: counted as itself only)
            if len(frames) >= max_depth:
                partial = True
                continue
            try:
                cfd = os.open(n, _DIR_FLAGS, dir_fd=fd)
            except OSError:
                partial = True
                continue
            cst = os.fstat(cfd)
            if (cst.st_dev, cst.st_ino) != (st.st_dev, st.st_ino):
                os.close(cfd)  # (swapped since its lstat: never entered)
                partial = True
                continue
            push(cfd, key)
        if clock() > deadline:
            partial = True  # (the last read ran past the budget)
    finally:
        for f in frames:
            os.close(f[0])
    biggest = sorted(sizes.items(), key=lambda kv: (-kv[1], kv[0]))[:TOP_N]
    return {"bytes": total, "files": files, "partial": partial, "measuredAt": int(wall() * 1000),
            "top": [{"path": _top_path(k), "bytes": v} for k, v in biggest]}
