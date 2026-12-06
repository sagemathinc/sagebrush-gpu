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
                                   ("team", os.path.join(self.shared, "team"), 0o700),
                                   ("project", os.path.join(self.shared, "project"), 0o755)):
            link = os.path.join(self.home, name)
            self.assertTrue(os.path.islink(link), name)
            self.assertEqual(os.readlink(link), target, name)
            self.assertTrue(stat.S_ISDIR(os.lstat(target).st_mode), name)
            self.assertEqual(self.mode(target), mode, name)
            self.assertEqual(os.lstat(link).st_uid, self.uid, name)
        for top in (self.local, self.shared):
            self.assertEqual(self.mode(top), 0o755)
        cache = os.path.join(self.home, ".cache")
        self.assertTrue(stat.S_ISDIR(os.lstat(cache).st_mode))
        self.assertEqual(self.mode(cache), 0o700)

    def test_a_second_start_changes_nothing_and_the_members_own_entries_are_left(self):
        self.prepare()
        os.unlink(os.path.join(self.home, "local"))
        os.mkdir(os.path.join(self.home, "local"))  # (a real directory of the member's own)
        open(os.path.join(self.home, "local", "keep"), "w").close()
        os.unlink(os.path.join(self.home, "team"))
        os.symlink("/elsewhere", os.path.join(self.home, "team"))  # (a link of their own)
        shutil.rmtree(os.path.join(self.home, ".cache"))
        open(os.path.join(self.home, ".cache"), "w").close()  # (even a file)
        self.prepare()
        self.assertTrue(os.path.isfile(os.path.join(self.home, "local", "keep")))
        self.assertEqual(os.readlink(os.path.join(self.home, "team")), "/elsewhere")
        self.assertTrue(os.path.isfile(os.path.join(self.home, ".cache")))
        self.assertEqual(os.readlink(os.path.join(self.home, "project")), os.path.join(self.shared, "project"))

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
        os.makedirs(os.path.join(self.shared, "team"), mode=0o777)
        os.chmod(os.path.join(self.shared, "team"), 0o777)
        os.chmod(self.shared, 0o777)
        self.prepare()
        self.assertEqual(self.mode(os.path.join(self.shared, "team")), 0o700)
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
        cases.append(("team target", lambda: (os.makedirs(self.shared), os.symlink(
            elsewhere, os.path.join(self.shared, "team")))))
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
        self.assertEqual(owner(os.path.join(self.shared, "team")), (self.uid, MEMBER_G))
        self.assertEqual(owner(os.path.join(self.shared, "project")), (self.uid, ROOT_G))
        self.assertEqual(owner(self.etc), (self.uid, ROOT_G))
        self.assertEqual(owner(os.path.join(self.etc, "MACHINE.md")), (self.uid, ROOT_G))
        self.assertEqual(owner(os.path.join(self.home, ".cache")), (self.uid, MEMBER_G))
        self.assertEqual(owner(os.path.join(self.home, "AGENTS.md")), (self.uid, MEMBER_G))
        self.assertEqual(lchowns, {name: (self.uid, MEMBER_G, False) for name in ("local", "team", "project", "CLAUDE.md")})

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
        for name in ("local", "team", "project"):
            os.symlink(outside, os.path.join(self.home, name))
        self.write(".cache/pip/wheel", 2 << 20)
        agents = self.write("AGENTS.md", 10 << 10)  # (the member's, saved: counted)
        os.symlink("AGENTS.md", os.path.join(self.home, "CLAUDE.md"))
        os.symlink(outside, os.path.join(self.home, "mylink"))  # (a link of the member's own: itself only)
        os.makedirs(os.path.join(self.home, "sub"))
        os.symlink(os.path.join(outside, "big"), os.path.join(self.home, "sub", "biglink"))  # (to a 4 MiB file)
        r = homeprep.walk(self.home)
        self.assertEqual(r["files"], 5)
        self.assertEqual(r["top"][0], {"path": "~/AGENTS.md", "bytes": self.blocks(agents)})
        self.assertEqual(len(r["top"]), 3)
        self.assertLess(r["bytes"], 1 << 20)

    def test_another_filesystem_below_the_home_is_not_entered(self):
        self.write("mnt/inside", 1 << 20)
        mnt = os.stat(os.path.join(self.home, "mnt"))

        class Other:
            def __init__(self, st):
                self.st_dev = st.st_dev + 1

        def fstat(fd):
            st = os.fstat(fd)
            return Other(st) if os.path.samestat(st, mnt) else st
        r = homeprep.walk(self.home, fstat=fstat)
        self.assertEqual(r["files"], 1)  # (the mount point itself, never what's below it)

    def test_a_directory_swapped_for_a_link_mid_walk_is_never_entered(self):
        # (sec2's W1: the walk runs as root; a member process that swaps a listed directory for a link to a root-only
        #  tree must not get that tree sized.  The swap happens after the top is listed, before it is descended)
        secret = os.path.join(self.tmp, "root-only")
        os.mkdir(secret)
        with open(os.path.join(secret, "big"), "wb") as f:
            f.write(b"x" * (4 << 20))
        self.write("work/f", 10)
        work = os.path.join(self.home, "work")
        swapped = []

        def clock():
            if not swapped and os.path.isdir(work) and not os.path.islink(work):
                shutil.rmtree(work)
                os.symlink(secret, work)
                swapped.append(True)
            return 0.0
        r = homeprep.walk(self.home, clock=clock)
        self.assertTrue(swapped)
        self.assertLess(r["bytes"], 1 << 20)
        self.assertEqual(r["files"], 1)  # (the link itself, as the member left it)

    def test_an_unreadable_directory_makes_the_count_partial(self):
        if os.geteuid() == 0:
            self.skipTest("root reads any directory")
        self.write("locked/f", 10)
        locked = os.path.join(self.home, "locked")
        os.chmod(locked, 0)
        self.addCleanup(os.chmod, locked, 0o700)
        r = homeprep.walk(self.home)
        self.assertIs(r["partial"], True)  # (Codex backlog at 6332a2a: its contents are missing)

    def test_a_bytes_home_and_hard_links_are_counted_like_any_other(self):
        for name in ("local", "team", "project", ".cache"):
            self.write("%s/f" % name, 4096)
        f = self.write("data/a", 4096)
        os.link(f, os.path.join(self.home, "data", "b"))  # (a second name for the same blocks)
        r = homeprep.walk(os.fsencode(self.home))
        self.assertEqual(r["files"], 3)  # (data, a and b: the unsaved names skipped for a bytes path too)
        self.assertEqual(r["bytes"], self.blocks(os.path.join(self.home, "data")) + self.blocks(f))  # (once)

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
