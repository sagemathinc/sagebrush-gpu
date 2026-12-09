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
        self.assertEqual(set(p), {"node", "agent", "bundle", "engine", "wheel", "bun"})
        # (the pod host's terminal: bun's official zip, exactly its version's URL (SEC, Dec 9))
        self.assertEqual(p["bun"]["url"], "https://github.com/oven-sh/bun/releases/download/bun-v%s/bun-linux-x64.zip" % p["bun"]["version"])
        # (v3: the pod's sagebrush wheel, the released 0.10.8 from PyPI's file host (one of pins.WHEEL_URL_PREFIXES; a
        #  dev build would be a release asset of sagebrush's own repository instead); its sha256 is the authority)
        self.assertTrue(p["wheel"]["url"].startswith("https://files.pythonhosted.org/packages/"))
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
        bad(lambda o: o.pop("wheel"))  # (v3 needs its wheel)
        bad(lambda o: o.update(v=2))  # (and v2 has none)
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


class WheelPinTest(unittest.TestCase):
    """v3: the pod's sagebrush wheel (sec2's S1-S4, D1-D3): an https URL under the allowed prefixes, its file name this
    version's abi3 manylinux x86_64 wheel, and its sha256 the authority."""
    NAME = "sagebrush-0.10.7-cp310-abi3-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"

    def v3(self, **w):
        o = json.load(open(pins.PATH))
        o["v"] = 3
        o["wheel"] = dict({"version": "0.10.7", "url": "https://files.pythonhosted.org/packages/ab/cd/ef/" + self.NAME,
                           "sha256": "ab" * 32}, **w)
        return o

    def test_a_v3_pin_with_its_wheel_loads_and_v2_still_does(self):
        out = pins.check(self.v3())
        self.assertEqual(out["wheel"]["version"], "0.10.7")
        out = pins.check(self.v3(url="https://github.com/sagemathinc/sagebrush/releases/download/v0.10.7/" + self.NAME))
        self.assertTrue(out["wheel"]["url"].endswith(self.NAME))
        v2 = json.load(open(pins.PATH))
        v2["v"] = 2
        del v2["wheel"], v2["bun"]
        self.assertNotIn("wheel", pins.check(v2))  # (v2: no wheel, no Python kernel)

    def test_anything_but_an_exact_wheel_pin_is_refused(self):
        for why, o in [
            ("v2 with a wheel", dict(self.v3(), v=2)),
            ("an extra key", self.v3(extra="x")),
            ("http", self.v3(url="http://files.pythonhosted.org/packages/ab/" + self.NAME)),
            ("another host", self.v3(url="https://files.pythonhosted.org.evil/packages/ab/" + self.NAME)),
            ("another repo", self.v3(url="https://github.com/someone/sagebrush/releases/download/v0.10.7/" + self.NAME)),
            ("an sdist", self.v3(url="https://files.pythonhosted.org/packages/ab/sagebrush-0.10.7.tar.gz")),
            ("another version's wheel", self.v3(url="https://files.pythonhosted.org/packages/ab/" + self.NAME.replace("0.10.7", "0.10.8"))),
            ("not abi3", self.v3(url="https://files.pythonhosted.org/packages/ab/" + self.NAME.replace("abi3", "cp310"))),
            ("not x86_64", self.v3(url="https://files.pythonhosted.org/packages/ab/" + self.NAME.replace("x86_64", "aarch64"))),
            ("a query", self.v3(url="https://files.pythonhosted.org/packages/ab/" + self.NAME + "?x=1")),
            ("an escape", self.v3(url="https://files.pythonhosted.org/packages/%2e%2e/" + self.NAME)),
            ("a dot-dot", self.v3(url="https://files.pythonhosted.org/packages/../x/" + self.NAME)),
            ("a non-ASCII path", self.v3(url="https://files.pythonhosted.org/packages/\u00e9b/" + self.NAME)),
            ("a bad version", self.v3(version="0.10")),
            ("a tag-style version", self.v3(version="0.10.7-dev.1")),
            ("a bad sha256", self.v3(sha256="AB" * 32)),
            ("a short sha256", self.v3(sha256="ab" * 31)),
        ]:
            with self.assertRaises(pins.PinError, msg=why):
                pins.check(o)
        o = self.v3()
        del o["wheel"]
        with self.assertRaises(pins.PinError, msg="v3 without its wheel"):
            pins.check(o)


class BunPinTest(unittest.TestCase):
    # (v0.4.3, SEC Dec 9: bun for the host's terminal, an optional v3 piece: the official zip, its URL exactly the one
    #  its version names, a plain version, a sha256)
    def good(self):
        return json.load(open(pins.PATH))

    def test_bun_is_optional_and_checked_exactly(self):
        o = self.good()
        self.assertEqual(pins.check(o)["bun"], o["bun"])
        del o["bun"]
        self.assertNotIn("bun", pins.check(o))  # (v3 without bun: as before)
        v = self.good()["bun"]["version"]
        for name, change in (
                ("another URL", {"url": "https://github.com/oven-sh/bun/releases/download/bun-v%s/bun-linux-aarch64.zip" % v}),
                ("a mirror", {"url": "https://example.com/bun-v%s/bun-linux-x64.zip" % v}),
                ("a version off the URL", {"version": "1.4.4"}),
                ("a canary version", {"version": "1.4.5-canary.1", "url": pins.BUN_URL.format(v="1.4.5-canary.1")}),
                ("a malformed sha", {"sha256": "A" * 64}),
                ("an extra key", {"size": 1})):
            o = self.good()
            o["bun"] = dict(o["bun"], **change)
            with self.subTest(name), self.assertRaises(pins.PinError):
                pins.check(o)
        o = self.good()
        o["v"] = 2
        del o["wheel"]
        with self.assertRaises(pins.PinError):  # (bun only with v3)
            pins.check(o)
