"""The agent's save reports, as control's parsers must take them (Codex 2 on #253): every heartbeat save field and
every command answer the agent can send, made by the agent's own code, kept in fixtures/agent-save-reports.json.
control's agent-reports.test.ts posts each to the real Worker routes.  This row keeps the fixture the agent's: a
change of the agent's shapes fails here until the fixture (and so control's test) is brought along.

    SBGPU_WRITE_FIXTURE=1 python3 -m unittest tests.test_reports   # writes it again"""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import host, hoststop, main  # noqa: E402
from sbgpu_agent.control import Control  # noqa: E402

FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "agent-save-reports.json")
SNAP = "0123456789abcdef" * 4
RESTORED = "fedcba9876543210" * 4  # (the snapshot the host restored: the answer when it has nothing new)
AT_MS = 1_800_000_000_000
ENROLLED = {"incarnation": 1, "heartbeatSeconds": 30}


class Gives:
    def storage_credentials(self, incarnation, purpose):
        return {}


def reports():
    beats = []
    agent = main.Agent(Control("https://control.example.com", None), ENROLLED)
    beats.append(agent.save_field())  # (before any report)
    for line in ('{"v":1,"restoring":"waiting_for_key"}',
                 '{"v":1,"restoring":{"done_bytes":5,"total_bytes":9}}',
                 '{"v":1,"restoring":{"done_bytes":5,"total_bytes":null}}',
                 '{"v":1,"restored":null}',
                 '{"v":1,"restore_failed":"storage"}'):
        agent.report_save(*hoststop.restore_save(line))
        beats.append(agent.save_field())
    answers = []
    results = [({"state": "saved", "record": {"snapshot": SNAP}}, True)]
    results += [({"state": "failed", "word": w}, True) for w in hoststop.FAILED_WORDS + ("exited",)]
    results += [({"state": "cut", "done_bytes": 1}, True), ({"state": "nothing"}, True), ({"state": "nothing"}, False)]
    for result, given in results:  # (given: control gives the final credential; else it refuses, None raising)
        for may_save in (True, False):
            run = host.host_stopper(Gives() if given else None, 1, hooks={"save": agent.report_save},
                                    now_ms=lambda: AT_MS, check=lambda a, p: None, stop=lambda *a, **k: dict(result),
                                    restored={"snapshot": RESTORED} if result["state"] == "nothing" else None)
            agent.report_save("saving", {"bytesDone": 0, "bytesTotal": None})
            beats.append(agent.save_field())
            out = run("daemon", None, may_save)
            beats.append(agent.save_field())
            answers.append(out["save"])
    for state in (("awaiting_key",), ("failed", None, "restoring"), ("idle",)):
        a = main.Agent(Control("https://control.example.com", None), ENROLLED)
        a.report_save(*state)
        answers.append(a.refusal())
    answers.append(main.command_save(None))
    dedup = lambda xs: [json.loads(s) for s in dict.fromkeys(json.dumps(x, sort_keys=True) for x in xs)]  # noqa: E731
    return {"heartbeat": dedup(beats), "saveStatus": dedup(answers)}


class ReportsTest(unittest.TestCase):
    def test_the_fixture_is_the_agents(self):
        made = reports()
        if os.environ.get("SBGPU_WRITE_FIXTURE") == "1":
            with open(FIXTURE, "w") as f:
                json.dump(made, f, indent=1, sort_keys=True)
                f.write("\n")
        with open(FIXTURE) as f:
            self.assertEqual(json.load(f), made)

    def test_every_word_is_controls(self):
        # (commands.ts SAVE_FAILURES)
        words = {"quota", "credentials", "network", "conflict", "too-large", "deadline", "unreadable", "restoring"}
        made = reports()
        for save in made["heartbeat"] + made["saveStatus"]:
            self.assertTrue(save["error"] is None or save["error"] in words, save)


if __name__ == "__main__":
    unittest.main()
