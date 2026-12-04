"""The member's life cycle on a container machine (DESIGN.md section 4, the slim E/D/F design v2): after enroll, the
member's user, the restore of their saved home, then provisioning (the token handoff and `sagebrush remote
--provisioned` as the member); at a stop, no new member process, the daemon ended, then the one final save.

The pod is its user's (William, Dec 2): nothing here defends the pod against its own user.  The order exists for the
user's data: the notebooks start on the restored home, a failed restore fails the start (no save can then make an
empty home HEAD), and the final save sees a home nobody is still writing."""

import threading

from sbgpu_agent import provision as prov

SETUP_WAIT_S = 3 * prov.ENROLL_TIMEOUT_S + 60  # (a stop waits this long for a start in progress to settle)


NEVER_SERVED = {"state": "never_served", "attempted": False}  # (Lifecycle.stop's result when the host never served)


class Stopping(Exception):
    """The machine began stopping while it was being set up: nothing more of the member's is started."""


class Lifecycle:
    """`control` is the enrolled Control; `restore(member)` returns the restore record ({snapshotId, etag}, both None
    for no saved snapshot) or raises, and `save(member, record)` makes the final save.  Both are injectable: storage
    parts 3 and 4 provide them; until then restore records nothing and saves stay off.  `provision` is the member
    service: none by default (the agent host's launcher plugs in here; provision.provision, `sagebrush remote
    --provisioned`, is the Dec 8 fallback and needs control's provision handler)."""

    def __init__(self, control, incarnation, restore=None, save=None, ensure_member=prov.ensure_member,
                 provision=None, stop_daemon=prov.stop, processes=prov.member_processes, sweep=prov.sweep_member,
                 host_stop=None):
        self.control, self.incarnation = control, incarnation
        self.host_stop = host_stop  # (the agent host's own stop and final save: host.host_stopper)
        self.restore, self.save = restore, save
        self.ensure_member, self.provision, self.stop_daemon, self.processes = (ensure_member, provision, stop_daemon,
                                                                               processes)
        self.sweep = sweep
        self.gate = prov.MemberGate()
        self.member = None
        self.record = None  # (the restore's record, set only once it has published; None means saves stay off)
        self.daemon = None
        self.remote_id = None
        self._handoff = None  # (the latest handoff held)
        self._lock = threading.Lock()
        self._settled = threading.Event()  # (set once start() has returned or raised)
        self._started = False
        self._stop_lock = threading.Lock()  # (one stop at a time: a second waits for the first and has its result)
        self._stopped = False
        self._stop_result = None
        self.served = False
        self.never_served = None  # (an attached host's never-served proof: host.never_served_proven, or None)
        self.restored = None  # (a dict: "snapshot", the one the host's restore named, if any; host.host_lifecycle's)

    # ---- the start
    def start(self):
        """The member, the restore, then provisioning.  Any failure propagates (the machine stops): a ProvisionError,
        ReplaceMachine, a ControlError, the restore's own error, or Stopping when a stop began meanwhile.  A stop
        that arrives during the start is honoured at each step: no provisioning after it, and a member service that
        came up while it was arriving is ended here, before stop() may save."""
        with self._lock:  # (stop() sets closing, then reads _started under this lock: one of the two sees the other)
            if self.gate.closing:
                raise Stopping()  # (a stop came before the start began: nothing is restored or started)
            self._started = True
        try:
            self.member = self.ensure_member()
            if self.restore is not None:
                self.record = self.restore(self.member)
            if self.gate.closing:
                raise Stopping()
            if self.provision is None:
                return  # (no member service configured: the member and the restore only)
            try:
                daemon, remote_id = self.provision(self.member, self.fetch_token, self.report_remote, gate=self.gate,
                                                   processes=self.processes)
            except Exception as e:
                # (the agent host, attached to a stop during its start or to a failed start: it may have served, so it
                # is the stop's to end, with its final save.  Only its `never_served` (host.never_served_proven) may
                # later make the answer "never served")
                proc = getattr(e, "proc", None)
                if proc is not None and self.host_stop is not None:
                    self.daemon, self.served = proc, getattr(e, "served", None) is True
                    self.never_served = getattr(e, "never_served", None)
                elif proc is not None and isinstance(e, Stopping):
                    self.stop_daemon(proc, uid=self.member.uid, processes=self.processes)
                raise
            self.served = True  # (the member service said its state: from here it may have served the member)
            if self.gate.closing:  # (the stop came while the service was coming up)
                if self.host_stop is not None:  # (the agent host saves as it stops: never ended unsaved)
                    self.daemon, self.remote_id = daemon, remote_id
                    raise Stopping()
                self.stop_daemon(daemon, uid=self.member.uid, processes=self.processes)
                raise Stopping()
            self.daemon, self.remote_id = daemon, remote_id
        finally:
            self._settled.set()

    def fetch_token(self, failed):
        """For provision(): None asks for a token (on the latest handoff held, or none); (handoff, outcome) reports
        that handoff's failure, which control answers with the next token.  Returns (token as a bytearray, handoff)."""
        if failed is None:
            r = self.control.provision(self.incarnation, self._handoff, None)
        else:
            r = self.control.provision(self.incarnation, failed[0], {"outcome": failed[1]})
        if r.get("kind") != "token":
            raise prov.ProvisionError("provision-answer")
        expected = 1 if self._handoff is None else self._handoff + 1
        if r["handoff"] != expected:
            raise prov.ProvisionError("provision-answer")  # (control mints exactly the next handoff)
        self._handoff = r["handoff"]
        return bytearray(r["token"].encode("utf-8")), r["handoff"]

    def report_remote(self, handoff, remote_id):
        r = self.control.provision(self.incarnation, handoff, {"outcome": "enrolled", "remoteId": remote_id})
        if r.get("kind") != "enrolled" or r.get("remoteId") != remote_id:
            raise prov.ProvisionError("provision-answer")

    # ---- the stop
    def stop(self, wait_s=SETUP_WAIT_S, drained=True):
        """At a stop, after the terminals are drained: no new member process from now on; a start in progress
        settled first (it ends any service it brought up); the daemon and everything of the member's ended; then the
        one final save (only with a restore record, and only once).  A start that doesn't settle within `wait_s`
        means no save: the old snapshot stays.  `drained` False (the terminals' drain failed or left a process) means
        the same: the stop goes on, and the one final save is used up without saving."""
        self.gate.begin_stop()
        with self._lock:
            started = self._started
        if started and not self._settled.wait(wait_s):
            return None  # (a start still running: saving beside it could save a home being written)
        with self._stop_lock:  # (a second stop never signals, sweeps or saves beside the first: it has its result)
            if not self._stopped:
                try:
                    self._stop_result = self._stop(drained)
                finally:
                    self._stopped = True
            return self._stop_result

    def _stop(self, drained):
        if self.daemon is not None and self.member is not None and self.host_stop is not None:
            # (the agent host saves the home itself, as it stops: it may save only with the one final save claimed and
            # the terminals drained; then whatever of the member's is left is ended, as for any member service)
            may_save = drained and self.gate.claim_final_save()
            result = None
            try:
                result = self.host_stop(self.daemon, self.member, may_save)
            finally:
                try:
                    self.stop_daemon(self.daemon, uid=self.member.uid, processes=self.processes)
                    self.sweep(self.member.uid, processes=self.processes)
                except Exception:
                    if not isinstance(result, dict):
                        raise
                    # (the save's outcome outlives a cleanup error: an attempted, unfinished save still holds the pod)
                    result = dict(result, cleanup_failed=True)
            if not self.served and isinstance(result, dict) and result.get("state") == "nothing" and \
                    result.get("attempted") is True and self.never_served is not None and self.never_served():
                # (stopped during its start, the host, given its final credential, says it had nothing to save with
                # (no key: fleet2's protocol), AND host.never_served_proven says so too, now that its stop has ended:
                # its reader finished, no state line ever read.  Anything less (no credential, a reader still alive, a
                # state line) stays unsaved: held)
                result = dict(NEVER_SERVED, snapshot=(self.restored or {}).get("snapshot"))
            return result
        if self.host_stop is not None and not self.served:
            # (#258's ruling: the agent host never served in this start: no host process is attached, so either none
            # was started, or host.run's never_served_proven held when it ended (the only way a started host is left
            # unattached).  No member code ran, so there is nothing to save, and the stop is never held)
            if self.member is not None:
                self.sweep(self.member.uid, processes=self.processes)
            self.gate.claim_final_save()
            return dict(NEVER_SERVED, snapshot=(self.restored or {}).get("snapshot"))
        if self.daemon is not None and self.member is not None:
            self.stop_daemon(self.daemon, uid=self.member.uid, processes=self.processes)
        if self.member is not None and not self.sweep(self.member.uid, processes=self.processes):
            return None  # (a process of the member's is still there: saving beside a writer could save a torn home)
        if not self.gate.claim_final_save():
            return None
        if not drained:
            return None  # (a terminal process may still be writing the home: the old snapshot stays)
        if self.save is None or self.record is None:
            return None  # (no restore published this incarnation: saving would risk making a partial home HEAD)
        return self.save(self.member, self.record)
