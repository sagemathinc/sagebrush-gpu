"""The agent host's start (host.py): the machine id, host.json, the pairing and its deadline, the host's run.  Real
children of the test process only, as the test's own user (no user switch): a stand-in for sagebrush-agent."""

import hashlib
import json
import shutil
import os
import stat
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import hostinstall, pins  # noqa: E402
from sbgpu_agent import host, hoststop, owned  # noqa: E402
from sbgpu_agent import provision as prov  # noqa: E402
from sbgpu_agent.control import Control, ControlError  # noqa: E402

NOW_MS = 1_796_000_000_000  # (a fixed "now" for the code lines' expiry)

# (the stand-in: `host --user pair --no-tty --fleet <fp> --service <origin>` behaves by the fleet fingerprint;
#  `host --user run` by the file run-mode in its HOME, its status lines on stderr as the pinned host's)
STAND_IN = textwrap.dedent('''\
    #!%s
    import json, os, signal, sys, time
    a = sys.argv[1:]
    if a[:3] == ["host", "--user", "save"]:  # (#280's save-only run, by the file save-mode in its HOME)
        home = os.environ["HOME"]
        mode = open(home + "/save-mode").read()
        say = lambda s: print(s, file=sys.stderr, flush=True)
        took = [os.path.exists(home + "/shm/save.json"), os.path.exists(home + "/stop.json")]
        for f in ("/shm/save.json", "/stop.json"):  # (taken on every path, as the real run once it holds the lock)
            if os.path.exists(home + f):
                os.unlink(home + f)
        open(home + "/save-took", "w").write(json.dumps(took))
        if mode == "saved":
            say('{"v":1,"saving":{"done_bytes":5}}')
            say('{"v":1,"saved":{"snapshot":"' + "ab" * 32 + '","bytes":9,"uploaded_bytes":9,"uploads_peak":1}}')
            sys.exit(0)
        if mode == "saved-then-4":  # (a saved line, then exit 4: no proof the save stands)
            say('{"v":1,"saved":{"snapshot":"' + "ab" * 32 + '","bytes":9,"uploaded_bytes":9,"uploads_peak":1}}')
            sys.exit(4)
        if mode == "saved-then-hangs":  # (a saved line, then it never ends: killed at its ceiling)
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            say('{"v":1,"saved":{"snapshot":"' + "ab" * 32 + '","bytes":9,"uploaded_bytes":9,"uploads_peak":1}}')
            time.sleep(60); sys.exit(0)
        if mode == "escapes-then-saved":  # (a descendant leaves its session holding the output; saved, exit 0)
            g = os.fork()
            if g == 0:
                os.setsid(); time.sleep(60); os._exit(0)
            open(home + "/escaped", "w").write(str(g))
            say('{"v":1,"saved":{"snapshot":"' + "ab" * 32 + '","bytes":9,"uploaded_bytes":9,"uploads_peak":1}}')
            sys.exit(0)
        if mode == "silent-ignores-term":
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            time.sleep(60); sys.exit(0)
        if mode in ("locked", "lock_lost"):
            say('{"v":1,"save_failed":"error","reason":"' + mode + '"}'); sys.exit(3)
        if mode == "containment":
            say('{"v":1,"containment":"unproven"}'); sys.exit(3)
        if mode in ("not_restored", "no_key", "storage", "over_quota"):
            say('{"v":1,"save_failed":"' + mode + '"}'); sys.exit(4)
        time.sleep(30); sys.exit(0)  # (silent: cut at its ceiling)
    if a[:3] == ["host", "--user", "run"]:
        mode = open(os.environ["HOME"] + "/run-mode").read()
        say = lambda s: print(s, file=sys.stderr, flush=True)
        if mode == "up":
            say('{"v":1,"warning":"audit_unanchored"}'); say("not json"); say('{"v":2,"state":"PAIRED"}')
            say('{"v":1,"state":"PAIRED","serving":true}'); time.sleep(30); sys.exit(0)
        if mode == "failed":
            say('{"v":1,"failed":"error"}'); time.sleep(30); sys.exit(17)
        if mode == "refused":
            say('{"v":1,"refused":"identity_broken"}'); sys.exit(3)
        if mode == "noise-then-refused":  # (lines that aren't a state come first: none of them is a start)
            say('{"v":1,"containment":"unproven"}'); say("not json"); say('{"v":1,"refused":"busy"}'); sys.exit(3)
        if mode == "exits":
            sys.exit(17)
        if mode == "restores":  # (waits for its key, then restores, each line within the 1 s limit; 2 s in all)
            say('{"v":1,"restoring":"waiting_for_key"}')
            for i in range(5):
                time.sleep(0.4); say('{"v":1,"restoring":{"done_bytes":%%d,"total_bytes":null}}' %% i)
            say('{"v":1,"restored":{"snapshot":"s1","bytes":9}}'); say('{"v":1,"state":"PAIRED","serving":true}')
            time.sleep(30); sys.exit(0)
        if mode == "restore-fails":
            say('{"v":1,"restoring":"waiting_for_key"}'); say('{"v":1,"restore_failed":"storage"}'); sys.exit(4)
        if mode in ("restored-then-exits", "up-then-exits"):  # (a restore's end, or its state too, then it exits;
            say('{"v":1,"restored":{"snapshot":"%%s","bytes":9}}' %% ("ef" * 32))  # its pid marked first)
            if mode == "up-then-exits":
                say('{"v":1,"state":"PAIRED","serving":true}')
            open(os.environ["HOME"] + "/printed", "w").write(str(os.getpid())); sys.exit(0)
        if mode == "up-then-marked":  # (its state (it serves from here), then a mark the test waits for)
            say('{"v":1,"state":"PAIRED","serving":true}')
            open(os.environ["HOME"] + "/printed", "w").close(); time.sleep(30); sys.exit(0)
        if mode == "restored-then-marked":  # (its restore's end, then a mark the test waits for; no state line)
            say('{"v":1,"restored":{"snapshot":"%%s","bytes":9}}' %% ("ef" * 32))
            open(os.environ["HOME"] + "/printed", "w").close(); time.sleep(30); sys.exit(0)
        if mode == "malformed-restoring":  # (restoring lines the table rejects, for 3 s, then its state)
            for i in range(10):
                say('{"v":1,"restoring":"unknown"}'); time.sleep(0.3)
            say('{"v":1,"state":"PAIRED","serving":true}'); time.sleep(30); sys.exit(0)
        if mode == "restoring-then-silent":
            say('{"v":1,"restoring":"waiting_for_key"}'); time.sleep(30); sys.exit(0)
        if mode == "long-then-state":  # (one line: 4,097 x's, then a state record as its tail)
            say("x" * 4097 + '{"v":1,"state":"PAIRED"}'); time.sleep(30); sys.exit(0)
        if mode == "at-limit-then-state":  # (a line of exactly 4,096 bytes, then a state record on its own line)
            say("x" * 4096); say('{"v":1,"state":"PAIRED"}'); time.sleep(30); sys.exit(0)
        if mode == "failed-with-grandchild":  # (a grandchild in its group, then a failure: the start kills the group)
            g = os.fork()
            if g == 0:
                time.sleep(60); os._exit(0)
            with open(os.environ["HOME"] + "/run-grandchild", "w") as f:
                f.write(str(g))
            say('{"v":1,"failed":"error"}'); time.sleep(60); sys.exit(17)
        if mode == "up-then-long":  # (up; then a line past the limit whose tail looks like a record)
            say('{"v":1,"state":"PAIRED","serving":true}'); time.sleep(0.2); say("x" * 5000 + '{"v":1,"fake":true}')
            time.sleep(30); sys.exit(0)
        if mode == "up-then-exits":  # (says its state, then exits at once)
            say('{"v":1,"state":"PAIRED","serving":true}'); sys.exit(17)
        if mode == "silent-escapes":  # (a descendant leaves the group holding its output; it never says its state)
            g = os.fork()
            if g == 0:
                os.setsid(); time.sleep(60); os._exit(0)
            with open(os.environ["HOME"] + "/escaped", "w") as f:
                f.write(str(g))
            time.sleep(30); sys.exit(0)
        if mode == "up-escapes-then-exits":  # (its state; a descendant leaves the group holding its output; it exits)
            g = os.fork()
            if g == 0:
                os.setsid(); time.sleep(60); os._exit(0)
            with open(os.environ["HOME"] + "/escaped", "w") as f:
                f.write(str(g))
            say('{"v":1,"state":"PAIRED","serving":true}')
            open(os.environ["HOME"] + "/printed", "w").write(str(os.getpid())); sys.exit(0)
        time.sleep(30); sys.exit(0)  # (silent: never says its state)
    fp = a[a.index("--fleet") + 1]
    code = '{"v":1,"pairing":{"code":"ABCD-EF12","host_fingerprint":"aadq-4fi4-emvd-cob7-izgv","expires_ms":%%d}}' %% %d
    if fp == "paired":
        print(code, flush=True); print('{"v":1,"paired":true}', flush=True); sys.exit(0)
    if fp == "paired-v-true":  # (malformed: v must be the integer 1)
        print('{"v":true,"paired":true}', flush=True); sys.exit(0)
    if fp == "paired-one":  # (malformed: paired must be true itself)
        print('{"v":1,"paired":1}', flush=True); sys.exit(0)
    if fp == "two-codes":  # (two code lines in one write, then it stays)
        sys.stdout.write(code + "\\n" + code + "\\n"); sys.stdout.flush(); time.sleep(60); sys.exit(0)
    if fp == "closes-then-ends":  # (closes its output at once, then ends on its own a little later)
        os.close(1); time.sleep(0.2); sys.exit(0)
    if fp == "code-then-ends":  # (a code, then it ends on its own a little later)
        print(code, flush=True); time.sleep(0.6); sys.exit(0)
    if fp == "escapes-holding-output":  # (a descendant leaves the group (setsid) and keeps its output open)
        g = os.fork()
        if g == 0:
            os.setsid(); time.sleep(60); os._exit(0)
        with open(os.environ["HOME"] + "/escaped", "w") as f:
            f.write(str(g))
        print(code, flush=True); time.sleep(60); sys.exit(0)
    if fp == "paired-then-closes":  # (paired, then it closes its output and ends a little later, with 0)
        print('{"v":1,"paired":true}', flush=True); os.close(1); time.sleep(0.6); sys.exit(0)
    if fp == "code-then-closes":  # (a code, then it closes its output and stays)
        print(code, flush=True); os.close(1); time.sleep(60); sys.exit(0)
    if fp == "already":
        print('{"v":1,"paired":true}', flush=True); sys.exit(0)
    if fp == "fails":
        print(code, flush=True); sys.exit(4)
    if fp == "paired-then-fails":
        print('{"v":1,"paired":true}', flush=True); sys.exit(1)
    if fp == "hangs":
        print(code, flush=True)
        g = os.fork()
        if g:
            with open(os.environ["HOME"] + "/grandchild", "w") as f:
                f.write(str(g))
        if g == 0:
            time.sleep(60); os._exit(0)  # (a grandchild in the same group: the deadline kills it too)
        time.sleep(60); sys.exit(0)
    if fp == "long-line":
        sys.stdout.write("x" * 10000); sys.stdout.flush(); time.sleep(60)
    if fp == "long-complete":  # (a whole line, newline and all, past the limit)
        print('{"v":1,"pairing":{"code":"ABCD-EF12","host_fingerprint":"aadq","expires_ms":%%d},"pad":"%%s"}'
              %% (%d, "x" * 5000), flush=True)
        print('{"v":1,"paired":true}', flush=True); sys.exit(0)
    if fp == "bad-lines":
        print("not json"); print('{"v":2,"pairing":{"code":"ABCD-EF12","host_fingerprint":"x","expires_ms":%d}}')
        print('{"v":1,"pairing":{"code":"abcd-ef12","host_fingerprint":"x","expires_ms":%d}}')
        print('{"v":2,"paired":true}'); sys.exit(0)
    sys.exit(9)
''' % (sys.executable, NOW_MS + 10 * 60_000, NOW_MS + 10 * 60_000, NOW_MS + 10 * 60_000, NOW_MS + 10 * 60_000))


def fake_run(record, value=None):
    """A stand-in for host.run: the start, under the launcher's guard, is `record(member)`."""
    def do_run(m, guard, **kw):
        with guard():
            record(m)
        return value
    return do_run


def member(home):
    return prov.Member(prov.MEMBER_NAME, os.getuid(), os.getgid(), home)


class HeldSaveTest(unittest.TestCase):
    """#280: a held save, the host's save-only run as the member, with a fresh final credential per command."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.agent = os.path.join(self.tmp, "sagebrush-agent")
        with open(self.agent, "w") as f:
            f.write(STAND_IN)
        os.chmod(self.agent, 0o755)
        self.before = set(owned.OWNED)
        self.cred = {"accessKeyId": "AKID", "secretAccessKey": "SECRET", "sessionToken": "TOKEN",
                     "endpoint": "https://r2.example.com", "bucket": "b", "prefix": "p/prj_x/m/mbr_x/mch_x/",
                     "purpose": "final", "actions": ["get", "head", "list", "put"],
                     "expiresAt": "2026-12-03T10:00:00.000Z"}

    def save_once(self, mode, deadline_s=30, grace=1):
        with open(os.path.join(self.tmp, "save-mode"), "w") as f:
            f.write(mode)
        progress = []
        result = host.save_once(member(self.tmp), self.cred, int(time.time() * 1000) + deadline_s * 1000,
                                switch=False, agent=self.agent, grace=grace, on_progress=lambda d, st: progress.append(d),
                                stop_path=os.path.join(self.tmp, "stop.json"),
                                credential_path=os.path.join(self.tmp, "shm", "save.json"))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "shm", "save.json")), mode)  # (never left behind)
        self.assertEqual(set(owned.OWNED) - self.before, set(), mode)  # (the run's group ended and reaped)
        return result, progress

    def test_each_outcome_of_the_save_only_run(self):
        result, progress = self.save_once("saved")
        self.assertEqual(result["state"], "saved")
        self.assertEqual(result["record"]["snapshot"], "ab" * 32)
        self.assertEqual(progress, [5])
        with open(os.path.join(self.tmp, "save-took")) as f:
            self.assertEqual(json.loads(f.read()), [True, True])  # (both handoff files written fresh for it)
        self.assertEqual(host.final_save(dict(result, attempted=True), True, NOW_MS)["state"], "idle")
        for mode, word in (("locked", "unreadable"), ("lock_lost", "unreadable"), ("containment", "unreadable"),
                           ("not_restored", "unreadable"), ("no_key", "unreadable"), ("storage", "credentials"),
                           ("over_quota", "quota")):
            result, _ = self.save_once(mode)
            save = host.final_save(dict(result, attempted=True), True, NOW_MS)
            self.assertEqual((save["state"], save["error"]), ("failed", word), mode)
        self.assertEqual(self.save_once("not_restored")[0], {"state": "failed", "word": "not_restored"})

    def test_a_run_cut_at_its_ceiling_has_its_group_killed(self):
        t0 = time.monotonic()
        result, _ = self.save_once("silent", deadline_s=1, grace=1)
        self.assertEqual(result["state"], "cut")
        self.assertLess(time.monotonic() - t0, 10)
        self.assertEqual(host.final_save(dict(result, attempted=True), True, NOW_MS)["error"], "deadline")

    def test_a_saved_line_counts_only_with_exit_0(self):
        # (Codex auto-review at 62667a9, 3: the host's protocol: done only with exit 0)
        for mode in ("saved-then-4", "saved-then-hangs"):
            result, _ = self.save_once(mode, deadline_s=1, grace=1)
            self.assertEqual(result, {"state": "failed", "word": "error"}, mode)

    def test_a_run_ignoring_sigterm_is_killed_at_its_ceiling(self):
        # (Codex auto-review at 62667a9, 5: SIGKILL at the ceiling, never a SIGTERM grace first)
        t0 = time.monotonic()
        result, _ = self.save_once("silent-ignores-term", deadline_s=1, grace=0.5)
        self.assertEqual(result["state"], "cut")
        self.assertLess(time.monotonic() - t0, 2.5)  # (ceiling 1.5 s; a SIGTERM grace first would add 2 s)

    def test_a_descendant_holding_the_output_never_stalls_the_end(self):
        # (Codex auto-review at 62667a9, 4: the run has exited, a descendant holds its output: the answer and the
        # handoff's removal never wait on that pipe)
        t0 = time.monotonic()
        try:
            with open(os.path.join(self.tmp, "save-mode"), "w") as f:
                f.write("escapes-then-saved")
            result = host.save_once(member(self.tmp), self.cred, int(time.time() * 1000) + 30_000, switch=False,
                                    agent=self.agent, grace=1, stop_path=os.path.join(self.tmp, "stop.json"),
                                    credential_path=os.path.join(self.tmp, "shm", "save.json"))
            self.assertEqual(result["state"], "saved")
            self.assertFalse(os.path.exists(os.path.join(self.tmp, "shm", "save.json")))
            self.assertLess(time.monotonic() - t0, 10)
        finally:
            with open(os.path.join(self.tmp, "escaped")) as f:
                escaped = int(f.read())
            try:
                os.kill(escaped, 9)  # (this test's own descendant, by its recorded pid)
            except ProcessLookupError:
                pass

    def test_a_run_that_cant_start_is_failed(self):
        result = host.save_once(member(self.tmp), self.cred, int(time.time() * 1000) + 30_000, switch=False,
                                agent=os.path.join(self.tmp, "nonexistent"), stop_path=os.path.join(self.tmp, "stop.json"),
                                credential_path=os.path.join(self.tmp, "shm", "save.json"))
        self.assertEqual(result, {"state": "failed", "word": "error"})
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "shm", "save.json")))

    def test_held_saver_credential_then_run(self):
        reports, runs = [], []

        class C:
            def __init__(self, refuse=False):
                self.refuse, self.asked = refuse, []

            def storage_credentials(self, incarnation, purpose):
                self.asked.append((incarnation, purpose))
                if self.refuse:
                    raise ControlError(503, "no")
                return {"expiresAt": "x"}

        class Checked:
            expires_at = (NOW_MS + 3_600_000) / 1000

        def save(member_, cred, deadline, on_progress=None):
            runs.append((cred, deadline))
            on_progress(7, False)
            return {"state": "saved", "record": {"snapshot": "cd" * 32}}
        c = C()
        held = host.held_saver(c, 4, hooks={"save": lambda *a: reports.append(a)}, now_ms=lambda: NOW_MS,
                               check=lambda answer, purpose: Checked(), save=save)
        result = held(member(self.tmp))
        self.assertEqual(c.asked, [(4, "final")])  # (a fresh final credential for each held save)
        self.assertEqual(runs, [({"expiresAt": "x"}, NOW_MS + 3_600_000 - 60_000)])
        self.assertEqual(result["save"]["state"], "idle")
        self.assertEqual(result["save"]["snapshotId"], "cd" * 32)
        self.assertEqual([r[0] for r in reports], ["saving", "saving", "idle"])
        # (control refuses the credential: failed "credentials", no run, still held)
        runs.clear()
        held = host.held_saver(C(refuse=True), 4, now_ms=lambda: NOW_MS, check=lambda a, p: Checked(), save=save)
        result = held(member(self.tmp))
        self.assertEqual(runs, [])
        self.assertEqual((result["save"]["state"], result["save"]["error"]), ("failed", "credentials"))
        # (Codex auto-review at 62667a9, 1: control mints no new final credential while one lives past 90 s, so
        # the live one (the stop's) is reused, and a new one is asked only near its end)
        runs.clear()
        c = C()
        live = {"answer": {"live": 1}, "expires_ms": NOW_MS + 30 * 60_000}
        held = host.held_saver(c, 4, now_ms=lambda: NOW_MS, check=lambda a, p: Checked(), save=save, last_final=live)
        self.assertEqual(held(member(self.tmp))["save"]["state"], "idle")
        self.assertEqual(c.asked, [])
        self.assertEqual(runs, [({"live": 1}, NOW_MS + 30 * 60_000 - 60_000)])
        live["expires_ms"] = NOW_MS + 89_000  # (within control's renewal window: a new one)
        held(member(self.tmp))
        self.assertEqual(c.asked, [(4, "final")])
        self.assertEqual(live["answer"], {"expiresAt": "x"})
        # (Codex 7 and sec2 N2: a credential ending within a minute of the answer's arrival, or an answer that comes
        # past that cutoff: no run, failed "credentials")
        for expires_s, arrives_ms in ((NOW_MS + 50_000) / 1000, 0), ((NOW_MS + 65_000) / 1000, 8_000):
            runs.clear()
            clock = [NOW_MS]

            class Soon:
                expires_at = expires_s

            class Slow(C):
                def storage_credentials(self, incarnation, purpose):
                    clock[0] += arrives_ms
                    return {"expiresAt": "soon"}
            held = host.held_saver(Slow(), 4, now_ms=lambda: clock[0], check=lambda a, p: Soon(), save=save)
            result = held(member(self.tmp))
            self.assertEqual(runs, [], arrives_ms)
            self.assertEqual(result["save"]["error"], "credentials")
        # (Codex 6: the hold ended while the credential was asked for: no run)
        runs.clear()
        held = host.held_saver(C(), 4, now_ms=lambda: NOW_MS, check=lambda a, p: Checked(), save=save)
        self.assertEqual(held(member(self.tmp), may_run=lambda: False)["save"]["state"], "failed")
        self.assertEqual(runs, [])
        # (a run that breaks off: failed, never saved)
        held = host.held_saver(C(), 4, now_ms=lambda: NOW_MS, check=lambda a, p: Checked(),
                               save=lambda *a, **k: 1 / 0)
        self.assertEqual(held(member(self.tmp))["save"]["error"], "unreadable")


class PairTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.agent = os.path.join(self.tmp, "sagebrush-agent")
        with open(self.agent, "w") as f:
            f.write(STAND_IN)
        os.chmod(self.agent, 0o755)
        self.reports, self.motds = [], []

    def pair(self, fp, deadline_s=20):
        def report(code=None, fpr=None, expires=None, paired=False):
            self.reports.append(("paired",) if paired else (code, fpr, expires))
        return host.pair(member(self.tmp), {"fingerprint": fp, "serviceOrigin": "https://fleet.example.com"}, report,
                         switch=False, now_ms=lambda: NOW_MS, deadline_s=deadline_s, motd=self.motds.append,
                         agent=self.agent)

    def test_a_code_relayed_then_paired(self):
        self.assertTrue(self.pair("paired"))
        self.assertEqual(self.reports, [("ABCD-EF12", "aadq-4fi4-emvd-cob7-izgv", host.iso_ms(NOW_MS + 10 * 60_000)),
                                        ("paired",)])
        self.assertEqual(self.motds, ["aadq-4fi4-emvd-cob7-izgv"])

    def test_the_host_is_named_by_controls_host_name_only_when_it_fits(self):
        # (v0.4.3: "Runs on:" and the card show one name: control's hostName as pair's --name, exactly the service's
        #  rule ^[a-z0-9-]{1,32}$; anything else leaves --name out, so the hostname default applies as before)
        for given, want in (("gpu-a100-7", ["--name", "gpu-a100-7"]), ("a" * 32, ["--name", "a" * 32]), (None, []),
                            ("", []), ("A100", []), ("a b", []), ("a" * 33, []), ("a\n", []), ("--x", []), ("-a", []), ("0-a", ["--name", "0-a"]),
                            (7, []), ("gpu_1", [])):
            seen, real = [], host.owned.Popen

            def popen(argv, *a, **k):
                seen.append(list(argv))
                return real(argv, *a, **k)
            self.reports = []
            host.pair(member(self.tmp), {"fingerprint": "already", "serviceOrigin": "https://fleet.example.com"},
                      lambda *a, **k: None, popen=popen, switch=False, now_ms=lambda: NOW_MS, motd=self.motds.append,
                      agent=self.agent, name=given)
            self.assertEqual(seen[0][9:], want, given)
            self.assertEqual(seen[0][:9], [self.agent, "host", "--user", "pair", "--no-tty", "--fleet", "already",
                                           "--service", "https://fleet.example.com"])

    def test_an_already_paired_host_reports_paired_with_no_code(self):
        # (pair --no-tty runs at every start; a host paired before answers paired at once)
        self.assertTrue(self.pair("already"))
        self.assertEqual(self.reports, [("paired",)])

    def test_a_command_that_fails_is_not_paired(self):
        self.assertFalse(self.pair("fails"))
        self.assertEqual([r[0] for r in self.reports], ["ABCD-EF12"])  # (the code went out; no paired)
        self.assertFalse(self.pair("paired-then-fails"))  # (a paired line but a failing exit: not paired)
        self.assertNotIn(("paired",), self.reports)

    def test_the_deadline_kills_the_whole_group(self):
        # (the fleet2/@sagebrush rule: read until exit, bounded; at the deadline the command's group is killed)
        t0 = time.monotonic()
        before = set(owned.OWNED)
        self.assertFalse(self.pair("hangs", deadline_s=1.5))
        self.assertLess(time.monotonic() - t0, 10)
        self.assertEqual([r[0] for r in self.reports], ["ABCD-EF12"])  # (the code was relayed before the deadline)
        self.assertEqual(set(owned.OWNED) - before, set())
        with open(os.path.join(self.tmp, "grandchild")) as f:
            grandchild = int(f.read())
        for _ in range(100):  # (the grandchild is the test process's orphan now; a zombie or gone means it ended)
            try:
                with open("/proc/%d/stat" % grandchild, "rb") as f:
                    st = f.read()
            except OSError:
                break
            if st[st.rfind(b")") + 2:].split()[0] == b"Z":
                break
            time.sleep(0.05)
        else:
            os.kill(grandchild, 9)
            self.fail("the deadline left the command's grandchild running")

    def test_a_line_past_the_limit_ends_the_read(self):
        t0 = time.monotonic()
        self.assertFalse(self.pair("long-line"))
        self.assertLess(time.monotonic() - t0, 10)

    def test_a_whole_line_past_the_limit_ends_the_read(self):
        # (Codex on #221 at 7abc99f, F3: a newline-terminated 5000-byte line was parsed, relayed and paired)
        self.assertFalse(self.pair("long-complete"))
        self.assertEqual(self.reports, [])

    def test_malformed_lines_are_neither_relayed_nor_paired(self):
        self.assertFalse(self.pair("bad-lines"))
        self.assertEqual(self.reports, [])

    def test_a_missing_command_is_not_paired(self):
        self.agent = os.path.join(self.tmp, "nonexistent")
        self.assertFalse(self.pair("paired"))


class LinesTest(unittest.TestCase):
    def test_the_code_line_is_checked_and_its_expiry_held_to_an_hour(self):
        line = lambda **p: json.dumps({"v": 1, "pairing": dict({"code": "ABCD-EF12", "host_fingerprint": "aadq-4fi4",
                                                                 "expires_ms": NOW_MS + 600_000}, **p)})
        self.assertEqual(host.pairing_line(line(), NOW_MS), ("ABCD-EF12", "aadq-4fi4", host.iso_ms(NOW_MS + 600_000)))
        # (a later expiry is held to an hour from now: @sbgpu/api PAIRING_TTL_MAX_MS)
        self.assertEqual(host.pairing_line(line(expires_ms=NOW_MS + 10 * 3600_000), NOW_MS)[2],
                         host.iso_ms(NOW_MS + 3600_000))
        for bad in (dict(code="abcd-ef12"), dict(code="ABCDEF12"), dict(code="ABCD-EF12\n"), dict(host_fingerprint="a b"),
                    dict(host_fingerprint="x" * 129), dict(host_fingerprint=""), dict(expires_ms=NOW_MS),
                    dict(expires_ms=float(NOW_MS + 1)), dict(expires_ms=True)):
            self.assertIsNone(host.pairing_line(line(**bad), NOW_MS), bad)
        for bad in ("", "{}", "[]", '{"v":2,"pairing":{}}', "nope"):
            self.assertIsNone(host.pairing_line(bad, NOW_MS))
        self.assertTrue(host.is_paired_line('{"v":1,"paired":true}'))
        for bad in ('{"v":1,"paired":false}', '{"v":1,"paired":true,"x":1}', '{"v":2,"paired":true}', "paired"):
            self.assertFalse(host.is_paired_line(bad))

    def test_iso_ms_is_javascripts_toisostring(self):
        self.assertEqual(host.iso_ms(0), "1970-01-01T00:00:00.000Z")
        self.assertEqual(host.iso_ms(1_796_000_000_123), "2026-11-30T00:53:20.123Z")


def hostinstall_BUN():
    from sbgpu_agent import hostinstall
    return hostinstall.BUN


class FilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_host_json_is_fresh_and_the_members_alone(self):
        state = os.path.join(self.tmp, "state", "sagebrush")
        chowned = []
        with mock.patch.object(host.os, "chown", lambda p, u, g: chowned.append((p, u, g))):
            host.write_host_json(member(self.tmp), state_dir=state, bun=lambda: {})
        self.assertEqual(chowned, [(state, os.getuid(), os.getgid())])  # (the member's: the host writes its state there)
        path = os.path.join(state, "host.json")
        with open(path) as f:
            # (layout C: the save's literal in-home excludes, sagebrush-agent #394/#400: only ~/local and ~/.cache.
            #  A member's real ~/project or ~/team is theirs and is saved (sec2's P1; ~/team until the team save))
            self.assertEqual(json.load(f), {"listen": ["0.0.0.0:7780"], "backup_exclude": ["~/local", "~/.cache"],
                                            "local_link": "/local/%s" % member(self.tmp).name})
        st = os.stat(path)
        self.assertEqual((stat.S_IMODE(st.st_mode), st.st_uid), (0o600, os.getuid()))
        self.assertEqual(stat.S_IMODE(os.stat(state).st_mode), 0o700)
        os.chmod(state, 0o755)
        with open(os.path.join(state, "identity"), "w") as f:
            f.write("kept")
        host.write_host_json(member(self.tmp), state_dir=state, bun=lambda: {})  # (written fresh at every start)
        self.assertEqual(sorted(os.listdir(state)), ["host.json", "identity"])  # (the host's state kept; no temporary)
        self.assertEqual(stat.S_IMODE(os.stat(state).st_mode), 0o700)  # (a loose mode tightened)

    def test_terminal_bun_only_for_an_installed_regular_executable(self):
        # (v0.4.3, SEC Dec 9: host.json names bun's exact path for the host's terminal; no bun, a link, a directory or
        #  a non-executable file: no terminal_bun)
        b = os.path.join(self.tmp, "bun")
        self.assertEqual(host.bun_config(b), {})
        with open(b, "wb") as f:
            f.write(b"x")
        os.chmod(b, 0o644)
        self.assertEqual(host.bun_config(b), {})
        os.chmod(b, 0o755)
        self.assertEqual(host.bun_config(b), {"terminal_bun": b})
        link = os.path.join(self.tmp, "bun-link")
        os.symlink(b, link)
        self.assertEqual(host.bun_config(link), {})
        os.mkdir(os.path.join(self.tmp, "bundir"))
        self.assertEqual(host.bun_config(os.path.join(self.tmp, "bundir")), {})
        self.assertEqual(host.bun_config.__defaults__, (hostinstall_BUN(),))
        state = os.path.join(self.tmp, "state", "sagebrush")
        with mock.patch.object(host.os, "chown", lambda p, u, g: None):
            host.write_host_json(member(self.tmp), state_dir=state, kernel=lambda: {}, bun=lambda: {"terminal_bun": b})
        with open(os.path.join(state, "host.json")) as f:
            self.assertEqual(json.load(f)["terminal_bun"], b)

    def test_host_json_carries_the_candidates_given(self):
        # (v0.4.3: control's way-in list, already checked by way_in_candidates, is written as host.json's "candidates")
        state = os.path.join(self.tmp, "state", "sagebrush")
        c = [{"kind": "url", "addr": "wss://abc123-7780.proxy.runpod.net"}]
        with mock.patch.object(host.os, "chown", lambda p, u, g: None):
            host.write_host_json(member(self.tmp), state_dir=state, candidates=c, bun=lambda: {})
            with open(os.path.join(state, "host.json")) as f:
                self.assertEqual(json.load(f)["candidates"], c)
            host.write_host_json(member(self.tmp), state_dir=state, candidates=[], bun=lambda: {})
            with open(os.path.join(state, "host.json")) as f:
                self.assertNotIn("candidates", json.load(f))  # (none: the field left out, as before)

    def test_the_machine_id_is_the_machines_across_incarnations(self):
        # (fleet2 on the a0279a8 pin: the host's identity marker keeps the machine id; a different one is a clone)
        path = os.path.join(self.tmp, "machine-id")
        a = host.write_machine_id("mch_0000000000000001", path=path)
        with open(path) as f:
            self.assertEqual(f.read(), a + "\n")
        self.assertRegex(a, r"^[0-9a-f]{32}$")
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o444)
        old = os.umask(0o277)
        try:  # (the mode is set, never left to the umask)
            host.write_machine_id("mch_0000000000000001", path=path)
            host.write_motd("fp", path=os.path.join(self.tmp, "motd"))
        finally:
            os.umask(old)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o444)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.tmp, "motd")).st_mode), 0o644)
        self.assertEqual(host.write_machine_id("mch_0000000000000001", path=path), a)  # (rewritten: the same)
        self.assertEqual(a, hashlib.sha256(b"sagebrush host machine id\0mch_0000000000000001").hexdigest()[:32])
        self.assertNotEqual(host.host_machine_id("mch_0000000000000002"), a)

    def test_the_motd_names_the_host_fingerprint(self):
        path = os.path.join(self.tmp, "motd")
        host.write_motd("aadq-4fi4-emvd-cob7-izgv", path=path)
        with open(path) as f:
            self.assertIn("aadq-4fi4-emvd-cob7-izgv", f.read())

    def test_the_hosts_environment_is_built_from_nothing(self):
        env = host.host_env(member("/home/sagebrush"))
        self.assertEqual(sorted(env), ["HOME", "LANG", "LOGNAME", "PATH", "USER", "XDG_STATE_HOME"])
        # (outside the home, never saved: each pod a fresh host identity; absolute, as a relative one is ignored)
        self.assertEqual(env["XDG_STATE_HOME"], "/var/lib/sagebrush/host")
        self.assertEqual(host.STATE_DIR, "/var/lib/sagebrush/host/sagebrush")
        # (the npm sagebrush, the host's engine, before the Python one: tests4 on #215)
        path = env["PATH"].split(":")
        self.assertLess(path.index("/opt/node/bin"), path.index("/usr/local/bin"))
        kw = host.as_host(member("/home/sagebrush"), switch=True)
        self.assertEqual(kw["env"], env)  # (the host's environment alone, nothing of the agent's)
        self.assertEqual((kw["user"], kw["extra_groups"], kw["start_new_session"], kw["cwd"]),
                         (os.getuid(), [], True, "/home/sagebrush"))


class LauncherTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.m = member("/home/sagebrush")

    def launch(self, fleet, paired=True):
        def do_pair(m, f, report):
            self.calls.append(("pair", f))
            report("ABCD-EF12", "aadq", "2026-01-01T00:00:00.000Z")
            return paired
        start = host.launcher(self.control, 7, "mch_1", fleet, machine_id=lambda m: self.calls.append(("machine-id", m)),
                              host_json=lambda m: self.calls.append("host-json"), do_pair=do_pair,
                              do_run=fake_run(lambda m: self.calls.append("run"), "proc"))
        self.gate = prov.MemberGate()
        return start(self.m, None, None, gate=self.gate)

    def control(self):
        pass

    def setup_control(self):
        sent = []

        def transport(method, url, headers, body, timeout):
            sent.append((url.rsplit("/v1", 1)[1], json.loads(body)))
            return 200, b'{"ok":true}'
        self.control = Control("https://control.example.com", transport)
        self.control.token = "agent-tok"
        return sent

    def test_machine_id_then_host_json_then_pairing_then_the_host(self):
        sent = self.setup_control()
        fleet = {"fingerprint": "fleet-fp", "serviceOrigin": "https://fleet.example.com"}
        self.assertEqual(self.launch(fleet), ("proc", None))
        self.assertEqual(self.calls, [("machine-id", "mch_1"), "host-json", ("pair", fleet), "run"])
        self.assertEqual(sent, [("/agent/pairing", {"incarnation": 7, "code": "ABCD-EF12", "hostFingerprint": "aadq",
                                                    "expiresAt": "2026-01-01T00:00:00.000Z"})])
        self.gate.admit()  # (the handoff completed: member processes are admitted from now on)

    def test_no_fleet_means_the_host_runs_unpaired(self):
        self.setup_control()
        self.assertEqual(self.launch(None), ("proc", None))
        self.assertEqual(self.calls, [("machine-id", "mch_1"), "host-json", "run"])

    def test_a_failed_pairing_fails_the_start_and_never_runs_the_host(self):
        self.setup_control()
        with self.assertRaises(host.HostError):
            self.launch({"fingerprint": "f", "serviceOrigin": "https://fleet.example.com"}, paired=False)
        self.assertNotIn("run", self.calls)
        with self.assertRaises(prov.ProvisionError):
            self.gate.admit()  # (the handoff failed: nothing of the member's is admitted)

    def test_the_restore_credential_is_written_before_the_host_and_never_left_behind(self):
        order, path = [], os.path.join(tempfile.mkdtemp(), "restore.json")
        with open(path, "w") as f:
            f.write("{}")  # (as if the host never read it)

        def write(m):
            order.append("credential")
        with mock.patch.object(host.hoststop, "RESTORE_CREDENTIAL", path):
            start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                                  do_run=fake_run(lambda m: order.append("run"), "proc"), restore_credential=write)
            self.assertEqual(start(self.m, None, None, gate=prov.MemberGate()), ("proc", None))
        self.assertEqual(order, ["credential", "run"])
        self.assertFalse(os.path.exists(path))

    def test_the_default_agents_md_only_when_control_records_no_snapshot(self):
        # (layout C, sec2's F1: the default ~/AGENTS.md on the machine's FIRST start only, known from control's own
        #  restore point (None: no snapshot), before the host starts; a saved home, no point, or a refused point
        #  writes nothing)
        def launch(point, write_ok=True):
            order = []

            def write(m):
                if not write_ok:
                    raise host.HostError("restore_point")
                order.append("credential")
            if point is not False:
                write.point = [point]
            start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                                  do_run=fake_run(lambda m: order.append("run"), "proc"), restore_credential=write,
                                  first_docs=lambda m: order.append(("docs", m)))
            try:
                start(self.m, None, None, gate=prov.MemberGate())
            except host.HostError:
                order.append("refused")
            return order
        self.assertEqual(launch(None), ["credential", ("docs", self.m), "run"])
        self.assertEqual(launch("ab" * 32), ["credential", "run"])  # (a saved home: its own copy is restored)
        self.assertEqual(launch(False), ["credential", "run"])  # (no point known: never inferred)
        self.assertEqual(launch(None, write_ok=False), ["refused"])  # (control refused: nothing written, no host)
        # (Codex at 6332a2a, 1: a first-start doc that fails still removes the restore credential, and no host runs)
        path = os.path.join(tempfile.mkdtemp(), "restore.json")
        self.addCleanup(lambda: os.path.exists(path) and os.unlink(path))

        def write(m):
            with open(path, "w") as f:
                f.write("{}")
        write.point = [None]

        def docs(m):
            raise prov.ProvisionError("home")
        ran = []
        with mock.patch.object(host.hoststop, "RESTORE_CREDENTIAL", path):
            start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                                  do_run=fake_run(lambda m: ran.append("run"), "proc"), restore_credential=write,
                                  first_docs=docs)
            with self.assertRaises(prov.ProvisionError):
                start(self.m, None, None, gate=prov.MemberGate())
        self.assertEqual(ran, [])
        self.assertFalse(os.path.exists(path))
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=fake_run(lambda m: None, "proc"), first_docs=lambda m: self.fail("docs"))
        start(self.m, None, None, gate=prov.MemberGate())  # (no restore credential at all: nothing written)

    def test_a_local_saved_restore_line_writes_the_banner_notice(self):
        # (sagebrush-agent #405: the host's restore moved a real ~/local from an old snapshot aside; the banner says
        #  where it went.  Only the host's exact names are taken, and a notice that can't be written never fails)
        for name in ("local.saved-2026-12-06", "local.saved-2026-12-06-2", "local.saved-2026-12-06-16",
                     "local.saved-2026-12-06-0a1b2c3d"):
            self.assertEqual(host.restored_local_saved(json.dumps({"v": 1, "restored": {"snapshot": None,
                                                                                         "local_saved": name}})), name)
        for line in ('{"v":1,"restored":{"local_saved":"../etc"}}', '{"v":1,"restored":{"local_saved":"local.saved-x"}}',
                     '{"v":1,"restored":{"local_saved":"local.saved-2026-12-06\\n"}}', '{"v":2,"restored":{"local_saved":'
                     '"local.saved-2026-12-06"}}', '{"v":1,"restored":{"local_saved":7}}', '{"v":1,"restored":null}', "x"):
            self.assertIsNone(host.restored_local_saved(line), line)
        # (tests4 at 1b4a1bd: the regex is the only gate into NOTICE, so every malformed suffix is refused)
        for name in ("local.saved-2026-12-06-1234", "local.saved-2026-12-06-0a1b2c3", "local.saved-2026-12-06-0A1B2C3D",
                     "local.saved-2026-12-06-../x", "local.saved-2026-12-06-2\nx", "local.saved-2026-12-06-\x1b[31m",
                     "local.saved-2026-12-6", "local.saved-26-12-06", "local.saved-2026-12-06-", "local.saved-2026-12-06-0a1b2c3d4"):
            line = json.dumps({"v": 1, "restored": {"local_saved": name}})
            self.assertIsNone(host.restored_local_saved(line), repr(name))
        notices = []

        def write(m):
            return None
        write.point = ["ab" * 32]

        def do_run(m, guard, on_restoring=None, **kw):
            with guard():
                pass
            on_restoring(json.dumps({"v": 1, "restored": {"snapshot": "ab" * 32, "local_saved": "local.saved-2026-12-06"}}))
            on_restoring(json.dumps({"v": 1, "restored": {"snapshot": "ab" * 32}}))
            return "proc"
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=do_run, restore_credential=write, local_notice=notices.append)
        self.assertEqual(start(self.m, None, None, gate=prov.MemberGate()), ("proc", None))
        self.assertEqual(notices, ["local.saved-2026-12-06"])
        notices.clear()

        def bad_run(m, guard, on_restoring=None, **kw):
            with guard():
                pass
            on_restoring(json.dumps({"v": 1, "restored": {"snapshot": "ab" * 32, "local_saved": "local.saved-2026-12-06-../x"}}))
            return "proc"
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=bad_run, restore_credential=write, local_notice=notices.append)
        start(self.m, None, None, gate=prov.MemberGate())
        self.assertEqual(notices, [])  # (a malformed name never reaches NOTICE)

        def broken(name):
            raise OSError("no /etc")
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=do_run, restore_credential=write, local_notice=broken)
        self.assertEqual(start(self.m, None, None, gate=prov.MemberGate()), ("proc", None))  # (never fails the start)
        self.assertEqual(host.LOCAL_LINK, "/local/%s")

    def test_the_restore_credential_is_written_again_while_the_key_is_awaited(self):
        # (Codex 5 on #253: the key may come after the credential's end; while the host waits for it, one about to
        # end is written again, so the restore's first read after the key has a live one)
        writes, seen, wall = [], [], [1000.0]

        def write(m):
            writes.append(wall[0])
            return wall[0] + 900  # (a restore credential: 15 minutes)

        def do_run(m, guard, on_restoring=None, **kw):
            with guard():
                pass
            for t, line in ((1100, '{"v":1,"restoring":"waiting_for_key"}'),  # (14 min left: not yet)
                            (1600, '{"v":1,"restoring":"waiting_for_key"}'),  # (5 min left: written again)
                            (1700, '{"v":1,"restoring":"waiting_for_key"}'),  # (the new one: 13 min left)
                            (2200, '{"v":1,"restoring":{"done_bytes":1,"total_bytes":null}}'),  # (the key came)
                            (2300, '{"v":1,"restored":null}')):
                wall[0] = t
                on_restoring(line)
            return "proc"
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=do_run, restore_credential=write, hooks={"restore": seen.append},
                              wall=lambda: wall[0])
        self.assertEqual(start(self.m, None, None, gate=prov.MemberGate()), ("proc", None))
        self.assertEqual(writes, [1000.0, 1600])
        self.assertEqual(len(seen), 5)  # (the heartbeat's hook still has every line)

        def refused(m):
            if writes:
                raise host.HostError("restore_credential")
            writes.append(wall[0])
            return wall[0] + 900
        del writes[:]
        wall[0] = 1000.0
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=do_run, restore_credential=refused, wall=lambda: wall[0])
        self.assertEqual(start(self.m, None, None, gate=prov.MemberGate()), ("proc", None))  # (the host decides)

    def test_the_restored_snapshot_is_kept(self):
        # (#258 as amended: a stop before the host served answers with the snapshot its restore named)
        restored = {}

        def do_run(m, guard, on_restoring=None, **kw):
            with guard():
                pass
            on_restoring('{"v":1,"restoring":"waiting_for_key"}')
            on_restoring('{"v":1,"restored":{"snapshot":"%s","bytes":9}}' % ("ef" * 32))
            return "proc"
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=do_run, restored=restored)
        self.assertEqual(start(self.m, None, None, gate=prov.MemberGate()), ("proc", None))
        self.assertEqual(restored, {"snapshot": "ef" * 32})
        for line in ('{"v":1,"restored":null}', '{"v":1,"restored":{"snapshot":"s1"}}',
                     '{"v":2,"restored":{"snapshot":"%s"}}' % ("ef" * 32),
                     '{"v":1,"restored":{"snapshot":"%s"}}' % ("EF" * 32), "x"):
            self.assertIsNone(host.restored_snapshot(line), line)
        life = host.host_lifecycle(Control("https://control.example.com", lambda *a: (200, b"{}")),
                                   {"incarnation": 3, "machineId": "mch_1", "fleet": None})
        self.assertEqual(life.restored, {})  # (the life cycle's, given to the launcher too)

    def test_the_restore_credential_writer(self):
        from sbgpu_agent import hoststop
        d = tempfile.mkdtemp()
        path = os.path.join(d, "shm", "restore.json")
        cred = {"accessKeyId": "A", "secretAccessKey": "S", "sessionToken": "T", "endpoint": "https://r2.example.com",
                "bucket": "b", "prefix": "p/", "purpose": "restore", "actions": ["get", "head", "list"],
                "expiresAt": "2026-12-03T10:00:00.000Z"}
        asked = []

        class C:
            point = {"snapshotId": "cd" * 32}

            def restore_point(self, incarnation):
                asked.append((incarnation, "restore-point"))
                return self.point

            def storage_credentials(self, incarnation, purpose):
                asked.append((incarnation, purpose))
                return cred
        write = host.restore_credential_writer(C(), 7, path=path, check=lambda a, p: None)
        self.assertIsNone(write(member(d)))
        self.assertEqual(asked, [(7, "restore-point"), (7, "restore")])
        with open(path) as f:
            self.assertEqual(json.load(f)["snapshot"], "cd" * 32)  # (control's restore point, exactly)
        del asked[:]
        write(member(d))  # (written again while the key is awaited: the same snapshot, the point not asked again)
        self.assertEqual(asked, [(7, "restore")])
        with open(path) as f:
            self.assertEqual(json.load(f)["snapshot"], "cd" * 32)

        class Checked:
            expires_at = 1_800_000_900
        self.assertEqual(host.restore_credential_writer(C(), 7, path=path, check=lambda a, p: Checked())(member(d)),
                         1_800_000_900)  # (its end, for the refresh while the key is awaited)
        with open(path) as f:
            self.assertEqual(json.load(f)["session_token"], "T")
        hoststop._unlink(path)

        class Refused:
            def storage_credentials(self, incarnation, purpose):
                raise ControlError(409, "invalidState")

        def bad_check(a, p):
            raise ValueError("malformed")
        class RefusedCredential(C):
            def storage_credentials(self, incarnation, purpose):
                raise ControlError(409, "invalidState")
        for control, check in ((Refused(), lambda a, p: None), (RefusedCredential(), lambda a, p: None),
                               (C(), bad_check)):
            with self.assertRaises(host.HostError):
                host.restore_credential_writer(control, 7, path=path, check=check)(member(d))
            self.assertFalse(os.path.exists(path))

    def test_a_restore_that_isnt_the_recorded_snapshot_fails_the_start(self):
        # (Codex auto-review at 1a1de10, 2: the host restored nothing, or another snapshot, while control recorded
        # one (or one where control recorded none): the start fails before the host serves, the host's group killed)
        for point, line in (("ab" * 32, '{"v":1,"restored":null}'),
                            ("ab" * 32, '{"v":1,"restored":{"snapshot":"%s","bytes":9}}' % ("cd" * 32)),
                            (None, '{"v":1,"restored":{"snapshot":"%s","bytes":9}}' % ("cd" * 32))):
            self.assertTrue(host.restored_mismatch(line, point), (point, line))
        for point, line in (("ab" * 32, '{"v":1,"restored":{"snapshot":"%s","bytes":9}}' % ("ab" * 32)),
                            (None, '{"v":1,"restored":null}'), (None, '{"v":1,"restored":{"snapshot":null,"bytes":0}}'),
                            ("ab" * 32, '{"v":1,"restoring":"waiting_for_key"}'), ("ab" * 32, "x")):
            self.assertFalse(host.restored_mismatch(line, point), (point, line))
        seen = []

        def write(m):
            return None
        write.point = ["ab" * 32]

        def do_run(m, guard, on_restoring=None, **kw):
            with guard():
                pass
            seen.append(on_restoring('{"v":1,"restoring":"waiting_for_key"}'))
            seen.append(on_restoring('{"v":1,"restored":null}'))
            return "proc"
        restored = {}
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=do_run, restore_credential=write, restored=restored)
        start(self.m, None, None, gate=prov.MemberGate())
        self.assertEqual(seen, [None, False])  # (the launcher refuses the restore: run breaks on it)
        # (tests4 at dcf9404: a refused snapshot is never kept, so a never-served stop can't name it)
        restored.clear()
        seen.clear()

        def other(m, guard, on_restoring=None, **kw):
            with guard():
                pass
            seen.append(on_restoring('{"v":1,"restored":{"snapshot":"%s","bytes":9}}' % ("cd" * 32)))
            return "proc"
        start = host.launcher(None, 1, "mch_1", None, machine_id=lambda m: None, host_json=lambda m: None,
                              do_run=other, restore_credential=write, restored=restored)
        start(self.m, None, None, gate=prov.MemberGate())
        self.assertEqual(seen, [False])
        self.assertEqual(restored, {})
        from sbgpu_agent import main  # (then a stop: never served, nothing named, failed "restoring", not done B)
        never = {"state": "never_served", "attempted": False, "snapshot": restored.get("snapshot")}
        self.assertEqual(main.command_save(never), main.failed_save("restoring"))
        self.assertFalse(main.unsaved(never))

    def test_an_empty_restore_with_a_recorded_save_is_a_mismatch(self):
        # (@sagebrush's checkRepo ruling, K4: a missing repository reads as empty only when control recorded no save;
        # with a recorded restore point, an empty restore (restored:null, or an empty snapshot) fails the start)
        for line in ('{"v":1,"restored":null}', '{"v":1,"restored":{"snapshot":null,"bytes":0}}'):
            self.assertTrue(host.restored_mismatch(line, "ab" * 32), line)
            self.assertFalse(host.restored_mismatch(line, None), line)  # (no recorded save: empty is right)

    def test_the_restore_point(self):
        # (gpu1's #272, fleet2's protocol (2): the host restores exactly control's recorded snapshot, the engine's
        # 64-hex id, or a never-saved home's null; anything else fails the start, never the newest snapshot)
        d = tempfile.mkdtemp()
        path = os.path.join(d, "shm", "restore.json")
        cred = {"accessKeyId": "A", "secretAccessKey": "S", "sessionToken": "T", "endpoint": "https://r2.example.com",
                "bucket": "b", "prefix": "p/", "purpose": "restore", "actions": ["get", "head", "list"],
                "expiresAt": "2026-12-03T10:00:00.000Z"}

        def control(point):
            class C:
                def restore_point(self, incarnation):
                    if isinstance(point, Exception):
                        raise point
                    return point

                def storage_credentials(self, incarnation, purpose):
                    return cred
            return C()
        host.restore_credential_writer(control({"snapshotId": None}), 7, path=path, check=lambda a, p: None)(member(d))
        with open(path) as f:
            body = json.load(f)
        self.assertIn("snapshot", body)  # (required, always present: null for a home never saved)
        self.assertIsNone(body["snapshot"])
        os.unlink(path)
        for bad in ({"snapshotId": "snp_0123456789abcdefghjk"}, {"snapshotId": "CD" * 32}, {"snapshotId": "cd" * 31},
                    {"snapshotId": "cd" * 33}, {"snapshotId": 7}, {"snapshotId": "cd" * 32, "x": 1}, {}, None, [],
                    ControlError(409, "invalidState")):
            with self.assertRaises(host.HostError, msg=bad) as caught:
                host.restore_credential_writer(control(bad), 7, path=path, check=lambda a, p: None)(member(d))
            self.assertEqual(str(caught.exception), "restore_point", bad)
            self.assertFalse(os.path.exists(path), bad)

    def test_paired_is_reported_as_its_own_shape(self):
        sent = self.setup_control()
        self.control.pairing(7, paired=True)
        self.assertEqual(sent, [("/agent/pairing", {"incarnation": 7, "paired": True})])

    def test_the_fleet_from_the_enroll_answer_is_checked(self):
        good = {"fingerprint": "fleet-fp", "serviceOrigin": "https://fleet.example.com"}
        self.assertEqual(host.fleet_of(good), good)
        self.assertIsNone(host.fleet_of(None))  # (none set: the host runs unpaired)
        # (Codex on #221 at 7abc99f, F2: every origin @sbgpu/api isServiceOrigin takes, as new URL(x).origin === x)
        for origin in ("https://[2001:db8::1]:8443", "https://[::ffff:c000:201]", "https://[::]", "https://[1:0:0:1::1]",
                       "https://[1:0:1:1:1:1:1:1]", "https://[1::1:0:0:1:1]",
                       "https://x:0", "https://x:65535", "https://a_b~!$&'()*+,;=`{}\".c", "https://xn--zz.com",
                       "https://1.2.3.4", "https://" + "a" * 248):
            self.assertEqual(host.fleet_of(dict(good, serviceOrigin=origin)), dict(good, serviceOrigin=origin), origin)
        # (and none it refuses, each a HostError, never a silent start unpaired)
        for bad in ({}, dict(good, extra=1), dict(good, fingerprint="a b"), dict(good, fingerprint=""),
                    dict(good, fingerprint="x" * 129), dict(good, fingerprint=1), dict(good, serviceOrigin="http://x.com"),
                    dict(good, serviceOrigin="https://x.com/"), dict(good, serviceOrigin="https://x.com/path"),
                    dict(good, serviceOrigin="https://X.com"), dict(good, serviceOrigin="https://x.com:443"),
                    dict(good, serviceOrigin="https://x.com:08"), dict(good, serviceOrigin="https://x.com:65536"),
                    dict(good, serviceOrigin="https://[2001:db8:0:0:1:0:0:1]"), dict(good, serviceOrigin="https://[::FFFF]"),
                    dict(good, serviceOrigin="https://[::ffff:192.0.2.1]"), dict(good, serviceOrigin="https://[1::2::3]"),
                    dict(good, serviceOrigin="https://[1::1:1:1:1:1:1]"), dict(good, serviceOrigin="https://[1:0:0:1::1:1]"),
                    dict(good, serviceOrigin="https://a@x.com"), dict(good, serviceOrigin="https://x.com?q"),
                    dict(good, serviceOrigin="https://" + "a" * 249), dict(good, serviceOrigin="https://"), "fleet", []):
            with self.assertRaises(host.HostError, msg=bad):
                host.fleet_of(bad)

    def test_a_fleet_that_isnt_one_fails_the_start(self):
        self.setup_control()
        with self.assertRaises(host.HostError):
            self.launch({"fingerprint": "f", "serviceOrigin": "http://fleet.example.com"})
        self.assertEqual(self.calls, [])  # (checked first: nothing written, nothing run)
        with self.assertRaises(prov.ProvisionError):
            self.gate.admit()

    def test_host_lifecycle_runs_the_image_user_with_the_host_as_its_service(self):
        made = {}

        def life(control, incarnation, **kw):
            made.update(kw, incarnation=incarnation)
            return "life"
        self.setup_control()
        self.assertEqual(host.host_lifecycle(self.control, {"incarnation": 3, "machineId": "mch_1", "fleet": None},
                                                lifecycle=life), "life")
        self.assertEqual(made["incarnation"], 3)
        self.assertEqual(sorted(made), ["ensure_member", "host_stop", "incarnation", "provision"])  # (the host saves)
        with mock.patch.object(host, "launcher", lambda *a, **k: a):  # (the machine's own id, for its stable machine-id)
            host.host_lifecycle(self.control, {"incarnation": 3, "machineId": "mch_9", "fleet": None}, lifecycle=life)
        self.assertEqual(made["provision"], (self.control, 3, "mch_9", None))
        # (layout C and the boot install: the life cycle's first step is member_after_install, with the life cycle's
        #  own gate)
        class Life:
            gate = prov.MemberGate()
        lives, got = [], []

        def life2(control, incarnation, **kw):
            lives.append(Life())
            lives[-1].kw = kw
            return lives[-1]
        host.host_lifecycle(self.control, {"incarnation": 3, "machineId": "mch_1", "fleet": None}, lifecycle=life2)
        with mock.patch.object(host, "member_after_install", lambda hooks, gate: got.append(gate()) or "m"):
            self.assertEqual(lives[0].kw["ensure_member"](), "m")
        self.assertIs(got[0], lives[0].gate)

    def test_member_after_install_installs_then_makes_the_member_inside_the_gate(self):
        # (the host installed first, then the member, then layout C's home: plan step c, sec2's B4; the install hears
        #  the gate; and a stop that began by then makes no member and prepares no home (Codex final round at
        #  7e43e92, 3))
        from sbgpu_agent.lifecycle import Stopping
        gate = prov.MemberGate()
        calls, seen = [], {}

        def install(hooks, err=None, stopping=None):
            seen["stopping"] = stopping
            calls.append("install")
        with mock.patch.object(host, "boot_install", install), \
                mock.patch.object(host.prov, "ensure_member", lambda name: calls.append(("member", name)) or "m"), \
                mock.patch.object(host.homeprep, "prepare", lambda m: calls.append(("prepare", m)) or m):
            self.assertEqual(host.member_after_install({}, lambda: gate), "m")
            self.assertEqual(calls, ["install", ("member", host.MEMBER), ("prepare", "m")])
            self.assertIs(seen["stopping"](), False)
            calls.clear()

            def install_then_stop(hooks, err=None, stopping=None):
                calls.append("install")
                gate.begin_stop()  # (the stop arrives right after the install, before the member)
            with mock.patch.object(host, "boot_install", install_then_stop):
                with self.assertRaises(Stopping):
                    host.member_after_install({}, lambda: gate)
            self.assertEqual(calls, ["install"])  # (no member, no home)
            self.assertIs(seen["stopping"](), True)  # (and the install's own view of the gate follows it)
        # (Codex final round at 253a1f2, 5: the home is prepared outside the gate's block, so a stop beginning then
        #  never waits on the event loop for the walk; a stop that began once the member was made prepares no home)
        gate, calls = prov.MemberGate(), []

        def free():
            ok = gate._lock.acquire(blocking=False)
            if ok:
                gate._lock.release()
            return ok

        def prepare(m):
            calls.append(("prepare", free()))
            return m
        # (Codex final round at 150f023, 1: nor is useradd run under the gate's lock)
        with mock.patch.object(host, "boot_install", lambda *a, **k: None), \
                mock.patch.object(host.prov, "ensure_member", lambda name: calls.append(("member", free())) or "m"), \
                mock.patch.object(host.homeprep, "prepare", prepare):
            self.assertEqual(host.member_after_install({}, lambda: gate), "m")
            self.assertEqual(calls, [("member", True), ("prepare", True)])
            calls.clear()
            gates, closed = [gate], prov.MemberGate()
            closed.begin_stop()

            def member(name):
                gates[0] = closed  # (the stop begins just as the member is made)
                return "m"
            with mock.patch.object(host.prov, "ensure_member", member):
                with self.assertRaises(Stopping):
                    host.member_after_install({}, lambda: gates[0])
            self.assertEqual(calls, [])


class BootInstallTest(unittest.TestCase):
    """host.boot_install: the host installed from a stock image, its steps as the heartbeat's setup."""

    def setUp(self):
        # (the stock image's environment passes, unless a test says otherwise: this machine has no GPU)
        from sbgpu_agent import hostinstall
        real = hostinstall.environment_problem
        hostinstall.environment_problem = lambda: None
        self.addCleanup(setattr, hostinstall, "environment_problem", real)

    def test_a_stock_image_lacking_a_gpu_piece_fails_the_start_with_its_word_flushed_before_anything(self):
        # (William, Dec 7: the provider's default image, checked in code; SEC's I4: nothing installed, a fixed word)
        from sbgpu_agent import hostinstall
        for word in hostinstall.PREFLIGHT_DETAILS:
            sent, flushed, installed, order = [], [], [], []
            hooks = {"setup": lambda x: (sent.append(x), order.append("setup")),
                     "setup_flush": lambda: (flushed.append(1), order.append("flush"))}
            with self.assertRaises(hostinstall.InstallError) as e:
                host.boot_install(hooks, exists=lambda p: False, install=lambda *a, **k: installed.append(1),
                                  load=lambda: {}, envcheck=lambda w=word: w)
            self.assertEqual(e.exception.setup(), {"state": "failed", "step": "preflight", "error": "preflight", "detail": word})
            self.assertEqual(sent, [{"state": "failed", "step": "preflight", "error": "preflight", "detail": word}])
            self.assertEqual(flushed, [1])
            self.assertEqual(order, ["setup", "flush"], "the report, then its flush (Codex final round on #756)")
            self.assertEqual(installed, [], "nothing installed after a failed check")

    def test_the_check_runs_even_when_the_image_holds_the_host(self):
        from sbgpu_agent import hostinstall
        with self.assertRaises(hostinstall.InstallError):
            host.boot_install({}, exists=lambda p: True, envcheck=lambda: "no_gpu", current=lambda pin: True)

    def test_a_stop_during_the_install_ends_it_with_no_done_and_no_member(self):
        # (Codex at b82343e, 1: the install checks the stop at each step; after a stop it reports nothing more and
        #  raises Stopping, so the life cycle makes no member and prepares no home)
        from sbgpu_agent.lifecycle import Stopping
        seen, closing = [], [False]

        def install(p, report, get=None, stopping=None):
            report({"state": "installing", "step": "preflight", "error": None, "detail": None})
            closing[0] = True  # (the stop arrives during the first step)
            report({"state": "installing", "step": "fetch_node", "error": None, "detail": None})
            return {"preflight": 0.1}
        with self.assertRaises(Stopping):
            host.boot_install({"setup": seen.append}, exists=lambda p: False, install=install, load=lambda: self.PINS,
                              stopping=lambda: closing[0])
        self.assertEqual([x["step"] for x in seen], ["preflight"])  # (nothing after the stop; never done)
        closing[0] = False

        def stopped_download(p, report, get=None, stopping=None):
            raise hostinstall.Stopped()
        with self.assertRaises(Stopping):
            host.boot_install({"setup": seen.append}, exists=lambda p: False, install=stopped_download,
                              load=lambda: self.PINS)
        seen.clear()
        with self.assertRaises(Stopping):  # (a stop that lands just as the install ends: still no done)
            host.boot_install({"setup": seen.append}, exists=lambda p: False,
                              install=lambda p, report, get=None, stopping=None: (closing.__setitem__(0, True), {})[1],
                              load=lambda: self.PINS, stopping=lambda: closing[0])
        self.assertEqual(seen, [])

    def test_a_wheel_pin_reaches_the_install_and_a_v2_pin_has_none(self):
        # (the pod's sagebrush wheel: boot_install passes a v3 pin's wheel on to the install; a v2 pin has none)
        got = []

        def install(p, report, get=None, stopping=None):
            got.append(sorted(p))
            return {}
        host.boot_install({}, exists=lambda p: False, install=install, load=lambda: self.PINS)
        wheel = {"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/x.whl", "sha256": "ab" * 32}
        host.boot_install({}, exists=lambda p: False, install=install, load=lambda: dict(self.PINS, wheel=wheel))
        self.assertEqual(got, [["bundle", "engine", "node"], ["bundle", "engine", "node", "wheel"]])

    def test_with_the_host_there_a_pinned_wheel_not_yet_in_the_venv_is_installed_alone(self):
        # (Codex final round at bb69072, 2: an earlier start whose wheel failed after the host's link, or an image that
        #  holds the host: the wheel is still installed (host=False), unless the venv holds that very pin)
        wheel = {"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/x.whl", "sha256": "ab" * 32}
        got = []

        def install(p, report, get=None, stopping=None, host=True):
            got.append((sorted(p), host))
            return {"install": 1.0}
        there = lambda p: p == host.AGENT  # noqa: E731
        self.assertIsNotNone(host.boot_install({}, exists=there, current=lambda pin: True, install=install, load=lambda: dict(self.PINS, wheel=wheel),
                                               ready=lambda pin: False))
        self.assertEqual(got, [(["bundle", "engine", "node", "wheel"], False)])
        got.clear()
        self.assertIsNone(host.boot_install({}, exists=there, current=lambda pin: True, install=install, load=lambda: dict(self.PINS, wheel=wheel),
                                            ready=lambda pin: pin == wheel))
        self.assertIsNone(host.boot_install({}, exists=there, current=lambda pin: True, install=install, load=lambda: self.PINS,
                                            ready=lambda pin: self.fail("no wheel pinned")))
        self.assertEqual(got, [])

    def test_the_bun_pin_reaches_the_install_on_every_boot_path(self):
        # (Codex final round on #881, 1: boot_install forwarded only node, bundle, engine and wheel, and with the host
        #  there it skipped the install whenever the wheel was ready, so the pinned bun was never installed)
        bun = {"version": "1.4.5", "url": "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip",
               "sha256": "ab" * 32}
        wheel = {"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/x.whl", "sha256": "ab" * 32}
        pinned = dict(self.PINS, wheel=wheel, bun=bun)
        got = []

        def install(p, report, get=None, stopping=None, host=True):
            got.append((sorted(p), host))
            return {"install": 1.0}
        # (a fresh image: every pinned piece, bun included)
        host.boot_install({}, exists=lambda p: False, install=install, load=lambda: pinned)
        self.assertEqual(got, [(["bun", "bundle", "engine", "node", "wheel"], True)])
        there = lambda p: p == host.AGENT  # noqa: E731
        # (the host there, the wheel ready, bun absent: bun alone is installed)
        got.clear()
        self.assertIsNotNone(host.boot_install({}, exists=there, current=lambda pin: True, install=install, load=lambda: pinned,
                                               ready=lambda pin: True, bun_ready=lambda: False))
        self.assertEqual(got, [(["bun", "bundle", "engine", "node"], False)])
        # (the host there, the wheel not ready, bun there: the wheel alone)
        got.clear()
        host.boot_install({}, exists=there, current=lambda pin: True, install=install, load=lambda: pinned, ready=lambda pin: False,
                          bun_ready=lambda: True)
        self.assertEqual(got, [(["bundle", "engine", "node", "wheel"], False)])
        # (everything there: nothing installed)
        got.clear()
        self.assertIsNone(host.boot_install({}, exists=there, current=lambda pin: True, install=install, load=lambda: pinned,
                                            ready=lambda pin: True, bun_ready=lambda: True))
        self.assertEqual(got, [])

    def test_a_host_not_from_the_pinned_bundle_is_installed_over(self):
        # (Codex final round on #883: an older host (no mark, or another bundle's) refuses the newer host.json keys;
        #  boot_install installs the whole pinned set over it, as on a fresh image)
        got = []

        def install(p, report, get=None, stopping=None, host=True):
            got.append((sorted(p), host))
            return {"install": 1.0}
        there = lambda p: p == host.AGENT  # noqa: E731
        seen = []
        host.boot_install({}, exists=there, install=install, load=lambda: self.PINS,
                          current=lambda pin: seen.append(pin) or False)
        self.assertEqual(got, [(["bundle", "engine", "node"], True)])
        self.assertEqual(seen, [self.PINS["bundle"]])
        got.clear()
        self.assertIsNone(host.boot_install({}, exists=there, install=install, load=lambda: self.PINS,
                                            current=lambda pin: True))
        self.assertEqual(got, [])

    def test_the_install_hands_its_stop_to_every_download(self):
        # (tests4 at 7e43e92: boot_install's downloads hear the same stop as its steps)
        got = []
        closing = [False]

        def fetch(url, dest, cap, stopping=None, **kw):
            got.append(stopping)
            return "0" * 64

        def install(p, report, get=None, stopping=None):
            get("https://x/node", "/nonexistent/node", 1)
            got.append(stopping)
            return {}
        with mock.patch.object(host.hostinstall, "fetch", fetch):
            host.boot_install({}, exists=lambda p: False, install=install, load=lambda: self.PINS,
                              stopping=lambda: closing[0])
        self.assertIs(got[0](), False)
        self.assertIs(got[1](), False)  # (and the install itself, for its extraction and installer: tests4 at 150f023)
        closing[0] = True
        self.assertIs(got[0](), True)
        self.assertIs(got[1](), True)

    def test_absent_pins_and_an_unusable_launcher(self):
        # (Codex at b82343e, 3: pins.json missing is preflight, flushed; backlog: a launcher that can't run is no host)
        seen, flushed = [], []

        def absent():
            raise FileNotFoundError(2, "no pins.json")
        with self.assertRaises(hostinstall.InstallError):
            host.boot_install({"setup": seen.append, "setup_flush": lambda: flushed.append(1)}, exists=lambda p: False,
                              install=lambda *a, **k: self.fail("installed"), load=absent)
        self.assertEqual(seen, [{"state": "failed", "step": "preflight", "error": "preflight", "detail": None}])
        self.assertEqual(flushed, [1])
        d = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, d, True)
        f = os.path.join(d, "sagebrush-agent")
        open(f, "w").close()
        os.chmod(f, 0o644)
        self.assertFalse(host._usable(f))
        os.chmod(f, 0o755)
        self.assertTrue(host._usable(f))
        self.assertFalse(host._usable(d))
    PINS = {k: {"version": "1", "url": "https://x/%s" % k, "sha256": "a" * 64} for k in ("node", "agent", "bundle", "engine")}

    def test_an_image_that_holds_the_host_installs_nothing_and_says_nothing(self):
        seen = []
        self.assertIsNone(host.boot_install({"setup": seen.append}, exists=lambda p: p == host.AGENT, current=lambda pin: True,
                                            install=lambda *a, **k: self.fail("installed"), load=lambda: self.PINS))
        self.assertEqual(seen, [])

    def test_a_stock_image_installs_from_the_pins_and_reports_done(self):
        seen, got, log = [], [], []

        def install(p, report, get=None, stopping=None):
            got.append(p)
            report({"state": "installing", "step": "fetch_node", "error": None, "detail": None})
            return {"preflight": 0.1, "fetch_node": 1.5, "install": 2.0}
        t = host.boot_install({"setup": seen.append}, exists=lambda p: False, install=install, load=lambda: self.PINS,
                              err=log.append)
        self.assertEqual(t, {"preflight": 0.1, "fetch_node": 1.5, "install": 2.0})
        self.assertEqual(sorted(got[0]), ["bundle", "engine", "node"])  # (the pod bundle, never the npm tarball)
        self.assertEqual([x["state"] for x in seen], ["installing", "done"])
        self.assertEqual(seen[-1], {"state": "done", "step": "install", "error": None, "detail": None})
        self.assertEqual(log, ["Host install: preflight=0.100s fetch_node=1.500s install=2.000s\n"])

    def test_a_failed_install_is_reported_flushed_then_fails_the_start(self):
        seen, flushed = [], []

        def install(p, report, get=None, stopping=None):
            raise hostinstall.InstallError("fetch_node", "hash_mismatch")
        hooks = {"setup": seen.append, "setup_flush": lambda: flushed.append(list(seen))}
        with self.assertRaises(hostinstall.InstallError):
            host.boot_install(hooks, exists=lambda p: False, install=install, load=lambda: self.PINS)
        self.assertEqual(seen, [{"state": "failed", "step": "fetch_node", "error": "hash_mismatch", "detail": None}])
        self.assertEqual(flushed, [seen])  # (flushed after the failed setup was set, before the raise)
        seen.clear(), flushed.clear()

        def bad_pins():
            raise pins.PinError("not exactly the pins")
        with self.assertRaises(hostinstall.InstallError):
            host.boot_install(hooks, exists=lambda p: False, install=lambda *a, **k: self.fail("installed"),
                              load=bad_pins)
        self.assertEqual(seen, [{"state": "failed", "step": "preflight", "error": "preflight", "detail": None}])
        self.assertEqual(len(flushed), 1)


if __name__ == "__main__":
    unittest.main()


class PairCodexTest(unittest.TestCase):
    """Codex on #221 at e5f820b: F2, a slow report held the group past the deadline; F3, paired records with v true or
    paired 1 were taken."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.agent = os.path.join(self.tmp, "sagebrush-agent")
        with open(self.agent, "w") as f:
            f.write(STAND_IN)
        os.chmod(self.agent, 0o755)

    def pair(self, fp, report, deadline_s=20):
        return host.pair(member(self.tmp), {"fingerprint": fp, "serviceOrigin": "https://fleet.example.com"}, report,
                         switch=False, now_ms=lambda: NOW_MS, deadline_s=deadline_s, motd=lambda fp: None,
                         agent=self.agent)

    def test_a_slow_report_does_not_hold_the_group_past_the_deadline(self):
        seen = []
        t0 = time.monotonic()

        def slow_report(code=None, fpr=None, expires=None, paired=False):
            time.sleep(max(0.0, t0 + 1.6 - time.monotonic()))  # (the report returns 0.6 s after the 1 s deadline)
            with open(os.path.join(self.tmp, "grandchild")) as f:
                g = int(f.read())
            try:
                with open("/proc/%d/stat" % g, "rb") as f:
                    st = f.read()
                seen.append(st[st.rfind(b")") + 2:].split()[0])
            except OSError:
                seen.append(b"gone")
        self.assertFalse(self.pair("hangs", slow_report, deadline_s=1.0))
        self.assertIn(seen[0], (b"Z", b"gone"), "the group was still running after the deadline")

    def test_malformed_paired_records_are_not_paired(self):
        for fp in ("paired-v-true", "paired-one"):
            reports = []
            self.assertFalse(self.pair(fp, lambda *a, **k: reports.append((a, k))), fp)
            self.assertEqual(reports, [], fp)

    def test_the_record_checks_are_strict_about_types(self):
        for line in ('{"v":true,"paired":true}', '{"v":1,"paired":1}', '{"v":1.0,"paired":true}',
                     '{"v":1,"paired":true,"x":0}', '{"v":"1","paired":true}'):
            self.assertFalse(host.is_paired_line(line), line)
        self.assertTrue(host.is_paired_line('{"v":1,"paired":true}'))
        code = '"pairing":{"code":"ABCD-EF12","host_fingerprint":"aadq","expires_ms":%d}' % (NOW_MS + 60_000)
        self.assertIsNotNone(host.pairing_line('{"v":1,%s}' % code, NOW_MS))
        for v in ("true", "1.0", '"1"'):
            self.assertIsNone(host.pairing_line('{"v":%s,%s}' % (v, code), NOW_MS), v)
            self.assertIsNone(host.run_status('{"v":%s,"state":"PAIRED"}' % v), v)


class PairRound3Test(unittest.TestCase):
    """Codex round 3 on #221 at 5f9254a: 2, the deadline's signal racing the reap; 3, a report begun after the
    deadline; 4, the pipe at descriptor 1024 and up."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.agent = os.path.join(self.tmp, "sagebrush-agent")
        with open(self.agent, "w") as f:
            f.write(STAND_IN)
        os.chmod(self.agent, 0o755)

    def pair(self, fp, report, deadline_s=20, popen=owned.Popen):
        return host.pair(member(self.tmp), {"fingerprint": fp, "serviceOrigin": "https://fleet.example.com"}, report,
                         popen=popen, switch=False, now_ms=lambda: NOW_MS, deadline_s=deadline_s, motd=lambda fp: None,
                         agent=self.agent)

    def test_the_deadlines_signal_never_follows_the_reap(self):
        # (the timer's signal is held until the reap could have happened: it must still come before it, never after)
        import threading
        reaped = threading.Event()
        signals = []

        class Reaping(owned.Popen):
            def wait(self, *a, **k):
                out = owned.Popen.wait(self, *a, **k)
                reaped.set()
                return out
        real_killpg = os.killpg

        def killpg(pgid, sig):
            if threading.current_thread() is not threading.main_thread():
                reaped.wait(1.0)  # (a reap that can happen while the timer is between its check and its signal does)
                signals.append(reaped.is_set())
                return
            return real_killpg(pgid, sig)
        with mock.patch.object(os, "killpg", killpg):  # (the report keeps the main thread busy as the timer fires)
            self.assertFalse(self.pair("code-then-ends", lambda *a, **k: time.sleep(0.5), deadline_s=0.3, popen=Reaping))
        self.assertEqual(signals, [False])  # (the timer signalled, and before the reap)

    def test_the_ordinary_reap_never_comes_between_the_timers_check_and_signal(self):
        # (the command ends on its own, after EOF; the timer, made to fire early, is between its check and its signal)
        import threading
        reaped = threading.Event()
        signals = []

        class Reaping(owned.Popen):
            def wait(self, *a, **k):
                out = owned.Popen.wait(self, *a, **k)
                reaped.set()
                return out

        def killpg(pgid, sig):
            if threading.current_thread() is not threading.main_thread():
                reaped.wait(1.0)
                signals.append(reaped.is_set())
        real_timer = threading.Timer
        early = lambda interval, fn: real_timer(0.1, fn)  # noqa: E731
        with mock.patch.object(os, "killpg", killpg), mock.patch.object(host.threading, "Timer", early):
            self.assertFalse(self.pair("closes-then-ends", lambda *a, **k: None, deadline_s=5, popen=Reaping))
        self.assertNotIn(True, signals)  # (never a signal after the reap: either before it, or none once reaped)

    def test_a_quiesced_pairing_signals_nothing_after_another_reap(self):
        # (Codex round 4 on #221 at 6552433, 2: the pairing still pending, the container-wide stop kills and reaps its
        # child itself; the pairing's timer must then signal nothing)
        import threading
        signals, procs = [], []

        class Kept(owned.Popen):
            def __init__(self, *a, **k):
                owned.Popen.__init__(self, *a, **k)
                procs.append(self)
        real_killpg = os.killpg

        def killpg(pgid, sig):
            if threading.current_thread().name.startswith("Thread") and threading.current_thread() is not runner[0]:
                signals.append(pgid)  # (the timer's signal)
                return
            return real_killpg(pgid, sig)
        reports, done, runner = [], [], []

        def slow(*a, **k):
            reports.append(a)
            time.sleep(1.5)  # (the pairing is held here, past its 0.6 s deadline, and never reaps on its own)
        with mock.patch.object(os, "killpg", killpg):
            t = threading.Thread(target=lambda: done.append(self.pair("hangs", slow, deadline_s=0.6, popen=Kept)))
            runner.append(t)
            t.start()
            for _ in range(100):
                if reports:
                    break
                time.sleep(0.02)
            host.quiesce_pairings()  # (the container-wide stop is about to reap everything)
            real_killpg(procs[0].pid, 9)
            os.waitpid(procs[0].pid, 0)  # (it reaps the child itself, as stop_everything does)
            t.join(10)
        procs[0].returncode = -9  # (reaped above, outside its handle)
        self.assertEqual(signals, [])
        self.assertEqual(done, [False])

    def test_no_signal_at_all_after_another_reap(self):
        # (Codex round 5 on #221 at 64d4847, 2: the pairing's own reader, back from a report after the deadline, must
        # not signal the reaped child's group either, not just its timer)
        import threading
        signals, procs = [], []

        class Kept(owned.Popen):
            def __init__(self, *a, **k):
                owned.Popen.__init__(self, *a, **k)
                procs.append(self)
        real_killpg = os.killpg
        reaped_at = []

        def killpg(pgid, sig):
            if reaped_at:
                signals.append((threading.current_thread().name, pgid))
                return
            return real_killpg(pgid, sig)
        reports, done = [], []

        def slow(*a, **k):
            reports.append(a)
            time.sleep(1.5)  # (back only after the 0.6 s deadline, the child reaped meanwhile)
        with mock.patch.object(os, "killpg", killpg):
            t = threading.Thread(target=lambda: done.append(self.pair("hangs", slow, deadline_s=0.6, popen=Kept)))
            t.start()
            for _ in range(100):
                if reports:
                    break
                time.sleep(0.02)
            host.quiesce_pairings()
            real_killpg(procs[0].pid, 9)
            os.waitpid(procs[0].pid, 0)
            reaped_at.append(time.monotonic())
            t.join(10)
        procs[0].returncode = -9  # (reaped above, outside its handle)
        self.assertEqual(signals, [])
        self.assertEqual(done, [False])

    def test_quiescing_never_waits_for_the_pairings_command(self):
        # (Codex round 5 on #221 at 64d4847, 3: the command closed its output and stays; quiesce_pairings() must
        # return at once, not when the pairing's wait for its exit gives up at the deadline)
        import threading
        procs, reports, done = [], [], []

        class Kept(owned.Popen):
            def __init__(self, *a, **k):
                owned.Popen.__init__(self, *a, **k)
                procs.append(self)
        t = threading.Thread(target=lambda: done.append(
            self.pair("code-then-closes", lambda *a, **k: reports.append(a), deadline_s=5, popen=Kept)))
        t.start()
        for _ in range(100):
            if reports:
                break
            time.sleep(0.02)
        time.sleep(0.2)  # (its output closed: the pairing is waiting for its exit)
        t0 = time.monotonic()
        host.quiesce_pairings()
        took = time.monotonic() - t0
        os.kill(procs[0].pid, 9)  # (the container-wide stop ends it; this test's own child)
        t.join(5)
        self.assertLess(took, 0.5)
        self.assertEqual(done, [False])  # (quiesced: its exit status is not the pairing's to read)
        procs[0].wait(5)

    def test_the_deadline_holds_when_a_descendant_keeps_the_output_open(self):
        # (the read loop's own deadline: the timer kills the command's group, but a descendant that left it holds the
        # output open, so no EOF ever comes; the pairing must still end at its deadline, not wait on the read)
        t0 = time.monotonic()
        try:
            self.assertFalse(self.pair("escapes-holding-output", lambda *a, **k: None, deadline_s=1.0))
            self.assertLess(time.monotonic() - t0, 5)
        finally:
            with open(os.path.join(self.tmp, "escaped")) as f:
                escaped = int(f.read())
            try:
                os.kill(escaped, 9)  # (this test's own descendant, by its recorded pid)
            except ProcessLookupError:
                pass

    def test_a_quiesced_pairing_reads_no_exit_status(self):
        # (tests4 on #221 at 04bc681: quiesced after its output ended and before it exited, the pairing must not read
        # the status of a child the container-wide stop reaped (a stale 0) and report the host paired)
        import threading
        procs, reports, done = [], [], []

        class Kept(owned.Popen):
            def __init__(self, *a, **k):
                owned.Popen.__init__(self, *a, **k)
                procs.append(self)
        t = threading.Thread(target=lambda: done.append(
            self.pair("paired-then-closes", lambda *a, **k: reports.append((a, k)), deadline_s=5, popen=Kept)))
        t.start()
        time.sleep(0.3)  # (its output closed: the pairing waits for its exit)
        host.quiesce_pairings()
        os.kill(procs[0].pid, 9)  # (the container-wide stop ends and reaps it; this test's own child)
        os.waitpid(procs[0].pid, 0)
        t.join(5)
        procs[0].returncode = -9  # (reaped above, outside its handle)
        self.assertEqual(done, [False])
        self.assertEqual(reports, [])

    def test_no_paired_report_after_the_deadline(self):
        # (cx3 on #221 at 6552433: the command paired and ended in time, but the start got to it only after the deadline)
        class PausedReap(owned.Popen):
            pause = 0.4

            def wait(self, *a, **k):
                out = owned.Popen.wait(self, *a, **k)
                time.sleep(self.pause)  # (a scheduling pause after the reap, past the 0.2 s deadline)
                return out
        reports = []
        self.assertFalse(self.pair("already", lambda *a, **k: reports.append(k), deadline_s=0.2, popen=PausedReap))
        self.assertEqual(reports, [])
        PausedReap.pause = 0.0  # (the twin: no pause, paired in time)
        self.assertTrue(self.pair("already", lambda *a, **k: reports.append(k), deadline_s=5, popen=PausedReap))
        self.assertEqual(reports, [{"paired": True}])

    def test_no_report_begins_after_the_deadline(self):
        reports = []

        def slow(*a, **k):
            reports.append(a)
            time.sleep(0.65)  # (the first report returns after the 0.45 s deadline)
        self.assertFalse(self.pair("two-codes", slow, deadline_s=0.45))
        self.assertEqual(len(reports), 1)

    def test_a_pipe_at_descriptor_1024_and_up(self):
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        if hard != resource.RLIM_INFINITY and hard < 1100:
            self.skipTest("the descriptor limit is below 1100")
        if soft != resource.RLIM_INFINITY and soft < 1100:
            resource.setrlimit(resource.RLIMIT_NOFILE, (1100, hard))
            self.addCleanup(resource.setrlimit, resource.RLIMIT_NOFILE, (soft, hard))

        class High(owned.Popen):
            def __init__(self, *a, **k):
                owned.Popen.__init__(self, *a, **k)
                fd = os.dup2(self.stdout.fileno(), 1050)
                self.stdout.close()
                self.stdout = os.fdopen(fd, "rb", buffering=0)
        reports = []
        self.assertTrue(self.pair("paired", lambda *a, **k: reports.append((a, k)), popen=High))
        self.assertEqual(reports[-1], ((), {"paired": True}))


class StopWhilePairingTest(unittest.TestCase):
    """Codex round 2 on #221 at e4196710, item 1: a stop that begins while pairing is pending settles the start as
    Stopping, and the host is never run."""

    def test_no_host_run_after_a_stop(self):
        from sbgpu_agent.lifecycle import Stopping
        gate, runs = prov.MemberGate(), []

        def pair_then_stop(member_, fleet, report):
            gate.begin_stop()  # (the stop arrives while pairing is pending; pairing then succeeds)
            return True
        start = host.launcher(control=None, incarnation=1, machine="mch_x",
                              enrolled_fleet={"fingerprint": "fp", "serviceOrigin": "https://fleet.example.com"},
                              machine_id=lambda m: None, host_json=lambda m: None, do_pair=pair_then_stop,
                              do_run=fake_run(runs.append))
        with self.assertRaises(Stopping):
            start(member("/nonexistent"), None, None, gate=gate)
        self.assertEqual(runs, [])

    def test_a_stop_during_the_hosts_start_waits_for_it(self):
        # (Codex round 5 on #221 at 64d4847, 1: the start is held against the stop, so the stop can't slip in between
        # a check and the start; a stop that begins during it comes after it, and the life cycle then ends the host)
        import threading
        gate, order = prov.MemberGate(), []
        entered = threading.Event()

        def slow_start(m):
            entered.set()
            time.sleep(0.3)
            order.append("started")
        start = host.launcher(control=None, incarnation=1, machine="mch_x", enrolled_fleet=None,
                              machine_id=lambda m: None, host_json=lambda m: None, do_pair=lambda *a: True,
                              do_run=fake_run(slow_start, "proc"))
        t = threading.Thread(target=lambda: order.append(start(member("/nonexistent"), None, None, gate=gate)))
        t.start()
        entered.wait(5)
        gate.begin_stop()
        order.append("stop")
        t.join(5)
        self.assertEqual(order, ["started", "stop", ("proc", None)])

    def test_the_real_run_is_held_by_the_guard(self):
        # (host.run starts its command inside the guard: a guard that refuses means no command at all)
        from sbgpu_agent.lifecycle import Stopping
        gate = prov.MemberGate()
        gate.begin_stop()
        starts = []
        with self.assertRaises(Stopping):
            host.run(member("/nonexistent"), popen=lambda *a, **k: starts.append(a), switch=False,
                     guard=lambda: host.unless_stopping(gate))
        self.assertEqual(starts, [])

    def test_no_stop_runs_the_host(self):
        gate, runs = prov.MemberGate(), []
        start = host.launcher(control=None, incarnation=1, machine="mch_x",
                              enrolled_fleet={"fingerprint": "fp", "serviceOrigin": "https://fleet.example.com"},
                              machine_id=lambda m: None, host_json=lambda m: None, do_pair=lambda *a: True,
                              do_run=fake_run(runs.append, "proc"))
        self.assertEqual(start(member("/nonexistent"), None, None, gate=gate), ("proc", None))
        self.assertEqual(len(runs), 1)


class RunTest(unittest.TestCase):
    """The host's own start (Codex on #221 at 7abc99f, F1: a host that failed or exited at once went unnoticed)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.agent = os.path.join(self.tmp, "sagebrush-agent")
        with open(self.agent, "w") as f:
            f.write(STAND_IN)
        os.chmod(self.agent, 0o755)
        self.before = set(owned.OWNED)

    def run_host(self, mode, ready_s=20, **kw):
        with open(os.path.join(self.tmp, "run-mode"), "w") as f:
            f.write(mode)
        return host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=ready_s, **kw)

    def test_up_once_it_says_its_state(self):
        proc = self.run_host("up")
        try:
            self.assertIsNone(proc.poll())
            self.assertEqual(proc.last_line, '{"v":1,"state":"PAIRED","serving":true}')  # (stderr is read)
        finally:
            prov.stop(proc, grace=2)

    def test_a_failure_a_refusal_an_exit_or_silence_fails_the_start(self):
        for mode, ready_s in (("failed", 20), ("refused", 20), ("noise-then-refused", 20), ("exits", 20),
                              ("silent", 1.0)):
            t0 = time.monotonic()
            with self.assertRaises(host.HostError, msg=mode):
                self.run_host(mode, ready_s)
            self.assertLess(time.monotonic() - t0, 10, mode)
            self.assertEqual(set(owned.OWNED) - self.before, set(), mode)  # (its group killed and reaped)

    def test_up_then_exited_before_it_was_taken_fails_the_start(self):
        # (Codex on #221 at e5f820b, F1: the state was said, but the host had exited before the start read it)
        def popen_then_exit(*a, **k):
            proc = owned.Popen(*a, **k)
            os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT)  # (it has exited, not reaped, before run reads)
            return proc
        with open(os.path.join(self.tmp, "run-mode"), "w") as f:
            f.write("up-then-exits")
        with self.assertRaises(host.HostError) as caught:
            host.run(member(self.tmp), popen=popen_then_exit, switch=False, agent=self.agent, ready_s=20)
        # (cx3 at c5dcbf7, 1: it said its state, so it may have served: the failed start hands it to the stop as
        # served, and its stop's save fails (the host gone), so the pod is held, never "never served")
        e = caught.exception
        self.assertIs(e.served, True)
        result = hoststop.stop_and_save(e.proc, member(self.tmp), None, int(time.time() * 1000) + 60_000, grace=1,
                                        stop_path=os.path.join(self.tmp, "stop.json"),
                                        credential_path=os.path.join(self.tmp, "save.json"))
        self.assertEqual(result, {"state": "failed", "word": "exited"})
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_read_error_before_the_state_line_is_the_served_stop(self):
        # (cx3 at 010f9ff: a read error ends the reader before it sees the host's state line (restored, then served,
        # then exited); a finished reader isn't a drained one, so never-served isn't proven: the served stop, held)
        for err in (OSError, ValueError):
            class Pipe:
                def __init__(self, raw):
                    self.raw, self.n = raw, 0

                def readline(self, n=-1):
                    self.n += 1
                    if self.n == 2:  # (the state line, unread)
                        raise err("injected")
                    return self.raw.readline(n)

                def __getattr__(self, k):
                    return getattr(self.raw, k)
            procs = []

            def popen(*a, **kw):
                p = owned.Popen(*a, **kw)
                p.stdout = Pipe(p.stdout)
                procs.append(p)
                return p
            with open(os.path.join(self.tmp, "run-mode"), "w") as f:
                f.write("up-then-exits")
            try:
                with self.assertRaises(host.HostError, msg=err) as caught:
                    host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=20, popen=popen)
                self.assertIs(caught.exception.served, True, err)
                self.assertIs(caught.exception.never_served(), False, err)
            finally:
                for p in procs:
                    prov.stop(p, grace=2)
            try:  # (the stand-in's mark: under load its group may be killed before it writes it)
                os.unlink(os.path.join(self.tmp, "printed"))
            except FileNotFoundError:
                pass
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_restore_line_left_in_the_queue_never_reaches_the_heartbeat_after_the_stop(self):
        # (Codex auto-review at 010f9ff, 2: a waiting_for_key line still queued when the proof is asked after the
        # stop is the stopped host's past: no "awaiting_key" heartbeat, no restore credential refresh)
        from sbgpu_agent.lifecycle import Stopping
        seen = []
        with open(os.path.join(self.tmp, "run-mode"), "w") as f:
            f.write("restoring-then-silent")
        def stopping():  # (from its first look, once the host has said its line: nothing is taken in the start)
            time.sleep(1.0)
            return True
        with mock.patch.object(host, "_take_queued", lambda lines, on_restoring: False), \
                self.assertRaises(Stopping) as caught:  # (the line left queued at the stop, as in the race)
            host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=30, on_restoring=seen.append,
                     stopping=stopping)
        prov.stop(caught.exception.proc, grace=2)
        self.assertIs(caught.exception.never_served(), True)
        self.assertEqual(seen, [])  # (asked after the stop: the queued line never reaches on_restoring)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_failed_start_whose_reader_is_still_reading_is_the_served_stop(self):
        # (cx3 at 6907fb1: the start times out, but its reader is still alive after its join (a descendant holds the
        # output), so a state line may be in its hands, unread: never-served isn't proven, and the failed start hands
        # the host to the stop as served (held), never "never served")
        try:
            with self.assertRaises(host.HostError) as caught:
                self.run_host("silent-escapes", ready_s=0.5)
            e = caught.exception
            self.assertIs(e.served, True)
            self.assertIsNotNone(e.proc)
        finally:
            with open(os.path.join(self.tmp, "escaped")) as f:
                escaped = int(f.read())
            try:
                os.kill(escaped, 9)  # (this test's own descendant, by its recorded pid)
            except ProcessLookupError:
                pass
        prov.stop(e.proc, grace=2)  # (its output closed now: reaped)

    def test_an_exited_host_whose_output_a_descendant_holds_answers_at_once(self):
        # (cx3 at c5dcbf7, 2: the host exited, but a descendant that left its group keeps its output open; the stop
        # gives what it said a bounded drain, then answers "exited" (held), never waiting out the save's ceiling)
        from sbgpu_agent.lifecycle import Stopping
        try:
            with self.assertRaises(Stopping) as caught:
                self.run_host("up-escapes-then-exits", ready_s=30, stopping=self.exited_stopping())
            e = caught.exception
            self.assertIs(e.served, True)
            t0 = time.monotonic()
            with mock.patch.object(hoststop, "EXITED_DRAIN_S", 1.0):  # (the drain's length is hoststop's row's)
                result = hoststop.stop_and_save(e.proc, member(self.tmp), None, int(time.time() * 1000) + 60_000,
                                                grace=1, stop_path=os.path.join(self.tmp, "stop.json"),
                                                credential_path=os.path.join(self.tmp, "save.json"))
            self.assertEqual(result, {"state": "failed", "word": "exited"})
            self.assertLess(time.monotonic() - t0, 10)
        finally:
            with open(os.path.join(self.tmp, "escaped")) as f:
                escaped = int(f.read())
            try:
                os.kill(escaped, 9)  # (this test's own descendant, by its recorded pid)
            except ProcessLookupError:
                pass
        prov.stop(e.proc, grace=2)  # (its output closed now: reaped)

    def test_a_failed_start_kills_the_hosts_whole_group(self):
        # (the start's own kill, with no deadline timer involved: the grandchild in the host's group ends too)
        with self.assertRaises(host.HostError):
            self.run_host("failed-with-grandchild")
        with open(os.path.join(self.tmp, "run-grandchild")) as f:
            g = int(f.read())
        for _ in range(100):  # (the grandchild is the test process's orphan now; a zombie or gone means it ended)
            try:
                with open("/proc/%d/stat" % g, "rb") as f:
                    st = f.read()
            except OSError:
                break
            if st[st.rfind(b")") + 2:].split()[0] == b"Z":
                break
            time.sleep(0.05)
        else:
            os.kill(g, 9)
            self.fail("the failed start left the host's grandchild running")

    def test_a_line_past_the_limit_is_never_a_record(self):
        # (Codex round 2 on #221 at e4196710, item 2: the tail of a 4,097-byte line was taken for a state)
        t0 = time.monotonic()
        with self.assertRaises(host.HostError):
            self.run_host("long-then-state")
        self.assertLess(time.monotonic() - t0, 10)
        self.assertEqual(set(owned.OWNED) - self.before, set())
        proc = self.run_host("at-limit-then-state")  # (a line of exactly the limit, then a state: a start)
        prov.stop(proc, grace=2)

    def test_a_state_read_after_the_deadline_is_too_late(self):
        # (Codex round 2, item 3: a state read after the deadline, waiting in the queue, was taken)
        import threading
        main = threading.main_thread()
        late = lambda: 1000.0 if threading.current_thread() is not main else 0.0  # noqa: E731 (the reader reads late)
        with open(os.path.join(self.tmp, "run-mode"), "w") as f:
            f.write("up")
        with self.assertRaises(host.HostError):
            host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=150, clock=late)
        self.assertEqual(set(owned.OWNED) - self.before, set())
        for read_at, ok in ((150.0, False), (149.999, True)):  # (read exactly at the deadline: too late; just before: a start)
            clock = lambda r=read_at: r if threading.current_thread() is not main else 0.0  # noqa: E731
            if ok:
                prov.stop(host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=150, clock=clock), grace=2)
            else:
                with self.assertRaises(host.HostError, msg=read_at):
                    host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=150, clock=clock)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_after_the_start_a_long_lines_tail_is_not_the_last_line(self):
        proc = self.run_host("up-then-long")
        try:
            time.sleep(1.0)  # (the long line has been read by now)
            self.assertEqual(proc.last_line, '{"v":1,"state":"PAIRED","serving":true}')  # (no piece of the long line)
        finally:
            prov.stop(proc, grace=2)

    def test_a_refused_restore_fails_the_start_before_the_host_serves(self):
        # (Codex auto-review at 1a1de10, 2: on_restoring refusing the restore line ends the start: the host's
        # group killed, its state line never taken)
        t0 = time.monotonic()
        with self.assertRaises(host.HostError):
            self.run_host("restores", ready_s=1.0,
                          on_restoring=lambda line: False if '"restored"' in line else None)
        self.assertLess(time.monotonic() - t0, 5)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_restore_keeps_the_start_alive_until_the_host_is_up(self):
        # (fleet2, Dec 3: no state line until the restore has finished; its lines count as alive, every 5 to 60 s)
        seen = []
        with open(os.path.join(self.tmp, "run-mode"), "w") as f:
            f.write("restores")
        t0 = time.monotonic()
        proc = host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=1.0, on_restoring=seen.append)
        try:
            self.assertGreater(time.monotonic() - t0, 1.5)  # (past one ready_s, kept alive by the restore)
            self.assertEqual(len(seen), 7)  # (the wait, five progress lines, then restored: every restore line)
            self.assertEqual(json.loads(seen[0]), {"v": 1, "restoring": "waiting_for_key"})
            self.assertEqual(json.loads(seen[-1]), {"v": 1, "restored": {"snapshot": "s1", "bytes": 9}})
        finally:
            prov.stop(proc, grace=2)

    def test_a_failed_restore_or_a_silent_one_fails_the_start(self):
        for mode in ("restore-fails", "restoring-then-silent"):
            t0 = time.monotonic()
            with self.assertRaises(host.HostError, msg=mode):
                self.run_host(mode, ready_s=1.0)
            self.assertLess(time.monotonic() - t0, 5, mode)
            self.assertEqual(set(owned.OWNED) - self.before, set(), mode)

    def test_only_a_valid_restore_line_keeps_the_start_alive(self):
        # (Codex 7 on #253: a restoring line the table rejects is neither reported nor a sign of life)
        seen = []
        t0 = time.monotonic()
        with self.assertRaises(host.HostError):
            self.run_host("malformed-restoring", ready_s=1.0, on_restoring=seen.append)
        self.assertLess(time.monotonic() - t0, 2.5)
        self.assertEqual(seen, [])

    def test_a_restore_line_read_before_a_stop_still_counts(self):
        # (Codex auto-review at dd427ef, 3: the stop comes with the restore's end already read but not yet taken;
        # it still reaches on_restoring, so the never-served answer names the restored snapshot)
        from sbgpu_agent.lifecycle import Stopping
        mark = os.path.join(self.tmp, "printed")

        def stopping():
            end = time.monotonic() + 10
            while not os.path.exists(mark) and time.monotonic() < end:
                time.sleep(0.02)
            return True  # (from its first look: nothing is taken in the start loop)
        seen, restored = [], {}

        def on_restoring(line):
            seen.append(line)
            snap = host.restored_snapshot(line)
            if snap:
                restored["snapshot"] = snap
        with self.assertRaises(Stopping) as caught:
            self.run_host("restored-then-marked", ready_s=30, stopping=stopping, on_restoring=on_restoring)
        try:
            self.assertEqual(restored, {"snapshot": "ef" * 32})
            self.assertEqual(len(seen), 1)
            self.assertIsNone(caught.exception.served)  # (no state line: decided at its stop's end)
        finally:
            prov.stop(caught.exception.proc, grace=2)
        self.assertIs(caught.exception.never_served(), True)
        self.assertEqual(len(seen), 1)  # (each restore line once)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def exited_stopping(self):
        """A stopping() that says yes once the stand-in has exited (a zombie: its pid, from its mark, unreaped)."""
        mark = os.path.join(self.tmp, "printed")

        def stopping():
            end = time.monotonic() + 10
            while time.monotonic() < end:
                try:
                    with open(mark) as f:
                        pid = int(f.read())
                    with open("/proc/%d/stat" % pid) as f:
                        if f.read().rsplit(")", 1)[1].split()[0] == "Z":
                            break
                except (OSError, ValueError):
                    pass
                time.sleep(0.02)
            time.sleep(0.2)  # (and its reader has queued what it said)
            return True
        return stopping

    def test_an_exited_hosts_restore_line_read_before_the_stop_still_counts(self):
        # (#275's campaign: the host has exited by the stop; the restore line it read before still reaches
        # on_restoring, so its snapshot is kept; it never said its state, so nothing is handed to the stop)
        from sbgpu_agent.lifecycle import Stopping
        seen = []
        with self.assertRaises(Stopping) as caught:
            self.run_host("restored-then-exits", ready_s=30, stopping=self.exited_stopping(), on_restoring=seen.append)
        self.assertIsNone(getattr(caught.exception, "proc", None))
        self.assertEqual([json.loads(x) for x in seen], [{"v": 1, "restored": {"snapshot": "ef" * 32, "bytes": 9}}])
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_an_exited_host_whose_lines_arent_all_read_is_the_served_stop(self):
        # (cx3 at dd2b09e: the host exited, but its reader hasn't queued all it said (its state line may be among
        # them) when the stop comes: never-served isn't proven, so the stop is the served one, fail closed)
        from sbgpu_agent.lifecycle import Stopping
        release = threading.Event()

        class Pipe:  # (the reader held after the first line: whatever follows is unread at the stop)
            def __init__(self, raw):
                self.raw, self.n = raw, 0

            def readline(self, n):
                self.n += 1
                if self.n == 2:
                    release.wait(10)
                return self.raw.readline(n)

            def __getattr__(self, k):
                return getattr(self.raw, k)
        procs = []

        def popen(*a, **kw):
            p = owned.Popen(*a, **kw)
            p.stdout = Pipe(p.stdout)
            procs.append(p)
            return p
        try:
            with open(os.path.join(self.tmp, "run-mode"), "w") as f:
                f.write("up-then-exits")
            with self.assertRaises(Stopping) as caught:
                host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=30, popen=popen,
                         stopping=self.exited_stopping())
            self.assertIs(caught.exception.served, True)
            self.assertIs(caught.exception.proc, procs[0])
        finally:
            release.set()
            for p in procs:
                prov.stop(p, grace=2)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_state_line_read_after_the_start_ended_still_counts(self):
        # (cx3 at f9c5315: the reader reads the state line only after the start stopped taking lines (during its
        # join); it still counts: the stop is the served one, never never-served)
        from sbgpu_agent.lifecycle import Stopping
        release = threading.Event()

        class Pipe:  # (held after the first line, until the start has ended: the state line comes after)
            def __init__(self, raw):
                self.raw, self.n = raw, 0

            def readline(self, n):
                self.n += 1
                if self.n == 2:
                    release.wait(10)
                return self.raw.readline(n)

            def __getattr__(self, k):
                return getattr(self.raw, k)
        procs = []

        def popen(*a, **kw):
            p = owned.Popen(*a, **kw)
            p.stdout = Pipe(p.stdout)
            procs.append(p)
            return p
        real_kill = host._kill_group

        def kill_then_release(proc):  # (the start has ended: its lines are no longer taken)
            release.set()
            return real_kill(proc)
        try:
            with open(os.path.join(self.tmp, "run-mode"), "w") as f:
                f.write("up-then-exits")
            with mock.patch.object(host, "_kill_group", kill_then_release), self.assertRaises(Stopping) as caught:
                host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=30, popen=popen,
                         stopping=self.exited_stopping())
            self.assertIs(caught.exception.served, True)
            self.assertIs(caught.exception.proc, procs[0])
        finally:
            release.set()
            for p in procs:
                prov.stop(p, grace=2)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_live_hosts_state_line_read_after_the_start_ended_counts(self):
        # (the same for a live host: its state line read only once the start stopped taking lines still counts)
        from sbgpu_agent.lifecycle import Stopping
        release = threading.Event()
        mark = os.path.join(self.tmp, "printed")

        class Pipe:  # (held before its first line, the state line, until the start has ended)
            def __init__(self, raw):
                self.raw, self.n = raw, 0

            def readline(self, n):
                self.n += 1
                if self.n == 1:
                    release.wait(10)
                return self.raw.readline(n)

            def __getattr__(self, k):
                return getattr(self.raw, k)
        procs = []

        def popen(*a, **kw):
            p = owned.Popen(*a, **kw)
            p.stdout = Pipe(p.stdout)
            procs.append(p)
            return p

        def stopping():
            end = time.monotonic() + 10
            while not os.path.exists(mark) and time.monotonic() < end:
                time.sleep(0.02)
            return True
        try:
            with open(os.path.join(self.tmp, "run-mode"), "w") as f:
                f.write("up-then-marked")
            with self.assertRaises(Stopping) as caught:
                host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=30, popen=popen, stopping=stopping)
            self.assertIsNone(caught.exception.served)  # (alive: decided only at its stop's end)
            release.set()  # (the start has ended: the reader reads the state line now)
            time.sleep(0.5)
        finally:
            release.set()
            for p in procs:
                prov.stop(p, grace=2)
        # (its stop has ended and its reader finished: the state line it read after the start still counts)
        self.assertIs(caught.exception.never_served(), False)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_an_exited_host_that_served_is_the_served_stop_and_held(self):
        # (Codex auto-review at 35e4c57, 1: the host served, took writes and exited before the stop read its state
        # line; the stop is the served one: its save fails (the host gone) and the pod is held, never "never served"
        # with the old snapshot)
        from sbgpu_agent import main
        from sbgpu_agent.lifecycle import Stopping
        with self.assertRaises(Stopping) as caught:
            self.run_host("up-then-exits", ready_s=30, stopping=self.exited_stopping())
        e = caught.exception
        self.assertIs(e.served, True)
        result = hoststop.stop_and_save(e.proc, member(self.tmp), None, int(time.time() * 1000) + 60_000, grace=1,
                                        stop_path=os.path.join(self.tmp, "stop.json"),
                                        credential_path=os.path.join(self.tmp, "save.json"))
        prov.stop(e.proc, grace=2)
        self.assertEqual(result, {"state": "failed", "word": "exited"})
        out = dict(result, attempted=True, save=host.final_save(dict(result, attempted=True), True, 0))
        self.assertTrue(main.unsaved(out))
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_host_that_said_its_state_before_the_stop_has_served(self):
        # (Codex auto-review at 7338d16: the host says its state (it may serve, and take writes) and the stop comes
        # before the start takes the line: the host is never killed, it is the stop's, as served)
        from sbgpu_agent.lifecycle import Stopping
        mark = os.path.join(self.tmp, "printed")

        def stopping():
            end = time.monotonic() + 10
            while not os.path.exists(mark) and time.monotonic() < end:
                time.sleep(0.02)
            return True
        with self.assertRaises(Stopping) as caught:
            self.run_host("up-then-marked", ready_s=30, stopping=stopping)
        proc = caught.exception.proc
        try:
            self.assertIsNone(caught.exception.served)  # (alive: decided only at its stop's end)
            self.assertIsNone(proc.poll())  # (alive: its own stop saves)
        finally:
            prov.stop(proc, grace=2)
        self.assertIs(caught.exception.never_served(), False)  # (it said its state: it served)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_stop_ends_the_wait_for_a_restore(self):
        # (a restore waiting for a key that never comes can't hold the machine's stop: the start is Stopping at once)
        from sbgpu_agent.lifecycle import Stopping
        with open(os.path.join(self.tmp, "run-mode"), "w") as f:
            f.write("restoring-then-silent")
        t0 = time.monotonic()
        stop_at = t0 + 0.5
        with self.assertRaises(Stopping) as caught:
            host.run(member(self.tmp), switch=False, agent=self.agent, ready_s=30,
                     stopping=lambda: time.monotonic() >= stop_at)
        self.assertLess(time.monotonic() - t0, 5)
        try:  # (the host is left alive for its own stop, which says it never served)
            self.assertIsNone(caught.exception.proc.poll())
            self.assertIsNone(caught.exception.served)  # (decided only at its stop's end)
        finally:
            prov.stop(caught.exception.proc, grace=2)
        self.assertIs(caught.exception.never_served(), True)  # (its reader finished, no state line: proven)
        self.assertEqual(set(owned.OWNED) - self.before, set())

    def test_a_missing_command_fails_the_start(self):
        with self.assertRaises(host.HostError):
            host.run(member(self.tmp), switch=False, agent=os.path.join(self.tmp, "nonexistent"))

    def test_the_status_lines(self):
        self.assertEqual(host.run_status('{"v":1,"state":"FRESH"}'), "up")
        self.assertEqual(host.run_status('{"v":1,"state":"PAIRED","serving":true}'), "up")
        for failed in ('{"v":1,"refused":"busy"}', '{"v":1,"failed":"error"}', '{"v":1,"state":"X","refused":"y"}'):
            self.assertEqual(host.run_status(failed), "failed")
        self.assertEqual(host.run_status('{"v":1,"restore_failed":"storage"}'), "failed")
        self.assertEqual(host.run_status('{"v":1,"restoring":"waiting_for_key"}'), "restoring")
        self.assertEqual(host.run_status('{"v":1,"restoring":{"done_bytes":1,"total_bytes":null}}'), "restoring")
        for other in ('{"v":2,"state":"PAIRED"}', '{"v":1,"state":1}', '{"v":1,"warning":"w"}', "[]", "x", ""):
            self.assertIsNone(host.run_status(other))


class KernelConfigTest(unittest.TestCase):
    """host.json's kernel fields: the CPython kernel child from the pod's sagebrush venv when it holds this start's
    pinned wheel, an environment of exactly PATH, the CUDA library path and the provider's CUDA_VISIBLE_DEVICES
    (sec2's S4: never a token)."""
    WHEEL = {"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/x.whl", "sha256": "ab" * 32}

    def k(self, environ=None, pins=None, ready=True, isdir=lambda p: False):
        return host.kernel_config(venv="/opt/sb-venv", environ=environ or {}, isdir=isdir,
                                  load=lambda: pins if pins is not None else {"wheel": self.WHEEL},
                                  ready=lambda pin, venv: ready and pin == self.WHEEL and venv == "/opt/sb-venv")

    def test_no_venv_no_kernel_fields(self):
        self.assertEqual(host.kernel_config(venv="/nonexistent/sb-venv", environ={}, load=lambda: {"wheel": self.WHEEL}), {})

    def test_only_a_venv_holding_this_starts_pinned_wheel(self):
        # (Codex final round at bb69072, 2: a v2 pin, or a venv left by another pin, gives the host's own kernel)
        self.assertEqual(self.k(pins={}), {})
        self.assertEqual(self.k(ready=False), {})

        def bad():
            raise host.pins.PinError("x")
        self.assertEqual(host.kernel_config(venv="/opt/sb-venv", environ={}, load=bad, ready=lambda *a: True), {})

    def test_the_venv_gives_the_kernel_child_and_a_narrow_env(self):
        environ = {"CUDA_VISIBLE_DEVICES": "0,1", "SBGPU_AGENT_TOKEN": "secret", "HOME": "/root", "PATH": "/evil"}
        k = self.k(environ, isdir=lambda p: p == host.CUDA_LIB)
        self.assertEqual(k["kernel_cmd"], ["/opt/sb-venv/bin/python", "-c", host.KERNEL_START])
        self.assertIn("'sagebrush.remote.fd'", host.KERNEL_START)
        self.assertEqual(k["kernel_env"], {"PATH": "/opt/sb-venv/bin:/usr/local/bin:/usr/bin:/bin",
                                           "LD_LIBRARY_PATH": host.CUDA_LIB, "CUDA_VISIBLE_DEVICES": "0,1"})
        # (the provider's mask verbatim, the empty one (no GPU) and a MIG name too: Codex final round at bb69072, 5)
        eight = ",".join("GPU-0123456%d-89ab-cdef-0123-456789abcdef" % i for i in range(8))  # (327 characters: Codex at 86fb7b5, 1)
        for cvd in ("", "MIG-GPU-01234567-89ab-cdef-0123-456789abcdef/1/0", "GPU-01234567-89ab-cdef-0123-456789abcdef,1", eight):
            self.assertEqual(self.k({"CUDA_VISIBLE_DEVICES": cvd})["kernel_env"]["CUDA_VISIBLE_DEVICES"], cvd)
        # (no CUDA dir, no CUDA_VISIBLE_DEVICES, or a malformed one: left out, never invented)
        for env in ({}, {"CUDA_VISIBLE_DEVICES": "0;rm -rf /"}, {"CUDA_VISIBLE_DEVICES": "0" * 4097}):
            self.assertEqual(self.k(env)["kernel_env"], {"PATH": "/opt/sb-venv/bin:/usr/local/bin:/usr/bin:/bin"}, env)

    def test_host_json_carries_the_kernel_fields_only_with_the_venv(self):
        import pwd
        me = pwd.getpwuid(os.getuid())
        member = type("M", (), {"uid": me.pw_uid, "gid": me.pw_gid, "name": me.pw_name})()
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        state = os.path.join(d, "state")
        host.write_host_json(member, state_dir=state, kernel=lambda: {}, bun=lambda: {})
        with open(os.path.join(state, "host.json")) as f:
            self.assertEqual(set(json.load(f)), {"listen", "backup_exclude", "local_link"})
        k = {"kernel_cmd": ["/opt/sb-venv/bin/python", "-m", "sagebrush.remote.fd"], "kernel_env": {"PATH": "/x"}}
        host.write_host_json(member, state_dir=state, kernel=lambda: k, bun=lambda: {})
        with open(os.path.join(state, "host.json")) as f:
            o = json.load(f)
        self.assertEqual((o["kernel_cmd"], o["kernel_env"]), (k["kernel_cmd"], k["kernel_env"]))


class WayInCandidatesTest(unittest.TestCase):
    # (SEC on #844: the agent takes enroll's candidates only when EVERY entry is {kind:"url", addr} with addr exactly
    #  wss://<host>[:port] (no path, query, userinfo or fragment), at most WAY_IN_MAX_CANDIDATES; else the whole field
    #  is ignored)
    OK = {"kind": "url", "addr": "wss://abc123-7780.proxy.runpod.net"}

    def test_well_formed_lists_are_taken_whole(self):
        for v in ([], [self.OK], [self.OK, {"kind": "url", "addr": "wss://h.example:8443"}],
                  [{"kind": "url", "addr": "wss://localhost"}], [{"kind": "url", "addr": "wss://a.b:65535"}],
                  [{"kind": "url", "addr": "wss://a.b:1"}], [self.OK] * host.WAY_IN_MAX_CANDIDATES):
            self.assertEqual(host.way_in_candidates(v), v, v)
        self.assertEqual(host.WAY_IN_MAX_CANDIDATES, 16)

    def test_any_one_bad_entry_drops_the_whole_field(self):
        addrs = [
            "ws://abc.proxy.runpod.net", "https://abc.proxy.runpod.net", "wss://", "wss://abc.proxy.runpod.net/",
            "wss://abc.proxy.runpod.net/path", "wss://abc.proxy.runpod.net?x=1", "wss://abc.proxy.runpod.net#f",
            "wss://user@abc.proxy.runpod.net", "wss://user:pw@abc.proxy.runpod.net", "wss://ABC.proxy.runpod.net",
            "WSS://abc.proxy.runpod.net", "wss://abc.proxy.runpod.net:0", "wss://abc.proxy.runpod.net:65536",
            "wss://abc.proxy.runpod.net:080", "wss://abc.proxy.runpod.net:", "wss://-abc.proxy.runpod.net",
            "wss://abc-.proxy.runpod.net", "wss://abc..runpod.net", "wss://abc.runpod.net.", "wss://a b.runpod.net",
            "wss://[::1]:7780", "wss://abc.proxy.runpod.net\n", " wss://abc.proxy.runpod.net",
            "wss://" + "a" * 64 + ".net", "wss://" + ".".join(["a" * 63] * 4) + ".ab",
            "wss://abc.proxy.runpod.net\\@evil.example", "wss://abc.proxy.runpod.net%2f",
        ]
        bad = [{"kind": "url", "addr": a} for a in addrs] + [
            {"kind": "tunnel", "addr": self.OK["addr"]}, {"addr": self.OK["addr"]}, {"kind": "url"},
            dict(self.OK, extra=1), {"kind": "url", "addr": 1}, {"kind": "url", "addr": None},
            "wss://abc.proxy.runpod.net", None, [self.OK],
        ]
        for b in bad:
            with self.subTest(b):
                self.assertEqual(host.way_in_candidates([self.OK, b]), [])
        for v in (None, {}, "x", self.OK, [self.OK] * (host.WAY_IN_MAX_CANDIDATES + 1)):
            self.assertEqual(host.way_in_candidates(v), [], v)

    def test_the_253_character_name_bound(self):
        name = ".".join(["a" * 63] * 3) + "." + "a" * 61  # (253 characters)
        self.assertEqual(len(name), 253)
        self.assertEqual(len(host.way_in_candidates([{"kind": "url", "addr": "wss://" + name}])), 1)
        self.assertEqual(host.way_in_candidates([{"kind": "url", "addr": "wss://" + name + "a"}]), [])

    def test_entries_are_copied_not_shared(self):
        v = [dict(self.OK)]
        out = host.way_in_candidates(v)
        v[0]["addr"] = "wss://changed.example"
        self.assertEqual(out, [self.OK])
