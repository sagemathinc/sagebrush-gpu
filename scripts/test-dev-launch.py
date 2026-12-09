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
    ("a tag outside runpod/pytorch", {**OK, "image": "sample/repo:1.0.2-cu1281-torch280-ubuntu2404"}),
    ("another runpod repository", {**OK, "image": "runpod/base:1.0.2-cu1281-torch280-ubuntu2404"}),
    ("runpod/pytorch:latest", {**OK, "image": "runpod/pytorch:latest"}),
    ("a floating runpod/pytorch tag", {**OK, "image": "runpod/pytorch:2.8.0"}),
    ("a versioned tag with a suffix", {**OK, "image": "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404-cluster"}),
    ("runpod/pytorch through a registry host", {**OK, "image": "docker.io/runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404"}),
    ("runpod/pytorch with no tag", {**OK, "image": "runpod/pytorch"}),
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
    ("a doubled @ (Docker: invalid reference format)", {**OK, "image": "sample/repo@@sha256:" + "a" * 64}),
    ("a trailing slash before the digest", {**OK, "image": "sample/repo/@sha256:" + "a" * 64}),
    ("a tag and a digest", {**OK, "image": "sample/repo:1.0@sha256:" + "a" * 64}),
    ("an empty path component", {**OK, "image": "sample//repo@sha256:" + "a" * 64}),
    ("a component ending in a separator", {**OK, "image": "sample/repo-@sha256:" + "a" * 64}),
    ("port 65536", {**OK, "agentUrl": "https://example.com:65536/a.tgz"}),
    ("port 0", {**OK, "agentUrl": "https://example.com:0/a.tgz"}),
    ("a registry port 65536", {**OK, "image": "localhost:65536/repo@sha256:" + "a" * 64}),
]
# (valid references: a registry host with a port, and separators Docker allows)
for img in ["registry.example.com:5000/team/repo@sha256:" + "a" * 64, "repo@sha256:" + "a" * 64, "a/b_c/d__e/f--g.h@sha256:" + "a" * 64]:
    check(f"a valid reference: {img[:40]}", dl.launch_vars({**OK, "image": img})["SBGPU_CONTAINER_IMAGE"] == img)
# (RunPod's own PyTorch image at one fully versioned tag: its default template's, which hosts keep cached; SEC's I1)
check("runpod/pytorch at a fully versioned tag is taken", dl.launch_vars({**OK, "image": "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404"})["SBGPU_CONTAINER_IMAGE"] == "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404")
check("port 65535 is taken", dl.launch_vars({**OK, "agentUrl": "https://example.com:65535/a.tgz"})["SBGPU_CONTAINER_LAUNCH"] == "on")
for name, pins in bad:
    try:
        dl.launch_vars(pins)
        check(f"refused: {name}", False, "accepted")
    except dl.Bad:
        check(f"refused: {name}", True)

# (parity with the launcher: every URL here is accepted by dev-launch.py exactly when renderBootCommand accepts it,
# asked of the real boot.ts through node; TESTS C1 on #402)
URLS = [
    OK["agentUrl"], "https://cdn.example.com/agent/sbgpu-agent.tar.gz", "https://example.com", "https://example.com:8443/a.tgz",
    "https://EXAMPLE.com/agent.tgz", "https://example.com/agent%20name.tgz", "https://example.com/a.tgz?x=1", "https://example.com/a.tgz#f",
    "https://user@example.com/a.tgz", "http://example.com/a.tgz", "https://-bad.example.com/a.tgz", "https://example.com/a b.tgz",
    "https://example.com/a'b.tgz", "https://example.com/a$(x).tgz",
]
ROOT = os.path.dirname(HERE)
probe = ("import { renderBootCommand } from './packages/machine/src/boot/boot.ts';"
         "const urls = JSON.parse(process.argv[1]); const out = urls.map((u) => { try { renderBootCommand({ agentUrl: u, agentSha256: 'b'.repeat(64),"
         " controlUrl: 'https://api.example.com', mode: 'container' }); return true; } catch { return false; } }); console.log(JSON.stringify(out));")
r = subprocess.run(["node", "--input-type=module", "-e", probe, json.dumps(URLS)], cwd=ROOT, capture_output=True, text=True)
worker = json.loads(r.stdout) if r.returncode == 0 else None
check("the launcher's verdicts read (node, boot.ts)", worker is not None and len(worker) == len(URLS), r.stderr[-300:])
if worker:
    for u, w in zip(URLS, worker):
        try:
            dl.launch_vars({**OK, "agentUrl": u})
            mine = True
        except dl.Bad:
            mine = False
        check(f"parity with renderBootCommand: {u!r} ({'accepted' if w else 'refused'})", mine == w, f"dev-launch {'accepts' if mine else 'refuses'}")

# (the generator itself, as dev-deploy.sh runs it, on a fixture: the five launch vars are in its output, and off is
# just SBGPU_CONTAINER_LAUNCH=off; the tests lane's N1 on #402)
src = open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read()
start = src.index('python3 -I - "$CONTROL/wrangler.json" "$GEN"')
body = src[src.index("\n", src.index("<<'EOF'", start)) + 1:src.index("\nEOF\n", start)]
with tempfile.TemporaryDirectory() as d:
    tpl = os.path.join(d, "wrangler.json")
    json.dump({"name": "x", "d1_databases": [{"database_name": "sbgpu-control", "database_id": "old", "binding": "DB"}], "env": {"prod": {}}}, open(tpl, "w"))
    disc = json.dumps({"issuer": "https://api.workos.com/user_management/client_01ABC", "jwks_uri": "https://api.workos.com/sso/jwks/client_01ABC"})
    for name, vars_ in [("on", dl.launch_vars(OK)), ("off", dl.launch_vars(EMPTY))]:
        out = os.path.join(d, f"gen-{name}.json")
        r = subprocess.run([sys.executable, "-I", "-", tpl, out, "dbid", "https://gpu-dev.example.com", "dev.example.com", "dev", "client_01ABC",
                            "gpu-dev.example.com", disc, "", json.dumps(vars_), "https://dev.example.com"], input=body, capture_output=True, text=True)
        got = json.load(open(out))["vars"] if r.returncode == 0 else {}
        launch = {k: v for k, v in got.items() if k.startswith("SBGPU_") and k not in ("SBGPU_INSTALLATION", "SBGPU_HARNESS")}
        check(f"the generator writes the launch vars ({name})", r.returncode == 0 and launch == vars_, f"{r.stderr[-300:]} {launch}")
        check(f"the generator writes the pair attestations' aud ({name})", got.get("PAIR_ATTESTATION_AUD") == "https://dev.example.com", str(got))
        check(f"the generator turns the DEV harness flag on ({name}): served only once HARNESS_SECRET is set", got.get("SBGPU_HARNESS") == "on", str(got.get("SBGPU_HARNESS")))

# (the CLI: stdout one JSON object; a refusal exits 2 with a reason on stderr, nothing on stdout)
with tempfile.TemporaryDirectory() as d:
    good, half = os.path.join(d, "good.json"), os.path.join(d, "half.json")
    json.dump(OK, open(good, "w"))
    json.dump({**OK, "image": ""}, open(half, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), good], capture_output=True, text=True)
    check("CLI: the vars as JSON on stdout", r.returncode == 0 and json.loads(r.stdout)["SBGPU_CONTAINER_LAUNCH"] == "on", r.stderr)
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), half], capture_output=True, text=True)
    check("CLI: a refusal exits 2, nothing on stdout", r.returncode == 2 and r.stdout == "" and "all set or all empty" in r.stderr, f"{r.returncode} {r.stdout!r} {r.stderr}")
    # (stdin, as dev-deploy.sh feeds it the deployed commit's file)
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), "-"], input=json.dumps(OK), capture_output=True, text=True)
    check("CLI: '-' reads the pins from stdin", r.returncode == 0 and json.loads(r.stdout)["SBGPU_CONTAINER_LAUNCH"] == "on", r.stderr)
    # (a key twice, even with the last one valid: refused; and deep nesting: a clean exit 2, never a traceback)
    dup = '{"image": "", "image": "%s", "agentUrl": "%s", "agentSha256": "%s", "setupRequired": true}' % (IMG, OK["agentUrl"], "b" * 64)
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), "-"], input=dup, capture_output=True, text=True)
    check("CLI: a key twice is refused (exit 2)", r.returncode == 2 and r.stdout == "" and "twice" in r.stderr, f"{r.returncode} {r.stderr}")
    # (a NUL byte anywhere: refused, as the checker reads the exact bytes; Codex's backlog on #402)
    nul = os.path.join(d, "nul.json")
    open(nul, "wb").write(json.dumps(OK).encode() + b"\0")
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), nul], capture_output=True, text=True)
    check("CLI: a NUL byte is refused (exit 2)", r.returncode == 2 and "NUL" in r.stderr, f"{r.returncode} {r.stderr}")
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), "-"], input="[" * 100000 + "]" * 100000, capture_output=True, text=True)
    check("CLI: deep nesting exits 2, no traceback", r.returncode == 2 and "Traceback" not in r.stderr, f"{r.returncode} {r.stderr[-200:]}")

# (the repo's own pin file is valid as committed)
r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "dev-launch.py"), os.path.join(HERE, "dev-launch.json")], capture_output=True, text=True)
check("the committed scripts/dev-launch.json is valid", r.returncode == 0, r.stderr)

# (the rehearsal's exact configuration, pinned here so a change to any pin is a deliberate test change too, never a
# silent revert: launches on, RunPod's default PyTorch template image by its tag (William, Dec 7), agent-v0.4.4 (the pod wheel: #545, #667, #629; the agent's User-Agent: #728; the abort's log line: #771; its diagnostic: #798; the pinned docker-init as PID 1: #828; the merged-/usr ssh walk, hostName and bun: #881; host bundle fae1e97, candidates, wheel 0.10.8: #883) and its sha256, the install report required;
# Codex on #446)
REHEARSAL = {
    "image": "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
    "agentUrl": "https://github.com/sagemathinc/sagebrush-gpu/releases/download/agent-v0.4.4/sbgpu-agent.tar.gz",
    "agentSha256": "272dc5d1bacad48e5ee844c372280492804d30958744007ff3a0d7b5f9d868fa",
    "setupRequired": True,
}
committed = json.load(open(os.path.join(HERE, "dev-launch.json")))
check("the committed pins are the rehearsal's, exactly", committed == REHEARSAL, json.dumps(committed))
v = dl.launch_vars(committed)
check("the committed pins turn launches on, with the install report required", v.get("SBGPU_CONTAINER_LAUNCH") == "on" and v.get("SBGPU_SETUP_REQUIRED") == "on", str(v))

print(f"test-dev-launch: {'ok' if fails == 0 else f'{fails} FAILED'}")
sys.exit(1 if fails else 0)
