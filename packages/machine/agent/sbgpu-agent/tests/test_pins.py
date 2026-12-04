"""pins.json: the one source of the host's pins (sec2's B1, B8)."""
import copy
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from sbgpu_agent import pins  # noqa: E402


class PinsTest(unittest.TestCase):
    def test_the_shipped_pins_load(self):
        p = pins.load()
        self.assertEqual(set(p), {"node", "agent", "engine"})
        self.assertTrue(p["agent"]["url"].startswith("https://github.com/sagemathinc/sagebrush-agent/releases/download/"))
        self.assertTrue(p["node"]["url"].startswith("https://nodejs.org/dist/v"))

    def test_anything_but_exact_pins_is_refused(self):
        good = json.load(open(pins.PATH))
        pins.check(good)

        def bad(f):
            o = copy.deepcopy(good)
            f(o)
            with self.assertRaises(pins.PinError):
                pins.check(o)
        bad(lambda o: o.update(v=2))
        bad(lambda o: o.update(v=True))
        bad(lambda o: o.update(extra={}))
        bad(lambda o: o.pop("engine"))
        bad(lambda o: o["node"].update(url="http://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz"))
        bad(lambda o: o["node"].update(url=o["node"]["url"].replace("nodejs.org", "nodejs.org.evil")))
        bad(lambda o: o["agent"].update(url=o["agent"]["url"].replace("sagemathinc", "someone")))
        bad(lambda o: o["agent"].update(version="0.8.19-dev.other"))  # (the URL no longer its version's)
        bad(lambda o: o["engine"].update(sha256="AA" * 32))
        bad(lambda o: o["engine"].update(sha256="aa" * 31))
        bad(lambda o: o["engine"].update(sha256="aa" * 32 + "\n"))  # (tests4: a trailing newline isn't 64 hex)
        bad(lambda o: o["node"].update(extra="x"))
        bad(lambda o: (o["engine"].update(version="0.8.18"), o["engine"].update(
            url=pins.URLS["engine"].format(v="0.8.18"))))  # (an engine from another release than the agent's)

    def test_load_reads_a_file(self):
        d = tempfile.mkdtemp()
        p = os.path.join(d, "pins.json")
        with open(p, "w") as f:
            f.write("{}")
        with self.assertRaises(pins.PinError):
            pins.load(p)


if __name__ == "__main__":
    unittest.main()
