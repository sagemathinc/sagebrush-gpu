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
        self.assertEqual(set(p), {"node", "agent", "bundle", "engine"})
        self.assertTrue(p["agent"]["url"].startswith("https://github.com/sagemathinc/sagebrush-agent/releases/download/"))
        # (the pod's bundle is the SDK-free one, named explicitly: sec2's W1)
        self.assertTrue(p["bundle"]["url"].endswith("/sagebrush-agent-pod-bundle-linux-x64.tgz"))
        self.assertTrue(p["node"]["url"].startswith("https://nodejs.org/dist/v"))

    def test_anything_but_exact_pins_is_refused(self):
        good = json.load(open(pins.PATH))
        pins.check(good)

        def bad(f):
            o = copy.deepcopy(good)
            f(o)
            with self.assertRaises(pins.PinError):
                pins.check(o)
        bad(lambda o: o.update(v=1))  # (the shape before the pod bundle)
        bad(lambda o: o.update(v=3))
        bad(lambda o: o.update(v=True))
        bad(lambda o: o.update(extra={}))
        bad(lambda o: o.pop("engine"))
        bad(lambda o: o.pop("bundle"))
        bad(lambda o: o["bundle"].update(url=o["bundle"]["url"].replace("-pod-bundle-", "-bundle-")))  # (the full one)
        bad(lambda o: (o["bundle"].update(version="0.8.18"), o["bundle"].update(
            url=pins.URLS["bundle"].format(v="0.8.18"))))  # (a bundle from another release than the agent's)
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

    def test_load_refuses_duplicate_keys_and_anything_not_json(self):
        # (Codex auto-review at 9ff82f0 on #298, 1: duplicate keys (last-wins) and decode errors are PinError)
        d = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, d, True)
        good = open(pins.PATH, "rb").read()
        node = json.dumps(json.load(open(pins.PATH))["node"])
        for name, body in (("dup-v", b'{"v": 2, ' + good.lstrip()[1:].replace(b'"v": 1', b'"v": 1', 1)),
                           ("dup-nested", good.replace(b'"node": {', b'"node": {"url": "https://x.invalid/", ', 1)),
                           ("dup-top", good.rstrip()[:-1] + b', "node": ' + node.encode() + b"}"),
                           ("truncated", good[: len(good) // 2]),
                           ("not-utf8", b"\xff\xfe" + good)):
            p = os.path.join(d, name)
            with open(p, "wb") as f:
                f.write(body)
            with self.assertRaises(pins.PinError, msg=name):
                pins.load(p)

    def test_a_version_must_name_a_release_tag(self):
        # (Codex auto-review at 9ff82f0 on #298, 5 and 6: an empty identifier, and trailing newlines on either anchor)
        good = json.load(open(pins.PATH))
        for v in ("0.8.19-dev..b12156e", "0.8.19-", "0.8.19-dev.", "0.8.19\n", "0.8.19-dev.b12156e\n"):
            o = copy.deepcopy(good)
            o["agent"].update(version=v, url=pins.URLS["agent"].format(v=v))
            o["engine"].update(version=v, url=pins.URLS["engine"].format(v=v))
            o["bundle"].update(version=v, url=pins.URLS["bundle"].format(v=v))
            with self.assertRaises(pins.PinError, msg=repr(v)):
                pins.check(o)
        o = copy.deepcopy(good)
        o["engine"]["sha256"] = o["engine"]["sha256"] + "\n"
        with self.assertRaises(pins.PinError):
            pins.check(o)

    def test_load_reads_a_file(self):
        d = tempfile.mkdtemp()
        p = os.path.join(d, "pins.json")
        with open(p, "w") as f:
            f.write("{}")
        with self.assertRaises(pins.PinError):
            pins.load(p)


if __name__ == "__main__":
    unittest.main()
