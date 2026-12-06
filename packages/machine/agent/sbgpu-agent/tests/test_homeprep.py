"""Layout C's home on a GPU machine (homeprep.py): the local directories and links made before the host starts, and
the home's size walk.  Everything under a fresh temporary directory; the test's own uid stands in for root."""
import os
import shutil
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import homeprep  # noqa: E402
from sbgpu_agent import provision as prov  # noqa: E402


class PrepareTest(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="sbgpu-homeprep-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "home", "user")
        os.makedirs(self.home, mode=0o755)
        self.local = os.path.join(self.tmp, "local")
        self.shared = os.path.join(self.tmp, "sagebrush")
        self.etc = os.path.join(self.tmp, "etc", "sagebrush")
        os.makedirs(os.path.dirname(self.etc))
        self.uid, self.gid = os.getuid(), os.getgid()
        self.member = prov.Member("user", self.uid, self.gid, self.home)

    def prepare(self, member=None):
        return homeprep.prepare(member or self.member, local_root=self.local, shared_root=self.shared,
                                etc_root=self.etc, root_uid=self.uid, root_gid=self.gid)

    def mode(self, p):
        return stat.S_IMODE(os.lstat(p).st_mode)

    def test_a_fresh_home_gets_its_links_targets_and_cache(self):
        self.assertIs(self.prepare(), self.member)
        for name, target, mode in (("local", os.path.join(self.local, "user"), 0o700),
                                   ("project", os.path.join(self.shared, "project"), 0o755)):
            link = os.path.join(self.home, name)
            self.assertTrue(os.path.islink(link), name)
            self.assertEqual(os.readlink(link), target, name)
            self.assertTrue(stat.S_ISDIR(os.lstat(target).st_mode), name)
            self.assertEqual(self.mode(target), mode, name)
            self.assertEqual(os.lstat(link).st_uid, self.uid, name)
        for top in (self.local, self.shared):
            self.assertEqual(self.mode(top), 0o755)
        # (Codex final round at e997a95, 1: no ~/team link, and no /sagebrush/team, until control's team save exists:
        #  the member's team folder is an ordinary, saved one meanwhile)
        self.assertFalse(os.path.lexists(os.path.join(self.home, "team")))
        self.assertFalse(os.path.lexists(os.path.join(self.shared, "team")))
        cache = os.path.join(self.home, ".cache")
        self.assertTrue(stat.S_ISDIR(os.lstat(cache).st_mode))
        self.assertEqual(self.mode(cache), 0o700)

    def test_a_second_start_changes_nothing_and_the_members_own_entries_are_left(self):
        self.prepare()
        os.unlink(os.path.join(self.home, "project"))
        os.symlink("/elsewhere", os.path.join(self.home, "project"))  # (a link of their own)
        shutil.rmtree(os.path.join(self.home, ".cache"))
        open(os.path.join(self.home, ".cache"), "w").close()  # (even a file)
        self.prepare()
        self.assertEqual(os.readlink(os.path.join(self.home, "project")), "/elsewhere")
        self.assertTrue(os.path.isfile(os.path.join(self.home, ".cache")))

    def test_a_real_local_is_renamed_saved_never_onto_an_existing_entry(self):
        # (ruled Dec 6, sec2's P2: the save excludes ~/local by its literal path, so a real ~/local (a home saved
        #  before layout C) would be dropped at the next stop: it is renamed to ~/local.saved-<date>, which is saved,
        #  and the link made; never deleted, never merged, never onto an existing entry (sec2's note on #313))
        notice = os.path.join(self.etc, "NOTICE")
        os.mkdir(os.path.join(self.home, "local"))  # (a real one, with the member's work)
        os.mkdir(os.path.join(self.home, "local.saved-2026-12-06-2"))  # (an empty one already there: never replaced)
        with open(os.path.join(self.home, "local", "keep"), "w") as f:
            f.write("work")
        homeprep.prepare(self.member, local_root=self.local, shared_root=self.shared, etc_root=self.etc,
                         root_uid=self.uid, root_gid=self.gid, today=lambda: "2026-12-06")
        self.assertEqual(os.readlink(os.path.join(self.home, "local")), os.path.join(self.local, "user"))
        with open(os.path.join(self.home, "local.saved-2026-12-06", "keep")) as f:
            self.assertEqual(f.read(), "work")
        with open(notice) as f:
            self.assertEqual(f.read(), homeprep.LOCAL_RENAMED % "local.saved-2026-12-06")
        self.assertEqual(self.mode(notice), 0o644)  # (tests4 at 07ff094: the banner reads it)
        # (a second start on the same date, with a new real ~/local: both folders kept, the next free name)
        os.unlink(os.path.join(self.home, "local"))
        os.mkdir(os.path.join(self.home, "local"))
        with open(os.path.join(self.home, "local", "keep2"), "w") as f:
            f.write("more")
        homeprep.prepare(self.member, local_root=self.local, shared_root=self.shared, etc_root=self.etc,
                         root_uid=self.uid, root_gid=self.gid, today=lambda: "2026-12-06")
        self.assertTrue(os.path.isfile(os.path.join(self.home, "local.saved-2026-12-06", "keep")))
        self.assertEqual(os.listdir(os.path.join(self.home, "local.saved-2026-12-06-2")), [])  # (untouched)
        self.assertTrue(os.path.isfile(os.path.join(self.home, "local.saved-2026-12-06-3", "keep2")))
        # (a start with nothing to move says nothing)
        self.prepare()
        self.assertFalse(os.path.exists(notice))

    def test_the_rescue_names_never_run_out(self):
        # (Codex final at 07ff094, 1: every dated name up to -999 taken still renames, with a random suffix)
        os.mkdir(os.path.join(self.home, "local"))
        open(os.path.join(self.home, "local", "keep"), "w").close()
        os.mkdir(os.path.join(self.home, "local.saved-2026-12-06"))
        for n in range(2, 1000):
            os.mkdir(os.path.join(self.home, "local.saved-2026-12-06-%d" % n))
        homeprep.prepare(self.member, local_root=self.local, shared_root=self.shared, etc_root=self.etc,
                         root_uid=self.uid, root_gid=self.gid, today=lambda: "2026-12-06")
        moved = [n for n in os.listdir(self.home) if os.path.isfile(os.path.join(self.home, n, "keep"))]
        self.assertEqual(len(moved), 1)
        self.assertRegex(moved[0], r"\Alocal\.saved-2026-12-06-[0-9a-f]{8}\Z")
        self.assertTrue(os.path.islink(os.path.join(self.home, "local")))

    def test_without_a_no_replace_rename_the_start_fails_closed(self):
        os.mkdir(os.path.join(self.home, "local"))

        class NoRenameat2:
            pass
        from unittest import mock
        with mock.patch.object(homeprep.ctypes, "CDLL", lambda *a, **k: NoRenameat2()):
            with self.assertRaises(prov.ProvisionError):
                self.prepare()
        self.assertTrue(os.path.isdir(os.path.join(self.home, "local")))  # (left as it was)

    def test_machine_md_is_written_afresh_at_every_start(self):
        doc = os.path.join(self.etc, "MACHINE.md")
        self.prepare()
        with open(doc) as f:
            self.assertEqual(f.read(), homeprep.MACHINE_TEXT)
        self.assertEqual(self.mode(doc), 0o644)
        self.assertEqual(self.mode(self.etc), 0o755)
        with open(doc, "w") as f:
            f.write("stale")
        self.prepare()
        with open(doc) as f:
            self.assertEqual(f.read(), homeprep.MACHINE_TEXT)
        self.assertEqual(sorted(os.listdir(self.etc)), ["MACHINE.md"])  # (no temporary left)
        self.assertFalse(os.path.lexists(os.path.join(self.home, "AGENTS.md")))  # (never by prepare: first start only)

    def test_the_first_start_docs_never_touch_the_members_own(self):
        homeprep.first_start_docs(self.member)
        with open(os.path.join(self.home, "AGENTS.md")) as f:
            self.assertEqual(f.read(), homeprep.AGENTS_TEXT)
        self.assertEqual(self.mode(os.path.join(self.home, "AGENTS.md")), 0o644)
        self.assertEqual(os.readlink(os.path.join(self.home, "CLAUDE.md")), "AGENTS.md")
        # (sec2's row: a member- or agent-edited CLAUDE.md, even as its own file, survives unchanged)
        os.unlink(os.path.join(self.home, "CLAUDE.md"))
        with open(os.path.join(self.home, "CLAUDE.md"), "w") as f:
            f.write("my memory")
        with open(os.path.join(self.home, "AGENTS.md"), "w") as f:
            f.write("my agents")
        homeprep.first_start_docs(self.member)
        with open(os.path.join(self.home, "CLAUDE.md")) as f:
            self.assertEqual(f.read(), "my memory")
        with open(os.path.join(self.home, "AGENTS.md")) as f:
            self.assertEqual(f.read(), "my agents")

    def test_a_target_found_with_loose_modes_is_given_its_own(self):
        os.makedirs(os.path.join(self.local, "user"), mode=0o777)
        os.chmod(os.path.join(self.local, "user"), 0o777)
        os.makedirs(self.shared, mode=0o777)
        os.chmod(self.shared, 0o777)
        self.prepare()
        self.assertEqual(self.mode(os.path.join(self.local, "user")), 0o700)
        self.assertEqual(self.mode(self.shared), 0o755)

    def test_any_link_where_a_directory_must_be_fails_the_start_closed(self):
        elsewhere = os.path.join(self.tmp, "elsewhere")
        os.mkdir(elsewhere)
        cases = []

        def home_is_a_link():
            real = self.home + ".real"
            os.rename(self.home, real)
            os.symlink(real, self.home)
        cases.append(("home", home_is_a_link))
        cases.append(("local root", lambda: os.symlink(elsewhere, self.local)))
        cases.append(("member's local target", lambda: (os.makedirs(self.local), os.symlink(
            elsewhere, os.path.join(self.local, "user")))))
        cases.append(("shared root", lambda: os.symlink(elsewhere, self.shared)))
        cases.append(("project target", lambda: (os.makedirs(self.shared), os.symlink(
            elsewhere, os.path.join(self.shared, "project")))))
        cases.append(("etc dir", lambda: os.symlink(elsewhere, self.etc)))
        for label, plant in cases:
            self.tearDown_tree()
            plant()
            with self.assertRaises(prov.ProvisionError, msg=label) as caught:
                self.prepare()
            self.assertEqual(caught.exception.args, ("home",), label)
            self.assertEqual(os.listdir(elsewhere), [], label)  # (nothing made through the link)

    def tearDown_tree(self):
        for p in (self.local, self.shared, self.home, self.etc):
            if os.path.islink(p):
                os.unlink(p)
            elif os.path.isdir(p):
                shutil.rmtree(p)
        if os.path.isdir(self.home + ".real"):
            shutil.rmtree(self.home + ".real")
        os.makedirs(self.home, mode=0o755)

    def test_a_link_anywhere_above_the_home_fails_closed(self):
        # (Codex at 6332a2a, 2: O_NOFOLLOW guards only the last name; every component from "/" is opened no-follow)
        real = os.path.join(self.tmp, "realhomes")
        os.makedirs(os.path.join(real, "user"))
        os.symlink(real, os.path.join(self.tmp, "alias"))
        member = prov.Member("user", self.uid, self.gid, os.path.join(self.tmp, "alias", "user"))
        with self.assertRaises(prov.ProvisionError):
            self.prepare(member)
        with self.assertRaises(prov.ProvisionError):
            homeprep.first_start_docs(member)
        self.assertEqual(os.listdir(os.path.join(real, "user")), [])  # (nothing made through the link)
        with self.assertRaises(prov.ProvisionError):
            homeprep._open_dir("relative/path")
        for dotted in (self.home + "/.", self.home + "/../user", "/./" + self.home.lstrip("/")):  # (Codex backlog)
            with self.assertRaises(prov.ProvisionError, msg=dotted):
                homeprep._open_dir(dotted)

    def test_every_owner_is_set_exactly_and_links_are_never_followed(self):
        # (tests4 at 6332a2a, 2: distinct root and member groups make each chown visible; the link chowns must be
        #  no-follow, or as root ~/project's chown would give /sagebrush/project to the member)
        ROOT_G, MEMBER_G = 7770001, 7770002
        member = prov.Member("user", self.uid, MEMBER_G, self.home)
        fchowns, lchowns = {}, {}
        from unittest import mock

        def fchown(fd, uid, gid):
            st = os.fstat(fd)
            fchowns[(st.st_dev, st.st_ino)] = (uid, gid)

        def chown(path, uid, gid, *, dir_fd=None, follow_symlinks=True):
            lchowns[path] = (uid, gid, follow_symlinks)
        with mock.patch.object(homeprep.os, "fchown", fchown), mock.patch.object(homeprep.os, "chown", chown):
            homeprep.prepare(member, local_root=self.local, shared_root=self.shared, etc_root=self.etc,
                             root_uid=self.uid, root_gid=ROOT_G)
            homeprep.first_start_docs(member)

        def owner(p):
            st = os.lstat(p)
            return fchowns.get((st.st_dev, st.st_ino))
        self.assertEqual(owner(self.local), (self.uid, ROOT_G))
        self.assertEqual(owner(os.path.join(self.local, "user")), (self.uid, MEMBER_G))
        self.assertEqual(owner(self.shared), (self.uid, ROOT_G))
        self.assertEqual(owner(os.path.join(self.shared, "project")), (self.uid, ROOT_G))
        self.assertEqual(owner(self.etc), (self.uid, ROOT_G))
        self.assertEqual(owner(os.path.join(self.etc, "MACHINE.md")), (self.uid, ROOT_G))
        self.assertEqual(owner(os.path.join(self.home, ".cache")), (self.uid, MEMBER_G))
        self.assertEqual(owner(os.path.join(self.home, "AGENTS.md")), (self.uid, MEMBER_G))
        self.assertEqual(lchowns, {name: (self.uid, MEMBER_G, False) for name in ("local", "project", "CLAUDE.md")})

    def test_a_failed_machine_md_rename_leaves_no_temporary(self):
        os.makedirs(os.path.join(self.etc, "MACHINE.md", "x"))  # (a directory where the file goes: rename fails)
        with self.assertRaises(prov.ProvisionError):
            homeprep.write_machine_doc(self.etc, self.uid, self.gid)
        self.assertEqual(sorted(os.listdir(self.etc)), ["MACHINE.md"])

    def test_a_home_that_isnt_the_members_fails_closed(self):
        other = prov.Member("user", self.uid + 1, self.gid, self.home)
        with self.assertRaises(prov.ProvisionError):
            self.prepare(other)
        self.assertFalse(os.path.lexists(os.path.join(self.home, "local")))


class OpenDirTest(unittest.TestCase):
    def test_a_directory_not_owned_as_required_is_refused(self):
        # (the owner check alone: "/" is a real directory, but not this made-up owner's; in prepare() a non-root
        #  test would otherwise fail later, at a chown it may not make)
        other = os.stat("/").st_uid + 4242
        with self.assertRaises(prov.ProvisionError):
            homeprep._open_dir("/", uid=other)
        fd = homeprep._open_dir("/", uid=os.stat("/").st_uid)
        os.close(fd)


class WalkTest(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="sbgpu-homewalk-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "home")
        os.mkdir(self.home)

    def write(self, rel, n):
        p = os.path.join(self.home, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(b"x" * n)
        return p

    def blocks(self, p):
        return os.lstat(p).st_blocks * 512

    def test_sizes_by_allocated_blocks_with_the_biggest_three_named(self):
        sizes = {}
        for name, n in (("data", 3 << 20), ("code", 1 << 20), ("notes", 64 << 10), ("tiny", 1)):
            sizes[name] = self.blocks(self.write("%s/f" % name, n)) + self.blocks(os.path.join(self.home, name))
        r = homeprep.walk(self.home, wall=lambda: 1700000000.5)
        self.assertEqual(r["bytes"], sum(sizes.values()))
        self.assertEqual(r["files"], 8)
        self.assertIs(r["partial"], False)
        self.assertEqual(r["measuredAt"], 1700000000500)
        self.assertEqual(r["top"], [{"path": "~/data", "bytes": sizes["data"]}, {"path": "~/code", "bytes": sizes["code"]},
                                    {"path": "~/notes", "bytes": sizes["notes"]}])

    def test_the_unsaved_entries_and_links_targets_are_never_counted(self):
        outside = os.path.join(self.tmp, "outside")
        os.mkdir(outside)
        with open(os.path.join(outside, "big"), "wb") as f:
            f.write(b"x" * (4 << 20))
        for name in ("local", "project"):
            os.symlink(outside, os.path.join(self.home, name))
        self.write(".cache/pip/wheel", 2 << 20)
        agents = self.write("AGENTS.md", 10 << 10)  # (the member's, saved: counted)
        os.symlink("AGENTS.md", os.path.join(self.home, "CLAUDE.md"))
        os.symlink(outside, os.path.join(self.home, "mylink"))  # (a link of the member's own: itself only)
        os.makedirs(os.path.join(self.home, "sub"))
        os.symlink(os.path.join(outside, "big"), os.path.join(self.home, "sub", "biglink"))  # (to a 4 MiB file)
        r = homeprep.walk(self.home, our_links={"project": outside})  # (~/project as OUR link here)
        self.assertEqual(r["files"], 5)
        self.assertEqual(r["top"][0], {"path": "~/AGENTS.md", "bytes": self.blocks(agents)})
        self.assertEqual(len(r["top"]), 3)
        self.assertLess(r["bytes"], 1 << 20)

    def test_a_real_project_is_counted_and_only_our_link_skipped(self):
        # (ruled Dec 6, sec2's P1: ~/project isn't excluded; a member's real ~/project is saved, so it is counted)
        keep = self.write("project/keep", 64 << 10)
        r = homeprep.walk(self.home)
        self.assertEqual(r["files"], 2)
        self.assertEqual(r["top"][0]["path"], "~/project")
        shutil.rmtree(os.path.join(self.home, "project"))
        course = os.path.join(self.tmp, "course")
        os.symlink(course, os.path.join(self.home, "project"))
        self.assertEqual(homeprep.walk(self.home, our_links={"project": course})["files"], 0)  # (our link)
        # (Codex final at 07ff094, 2: a ~/project link of the member's OWN (another target) is theirs: counted)
        r = homeprep.walk(self.home)
        self.assertEqual(r["files"], 1)
        self.assertEqual(homeprep.OUR_LINKS_SKIPPED, {"project": "/sagebrush/project"})
        self.assertTrue(keep)

    def test_a_project_link_unreadable_after_its_lstat_makes_the_count_partial(self):
        # (Codex at 743f1c2: removed between its lstat and its readlink, or EIO: ours or theirs can't be told)
        os.symlink("/sagebrush/project", os.path.join(self.home, "project"))
        from unittest import mock

        def broken(name, *, dir_fd=None):
            raise OSError(5, "io")
        with mock.patch.object(homeprep.os, "readlink", broken):
            r = homeprep.walk(self.home)
        self.assertIs(r["partial"], True)
        self.assertEqual(r["files"], 0)
        self.assertIs(homeprep.walk(self.home)["partial"], False)  # (readable: our link, skipped, complete)

    def test_a_real_team_and_nested_unsaved_names_are_counted(self):
        # (tests4 at 07ff094: ~/team is ordinary until the team save; the unsaved names are skipped only at the top)
        self.write("team/notes", 64 << 10)
        self.write("work/.cache/x", 64 << 10)
        self.write("work/local/y", 64 << 10)
        r = homeprep.walk(self.home)
        self.assertEqual(r["files"], 7)  # (team, notes, work, .cache, x, local, y)
        self.assertEqual(sorted(t["path"] for t in r["top"]), ["~/team", "~/work"])

    def test_a_file_gone_between_listing_and_reading_makes_the_count_partial(self):
        # (Codex final at 07ff094, 3)
        self.write("only", 4096)

        def lstat_at(name, fd):
            raise FileNotFoundError(2, "gone")
        r = homeprep.walk(self.home, lstat_at=lstat_at)
        self.assertIs(r["partial"], True)
        self.assertEqual(r["files"], 0)

    def test_another_filesystem_below_the_home_is_not_entered(self):
        self.write("mnt/inside", 1 << 20)
        mnt = os.stat(os.path.join(self.home, "mnt"))
        os.chmod(os.path.join(self.home, "mnt"), 0)  # (Codex final round 4: a mount that can't even be listed)
        self.addCleanup(os.chmod, os.path.join(self.home, "mnt"), 0o700)

        class Other:
            def __init__(self, st):
                for k in ("st_mode", "st_blocks", "st_nlink", "st_ino"):
                    setattr(self, k, getattr(st, k))
                self.st_dev = st.st_dev + 1

        def lstat_at(name, fd):
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            return Other(st) if os.path.samestat(st, mnt) else st
        r = homeprep.walk(self.home, lstat_at=lstat_at)
        self.assertEqual(r["files"], 1)  # (the mount point itself, never listed)
        self.assertIs(r["partial"], False)

    def test_a_directory_swapped_for_a_link_mid_walk_is_never_entered(self):
        # (sec2's W1: the walk runs as root; a member process that swaps a listed directory for a link to a root-only
        #  tree must not get that tree sized.  The swap happens after the top is listed, before it is descended)
        secret = os.path.join(self.tmp, "root-only")
        os.mkdir(secret)
        with open(os.path.join(secret, "big"), "wb") as f:
            f.write(b"x" * (4 << 20))
        self.write("work/f", 10)
        work = os.path.join(self.home, "work")
        swapped, calls = [], []

        def clock():
            calls.append(1)
            # (the first call sets the deadline, before the home is listed; the swap comes after the listing)
            if len(calls) > 1 and not swapped and os.path.isdir(work) and not os.path.islink(work):
                shutil.rmtree(work)
                os.symlink(secret, work)
                swapped.append(True)
            return 0.0
        r = homeprep.walk(self.home, clock=clock)
        self.assertTrue(swapped)
        self.assertLess(r["bytes"], 1 << 20)
        self.assertEqual(r["files"], 1)  # (the link itself, as the member left it: listed as "work", never entered)

    def test_an_unreadable_directory_makes_the_count_partial(self):
        if os.geteuid() == 0:
            self.skipTest("root reads any directory")
        self.write("locked/f", 10)
        locked = os.path.join(self.home, "locked")
        os.chmod(locked, 0)
        self.addCleanup(os.chmod, locked, 0o700)
        r = homeprep.walk(self.home)
        self.assertIs(r["partial"], True)  # (Codex backlog at 6332a2a: its contents are missing)
        # (a directory that opens but can't be listed (EIO, say): partial too)
        os.chmod(locked, 0o700)
        target = os.stat(locked)
        real = os.listdir
        from unittest import mock

        def listdir(fd):
            if isinstance(fd, int) and os.path.samestat(os.fstat(fd), target):
                raise OSError(5, "io")
            return real(fd)
        with mock.patch.object(homeprep.os, "listdir", listdir):
            r = homeprep.walk(self.home)
        self.assertIs(r["partial"], True)

    def test_a_bytes_home_and_hard_links_are_counted_like_any_other(self):
        for name in ("local", ".cache"):
            self.write("%s/f" % name, 4096)
        f = self.write("data/a", 4096)
        os.link(f, os.path.join(self.home, "data", "b"))  # (a second name for the same blocks)
        r = homeprep.walk(os.fsencode(self.home))
        self.assertEqual(r["files"], 3)  # (data, a and b: the unsaved names skipped for a bytes path too)
        self.assertEqual(r["bytes"], self.blocks(os.path.join(self.home, "data")) + self.blocks(f))  # (once)

    def test_a_directory_swapped_between_its_lstat_and_its_open_is_never_entered(self):
        secret = os.path.join(self.tmp, "root-only")
        os.mkdir(secret)
        with open(os.path.join(secret, "big"), "wb") as f:
            f.write(b"x" * (4 << 20))
        self.write("work/f", 10)
        work = os.path.join(self.home, "work")

        def lstat_at(name, fd):
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if name == "work" and not os.path.islink(work):
                shutil.rmtree(work)
                os.symlink(secret, work)  # (after the lstat said "directory", before the open)
            return st
        r = homeprep.walk(self.home, lstat_at=lstat_at)
        self.assertLess(r["bytes"], 1 << 20)
        self.assertIs(r["partial"], True)
        # (and swapped for ANOTHER real directory: O_NOFOLLOW can't see that, the identity check against the lstat does)
        os.unlink(work)
        self.write("work/f", 10)
        other = os.path.join(self.tmp, "swap-in")  # (outside the home: only reached if the swap is entered)
        os.mkdir(other)
        with open(os.path.join(other, "big"), "wb") as f:
            f.write(b"x" * (4 << 20))

        def lstat_at2(name, fd):
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if name == "work" and os.path.isdir(other):
                shutil.rmtree(work)
                os.rename(other, work)
            return st
        r = homeprep.walk(self.home, lstat_at=lstat_at2)
        self.assertLess(r["bytes"], 1 << 20)
        self.assertIs(r["partial"], True)

    def test_a_very_deep_tree_never_overflows_and_says_partial(self):
        # (Codex final round at e997a95, 2: 1,050 nested directories; iterative, one fd per level up to the cap)
        p = self.home
        for _ in range(1050):
            p = os.path.join(p, "d")
            os.mkdir(p)

        def unwind(leaf=p):  # (removed bottom-up: rmtree recurses, and 1,050 levels overflow it on Python 3.12)
            while leaf != self.home:
                try:
                    os.rmdir(leaf)
                except FileNotFoundError:
                    pass
                leaf = os.path.dirname(leaf)
        self.addCleanup(unwind)
        r = homeprep.walk(self.home)
        self.assertIs(r["partial"], True)
        self.assertEqual(r["files"], homeprep.WALK_MAX_DEPTH)
        r = homeprep.walk(self.home, max_depth=2000)  # (and fully, when the cap allows it)
        self.assertEqual(r["files"], 1050)
        self.assertIs(r["partial"], False)

    def test_a_read_error_or_a_last_read_past_the_budget_says_partial(self):
        # (Codex final round 3: the final read crossing the budget; backlog: a metadata error)
        self.write("a", 10)
        t = [0.0]

        def clock():
            return t[0]

        def lstat_at(name, fd):
            t[0] = 11.0  # (this read takes the walk past its 10 s)
            return os.stat(name, dir_fd=fd, follow_symlinks=False)
        r = homeprep.walk(self.home, budget_s=10, clock=clock, lstat_at=lstat_at)
        self.assertIs(r["partial"], True)
        import errno

        def eio(name, fd):
            raise OSError(errno.EIO, "io")
        r = homeprep.walk(self.home, lstat_at=eio)
        self.assertIs(r["partial"], True)
        self.assertEqual(r["files"], 0)

    def test_past_its_budget_the_walk_says_partial(self):
        for i in range(20):
            self.write("d/f%d" % i, 10)
        t = [0.0]

        def clock():
            t[0] += 1.0
            return t[0]
        r = homeprep.walk(self.home, budget_s=5, clock=clock)
        self.assertIs(r["partial"], True)
        self.assertLess(r["files"], 21)

    def test_a_name_the_field_cant_carry_is_the_long_name(self):
        self.write("a" * 250 + "/f", 1 << 20)
        self.write("line\nbreak/f", 512 << 10)
        r = homeprep.walk(self.home)
        self.assertEqual([t["path"] for t in r["top"]], [homeprep.LONG_NAME, homeprep.LONG_NAME])
        self.assertEqual(homeprep._top_path("ok"), "~/ok")
        self.assertEqual(homeprep._top_path("é" * 99), "~/" + "é" * 99)  # (2 + 198 bytes: fits)
        self.assertEqual(homeprep._top_path("é" * 100), homeprep.LONG_NAME)  # (2 + 200 bytes: doesn't)
        self.assertEqual(homeprep._top_path(b"\xff\xfe"), homeprep.LONG_NAME)  # (not UTF-8)

    def test_a_home_that_isnt_there_or_isnt_a_directory_has_no_size(self):
        self.assertIsNone(homeprep.walk(os.path.join(self.tmp, "absent")))
        open(os.path.join(self.tmp, "file"), "w").close()
        self.assertIsNone(homeprep.walk(os.path.join(self.tmp, "file")))


if __name__ == "__main__":
    unittest.main()
