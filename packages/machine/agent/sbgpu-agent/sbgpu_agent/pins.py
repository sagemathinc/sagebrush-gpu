"""The agent host's pins: ONE source (sec2's B1, B8) for what a pod installs at boot (Node, the SDK-free pod bundle, its
backup engine: hostinstall's pieces); pods run the provider's own default image, never one of ours (William, Dec 7).
The file ships inside the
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


# (the pod's Python package (v3 only): the sagebrush wheel the CPython kernel child runs from (the Open-in-Sagebrush plan,
#  sec2's S1-S4 and D1-D3). Its URL can't be derived from its version (PyPI's file URLs carry a hash path), so it's held
#  to these https prefixes, and its file name to the version and an abi3 manylinux x86_64 tag; the sha256 is the
#  authority, never anything read at runtime)
# (the pod host's terminal needs bun (sagebrush-agent terminal-helper.mjs; SEC, Dec 9): the official linux-x64 zip, its
#  URL exactly the one its version names, its version a plain release number)
BUN_URL = "https://github.com/oven-sh/bun/releases/download/bun-v{v}/bun-linux-x64.zip"
BUN_VERSION = re.compile(r"\A[0-9]+\.[0-9]+\.[0-9]+\Z")
WHEEL_URL_PREFIXES = ("https://files.pythonhosted.org/packages/", "https://github.com/sagemathinc/sagebrush/releases/download/")
WHEEL_VERSION = re.compile(r"\A[0-9]+\.[0-9]+\.[0-9]+(?:(?:a|b|rc)[0-9]+)?(?:\.post[0-9]+)?(?:\.dev[0-9]+)?\Z")


def wheel_name_ok(name, version):
    """A sagebrush wheel's file name for exactly this version: cp3X-abi3, a manylinux tag, x86_64, *.whl (sec2's S2)."""
    return bool(re.fullmatch(r"sagebrush-%s-cp3[0-9]{1,2}-abi3-manylinux[0-9A-Za-z_.]*_x86_64\.whl" % re.escape(version),
                             name))


class PinError(ValueError):
    pass


def check(o):
    """The pins, exactly: {"v": 2, "node"|"agent"|"bundle"|"engine": {"version", "url", "sha256"}}, or v3 with a
    "wheel" besides (the pod's sagebrush wheel, its URL held to WHEEL_URL_PREFIXES) and optionally "bun" (BUN_URL
    exactly, a plain version), each other URL the one
    its version names, each sha256 64 lowercase hex; the agent, its pod bundle and its engine from one release.
    Anything else is PinError.  (The engine's pin must also be the bundle's own backup.sha256 (sec2's P3): checked
    when the pin is made, and again by user-install.sh at every install, which refuses another engine.)"""
    keys = {"v", "node", "agent", "bundle", "engine"}
    if not isinstance(o, dict) or type(o.get("v")) is not int or not (
            (o["v"] == 2 and set(o) == keys) or (o["v"] == 3 and set(o) in (keys | {"wheel"}, keys | {"wheel", "bun"}))):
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
    if o["v"] == 3:
        w = o["wheel"]
        if not isinstance(w, dict) or set(w) != {"version", "url", "sha256"}:
            raise PinError("wheel: not exactly version, url, sha256")
        v, u, h = w["version"], w["url"], w["sha256"]
        if not (isinstance(v, str) and WHEEL_VERSION.match(v)):
            raise PinError("wheel: a malformed version")
        if not (isinstance(u, str) and u.startswith(WHEEL_URL_PREFIXES) and u.isascii()
                and not any(c in u for c in "?#%\\ ") and "/../" not in u and wheel_name_ok(u.rsplit("/", 1)[-1], v)):
            raise PinError("wheel: not a sagebrush wheel URL for its version")
        if not (isinstance(h, str) and SHA256.match(h)):
            raise PinError("wheel: a malformed sha256")
        out["wheel"] = {"version": v, "url": u, "sha256": h}
    if "bun" in o:
        b = o["bun"]
        if not isinstance(b, dict) or set(b) != {"version", "url", "sha256"}:
            raise PinError("bun: not exactly version, url, sha256")
        v, u, h = b["version"], b["url"], b["sha256"]
        if not (isinstance(v, str) and BUN_VERSION.match(v)):
            raise PinError("bun: a malformed version")
        if u != BUN_URL.format(v=v):
            raise PinError("bun: not its version's URL")
        if not (isinstance(h, str) and SHA256.match(h)):
            raise PinError("bun: a malformed sha256")
        out["bun"] = {"version": v, "url": u, "sha256": h}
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
