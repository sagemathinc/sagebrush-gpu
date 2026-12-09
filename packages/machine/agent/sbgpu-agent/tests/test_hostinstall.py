"""The host's install at pod boot (hostinstall.py), with a stand-in fetch and a stand-in bundle whose
scripts/user-install.sh records its argv (fleet2's real installer has its own rows in sagebrush-agent).  Everything
under a fresh temporary directory; nothing runs as root and nothing is fetched."""
import hashlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import hostinstall  # noqa: E402

STAND_IN = """#!/bin/sh
# (a stand-in user-install.sh: records its argv; exits as $HOME/mode says)
printf '%s\\n' "$@" > "$RECORD"
env > "$RECORD.env"
mode=$(cat "$MODEFILE" 2>/dev/null || echo ok)
case "$mode" in
  ok) mkdir -p "$PREFIX_OUT/bin" && : > "$PREFIX_OUT/bin/sagebrush-agent" && chmod 755 "$PREFIX_OUT/bin/sagebrush-agent"
      echo "user-install: installed"; exit 0 ;;
  nolauncher) exit 0 ;;
  dirlauncher) mkdir -p "$PREFIX_OUT/bin/sagebrush-agent"; exit 0 ;;
  stall) trap ': > "$RECORD.termed"; exit 143' TERM
         sh -c "trap '' TERM; exec sleep 300" & echo $! > "$RECORD.child"; wait; exit 0 ;;
  stallquiet) trap ': > "$RECORD.termed"; exit 143' TERM
         sh -c "trap '' TERM; exec sleep 300" >/dev/null 2>&1 & echo $! > "$RECORD.child"; wait; exit 0 ;;
  word) echo "user-install: engine_pin: the engine isn't the bundle's" >&2; exit 1 ;;
  slowfail) sleep 1; echo "user-install: node_broken: node -v failed" >&2; exit 1 ;;
  free) echo "user-install: a_word_nobody_listed: and its detail" >&2; exit 1 ;;
  other) echo "something else entirely" >&2; exit 1 ;;
esac
"""


def alive(pid):
    """`pid` running (a zombie, or gone, is not).  Gone between the open and the read is gone too: the read then
    raises ProcessLookupError (seen in CI on #575)."""
    try:
        with open("/proc/%d/stat" % pid) as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except (FileNotFoundError, ProcessLookupError):
        return False


def sha(b):
    return hashlib.sha256(b).hexdigest()


class InstallTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="sbgpu-hostinstall-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.work = os.path.join(self.tmp, "run", "sbgpu-install")
        self.prefix = os.path.join(self.tmp, "opt", "sagebrush")
        os.makedirs(os.path.dirname(self.prefix))
        self.link = os.path.join(self.tmp, "usr-local-bin", "sagebrush-agent")
        os.makedirs(os.path.dirname(self.link))
        self.record = os.path.join(self.tmp, "argv")
        self.modefile = os.path.join(self.tmp, "mode")
        # (a bundle tgz holding the stand-in installer, as the real one holds package/scripts/user-install.sh; the
        #  stand-in reads where to write from files named in its own text, since the install's env is clean)
        script = STAND_IN.replace("$RECORD", self.record).replace("$MODEFILE", self.modefile) \
            .replace("$PREFIX_OUT", self.prefix)
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as t:
            info = tarfile.TarInfo("package/scripts/user-install.sh")
            data = script.encode()
            info.size, info.mode = len(data), 0o755
            t.addfile(info, io.BytesIO(data))
        self.blobs = {"node": b"node tarball bytes", "bundle": buf.getvalue(), "engine": b"engine bytes"}
        self.pins = {k: {"url": "https://example.invalid/%s" % k, "sha256": sha(v)} for k, v in self.blobs.items()}
        self.gets = []

    def get(self, url, dest, max_bytes):
        name = url.rsplit("/", 1)[1]
        self.gets.append(name)
        b = self.blobs[name]
        if len(b) > max_bytes:
            raise ValueError("over the size cap")
        with open(dest, "wb") as f:
            f.write(b)
        return sha(b)

    def install(self, **kw):
        reports = []
        args = dict(report=reports.append, prefix=self.prefix, work_parent=self.work, link=self.link, get=self.get,
                    sleep=lambda s: None, euid=os.geteuid, free=lambda p: 1 << 40)
        args.update(kw)
        # (the real check is euid 0: these rows run as the test's user, so root is this user here)
        return self._install(args), reports

    def _install(self, args):
        euid = args.pop("euid")
        uid = euid()
        orig = hostinstall._private_dir

        def private_dir(path, _):
            return orig(path, uid)
        hostinstall._private_dir = private_dir
        try:
            return hostinstall.install(self.pins, euid=lambda: 0, **args)
        finally:
            hostinstall._private_dir = orig

    def left(self):
        return os.listdir(self.work) if os.path.isdir(self.work) else []

    def test_an_install_fetches_verifies_runs_the_bundles_installer_and_links(self):
        timings, reports = self.install()
        self.assertEqual([r["step"] for r in reports], list(hostinstall.STEPS))
        self.assertTrue(all(r["state"] == "installing" and r["error"] is None for r in reports))
        self.assertEqual(list(timings), list(hostinstall.STEPS))
        self.assertTrue(all(isinstance(v, float) for v in timings.values()))
        self.assertEqual(self.gets, ["node", "bundle", "engine"])
        with open(self.record) as f:
            argv = f.read().split("\n")[:-1]
        self.assertEqual(argv[0], "--node")
        self.assertEqual(argv[2], self.pins["node"]["sha256"])
        self.assertEqual(argv[3:6:2], ["--bundle", self.pins["bundle"]["sha256"]])
        self.assertEqual(argv[6], "--engine")
        self.assertEqual(argv[8], self.pins["engine"]["sha256"])
        self.assertEqual(argv[9:], ["--prefix", self.prefix])
        for i in (1, 4, 7):  # (each input a file inside the private work directory)
            self.assertTrue(argv[i].startswith(self.work + "/sbgpu-install-"), argv[i])
        self.assertEqual(os.readlink(self.link), os.path.join(self.prefix, "bin", "sagebrush-agent"))
        self.assertTrue(hostinstall.bundle_current(self.pins["bundle"], prefix=self.prefix))  # (the mark: Codex on #883)
        self.assertEqual(self.left(), [])  # (the work directory removed)
        st = os.lstat(self.work)
        self.assertEqual(stat.S_IMODE(st.st_mode) & 0o077, 0)

    def test_a_hash_mismatch_on_any_piece_fails_closed_before_the_installer_runs(self):
        for name, step in (("node", "fetch_node"), ("bundle", "fetch_agent"), ("engine", "fetch_engine")):
            good = self.pins[name]["sha256"]
            self.pins[name]["sha256"] = "0" * 64
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.install()
            self.pins[name]["sha256"] = good
            self.assertEqual((caught.exception.step, caught.exception.error), (step, "hash_mismatch"), name)
            self.assertEqual(caught.exception.setup(), {"state": "failed", "step": step, "error": "hash_mismatch",
                                                        "detail": None})
            self.assertFalse(os.path.exists(self.record), name)  # (nothing run)
            self.assertFalse(os.path.lexists(self.link), name)
            self.assertEqual(self.left(), [], name)

    def test_a_fetch_is_retried_under_the_same_pin_then_fails(self):
        tries = []

        def flaky(url, dest, max_bytes):
            tries.append(url)
            if len(tries) < 2:
                raise OSError("reset")
            return self.get(url, dest, max_bytes)
        self.install(get=flaky)
        self.assertEqual(tries[:2], ["https://example.invalid/node"] * 2)
        os.unlink(self.link)

        def down(url, dest, max_bytes):
            tries.append(url)
            raise OSError("down")
        tries.clear()
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install(get=down)
        self.assertEqual((caught.exception.step, caught.exception.error), ("fetch_node", "fetch_failed"))
        self.assertEqual(len(tries), hostinstall.FETCH_TRIES)
        self.assertEqual(self.left(), [])

    def test_a_cut_off_download_is_retried_and_reported_as_a_fetch_failure(self):
        # (tests4 on #299: a truncated body (OSError, or http.client's IncompleteRead) is retried under the same pin,
        # and if it never completes it is fetch_failed, never hash_mismatch)
        import http.client
        tries = []

        def cut(url, dest, max_bytes):
            tries.append(url)
            if len(tries) == 1:
                raise http.client.IncompleteRead(b"partial", 100)
            if len(tries) == 2:
                raise OSError("a body of 100 bytes where 5000 were promised")
            return self.get(url, dest, max_bytes)
        self.install(get=cut)
        self.assertEqual(tries[:3], ["https://example.invalid/node"] * 3)
        os.unlink(self.link)

        def always(url, dest, max_bytes):
            raise http.client.IncompleteRead(b"partial", 100)
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install(get=always)
        self.assertEqual((caught.exception.step, caught.exception.error), ("fetch_node", "fetch_failed"))

    def test_the_installer_runs_with_a_clean_environment(self):
        # (tests4's gap on #299: nothing of the agent's environment reaches user-install.sh)
        os.environ["SBGPU_REHEARSAL_LEAK"] = "leaked"
        try:
            self.install()
        finally:
            del os.environ["SBGPU_REHEARSAL_LEAK"]
        with open(self.record + ".env") as f:
            env = dict(line.split("=", 1) for line in f.read().splitlines() if "=" in line)
        self.assertNotIn("SBGPU_REHEARSAL_LEAK", env)
        self.assertEqual(env["PATH"], "/usr/bin:/bin")
        self.assertLessEqual(set(env) - {"PWD", "SHLVL", "_", "OLDPWD"}, {"PATH", "LANG"})

    def test_the_install_parent_needs_room_too_and_an_old_link_is_replaced(self):
        # (tests4's gaps on #299: the free-space check on PREFIX's parent; the link replaced through a temp name)
        parent = os.path.dirname(self.prefix)
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install(free=lambda p: (1 << 20) if p == parent else (1 << 40))
        self.assertEqual(caught.exception.error, "no_space")
        with open(self.link, "w") as f:
            f.write("an old file where the link goes")
        self.install()
        self.assertEqual(os.readlink(self.link), os.path.join(self.prefix, "bin", "sagebrush-agent"))

    def test_an_installer_that_is_a_link_is_not_a_bundle(self):
        # (tests4's gap on #299: the bundle's user-install.sh must be a regular file, never a link)
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as t:
            info = tarfile.TarInfo("package/scripts/user-install.sh")
            info.type, info.linkname = tarfile.SYMTYPE, "/bin/true"
            t.addfile(info)
        self.blobs["bundle"] = buf.getvalue()
        self.pins["bundle"]["sha256"] = sha(self.blobs["bundle"])
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install()
        self.assertEqual(caught.exception.setup()["detail"], "not_a_bundle")

    def test_the_preflight_refuses_before_any_fetch(self):
        # (each of user-install.sh's tools, flock among them since its prefix lock: a stock image without one fails
        #  here with a clear word, never inside the installer)
        self.assertIn("flock", hostinstall.TOOLS)
        missing = [(dict(which=lambda x, t=t: None if x == t else "/usr/bin/" + x), "preflight") for t in hostinstall.TOOLS]
        for kw, error in [(dict(free=lambda p: 1 << 20), "no_space")] + missing:
            self.gets.clear()
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.install(**kw)
            self.assertEqual((caught.exception.step, caught.exception.error), ("preflight", error))
            self.assertEqual(self.gets, [])

    def test_not_root_or_an_unsafe_work_directory_is_refused(self):
        with self.assertRaises(hostinstall.InstallError) as caught:
            hostinstall.install(self.pins, prefix=self.prefix, work_parent=self.work, link=self.link, get=self.get,
                                euid=lambda: 1000 if os.geteuid() != 1000 else 1001)
        self.assertEqual((caught.exception.step, caught.exception.error), ("preflight", "preflight"))
        os.makedirs(self.work, mode=0o700)
        os.chmod(self.work, 0o770)  # (group access: never trusted)
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install()
        self.assertEqual(caught.exception.error, "preflight")
        os.chmod(self.work, 0o700)
        os.rmdir(self.work)
        os.symlink(self.tmp, self.work)  # (a link in its place)
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install()
        self.assertEqual(caught.exception.error, "preflight")
        self.assertEqual(self.gets, [])

    def test_the_installers_failure_word_is_kept_only_from_its_closed_list(self):
        for mode, detail in (("word", "engine_pin"), ("free", None), ("other", None)):
            with open(self.modefile, "w") as f:
                f.write(mode)
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.install()
            self.assertEqual(caught.exception.setup(), {"state": "failed", "step": "install", "error": "install_failed",
                                                        "detail": detail}, mode)
            self.assertFalse(os.path.lexists(self.link), mode)
            self.assertEqual(self.left(), [], mode)

    def test_an_exit_0_without_a_usable_launcher_is_a_failure_and_links_nothing(self):
        # (Codex final round at 3d2eaec, 2: an installer that exits 0 but leaves no executable launcher, or a directory
        #  in its place, is install_failed; no link is published to it)
        for mode in ("nolauncher", "dirlauncher"):
            with open(self.modefile, "w") as f:
                f.write(mode)
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.install()
            self.assertEqual((caught.exception.step, caught.exception.error), ("install", "install_failed"), mode)
            self.assertFalse(os.path.lexists(self.link), mode)
            self.assertEqual(self.left(), [], mode)

    def test_an_installer_past_its_deadline_is_termed_then_its_whole_group_killed(self):
        # (Codex final round at 3d2eaec, 3: a stalled install is TERMed (user-install.sh removes its staging), then
        #  its whole group (a stalled child that ignores TERM too) is killed: install_failed, nothing left running.
        #  "stall": the child holds the output pipes, so the leader stays unreaped; "stallquiet": the child let them go,
        #  so the leader, exiting on TERM, is reaped first and only its child keeps the group.  Only this test's own
        #  group, started in its own session, is signalled)
        import gc
        import time
        import warnings
        for mode in ("stall", "stallquiet"):
            for f in (self.record + ".termed", self.record + ".child"):
                if os.path.exists(f):
                    os.unlink(f)
            with open(self.modefile, "w") as f:
                f.write(mode)
            timeout, grace = hostinstall.INSTALL_TIMEOUT_S, hostinstall.TERM_GRACE_S
            hostinstall.INSTALL_TIMEOUT_S, hostinstall.TERM_GRACE_S = 2, 2
            fds = len(os.listdir("/proc/self/fd"))
            try:
                with warnings.catch_warnings(record=True) as seen:
                    warnings.simplefilter("always")
                    with self.assertRaises(hostinstall.InstallError) as caught:
                        self.install()
                    gc.collect()
            finally:
                hostinstall.INSTALL_TIMEOUT_S, hostinstall.TERM_GRACE_S = timeout, grace
            # (CI at a1f600f: the cut-off run's pipes were left to the GC; they are closed, no ResourceWarning)
            self.assertEqual([w for w in seen if issubclass(w.category, ResourceWarning)], [], mode)
            # (tests4 at d1af61c: the GC timing varies; the descriptors themselves are closed, while the error lives)
            self.assertEqual(len(os.listdir("/proc/self/fd")), fds, mode)
            self.assertEqual((caught.exception.step, caught.exception.error), ("install", "install_failed"), mode)
            self.assertTrue(os.path.exists(self.record + ".termed"), mode)
            with open(self.record + ".child") as f:
                child = int(f.read())
            # (tests4 at a1f600f: killpg only sends the KILL, and the orphan is reaped by init: poll a little)
            deadline = time.monotonic() + 5
            while alive(child) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertFalse(alive(child), "%s: the stalled child is still running" % mode)
            self.assertEqual(self.left(), [], mode)

    def test_a_stop_ends_the_extraction_and_the_installer_at_once(self):
        # (Codex final round at 253a1f2, 4: the bundle's extraction and its installer hear the stop, not only the
        #  downloads: a stalled installer is TERMed, its group killed, and the install ends Stopped, its work directory
        #  removed, long before its own deadline)
        import time
        seen = []

        def run(argv, env, timeout, stopping=None):
            seen.append(stopping)
            return subprocess.CompletedProcess(argv, 1, b"", b"")
        stop = lambda: True  # noqa: E731
        with self.assertRaises(hostinstall.InstallError):
            self.install(run=run, stopping=stop)
        self.assertEqual(seen, [stop])  # (the extraction's run is handed the stop)
        with open(self.modefile, "w") as f:
            f.write("stall")
        timeout, grace = hostinstall.INSTALL_TIMEOUT_S, hostinstall.TERM_GRACE_S
        hostinstall.INSTALL_TIMEOUT_S, hostinstall.TERM_GRACE_S = 5, 2  # (a deadline instead of the stop: InstallError)
        t0 = time.monotonic()
        try:
            with self.assertRaises(hostinstall.Stopped):
                self.install(stopping=lambda: time.monotonic() - t0 > 0.5)
        finally:
            hostinstall.INSTALL_TIMEOUT_S, hostinstall.TERM_GRACE_S = timeout, grace
        self.assertLess(time.monotonic() - t0, 4)  # (TERMed at once on the stop, not at the deadline)
        self.assertTrue(os.path.exists(self.record + ".termed"))
        with open(self.record + ".child") as f:
            child = int(f.read())
        deadline = time.monotonic() + 5
        while alive(child) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(alive(child))
        self.assertEqual(self.left(), [])

    def test_a_stop_after_the_extraction_runs_no_installer_and_links_nothing(self):
        # (Codex final round at 150f023, 3: the stop lands between the bundle's extraction and its installer)
        stopped = [False]

        def run(argv, env, timeout, stopping=None):
            r = hostinstall.run_group(argv, env, timeout, stopping=stopping)
            stopped[0] = stopped[0] or argv[0] == "tar"
            return r
        with self.assertRaises(hostinstall.Stopped):
            self.install(run=run, stopping=lambda: stopped[0])
        self.assertFalse(os.path.exists(self.record))  # (the installer never ran)
        self.assertFalse(os.path.lexists(self.link))
        self.assertEqual(self.left(), [])
        stopped[0] = False

        def run_then_stop(argv, env, timeout, stopping=None):  # (the stop lands as the installer exits)
            r = hostinstall.run_group(argv, env, timeout, stopping=stopping)
            stopped[0] = stopped[0] or argv[0] == "/bin/sh"
            return r
        with self.assertRaises(hostinstall.Stopped):
            self.install(run=run_then_stop, stopping=lambda: stopped[0])
        self.assertTrue(os.path.exists(self.record))
        self.assertFalse(os.path.lexists(self.link))  # (no link published after the stop)
        self.assertEqual(self.left(), [])

    def test_an_installer_that_exits_past_its_deadline_is_a_timeout(self):
        # (Codex final round at 150f023, 2: the last poll slice never runs past the deadline, so an exit 0 after it is
        #  TimeoutExpired, as before the slices)
        env = {"PATH": "/usr/bin:/bin"}
        with self.assertRaises(subprocess.TimeoutExpired):
            hostinstall.run_group(["sh", "-c", "sleep 0.32; exit 0"], env, 0.25, poll=0.2)
        self.assertEqual(hostinstall.run_group(["sh", "-c", "exit 0"], env, 5, poll=0.2).returncode, 0)

    def test_the_orphan_reaper_never_takes_the_installers_exit_status(self):
        # (Codex at edaf33d, 1: in container mode the agent is PID 1 and its reaper runs alongside; an installer that
        #  exits 1 must read as install_failed, never as 0 because the reaper took its status.  It is started through
        #  owned.Popen, so it is registered for its whole run: the reaper skips it)
        import threading
        import time
        from sbgpu_agent import owned
        with open(self.modefile, "w") as f:
            f.write("slowfail")
        before, seen, done = set(owned.OWNED), set(), threading.Event()

        def reaper():
            while not done.is_set():
                seen.update(set(owned.OWNED) - before)
                owned.reap()
                time.sleep(0.005)
        t = threading.Thread(target=reaper)
        t.start()
        try:
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.install()
        finally:
            done.set()
            t.join()
        self.assertEqual(caught.exception.setup(), {"state": "failed", "step": "install", "error": "install_failed",
                                                    "detail": "node_broken"})
        self.assertTrue(seen, "the installer was never registered as owned")
        self.assertEqual(set(owned.OWNED) - before, set())  # (released once its status was read)
        self.assertFalse(os.path.lexists(self.link))

    def test_a_preflight_filesystem_error_is_the_preflight_word(self):
        # (Codex final round at 3d2eaec, 5: a file where the work directory goes, or a refused mkdtemp, is
        #  InstallError preflight, never a raw OSError)
        os.makedirs(os.path.dirname(self.work))
        open(self.work, "w").close()
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install()
        self.assertEqual((caught.exception.step, caught.exception.error), ("preflight", "preflight"))
        os.unlink(self.work)
        from unittest import mock

        def refused(**kw):
            raise PermissionError("denied")
        with mock.patch.object(hostinstall.tempfile, "mkdtemp", refused):
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.install()
        self.assertEqual((caught.exception.step, caught.exception.error), ("preflight", "preflight"))
        self.assertEqual(self.gets, [])

    def test_an_extraction_directory_that_cant_be_made_is_install_failed(self):
        # (Codex at a1f600f, 3: ENOSPC/EDQUOT/EACCES making the extraction directory is install_failed, cleaned up)
        from unittest import mock
        import errno
        real = os.mkdir

        def mkdir(path, *a, **kw):
            if os.path.basename(path) == "x":
                raise OSError(errno.ENOSPC, "no space")
            return real(path, *a, **kw)
        with mock.patch.object(hostinstall.os, "mkdir", mkdir):
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.install()
        self.assertEqual((caught.exception.step, caught.exception.error), ("install", "install_failed"))
        self.assertEqual(self.left(), [])

    def test_a_bundle_without_the_installer_is_not_a_bundle(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as t:
            info = tarfile.TarInfo("package/README")
            info.size = 0
            t.addfile(info, io.BytesIO(b""))
        self.blobs["bundle"] = buf.getvalue()
        self.pins["bundle"]["sha256"] = sha(self.blobs["bundle"])
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.install()
        self.assertEqual(caught.exception.setup()["detail"], "not_a_bundle")

    def test_fetch_is_https_only_capped_and_never_reuses_a_file(self):
        from unittest import mock
        import urllib.request
        d = os.path.join(self.tmp, "f")
        os.mkdir(d)

        class Resp(io.BytesIO):
            headers = {}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class Opener:
            def __init__(self, body):
                self.body = body

            def open(self, url, timeout=None):
                r = Resp(self.body)
                r.headers = {"Content-Length": str(self.promised)} if self.promised is not None else {}
                return r
        Opener.promised = None
        with self.assertRaises(ValueError):
            hostinstall.fetch("http://example.invalid/x", os.path.join(d, "a"), 10)
        self.assertFalse(os.path.exists(os.path.join(d, "a")))
        handlers = []
        with mock.patch.object(urllib.request, "build_opener", lambda *h: handlers.extend(h) or Opener(b"x" * 100)):
            self.assertEqual(hostinstall.fetch("https://e.invalid/ok", os.path.join(d, "ok"), 100), sha(b"x" * 100))
            with self.assertRaises(ValueError):  # (past the cap: refused, and the partial file removed)
                hostinstall.fetch("https://e.invalid/big", os.path.join(d, "big"), 99)
            self.assertFalse(os.path.exists(os.path.join(d, "big")))
            open(os.path.join(d, "old"), "w").close()
            with self.assertRaises(OSError):  # (O_EXCL: a file already there is never reused)
                hostinstall.fetch("https://e.invalid/old", os.path.join(d, "old"), 100)
            # (tests4 on #299: a body cut short of its Content-Length is a transient OSError, its file removed, never
            #  a "complete" file with the wrong hash; a full one with its length is fine)
            Opener.promised = 5000
            with self.assertRaises(OSError):
                hostinstall.fetch("https://e.invalid/short", os.path.join(d, "short"), 10000)
            self.assertFalse(os.path.exists(os.path.join(d, "short")))
            # (Codex at a1f600f, 2: a length with trailing whitespace is still the promised length)
            Opener.promised = "5000 \t"
            with self.assertRaises(OSError):
                hostinstall.fetch("https://e.invalid/short2", os.path.join(d, "short2"), 10000)
            self.assertFalse(os.path.exists(os.path.join(d, "short2")))
            Opener.promised = 100
            self.assertEqual(hostinstall.fetch("https://e.invalid/full", os.path.join(d, "full"), 100), sha(b"x" * 100))
            # (Codex at b82343e, 2: the whole fetch is bounded, not each read: a trickle past the deadline is OSError,
            #  its file removed; a stop between chunks is Stopped)
            class Trickle(io.BytesIO):
                headers = {}

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

                def read(self, n=-1):
                    return super().read(1)
            t = [0.0]

            def clock():
                t[0] += 0.02
                return t[0]
            with mock.patch.object(urllib.request, "build_opener", lambda *h: type("O", (), {
                    "open": lambda self, url, timeout=None: Trickle(b"abcdefgh")})()):
                with self.assertRaises(OSError):
                    hostinstall.fetch("https://e.invalid/slow", os.path.join(d, "slow"), 100, timeout=0.05, clock=clock)
                self.assertFalse(os.path.exists(os.path.join(d, "slow")))
                with self.assertRaises(hostinstall.Stopped):
                    hostinstall.fetch("https://e.invalid/stop", os.path.join(d, "stop"), 100, stopping=lambda: True)
                self.assertFalse(os.path.exists(os.path.join(d, "stop")))
        # (Codex final round at 7e43e92, 1 and 2: whatever the download is blocked in, the caller's deadline and stop
        #  win on time; an abandoned worker never touches a later attempt's file)
        import threading
        import time as _time
        release = threading.Event()

        class Blocked:
            def open(self, url, timeout=None):
                release.wait(5)  # (a name lookup that hangs)
                raise OSError("lookup failed, late")
        with mock.patch.object(urllib.request, "build_opener", lambda *h: Blocked()):
            t0 = _time.monotonic()
            with self.assertRaises(OSError):
                hostinstall.fetch("https://e.invalid/dns", os.path.join(d, "dns"), 100, timeout=0.2, poll=0.02)
            self.assertLess(_time.monotonic() - t0, 2)
            self.assertFalse(os.path.exists(os.path.join(d, "dns")))
            t0 = _time.monotonic()
            with self.assertRaises(hostinstall.Stopped):
                hostinstall.fetch("https://e.invalid/dns2", os.path.join(d, "dns2"), 100, timeout=30, poll=0.02,
                                  stopping=lambda: _time.monotonic() - t0 > 0.1)
            self.assertLess(_time.monotonic() - t0, 2)
            open(os.path.join(d, "dns"), "w").close()  # (a retry now owns the name)
            release.set()
            _time.sleep(0.2)
            self.assertTrue(os.path.exists(os.path.join(d, "dns")))  # (the abandoned worker left it alone)
        # (Codex final round at 253a1f2, 1 and 2: a file already there is refused before anything starts, its bytes
        #  kept, however long the download would have blocked; and a worker abandoned before it got anywhere never
        #  makes the name afterwards, so the retry that follows succeeds)
        release2 = threading.Event()

        def slow_build(*h):
            release2.wait(5)  # (the opener's setup held)
            return Opener(b"y" * 10)
        Opener.promised = None
        with mock.patch.object(urllib.request, "build_opener", slow_build):
            with open(os.path.join(d, "keep"), "w") as f:
                f.write("keep")
            with self.assertRaises(FileExistsError):
                hostinstall.fetch("https://e.invalid/keep", os.path.join(d, "keep"), 100, timeout=0.04, poll=0.01)
            with open(os.path.join(d, "keep")) as f:
                self.assertEqual(f.read(), "keep")
            with self.assertRaises(OSError):
                hostinstall.fetch("https://e.invalid/again", os.path.join(d, "again"), 100, timeout=0.05, poll=0.01)
            self.assertFalse(os.path.exists(os.path.join(d, "again")))
            release2.set()
            _time.sleep(0.2)  # (the abandoned worker runs on, to its end)
            self.assertFalse(os.path.exists(os.path.join(d, "again")))  # (it never made the name)
            self.assertEqual(hostinstall.fetch("https://e.invalid/again", os.path.join(d, "again"), 100),
                             sha(b"y" * 10))

        class LateEOF(io.BytesIO):
            headers = {}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, n=-1):
                b = super().read(n)
                if not b:
                    _time.sleep(0.5)  # (the body is complete, but its EOF comes after the deadline)
                return b
        with mock.patch.object(urllib.request, "build_opener", lambda *h: type("O", (), {
                "open": lambda self, url, timeout=None: LateEOF(b"x" * 10)})()):
            with self.assertRaises(OSError):
                hostinstall.fetch("https://e.invalid/eof", os.path.join(d, "eof"), 100, timeout=0.2, poll=0.02)
            self.assertFalse(os.path.exists(os.path.join(d, "eof")))

        class LateEOF2(LateEOF):
            def read(self, n=-1):
                b = io.BytesIO.read(self, n)
                if not b:
                    _time.sleep(0.07)
                return b
        with mock.patch.object(urllib.request, "build_opener", lambda *h: type("O", (), {
                "open": lambda self, url, timeout=None: LateEOF2(b"x" * 10)})()):
            # (Codex final round at 253a1f2, 3: an EOF past the deadline but before the caller's next look, at the
            #  default poll, is still OSError, its file removed)
            with self.assertRaises(OSError):
                hostinstall.fetch("https://e.invalid/eof2", os.path.join(d, "eof2"), 100, timeout=0.03)
            self.assertFalse(os.path.exists(os.path.join(d, "eof2")))
        for t in threading.enumerate():  # (the abandoned workers ended, so none holds a descriptor below)
            if t is not threading.main_thread():
                t.join(5)
        # (tests4 at 150f023: a worker that can't start leaves no file and no descriptor)
        from unittest import mock as _mock
        fds = len(os.listdir("/proc/self/fd"))
        with _mock.patch.object(threading.Thread, "start", lambda self: (_ for _ in ()).throw(RuntimeError("no"))):
            with self.assertRaises(RuntimeError):
                hostinstall.fetch("https://e.invalid/nothread", os.path.join(d, "nothread"), 100)
        self.assertFalse(os.path.exists(os.path.join(d, "nothread")))
        self.assertEqual(len(os.listdir("/proc/self/fd")), fds)
        # (sec2's note on #299: no proxy from the environment steers a fetch)
        proxies = [x for x in handlers if isinstance(x, urllib.request.ProxyHandler)]
        self.assertTrue(proxies)
        self.assertTrue(all(p.proxies == {} for p in proxies))
        # (Codex final round at 3d2eaec, 4: a connection that fails never leaks its file's descriptor)
        def refused(*h):
            class Down:
                def open(self, url, timeout=None):
                    raise OSError("connection refused")
            return Down()
        import gc
        import warnings
        with mock.patch.object(urllib.request, "build_opener", refused), \
                warnings.catch_warnings(record=True) as warned:
            warnings.simplefilter("always")
            before = len(os.listdir("/proc/self/fd"))
            for i in range(20):
                with self.assertRaises(OSError):
                    hostinstall.fetch("https://e.invalid/down", os.path.join(d, "down%d" % i), 100)
            gc.collect()
            self.assertEqual(len(os.listdir("/proc/self/fd")), before)
            # (closed by the worker itself, never left to the GC)
            self.assertEqual([w for w in warned if issubclass(w.category, ResourceWarning)], [])
            self.assertEqual([x for x in os.listdir(d) if x.startswith("down")], [])
        # (Codex final round at 3d2eaec, 1: SSLKEYLOGFILE from the environment never turns on TLS key logging)
        keylog = os.path.join(self.tmp, "keylog")
        handlers.clear()
        with mock.patch.dict(os.environ, {"SSLKEYLOGFILE": keylog}), \
                mock.patch.object(urllib.request, "build_opener", lambda *h: handlers.extend(h) or Opener(b"x")):
            Opener.promised = None
            hostinstall.fetch("https://e.invalid/k", os.path.join(d, "k"), 100)
        https = [x for x in handlers if isinstance(x, urllib.request.HTTPSHandler)]
        self.assertTrue(https)
        self.assertTrue(all(x._context.keylog_filename is None for x in https))
        # (sec2's N1 at a1f600f: the hand-built context still verifies: hostname, certificate, strict X.509)
        import ssl
        for x in https:
            self.assertIs(x._context.check_hostname, True)
            self.assertEqual(x._context.verify_mode, ssl.CERT_REQUIRED)
            self.assertTrue(x._context.verify_flags & ssl.VERIFY_X509_STRICT)
        self.assertFalse(os.path.exists(keylog))
        h = hostinstall._HttpsOnly()
        with self.assertRaises(Exception):  # (a redirect away from https)
            h.redirect_request(urllib.request.Request("https://e.invalid/x"), None, 302, "Found", {}, "http://e.invalid/y")

if __name__ == "__main__":
    unittest.main()


def make_wheel(path, version="0.10.7", module_ok=True, body=b"print('kernel child')\n", script=False):
    """A minimal, valid sagebrush wheel: sagebrush/remote/fd.py (`body`, or none), its dist-info and a RECORD with
    hashes."""
    import base64
    import zipfile
    files = {"sagebrush/__init__.py": b"", "sagebrush/remote/__init__.py": b""}
    if module_ok:
        files["sagebrush/remote/fd.py"] = body
    di = "sagebrush-%s.dist-info" % version
    if script:  # (a console command, as the real wheel's `sagebrush`)
        files["sagebrush/cli.py"] = b"def main():\n    print('PINNED_BUILD')\n"
        files[di + "/entry_points.txt"] = b"[console_scripts]\nsagebrush = sagebrush.cli:main\n"
    files[di + "/METADATA"] = ("Metadata-Version: 2.1\nName: sagebrush\nVersion: %s\n" % version).encode()
    files[di + "/WHEEL"] = b"Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: false\nTag: cp310-abi3-manylinux_2_17_x86_64\n"
    rec = []
    for n, b in files.items():
        h = base64.urlsafe_b64encode(hashlib.sha256(b).digest()).rstrip(b"=").decode()
        rec.append("%s,sha256=%s,%d" % (n, h, len(b)))
    rec.append(di + "/RECORD,,")
    files[di + "/RECORD"] = ("\n".join(rec) + "\n").encode()
    with zipfile.ZipFile(path, "w") as z:
        for n, b in files.items():
            z.writestr(n, b)
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


class WheelTest(unittest.TestCase):
    """install_wheel: the pod's sagebrush wheel into a root-owned venv (sec2's S1-S4)."""
    NAME = "sagebrush-0.10.7-cp310-abi3-manylinux_2_17_x86_64.whl"

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="sbgpu-wheel-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.work = os.path.join(self.tmp, "work")
        os.mkdir(self.work, 0o700)
        self.venv = os.path.join(self.tmp, "sb-venv")
        self.src = os.path.join(self.tmp, "src.whl")
        self.sha = make_wheel(self.src)
        self.pin = {"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/" + self.NAME, "sha256": self.sha}
        self.argvs, self.kws = [], []

    def get(self, url, dest, cap):
        with open(self.src, "rb") as f, open(dest, "wb") as g:
            b = f.read()
            g.write(b)
        return hashlib.sha256(b).hexdigest()

    def run_(self, argv, env, timeout, stopping=None, **kw):
        self.argvs.append((argv, env))
        self.kws.append(dict(kw))
        kw.pop("user", None)  # (as root the import check drops to nobody; this test runs unprivileged)
        return hostinstall.run_group(argv, env, timeout, stopping=stopping, **kw)

    def go(self, **kw):
        # (a fresh work directory each time, as install() makes one per install)
        self.work = tempfile.mkdtemp(prefix="work-", dir=self.tmp)
        # (no CUDA directory unless a row gives one: the same on a host that has /usr/local/cuda)
        args = dict(get=self.get, run=self.run_, sleep=lambda s: None, venv=self.venv, cuda_lib=os.path.join(self.tmp, "no-cuda"))
        args.update(kw)
        return hostinstall.install_wheel(self.pin, self.work, **args)

    def test_the_pinned_wheel_lands_in_a_venv_its_module_importable(self):
        self.go()
        py = os.path.join(self.venv, "bin", "python")
        r = subprocess.run([py, "-c", "import sagebrush.remote.fd"], capture_output=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout, b"kernel child\n")
        self.assertFalse(os.path.exists(self.venv + ".new"))
        # (S2: the install is from that one checked file only: no deps, no index, binaries only; the env carries no token)
        pip = [a for a, _ in self.argvs if "pip" in a and "install" in a][0]
        for flag in ("--no-deps", "--no-index", "--only-binary", ":all:", "--ignore-installed"):
            self.assertIn(flag, pip)
        self.assertTrue(pip[-1].startswith(os.path.join(self.work, "wheel") + "/") and pip[-1].endswith(self.NAME))
        for _, env in self.argvs:
            self.assertEqual(set(env), {"PATH", "LANG", "PYTHONNOUSERSITE", "PIP_CONFIG_FILE"})
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.work, "wheel")).st_mode), 0o700)
        # (a second start replaces it whole)
        self.go()
        self.assertTrue(os.path.isfile(py))

    def test_a_wheel_that_isnt_the_pin_installs_nothing(self):
        self.pin["sha256"] = "00" * 32
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.go()
        self.assertEqual((caught.exception.step, caught.exception.error), ("install", "hash_mismatch"))
        self.assertFalse(os.path.exists(self.venv))
        self.assertEqual(self.argvs, [])

    def test_a_name_thats_not_this_versions_abi3_wheel_is_refused_before_fetching(self):
        fetched = []
        for url in ("https://files.pythonhosted.org/packages/ab/sagebrush-0.10.7.tar.gz",
                    "https://files.pythonhosted.org/packages/ab/" + self.NAME.replace("0.10.7", "0.10.8")):
            self.pin["url"] = url
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.go(get=lambda *a: fetched.append(a))
            self.assertEqual(caught.exception.error, "install_failed")
        self.assertEqual(fetched, [])

    def test_a_failed_install_leaves_the_previous_venv_in_place_and_no_partial_one(self):
        self.go()
        good = os.path.join(self.venv, "bin", "python")
        # (a wheel without the kernel module: pip succeeds, the module check fails)
        self.sha = make_wheel(self.src, module_ok=False)
        self.pin["sha256"] = self.sha
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.go()
        self.assertEqual(caught.exception.error, "install_failed")
        self.assertTrue(os.path.isfile(good))
        self.assertEqual(subprocess.run([good, "-c", "import sagebrush.remote.fd"], capture_output=True).returncode, 0)
        self.assertFalse(os.path.exists(self.venv + ".new"))
        # (a corrupt file with the pinned hash: pip refuses it, and still nothing replaces the venv)
        with open(self.src, "wb") as f:
            f.write(b"not a zip")
        self.pin["sha256"] = hashlib.sha256(b"not a zip").hexdigest()
        with self.assertRaises(hostinstall.InstallError):
            self.go()
        self.assertTrue(os.path.isfile(good))

    def test_the_venv_is_readable_by_the_member_whatever_the_umask(self):
        # (Codex final round at bb69072, 1: the boot's umask is 077; the member must traverse and read it, never write)
        old = os.umask(0o077)
        try:
            self.go()
        finally:
            os.umask(old)
        for root, dirs, files in os.walk(self.venv):
            for n in [root] + [os.path.join(root, f) for f in files]:
                st = os.lstat(n)
                if stat.S_ISLNK(st.st_mode):
                    continue
                m = stat.S_IMODE(st.st_mode)
                self.assertEqual(m & 0o055 if stat.S_ISDIR(st.st_mode) else m & 0o044, 0o055 if stat.S_ISDIR(st.st_mode) else 0o044, n)
                self.assertEqual(m & 0o022, 0, n)

    def test_the_pin_is_recorded_and_only_that_pin_is_ready(self):
        # (Codex final round at bb69072, 2: a start uses the venv only for the pin it was installed from)
        self.assertFalse(hostinstall.wheel_ready(self.pin, self.venv))
        self.go()
        self.assertTrue(hostinstall.wheel_ready(self.pin, self.venv))
        self.assertFalse(hostinstall.wheel_ready(dict(self.pin, sha256="00" * 32), self.venv))
        self.assertFalse(hostinstall.wheel_ready(dict(self.pin, version="0.10.8"), self.venv))
        os.unlink(os.path.join(self.venv, hostinstall.WHEEL_MARK))
        self.assertFalse(hostinstall.wheel_ready(self.pin, self.venv))

    def test_a_pip_that_installs_nothing_into_the_venv_fails(self):
        # (Codex final round at bb69072, 3: pip may call an image's same-version package satisfied and install nothing;
        #  --ignore-installed, and the module must import from the new venv, or it's install_failed)
        def no_pip(argv, env, timeout, stopping=None, **kw):
            if "pip" in argv:
                return subprocess.CompletedProcess(argv, 0, b"", b"")
            return self.run_(argv, env, timeout, stopping, **kw)
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.go(run=no_pip)
        self.assertEqual(caught.exception.error, "install_failed")
        self.assertFalse(os.path.exists(self.venv))

    def test_a_module_that_imports_from_outside_the_new_venv_fails(self):
        # (Codex final round at bb69072, 3: the image's own sagebrush, which pip left in place, is never the kernel)
        outside = os.path.join(self.tmp, "image-site")
        os.makedirs(os.path.join(outside, "sagebrush", "remote"))
        for f in ("sagebrush/__init__.py", "sagebrush/remote/__init__.py", "sagebrush/remote/fd.py"):
            open(os.path.join(outside, f), "w").close()

        def pip_elsewhere(argv, env, timeout, stopping=None, **kw):
            if "pip" in argv:
                import glob
                site = glob.glob(os.path.join(self.venv + ".new", "lib", "python*", "site-packages"))[0]
                with open(os.path.join(site, "image.pth"), "w") as f:
                    f.write(outside + "\n")
                return subprocess.CompletedProcess(argv, 0, b"", b"")
            return self.run_(argv, env, timeout, stopping, **kw)
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.go(run=pip_elsewhere)
        self.assertEqual(caught.exception.error, "install_failed")
        self.assertFalse(os.path.exists(self.venv))

    def test_a_module_that_doesnt_import_is_install_failed_and_the_old_venv_stays(self):
        # (Codex final round at bb69072, 4: the import itself, not only that the module can be found)
        self.go()
        good = dict(self.pin)
        self.sha = make_wheel(self.src, body=b"import a_missing_dependency_of_the_kernel\n")
        self.pin["sha256"] = self.sha
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.go()
        self.assertEqual(caught.exception.error, "install_failed")
        self.assertTrue(hostinstall.wheel_ready(good, self.venv))

    def test_the_import_check_has_the_kernels_cuda_library_path(self):
        # (Codex at 0b74971: a module that needs CUDA's libraries imports at install as it will in the kernel)
        lib = tempfile.mkdtemp(dir=self.tmp)
        self.sha = make_wheel(self.src, body=("import os\nif os.environ.get('LD_LIBRARY_PATH') != %r:\n"
                                              "    raise ImportError('no CUDA library path')\n" % lib).encode())
        self.pin["sha256"] = self.sha
        self.go(cuda_lib=lib)
        self.assertTrue(hostinstall.wheel_ready(self.pin, self.venv))
        # (no CUDA directory on the image: none given, as the kernel gets none)
        with self.assertRaises(hostinstall.InstallError):
            self.go(cuda_lib=os.path.join(self.tmp, "no-cuda"))

    def test_the_import_check_runs_from_root_as_nobody_from_slash(self):
        # (the wheel's own code at install: never as root; and never from a working directory it could be shadowed in)
        self.go(euid=lambda: 0)
        check = [kw for (argv, _), kw in zip(self.argvs, self.kws) if "-c" in argv]
        self.assertEqual(check, [{"user": hostinstall.NOBODY, "cwd": "/"}])
        self.argvs, self.kws = [], []
        self.go()
        self.assertEqual([kw for (argv, _), kw in zip(self.argvs, self.kws) if "-c" in argv], [{"cwd": "/"}])

    def test_a_failed_promotion_puts_the_working_venv_back(self):
        # (Codex final round at bb69072, 6: EIO on the second rename: install_failed, the working venv where it was)
        self.go()
        py = os.path.join(self.venv, "bin", "python")
        real = os.rename

        def rename(a, b):
            if a == self.venv + ".new":
                raise OSError(5, "EIO")
            return real(a, b)
        os.rename = rename
        try:
            with self.assertRaises(hostinstall.InstallError) as caught:
                self.go()
        finally:
            os.rename = real
        self.assertEqual(caught.exception.error, "install_failed")
        self.assertFalse(os.path.lexists(self.venv + ".old"))
        self.assertEqual(subprocess.run([py, "-c", "import sagebrush.remote.fd"], capture_output=True).stdout, b"kernel child\n")

    def test_the_kernel_command_runs_the_pinned_module_beside_a_members_sagebrush_py(self):
        # (Codex final round at bb69072, 7: a sagebrush.py in the working directory never shadows the package)
        from sbgpu_agent import host
        self.go()
        k = host.kernel_config(venv=self.venv, environ={}, load=lambda: {"wheel": self.pin})
        cwd = tempfile.mkdtemp(dir=self.tmp)
        with open(os.path.join(cwd, "sagebrush.py"), "w") as f:
            f.write("pass\n")
        r = subprocess.run(k["kernel_cmd"] + ["--gateway-fd", "3"], cwd=cwd, env=k["kernel_env"], capture_output=True)
        self.assertEqual((r.returncode, r.stdout), (0, b"kernel child\n"), r.stderr)

    def test_the_wheels_console_command_runs_from_the_promoted_venv(self):
        # (Codex at 86fb7b5, 2: pip writes the staging interpreter into each script; promoted, they must name the venv)
        from sbgpu_agent import host
        self.sha = make_wheel(self.src, script=True)
        self.pin["sha256"] = self.sha
        self.go()
        self.assertFalse(os.path.exists(self.venv + ".new"))
        k = host.kernel_config(venv=self.venv, environ={}, load=lambda: {"wheel": self.pin})
        r = subprocess.run(["sagebrush", "--version"], env=k["kernel_env"], capture_output=True)
        self.assertEqual((r.returncode, r.stdout), (0, b"PINNED_BUILD\n"), r.stderr)
        with open(os.path.join(self.venv, "bin", "sagebrush"), "rb") as f:
            self.assertEqual(f.readline(), b"#!" + os.path.join(self.venv, "bin", "python").encode() + b"\n")

    def test_the_images_pip_first_and_ensurepip_only_without_it(self):
        # (an image with its own pip: the venv without pip, as before, so ensurepip's setuptools never shadows the
        #  image's (Codex at 0eab0a3 on #667); an image without (ours keeps pip in its tools venv: Codex at cd68f54):
        #  the venv made again with ensurepip's pip)
        self.go()
        venvs = [a[3:] for a, _ in self.argvs if a[1:3] == ["-m", "venv"]]
        self.assertEqual(venvs, [["--system-site-packages", "--without-pip", self.venv + ".new"]])
        self.assertFalse(any(n.startswith("pip") for n in os.listdir(os.path.join(self.venv, "bin"))))
        self.argvs = []

        def no_image_pip(argv, env, timeout, stopping=None, **kw):
            if argv[1:] == ["-m", "pip", "--version"] and not os.path.exists(os.path.join(self.venv + ".new", "bin", "pip")):
                os.makedirs(os.path.join(self.venv + ".new", "partial"), exist_ok=True)
                return subprocess.CompletedProcess(argv, 1, b"", b"No module named pip")
            return self.run_(argv, env, timeout, stopping, **kw)
        self.go(run=no_image_pip)
        venvs = [a[3:] for a, _ in self.argvs if a[1:3] == ["-m", "venv"]]
        self.assertEqual(venvs, [["--system-site-packages", "--without-pip", self.venv + ".new"],
                                 ["--system-site-packages", self.venv + ".new"]])
        self.assertTrue(any(n.startswith("pip") for n in os.listdir(os.path.join(self.venv, "bin"))))
        self.assertFalse(os.path.exists(os.path.join(self.venv, "partial")))  # (the first attempt removed before the second)
        self.assertTrue(hostinstall.wheel_ready(self.pin, self.venv))

    def test_a_stop_as_the_pip_check_fails_makes_no_second_venv(self):
        # (Codex at 05055f6 on #667: the stop wins; no ensurepip venv, no pip install, no failed install)
        stopped = [False]

        def fail_and_stop(argv, env, timeout, stopping=None, **kw):
            if argv[1:] == ["-m", "pip", "--version"]:
                self.argvs.append((argv, env))
                stopped[0] = True
                return subprocess.CompletedProcess(argv, 1, b"", b"")
            return self.run_(argv, env, timeout, stopping, **kw)
        with self.assertRaises(hostinstall.Stopped):
            self.go(run=fail_and_stop, stopping=lambda: stopped[0])
        self.assertEqual([a[3:] for a, _ in self.argvs if a[1:3] == ["-m", "venv"]],
                         [["--system-site-packages", "--without-pip", self.venv + ".new"]])
        self.assertEqual([a for a, _ in self.argvs if "install" in a], [])
        self.assertFalse(os.path.exists(self.venv))

    def test_no_python3_is_install_failed(self):
        with self.assertRaises(hostinstall.InstallError) as caught:
            self.go(which=lambda name: None)
        self.assertEqual(caught.exception.error, "install_failed")


class InstallWheelWiringTest(InstallTest):
    """install(): a v3 pin's wheel is installed within the install step, after the host; a v2 pin installs none."""

    def test_the_wheel_is_installed_only_when_pinned(self):
        seen = []
        real = hostinstall.install_wheel
        hostinstall.install_wheel = lambda pin, work, **kw: seen.append((pin, kw["venv"]))
        try:
            self.install()
            self.assertEqual(seen, [])
            self.pins["wheel"] = {"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/x.whl", "sha256": "ab" * 32}
            timings, reports = self.install(venv="/somewhere/sb-venv")
            self.assertEqual(seen, [(self.pins["wheel"], "/somewhere/sb-venv")])
            self.assertEqual(reports[-1]["step"], "install")  # (no new step word: control's closed list is unchanged)
            # (tests4 on #545: a stop that lands once the host is installed and linked: no wheel, Stopped)
            seen.clear()
            stopped = [False]
            real_replace = os.replace

            def replace(a, b):
                real_replace(a, b)
                stopped[0] = stopped[0] or b == self.link
            os.replace = replace
            try:
                with self.assertRaises(hostinstall.Stopped):
                    self.install(stopping=lambda: stopped[0])
            finally:
                os.replace = real_replace
            self.assertEqual(seen, [])
        finally:
            hostinstall.install_wheel = real

    def test_with_the_host_there_only_the_wheel_is_installed(self):
        # (host=False, Codex final round at bb69072, 2: no piece fetched, no installer, no link; the wheel in the install step)
        seen, fetched = [], []
        real = hostinstall.install_wheel
        hostinstall.install_wheel = lambda pin, work, **kw: seen.append(pin)
        try:
            self.pins["wheel"] = {"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/x.whl", "sha256": "ab" * 32}
            timings, reports = self.install(host=False, get=lambda *a: fetched.append(a))
        finally:
            hostinstall.install_wheel = real
        self.assertEqual(seen, [self.pins["wheel"]])
        self.assertEqual(fetched, [])
        self.assertEqual([r["step"] for r in reports], ["preflight", "install"])
        self.assertFalse(os.path.lexists(self.link))


class BundleMarkTest(unittest.TestCase):
    """The installed host's bundle mark (Codex final round on #883): written after the link, read by boot_install."""

    def test_the_mark_names_the_bundle_and_only_that_one_is_current(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        pin = {"url": "https://x/b.tgz", "sha256": "ab" * 32}
        self.assertFalse(hostinstall.bundle_current(pin, prefix=d))  # (no mark: an image's host, an older agent's)
        hostinstall._write_bundle_mark(d, pin)
        self.assertTrue(hostinstall.bundle_current(pin, prefix=d))
        self.assertFalse(hostinstall.bundle_current(dict(pin, sha256="cd" * 32), prefix=d))
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(d, hostinstall.BUNDLE_MARK)).st_mode), 0o644)
        with open(os.path.join(d, hostinstall.BUNDLE_MARK), "w") as f:
            f.write("not json")
        self.assertFalse(hostinstall.bundle_current(pin, prefix=d))

class InstallBunWiringTest(InstallTest):
    """install(): a pinned bun is installed within the install step, after the host (and with the host already there
    too); no pin, no bun."""

    def test_bun_is_installed_only_when_pinned_in_both_paths(self):
        seen = []
        real = hostinstall.install_bun
        hostinstall.install_bun = lambda pin, work, **kw: seen.append(pin)
        try:
            self.install()
            self.assertEqual(seen, [])
            self.pins["bun"] = {"version": "1.4.5", "url": "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip", "sha256": "ab" * 32}
            timings, reports = self.install()
            self.assertEqual(seen, [self.pins["bun"]])
            self.assertEqual(reports[-1]["step"], "install")  # (no new step word)
            self.assertTrue(os.path.lexists(self.link))
            seen.clear()
            os.unlink(self.link)
            self.install(host=False, get=lambda *a: 1 / 0)
            self.assertEqual(seen, [self.pins["bun"]])
            self.assertFalse(os.path.lexists(self.link))
        finally:
            hostinstall.install_bun = real

class EnvironmentProblemTest(unittest.TestCase):
    """hostinstall.environment_problem: what the provider's stock image lacks for a GPU pod, as one fixed word."""

    def ok_run(self, argv, **kw):
        import subprocess
        if argv[1:] == ["-L"]:
            return subprocess.CompletedProcess(argv, 0, b"GPU 0: NVIDIA L4 (UUID: GPU-x)\n", b"")
        return subprocess.CompletedProcess(argv, 0, b"", b"")

    def check(self, **over):
        args = dict(run=self.ok_run, which=lambda x: "/usr/bin/" + x, devices=lambda: ["/dev/nvidia0"], version=(3, 11, 0), python="/usr/bin/python3")
        args.update(over)
        return hostinstall.environment_problem(**args)

    def test_a_good_image_passes(self):
        self.assertIsNone(self.check())

    def test_each_lack_is_its_own_word(self):
        import subprocess
        def smi(rc=0, out=b"GPU 0: x\n", exc=None):
            def run(argv, **kw):
                if argv[1:] == ["-L"]:
                    if exc:
                        raise exc
                    return subprocess.CompletedProcess(argv, rc, out, b"")
                return self.ok_run(argv)
            return run
        def venv(rc=1, exc=None):
            def run(argv, **kw):
                if argv[2:] == ["-c", hostinstall.VENV_CHECK]:
                    if exc:
                        raise exc
                    return subprocess.CompletedProcess(argv, rc, b"", b"No module named venv")
                return self.ok_run(argv)
            return run
        def torch(rc=3, exc=None):
            def run(argv, **kw):
                if argv[2:] == ["-c", hostinstall.TORCH_CHECK]:
                    self.assertEqual(argv[:3], ["/usr/bin/python3", "-I", "-c"])
                    if exc:
                        raise exc
                    return subprocess.CompletedProcess(argv, rc, b"", b"")
                return self.ok_run(argv)
            return run
        for name, over, word in [
            ("old python", {"version": (3, 9, 18)}, "python"),
            ("a tool missing", {"which": lambda x: None if x == "xz" else "/usr/bin/" + x}, "tools"),
            ("no device", {"devices": lambda: []}, "no_gpu"),
            ("no nvidia-smi", {"which": lambda x: None if x == "nvidia-smi" else "/usr/bin/" + x}, "driver"),
            ("nvidia-smi fails", {"run": smi(rc=9)}, "driver"),
            ("nvidia-smi lists no GPU", {"run": smi(out=b"No devices were found\n")}, "driver"),
            ("nvidia-smi's error naming a GPU's bus", {"run": smi(out=b"Unable to determine the device handle for GPU 0000:01:00.0: Unknown Error\n")}, "driver"),
            ("no venv module", {"run": venv()}, "tools"),
            ("the venv check can't run", {"run": venv(exc=OSError("no"))}, "tools"),
            ("nvidia-smi hangs", {"run": smi(exc=subprocess.TimeoutExpired("nvidia-smi", 30))}, "driver"),
            ("no CUDA in torch", {"run": torch(rc=3)}, "torch"),
            ("torch hangs", {"run": torch(exc=subprocess.TimeoutExpired("python3", 120))}, "torch"),
            ("python won't run", {"run": torch(exc=OSError("no"))}, "torch"),
        ]:
            self.assertEqual(self.check(**over), word, name)
            self.assertIn(word, hostinstall.PREFLIGHT_DETAILS)

    def test_each_child_is_bounded_and_torch_must_see_cuda(self):
        seen = []
        def run(argv, **kw):
            seen.append((argv[1:], kw.get("timeout"), kw.get("stdin")))
            return self.ok_run(argv)
        import subprocess
        self.assertIsNone(self.check(run=run))
        self.assertEqual(seen, [(["-I", "-c", "import venv"], 30, subprocess.DEVNULL), (["-L"], 30, subprocess.DEVNULL),
                                (["-I", "-c", "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 3)"], 120, subprocess.DEVNULL)])

    def test_children_run_through_the_agents_own_runner(self):
        # (as PID 1 the agent's reaper collects any child it doesn't own: subprocess.run's status could be lost)
        import inspect
        self.assertIs(inspect.signature(hostinstall.environment_problem).parameters["run"].default, hostinstall.owned.run)

    def test_a_preflight_detail_is_kept_only_from_the_closed_list(self):
        self.assertEqual(hostinstall.InstallError("preflight", "preflight", "torch").setup()["detail"], "torch")
        self.assertIsNone(hostinstall.InstallError("preflight", "preflight", "/etc/passwd").setup()["detail"])
        self.assertIsNone(hostinstall.InstallError("preflight", "no_space", "torch").setup()["detail"])


class BunTest(unittest.TestCase):
    """bun for the host's terminal (v0.4.3, SEC Dec 9): the pinned zip's one binary, read by our own zip reader,
    installed at bun_dir/bun only after its version is checked; each refusal leaves no bun behind."""
    VERSION = "1.4.5"

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.work = os.path.join(self.tmp, "work")
        os.mkdir(self.work, 0o700)
        self.bun_dir = os.path.join(self.tmp, "opt-bun", "bin")
        self.bun = os.path.join(self.bun_dir, "bun")

    def script(self, version=None):
        return ("#!/bin/sh\necho %s\n" % (version or self.VERSION)).encode()

    def zip_bytes(self, entries):
        """entries: [(name, data or None for a directory, mode)], stored or deflated by size."""
        import zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for name, data, mode in entries:
                i = zipfile.ZipInfo(name, (2026, 12, 9, 0, 0, 0))
                i.create_system = 3
                i.external_attr = mode << 16
                if data is None:
                    z.writestr(i, b"")
                else:
                    i.compress_type = zipfile.ZIP_DEFLATED
                    z.writestr(i, data)
        return buf.getvalue()

    def good_entries(self, data=None):
        return [("bun-linux-x64/", None, 0o40755), ("bun-linux-x64/bun", data or self.script(), 0o100755)]

    def install(self, blob, sha=None, run=None):
        def get(url, dest, cap):
            with open(dest, "wb") as f:
                f.write(blob)
            return hashlib.sha256(blob).hexdigest()
        pin = {"version": self.VERSION, "url": "https://x/bun.zip", "sha256": sha or hashlib.sha256(blob).hexdigest()}
        return hostinstall.install_bun(pin, self.work, get=get, sleep=lambda s: None, euid=lambda: os.geteuid(),
                                       bun_dir=self.bun_dir, **({"run": run} if run else {}))

    def refused(self, blob, detail=None, **kw):
        with self.assertRaises(hostinstall.InstallError) as e:
            self.install(blob, **kw)
        self.assertFalse(os.path.lexists(self.bun))
        self.assertEqual([n for n in os.listdir(self.bun_dir) if n.startswith(".bun.")] if os.path.isdir(self.bun_dir) else [], [])
        return e.exception

    def test_a_good_zip_installs_bun_after_its_version_check(self):
        seen = []
        real = hostinstall.run_group

        def run(argv, **k):
            seen.append((argv[1:], k["env"], k["cwd"], k["timeout"]))
            self.assertFalse(os.path.lexists(self.bun))  # (checked before it is renamed into place)
            return real(argv, **k)
        self.install(self.zip_bytes(self.good_entries()), run=run)
        self.assertEqual(stat.S_IMODE(os.stat(self.bun).st_mode), 0o755)
        self.assertEqual(seen, [(["--version"], {}, "/", hostinstall.BUN_CHECK_TIMEOUT_S)])
        # (the directory entry after the file, too)
        os.unlink(self.bun)
        self.install(self.zip_bytes(self.good_entries()[::-1]))
        self.assertTrue(os.path.isfile(self.bun))

    def test_the_directories_made_are_0755_whatever_the_umask(self):
        # (tests4 on #881: under umask 002 (Ubuntu's default user umask; a root shell can have it too) makedirs made
        #  the parent 0775 and the writable check then refused a good install; under a restrictive umask (077) a
        #  plain mkdir makes 0700, which nobody can enter: the version check as nobody, and the host, would fail)
        for mask in (0o002, 0o077):
            shutil.rmtree(os.path.dirname(self.bun_dir), True)
            old = os.umask(mask)
            try:
                self.install(self.zip_bytes(self.good_entries()))
            finally:
                os.umask(old)
            self.assertTrue(os.path.isfile(self.bun), oct(mask))
            for d in (os.path.dirname(self.bun_dir), self.bun_dir):
                self.assertEqual(stat.S_IMODE(os.stat(d).st_mode), 0o755, (oct(mask), d))

    def test_a_wrong_sha_is_refused_before_the_zip_is_read(self):
        e = self.refused(self.zip_bytes(self.good_entries()), sha="0" * 64)
        self.assertEqual(e.error, "hash_mismatch")

    def test_each_off_shape_zip_is_refused_whole(self):
        s = self.script()
        cases = {
            "an extra entry": self.good_entries() + [("bun-linux-x64/README", b"x", 0o100644)],
            "a symlink entry": [("bun-linux-x64/", None, 0o40755), ("bun-linux-x64/bun", b"/bin/sh", 0o120777)],
            "a traversal name": [("bun-linux-x64/", None, 0o40755), ("bun-linux-x64/../bun", s, 0o100755)],
            "another name": [("bun-linux-x64/", None, 0o40755), ("bun/bun", s, 0o100755)],
            "no directory entry": [("bun-linux-x64/bun", s, 0o100755)],
            "the directory as a file": [("bun-linux-x64/", None, 0o100644), ("bun-linux-x64/bun", s, 0o100755)],
            "a duplicate entry": self.good_entries() + [("bun-linux-x64/bun", s, 0o100755)],
        }
        for name, entries in cases.items():
            with self.subTest(name):
                e = self.refused(self.zip_bytes(entries))
                self.assertEqual((e.error, e.detail), ("install_failed", "unsafe_member"), name)

    def test_an_oversized_entry_is_refused_while_it_inflates(self):
        blob = self.zip_bytes(self.good_entries(b"\0" * (300 << 10)))
        with mock.patch.object(hostinstall, "BUN_MAX_BYTES", 256 << 10), \
                mock.patch.object(hostinstall.bun_from_zip, "__defaults__", (256 << 10,)):
            e = self.refused(blob)
        self.assertEqual(e.detail, "unsafe_member")

    def test_a_local_header_that_disagrees_is_refused(self):
        blob = bytearray(self.zip_bytes(self.good_entries()))
        i = blob.index(b"PK\x03\x04bun-linux-x64/bun"[:4], blob.index(b"bun-linux-x64/bun") - 30)
        j = blob.index(b"bun-linux-x64/bun", i)
        blob[j + len("bun-linux-x64/")] = ord("x")  # (the local name now "bun-linux-x64/xun")
        self.assertEqual(self.refused(bytes(blob)).detail, "unsafe_member")

    def test_a_corrupt_deflate_stream_or_crc_is_refused(self):
        blob = bytearray(self.zip_bytes(self.good_entries(b"A" * 4096)))
        k = blob.index(b"bun-linux-x64/bun") + len("bun-linux-x64/bun") + 4
        blob[k] ^= 0xFF
        self.assertEqual(self.refused(bytes(blob)).detail, "unsafe_member")

    def zip_with(self, data, field, value):
        """A good zip whose file entry's `field` ("crc" or "usize") says `value`, in the central directory and the
        local header alike."""
        import struct
        blob = bytearray(self.zip_bytes(self.good_entries(data)))
        off = {"crc": (16, 14), "usize": (24, 22)}[field]
        c = blob.index(b"PK\x01\x02", blob.index(b"PK\x01\x02") + 4)  # (the file's central entry: the second)
        struct.pack_into("<I", blob, c + off[0], value)
        loc = blob.index(b"PK\x03\x04bun-linux-x64/bun"[:4], blob.index(b"bun-linux-x64/bun") - 30)
        struct.pack_into("<I", blob, loc + off[1], value)
        return bytes(blob)

    def test_a_wrong_crc_on_an_intact_stream_is_refused(self):
        self.assertEqual(self.refused(self.zip_with(b"A" * 4096, "crc", 0x12345678)).detail, "unsafe_member")

    def test_a_local_uncompressed_size_of_zero_is_refused_even_with_bit_3(self):
        # (Codex on #881: with bit 3 only the local crc and compressed size may be 0; the uncompressed size must agree)
        import struct
        blob = bytearray(self.zip_bytes(self.good_entries()))
        loc = blob.index(b"PK\x03\x04bun-linux-x64/bun"[:4], blob.index(b"bun-linux-x64/bun") - 30)
        struct.pack_into("<H", blob, loc + 6, struct.unpack_from("<H", blob, loc + 6)[0] | 0x08)  # (local flags: bit 3)
        c = blob.index(b"PK\x01\x02", blob.index(b"PK\x01\x02") + 4)
        struct.pack_into("<H", blob, c + 8, struct.unpack_from("<H", blob, c + 8)[0] | 0x08)  # (central flags: bit 3)
        good = bytes(blob)
        self.install(good)  # (bit 3 with the sizes agreeing: taken)
        os.unlink(self.bun)
        struct.pack_into("<I", blob, loc + 22, 0)  # (the local uncompressed size: 0)
        self.assertEqual(self.refused(bytes(blob)).detail, "unsafe_member")

    def test_a_lying_size_never_inflates_past_the_cap(self):
        # (the header claims a small file; the stream inflates far past the cap: refused, and never more than the
        #  cap written while it inflates)
        blob = self.zip_with(b"\0" * (4 << 20), "usize", 1000)
        written = [0]

        class Out:
            def write(self, b):
                written[0] += len(b)
        path = os.path.join(self.tmp, "lying.zip")
        with open(path, "wb") as f:
            f.write(blob)
        with self.assertRaises(hostinstall.ZipRefused):
            hostinstall.bun_from_zip(path, Out(), cap=64 << 10)
        self.assertLessEqual(written[0], (64 << 10) + 1)

    def test_a_version_mismatch_leaves_no_bun(self):
        e = self.refused(self.zip_bytes(self.good_entries(self.script("1.3.14"))))
        self.assertEqual((e.error, e.detail), ("install_failed", None))

    def test_a_group_or_world_writable_directory_is_refused(self):
        os.makedirs(self.bun_dir)
        os.chmod(self.bun_dir, 0o777)
        self.refused(self.zip_bytes(self.good_entries()))


from unittest import mock  # noqa: E402
