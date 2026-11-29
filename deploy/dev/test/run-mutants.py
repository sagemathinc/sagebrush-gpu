#!/usr/bin/env python3
"""Guard mutants for deploy-control.sh: each entry of mutants.json replaces one exact text, once.

A mutant counts as caught only if the mutated script still parses (bash -n), the run completes (its last line is
"passed N, failed M"), and the row it names prints FAIL. The baseline must pass first. Anything else is reported
and fails the run: no match, a match more than once, a syntax error, a setup failure, or the named row still passing.
Runs on copies (a temp dir), never the original. Usage: REAL_WR=... REAL_PNPM=... test/run-mutants.py [-j N]
"""
import json, os, re, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor

T = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(T, "..", "deploy-control.sh")
jobs = int(sys.argv[sys.argv.index("-j") + 1]) if "-j" in sys.argv else 3
src = open(SCRIPT).read()
muts = json.load(open(os.path.join(T, "mutants.json")))
# (--only 3,5: just those entries, for a quick re-check; the full run is the evidence)
only = {int(x) for x in sys.argv[sys.argv.index("--only") + 1].split(",")} if "--only" in sys.argv else None
tmp = tempfile.mkdtemp()
# (one bare clone for every run, instead of one GitHub fetch per run)
cache = os.path.join(tmp, "repo.git")
subprocess.run(["git", "clone", "-q", "--bare", "https://github.com/sagemathinc/sagebrush-gpu.git", cache], check=True)
os.environ["DEPLOY_TEST_REPO"] = cache

def run(path):
    try:
        p = subprocess.run([os.path.join(T, "run-tests.sh"), path], capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired:
        return False, set(), set(), "timeout"
    out = p.stdout + p.stderr
    done = re.search(r"^passed \d+, failed \d+$", out, re.M) is not None
    fails = {m.group(1).split(" (rc ")[0] for m in re.finditer(r"^FAIL (.*)$", out, re.M)}
    rows = {m.group(1) for m in re.finditer(r"^ok   (.*)$", out, re.M)} | fails
    return done, fails, rows, out

done, fails, rows, out = run(SCRIPT)
if not done or fails:
    print("BASELINE FAILED"); print(out[-3000:]); sys.exit(1)
print(f"baseline: {len(rows)} rows pass")

def one(i_m):
    i, m = i_m
    n = src.count(m["from"])
    if n != 1: return (i, m, f"matches {n} times")
    if m["kills"] not in rows: return (i, m, "names no row of the baseline")
    path = os.path.join(tmp, f"m{i}.sh")
    open(path, "w").write(src.replace(m["from"], m["to"], 1))
    if subprocess.run(["bash", "-n", path], capture_output=True).returncode != 0: return (i, m, "does not parse (bash -n)")
    done, fails, _, out = run(path)
    if not done: return (i, m, "setup failure (no summary line)")
    if m["kills"] not in fails: return (i, m, f"SURVIVED: the named row still passes (other failures: {sorted(fails) or 'none'})")
    return (i, m, None)

bad = 0
with ThreadPoolExecutor(jobs) as ex:
    for i, m, err in sorted(ex.map(one, [(i, m) for i, m in enumerate(muts, 1) if only is None or i in only]), key=lambda r: r[0]):
        print(f"{'caught  ' if err is None else 'PROBLEM '} {i:2d} [{m['kills']}]" + ("" if err is None else f": {err}"))
        bad += err is not None
n = len(muts) if only is None else len(only)
print(f"caught {n - bad} of {n}" + ("" if only is None else " (--only: not the full run)"))
import shutil; shutil.rmtree(tmp, ignore_errors=True)
sys.exit(1 if bad else 0)
