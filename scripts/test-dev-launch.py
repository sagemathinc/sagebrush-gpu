#!/usr/bin/env python3
"""Rows for scripts/dev-launch.py: DEV's container-launch pins become the Worker's vars, off unless all are valid."""
import importlib.util, json, os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("dev_launch", os.path.join(HERE, "dev-launch.py"))
dl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dl)
fails = 0


def check(name, cond, detail=""):
    global fails
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f" {detail}"))
    fails += 0 if cond else 1


IMG = "runpod/pytorch@sha256:" + "a" * 64
OK = {"image": IMG, "agentUrl": "https://github.com/sagemathinc/sagebrush-gpu/releases/download/pod-agent-v1/pod-agent.tgz", "agentSha256": "b" * 64, "setupRequired": True}
EMPTY = {"image": "", "agentUrl": "", "agentSha256": "", "setupRequired": False}

check("all empty: launches stay off", dl.launch_vars(EMPTY) == {"SBGPU_CONTAINER_LAUNCH": "off"})
v = dl.launch_vars(OK)
check("all set: launches on with the pinned release", v == {"SBGPU_CONTAINER_LAUNCH": "on", "SBGPU_CONTAINER_IMAGE": IMG, "SBGPU_AGENT_URL": OK["agentUrl"],
                                                             "SBGPU_AGENT_SHA256": "b" * 64, "SBGPU_SETUP_REQUIRED": "on"}, str(v))
check("setupRequired false: SBGPU_SETUP_REQUIRED off", dl.launch_vars({**OK, "setupRequired": False})["SBGPU_SETUP_REQUIRED"] == "off")

bad = [
    ("a tag, not a digest", {**OK, "image": "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404"}),
    ("a short digest", {**OK, "image": "runpod/pytorch@sha256:abc"}),
    ("an upper-case image", {**OK, "image": "RunPod/pytorch@sha256:" + "a" * 64}),
    ("plain http", {**OK, "agentUrl": "http://example.com/a.tgz"}),
    ("a URL with a space", {**OK, "agentUrl": "https://example.com/a b.tgz"}),
    ("a URL with a query", {**OK, "agentUrl": "https://example.com/a.tgz?x=1"}),
    ("a short sha", {**OK, "agentSha256": "b" * 63}),
    ("an upper-case sha", {**OK, "agentSha256": "B" * 64}),
    ("half set (no sha)", {**OK, "agentSha256": ""}),
    ("half set (no image)", {**OK, "image": ""}),
    ("setupRequired without a release", {**EMPTY, "setupRequired": True}),
    ("setupRequired not a boolean", {**OK, "setupRequired": "on"}),
    ("an unknown key", {**OK, "extra": 1}),
    ("a missing key", {k: v for k, v in OK.items() if k != "setupRequired"}),
    ("not an object", ["x"]),
]
for name, pins in bad:
    try:
        dl.launch_vars(pins)
        check(f"refused: {name}", False, "accepted")
    except dl.Bad:
        check(f"refused: {name}", True)

# (the CLI: stdout one JSON object; a refusal exits 2 with a reason on stderr, nothing on stdout)
with tempfile.TemporaryDirectory() as d:
    good, half = os.path.join(d, "good.json"), os.path.join(d, "half.json")
    json.dump(OK, open(good, "w"))
    json.dump({**OK, "image": ""}, open(half, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), good], capture_output=True, text=True)
    check("CLI: the vars as JSON on stdout", r.returncode == 0 and json.loads(r.stdout)["SBGPU_CONTAINER_LAUNCH"] == "on", r.stderr)
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), half], capture_output=True, text=True)
    check("CLI: a refusal exits 2, nothing on stdout", r.returncode == 2 and r.stdout == "" and "all set or all empty" in r.stderr, f"{r.returncode} {r.stdout!r} {r.stderr}")

# (the repo's own pin file is valid as committed)
r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), os.path.join(HERE, "dev-launch.json")], capture_output=True, text=True)
check("the committed scripts/dev-launch.json is valid", r.returncode == 0, r.stderr)

print(f"test-dev-launch: {'ok' if fails == 0 else f'{fails} FAILED'}")
sys.exit(1 if fails else 0)
