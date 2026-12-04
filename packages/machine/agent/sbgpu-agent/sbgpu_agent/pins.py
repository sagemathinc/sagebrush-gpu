"""The agent host's pins: ONE source (sec2's B1, B8) for what a pod installs at boot (Node, the agent, its backup
engine) and for the image fixture's literals (image.test.ts checks those against this file).  The file ships inside the
pod-agent tarball, whose own sha256 control pins per launch, so every pin here is covered by that one: a reviewed
literal, never fetched beside its artifact, never taken from the launch's environment."""
import json
import os
import re

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pins.json")
SHA256 = re.compile(r"\A[0-9a-f]{64}\Z")
VERSION = re.compile(r"\A[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?\Z")
# (each piece's URL, exactly: its host and path follow from its version; nothing else is ever fetched)
URLS = {
    "node": "https://nodejs.org/dist/v{v}/node-v{v}-linux-x64.tar.xz",
    "agent": "https://github.com/sagemathinc/sagebrush-agent/releases/download/v{v}/sagebrush-agent-{v}.tgz",
    "engine": "https://github.com/sagemathinc/sagebrush-agent/releases/download/v{v}/sagebrush-agent-backup",
}


class PinError(ValueError):
    pass


def check(o):
    """The pins, exactly: {"v": 1, "node"|"agent"|"engine": {"version", "url", "sha256"}}, each URL the one its
    version names, each sha256 64 lowercase hex; the engine from the agent's own release.  Anything else is PinError."""
    if not isinstance(o, dict) or set(o) != {"v", "node", "agent", "engine"} or o.get("v") != 1 or type(o["v"]) is not int:
        raise PinError("not exactly the pins")
    out = {}
    for name, url in URLS.items():
        p = o[name]
        if not isinstance(p, dict) or set(p) != {"version", "url", "sha256"}:
            raise PinError("%s: not exactly version, url, sha256" % name)
        v, u, h = p["version"], p["url"], p["sha256"]
        if not (isinstance(v, str) and VERSION.match(v)):
            raise PinError("%s: a malformed version" % name)
        if u != url.format(v=v):
            raise PinError("%s: not its version's URL" % name)
        if not (isinstance(h, str) and SHA256.match(h)):
            raise PinError("%s: a malformed sha256" % name)
        out[name] = {"version": v, "url": u, "sha256": h}
    if out["engine"]["version"] != out["agent"]["version"]:
        raise PinError("the engine isn't the agent release's own")
    return out


def load(path=PATH):
    with open(path, "rb") as f:
        return check(json.loads(f.read().decode("utf-8")))
