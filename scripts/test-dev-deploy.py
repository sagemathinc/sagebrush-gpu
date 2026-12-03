#!/usr/bin/env python3
"""The DEV deploy's own checks (run by scripts/check.sh, no network, no credentials):

1. .github/workflows/dev-deploy.yml, read line by line (the file keeps the plain shape these rules expect):
   - triggers: push to main and workflow_dispatch only; nothing for pull requests or other workflows;
   - the token secret appears once, in the Deploy step's env, and nowhere at job or workflow level;
   - no ${{ }} expression inside a run: script (inputs reach scripts through env only);
   - contents: read, one concurrency group that never cancels, GitHub-hosted, every checkout without persisted
     credentials, every action pinned to a full commit SHA, no continue-on-error, no set -x;
   - two jobs: build (no environment, no secret: the install with its scripts, and the UI build) and deploy (needs
     build, environment dev, installs with --ignore-scripts only, builds nothing, runs dev-deploy.sh --ci --prebuilt),
     so no install or build code runs where the token is (a process's /proc environ outlives an unset);
   - the UI build's MACHINE_DOMAIN is dev-deploy.sh's.
   Each rule's mutant (the secret at job level, a pull_request trigger, an input in a run: line, ...) is applied to
   the file's text here and must be refused.
2. wrangler, which holds the token, is never run through npx (npx would install it, and run its dependencies' install
   scripts, at deploy time): dev-deploy.sh installs scripts/wrangler's lockfile with npm ci --ignore-scripts and runs
   that binary; the lockfile pins exactly WRANGLER_VERSION. Each rule's mutant is applied here and must be refused.
3. The migration bundle (scripts/gpu-d1, DEV) covers every migration in this checkout: SUMS.dev lists exactly the
   .sql files in packages/control/migrations, with their sha256, and the bundle's pin, SHA256SUMS and dev-deploy.sh's
   GPU_D1_PIN / GPU_D1_SUMS_SHA agree. A new or edited migration without a re-pinned bundle fails here, not on DEV
   (where code would meet a database without its columns). Each rule's mutant is applied here and must be refused.
4. scripts/dev-deploy.sh --dry-run rows: which token path is taken, that the saved token's value is never printed,
   and that a saved token (R2 Read only) gets the read-only R2 smoke (R2_SMOKE=read) while other tokens get the
   write round trip (#229).
"""
import os, re, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "dev-deploy.yml")
SECRET = "CLOUDFLARE_GPU_DEV_TOKEN"
SHA40 = re.compile(r"@[0-9a-f]{40}( #.*)?$")


def code_lines(text):
    """(index, indent, stripped) for each non-blank, non-comment line."""
    out = []
    for i, raw in enumerate(text.splitlines()):
        s = raw.strip()
        if s and not s.startswith("#"):
            out.append((i, len(raw) - len(raw.lstrip(" ")), s))
    return out


def block(lines, start):
    """The lines indented deeper than lines[start] that follow it."""
    ind = lines[start][1]
    out = []
    for ln in lines[start + 1:]:
        if ln[1] <= ind:
            break
        out.append(ln)
    return out


def problems(text):
    p = []
    lines = code_lines(text)
    body = "\n".join(s for _, _, s in lines)
    top = {s.split(":")[0]: k for k, (_, ind, s) in enumerate(lines) if ind == 0}
    # triggers
    for bad in ("pull_request", "pull_request_target", "workflow_run", "continue-on-error", "set -x", "secrets: inherit"):
        if bad in body:
            p.append(f"forbidden: {bad}")
    if "on" not in top:
        p.append("no on:")
    else:
        kids = [s for _, ind, s in block(lines, top["on"]) if ind == 2]
        if sorted(k.split(":")[0] for k in kids) != ["push", "workflow_dispatch"]:
            p.append(f"triggers must be push and workflow_dispatch only: {kids}")
        on = [s for _, _, s in block(lines, top["on"])]
        if "branches: [main]" not in on:
            p.append("push must be limited to main")
    # permissions, concurrency
    if "permissions" not in top or [s for _, _, s in block(lines, top["permissions"])] != ["contents: read"]:
        p.append("permissions must be contents: read only")
    if "concurrency" not in top or "cancel-in-progress: false" not in [s for _, _, s in block(lines, top["concurrency"])]:
        p.append("concurrency must never cancel")
    if "env" in top:
        p.append("no workflow-level env")
    blines = body.splitlines()
    if blines.count("runs-on: ubuntu-latest") != 2:
        p.append("both jobs run on ubuntu-latest")
    if sum(1 for t in blines if "actions/checkout@" in t) != blines.count("persist-credentials: false"):
        p.append("every checkout needs persist-credentials: false")
    # the two jobs
    jobs = {}
    if "jobs" in top:
        jb = block(lines, top["jobs"])
        heads = [k for k, (_, ind, _) in enumerate(lines) if ind == 2 and lines[k] in jb]
        for k in heads:
            jobs[lines[k][2].rstrip(":")] = [t for _, _, t in block(lines, k)]
    if sorted(jobs) != ["build", "deploy"]:
        p.append(f"jobs must be build and deploy: {sorted(jobs)}")
    else:
        b, d = jobs["build"], jobs["deploy"]
        if any(t.startswith("environment:") for t in b) or any("secrets." in t for t in b):
            p.append("the build job has no environment and no secret")
        if "needs: build" not in d or "environment: dev" not in d:
            p.append("the deploy job needs build and runs in environment dev")
        if any(t.startswith("environment:") and t != "environment: dev" for t in d):
            p.append("the deploy job's environment is dev")
        for t in d:
            if "install" in t and ("pnpm" in t or "npm" in t) and "--ignore-scripts" not in t:
                p.append(f"the deploy job installs only with --ignore-scripts: {t}")
            if re.search(r"\brun build\b|pnpm --dir packages/ui|npm run|pnpm run|pnpm build", t):
                p.append(f"the deploy job builds nothing: {t}")
            if "dev-deploy.sh" in t and "--ci --prebuilt" not in t:
                p.append(f"the deploy job runs dev-deploy.sh --ci --prebuilt: {t}")
        dd = re.search(r"^MACHINE_DOMAIN=(\S+)", open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read(), re.M)
        if not dd or f"MACHINE_DOMAIN: {dd.group(1)}" not in b:
            p.append("the UI build's MACHINE_DOMAIN must be dev-deploy.sh's")
    # actions pinned
    for _, _, s in lines:
        if s.startswith(("uses:", "- uses:")) and not SHA40.search(s):
            p.append(f"action not pinned to a commit: {s}")
    # job-level env (jobs.<id>.env, indent 4)
    for _, ind, s in lines:
        if ind == 4 and s.startswith("env:"):
            p.append("no job-level env")
    # the secret: once, in the Deploy step's env
    hits = [k for k, (_, _, s) in enumerate(lines) if "secrets." in s]
    if len(hits) != 1:
        p.append(f"secrets. must appear exactly once (found {len(hits)})")
    else:
        k = hits[0]
        _, ind, s = lines[k]
        if s != f"{SECRET}: ${{{{ secrets.{SECRET} }}}}":
            p.append(f"the secret line must be exactly {SECRET}: ${{{{ secrets.{SECRET} }}}}")
        # its parent is env:, and env's parent is the step named Deploy
        parents = [l for l in lines[:k] if l[1] < ind]
        env = parents[-1] if parents else None
        step = [l for l in lines[:k] if env and l[1] < env[1]]
        if not env or env[2] != "env:" or not step or step[-1][2] != "- name: Deploy":
            p.append("the secret must be in the Deploy step's env only")
    # no expressions inside run: scripts
    for k, (_, ind, s) in enumerate(lines):
        if s.startswith(("run:", "- run:")):
            script = [s.split("run:", 1)[1]] + [t for _, _, t in block(lines, k)]
            if any("${{" in t for t in script):
                p.append(f"an expression inside a run: script (line {lines[k][0] + 1})")
    return p


def mutants(text):
    """Each rule's counterexample: (name, mutated text). Every one must be refused."""
    m = []
    def sub(name, old, new, n=1):
        assert text.count(old) == n, f"mutant anchor for {name!r}: {text.count(old)} matches, wanted {n}"
        m.append((name, text.replace(old, new, 1)))
    sub("the secret at job level", "    environment: dev\n", f"    environment: dev\n    env:\n      {SECRET}: ${{{{ secrets.{SECRET} }}}}\n")
    sub("the secret in the smoke step too", "          WORKOS_CLIENT_ID: client_", f"          {SECRET}: ${{{{ secrets.{SECRET} }}}}\n          WORKOS_CLIENT_ID: client_")
    sub("a pull_request trigger", "on:\n  push:\n", "on:\n  pull_request:\n  push:\n")
    sub("any branch on push", "    branches: [main]\n", "    branches: ['**']\n")
    sub("an input inside run:", 'bash scripts/dev-deploy.sh --ci --prebuilt --owner "$OWNER"', "bash scripts/dev-deploy.sh --ci --prebuilt --owner ${{ inputs.owner }}")
    sub("no environment gate", "    environment: dev\n", "")
    sub("an unpinned action", "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4", "actions/upload-artifact@v4")
    sub("credentials persisted (one checkout)", "          persist-credentials: false\n", "", n=2)
    sub("the secret in the build job", "          MACHINE_DOMAIN: machines-dev", f"          {SECRET}: ${{{{ secrets.{SECRET} }}}}\n          MACHINE_DOMAIN: machines-dev")
    sub("the build job in the environment", "  build:\n    runs-on: ubuntu-latest\n", "  build:\n    environment: dev\n    runs-on: ubuntu-latest\n")
    sub("--ignore-scripts dropped", "pnpm install --frozen-lockfile --ignore-scripts", "pnpm install --frozen-lockfile")
    sub("a UI build in the deploy job", "      # (the only step with the token;", "      - run: pnpm --dir packages/ui run build\n      # (the only step with the token;")
    sub("deploy without --prebuilt", "bash scripts/dev-deploy.sh --ci --prebuilt\n", "bash scripts/dev-deploy.sh --ci\n")
    sub("deploy not after build", "    needs: build\n", "")
    sub("another MACHINE_DOMAIN", "MACHINE_DOMAIN: machines-dev.sagebrush.space", "MACHINE_DOMAIN: machines.sagebrush.space")
    sub("cancel in progress", "cancel-in-progress: false", "cancel-in-progress: true")
    sub("write permissions", "  contents: read\n", "  contents: write\n")
    return m


def wrangler_problems(src, pkg, lock):
    import json
    p = []
    code = "\n".join(l for l in src.splitlines() if not l.lstrip().startswith("#"))
    if re.search(r"\bnpx\b", code):
        p.append("dev-deploy.sh runs something through npx")
    m = re.search(r"^WRANGLER_VERSION=(\S+)", src, re.M)
    v = m.group(1) if m else None
    if json.loads(pkg).get("dependencies") != {"wrangler": v}:
        p.append(f"scripts/wrangler/package.json must depend on exactly wrangler {v}")
    pk = json.loads(lock).get("packages", {})
    if pk.get("node_modules/wrangler", {}).get("version") != v or pk.get("", {}).get("dependencies") != {"wrangler": v}:
        p.append(f"scripts/wrangler/package-lock.json must lock wrangler {v}")
    if not all(e.get("integrity") for k, e in pk.items() if k and not e.get("link")):
        p.append("every locked package needs an integrity hash")
    if 'npm ci --ignore-scripts --silent) || die "installing the pinned wrangler"' not in code or 'WRANGLER_BIN="$TMP/wrangler/node_modules/.bin/wrangler"' not in code:
        p.append("dev-deploy.sh must install the lockfile with npm ci --ignore-scripts and run that wrangler")
    if 'wrangler() { (cd "$CONTROL" && "$WRANGLER_BIN" "$@"); }' not in code or 'WRANGLER="$WRANGLER_BIN"' not in code:
        p.append("every wrangler call (and the smoke's) must use the pinned binary")
    return p


def wrangler_mutants(src, pkg, lock):
    m = []
    def sub(name, which, old, new):
        t = {"src": src, "pkg": pkg, "lock": lock}
        assert t[which].count(old) >= 1, f"mutant anchor for {name!r} missing"
        t[which] = t[which].replace(old, new, 1)
        m.append((name, t["src"], t["pkg"], t["lock"]))
    sub("wrangler through npx again", "src", '"$WRANGLER_BIN" "$@"', 'npx --yes "wrangler@$WRANGLER_VERSION" "$@"')
    sub("the smoke's wrangler through npx", "src", 'WRANGLER="$WRANGLER_BIN"', 'WRANGLER="npx --yes wrangler@$WRANGLER_VERSION"')
    sub("install scripts on", "src", "npm ci --ignore-scripts --silent) || die \"installing the pinned wrangler\"", "npm ci --silent) || die \"installing the pinned wrangler\"")
    sub("a version range", "pkg", '"wrangler": "4.170.0"', '"wrangler": "^4.170.0"')
    sub("another version in the script", "src", "WRANGLER_VERSION=4.170.0", "WRANGLER_VERSION=4.171.0")
    sub("an integrity hash dropped", "lock", '"integrity": ', '"integrity_": ')
    return m


def bundle_state():
    import hashlib
    g = os.path.join(ROOT, "scripts", "gpu-d1")
    mig = os.path.join(ROOT, "packages", "control", "migrations")
    files = {f: hashlib.sha256(open(os.path.join(mig, f), "rb").read()).hexdigest() for f in os.listdir(mig) if f.endswith(".sql")}
    return {
        "sums_dev": open(os.path.join(g, "SUMS.dev")).read(),
        "files": files,
        "dev_sh": open(os.path.join(g, "gpu-d1-dev.sh")).read(),
        "sha256sums": open(os.path.join(g, "SHA256SUMS"), "rb").read(),
        "deploy": open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read(),
        "listed": {line.split()[1]: hashlib.sha256(open(os.path.join(g, line.split()[1]), "rb").read()).hexdigest()
                   for line in open(os.path.join(g, "SHA256SUMS")).read().splitlines() if line.strip()},
    }


def bundle_problems(b):
    import hashlib
    p = []
    pinned = {}
    for line in b["sums_dev"].splitlines():
        if line.strip():
            h, name = line.split()
            pinned[name] = h
    if pinned != b["files"]:
        missing = sorted(set(b["files"]) - set(pinned)); extra = sorted(set(pinned) - set(b["files"]))
        changed = sorted(f for f in set(pinned) & set(b["files"]) if pinned[f] != b["files"][f])
        p.append(f"SUMS.dev doesn't match packages/control/migrations (re-pin the bundle): missing {missing}, extra {extra}, changed {changed}")
    m = re.search(r"^SHA=([0-9a-f]{40})", b["dev_sh"], re.M)
    d = re.search(r"^GPU_D1_PIN=([0-9a-f]{40})", b["deploy"], re.M)
    if not m or not d or m.group(1) != d.group(1):
        p.append("gpu-d1-dev.sh's SHA and dev-deploy.sh's GPU_D1_PIN must be the same commit")
    want = re.search(r"^GPU_D1_SUMS_SHA=([0-9a-f]{64})", b["deploy"], re.M)
    if not want or hashlib.sha256(b["sha256sums"]).hexdigest() != want.group(1):
        p.append("dev-deploy.sh's GPU_D1_SUMS_SHA must be the sha256 of scripts/gpu-d1/SHA256SUMS")
    for line in b["sha256sums"].decode().splitlines():
        if line.strip():
            h, name = line.split()
            if b["listed"].get(name) != h:
                p.append(f"scripts/gpu-d1/{name} doesn't match SHA256SUMS")
    return p


def bundle_mutants(b):
    m = []
    lines = [l for l in b["sums_dev"].splitlines() if l.strip()]
    m.append(("a migration missing from SUMS.dev (not re-pinned)", {**b, "sums_dev": "\n".join(lines[:-1]) + "\n"}))
    m.append(("a migration edited after the pin", {**b, "files": {**b["files"], sorted(b["files"])[0]: "0" * 64}}))
    m.append(("a new migration on main", {**b, "files": {**b["files"], "0099_new.sql": "1" * 64}}))
    m.append(("the deploy pinned to another commit", {**b, "deploy": re.sub(r"^GPU_D1_PIN=[0-9a-f]{40}", "GPU_D1_PIN=" + "a" * 40, b["deploy"], flags=re.M)}))
    m.append(("SHA256SUMS changed without the carried hash", {**b, "sha256sums": b["sha256sums"] + b"\n"}))
    m.append(("a bundle file edited", {**b, "listed": {**b["listed"], "gpu-d1-lib.sh": "f" * 64}}))
    return m


def dry(args, env_extra, unset=()):
    env = {k: v for k, v in os.environ.items() if k not in ("CLOUDFLARE_API_TOKEN", SECRET, "DEV_WORKOS_CLIENT_ID", *unset)}
    env.update(env_extra)
    r = subprocess.run(["bash", os.path.join(ROOT, "scripts", "dev-deploy.sh"), "--dry-run", *args], cwd=ROOT, env=env,
                       capture_output=True, text=True, timeout=120)
    return r.returncode, r.stdout + r.stderr


def main():
    fails = []
    text = open(WORKFLOW).read()
    got = problems(text)
    if got:
        fails.append(f"workflow: {got}")
    for name, mutated in mutants(text):
        if not problems(mutated):
            fails.append(f"workflow mutant not refused: {name}")
    src = open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read()
    pkg = open(os.path.join(ROOT, "scripts", "wrangler", "package.json")).read()
    lock = open(os.path.join(ROOT, "scripts", "wrangler", "package-lock.json")).read()
    got = wrangler_problems(src, pkg, lock)
    if got:
        fails.append(f"wrangler pin: {got}")
    wm = wrangler_mutants(src, pkg, lock)
    for name, s2, p2, l2 in wm:
        if not wrangler_problems(s2, p2, l2):
            fails.append(f"wrangler mutant not refused: {name}")
    bs = bundle_state()
    got = bundle_problems(bs)
    if got:
        fails.append(f"migration bundle: {got}")
    bm = bundle_mutants(bs)
    for name, b2 in bm:
        if not bundle_problems(b2):
            fails.append(f"bundle mutant not refused: {name}")
    with tempfile.TemporaryDirectory() as t:
        fake = "fakeTOKENvalue_9f3c"
        secrets = os.path.join(t, "secrets"); os.mkdir(secrets)
        for f in ("workos", "runpod"):
            open(os.path.join(secrets, f), "w").write("unused\n")
        tokfile = os.path.join(t, "cf-token"); open(tokfile, "w").write(fake + "\n")
        none = os.path.join(t, "absent")
        ci = {SECRET: fake, "DEV_WORKOS_CLIENT_ID": "client_01ABC", "DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": none}
        rows = [
            ("--ci: the saved token from the env, read-only R2 smoke", ["--ci"], ci, 0, ["saved DEV deploy token from CLOUDFLARE_GPU_DEV_TOKEN", "R2_SMOKE=read", "--ci writes none"]),
            ("--ci with --owner", ["--ci", "--owner", "Ada@Example.com"], ci, 0, ["ada@example.com"]),
            ("--ci --prebuilt: no install or build", ["--ci", "--prebuilt"], ci, 0, ["prebuilt: packages/ui/dist/web from the build job"]),
            ("--prebuilt without --ci", ["--prebuilt"], {"DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": secrets}, 2, ["--prebuilt is for --ci only"]),
            ("--ci: no token", ["--ci"], {**ci, SECRET: ""}, 1, ["CLOUDFLARE_GPU_DEV_TOKEN is unset"]),
            ("--ci: an API token too", ["--ci"], {**ci, "CLOUDFLARE_API_TOKEN": "x"}, 1, ["CLOUDFLARE_API_TOKEN must be unset"]),
            ("--ci: a bad client id", ["--ci"], {**ci, "DEV_WORKOS_CLIENT_ID": "client_x;id"}, 1, ["isn't a WorkOS client id"]),
            ("--ci: a bad owner", ["--ci", "--owner", "x';--@a.b"], ci, 2, ["not an email address"]),
            ("host: the saved token file, read-only R2 smoke", [], {"DEV_CF_TOKEN_FILE": tokfile, "DEV_SECRETS_DIR": secrets}, 0, [f"from {tokfile}", "R2_SMOKE=read"]),
            ("host: an environment token, the write round trip", [], {"CLOUDFLARE_API_TOKEN": "x", "DEV_CF_TOKEN_FILE": tokfile, "DEV_SECRETS_DIR": secrets}, 0, ["CLOUDFLARE_API_TOKEN from the environment", "R2_SMOKE=write"]),
            ("host: no token, the cf sign-in path, the write round trip", [], {"DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": secrets}, 0, ["cf auth whoami", "R2_SMOKE=write"]),
        ]
        for name, args, env, want_rc, want in rows:
            rc, out = dry(args, env)
            if rc != want_rc:
                fails.append(f"dry run {name}: exit {rc}, wanted {want_rc}\n{out[-600:]}")
            for w in want:
                if w not in out:
                    fails.append(f"dry run {name}: missing {w!r}")
            if fake in out:
                fails.append(f"dry run {name}: the token's value was printed")
            if "--prebuilt" in args and "pnpm install" in out:
                fails.append(f"dry run {name}: --prebuilt still installs")
    # (the env token leaves the environment before any child runs: right after the arguments are read)
    if src.find(f"unset {SECRET}") < 0 or src.find(f"unset {SECRET}") > src.find("ROOT=$(git"):
        fails.append(f"dev-deploy.sh must unset {SECRET} before running anything")
    for f in fails:
        print("FAIL", f)
    print(f"test-dev-deploy: {'FAIL' if fails else 'ok'} ({len(mutants(text))} workflow mutants, {len(wm)} wrangler-pin mutants, {len(bm)} bundle mutants, {len(rows)} dry-run rows)")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
