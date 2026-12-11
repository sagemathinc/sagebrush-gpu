"""The agent's unit tests: python3 -m unittest discover -s tests (from packages/machine/agent/sbgpu-agent;
src/agent.test.ts runs them inside the package's node tests)."""

import asyncio
import contextlib
import io
import json
import os
import shutil
import signal
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

from sbgpu_agent import eradication, main, owned
from sbgpu_agent.control import Control, ControlError

TOKEN = "A" * 20 + "b-_" + "9" * 20
PASSWD = b"root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\nu:x:1000:1000::/home/u:/bin/bash\n"
NET_HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"


def net_row(port, state, ip="00000000"):
    return "   0: %s:%04X %s:0000 %s 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0\n" % (
        ip, port, "0" * len(ip), state)


def clean_environ(extra=()):
    names = list(eradication.ENV_FIXED) + list(extra)
    return b"".join(("%s=x\0" % n).encode() for n in names)


class Fs:
    """A fake /proc and / under a temporary directory."""

    def __init__(self, environ=None, pids=(1,)):
        self.dir = tempfile.mkdtemp(prefix="sbgpu-agent-")
        self.proc = self.dir + "/proc"
        self.root = self.dir + "/root"
        for pid in pids:
            os.makedirs("%s/%d" % (self.proc, pid))
            with open("%s/%d/environ" % (self.proc, pid), "wb") as f:
                f.write(clean_environ() if environ is None else environ)
        os.makedirs(self.root + "/run/sbgpu")
        os.makedirs(self.proc + "/sys")  # a non-numeric entry, as in a real /proc
        # (what the ssh check reads: a passwd, the mount table, and empty socket tables)
        self.write("/etc/passwd", PASSWD)
        os.makedirs(self.proc + "/self/net")
        with open(self.proc + "/self/mountinfo", "w") as f:
            f.write("22 1 8:1 / / rw,relatime shared:1 - overlay overlay rw\n")
        os.makedirs(self.proc + "/net")
        for table in ("tcp", "tcp6", "udp", "udp6"):
            with open(self.proc + "/net/" + table, "w") as f:
                f.write(NET_HEAD)

    def net(self, table, row):
        with open(self.proc + "/net/" + table, "a") as f:
            f.write(row)

    def process(self, pid, comm, exe=None):
        os.makedirs("%s/%d" % (self.proc, pid), exist_ok=True)
        with open("%s/%d/comm" % (self.proc, pid), "wb") as f:
            f.write(comm + b"\n")
        if exe:
            os.symlink(exe, "%s/%d/exe" % (self.proc, pid))

    def write(self, path, data):
        os.makedirs(os.path.dirname(self.root + path), exist_ok=True)
        with open(self.root + path, "wb") as f:
            f.write(data)

    def boot(self, **over):
        boot = {"controlUrl": "https://control.example.com", "mode": "container", "bootToken": TOKEN,
                "providerMachineId": "pod-1", "agentSha256": "a" * 64}
        boot.update(over)
        self.write("/run/sbgpu/boot.json", json.dumps(boot).encode())

    def close(self):
        shutil.rmtree(self.dir)


class EradicationTest(unittest.TestCase):
    def setUp(self):
        self.fs = None

    def tearDown(self):
        if self.fs:
            self.fs.close()

    def checks(self, fs, pid=1, container=True, **kw):
        self.fs = fs
        return eradication.run_checks(proc=fs.proc, root=fs.root, pid=pid, container=container, **kw)

    def test_clean(self):
        report, reason = self.checks(Fs(environ=clean_environ(["CUDA_VERSION", "TZ"])))
        self.assertIsNone(reason)
        self.assertEqual(report, {"ok": True, "checks": [{"name": "env", "ok": True}, {"name": "processes", "ok": True}, {"name": "files", "ok": True},
                                                         {"name": "ssh", "ok": True}]})

    def test_env_extra_name(self):
        for extra in (["RUNPOD_API_KEY"], ["SBGPU_BOOT_TOKEN"], ["PUBLIC_KEY"], ["PATH"]):  # (PATH twice: a duplicate)
            report, reason = self.checks(Fs(environ=clean_environ(extra)))
            self.assertEqual(reason, "env-not-clean", extra)
            self.assertFalse(report["ok"])
            self.assertEqual(report["checks"][0], {"name": "env", "ok": False})
            self.fs.close()
            self.fs = None

    def test_env_missing_fixed_name(self):
        environ = b"".join(("%s=x\0" % n).encode() for n in eradication.ENV_FIXED[1:])
        self.assertEqual(self.checks(Fs(environ=environ))[1], "env-not-clean")

    def test_env_unreadable_fails_closed(self):
        fs = Fs()
        os.unlink(fs.proc + "/1/environ")
        self.assertEqual(self.checks(fs)[1], "env-not-clean")

    def test_other_process(self):
        self.assertEqual(self.checks(Fs(pids=(1, 57)))[1], "extra-process")

    def test_not_pid1_in_container_mode(self):
        fs = Fs(pids=(7,))
        self.assertEqual(self.checks(fs, pid=7)[1], "extra-process")

    def test_not_pid1_allowed_in_vm_mode(self):
        self.assertIsNone(self.checks(Fs(pids=(7,)), pid=7, container=False)[1])

    def test_forbidden_file(self):
        fs = Fs()
        fs.write("/etc/rp_environment", b"")
        self.assertEqual(self.checks(fs)[1], "key-file")

    def test_key_name_in_scanned_files(self):
        for path in eradication.SCANNED_FILES + ("/etc/profile.d/runpod.sh",):
            fs = Fs()
            fs.write(path, b"export RUNPOD_API_KEY=rpa_x\n")
            self.assertEqual(self.checks(fs)[1], "key-file", path)
            fs.close()
            self.fs = None

    def test_provider_table(self):
        # (exactly two rows, each a key name and its forbidden files; the default is RunPod's)
        self.assertEqual(sorted(eradication.PROVIDERS), ["runpod", "vast"])
        self.assertEqual(eradication.PROVIDERS["runpod"], {"key_name": b"RUNPOD_API_KEY", "forbidden": ("/etc/rp_environment",)})
        self.assertEqual(eradication.PROVIDERS["vast"], {"key_name": b"CONTAINER_API_KEY", "forbidden": ()})
        self.assertEqual(eradication.DEFAULT_PROVIDER, "runpod")

    def test_vast_key_name_in_scanned_files(self):
        for path in eradication.SCANNED_FILES + ("/etc/profile.d/vast.sh",):
            fs = Fs()
            fs.write(path, b"export CONTAINER_API_KEY=x\n")
            self.assertEqual(self.checks(fs, provider="vast")[1], "key-file", path)
            # (RunPod's row doesn't know Vast's name)
            self.assertIsNone(eradication.run_checks(proc=fs.proc, root=fs.root, pid=1, provider="runpod")[1], path)
            fs.close()
            self.fs = None

    def test_vast_row_ignores_runpod_names(self):
        fs = Fs()
        fs.write("/etc/environment", b"RUNPOD_API_KEY=x\n")
        self.assertIsNone(self.checks(fs, provider="vast")[1])
        self.assertEqual(eradication.run_checks(proc=fs.proc, root=fs.root, pid=1)[1], "key-file")  # (the default: RunPod)

    def test_provider_off_the_table_fails_the_files_check(self):
        for provider in ("shadeform", "", None, "Vast"):
            report, reason = self.checks(Fs(), provider=provider)
            self.assertEqual(reason, "key-file", provider)
            self.assertEqual(report["checks"][2], {"name": "files", "ok": False})
            self.fs.close()
            self.fs = None

    def test_scanned_files_without_the_key_pass(self):
        fs = Fs()
        fs.write("/etc/environment", b'PATH="/usr/bin"\n')
        fs.write("/etc/profile.d/x.sh", b"export A=1\n")
        self.assertIsNone(self.checks(fs)[1])

    def test_huge_scanned_file_fails_closed(self):
        fs = Fs()
        fs.write("/root/.bashrc", b"#" * (eradication.SCAN_MAX + 1))
        self.assertEqual(self.checks(fs)[1], "key-file")

    def test_first_failure_names_the_reason(self):
        fs = Fs(environ=clean_environ(["RUNPOD_API_KEY"]), pids=(1, 2))
        fs.write("/etc/rp_environment", b"")
        report, reason = self.checks(fs)
        self.assertEqual(reason, "env-not-clean")
        self.assertEqual([c["ok"] for c in report["checks"]], [False, False, False, True])


class SshTest(unittest.TestCase):
    """The container's ssh check (SEC's ruling for Vast): no sshd, no socket on local port 22, no authorized keys."""

    def setUp(self):
        self.fs = Fs()

    def tearDown(self):
        self.fs.close()

    def ssh(self):
        return eradication.check_ssh(self.fs.proc, self.fs.root, 1)

    def reason(self):
        report, reason = eradication.run_checks(proc=self.fs.proc, root=self.fs.root, pid=1)
        return reason, report["checks"][3]

    def keys(self, home, name, data, mode=0o600):
        self.fs.write(home + "/.ssh/" + name, data)
        os.chmod(self.fs.root + home + "/.ssh/" + name, mode)

    def test_clean(self):
        self.assertIs(self.ssh(), True)
        self.assertEqual(self.reason(), (None, {"name": "ssh", "ok": True}))

    def test_a_key_under_any_home_aborts_with_ssh_access(self):
        for home in ("/root", "/home/u"):
            for name in ("authorized_keys", "authorized_keys2"):
                self.fs.close()
                self.fs = Fs()
                self.keys(home, name, b"ssh-ed25519 AAAA provider\n")
                self.assertEqual(self.reason(), ("ssh-access", {"name": "ssh", "ok": False}), (home, name))

    def test_empty_key_files_and_missing_homes_pass(self):
        self.keys("/root", "authorized_keys", b"")
        self.keys("/home/u", "authorized_keys2", b"")
        self.assertIs(self.ssh(), True)  # (/nonexistent and its .ssh are absent)

    def test_the_walk_follows_no_link(self):
        os.makedirs(self.fs.root + "/elsewhere/.ssh")
        with open(self.fs.root + "/elsewhere/.ssh/authorized_keys", "wb") as f:
            f.write(b"")
        os.makedirs(self.fs.root + "/root/.ssh")
        os.symlink(self.fs.root + "/elsewhere/.ssh/authorized_keys", self.fs.root + "/root/.ssh/authorized_keys")
        self.assertIs(self.ssh(), False)  # (an empty file, but reached through a link)
        self.fs.close()
        self.fs = Fs()
        os.makedirs(self.fs.root + "/elsewhere/.ssh")
        os.makedirs(self.fs.root + "/root")
        os.symlink(self.fs.root + "/elsewhere/.ssh", self.fs.root + "/root/.ssh")
        self.assertIs(self.ssh(), False)

    def test_a_home_that_is_a_mount_point(self):
        with open(self.fs.proc + "/self/mountinfo", "a") as f:
            f.write("40 22 8:2 / /home/u rw - ext4 /dev/sdb rw\n")
        os.makedirs(self.fs.root + "/home/u")
        self.assertIs(self.ssh(), False)

    def test_sshd_by_name_or_executable(self):
        for comm, exe in ((b"sshd", None), (b"sshd-session", None), (b"sshd-auth", None), (b"x", "/usr/sbin/sshd"),
                          (b"x", "/usr/lib/openssh/sshd-session"), (b"x", "/usr/lib/openssh/sshd-auth")):
            self.fs.close()
            self.fs = Fs()
            self.fs.process(7, comm, exe)
            self.assertIs(self.ssh(), False, (comm, exe))
            self.assertEqual(self.reason()[1], {"name": "ssh", "ok": False})
        self.fs.close()
        self.fs = Fs()
        self.fs.process(7, b"python3", "/usr/bin/python3")
        self.assertIs(self.ssh(), True)  # (another process is the processes check's business)
        self.fs.process(1, b"sshd")
        self.assertIs(self.ssh(), True)  # (the agent itself, pid 1, isn't looked at)

    def test_a_process_that_exits_while_read_is_skipped(self):
        os.makedirs(self.fs.proc + "/9")  # (no comm: gone)
        self.assertIs(self.ssh(), True)

    # (the ssh check's closed-form diagnostic (SEC, Dec 9): which sub-check, the home's class, counts; no path, name
    #  or contents.  v0.4.3, after DEV launch #4 aborted on ssh-access with nothing to say which part)
    CLEAN = {"sshd": False, "port22": False, "keys_root": 0, "keys_other": 0, "mount_root": 0, "mount_other": 0,
             "unreadable": False}

    def diag(self):
        return eradication.ssh_diagnostic(self.fs.proc, self.fs.root, 1)

    def users(self, *names):
        with open(self.fs.root + "/etc/passwd", "a") as f:
            for i, n in enumerate(names):
                f.write("%s:x:%d:%d::/home/%s:/bin/sh\n" % (n, 3000 + i, 3000 + i, n))

    def test_the_diagnostic_names_each_sub_check_alone(self):
        self.assertEqual(self.diag(), {"ssh": self.CLEAN})

        def mount_home():
            with open(self.fs.proc + "/self/mountinfo", "a") as f:
                f.write("40 22 8:2 / /home/u rw - ext4 /dev/sdb rw\n")
            os.makedirs(self.fs.root + "/home/u", exist_ok=True)

        def other_keys():
            self.keys("/home/u", "authorized_keys2", b"k\n")
            self.keys("/home/v", "authorized_keys", b"")
            os.symlink("/x", self.fs.root + "/home/v/.ssh/authorized_keys2")  # (non-regular: counted)
        cases = (
            ("sshd", lambda: self.fs.process(7, b"sshd"), {"sshd": True}),
            ("port22", lambda: self.fs.net("tcp", net_row(22, "0A")), {"port22": True}),
            ("root's keys", lambda: self.keys("/root", "authorized_keys", b"ssh-ed25519 AAAA provider\n"), {"keys_root": 1}),
            ("other homes' keys", other_keys, {"keys_other": 2}),
            ("a mount", mount_home, {"mount_other": 1}),
        )
        for name, act, want in cases:
            self.fs.close()
            self.fs = Fs()
            self.users("u", "v")
            act()
            with self.subTest(name):
                self.assertIs(self.ssh(), False, name)
                self.assertEqual(self.diag(), {"ssh": dict(self.CLEAN, **want)}, name)

    def test_the_diagnostic_carries_no_path_name_or_contents(self):
        self.fs.process(7, b"sshd", "/usr/sbin/sshd")
        self.keys("/root", "authorized_keys", b"ssh-ed25519 AAAAC3Nz secret@example.com\n")
        d = self.diag()
        self.assertEqual(set(d), {"ssh"})
        self.assertEqual(set(d["ssh"]), set(self.CLEAN))
        self.assertTrue(all(isinstance(v, bool) or type(v) is int for v in d["ssh"].values()))

    def test_the_diagnostic_counts_are_capped(self):
        names = ["u%d" % i for i in range(eradication.SSH_DIAGNOSTIC_MAX + 3)]
        self.users(*names)
        for n in names:
            self.keys("/home/" + n, "authorized_keys", b"k\n")
        self.assertEqual(self.diag()["ssh"]["keys_other"], eradication.SSH_DIAGNOSTIC_MAX)

    def test_an_unreadable_home_is_a_flag_and_no_table_is_none(self):
        with mock.patch.object(eradication.vmgate, "_keys_state", side_effect=eradication.vmgate.Unreadable("/root")):
            self.assertEqual(self.diag(), {"ssh": dict(self.CLEAN, unreadable=True)})
        os.unlink(self.fs.proc + "/self/mountinfo")
        self.assertIsNone(self.diag())  # (what the check couldn't read either: no diagnostic, the abort goes as before)

    # (the walk fix (SEC, Dec 9), from DEV probe 2 on RunPod's image: /bin, a system account's home, is a merged-/usr
    #  link.  Container check only; the VM gate is unchanged)
    def home(self, path, name="sys"):
        with open(self.fs.root + "/etc/passwd", "a") as f:
            f.write("%s:x:4:65534:%s:%s:/usr/sbin/nologin\n" % (name, name, path))

    def merged(self, name="bin", text="usr/bin"):
        os.makedirs(self.fs.root + "/usr/" + name, exist_ok=True)
        os.symlink(text, self.fs.root + "/" + name)

    def owned(self):
        return mock.patch.object(eradication.vmgate, "ROOT_UID", os.getuid())

    def test_the_probe_layout_passes(self):
        # (probe 2's passwd homes: / /bin /dev /home/ubuntu /root /run/... /usr/sbin /var/...; /bin -> usr/bin)
        self.merged()
        self.home("/bin", "sync")
        self.home("/dev", "devacct")  # (never walked: NO_HOMES_UNDER, as before)
        self.home("/run/sshd", "sshd")
        with self.owned():
            self.assertIs(self.ssh(), True)
            self.assertEqual(self.diag(), {"ssh": self.CLEAN})
        with self.owned():  # (and each usrmerge name)
            for n in ("sbin", "lib", "lib32", "lib64", "libx32"):
                self.merged(n, "/usr/" + n)
                self.home("/" + n + "/x", n)
            self.assertIs(self.ssh(), True)

    def test_vm_mode_keeps_the_strict_walk(self):
        # (Codex final round on #881, 2: run_checks in VM mode (container=False) applied the container-only usrmerge
        #  rule; the ssh check and its diagnostic now take the mode)
        self.merged()
        self.home("/bin", "sync")
        with self.owned():
            report, reason = eradication.run_checks(proc=self.fs.proc, root=self.fs.root, pid=1, container=False)
            self.assertEqual(report["checks"][3], {"name": "ssh", "ok": False})
            self.assertEqual(eradication.ssh_diagnostic(self.fs.proc, self.fs.root, 1, container=False)["ssh"]["keys_other"], 1)
            report, reason = eradication.run_checks(proc=self.fs.proc, root=self.fs.root, pid=1, container=True)
            self.assertEqual(report["checks"][3], {"name": "ssh", "ok": True})

    def test_without_the_container_flag_nothing_is_loosened(self):
        self.merged()
        self.home("/bin", "sync")
        with self.owned():
            self.assertTrue(eradication.vmgate.check_keys(self.fs.root, self.fs.proc))  # (the VM gate: still refused)

    def test_any_other_link_stays_keys(self):
        for name, text in (("bin", "/tmp/x"), ("bin", "usr/sbin"), ("bin", "./usr/bin"), ("sbin", "usr/bin")):
            self.fs.close()
            self.fs = Fs()
            os.makedirs(self.fs.root + "/tmp/x")
            self.merged(name, text) if text.startswith(("usr/", "/usr/")) and text.endswith(name) else (
                os.makedirs(self.fs.root + "/usr/bin", exist_ok=True), os.makedirs(self.fs.root + "/usr/sbin", exist_ok=True),
                os.symlink(text, self.fs.root + "/" + name))
            self.home("/" + name)
            with self.owned(), self.subTest((name, text)):
                self.assertIs(self.ssh(), False)
                self.assertEqual(self.diag()["ssh"]["keys_other"], 1)
        self.fs.close()
        self.fs = Fs()
        os.makedirs(self.fs.root + "/var")
        os.symlink("../run", self.fs.root + "/var/run")  # (a link anywhere but a usrmerge first component)
        self.home("/var/run/x")
        with self.owned():
            self.assertIs(self.ssh(), False)

    def test_a_link_or_target_not_roots_or_on_another_device_is_keys(self):
        self.merged()
        self.home("/bin", "sync")
        self.assertIs(self.ssh(), False)  # (owned by the test's uid, not ROOT_UID)
        real = os.fstat
        calls = []

        def other_device(fd):
            st = real(fd)
            calls.append(fd)
            if len(calls) == 1:  # (the target's fstat, before the root's)
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev + 1) + tuple(st)[3:])
            return st
        with self.owned(), mock.patch.object(eradication.vmgate.os, "fstat", other_device):
            self.assertEqual(eradication.vmgate._usrmerge(self.fs.root, "/bin"), None)

    def test_only_the_usrmerge_names_and_only_their_exact_shape(self):
        # (a link of the same shape at another first component is still refused)
        os.makedirs(self.fs.root + "/usr/opt")
        os.symlink("usr/opt", self.fs.root + "/opt")
        self.home("/opt/x")
        with self.owned():
            self.assertIs(self.ssh(), False)
        # (a real /bin directory is walked as any home)
        self.fs.close()
        self.fs = Fs()
        os.makedirs(self.fs.root + "/bin")
        self.home("/bin", "sync")
        with self.owned():
            self.assertIs(self.ssh(), True)
        # (the target itself a link: refused, never followed)
        self.fs.close()
        self.fs = Fs()
        os.makedirs(self.fs.root + "/usr/real")
        os.symlink("real", self.fs.root + "/usr/bin")
        os.symlink("usr/bin", self.fs.root + "/bin")
        self.home("/bin", "sync")
        with self.owned():
            self.assertIs(self.ssh(), False)

    def test_a_link_not_roots_with_a_roots_target_is_keys(self):
        self.merged()
        self.home("/bin", "sync")
        real = os.stat

        def lstat_as_other(path, *a, **k):
            st = real(path, *a, **k)
            if path == "bin" and k.get("follow_symlinks") is False:
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev, st.st_nlink, st.st_uid + 1) + tuple(st)[5:])
            return st
        with self.owned(), mock.patch.object(eradication.vmgate.os, "stat", lstat_as_other):
            self.assertIs(self.ssh(), False)
        with self.owned():
            self.assertIs(self.ssh(), True)  # (the same layout, owned right: taken)

    def test_a_home_mounted_from_another_device_is_still_mount(self):
        os.makedirs(self.fs.root + "/home/x")
        with open(self.fs.proc + "/self/mountinfo", "a") as f:
            f.write("42 22 8:2 / /home/x rw - ext4 /dev/sdb rw\n")
        self.home("/home/x", "x")
        self.assertIs(self.ssh(), False)
        self.assertEqual(self.diag()["ssh"]["mount_other"], 1)

    def test_keys_under_a_merged_home_still_fail(self):
        self.merged()
        self.home("/bin", "sync")
        self.keys("/usr/bin", "authorized_keys2", b"k\n")
        with self.owned():
            self.assertIs(self.ssh(), False)
            self.assertEqual(self.diag()["ssh"]["keys_other"], 1)

    def test_an_existing_nologin_home_with_keys_fails(self):
        os.makedirs(self.fs.root + "/var/www")
        self.home("/var/www", "www-data")
        self.keys("/var/www", "authorized_keys", b"k\n")
        self.assertIs(self.ssh(), False)

    def test_an_oversized_comm_fails_closed(self):
        self.fs.process(7, b"x" * eradication.COMM_MAX)  # (with its newline, one byte over)
        self.assertEqual(self.reason()[1], {"name": "ssh", "ok": False})  # (the processes check names the reason)
        self.fs.close()
        self.fs = Fs()
        self.fs.process(7, b"x" * (eradication.COMM_MAX - 1))
        self.assertIs(self.ssh(), True)

    def test_any_socket_on_port_22(self):
        for table, state in (("tcp", "0A"), ("tcp6", "0A"), ("udp", "07"), ("udp6", "07"), ("tcp", "01"), ("tcp", "06")):
            self.fs.close()
            self.fs = Fs()
            self.fs.net(table, net_row(22, state, "0" * (32 if table.endswith("6") else 8)))
            self.assertEqual(self.reason(), ("ssh-access", {"name": "ssh", "ok": False}), (table, state))
        self.fs.close()
        self.fs = Fs()
        self.fs.net("tcp", net_row(2222, "0A"))
        self.assertIs(self.ssh(), True)  # (another port is not ssh's)

    def test_unreadable_fails_closed(self):
        for why, act in (("no passwd", lambda: os.unlink(self.fs.root + "/etc/passwd")),
                         ("a malformed passwd row", lambda: self.fs.write("/etc/passwd", b"root:x:0:0\n")),
                         ("no socket table", lambda: os.unlink(self.fs.proc + "/net/tcp6")),
                         ("no mount table", lambda: os.unlink(self.fs.proc + "/self/mountinfo"))):
            self.fs.close()
            self.fs = Fs()
            act()
            self.assertEqual(self.reason(), ("ssh-access", {"name": "ssh", "ok": False}), why)

    def test_the_reason_is_in_the_contract_list(self):
        self.assertIn("ssh-access", eradication.REASONS)
        self.assertEqual(dict(eradication.CHECKS)["ssh"], "ssh-access")


class FakeControl:
    """A transport recording calls and answering from a script of responses per path."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def __call__(self, method, url, headers, body, timeout):
        path = url.split("https://control.example.com", 1)[1]
        self.calls.append((path, headers, json.loads(body)))
        queue = self.answers.get(path)
        if not queue:
            return 500, b'{"error":{"code":"internal"}}'
        status, payload = queue.pop(0) if len(queue) > 1 else queue[0]
        return status, json.dumps(payload).encode() if not isinstance(payload, bytes) else payload


ENROLLED = {"machineId": "mch_1", "agentToken": "agent-tok-1", "agentTokenExpiresAt": "2026-11-25T00:00:00Z",
            "incarnation": 1, "relayUrl": "ws://127.0.0.1:9/api/relay/v1/peer?machine=mch_1", "heartbeatSeconds": 30,
            "idle": {"minutes": 30, "gpuUtilThresholdPct": 5}, "maxSessionEndsAt": "2026-11-25T08:00:00Z",
            "setupScript": None, "workspace": {"restore": True}}


def no_gpu(*a, **k):
    raise FileNotFoundError("nvidia-smi")


class StartTest(unittest.TestCase):
    def setUp(self):
        self.fs = Fs()
        self.sleeps = []
        self.stops = []

    def tearDown(self):
        self.fs.close()

    def start(self, control, **kw):
        async def no_sleep(s):
            await asyncio.sleep(0.01)
        kw.setdefault("stop_everything", lambda: self.stops.append(1) or [])
        kw.setdefault("lifecycle", None)  # (no real user or daemon in tests; the life cycle has rows of its own)
        kw.setdefault("run_gpu", no_gpu)
        return main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1,
                          sleep=self.sleeps.append, cwd=self.fs.root, relay_sleep=no_sleep, **kw)

    def test_container_start_hands_the_member_life_cycle_control_and_the_enroll_answer(self):
        self.fs.boot()
        made = []

        class Life:
            def __init__(self, control, enrolled):
                made.append((control.token, enrolled["incarnation"], enrolled.get("fleet")))
                self.settled = __import__("threading").Event()

            def start(self):
                made.append("start")
                self.settled.set()

            def stop(self, drained=True):
                self.settled.wait(5)  # (as Lifecycle.stop: a start in progress settles first)
                made.append("stop")
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)],
                               "/v1/agent/heartbeat": [(200, {"commands": []})] * 3})
        self.assertEqual(self.start(control, max_beats=3, lifecycle=Life), 0)
        self.assertEqual(made[0], (ENROLLED["agentToken"], ENROLLED["incarnation"], ENROLLED.get("fleet")))
        self.assertEqual(made[-1], "stop")
        self.assertIn("start", made)

    def service_life(self, script, made):
        class Life:
            def __init__(self, control, enrolled):
                self.daemon = None

            def start(self):
                self.daemon = owned.Popen(["sh", "-c", script], start_new_session=True)

            def stop(self, drained=True):
                if self.daemon.poll() is None:
                    os.killpg(self.daemon.pid, 9)  # (this test's own child's group)
                made.append(self.daemon.wait(5))
        return Life

    def serve_with(self, script, beats):
        self.fs.boot()
        made = []
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": []})] * 2})
        code = main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                          sleep=lambda s: time.sleep(0.02), cwd=self.fs.root, relay_sleep=self.no_sleep,
                          max_beats=beats, stop_everything=lambda: [], lifecycle=self.service_life(script, made))
        return code, made

    async def no_sleep(self, s):
        await asyncio.sleep(0.01)

    def test_the_member_service_ending_on_its_own_ends_the_machine(self):
        # (Codex on #221 at 7abc99f, F1: the agent host exiting after its start went unnoticed and the machine served on)
        t0 = time.monotonic()
        code, made = self.serve_with("sleep 0.3; exit 17", beats=1000)
        self.assertEqual(code, main.EXIT_REFUSED)
        self.assertLess(time.monotonic() - t0, 10)  # (long before the heartbeats would have ended)
        self.assertEqual(made, [17])  # (the watcher never reaped it: its stop still read its own exit code)

    def test_a_member_service_still_running_is_ended_by_the_stop(self):
        code, made = self.serve_with("sleep 30", beats=3)
        self.assertEqual(code, 0)
        self.assertEqual(made, [-9])

    def test_the_watch_never_reaps_the_service(self):
        p = owned.Popen(["sh", "-c", "exit 5"])
        asyncio.run(asyncio.wait_for(main.service_ended(p.pid, every=0.01), 5))
        self.assertEqual(p.wait(5), 5)
        asyncio.run(asyncio.wait_for(main.service_ended(p.pid, every=0.01), 5))  # (reaped already: it has ended)

    def test_sigterm_closes_the_member_gate_at_the_signal_itself(self):
        # (Codex round 5 on #221 at 64d4847, 1: a pairing that ends while the relay and heartbeats wind down after a
        # SIGTERM must find the gate closed already, so no host starts)
        import threading
        from sbgpu_agent import provision as prov
        self.fs.boot()
        gate, seen, handlers = prov.MemberGate(), {}, {}

        def capture(loop, sig, cb, *a):
            handlers[sig] = (loop, cb)

        class Life:
            def __init__(self, control, enrolled):
                self.gate = gate

            def start(self):
                loop, cb = handlers[signal.SIGTERM]
                done = threading.Event()

                def term():
                    cb()
                    seen["closing"] = gate.closing  # (in the same callback: nothing else of the stop has run yet)
                    done.set()
                loop.call_soon_threadsafe(term)
                done.wait(5)

            def stop(self, drained=True):
                pass
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": []})] * 2})
        probe = asyncio.new_event_loop()
        loop_class = type(probe)
        probe.close()  # (only its class is wanted: an unclosed loop warns later, inside another test)
        with mock.patch.object(loop_class, "add_signal_handler", capture):
            main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                       sleep=lambda s: time.sleep(0.02), cwd=self.fs.root, relay_sleep=self.no_sleep, max_beats=1000,
                       stop_everything=lambda: [], lifecycle=Life)
        self.assertEqual(seen, {"closing": True})

    def test_the_host_installs_setup_rides_every_heartbeat_once_reported(self):
        # (control #300: no `setup` key until the boot install reports; then in every heartbeat, done sticky there)
        agent = main.Agent(Control("https://control.example.com", lambda *a: (200, b"{}")), ENROLLED)
        agent.wake = threading.Event()
        self.assertNotIn("setup", agent.heartbeat_request())
        agent.report_setup({"state": "installing", "step": "fetch_node", "error": None, "detail": None})
        self.assertTrue(agent.wake.is_set())
        self.assertEqual(agent.heartbeat_request()["setup"]["step"], "fetch_node")
        agent.report_setup({"state": "done", "step": "install", "error": None, "detail": None})
        self.assertEqual([agent.heartbeat_request()["setup"]["state"] for _ in range(3)], ["done"] * 3)

    def test_beat_now_retries_a_lost_heartbeat_but_never_a_refused_one(self):
        calls = []

        def transport(status_seq):
            def t(*a):
                calls.append(1)
                status = status_seq.pop(0) if status_seq else 200
                return (503 if status is None else status), b"{}"  # (503: not delivered, never a refusal)
            return t
        for seq, want, n in (([None, None], True, 3), ([None, None, None], False, 3), ([403], False, 1)):
            calls.clear()
            agent = main.Agent(Control("https://control.example.com", transport(list(seq))), ENROLLED,
                               sleep=lambda s: None)
            agent.control.token = "t"
            agent.report_setup({"state": "failed", "step": "install", "error": "install_failed", "detail": None})
            self.assertIs(agent.beat_now(), want, seq)
            self.assertEqual(len(calls), n, seq)

    def test_the_hosts_restore_reaches_the_heartbeat_at_once(self):
        # (G13r: the restore's state rides the heartbeat's save; each report wakes the heartbeat)
        agent = main.Agent(Control("https://control.example.com", lambda *a: (200, b"{}")), ENROLLED)
        agent.wake = threading.Event()
        self.assertEqual(agent.heartbeat_request()["save"]["state"], "idle")
        agent.report_save("awaiting_key")
        self.assertTrue(agent.wake.is_set())
        self.assertEqual({k: agent.heartbeat_request()["save"][k] for k in ("state", "progress", "error")},
                         {"state": "awaiting_key", "progress": None, "error": None})
        agent.report_save("failed", None, "restoring")
        self.assertEqual(agent.heartbeat_request()["save"]["error"], "restoring")

    def test_host_lifecycle_hooks_reach_the_launcher(self):
        from sbgpu_agent import host
        life = host.host_lifecycle(Control("https://control.example.com", lambda *a: (200, b"{}")),
                                   dict(ENROLLED, fleet=None))
        self.assertEqual(life.hooks, {})

    def test_host_lifecycle_writes_control_s_candidates_only_when_well_formed(self):
        # (v0.4.3, SEC on #844: enroll's candidates reach host.json through way_in_candidates; a bad list, none)
        from sbgpu_agent import host
        ok = [{"kind": "url", "addr": "wss://abc123-7780.proxy.runpod.net"}]
        for given, want in ((ok, ok), (ok + [{"kind": "url", "addr": "wss://x.example/p"}], []), (None, [])):
            seen = {}
            real_launcher = host.launcher

            def launcher(*a, **k):
                seen["host_json"] = k["host_json"]
                return real_launcher(*a, **k)
            with mock.patch.object(host, "launcher", launcher):
                host.host_lifecycle(Control("https://control.example.com", lambda *a: (200, b"{}")),
                                    dict(ENROLLED, fleet=None, candidates=given))
            self.assertIs(seen["host_json"].func, host.write_host_json)
            self.assertEqual(seen["host_json"].keywords, {"candidates": want}, given)

    def test_host_lifecycle_names_the_host_by_control_s_host_name_only_when_it_fits(self):
        # (v0.4.3: enroll's hostName reaches pair's --name through host_name; anything off the rule, none)
        from sbgpu_agent import host
        for given, want in (("gpu-a100-7", "gpu-a100-7"), ("GPU 7", None), (None, None), ("--x", None)):
            seen, real_launcher = {}, host.launcher

            def launcher(*a, **k):
                seen["do_pair"] = k["do_pair"]
                return real_launcher(*a, **k)
            with mock.patch.object(host, "launcher", launcher):
                host.host_lifecycle(Control("https://control.example.com", lambda *a: (200, b"{}")),
                                    dict(ENROLLED, fleet=None, hostName=given))
            self.assertIs(seen["do_pair"].func, host.pair)
            self.assertEqual(seen["do_pair"].keywords, {"name": want}, given)

    def test_every_start_writes_restore_json_even_for_a_machine_never_saved(self):
        # (#295, sec2's ruling (6) on sagebrush-agent#331: the host proves "empty" (K4) only from restore.json, so the
        # container's life cycle always wires the restore writer, and for a machine never saved it writes
        # snapshot:null with a read-only purpose-"restore" credential; a refusal fails the start, never a silent empty serve)
        import tempfile
        from sbgpu_agent import host, provision as prov
        seen = {}
        real_launcher = host.launcher

        def launcher(*a, **k):
            seen["restore_credential"] = k.get("restore_credential")
            return real_launcher(*a, **k)
        asked = []
        expires = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() + 1800))
        prefix = "p/prj_%s/m/mbr_%s/mch_%s/" % ("a" * 20, "b" * 20, "c" * 20)
        cred = {"accessKeyId": "AKID", "secretAccessKey": "SECRET", "sessionToken": "TOKEN",
                "endpoint": "https://r2.example.com", "bucket": "bkt", "prefix": prefix, "purpose": "restore",
                "actions": ["get", "head", "list"], "expiresAt": expires}

        class C(Control):
            def restore_point(self, incarnation):
                asked.append("restore_point")
                return {"snapshotId": None}  # (a machine never saved)

            def storage_credentials(self, incarnation, purpose):
                asked.append(purpose)
                return dict(cred, purpose=purpose)
        with mock.patch.object(host, "launcher", launcher):
            host.host_lifecycle(C("https://control.example.com", lambda *a: (200, b"{}")), dict(ENROLLED, fleet=None))
        write = seen["restore_credential"]
        self.assertIsNotNone(write)  # (always wired: no start without restore.json)
        d = tempfile.mkdtemp()
        path = os.path.join(d, "shm", "restore.json")
        # (the very writer the life cycle built, its credential checked by the real s3.credentials; only the
        #  handoff's path is a test one)
        with mock.patch.object(host.hoststop, "RESTORE_CREDENTIAL", path):
            write(prov.Member(prov.MEMBER_NAME, os.getuid(), os.getgid(), d))
        with open(path) as f:
            body = json.load(f)
        self.assertIn("snapshot", body)
        self.assertIsNone(body["snapshot"])  # (present and null: the host proves the repository empty before serving)
        self.assertEqual(asked, ["restore_point", "restore"])  # (read-only purpose, never "final" or "save")
        self.assertEqual(body["prefix"], prefix)  # (control's verbatim, trailing "/" included: the host drops it)

    def test_a_paired_start_writes_restore_json_before_the_host_and_a_refusal_never_starts_it(self):
        # (Codex auto-review at a76cd13 on #297: the row above held through three regressions; this one drives the
        # life cycle's own launcher, paired, at the enrolled incarnation 7: restore.json (snapshot null, read-only
        # purpose) is on disk when the host is started; a refused credential fails the start before the host runs)
        import tempfile
        from sbgpu_agent import host, provision as prov
        from sbgpu_agent.control import ControlError
        expires = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() + 1800))
        prefix = "p/prj_%s/m/mbr_%s/mch_%s/" % ("a" * 20, "b" * 20, "c" * 20)
        cred = {"accessKeyId": "AKID", "secretAccessKey": "SECRET", "sessionToken": "TOKEN",
                "endpoint": "https://r2.example.com", "bucket": "bkt", "prefix": prefix, "purpose": "restore",
                "actions": ["get", "head", "list"], "expiresAt": expires}
        fleet = {"fingerprint": "fleet-fp", "serviceOrigin": "https://fleet.example.com"}
        for refuse in (False, True):
            asked, order, captured = [], [], {}

            class C(Control):
                def restore_point(self, incarnation):
                    asked.append(("restore_point", incarnation))
                    return {"snapshotId": None}

                def storage_credentials(self, incarnation, purpose):
                    asked.append((purpose, incarnation))
                    if refuse:
                        raise ControlError(409, "invalidState")
                    return dict(cred, purpose=purpose)
            real_launcher = host.launcher

            def launcher(*a, **k):
                captured.update(k)
                return real_launcher(*a, **k)
            with mock.patch.object(host, "launcher", launcher):
                host.host_lifecycle(C("https://control.example.com", lambda *a: (200, b"{}")),
                                    dict(ENROLLED, incarnation=7, fleet=fleet))
            d = tempfile.mkdtemp()
            path = os.path.join(d, "shm", "restore.json")

            def run(member, **kw):
                order.append(("run", os.path.exists(path)))
                return "proc"
            # (the launcher host_lifecycle built, its restore writer and fleet kept; only the pieces that touch the
            #  real machine stand in)
            start = real_launcher(captured.get("control", None) or C("https://control.example.com",
                                                                      lambda *a: (200, b"{}")), 7, "mch_1",
                                  fleet, machine_id=lambda m: None, host_json=lambda m: None,
                                  do_pair=lambda *a, **k: order.append("pair") or True, do_run=run,
                                  restore_credential=captured["restore_credential"])
            m = prov.Member(prov.MEMBER_NAME, os.getuid(), os.getgid(), d)
            with mock.patch.object(host.hoststop, "RESTORE_CREDENTIAL", path):
                if refuse:
                    with self.assertRaises(host.HostError) as caught:
                        start(m, None, None, gate=prov.MemberGate())
                    self.assertEqual(str(caught.exception), "restore_credential")
                    self.assertEqual(order, ["pair"])  # (the host never started)
                    self.assertFalse(os.path.exists(path))
                else:
                    self.assertEqual(start(m, None, None, gate=prov.MemberGate()), ("proc", None))
                    self.assertEqual(order, ["pair", ("run", True)])  # (paired, then the file there as the host starts)
            self.assertEqual(asked[:2], [("restore_point", 7), ("restore", 7)])  # (the enrolled incarnation)

    def test_an_unfinished_final_save_holds_the_machine_until_control_stops_it(self):
        # (@sagebrush's ruling on #253: never destroy the pod on a save cut at its stall or cap: the agent keeps
        # beating, its save failed (deadline), until a stop command; only then the container-wide stop)
        self.fs.boot()
        events = []

        class Life:
            def __init__(self, control, enrolled):
                pass

            def start(self):
                pass

            def stop(self, drained=True):
                return {"state": "cut", "attempted": True}
        beats = [(200, {"commands": []})] * 2 + [(200, {"commands": [{"id": "c1", "op": "stop"}]})]
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": beats,
                               "/v1/agent/save-status": [(200, {})]})
        real_hold, in_hold = main.hold, []

        async def hold(agent):  # (the heartbeats the hold itself sends, apart from the final save's own)
            before = [c[0] for c in control.calls].count("/v1/agent/heartbeat")
            code = await real_hold(agent)
            in_hold.append([c[0] for c in control.calls].count("/v1/agent/heartbeat") - before)
            return code
        with mock.patch.object(main, "hold", hold):
            code = main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                              sleep=lambda s: time.sleep(0.01), cwd=self.fs.root, relay_sleep=self.no_sleep,
                              max_beats=1, stop_everything=lambda: events.append("stop-everything") or [],
                              lifecycle=Life)
        self.assertEqual(len(in_hold), 1)
        self.assertGreaterEqual(in_hold[0], 1)  # (it kept beating after the stop's save)
        self.assertEqual(events, ["stop-everything"])  # (only once the hold ended)
        self.assertEqual(code, 0)

    def test_a_stop_with_no_final_credential_holds(self):
        # (Codex auto-review at dd427ef, 2, @sagebrush's ruling (data loss): control refused the final credential,
        # so a served home isn't saved; control holds a first save and retries it, so the pod is held, never shut
        # down by the agent.  This replaces sec2's C1 on #253, "no credential never holds")
        self.fs.boot()
        events = []

        class Life:
            def __init__(self, control, enrolled):
                pass

            def start(self):
                pass

            def stop(self, drained=True):
                return {"state": "failed", "word": "storage", "attempted": False}
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": []})]})
        held = []

        async def hold(agent):
            held.append(agent)
        with mock.patch.object(main, "hold", hold):
            main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                       sleep=lambda s: time.sleep(0.01), cwd=self.fs.root, relay_sleep=self.no_sleep, max_beats=1,
                       stop_everything=lambda: events.append("stop-everything") or [], lifecycle=Life)
        self.assertEqual(len(held), 1)  # (held, then the container-wide stop once the hold ends)
        self.assertEqual(events, ["stop-everything"])

    def test_a_held_save_keeps_its_reason_in_the_stop_commands_answer(self):
        # (sec2 N4: a stop command during the hold answers with the unfinished save's reason)
        sent = []

        def transport(method, url, headers, body, timeout):
            sent.append((url.rsplit("/v1", 1)[1], json.loads(body)))
            return 200, b"{}"
        agent = main.Agent(Control("https://control.example.com", transport), ENROLLED)
        agent.control.token = "agent-tok"
        agent.finish(main.failed_save("deadline"))
        self.assertEqual(agent.handle({"id": "c1", "op": "stop"}), main.EXIT_STOPPED)
        self.assertEqual(sent[-1], ("/agent/save-status", {"incarnation": 1, "commandId": "c1",
                                                           "save": main.failed_save("deadline")}))

    def test_a_stop_after_save_again_never_ends_a_hold(self):
        # (Codex auto-review at dd427ef, 2: the stop-after-save answered (or redelivered after a failed answer) is
        # answered with the held save's result, and the hold goes on; only a stop, a revoke or a refusal ends it)
        sent = []

        def transport(method, url, headers, body, timeout):
            sent.append((url.rsplit("/v1", 1)[1], json.loads(body)))
            return 200, b"{}"
        agent = main.Agent(Control("https://control.example.com", transport), ENROLLED)
        agent.control.token = "agent-tok"
        agent.finish(main.failed_save("credentials"))
        self.assertIsNone(agent.handle({"id": "c1", "op": "stop-after-save"}))
        self.assertEqual(sent[-1][1]["save"], main.failed_save("credentials"))
        self.assertIsNone(agent.handle({"id": "c2", "op": "save"}))  # (control's retry under the hold: answered)
        self.assertEqual(agent.handle({"id": "c3", "op": "stop"}), main.EXIT_STOPPED)
        self.assertEqual(agent.handle({"id": "c4", "op": "revoke"}), main.EXIT_REFUSED)

    def held_agent(self, outcomes, gate=None):
        """An agent held after a failed final save, with a held save (#280) that gives `outcomes` in turn."""
        sent, runs = [], []

        def transport(method, url, headers, body, timeout):
            sent.append((url.rsplit("/v1", 1)[1], json.loads(body)))
            return 200, b"{}"
        agent = main.Agent(Control("https://control.example.com", transport), ENROLLED, sleep=lambda s: None)
        agent.control.token = "agent-tok"
        agent.finish(main.failed_save("deadline"))

        def retry():
            runs.append(1)
            if gate is not None:
                gate.wait(5)
            return outcomes[len(runs) - 1]
        agent.retry = retry
        return agent, sent, runs

    def answers(self, sent):
        return [(b["commandId"], b["save"]) for u, b in sent if u == "/agent/save-status"]

    def wait_for(self, cond):
        end = time.monotonic() + 5
        while not cond() and time.monotonic() < end:
            time.sleep(0.01)
        self.assertTrue(cond())

    def test_a_held_save_command_saves_again_and_answers_its_own_outcome(self):
        # (#280: under a hold, each new save command runs a held save; done answers done with its snapshot, and a
        # later stop gets it as the final answer)
        done = {"state": "idle", "lastSavedAt": "2026-12-04T00:00:00.000Z", "progress": None, "error": None,
                "snapshotId": "ab" * 32}
        agent, sent, runs = self.held_agent([done])
        before = len(self.answers(sent))
        self.assertIsNone(agent.handle({"id": "s1", "op": "save"}))
        self.wait_for(lambda: len(self.answers(sent)) > before)
        self.assertEqual(self.answers(sent)[-1], ("s1", done))
        self.assertEqual(runs, [1])
        self.assertEqual(agent.handle({"id": "c1", "op": "stop"}), main.EXIT_STOPPED)
        self.assertEqual(self.answers(sent)[-1], ("c1", done))

    def test_a_failed_held_save_stays_held_and_a_later_command_runs_again(self):
        failed, done = main.failed_save("credentials"), dict(main.idle_save(), snapshotId="cd" * 32)
        agent, sent, runs = self.held_agent([failed, done])
        agent.handle({"id": "s1", "op": "save"})
        self.wait_for(lambda: ("s1", failed) in self.answers(sent))
        self.assertIsNone(agent.handle({"id": "s2", "op": "stop-after-save"}))  # (still held)
        agent.handle({"id": "s3", "op": "save"})
        self.wait_for(lambda: ("s3", done) in self.answers(sent))
        self.assertEqual(runs, [1, 1])

    def test_a_repeated_save_command_gets_its_answer_without_a_new_run(self):
        failed = main.failed_save("unreadable")
        agent, sent, runs = self.held_agent([failed])
        agent.handle({"id": "s1", "op": "save"})
        self.wait_for(lambda: ("s1", failed) in self.answers(sent))
        agent.done_commands.discard("s1")  # (as after an answer control didn't take: redelivered)
        agent.handle({"id": "s1", "op": "save"})
        self.assertEqual(runs, [1])
        self.assertEqual([a for a in self.answers(sent) if a[0] == "s1"], [("s1", failed), ("s1", failed)])

    def test_a_save_command_during_a_held_save_waits_for_it(self):
        gate = threading.Event()
        done = dict(main.idle_save(), snapshotId="ef" * 32)
        agent, sent, runs = self.held_agent([done], gate=gate)
        agent.handle({"id": "s1", "op": "save"})
        self.wait_for(lambda: runs == [1])
        agent.handle({"id": "s2", "op": "save"})  # (one at a time: it gets the running save's answer)
        self.assertNotIn("s2", [a[0] for a in self.answers(sent)])
        gate.set()
        self.wait_for(lambda: {"s1", "s2"} <= {a[0] for a in self.answers(sent)})
        self.assertEqual(runs, [1])
        self.assertEqual(sorted(a for a in self.answers(sent) if a[0] in ("s1", "s2")),
                         [("s1", done), ("s2", done)])

    def test_a_held_save_that_breaks_off_is_failed_and_held(self):
        agent, sent, runs = self.held_agent([])
        agent.handle({"id": "s1", "op": "save"})  # (the retry raises: no outcome)
        self.wait_for(lambda: ("s1", main.failed_save("unreadable")) in self.answers(sent))
        self.assertIsNone(agent.handle({"id": "s2", "op": "stop-after-save"}))

    def test_the_hold_wires_the_held_save(self):
        # (main.serve: a held pod's agent gets the life cycle's held_save for its member; a pod not held, none)
        self.fs.boot()
        member_seen, got = [], []

        class Life:
            member = "the-member"

            def __init__(self, control, enrolled):
                pass

            def start(self):
                pass

            def stop(self, drained=True):
                return {"state": "cut", "attempted": True}

            def held_save(self, member, may_run=None):
                member_seen.append((member, may_run()))
                return {"state": "saved", "save": dict(main.idle_save(), snapshotId="ab" * 32)}
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": []})]})

        ended = []

        async def hold(agent):
            got.append(agent.retry())
        with mock.patch.object(main, "hold", hold), \
                mock.patch.object(main.Agent, "end_retry", lambda self, s: ended.append((self.closed, s))):
            main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                       sleep=lambda s: time.sleep(0.01), cwd=self.fs.root, relay_sleep=self.no_sleep, max_beats=1,
                       stop_everything=lambda: [], lifecycle=Life)
        self.assertEqual(member_seen, [("the-member", True)])  # (while held, a held save may run)
        self.assertEqual(ended, [(True, main.RETRY_END_S)])  # (closed once the hold ended; a running one waited for)
        self.assertEqual(got, [dict(main.idle_save(), snapshotId="ab" * 32)])

    def test_a_held_saves_outcome_reaches_a_heartbeat_before_its_answer(self):
        # (Codex auto-review at 62667a9, 8: once its done answer is taken, control may end the hold and take no more
        # heartbeats, so the heartbeat carries the outcome first)
        done = dict(main.idle_save(), snapshotId="ab" * 32)
        agent, sent, runs = self.held_agent([done])

        def retry():
            runs.append(1)
            agent.report_save("idle", None, None, "ab" * 32, None)  # (as the held save's hook does)
            return done
        agent.retry = retry
        agent.handle({"id": "s1", "op": "save"})
        self.wait_for(lambda: ("s1", done) in self.answers(sent))
        urls = [u for u, _ in sent]
        last_beat = max(i for i, u in enumerate(urls) if u == "/agent/heartbeat")
        answer = urls.index("/agent/save-status", last_beat - 1 if last_beat else 0)
        self.assertLess(last_beat, answer)
        self.assertEqual(sent[last_beat][1]["save"]["snapshotId"], "ab" * 32)

    def test_a_held_saves_heartbeat_never_lands_before_an_older_one_in_flight(self):
        # (cx3 round 2 at 88d685c, 8: an ordinary heartbeat captured "saving" and is still on its way when the held
        # save ends; the held save's heartbeat (idle, its snapshot) must reach control after it, never before, or
        # the older one overwrites it)
        done = dict(main.idle_save(), snapshotId="ab" * 32)
        order, in_flight, release = [], threading.Event(), threading.Event()

        def transport(method, url, headers, body, timeout):
            b = json.loads(body)
            if url.endswith("/agent/heartbeat"):
                if b["save"]["state"] == "saving" and not in_flight.is_set():
                    in_flight.set()
                    release.wait(5)  # (the ordinary heartbeat, delayed on its way)
                order.append(b["save"]["state"])
                return 200, b'{"commands": []}'
            return 200, b"{}"
        agent = main.Agent(Control("https://control.example.com", transport), ENROLLED, sleep=lambda s: None)
        agent.control.token = "agent-tok"
        agent.finish(main.failed_save("deadline"))
        agent.report_save("saving", {"bytesDone": 1, "bytesTotal": None})
        beat = threading.Thread(target=agent.run, kwargs={"max_beats": 1})
        beat.start()
        in_flight.wait(5)

        def retry():
            agent.report_save("idle", None, None, "ab" * 32, None)
            threading.Timer(0.3, release.set).start()
            return done
        agent.retry = retry
        agent.handle({"id": "s1", "op": "save"})
        agent.retry_thread.join(5)
        beat.join(5)
        self.assertEqual(order[-2:], ["saving", "idle"])  # (the older one first; the held save's last)

    def test_a_save_command_waiting_for_the_final_save_is_the_holds_first_retry(self):
        # (Codex auto-review at 62667a9, 2: a save command that came during the final save, or with its last
        # heartbeat, runs a held save once the final save failed, never answered with that failure)
        done = dict(main.idle_save(), snapshotId="cd" * 32)
        for during in (True, False):
            sent, runs = [], []

            def transport(method, url, headers, body, timeout):
                sent.append((url.rsplit("/v1", 1)[1], json.loads(body)))
                if url.endswith("/agent/heartbeat") and not during:
                    return 200, json.dumps({"commands": [{"id": "s9", "op": "save"}]}).encode()
                return 200, b"{}"
            agent = main.Agent(Control("https://control.example.com", transport), ENROLLED, sleep=lambda s: None)
            agent.control.token = "agent-tok"
            agent.saving = True
            agent.handle({"id": "c1", "op": "stop"})
            if during:
                agent.handle({"id": "s9", "op": "save"})
            agent.saving = False
            agent.retry = lambda: runs.append(1) or done
            agent.report_save("failed", None, "deadline")
            agent.finish(main.failed_save("deadline"))
            self.wait_for(lambda: ("s9", done) in self.answers(sent))
            self.assertEqual(runs, [1], during)
            self.assertIn(("c1", main.failed_save("deadline")), self.answers(sent))
            self.assertNotIn(("s9", main.failed_save("deadline")), self.answers(sent))

    def test_the_holds_end_closes_held_saves_and_waits_for_one_running(self):
        # (sec2 N3 and Codex auto-review at 62667a9, 6: once the hold ends no held save starts, and one running gets
        # a bounded wait so its run is reaped and its credential file removed)
        gate = threading.Event()
        agent, sent, runs = self.held_agent([main.failed_save("unreadable")], gate=gate)
        agent.handle({"id": "s1", "op": "save"})
        self.wait_for(lambda: runs == [1])
        threading.Timer(0.2, gate.set).start()
        t0 = time.monotonic()
        agent.end_retry(5)
        self.assertTrue(agent.closed)
        self.assertFalse(agent.retry_thread.is_alive())
        self.assertLess(time.monotonic() - t0, 4)

    def test_a_sigterm_ends_the_hold(self):
        # (sec2 N5: the agent is PID 1; a SIGTERM during the hold ends it rather than waiting for the SIGKILL)
        handlers = {}

        def capture(loop, sig, cb, *a):
            handlers[sig] = cb
        probe = asyncio.new_event_loop()
        loop_class = type(probe)
        probe.close()
        agent = main.Agent(Control("https://control.example.com", lambda *a: (200, b'{"commands": []}')), ENROLLED,
                           sleep=lambda s: time.sleep(0.02))
        agent.control.token = "agent-tok"
        agent.wake = threading.Event()

        async def run():
            task = asyncio.ensure_future(main.hold(agent))
            await asyncio.sleep(0.2)
            handlers[signal.SIGTERM]()
            return await asyncio.wait_for(task, 5)
        with mock.patch.object(loop_class, "add_signal_handler", capture), \
                mock.patch.object(loop_class, "remove_signal_handler", lambda loop, sig: True):
            self.assertEqual(asyncio.run(run()), main.EXIT_STOPPED)

    def recording_agent(self, refuse=False, beat_commands=()):
        sent = []

        def transport(method, url, headers, body, timeout):
            sent.append((url.rsplit("/v1", 1)[1], json.loads(body)))
            if refuse is True or (callable(refuse) and refuse(url)):
                return 503, b'{"error":{"code":"notReady"}}'
            if url.endswith("/heartbeat"):
                return 200, json.dumps({"commands": list(beat_commands)}).encode()
            return 200, b'{}'
        agent = main.Agent(Control("https://control.example.com", transport), ENROLLED, sleep=lambda s: None)
        agent.control.token = "agent-tok"
        return agent, sent

    SNAP = "cd" * 32
    DONE = {"state": "idle", "lastSavedAt": "2027-01-15T08:00:00.000Z", "progress": None, "error": None,
            "snapshotId": "cd" * 32}

    def test_a_stop_is_answered_with_the_final_saves_result(self):
        # (Codex 1: no "not-built" up front: the stop waits for the save, then has its snapshot)
        agent, sent = self.recording_agent()
        self.assertEqual(agent.handle({"id": "c1", "op": "stop-after-save"}), main.EXIT_STOPPED)
        self.assertEqual(sent, [])
        agent.finish(self.DONE)
        self.assertEqual([p for p, _ in sent], ["/agent/heartbeat", "/agent/save-status"])  # (the last word first)
        self.assertEqual(sent[-1], ("/agent/save-status", {"incarnation": 1, "commandId": "c1", "save": self.DONE}))

    def test_during_the_final_save_a_stop_or_save_waits_for_it_and_the_beats_go_on(self):
        agent, sent = self.recording_agent()
        agent.saving = True
        self.assertIsNone(agent.handle({"id": "c1", "op": "stop"}))
        self.assertIsNone(agent.handle({"id": "c2", "op": "save"}))
        self.assertEqual(sent, [])
        agent.finish(self.DONE)
        self.assertEqual([b["commandId"] for p, b in sent if p == "/agent/save-status"], ["c1", "c2"])
        self.assertIsNone(agent.handle({"id": "c3", "op": "save"}))  # (later: the same answer at once)
        self.assertEqual(sent[-1][1], {"incarnation": 1, "commandId": "c3", "save": self.DONE})

    def test_a_save_now_is_refused_in_controls_words(self):
        # (Codex 2: "restoring" while the home isn't restored (G13r, #252); else the host saves only at its stop)
        for report, word in ((("awaiting_key",), "restoring"), (("restoring", {"bytesDone": 1, "bytesTotal": None}),
                             "restoring"), (("failed", None, "restoring"), "restoring"), (("idle",), "unreadable"),
                             (None, "unreadable")):
            agent, sent = self.recording_agent()
            if report is not None:
                agent.report_save(*report)
            self.assertIsNone(agent.handle({"id": "c1", "op": "save"}))
            self.assertEqual(sent[-1][1]["save"], main.failed_save(word), report)

    def test_an_answer_control_didnt_take_is_answered_again(self):
        agent, sent = self.recording_agent(refuse=True)
        agent.finish(self.DONE)
        del sent[:]
        agent.handle({"id": "c1", "op": "save"})
        agent.handle({"id": "c1", "op": "save"})  # (its redelivery)
        self.assertEqual(len(sent), 2)

    def test_a_final_answer_is_tried_again_before_the_agent_ends(self):
        # (Codex auto-review at 15c4fb1, 6: a 503 on the stop's answer is retried, never left open at the exit)
        tries = []
        agent, sent = self.recording_agent(refuse=lambda url: url.endswith("/save-status") and len(tries) < 2
                                           and not tries.append(1))
        agent.handle({"id": "c1", "op": "stop-after-save"})
        agent.finish(self.DONE)
        status = [b for p, b in sent if p == "/agent/save-status"]
        self.assertEqual(len(status), 3)
        self.assertEqual(status[-1]["commandId"], "c1")
        agent, sent = self.recording_agent(refuse=True)  # (never taken: FINISH_TRIES, then left to control)
        agent.handle({"id": "c1", "op": "stop-after-save"})
        agent.finish(self.DONE)
        self.assertEqual(len([p for p, _ in sent if p == "/agent/save-status"]), main.FINISH_TRIES)

    def test_the_last_heartbeat_and_a_redelivered_answer_are_tried_again(self):
        # (cx3 at 2155a1f: (a) the final heartbeat failing once is sent again before the agent ends; (b) a command it
        # redelivers whose answer fails once is answered again)
        fails = {"/heartbeat": 1, "/save-status": 1}

        def flaky(url):
            for k in fails:
                if url.endswith(k) and fails[k]:
                    fails[k] -= 1
                    return True
            return False
        agent, sent = self.recording_agent(refuse=flaky, beat_commands=[{"id": "c9", "op": "stop-after-save"}])
        agent.finish(self.DONE)
        self.assertEqual([p for p, _ in sent], ["/agent/heartbeat", "/agent/heartbeat", "/agent/save-status",
                                                "/agent/save-status"])
        self.assertEqual(sent[-1][1]["commandId"], "c9")
        self.assertEqual(agent.sent_save["state"], "idle")
        n = len(sent)
        agent.handle({"id": "c9", "op": "stop-after-save"})  # (answered once: a later delivery, in a hold, is done)
        self.assertEqual(len(sent), n)

    def test_a_command_the_last_heartbeat_redelivers_is_answered(self):
        # (Codex auto-review at 15c4fb1, 6: the final heartbeat's commands get the final answer, not dropped; once
        # each, and only a stop or a save: an op it doesn't answer (a revoke, an unknown one) gets none)
        agent, sent = self.recording_agent(beat_commands=[{"id": "c9", "op": "stop-after-save"},
                                                          {"id": "c9", "op": "stop-after-save"},
                                                          {"id": "r1", "op": "revoke"}, {"id": "x1", "op": "dance"}])
        agent.finish(self.DONE)
        self.assertEqual([b["commandId"] for p, b in sent if p == "/agent/save-status"], ["c9"])

    def test_the_heartbeat_names_the_snapshot_once_saved(self):
        agent, _ = self.recording_agent()
        agent.report_save("idle", None, None, self.SNAP, "2027-01-15T08:00:00.000Z")
        save = agent.heartbeat_request()["save"]
        self.assertEqual((save["state"], save["snapshotId"], save["lastSavedAt"]),
                         ("idle", self.SNAP, "2027-01-15T08:00:00.000Z"))
        agent.report_save("failed", None, "deadline")
        save = agent.heartbeat_request()["save"]
        self.assertEqual((save["snapshotId"], save["lastSavedAt"]), (None, "2027-01-15T08:00:00.000Z"))

    def test_a_wake_is_consumed(self):
        # (Codex 3: one report, one early heartbeat; then the interval again, never a busy loop)
        wake = threading.Event()
        sleep = main.wake_sleep(wake)
        wake.set()
        sleep(5)
        self.assertFalse(wake.is_set())
        t = time.monotonic()
        sleep(0.05)
        self.assertGreaterEqual(time.monotonic() - t, 0.04)

    def test_flush_sends_only_a_changed_save(self):
        agent, sent = self.recording_agent()
        agent.run(max_beats=1)
        agent.flush()
        self.assertEqual(len(sent), 1)  # (unchanged: nothing more)
        agent.report_save("failed", None, "restoring")
        agent.flush()
        self.assertEqual(sent[-1][1]["save"]["error"], "restoring")
        agent.flush()
        self.assertEqual(len(sent), 2)

    def test_the_heartbeats_go_on_through_the_final_save(self):
        # (Codex 1: control's watchdog sees the save's progress; the stop command gets its snapshot after)
        self.fs.boot()
        seen = threading.Event()
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)],
                               "/v1/agent/heartbeat": [(200, {"commands": [{"id": "c1", "op": "stop-after-save"}]}),
                                                       (200, {"commands": [{"id": "c2", "op": "stop"}]}),
                                                       (200, {"commands": []})],
                               "/v1/agent/save-status": [(200, {"ok": True})]})
        snap = self.SNAP

        class Life:
            def __init__(self, control, enrolled):
                self.hooks = {}

            def start(self):
                pass

            def stop(self, drained=True):
                self.hooks["save"]("saving", {"bytesDone": 7, "bytesTotal": None})
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not seen.is_set():  # (two beats while saving: c2 ended neither)
                    if sum(c[0] == "/v1/agent/heartbeat" and c[2]["save"]["state"] == "saving"
                           for c in control.calls) >= 2:
                        seen.set()
                    time.sleep(0.01)
                self.hooks["save"]("idle", None, None, snap, "2027-01-15T08:00:00.000Z")
                return {"state": "saved", "attempted": True, "save": dict(StartTest.DONE)}
        code = main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                          sleep=lambda s: time.sleep(0.01), cwd=self.fs.root, relay_sleep=self.no_sleep,
                          stop_everything=lambda: [], lifecycle=Life)
        self.assertEqual(code, 0)
        self.assertTrue(seen.is_set())
        status = [c[2] for c in control.calls if c[0] == "/v1/agent/save-status"]
        self.assertEqual([(s["commandId"], s["save"]) for s in status], [("c1", self.DONE), ("c2", self.DONE)])
        last = [c[2] for c in control.calls if c[0] == "/v1/agent/heartbeat"][-1]["save"]
        self.assertEqual((last["state"], last["snapshotId"]), ("idle", snap))  # (its last word, flushed)

    def test_a_failed_restore_reaches_control_before_the_agent_ends(self):
        # (Codex 4: the setup fails while a heartbeat is out; the failed/restoring report is still sent)
        self.fs.boot()
        out = threading.Event()
        release = threading.Event()

        def transport(method, url, headers, body, timeout):
            path = url.split("https://control.example.com", 1)[1]
            if path == "/v1/agent/enroll":
                return 200, json.dumps(ENROLLED).encode()
            calls.append((path, json.loads(body)))
            if path == "/v1/agent/heartbeat" and len(calls) == 1:
                out.set()
                release.wait(5)  # (the first beat is out while the restore fails)
            return 200, b'{"commands": []}'
        calls = []

        class Life:
            def __init__(self, control, enrolled):
                self.hooks = {}

            def start(self):
                out.wait(5)
                self.hooks["restore"]('{"v":1,"restore_failed":"error"}')
                release.set()
                raise RuntimeError("restore")

            def stop(self, drained=True):
                return None
        # (the save's own heartbeats left out: the flush alone carries it)
        with mock.patch.object(main, "save_beating", lambda agent, wake, life, err, drained:
                               main.stop_member(life, err, drained)):
            code = main.start(self.fs.root, transport=transport, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                              sleep=lambda s: time.sleep(0.01), cwd=self.fs.root, relay_sleep=self.no_sleep,
                              stop_everything=lambda: [], lifecycle=Life)
        self.assertEqual(code, 3)
        beats = [b["save"] for p, b in calls if p == "/v1/agent/heartbeat"]
        self.assertEqual((beats[-1]["state"], beats[-1]["error"]), ("failed", "restoring"))

    def test_the_hosts_reports_are_wired_to_the_heartbeat(self):
        # (main.start gives the life cycle's hooks both reports: the restore's and the final save's)
        self.fs.boot()
        lives = []

        class Life:
            def __init__(self, control, enrolled):
                self.hooks = {}
                lives.append(self)

            def start(self):
                pass

            def stop(self, drained=True):
                return None
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": []})]})
        main.start(self.fs.root, transport=control, proc=self.fs.proc, pid=1, run_gpu=no_gpu,
                   sleep=lambda s: time.sleep(0.01), cwd=self.fs.root, relay_sleep=self.no_sleep, max_beats=1,
                   stop_everything=lambda: [], lifecycle=Life)
        self.assertEqual(sorted(lives[0].hooks), ["restore", "save", "setup", "setup_flush"])
        lives[0].hooks["save"]("saving", {"bytesDone": 3, "bytesTotal": None}, None)  # (reaches the agent's beat)

    def test_unsaved(self):
        # (every stop whose answer is failed, but a never-served one, holds: control decides what follows)
        failed = main.failed_save
        for held in ({"state": "cut", "attempted": True, "save": failed("deadline")},
                     {"state": "failed", "word": "storage", "attempted": True, "save": failed("credentials")},
                     {"state": "nothing", "attempted": True, "save": failed("unreadable")},
                     {"state": "failed", "attempted": False, "save": failed("credentials")},  # (no credential)
                     {"state": "failed"}):  # (no answer at all: failed unreadable)
            self.assertTrue(main.unsaved(held), held)
        for done in ({"state": "saved", "attempted": True, "save": {"state": "idle", "lastSavedAt": None,
                                                                     "progress": None, "error": None,
                                                                     "snapshotId": "ab" * 32}},
                     {"state": "never_served", "attempted": False, "snapshot": None},
                     {"state": "never_served", "attempted": False, "snapshot": "ab" * 32}, None, "cut"):
            self.assertFalse(main.unsaved(done), done)

    def test_a_vm_boot_through_this_start_gets_no_member_life_cycle(self):
        # (the member and the host are the container's: a VM's member is the VM launcher's, never this start's)
        self.fs.boot(mode="vm")
        made = []
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": []})]})
        self.start(control, max_beats=1, lifecycle=lambda c, e: made.append(1))
        self.assertEqual(made, [])
        self.assertEqual([c[0] for c in control.calls][:1], ["/v1/agent/enroll"])  # (it did get as far as the start)

    def test_enroll_then_heartbeats(self):
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)],
                               "/v1/agent/heartbeat": [(200, {"commands": []}), (200, {"agentToken": "agent-tok-2", "commands": []}), (200, {"commands": []})]})
        self.assertEqual(self.start(control, max_beats=3), 0)
        paths = [c[0] for c in control.calls]
        self.assertEqual(paths, ["/v1/agent/enroll"] + ["/v1/agent/heartbeat"] * 3)
        enroll = control.calls[0]
        self.assertNotIn("authorization", enroll[1])
        self.assertEqual(enroll[2]["bootToken"], TOKEN)
        self.assertEqual(enroll[2]["providerMachineId"], "pod-1")
        self.assertEqual(enroll[2]["mode"], "container")
        self.assertTrue(enroll[2]["eradication"]["ok"])
        self.assertIsNone(enroll[2]["gpu"])
        self.assertEqual(control.calls[1][1]["authorization"], "Bearer agent-tok-1")
        self.assertEqual(control.calls[3][1]["authorization"], "Bearer agent-tok-2")  # the refreshed token
        self.assertEqual(control.calls[1][2]["incarnation"], 1)
        self.assertEqual(self.sleeps, [30, 30, 30])
        self.assertFalse(os.path.exists(self.fs.root + "/run/sbgpu/boot.json"), "boot.json is removed")

    def log_pipe(self):
        """A real pipe as the agent's log descriptor: (read end, write end), restored and closed after the test."""
        r, w = os.pipe()
        self.addCleanup(lambda: [os.close(fd) for fd in (r, w) if self._open(fd)])
        real = main.STDERR_FD
        main.STDERR_FD = w
        self.addCleanup(setattr, main, "STDERR_FD", real)
        return r, w

    @staticmethod
    def _open(fd):
        try:
            os.fstat(fd)
            return True
        except OSError:
            return False

    def start_bounded(self, control, seconds=10):
        """self.start in a thread: (exit code, or 'blocked' when it hasn't returned within `seconds`)."""
        out = {}
        th = threading.Thread(target=lambda: out.setdefault("rc", self.start(control)), daemon=True)
        th.start()
        th.join(seconds)
        return out.get("rc", "blocked")

    def test_failed_check_aborts_and_never_enrolls(self):
        self.fs.boot()
        self.fs.write("/etc/rp_environment", b"")
        control = FakeControl({"/v1/agent/abort": [(200, {})]})
        r, _ = self.log_pipe()
        self.assertEqual(self.start(control), 3)
        self.assertEqual(control.calls, [("/v1/agent/abort", control.calls[0][1], {"bootToken": TOKEN, "reason": "key-file"})])
        # (the container's log names the failing check, from closed lists only: SEC, Dec 8)
        os.set_blocking(r, False)
        try:
            line = os.read(r, 4096).decode()
        except BlockingIOError:
            line = ""  # (nothing was written)
        self.assertEqual(line, 'SBGPU-AGENT {"v":1,"abort":"key-file","failed":["files"]}\n')
        self.assertNotIn(TOKEN, line)

    def test_a_stalled_or_gone_log_reader_never_holds_the_abort(self):
        # (Codex at c4b3e0b: a full pipe must not keep the abort from being sent, nor a broken one change the exit)
        def full(r, w):
            os.set_blocking(w, False)
            try:
                while True:
                    os.write(w, b"x" * 65536)
            except BlockingIOError:
                pass
            os.set_blocking(w, True)  # (as a real stderr is: blocking, its reader idle)

        def gone(r, w):
            os.close(r)

        def raising(r, w):
            real = os.write
            os.write = lambda fd, data: (_ for _ in ()).throw(RuntimeError("odd")) if fd == w else real(fd, data)
            self.addCleanup(setattr, os, "write", real)

        for name, spoil in (("full, its reader idle", full), ("its reader gone", gone), ("raising", raising)):
            self.fs.boot()
            self.fs.write("/etc/rp_environment", b"")
            control = FakeControl({"/v1/agent/abort": [(200, {})]})
            r, w = self.log_pipe()
            spoil(r, w)
            self.assertEqual(self.start_bounded(control), 3, name)
            self.assertEqual([c[0] for c in control.calls], ["/v1/agent/abort"], name)
            self.assertTrue(os.get_blocking(w), name + ": the descriptor's mode is restored")

    def test_a_passing_start_prints_no_abort_line(self):
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": []})]})
        r, _ = self.log_pipe()
        os.set_blocking(r, False)
        self.assertEqual(self.start(control, max_beats=1), 0)
        try:
            got = os.read(r, 4096)
        except BlockingIOError:
            got = b""
        self.assertNotIn(b"SBGPU-AGENT", got)

    def test_the_log_line_is_written_before_the_abort_is_sent(self):
        # (Codex on #794: control ends the pod before it answers the abort, so a line written after it is lost)
        self.fs.boot()
        self.fs.write("/etc/rp_environment", b"")
        r, _ = self.log_pipe()
        os.set_blocking(r, False)
        seen = []
        fake = FakeControl({"/v1/agent/abort": [(200, {})]})

        def transport(method, url, headers, body, timeout):
            try:
                seen.append(os.read(r, 4096))
            except BlockingIOError:
                seen.append(b"")
            return fake(method, url, headers, body, timeout)
        self.assertEqual(self.start(transport), 3)
        self.assertEqual(seen, [b'SBGPU-AGENT {"v":1,"abort":"key-file","failed":["files"]}\n'])

    def test_a_refused_abort_still_logs_and_exits_3(self):
        # (Codex on #771: an abort control answers 404 still leaves the line, and the exit is 3)
        self.fs.boot()
        self.fs.write("/etc/rp_environment", b"")
        r, _ = self.log_pipe()
        os.set_blocking(r, False)
        self.assertEqual(self.start(FakeControl({"/v1/agent/abort": [(404, {"error": {"code": "notFound"}})]})), 3)
        self.assertEqual(os.read(r, 4096), b'SBGPU-AGENT {"v":1,"abort":"key-file","failed":["files"]}\n')

    def test_a_malformed_report_still_aborts_and_exits_3(self):
        # (Codex on #771: building the line or the diagnostic from an odd report never costs the abort or the exit)
        self.fs.boot()
        control = FakeControl({"/v1/agent/abort": [(200, {})]})
        self.log_pipe()
        with mock.patch.object(eradication, "run_checks", lambda **k: ({"checks": None}, "key-file")):
            self.assertEqual(self.start(control), 3)
        self.assertEqual([(c[0], c[2]) for c in control.calls], [("/v1/agent/abort", {"bootToken": TOKEN, "reason": "key-file"})])

    def test_an_extra_process_sends_its_closed_form_diagnostic(self):
        # (SEC D1-D5, Dec 8: report only; executables by readlink alone, named from the closed list, else "unknown")
        self.fs.boot()
        self.fs.process(7, b"tini", exe="/usr/bin/tini")
        self.fs.process(9, b"x", exe="/tmp/not-on-the-list")
        self.fs.process(11, b"tini", exe="/usr/bin/tini")
        control = FakeControl({"/v1/agent/abort": [(200, {})]})
        r, _ = self.log_pipe()
        os.set_blocking(r, False)
        self.assertEqual(self.start(control), 3)
        diag = {"pid1": True, "pid1_exe": "unreadable", "others": 3, "exes": ["/usr/bin/tini", "unknown"]}
        self.assertEqual(control.calls[0][2], {"bootToken": TOKEN, "reason": "extra-process", "diagnostic": diag})
        line = os.read(r, 4096).decode()
        self.assertEqual(json.loads(line.split(" ", 1)[1]), {"v": 1, "abort": "extra-process", "failed": ["processes"], "diagnostic": diag})
        self.assertNotIn("not-on-the-list", line)

    def test_no_diagnostic_unless_the_processes_check_failed(self):
        self.fs.boot()
        self.fs.write("/etc/rp_environment", b"")
        control = FakeControl({"/v1/agent/abort": [(200, {})]})
        self.log_pipe()
        self.assertEqual(self.start(control), 3)
        self.assertNotIn("diagnostic", control.calls[0][2])

    def test_an_ssh_access_abort_sends_the_ssh_diagnostic(self):
        # (v0.4.3, SEC Dec 9: the ssh check's sub-check, home class and counts, in the body and the log line)
        self.fs.boot()
        self.fs.write("/root/.ssh/authorized_keys", b"ssh-ed25519 AAAA provider@example.com\n")
        control = FakeControl({"/v1/agent/abort": [(200, {})]})
        r, _ = self.log_pipe()
        os.set_blocking(r, False)
        self.assertEqual(self.start(control), 3)
        diag = {"ssh": {"sshd": False, "port22": False, "keys_root": 1, "keys_other": 0, "mount_root": 0,
                        "mount_other": 0, "unreadable": False}}
        self.assertEqual(control.calls[0][2], {"bootToken": TOKEN, "reason": "ssh-access", "diagnostic": diag})
        line = os.read(r, 4096).decode()
        self.assertEqual(json.loads(line.split(" ", 1)[1]), {"v": 1, "abort": "ssh-access", "failed": ["ssh"], "diagnostic": diag})
        self.assertNotIn("example.com", line)

    def test_processes_keeps_its_diagnostic_when_ssh_fails_too(self):
        self.fs.boot()
        self.fs.process(7, b"sshd", exe="/usr/sbin/sshd")  # (fails both: processes is first)
        control = FakeControl({"/v1/agent/abort": [(200, {})]})
        self.log_pipe()
        self.assertEqual(self.start(control), 3)
        self.assertEqual(control.calls[0][2]["reason"], "extra-process")
        self.assertIn("pid1", control.calls[0][2]["diagnostic"])

    def test_the_diagnostic_is_bounded_and_never_reports_an_error_text(self):
        for n in range(2, 2 + 70):
            self.fs.process(n, b"p", exe=("/usr/bin/sleep", "/usr/bin/tail", "/a", "/usr/bin/curl", "/usr/bin/tar", "/usr/bin/xz",
                                         "/usr/bin/flock", "/usr/sbin/cron", "/usr/bin/sudo", "/usr/bin/env")[n % 10])
        d = eradication.processes_diagnostic(self.fs.proc, 1)
        self.assertEqual(d["others"], eradication.DIAGNOSTIC_MAX_OTHERS)
        self.assertEqual(len(d["exes"]), eradication.DIAGNOSTIC_MAX_EXES)
        self.assertEqual(len(set(d["exes"])), len(d["exes"]))
        self.assertTrue(set(d["exes"]) <= set(eradication.DIAGNOSTIC_EXES))
        real = os.readlink

        def denied(path, *a, **k):
            if path.endswith("/5/exe"):
                raise PermissionError(13, "Permission denied: secret-ish detail")
            return real(path, *a, **k)
        with mock.patch.object(os, "readlink", denied):
            d = eradication.processes_diagnostic(self.fs.proc, 1)
        self.assertIn("unreadable", d["exes"])
        self.assertNotIn("Permission", json.dumps(d))
        # (anything unexpected: no diagnostic at all, never a crash)
        with mock.patch.object(os, "listdir", lambda p: (_ for _ in ()).throw(RuntimeError("odd"))):
            self.assertIsNone(eradication.processes_diagnostic(self.fs.proc, 1))

    def test_a_listed_process_without_an_exe_link_is_counted_as_unreadable(self):
        # (Codex on #798: a zombie stays in /proc with no exe link; it made the check fail, so it is counted)
        self.fs.process(7, b"defunct")  # (no exe link)
        d = eradication.processes_diagnostic(self.fs.proc, 1)
        self.assertEqual((d["others"], d["exes"]), (1, ["unreadable"]))
        # (one that has really gone, its directory with it, is skipped)
        shutil.rmtree("%s/7" % self.fs.proc)
        d = eradication.processes_diagnostic(self.fs.proc, 1)
        self.assertEqual((d["others"], d["exes"]), (0, []))

    def pid1_binary(self, fs, name, data, pid1_exe=None, stat_children=()):
        """PID 1 as a real file `name` (under fs.dir) holding `data`; /proc/1/exe links to it.  Returns its sha256."""
        import hashlib
        os.makedirs(fs.dir + "/bin", exist_ok=True)
        path = fs.dir + "/bin/" + name
        with open(path, "wb") as f:
            f.write(data)
        if os.path.lexists(fs.proc + "/1/exe"):
            os.remove(fs.proc + "/1/exe")
        fs.process(1, b"init", exe=path)
        return path, hashlib.sha256(data).hexdigest()

    def stat(self, fs, pid, ppid):
        os.makedirs("%s/%d" % (fs.proc, pid), exist_ok=True)
        with open("%s/%d/stat" % (fs.proc, pid), "w") as f:
            f.write("%d (a (b) c) S %d 0 0\n" % (pid, ppid))

    def allowed_init(self, data=b"docker-init bytes"):
        """The fake docker-init: the pinned path and sha patched to this fixture (the real ones are checked below)."""
        path, sha = self.pid1_binary(self.fs, "docker-init", data)
        self.enterContext(mock.patch.object(eradication, "PID1_INIT_EXE", path))
        self.enterContext(mock.patch.object(eradication, "PID1_INIT_SHA256", (sha,)))
        eradication._pid1_samples.clear()
        return path, sha

    def test_the_pinned_docker_init_is_exact(self):
        # (SEC A1: one path, and the content sha from gpu1's probe, as source constants)
        self.assertEqual(eradication.PID1_INIT_EXE, "/usr/sbin/docker-init")
        self.assertEqual(eradication.PID1_INIT_SHA256, ("ce40746f0d66b0e7dc97042cc9a597a251d460672d70ddac5c67da27b05e0c9d",))
        self.assertIn("/usr/sbin/docker-init", eradication.DIAGNOSTIC_EXES)

    def test_docker_init_as_pid1_with_the_agent_its_only_child_passes(self):
        # (SEC A1-A2: the allowed case; and a child of the agent is fine)
        self.allowed_init()
        self.stat(self.fs, 57, 1)
        self.stat(self.fs, 80, 57)
        self.assertTrue(eradication.check_processes(self.fs.proc, 57, True))

    def test_each_allowance_rule_on_its_own_fails(self):
        # (SEC A4: each rule removed fails; the agent is pid 57)
        cases = {
            "wrong contents, right path": lambda: (self.allowed_init(), self.pid1_binary(self.fs, "docker-init", b"other bytes")),
            "wrong path, right contents": lambda: (self.allowed_init(), self.pid1_binary(self.fs, "tini", b"docker-init bytes")),
            "unreadable exe": lambda: (self.allowed_init(), os.remove(self.fs.proc + "/1/exe")),
            "a second child of PID 1": lambda: (self.allowed_init(), self.stat(self.fs, 90, 1)),
            # (its parent not listed at all, so only the parent rule can catch it)
            "the agent's parent is not PID 1": lambda: (self.allowed_init(), self.stat(self.fs, 57, 40)),
            "a process outside the agent's tree": lambda: (self.allowed_init(), self.stat(self.fs, 91, 92), self.stat(self.fs, 92, 0)),
            "too large to hash": lambda: (self.allowed_init(), self.enterContext(mock.patch.object(eradication, "PID1_HASH_MAX", 4))),
        }
        for name, spoil in cases.items():
            self.fs = Fs()
            self.addCleanup(shutil.rmtree, self.fs.dir, True)
            self.stat(self.fs, 57, 1)
            with self.subTest(name):
                spoil()
                eradication._pid1_samples.clear()
                self.assertFalse(eradication.check_processes(self.fs.proc, 57, True), name)

    def test_an_unexplained_pid1_is_named_by_its_contents_sha256_and_a_plain_basename(self):
        # (SEC P1-P2, A5: whenever PID 1 is someone else and not the allowed init; never its directory or bytes)
        path, sha = self.pid1_binary(self.fs, "rp-init", b"some init")
        d = eradication.processes_diagnostic(self.fs.proc, 7)
        self.assertEqual(d, {"pid1": False, "pid1_exe": "unknown", "others": 1, "exes": ["unknown"],
                             "pid1_exe_sha256": sha, "pid1_exe_base": "rp-init"})
        self.assertNotIn(self.fs.dir, json.dumps(d))

    def test_a_docker_init_with_other_contents_names_its_new_sha(self):
        # (A5's purpose: another host's docker-init fails closed and names its sha)
        # (at the listed path itself, as on a real host: named by the init-path branch, not as "unknown"; Codex, #828)
        init, _ = self.allowed_init()
        path, sha = self.pid1_binary(self.fs, "docker-init", b"another host's build")
        eradication._pid1_samples.clear()
        with mock.patch.object(eradication, "DIAGNOSTIC_EXES", (init, "unknown", "unreadable")):
            d = eradication.processes_diagnostic(self.fs.proc, 7)
        self.assertEqual((d["pid1_exe"], d["pid1_exe_sha256"], d["pid1_exe_base"]), (init, sha, "docker-init"))

    def _swap(self, to):
        link = self.fs.proc + "/1/exe"
        os.remove(link)
        os.symlink(to, link)

    def _fresh(self, other_bytes=b"docker-init bytes"):
        """The agent 57 under the allowed init, its child 80, and `other`: a file at another path (default: the
        pinned bytes there).  Returns (init, other)."""
        self.fs = Fs()
        self.addCleanup(shutil.rmtree, self.fs.dir, True)
        self.stat(self.fs, 57, 1)
        self.stat(self.fs, 80, 57)
        init, _ = self.allowed_init()
        other, _ = self.pid1_binary(self.fs, "tini", other_bytes)
        self._swap(init)
        eradication._pid1_samples.clear()
        return init, other

    def test_pid1s_path_and_bytes_come_from_one_executable(self):
        # (Codex, #828 rounds 1 and final, A1: PID 1 changes executables while read.  The pinned path's file has other
        #  bytes; the pinned bytes sit at another path.  The path is the opened file's own (/proc/self/fd) and must be
        #  the one /proc/1/exe named before the open.  "before the open": the open meets the other file; "away and
        #  back": as that, then back to the pinned path before the hash ends; "a lying second read": /proc/1/exe's
        #  readlink always answers the pinned path (PID 1 back at it at every read), while the file opened is the
        #  other.  Each is refused from the one read)
        link = None
        for case in ("before the open", "away and back", "a lying second read"):
            init, other = self._fresh()
            link = self.fs.proc + "/1/exe"
            with open(init, "wb") as f:
                f.write(b"not the pinned bytes")
            real_open, real_read, real_readlink, back = os.open, os.read, os.readlink, []
            patches = [mock.patch.object(os, "open", lambda p, *a, _l=link, _o=other, **k:
                                         (p == _l and self._swap(_o)) or real_open(p, *a, **k))]
            if case == "away and back":
                patches.append(mock.patch.object(os, "read", lambda fd, n, _i=init:
                                                 (not back and back.append(self._swap(_i))) or real_read(fd, n)))
            if case == "a lying second read":
                patches.append(mock.patch.object(os, "readlink", lambda p, *a, _l=link, _i=init, **k:
                                                 _i if p == _l else real_readlink(p, *a, **k)))
            with self.subTest(case), contextlib.ExitStack() as stack:
                for pt in patches:
                    stack.enter_context(pt)
                self.assertFalse(eradication.check_processes(self.fs.proc, 57, True), case)
                self.assertEqual(eradication._pid1_samples[self.fs.proc][2], "unknown", case)
        # (and unswapped, the same fixture passes: the failures above are the swaps')
        self._fresh()
        self.assertTrue(eradication.check_processes(self.fs.proc, 57, True))

    def _during_the_walk(self, change):
        """check_processes with `change()` run once, right after the walk's first process (a race mid-scan)."""
        real, done = eradication._descends, []

        def descends(proc, n, ancestor):
            r = real(proc, n, ancestor)
            if not done:
                done.append(change())
            return r
        with mock.patch.object(eradication, "_descends", descends):
            return eradication.check_processes(self.fs.proc, 57, True)

    def test_pid1_running_another_file_by_the_scans_end_fails(self):
        # (Codex, #828 final round: the allowed init hashed, then PID 1 runs another executable during the scan)
        _, other = self._fresh(b"else")
        self.assertFalse(self._during_the_walk(lambda: self._swap(other)))

    def test_a_second_child_of_pid1_made_during_the_walk_fails(self):
        # (Codex, #828 final round, A2: a process made after the listing, a child of PID 1, alive at the end)
        self._fresh()
        self.assertFalse(self._during_the_walk(lambda: self.stat(self.fs, 90, 1)))

    def test_pid1_unreadable_by_the_scans_end_fails(self):
        # (PID 1's executable can't be told at the end: fail closed, never taken as unchanged)
        self._fresh()
        self.assertFalse(self._during_the_walk(lambda: os.remove(self.fs.proc + "/1/exe")))

    def test_a_process_reparented_after_its_walk_fails(self):
        # (80's parent 70 exits after 80 was walked, so 80 is now PID 1's child: the second scan misses 70)
        self._fresh()
        self.stat(self.fs, 70, 57)
        self.stat(self.fs, 80, 70)

        def reparent():
            shutil.rmtree(self.fs.proc + "/70")
            self.stat(self.fs, 80, 1)
        with mock.patch.object(os, "listdir", lambda p, real=os.listdir: sorted(real(p), key=lambda d: d != "80")):
            self.assertFalse(self._during_the_walk(reparent))

    def test_a_process_reparented_to_pid1_during_the_walk_fails(self):
        # (Codex, #828 round 1, A2: 80's parent 70 exits while 80 is walked; 80 lives on under PID 1.  One scan only)
        self.allowed_init()
        self.stat(self.fs, 57, 1)
        self.stat(self.fs, 80, 70)  # (70 is gone by the time the walk reads it)
        self.assertFalse(eradication.check_processes(self.fs.proc, 57, True))
        # (and a process that itself exits while read is still skipped)
        shutil.rmtree(self.fs.proc + "/80")
        self.assertTrue(eradication.check_processes(self.fs.proc, 57, True))

    def test_a_child_of_pid1_made_while_pid1_is_hashed_is_seen(self):
        # (Codex, #828 round 1: the listing comes after the hash, so a second child made during it is walked)
        self.allowed_init()
        self.stat(self.fs, 57, 1)
        real = eradication._pid1_hash

        def hashing(proc, path):
            self.stat(self.fs, 90, 1)
            return real(proc, path)
        with mock.patch.object(eradication, "_pid1_hash", hashing):
            self.assertFalse(eradication.check_processes(self.fs.proc, 57, True))

    def test_the_hash_reads_at_most_one_byte_past_the_cap(self):
        # (Codex backlog on #828: an over-cap binary is refused after at most PID1_HASH_MAX + 1 bytes)
        self.pid1_binary(self.fs, "big", b"x" * (4096 + 1024))
        read, real = [], os.read
        with mock.patch.object(eradication, "PID1_HASH_MAX", 4096), \
                mock.patch.object(os, "read", lambda fd, n: read.append(len(real(fd, n))) or b"x" * read[-1]):
            eradication._pid1_samples.clear()
            self.assertEqual(eradication._pid1_sample(self.fs.proc)[2], "unknown")
        self.assertLessEqual(sum(read), 4097)

    def test_an_odd_pid1_basename_is_unknown(self):
        for name, base in (("Init", "unknown"), ("a" * 33, "unknown"), ("a b", "unknown"), ("ok.1_2-3", "ok.1_2-3")):
            fs = Fs()
            self.addCleanup(shutil.rmtree, fs.dir)
            self.pid1_binary(fs, name, b"x")
            d = eradication.processes_diagnostic(fs.proc, 7)
            self.assertEqual(d["pid1_exe_base"], base, name)
            self.assertRegex(d["pid1_exe_sha256"], r"\A[0-9a-f]{64}\Z")

    def test_no_naming_for_the_allowed_init_another_listed_exe_or_the_agent_as_pid1(self):
        self.allowed_init()
        self.assertNotIn("pid1_exe_sha256", eradication.processes_diagnostic(self.fs.proc, 7))
        self.assertNotIn("pid1_exe_sha256", eradication.processes_diagnostic(self.fs.proc, 1))
        fs = Fs()
        self.addCleanup(shutil.rmtree, fs.dir, True)
        self.pid1_binary(fs, "tini", b"x")
        with mock.patch.object(eradication, "DIAGNOSTIC_EXES", (fs.dir + "/bin/tini", "unknown", "unreadable")):
            eradication._pid1_samples.clear()
            d = eradication.processes_diagnostic(fs.proc, 7)
        self.assertEqual((d["pid1_exe"], "pid1_exe_sha256" in d), (fs.dir + "/bin/tini", False))

    def test_naming_is_omitted_whole_when_pid1s_bytes_cant_be_hashed(self):
        # (SEC option a: over the cap, or an unreadable /proc/1/exe: both fields omitted)
        self.pid1_binary(self.fs, "rp-init", b"xyz")
        with mock.patch.object(eradication, "PID1_HASH_MAX", 2):
            eradication._pid1_samples.clear()
            d = eradication.processes_diagnostic(self.fs.proc, 7)
        self.assertEqual(("pid1_exe_sha256" in d, "pid1_exe_base" in d), (False, False))
        fs = Fs()
        self.addCleanup(shutil.rmtree, fs.dir, True)
        fs.process(1, b"x")  # (no exe link: unreadable)
        d = eradication.processes_diagnostic(fs.proc, 7)
        self.assertEqual((d["pid1_exe"], "pid1_exe_sha256" in d), ("unreadable", False))

    def test_pid1_is_read_once_for_both_fields(self):
        # (Codex's #718 item: one sample names PID 1 in pid1_exe and in exes)
        self.fs.process(1, b"init", exe="/usr/bin/tini")
        reads, real = [], os.readlink

        def counting(path, *a, **k):
            reads.append(path)
            return real(path, *a, **k)
        with mock.patch.object(os, "readlink", counting):
            d = eradication.processes_diagnostic(self.fs.proc, 7)
        self.assertEqual(d["exes"], ["/usr/bin/tini"])
        self.assertEqual(sum(1 for r in reads if r.endswith("/1/exe")), 1)

    def test_log_line_ignores_sigttou_only_while_it_writes(self):
        import signal as sig
        self.addCleanup(sig.signal, sig.SIGTTOU, sig.signal(sig.SIGTTOU, sig.SIG_DFL))  # (a known handler before)
        before = sig.SIG_DFL
        self.log_pipe()
        during, real = [], os.write
        with mock.patch.object(os, "write", lambda fd, data: during.append(sig.getsignal(sig.SIGTTOU)) or real(fd, data)):
            main.log_line("x")
        self.assertEqual(during, [sig.SIG_IGN])
        self.assertEqual(sig.getsignal(sig.SIGTTOU), before)
        main.log_line(lambda: 1 / 0)  # (a builder that raises loses the line, nothing more)

    def test_the_abort_line_holds_only_closed_list_words(self):
        report = {"checks": [{"name": "env", "ok": False}, {"name": "/root/.bashrc", "ok": False}, {"name": "processes", "ok": True},
                             {"name": "ssh", "ok": "no"}, "junk"]}
        self.assertEqual(eradication.abort_line(report, "env-not-clean"), 'SBGPU-AGENT {"v":1,"abort":"env-not-clean","failed":["env","ssh"]}')
        self.assertEqual(eradication.abort_line(report, "RUNPOD_API_KEY=x"), 'SBGPU-AGENT {"v":1,"abort":"other","failed":["env","ssh"]}')
        self.assertEqual(eradication.abort_line(None, "other"), 'SBGPU-AGENT {"v":1,"abort":"other","failed":[]}')
        # (PID 1's naming goes to control only, never to the provider's log: Codex, #828)
        d = {"pid1": False, "pid1_exe": "unknown", "others": 1, "exes": ["unknown"], "pid1_exe_sha256": "a" * 64,
             "pid1_exe_base": "rp-init"}
        self.assertEqual(eradication.abort_line(None, "extra-process", d),
                         'SBGPU-AGENT {"v":1,"abort":"extra-process","failed":[],"diagnostic":{"pid1":false,'
                         '"pid1_exe":"unknown","others":1,"exes":["unknown"]}}')
        self.assertIn("pid1_exe_base", d)  # (the body's copy is untouched)

    def test_abort_failure_still_stops(self):
        self.fs.boot()
        self.log_pipe()
        self.fs.write("/etc/rp_environment", b"")
        self.assertEqual(self.start(FakeControl({})), 3)

    def test_not_ready_enroll_is_retried(self):
        # (#165: 503 notReady while the provider doesn't show the pod running yet; the same boot token, 5-6 s later)
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(503, {"error": {"code": "notReady"}}), (200, ENROLLED)],
                               "/v1/agent/heartbeat": [(200, {"commands": []})]})
        waits = []
        self.assertEqual(self.start(control, max_beats=1, enroll_sleep=waits.append), 0)
        self.assertEqual([c[0] for c in control.calls], ["/v1/agent/enroll"] * 2 + ["/v1/agent/heartbeat"])
        self.assertEqual(control.calls[0][2], control.calls[1][2])
        self.assertEqual(len(waits), 1)
        self.assertTrue(5 <= waits[0] < 6, waits)

    def test_refused_enroll_stops(self):
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(403, {"error": {"code": "tokenReused"}})]})
        self.assertEqual(self.start(control), 3)
        self.assertEqual(len(control.calls), 1)

    def test_enroll_without_incarnation_or_relay_url_stops(self):
        # (stopped at the enroll itself: nothing else is called)
        for key, value in (("incarnation", None), ("relayUrl", None), ("relayUrl", 7)):
            self.fs.boot()
            bad = dict(ENROLLED)
            if value is None:
                del bad[key]
            else:
                bad[key] = value
            control = FakeControl({"/v1/agent/enroll": [(200, bad)]})
            self.assertEqual(self.start(control), 3, (key, value))
            self.assertEqual(len(control.calls), 1, (key, value))

    def test_bad_or_missing_boot_json(self):
        self.assertEqual(self.start(FakeControl({})), 3)
        self.fs.boot(mode="pod")
        with self.assertRaises(main.BootError):
            main.read_boot(self.fs.root)
        # A complete boot.json, padded past the cap, is refused for its size alone.
        self.fs.boot()
        path = self.fs.root + "/run/sbgpu/boot.json"
        with open(path, "rb") as f:
            good = f.read()
        self.fs.write("/run/sbgpu/boot.json", good + b" " * (main.BOOT_JSON_MAX - len(good)))
        self.assertEqual(main.read_boot(self.fs.root)["mode"], "container")
        self.fs.write("/run/sbgpu/boot.json", good + b" " * (main.BOOT_JSON_MAX + 1 - len(good)))
        with self.assertRaises(main.BootError):
            main.read_boot(self.fs.root)
        self.assertFalse(os.path.exists(path))

    def test_boot_json_provider(self):
        # (absent: RunPod's, from a launcher older than the table; on the table: kept; anything else: refused, and removed)
        self.fs.boot()
        self.assertEqual(main.read_boot(self.fs.root)["provider"], "runpod")
        for p in ("runpod", "vast"):
            self.fs.boot(provider=p)
            self.assertEqual(main.read_boot(self.fs.root)["provider"], p)
        for bad in ("shadeform", "", "VAST", None, 1, ["vast"]):
            self.fs.boot(provider=bad)
            with self.assertRaises(main.BootError, msg=repr(bad)):
                main.read_boot(self.fs.root)
            self.assertFalse(os.path.exists(self.fs.root + "/run/sbgpu/boot.json"))

    def test_unknown_provider_never_enrolls(self):
        self.fs.boot(provider="shadeform")
        control = FakeControl({})
        self.assertEqual(self.start(control), 3)
        self.assertEqual(control.calls, [])

    def test_no_subprocess_before_the_checks_return(self):
        # (container mode: the eradication checks see the container as the launcher left it; nothing the agent runs,
        #  nvidia-smi included, may exist before they return (sec2, Dec 10: the C3 parent-0 process, unexplained).
        #  Every way to make a process is watched: subprocess's _fork_exec (which owned.Popen and owned.run go through
        #  too), os.fork, os.posix_spawn(p) and os.system (Codex and sec2 on #962))
        import subprocess
        events = []
        real_checks = eradication.run_checks

        def checks(*a, **k):
            events.append("checks")
            try:
                return real_checks(*a, **k)
            finally:
                events.append("checked")

        def watch(name, real):
            def spy(*a, **k):
                events.append(name)
                return real(*a, **k)
            return spy

        def gpu(*a, **k):
            events.append("gpu")
            return no_gpu(*a, **k)
        spies = [mock.patch.object(eradication, "run_checks", checks),
                 mock.patch.object(subprocess, "_fork_exec", watch("spawn", subprocess._fork_exec)),
                 mock.patch.object(os, "fork", watch("spawn", os.fork)),
                 mock.patch.object(os, "posix_spawn", watch("spawn", os.posix_spawn)),
                 mock.patch.object(os, "posix_spawnp", watch("spawn", os.posix_spawnp)),
                 mock.patch.object(os, "system", watch("spawn", os.system))]
        for enroll in ((200, ENROLLED), (403, {})):
            events.clear()
            self.fs.boot()
            control = FakeControl({"/v1/agent/enroll": [enroll], "/v1/agent/heartbeat": [(200, {"commands": []})]})
            with contextlib.ExitStack() as stack:
                for s_ in spies:
                    stack.enter_context(s_)
                self.start(control, max_beats=1, run_gpu=gpu)
            self.assertEqual(events[:2], ["checks", "checked"], (enroll, events))
            self.assertIn("gpu", events, enroll)
        # (and a failed check runs nothing at all)
        events.clear()
        self.fs.boot()
        self.fs.write("/etc/rp_environment", b"")
        with contextlib.ExitStack() as stack:
            for s_ in spies:
                stack.enter_context(s_)
            self.start(FakeControl({"/v1/agent/abort": [(200, {})]}), run_gpu=gpu)
        self.assertEqual(events, ["checks", "checked"])

    def test_the_order_test_sees_the_agents_own_process_wrapper(self):
        # (Codex backlog on #962: a child made through owned.run before the checks must be seen as a spawn)
        import subprocess
        for name, mod in (("_fork_exec", subprocess), ("posix_spawn", os)):
            seen, real = [], getattr(mod, name)
            with mock.patch.object(mod, name, lambda *a, **k: seen.append(1) or real(*a, **k)):
                owned.run(["true"])
            if seen:
                break
        self.assertEqual(seen, [1])  # (whichever way this Python spawns, the spy sees it)

    def test_vast_boot_checks_vasts_key_name(self):
        self.fs.boot(provider="vast")
        self.fs.write("/etc/environment", b"CONTAINER_API_KEY=x\n")
        control = FakeControl({"/v1/agent/abort": [(200, {})]})
        self.assertEqual(self.start(control), 3)
        self.assertEqual(control.calls, [("/v1/agent/abort", control.calls[0][1], {"bootToken": TOKEN, "reason": "key-file"})])

    def test_empty_provider_machine_id_is_sent_as_null(self):
        self.fs.boot(providerMachineId="")
        control = FakeControl({"/v1/agent/enroll": [(403, {})]})
        self.start(control)
        self.assertIsNone(control.calls[0][2]["providerMachineId"])

    def test_pid_1_reaps_orphans_after_each_heartbeat(self):
        # (Codex auto-review on #205 at 00a56b2, finding 3: as PID 1 the heartbeat loop calls owned.reap(), and only
        # as PID 1)
        for pid, expected in ((1, 2), (4242, 0)):
            reaps = []
            control = Control("https://control.example.com", FakeControl({"/v1/agent/heartbeat": [(200, {"commands": []})]}))
            control.token = "agent-tok-1"
            agent = main.Agent(control, ENROLLED, sleep=lambda s: None)
            with mock.patch.object(main.os, "getpid", lambda: pid), mock.patch.object(main.owned, "reap", lambda: reaps.append(1)):
                agent.run(max_beats=2)
            self.assertEqual(len(reaps), expected, pid)

    def test_heartbeat_refused_stops(self):
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(401, {"error": {"code": "unauthorized"}})]})
        self.assertEqual(self.start(control, max_beats=5), 3)

    def test_heartbeat_errors_back_off_then_recover(self):
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)],
                               "/v1/agent/heartbeat": [(503, b"busy"), (500, {}), (500, {}), (200, {"commands": []})]})
        self.assertEqual(self.start(control, max_beats=4), 0)
        self.assertEqual(self.sleeps, [1, 2, 4, 30])

    def test_commands(self):
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)],
                               "/v1/agent/heartbeat": [(200, {"commands": [{"id": "cmd_1", "op": "save"}, {"id": "cmd_1", "op": "save"}, {"id": "cmd_x", "op": "dance"}]}),
                                                       (200, {"commands": [{"id": "cmd_2", "op": "stop"}]})],
                               "/v1/agent/save-status": [(200, {"ok": True})]})
        self.assertEqual(self.start(control, max_beats=10), 0)
        self.assertEqual([c[0] for c in control.calls].count("/v1/agent/heartbeat"), 2, "a stop ends the loop")
        status = [c[2] for c in control.calls if c[0] == "/v1/agent/save-status"]
        self.assertEqual([s["commandId"] for s in status], ["cmd_1", "cmd_2"])
        self.assertEqual(status[0]["save"]["state"], "failed")

    def test_revoke(self):
        self.fs.boot()
        control = FakeControl({"/v1/agent/enroll": [(200, ENROLLED)], "/v1/agent/heartbeat": [(200, {"commands": [{"id": "c", "op": "revoke"}]})]})
        self.assertEqual(self.start(control, max_beats=10), 3)

    def test_heartbeat_interval_is_clamped(self):
        for given, used in ((1, 5), (10_000, 300), ("30", 30), (45, 45)):
            agent = main.Agent(Control("https://control.example.com", FakeControl({})), dict(ENROLLED, heartbeatSeconds=given))
            self.assertEqual(agent.heartbeat_s, used, given)


class ControlTest(unittest.TestCase):
    def test_the_storage_credentials_request(self):
        # (#275's campaign: POST /v1/agent/storage-credentials, body exactly {incarnation, purpose}, the agent's token)
        sent = []

        def transport(method, url, headers, body, timeout):
            sent.append((method, url, headers.get("authorization"), json.loads(body)))
            return 200, b'{}'
        c = Control("https://control.example.com", transport)
        c.token = "agent-tok"
        c.storage_credentials(7, "final")
        c.storage_credentials(1, "restore")  # (each call's own arguments, not fixed ones)
        url = "https://control.example.com/v1/agent/storage-credentials"
        self.assertEqual(sent, [("POST", url, "Bearer agent-tok", {"incarnation": 7, "purpose": "final"}),
                                ("POST", url, "Bearer agent-tok", {"incarnation": 1, "purpose": "restore"})])

    def test_the_restore_point_request(self):
        # (gpu1's #272: POST /v1/agent/restore-point, body exactly {incarnation}, the agent's token)
        sent = []

        def transport(method, url, headers, body, timeout):
            sent.append((method, url, headers.get("authorization"), json.loads(body)))
            return 200, b'{"snapshotId": null}'
        c = Control("https://control.example.com", transport)
        c.token = "agent-tok"
        self.assertEqual(c.restore_point(7), {"snapshotId": None})
        self.assertEqual(sent, [("POST", "https://control.example.com/v1/agent/restore-point", "Bearer agent-tok",
                                 {"incarnation": 7})])

    def test_a_repeated_key_is_no_answer(self):
        # (Codex auto-review at 1a1de10, 3: {"snapshotId": X, "snapshotId": null} is refused, never read as its last)
        dup = b'{"snapshotId": "' + b"cd" * 32 + b'", "snapshotId": null}'
        c = Control("https://control.example.com", lambda *a: (200, dup))
        c.token = "agent-tok"
        with self.assertRaises(ControlError):
            c.restore_point(7)
        nested = b'{"a": {"x": 1, "x": 2}}'
        with self.assertRaises(ControlError):
            Control("https://control.example.com", lambda *a: (200, nested)).enroll({})

    def test_https_only(self):
        with self.assertRaises(ControlError) as e:
            Control("http://127.0.0.1:9").enroll({})
        self.assertIn("must be https", str(e.exception))

    def test_oversized_and_non_json_answers(self):
        cap = 1024 * 1024
        fits = b'{"agentToken":"t","pad":"' + b"x" * (cap - 27) + b'"}'
        self.assertEqual(len(fits), cap)
        self.assertEqual(Control("https://control.example.com", lambda *a: (200, fits)).enroll({})["agentToken"], "t")
        for status, body in ((200, fits[:-2] + b'x"}'), (200, b"not json"), (200, b"[1]")):
            c = Control("https://control.example.com", lambda *a, s=status, b=body: (s, b))
            with self.assertRaises(ControlError):
                c.enroll({})

    def test_error_status_is_kept(self):
        c = Control("https://control.example.com", lambda *a: (403, b'{"error":{"code":"forbidden"}}'))
        with self.assertRaises(ControlError) as e:
            c.enroll({})
        self.assertTrue(e.exception.refused)

    def test_calls_need_a_token(self):
        with self.assertRaises(ControlError):
            Control("https://control.example.com", lambda *a: (200, b"{}")).heartbeat({})

    def test_malformed_commands_are_dropped(self):
        c = Control("https://control.example.com", lambda *a: (200, json.dumps({"commands": [{"id": 1, "op": "stop"}, {"id": "a"}, "x", {"id": "b", "op": "save"}]}).encode()))
        c.token = "t"
        self.assertEqual(c.heartbeat({}), [{"id": "b", "op": "save"}])


class GpuInfoTest(unittest.TestCase):
    def run_with(self, stdout, rc=0):
        class R:
            returncode = rc
        R.stdout = stdout
        return main.gpu_info(lambda *a, **k: R)

    def test_parse(self):
        self.assertEqual(self.run_with("NVIDIA L4, 23034\nNVIDIA L4, 23034\n"), {"name": "NVIDIA L4", "count": 2, "memoryMiB": 23034})
        self.assertIsNone(self.run_with(""))
        self.assertIsNone(self.run_with("NVIDIA L4, n/a\n"))
        self.assertIsNone(self.run_with("NVIDIA L4, 1\n", rc=9))
        self.assertIsNone(main.gpu_info(no_gpu))


if __name__ == "__main__":
    unittest.main()
