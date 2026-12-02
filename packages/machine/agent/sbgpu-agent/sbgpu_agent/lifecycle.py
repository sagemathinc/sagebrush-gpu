"""The member's life cycle on a container machine (DESIGN.md section 4, the slim E/D/F design v2): after enroll, the
member's user, the restore of their saved home, then provisioning (the token handoff and `sagebrush remote
--provisioned` as the member); at a stop, no new member process, the daemon ended, then the one final save.

The pod is its user's (William, Dec 2): nothing here defends the pod against its own user.  The order exists for the
user's data: the notebooks start on the restored home, a failed restore fails the start (no save can then make an
empty home HEAD), and the final save sees a home nobody is still writing."""

from sbgpu_agent import provision as prov


class Lifecycle:
    """`control` is the enrolled Control; `restore(member)` returns the restore record ({snapshotId, etag}, both None
    for no saved snapshot) or raises, and `save(member, record)` makes the final save.  Both are injectable: storage
    parts 3 and 4 provide them; until then restore records nothing and saves stay off."""

    def __init__(self, control, incarnation, restore=None, save=None, ensure_member=prov.ensure_member,
                 provision=prov.provision, stop_daemon=prov.stop, processes=prov.member_processes):
        self.control, self.incarnation = control, incarnation
        self.restore, self.save = restore, save
        self.ensure_member, self.provision, self.stop_daemon, self.processes = (ensure_member, provision, stop_daemon,
                                                                               processes)
        self.gate = prov.MemberGate()
        self.member = None
        self.record = None  # (the restore's record, set only once it has published; None means saves stay off)
        self.daemon = None
        self.remote_id = None
        self._handoff = None  # (the latest handoff held)

    # ---- the start
    def start(self):
        """The member, the restore, then provisioning.  Any failure propagates (the machine stops): a ProvisionError,
        ReplaceMachine, a ControlError, or the restore's own error."""
        self.member = self.ensure_member()
        if self.restore is not None:
            self.record = self.restore(self.member)
        self.daemon, self.remote_id = self.provision(self.member, self.fetch_token, self.report_remote, gate=self.gate,
                                                     processes=self.processes)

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
    def stop(self):
        """At a stop, after the terminals are drained: no new member process from now on, the daemon and everything
        of the member's ended, then the one final save (only with a restore record, and only once)."""
        self.gate.begin_stop()
        if self.daemon is not None and self.member is not None:
            self.stop_daemon(self.daemon, uid=self.member.uid, processes=self.processes)
        if not self.gate.claim_final_save():
            return None
        if self.save is None or self.record is None:
            return None  # (no restore published this incarnation: saving would risk making a partial home HEAD)
        return self.save(self.member, self.record)
