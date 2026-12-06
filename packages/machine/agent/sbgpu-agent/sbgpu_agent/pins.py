"""The agent host's pins: ONE source (sec2's B1, B8) for what a pod installs at boot (Node, the SDK-free pod bundle, its
backup engine: hostinstall's pieces) and for the image fixture's literals (Node, the agent's npm tarball, the engine:
image.test.ts checks those against this file).  The file ships inside the
pod-agent tarball, whose own sha256 control pins per launch, so every pin here is covered by that one: a reviewed
literal, never fetched beside its artifact, never taken from the launch's environment."""
import json
import os
import re

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pins.json")
SHA256 = re.compile(r"\A[0-9a-f]{64}\Z")
# (a release tag's version: major.minor.patch, then optionally "-" and dot-separated non-empty identifiers)
VERSION = re.compile(r"\A[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?\Z")
# (each piece's URL, exactly: its host and path follow from its version; nothing else is ever fetched)
URLS = {
    "node": "https://nodejs.org/dist/v{v}/node-v{v}-linux-x64.tar.xz",
    "agent": "https://github.com/sagemathinc/sagebrush-agent/releases/download/v{v}/sagebrush-agent-{v}.tgz",
    # (the pod bundle, by its explicit release-asset name: sec2's W1; bundle-release.yml builds it from the tag)
    "bundle": "https://github.com/sagemathinc/sagebrush-agent/releases/download/v{v}/sagebrush-agent-pod-bundle-linux-x64.tgz",
    "engine": "https://github.com/sagemathinc/sagebrush-agent/releases/download/v{v}/sagebrush-agent-backup",
}


class PinError(ValueError):
    pass


def check(o):
    """The pins, exactly: {"v": 2, "node"|"agent"|"bundle"|"engine": {"version", "url", "sha256"}}, each URL the one
    its version names, each sha256 64 lowercase hex; the agent, its pod bundle and its engine from one release.
    Anything else is PinError.  (The engine's pin must also be the bundle's own backup.sha256 (sec2's P3): checked
    when the pin is made, and again by user-install.sh at every install, which refuses another engine.)"""
    if not isinstance(o, dict) or set(o) != {"v", "node", "agent", "bundle", "engine"} or o.get("v") != 2 or \
            type(o["v"]) is not int:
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
    if not out["engine"]["version"] == out["bundle"]["version"] == out["agent"]["version"]:
        raise PinError("the agent, its bundle and its engine aren't one release's")
    return out


def _no_duplicates(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys):
        raise PinError("a duplicate key")
    return dict(pairs)


def load(path=PATH):
    """pins.json, read strictly: UTF-8, JSON with no duplicate key at any level, then check().  Any failure to read
    it as such is PinError, never a partial or last-key-wins read."""
    with open(path, "rb") as f:
        raw = f.read()
    try:
        o = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_duplicates)
    except (UnicodeDecodeError, ValueError) as e:
        if isinstance(e, PinError):
            raise
        raise PinError("not JSON")
    return check(o)
