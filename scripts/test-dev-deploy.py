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
   .sql files in packages/control/migrations, with their sha256, and SHA256SUMS and dev-deploy.sh's GPU_D1_SUMS_SHA
   agree. A new or edited migration without its SUMS.dev line fails here, not on DEV (where code would meet a database
   without its columns). DEV has no fixed pin: dev-deploy.sh passes the deployed commit, and refuses one not on main. Each rule's mutant is applied here and must be refused.
4. scripts/dev-smoke.sh --public against a stub curl (canned answers, no network): the live answers pass, and a 503
   HTML page, a 401 with a JSON content type but another body, and a sign-in redirect to a look-alike host each fail.
5. scripts/dev-deploy.sh --dry-run rows: which token path is taken, that the saved token's value is never printed,
   and that a saved token (R2 Read only) gets the read-only R2 smoke (R2_SMOKE=read) while other tokens get the
   write round trip (#229).
"""
import json, os, re, shutil, subprocess, sys, tempfile, textwrap

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "dev-deploy.yml")
SECRET = "CLOUDFLARE_GPU_DEV_TOKEN"
# (every secret the workflow may read: the deploy token, and the DEV harness's sign-in secret, put on stdin by step 6d)
SECRETS = (SECRET, "HARNESS_SECRET")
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
        # (the build settings on the step that builds the UI itself, not merely somewhere in the job)
        ui = []
        if "- name: Build the UI" in b:
            for t in b[b.index("- name: Build the UI") + 1:]:
                if t.startswith("- "):
                    break
                ui.append(t)
        if not any(t == "run: pnpm --dir packages/ui run build --require-links" for t in ui):
            p.append("the build job has a step \"Build the UI\" that runs pnpm --dir packages/ui run build --require-links (the card's links checked in the bundle)")
        dd = re.search(r"^MACHINE_DOMAIN=(\S+)", open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read(), re.M)
        if not dd or f"MACHINE_DOMAIN: {dd.group(1)}" not in ui:
            p.append("the UI build's MACHINE_DOMAIN must be dev-deploy.sh's")
        pa = re.search(r"^PAIR_AUD=(\S+)", open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read(), re.M)
        if not pa or f"SAGEBRUSH_ORIGIN: {pa.group(1)}" not in ui:
            p.append("the UI build's SAGEBRUSH_ORIGIN must be dev-deploy.sh's PAIR_AUD (the DEV Sagebrush origin)")
        ko = re.search(r"^KEYS_ORIGIN=(\S+)", open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read(), re.M)
        if not ko or f"SAGEBRUSH_KEYS_ORIGIN: {ko.group(1)}" not in ui:
            p.append("the UI build's SAGEBRUSH_KEYS_ORIGIN must be dev-deploy.sh's KEYS_ORIGIN (the DEV keys page's origin)")
    # actions pinned
    for _, _, s in lines:
        if s.startswith(("uses:", "- uses:")) and not SHA40.search(s):
            p.append(f"action not pinned to a commit: {s}")
    # job-level env (jobs.<id>.env, indent 4)
    for _, ind, s in lines:
        if ind == 4 and s.startswith("env:"):
            p.append("no job-level env")
    # the secrets: exactly the deploy token and the harness's sign-in secret (SEC's E2), each once, in the Deploy step's env
    hits = [k for k, (_, _, s) in enumerate(lines) if "secrets." in s or "secrets[" in s]
    want = {f"{n}: ${{{{ secrets.{n} }}}}" for n in SECRETS}
    if len(hits) != len(SECRETS) or {lines[k][2] for k in hits} != want:
        p.append(f"secrets. must appear exactly once for each of {', '.join(SECRETS)} (found {len(hits)})")
    for k in hits:
        _, ind, s = lines[k]
        # its parent is env:, and env's parent is the step named Deploy
        parents = [l for l in lines[:k] if l[1] < ind]
        env = parents[-1] if parents else None
        step = [l for l in lines[:k] if env and l[1] < env[1]]
        if not env or env[2] != "env:" or not step or step[-1][2] != "- name: Deploy":
            p.append("the secrets must be in the Deploy step's env only")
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
    sub("the harness secret by bracket in the smoke step", "          WORKOS_CLIENT_ID: client_", "          HARNESS_SECRET: ${{ secrets['HARNESS_SECRET'] }}\n          WORKOS_CLIENT_ID: client_")
    sub("the harness secret in the smoke step too", "          WORKOS_CLIENT_ID: client_", "          HARNESS_SECRET: ${{ secrets.HARNESS_SECRET }}\n          WORKOS_CLIENT_ID: client_")
    sub("the secret in the build job", "          MACHINE_DOMAIN: machines-dev", f"          {SECRET}: ${{{{ secrets.{SECRET} }}}}\n          MACHINE_DOMAIN: machines-dev")
    sub("the build job in the environment", "  build:\n    runs-on: ubuntu-latest\n", "  build:\n    environment: dev\n    runs-on: ubuntu-latest\n")
    sub("--ignore-scripts dropped", "pnpm install --frozen-lockfile --ignore-scripts", "pnpm install --frozen-lockfile")
    sub("a UI build in the deploy job", "      # (the only step with the token;", "      - run: pnpm --dir packages/ui run build\n      # (the only step with the token;")
    sub("deploy without --prebuilt", "bash scripts/dev-deploy.sh --ci --prebuilt\n", "bash scripts/dev-deploy.sh --ci\n")
    sub("deploy not after build", "    needs: build\n", "")
    sub("another MACHINE_DOMAIN", "MACHINE_DOMAIN: machines-dev.sagebrush.space", "MACHINE_DOMAIN: machines.sagebrush.space")
    sub("another SAGEBRUSH_ORIGIN", "SAGEBRUSH_ORIGIN: https://dev.sagebrush.space", "SAGEBRUSH_ORIGIN: https://sagebrush.space")
    sub("the UI build without --require-links", "run: pnpm --dir packages/ui run build --require-links\n", "run: pnpm --dir packages/ui run build\n")
    sub("another SAGEBRUSH_KEYS_ORIGIN", "SAGEBRUSH_KEYS_ORIGIN: https://keys-dev.sagebrush.space", "SAGEBRUSH_KEYS_ORIGIN: https://keys.sagebrush.space")
    sub("no SAGEBRUSH_KEYS_ORIGIN", "          SAGEBRUSH_KEYS_ORIGIN: https://keys-dev.sagebrush.space\n", "")
    # (Codex r1 on #856: the setting on another step of the job: the UI build gets none)
    sub("SAGEBRUSH_ORIGIN on the upload step", "          SAGEBRUSH_ORIGIN: https://dev.sagebrush.space\n          SAGEBRUSH_KEYS_ORIGIN: https://keys-dev.sagebrush.space\n        run: pnpm --dir packages/ui run build --require-links\n      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\n        with:\n",
        "          SAGEBRUSH_KEYS_ORIGIN: https://keys-dev.sagebrush.space\n        run: pnpm --dir packages/ui run build --require-links\n      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\n        env:\n          SAGEBRUSH_ORIGIN: https://dev.sagebrush.space\n        with:\n")
    sub("no MACHINE_DOMAIN on the UI build", "          MACHINE_DOMAIN: machines-dev.sagebrush.space\n          SAGEBRUSH_ORIGIN",
        "          SAGEBRUSH_ORIGIN"),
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
    # (every install runs with neither token variable: npm runs no package scripts here, but the token has no reason to be there)
    for line in code.splitlines():
        if "npm ci" in line and not line.lstrip().startswith("echo ") and "env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm ci" not in line:
            p.append(f"an npm ci with the token variables still set: {line.strip()[:80]}")
    # (--prebuilt: a missing UI must stop the run before step 3 applies migrations)
    pre = code.find('if [ "$PREBUILT" = 1 ] && [ ! -f packages/ui/dist/web/index.html ]; then')
    if pre < 0 or pre > code.find('step "3. migrations'):
        p.append("the --prebuilt UI check must come before the migrations step")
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
    sub("the cf install with the token", "src", '(cd "$TMP/cf" && env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm ci', '(cd "$TMP/cf" && npm ci')
    sub("the prebuilt check after the migrations", "src", 'if [ "$PREBUILT" = 1 ] && [ ! -f packages/ui/dist/web/index.html ]; then', 'if false; then')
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
    # (DEV has no fixed pin: the commit is the one being deployed, passed in GPU_D1_SHA, and dev-deploy.sh refuses any
    # commit that isn't on a freshly fetched origin/main, so only reviewed migrations reach DEV; SEC's condition 1)
    if re.search(r"^SHA=[0-9a-f]{40}", b["dev_sh"], re.M) or 'SHA=${GPU_D1_SHA:-}' not in b["dev_sh"]:
        p.append("gpu-d1-dev.sh must take SHA from GPU_D1_SHA (no fixed DEV pin)")
    code = "\n".join(l for l in b["deploy"].splitlines() if not l.lstrip().startswith("#"))
    for need in ('local cleangit=(env -i PATH="$PATH" HOME="$g" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git)',
                 '"${cleangit[@]}" init -q --bare --template= "$g/r"',
                 'timeout 60 "${cleangit[@]}" -C "$g/r" fetch -q https://github.com/sagemathinc/sagebrush-gpu.git +refs/heads/main:refs/heads/main',
                 '"${cleangit[@]}" -C "$g/r" merge-base --is-ancestor "$HEAD_SHA" refs/heads/main',
                 '[ "$(git rev-parse HEAD)" = "$HEAD_SHA" ] && [ -z "$(git status --porcelain)" ]',
                 '|| die "the checkout changed after the main check',
                 'die "HEAD $HEAD_SHA isn\'t a commit on main: deploy DEV only from main"'):
        if need not in code:
            p.append(f"dev-deploy.sh must deploy DEV only from origin/main (missing: {need[:50]})")
    for st in ('step "3. migrations', 'step "5. deploy the Worker'):
        i = code.find(st); j = code.find("\n", code.find("\n", i) + 1)
        if i < 0 or code[code.find("\n", i) + 1:j].strip() != "still_approved":
            p.append(f"the approved commit must be re-checked first thing in {st[6:]}")
    if code.count('GPU_D1_SHA="$HEAD_SHA" ') != 2:
        p.append("both gpu-d1-dev.sh runs (list and apply) must get GPU_D1_SHA=\"$HEAD_SHA\"")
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
    m.append(("a fixed DEV pin again", {**b, "dev_sh": b["dev_sh"].replace("SHA=${GPU_D1_SHA:-}", "SHA=" + "a" * 40, 1)}))
    m.append(("no main-only check", {**b, "deploy": b["deploy"].replace('"${cleangit[@]}" -C "$g/r" merge-base --is-ancestor "$HEAD_SHA" refs/heads/main', 'true', 1)}))
    m.append(("the check uses the moving HEAD", {**b, "deploy": b["deploy"].replace('"${cleangit[@]}" -C "$g/r" merge-base --is-ancestor "$HEAD_SHA" refs/heads/main', 'git merge-base --is-ancestor HEAD origin/main', 1)}))
    m.append(("git not isolated (no env -i)", {**b, "deploy": b["deploy"].replace('local cleangit=(env -i PATH="$PATH" HOME="$g" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git)', 'local cleangit=(git)', 1)}))
    m.append(("the init template applies", {**b, "deploy": b["deploy"].replace('init -q --bare --template= "$g/r"', 'init -q --bare "$g/r"', 1)}))
    m.append(("an unbounded fetch", {**b, "deploy": b["deploy"].replace('timeout 60 "${cleangit[@]}" -C "$g/r" fetch', '"${cleangit[@]}" -C "$g/r" fetch', 1)}))
    m.append(("no re-check before the Worker deploy", {**b, "deploy": b["deploy"].replace('step "5. deploy the Worker (generated config: database id, DEV vars, custom domain $DOMAIN)"\nstill_approved\n', 'step "5. deploy the Worker (generated config: database id, DEV vars, custom domain $DOMAIN)"\n', 1)}))
    m.append(("a changed checkout only warns", {**b, "deploy": b["deploy"].replace('|| die "the checkout changed after the main check', '|| echo "the checkout changed after the main check', 1)}))
    m.append(("a real run off main only warns", {**b, "deploy": b["deploy"].replace('die "HEAD $HEAD_SHA isn\'t a commit on main: deploy DEV only from main"', 'echo "warning: not on main"', 1)}))
    m.append(("main fetched from the checkout's origin", {**b, "deploy": b["deploy"].replace('-C "$g/r" fetch -q https://github.com/sagemathinc/sagebrush-gpu.git', '-C "$g/r" fetch -q "$(git remote get-url origin)"', 1)}))
    m.append(("the apply run without the deployed commit", {**b, "deploy": b["deploy"].replace('GPU_D1_SHA="$HEAD_SHA" DB_ID="$DB_ID" CF_DIR="$TMP/cf" APPLY=1', 'DB_ID="$DB_ID" CF_DIR="$TMP/cf" APPLY=1', 1)}))
    m.append(("SHA256SUMS changed without the carried hash", {**b, "sha256sums": b["sha256sums"] + b"\n"}))
    m.append(("a bundle file edited", {**b, "listed": {**b["listed"], "gpu-d1-lib.sh": "f" * 64}}))
    return m


# A stub curl for dev-smoke.sh: STUB_<CASE> answers per URL path; supports -f, -o FILE, -w with http_code,
# content_type and redirect_url, and -q/-s/-S/--max-time (the flags dev-smoke.sh uses).
STUB_CURL = r"""#!/usr/bin/env python3
import json, os, sys, urllib.parse as u
a = sys.argv[1:]; out = None; fmt = None; fail = False; url = None; ua = "curl/8"; i = 0
while i < len(a):
    x = a[i]
    if x == "-o": out = a[i + 1]; i += 2; continue
    if x == "-A": ua = a[i + 1]; i += 2; continue
    if x in ("-H", "-d", "-X"): i += 2; continue
    if x == "-w": fmt = a[i + 1]; i += 2; continue
    if x == "--max-time": i += 2; continue
    if x.startswith("-"):
        fail = fail or ("f" in x and not x.startswith("--")); i += 1; continue
    url = x; i += 1
ans = json.loads(os.environ["STUB_ANSWERS"])[u.urlparse(url).path]
# (Cloudflare's 1010: a request whose User-Agent doesn't start as the answer requires is refused at the edge)
if "ua" in ans and not ua.startswith(ans["ua"]):
    ans = {"code": 403, "ctype": "text/plain", "body": "error code: 1010\n"}
code, ctype, body, loc = ans["code"], ans.get("ctype", "text/html"), ans.get("body", ""), ans.get("location", "")
if fail and int(code) >= 400:
    sys.stderr.write("curl: (22) The requested URL returned error: %s\n" % code); sys.exit(22)
if out: open(out, "w").write(body)
else: sys.stdout.write(body)
if fmt: sys.stdout.write(fmt.replace("%{http_code}", str(code)).replace("%{content_type}", ctype).replace("%{redirect_url}", loc).replace("\\n", "\n"))
sys.exit(int(ans.get("rc", 0)))
"""

# (Sagebrush's DEV WorkOS client, the checked-in pin: dev-deploy.sh takes no other)
CLIENT = json.load(open(os.path.join(ROOT, "scripts", "workos-environments.json")))["dev"]
GOOD = {
    "/": {"code": 200, "body": "<!doctype html><html><body>app</body></html>"},
    "/v1/me": {"code": 401, "ctype": "application/json", "body": '{"error":{"code":"unauthenticated","message":"sign in first"}}'},
    "/v1/agent/enroll": {"code": 403, "ctype": "application/json", "ua": "sbgpu-agent/", "body": '{"error":{"code":"forbidden","message":"refused"}}'},
    "/v1/staff/alerts": {"code": 401, "ctype": "application/json", "ua": "sbgpu-alerts-watch/", "body": '{"error":{"code":"unauthenticated","message":"sign in first"}}'},
    "/v1/auth/start": {"code": 302, "location": "https://api.workos.com/user_management/authorize?client_id=" + CLIENT
                       + "&redirect_uri=https%3A%2F%2Fdev.example.com%2Fv1%2Fauth%2Fcallback&response_type=code"},
}


def smoke(answers):
    with tempfile.TemporaryDirectory() as t:
        stub = os.path.join(t, "curl"); open(stub, "w").write(STUB_CURL); os.chmod(stub, 0o755)
        env = {**os.environ, "PATH": t + os.pathsep + os.environ["PATH"], "STUB_ANSWERS": json.dumps(answers), "WORKOS_CLIENT_ID": CLIENT}
        r = subprocess.run(["bash", os.path.join(ROOT, "scripts", "dev-smoke.sh"), "--public", "https://dev.example.com"],
                           env=env, capture_output=True, text=True, timeout=60)
        return r.returncode, r.stdout + r.stderr


def smoke_rows():
    bad = lambda path, **kw: {**GOOD, path: {**GOOD[path], **kw}}
    return [
        ("the live answers", GOOD, 0),
        ("the UI a 503 HTML page", bad("/", code=503, body="<html>Service Unavailable</html>"), 1),
        ("the API 401 JSON-typed with another body", bad("/v1/me", body="<html>oops</html>"), 1),
        ("the API 401 JSON without our error", bad("/v1/me", body='{"ok":true}'), 1),
        ("sign-in to a look-alike host", bad("/v1/auth/start", location=GOOD["/v1/auth/start"]["location"].replace("api.workos.com", "api.evilworkos.com")), 1),
        ("the agent refused at the edge (1010)", bad("/v1/agent/enroll", ua="never-matches/"), 1),
        ("alerts-watch refused at the edge (1010)", bad("/v1/staff/alerts", ua="never-matches/"), 1),
        ("the agent path answered with HTML, not control's JSON", bad("/v1/agent/enroll", ctype="text/html", body="<html>x</html>"), 1),
        ("the agent path a 200 (it must be control's refusal)", bad("/v1/agent/enroll", code=200), 1),
        ("a JSON-shaped edge refusal on the agent path", bad("/v1/agent/enroll", body='{"error":{"code":"1010"}}'), 1),
        ("the Worker's generic 404 on the agent path", bad("/v1/agent/enroll", code=404, body='{"error":{"code":"notFound","message":"no such route"}}'), 1),
        ("the Worker's generic 404 on the alerts path", bad("/v1/staff/alerts", code=404, body='{"error":{"code":"notFound","message":"no such route"}}'), 1),
        ("an incomplete transfer (curl 18) on the agent path", bad("/v1/agent/enroll", rc=18), 1),
        ("an edge refusal shaped as control's own forbidden (its message error code: 1010)", bad("/v1/agent/enroll", body='{"error":{"code":"forbidden","message":"error code: 1010"}}'), 1),
        ("a media type that only starts as JSON on the agent path", bad("/v1/agent/enroll", ctype="application/jsonp"), 1),
        ("JSON's media type in another case, with a charset", bad("/v1/agent/enroll", ctype="Application/JSON; charset=utf-8"), 0),
        ("another error number (10101) on the agent path", bad("/v1/agent/enroll", ctype="text/html", body="Error code: 10101."), 1),
        ("sign-in to another WorkOS path", bad("/v1/auth/start", location=GOOD["/v1/auth/start"]["location"].replace("/user_management/authorize", "/sso/authorize")), 1),
    ]


def callback_rows():
    """dev-deploy.sh step 6b's redirect check, its own Python run on sample WorkOS answers: 0 allowed, 1 not allowed, 2 unknown."""
    src = open(os.path.join(ROOT, "scripts", "dev-deploy.sh")).read()
    m = re.search(r"python3 -I -c 'import re, sys, urllib\.parse as u\n(.*?)' \"\$loc\"", src, re.S)
    if not m:
        return [("the redirect check's Python wasn't found", None, None)]
    code = "import re, sys, urllib.parse as u\n" + m.group(1)
    rows = [
        ("AuthKit's bootstrap", "https://content-shine-00-staging.authkit.app/bootstrap?x=1", 0),
        ("AuthKit's redirect-uri-invalid", "https://content-shine-00-staging.authkit.app/redirect-uri-invalid", 1),
        ("another host", "https://evil.example/bootstrap", 2),
        ("a look-alike suffix", "https://x.authkit.app.evil.example/bootstrap", 2),
        ("plain http", "http://a.authkit.app/bootstrap", 2),
        ("userinfo", "https://user@a.authkit.app/", 2),
        ("no redirect", "", 2),
    ]
    return [(n, loc, want, subprocess.run([sys.executable, "-I", "-c", code, loc]).returncode) for n, loc, want in rows]


def offmain_real_run():
    """A real run (not --dry-run) from a throwaway commit that isn't on main must die at the main-only gate, before
    anything else. Needs the network (the canonical fetch); without it the row is reported as skipped, not passed."""
    with tempfile.TemporaryDirectory() as t:
        wt = os.path.join(t, "wt")
        subprocess.run(["git", "-C", ROOT, "worktree", "add", "-q", "--detach", wt, "HEAD"], check=True, capture_output=True)
        try:
            subprocess.run(["git", "-C", wt, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q",
                            "--allow-empty", "-m", "off-main fixture"], check=True, capture_output=True)
            env = {k: v for k, v in os.environ.items() if k not in ("CLOUDFLARE_API_TOKEN", SECRET)}
            env.update({"DEV_SECRETS_DIR": os.path.join(t, "absent"), "DEV_CF_TOKEN_FILE": os.path.join(t, "absent")})
            r = subprocess.run(["bash", os.path.join(wt, "scripts", "dev-deploy.sh")], cwd=wt, env=env, capture_output=True,
                               text=True, timeout=300)
            out = r.stdout + r.stderr
        finally:
            subprocess.run(["git", "-C", ROOT, "worktree", "remove", "--force", wt], capture_output=True)
    if "fetching main from github.com/sagemathinc/sagebrush-gpu" in out:
        return "skip", out
    ok = r.returncode == 1 and "isn't a commit on main: deploy DEV only from main" in out and "missing secret file" not in out
    return ("ok" if ok else "fail"), out


def harness_bootstrap_problems(src):
    """The harness account's SQL (step 6d), generated by the script's own embedded Python and applied over every
    migration in sqlite: the user, an active member of the project with no team, exactly $2.00 when the budget has room
    (none when it doesn't), and a rerun changes nothing (TESTS C1 on #606); an earlier deploy's larger active allocation
    is lowered to $2.00 (0023's triggers refusing that fail the SQL), and an earlier smaller one (the $1.00 cap until
    Dec 9) is raised to $2.00 when the budget has room for the difference, else left as it is."""
    import sqlite3
    m = re.search(r'python3 -I - "\$TMP/harness\.sql".*?\n(.*?)\nEOF\n', src, re.S)
    if not m:
        return ["the harness account's SQL generator is missing from step 6d"]
    p = []
    prj = "prj_" + "a" * 20
    migrations = sorted(f for f in os.listdir(os.path.join(ROOT, "packages", "control", "migrations")) if f.endswith(".sql"))
    q = "SELECT u.id, m.id, m.project_id, m.role, m.status, m.team_id, a.id, a.amount FROM users u JOIN members m ON m.user_id = u.id LEFT JOIN allocations a ON a.holder_id = m.id WHERE u.email = 'harness@dev.invalid'"
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "h.sql")
        r = subprocess.run([sys.executable, "-I", "-", out, prj, "1000"], input=m.group(1), text=True, capture_output=True)
        if r.returncode != 0:
            return [f"the harness SQL generator failed: {r.stderr[-200:]}"]
        sql = open(out).read()
        for budget, want in [(10_000_000, 2_000_000), (2_000_000, 2_000_000), (1_999_999, 0), (0, 0)]:
            db = sqlite3.connect(":memory:")
            db.execute("PRAGMA foreign_keys = ON")
            for f in migrations:
                db.executescript(open(os.path.join(ROOT, "packages", "control", "migrations", f)).read())
            db.execute("INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES ('o', 'fixture', 'resold', 3000, 1, ?)", (budget,))
            db.execute("INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, 'o', 'fixture', 1, 999999, ?, 1)", (prj, budget))
            db.commit()
            try:
                db.executescript(sql)
            except sqlite3.DatabaseError as e:
                p.append(f"budget {budget}: the harness SQL failed: {e}")
                continue
            first = list(db.execute(q))
            if len(first) != 1 or first[0][2:6] != (prj, "member", "active", None) or first[0][7] != want:
                p.append(f"budget {budget}: the harness account is {first}, wanted an active member of {prj} with no team and {want}")
            db.executescript(sql)
            if list(db.execute(q)) != first or db.execute("SELECT COUNT(*) FROM users").fetchone()[0] != 1:
                p.append(f"budget {budget}: a rerun changed the harness account")
            db.close()
        # (a removed harness member stays removed, with no allocation made for it, whatever the budget's room)
        db = sqlite3.connect(":memory:")
        for f in migrations:
            db.executescript(open(os.path.join(ROOT, "packages", "control", "migrations", f)).read())
        db.execute("INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES ('o', 'fixture', 'resold', 3000, 1, 0)")
        db.execute("INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, 'o', 'fixture', 1, 999999, 10000000, 1)", (prj,))
        db.execute("INSERT INTO users (id, email, created_ms) VALUES ('usr_x', 'harness@dev.invalid', 1)")
        db.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_x', ?, 'usr_x', 'harness@dev.invalid', 'member', 'removed', 1)", (prj,))
        db.commit()
        db.executescript(sql)
        if list(db.execute("SELECT status FROM members WHERE id = 'mbr_x'")) != [("removed",)] or list(db.execute("SELECT 1 FROM allocations")):
            p.append("a removed harness member was revived or given an allocation")
        db.close()
        # (an invitation for the address from before invites refused it: linked to the harness user as an active member
        # with no team, its allocation $2.00 (lowered, raised, or made if missing); a rerun changes nothing)
        for name, role, team, invite_alloc, want in [
            ("an invitation with no allocation, in a team", "member", "tm_x", None, 2_000_000),
            ("an invitation holding $20.00", "member", None, 20_000_000, 2_000_000),
            ("an invitation holding $1.00, as a manager", "manager", None, 1_000_000, 2_000_000),
            ("an invitation holding $0.50", "member", None, 500_000, 2_000_000),
        ]:
            db = sqlite3.connect(":memory:")
            db.execute("PRAGMA foreign_keys = ON")
            for f in migrations:
                db.executescript(open(os.path.join(ROOT, "packages", "control", "migrations", f)).read())
            db.execute("INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES ('o', 'fixture', 'resold', 3000, 1, 0)")
            db.execute("INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, 'o', 'fixture', 1, 999999, 30000000, 1)", (prj,))
            if team:
                db.execute("INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'fixture', 1)", (team, prj))
            db.execute("INSERT INTO members (id, project_id, user_id, email, role, status, team_id, created_ms) VALUES ('mbr_i', ?, NULL, 'harness@dev.invalid', ?, 'invited', ?, 1)", (prj, role, team))
            if invite_alloc is not None:
                db.execute("INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES ('alc_i', ?, 'member', 'mbr_i', ?, 1)", (prj, invite_alloc))
            db.commit()
            db.executescript(sql)
            first = list(db.execute(q))
            if len(first) != 1 or first[0][1:6] != ("mbr_i", prj, "member", "active", None) or first[0][7] != want:
                p.append(f"{name}: the harness account is {first}, wanted mbr_i linked, an active member with no team and {want}")
            db.executescript(sql)
            if list(db.execute(q)) != first:
                p.append(f"{name}: a rerun changed the harness account")
            db.close()
        # (an earlier deploy's $3.00 active row, lowered: above $2.00 HARNESS_ACCOUNT_OK refuses every harness request.
        # Only lowered, only the harness's active class member; 0023's triggers refusing it fail the file (the deploy dies
        # loudly), never skipped. Each case: the harness's amount, what it has committed, its amount wanted after (None:
        # the SQL must raise and change nothing); a non-harness class member at $5.00 and the address's member elsewhere at
        # $5.00 never change; a rerun changes nothing)
        for name, have, commit, want in [
            ("an active harness member at $3.00, nothing spent", 3_000_000, None, 2_000_000),
            ("an active harness member at $3.00, $0.40 spent", 3_000_000, ("ledger", 400_000), 2_000_000),
            ("an active harness member at exactly $2.00", 2_000_000, None, 2_000_000),
            ("an active harness member at $1.00 (the cap until Dec 9), $0.25 spent, raised", 1_000_000, ("ledger", 250_000), 2_000_000),
            ("an active harness member at $0.50, raised", 500_000, None, 2_000_000),
            ("an active harness member at $3.00 with a running machine", 3_000_000, ("machine", "running"), None),
            ("an active harness member at $3.00 with a stopping machine", 3_000_000, ("machine", "stopping"), None),
            ("an active harness member at $3.00 that spent $2.50", 3_000_000, ("ledger", 2_500_000), None),
        ]:
            db = sqlite3.connect(":memory:")
            db.execute("PRAGMA foreign_keys = ON")
            for f in migrations:
                db.executescript(open(os.path.join(ROOT, "packages", "control", "migrations", f)).read())
            db.execute("INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES ('o', 'fixture', 'resold', 3000, 1, 0)")
            for x in (prj, "prj_other"):
                db.execute("INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, 'o', 'fixture', 1, 999999, 30000000, 1)", (x,))
            db.execute("INSERT INTO users (id, email, created_ms) VALUES ('usr_h', 'harness@dev.invalid', 1)")
            db.execute("INSERT INTO users (id, email, created_ms) VALUES ('usr_s', 'student@example.com', 1)")
            for mid, x, user, email, amount in [("mbr_h", prj, "usr_h", "harness@dev.invalid", have), ("mbr_s", prj, "usr_s", "student@example.com", 5_000_000),
                                               ("mbr_x", "prj_other", "usr_h", "harness@dev.invalid", 5_000_000)]:
                db.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES (?, ?, ?, ?, 'member', 'active', 1)", (mid, x, user, email))
                db.execute("INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, ?, 1)", ("alc_" + mid[4:], x, mid, amount))
            if commit and commit[0] == "machine":
                db.execute("INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, member_area_key, created_ms) VALUES ('mch_h', ?, 'alc_h', 'mbr_h', 'runpod', 'L4', 1, 'EU-SE-1', ?, ?, 1)", (prj, commit[1], f"m:{prj}:mbr_{'b' * 20}"))
            if commit and commit[0] == "ledger":
                db.execute("INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms) VALUES ('led_h', 'o', ?, 'alc_h', 'adjustment', 0, 0, 0, ?, 0, ?, 1)", (prj, commit[1], commit[1]))
            db.commit()
            amounts = "SELECT holder_id, amount, updated_ms FROM allocations ORDER BY holder_id"
            before = list(db.execute(amounts))
            try:
                db.executescript(sql)
                raised = None
            except sqlite3.DatabaseError as e:
                raised = str(e)
            got = dict((h, a) for h, a, _ in db.execute(amounts))
            if want is None:
                if raised is None or "committed" not in raised or list(db.execute(amounts)) != before:
                    p.append(f"{name}: wanted 0023's trigger to refuse the lowering (the bootstrap fails loudly, nothing changed); raised {raised!r}, allocations {list(db.execute(amounts))}")
            else:
                wanted = {"mbr_h": want, "mbr_s": 5_000_000, "mbr_x": 5_000_000}
                if raised is not None or got != wanted:
                    p.append(f"{name}: raised {raised!r}, allocations {got}, wanted {wanted}")
                if want == have and list(db.execute(amounts)) != before:
                    p.append(f"{name}: an allocation already at $2.00 was rewritten")
                first = list(db.execute(amounts))
                db.executescript(sql)
                if list(db.execute(amounts)) != first:
                    p.append(f"{name}: a rerun changed an allocation")
            db.close()
        # (the raise only fits in the budget's room: a $1.00 harness row in a project whose budget is otherwise full stays
        # $1.00, with no error; with room it's raised to $2.00; another address's $1.00 row is never raised)
        for budget, want in [(2_500_000, [("mbr_h", 1_000_000), ("mbr_s", 1_000_000)]), (3_000_000, [("mbr_h", 2_000_000), ("mbr_s", 1_000_000)]),
                             (10_000_000, [("mbr_h", 2_000_000), ("mbr_s", 1_000_000)])]:
            db = sqlite3.connect(":memory:")
            db.execute("PRAGMA foreign_keys = ON")
            for f in migrations:
                db.executescript(open(os.path.join(ROOT, "packages", "control", "migrations", f)).read())
            db.execute("INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES ('o', 'fixture', 'resold', 3000, 1, 0)")
            db.execute("INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, 'o', 'fixture', 1, 999999, ?, 1)", (prj, budget))
            db.execute("INSERT INTO users (id, email, created_ms) VALUES ('usr_h', 'harness@dev.invalid', 1)")
            db.execute("INSERT INTO users (id, email, created_ms) VALUES ('usr_s', 'student@example.com', 1)")
            for mid, user, email in [("mbr_h", "usr_h", "harness@dev.invalid"), ("mbr_s", "usr_s", "student@example.com")]:
                db.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES (?, ?, ?, ?, 'member', 'active', 1)", (mid, prj, user, email))
                db.execute("INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, 1000000, 1)", ("alc_" + mid[4:], prj, mid))
            db.commit()
            try:
                db.executescript(sql)
                got = list(db.execute("SELECT holder_id, amount FROM allocations ORDER BY holder_id"))
                if got != want:
                    p.append(f"$1.00 harness and student rows, budget {budget}: allocations {got}, wanted {want}")
            except sqlite3.DatabaseError as e:
                p.append(f"$1.00 harness and student rows, budget {budget}: the SQL failed ({e})")
            db.close()
    return p

def mint_line_problems(runbook):
    """The runbook's mint/rotation line, its Python run as written against a mock gh: both environments always updated,
    and the line exits non-zero if either update fails, by an exit code or killed by a signal (Codex 7475360161 on #606)."""
    m = re.search(r"python3 -I -c '([^']*)'`", runbook)
    if not m or 'gh", "secret", "set", "HARNESS_SECRET"' not in m.group(1):
        return ["the runbook's mint line is missing"]
    p = []
    with tempfile.TemporaryDirectory() as d:
        calls = os.path.join(d, "calls")
        gh = os.path.join(d, "gh")
        # (the mock: notes which environment it was asked to set, then exits 0, exits 1, or is killed by SIGTERM)
        open(gh, "w").write(f'#!/bin/sh\nwhile [ "$1" != --env ]; do shift; done\necho "$2" >> {calls}\n'
                            'eval "how=\\$MOCK_$(echo "$2" | tr - _)"\n'
                            'case "$how" in term) kill -TERM $$;; 1) exit 1;; esac\n'
                            f'v=$(cat); case "$v" in *[!A-Za-z0-9_-]*) echo BADCHARS >> {calls};; esac; echo "len${{#v}}" >> {calls}\nexit 0\n')
        os.chmod(gh, 0o755)
        for dev, reh, want_fail in [("0", "0", False), ("1", "0", True), ("0", "1", True), ("term", "0", True), ("0", "term", True)]:
            if os.path.exists(calls):
                os.remove(calls)
            r = subprocess.run([sys.executable, "-I", "-c", m.group(1)], input=b"v" * 43, cwd=d, capture_output=True,
                               env={"PATH": d + os.pathsep + os.environ["PATH"], "MOCK_dev": dev, "MOCK_dev_rehearsal": reh})
            if (r.returncode != 0) != want_fail:
                p.append(f"dev {dev}, dev-rehearsal {reh}: the mint line exited {r.returncode}")
            got = open(calls).read().split() if os.path.exists(calls) else []
            if [x for x in got if not x.startswith(("len", "BAD"))] != ["dev", "dev-rehearsal"]:
                p.append(f"dev {dev}, dev-rehearsal {reh}: not both environments were updated")
            # (every update that read its stdin got the same kind of value: 43 base64url characters)
            if any(x.startswith("BAD") for x in got) or any(x != "len43" for x in got if x.startswith("len")):
                p.append(f"dev {dev}, dev-rehearsal {reh}: an update got something other than 43 base64url characters: {got}")
        # (the value is minted inside that one process: no pipeline feeds it, so no upstream failure can shorten it)
        if "secrets.token_urlsafe(32)" not in m.group(1) or "sys.stdin" in m.group(1) or not re.search(r'`cd "\$\(mktemp -d\)" && python3 -I -c', runbook):
            p.append("the mint line must mint its value inside one isolated python (secrets.token_urlsafe(32)), from an empty directory, with no pipeline")
    return p

def harness_extra_problems(src):
    """Step 6d's check before the route goes on (Codex 7475792843 on #606): what the harness address holds beyond its one
    class membership, run in sqlite. 0 after a fresh bootstrap (budget room or none) and for an invitation it will link;
    more for an earlier --owner bootstrap's account (owner of the class project and another, an organization owner),
    a member elsewhere, or a class member above $3.00 (the guard's ceiling stays the earlier $3.00 cap: it runs before
    the bootstrap, which lowers a row up to it to $2.00)."""
    import sqlite3
    prj = "prj_dev00000000000000001"
    body = re.search(r"^harness_extra_sql\(\) \{\n.*?^\}\n", src, re.S | re.M)
    gen = re.search(r'python3 -I - "\$TMP/harness\.sql".*?\n(.*?)\nEOF\n', src, re.S)
    if not body or not gen:
        return ["step 6d's harness_extra_sql or its account SQL is missing"]
    q = subprocess.run(["bash", "-c", body.group(0) + 'harness_extra_sql "$1"', "-", prj], capture_output=True, text=True).stdout
    p = []
    migrations = sorted(f for f in os.listdir(os.path.join(ROOT, "packages", "control", "migrations")) if f.endswith(".sql"))
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "h.sql")
        # (the generator's own check wants a 20-character id; the class project's fixed id is used here as written)
        r = subprocess.run([sys.executable, "-I", "-", out, "prj_" + "a" * 20, "1000"], input=gen.group(1), text=True, capture_output=True)
        if r.returncode != 0:
            return [f"the harness SQL generator failed: {r.stderr[-200:]}"]
        account = open(out).read().replace("prj_" + "a" * 20, prj)
        def db(budget=30_000_000):
            c = sqlite3.connect(":memory:")
            for f in migrations:
                c.executescript(open(os.path.join(ROOT, "packages", "control", "migrations", f)).read())
            c.execute("INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES ('o', 'fixture', 'resold', 3000, 1, 0)")
            for x in (prj, "prj_other"):
                c.execute("INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, 'o', 'fixture', 1, 999999, ?, 1)", (x, budget))
            c.execute("INSERT INTO users (id, email, created_ms) VALUES ('usr_o', 'owner@example.com', 1)")
            return c
        def member(c, mid, project, role, status, amount, user="usr_h"):
            c.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES (?, ?, ?, 'harness@dev.invalid', ?, ?, 1)",
                      (mid, project, user if status != "invited" else None, role, status))
            if amount is not None:
                c.execute("INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, ?, 1)", ("alc_" + mid, project, mid, amount))
        def harness_user(c):
            c.execute("INSERT INTO users (id, email, created_ms) VALUES ('usr_h', 'harness@dev.invalid', 1)")
        cases = []
        for budget in (30_000_000, 0):
            c = db(budget); c.executescript(account); cases.append((f"fresh, budget {budget}", c, 0))
        c = db(); member(c, "mbr_i", prj, "manager", "invited", 20_000_000); cases.append(("an invitation it links", c, 0))
        c = db(); harness_user(c); member(c, "mbr_r", "prj_other", "owner", "removed", 0); c.executescript(account); cases.append(("a removed membership elsewhere", c, 0))
        c = db(); harness_user(c); member(c, "mbr_a", prj, "owner", "active", 20_000_000); member(c, "mbr_b", "prj_other", "owner", "active", 20_000_000)
        c.execute("INSERT INTO org_members (org_id, user_id, role) VALUES ('o', 'usr_h', 'owner')"); cases.append(("an earlier --owner bootstrap's account", c, 3))
        c = db(); harness_user(c); c.executescript(account); member(c, "mbr_b", "prj_other", "member", "active", 0); cases.append(("a member elsewhere too", c, 1))
        c = db(); harness_user(c); member(c, "mbr_a", prj, "member", "active", 3_000_001); cases.append(("a class member above $3.00", c, 1))
        c = db(); harness_user(c); c.execute("INSERT INTO org_members (org_id, user_id, role) VALUES ('o', 'usr_h', 'viewer')"); cases.append(("an organization viewer", c, 1))
        c = db(); harness_user(c); c.executescript(account)
        c.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_x', 'prj_other', 'usr_h', 'other@example.com', 'owner', 'active', 1)")
        cases.append(("a membership linked to the harness user under another address", c, 1))
        c = db(); harness_user(c); c.executescript(account)
        c.execute("INSERT INTO teams (id, project_id, name, created_ms) VALUES ('tm_x', ?, 'T', 1)", (prj,))
        c.execute("UPDATE members SET team_id = 'tm_x' WHERE email = 'harness@dev.invalid'")
        cases.append(("its class membership put in a team by an owner", c, 1))
        c = db(); harness_user(c)
        c.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_alt', ?, 'usr_h', 'alt@example.com', 'member', 'active', 1)", (prj,))
        c.execute("INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES ('alc_alt', ?, 'member', 'mbr_alt', 3000000, 1)", (prj,))
        cases.append(("a class membership linked to the harness user under another address (the bootstrap would add a second)", c, 1))
        # (the runbook's clean-up of such an account, run as written after another owner is made: the guard then reads 0,
        # and the bootstrap, run twice, leaves the harness one active plain class membership with $2.00 (the clean-up's $3.00 lowered), removed elsewhere,
        # with no organization role (Codex 7476970209 on #606, 2))
        rb = open(os.path.join(ROOT, "scripts", "DEV-DEPLOY-RUNBOOK.md")).read()
        cm = re.search(r"An account from before.*?```sql\n(.*?)```", rb, re.S)
        if not cm:
            p.append("the runbook's clean-up SQL for an earlier --owner account is missing")
        else:
            c = db(); harness_user(c); member(c, "mbr_a", prj, "owner", "active", 20_000_000); member(c, "mbr_b", "prj_other", "owner", "active", 20_000_000)
            c.execute("INSERT INTO org_members (org_id, user_id, role) VALUES ('o', 'usr_h', 'owner')")
            c.execute("INSERT INTO org_members (org_id, user_id, role) VALUES ('o', 'usr_o', 'owner')")
            for i, x in enumerate((prj, "prj_other")):
                c.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES (?, ?, 'usr_o', 'owner@example.com', 'owner', 'active', 1)", (f"mbr_o{i}", x))
            # (and a class membership linked to the harness user under another address: removed, so one class entry is left)
            c.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_alt', ?, 'usr_h', 'alt@example.com', 'member', 'active', 1)", (prj,))
            c.commit()
            c.executescript(textwrap.dedent(cm.group(1)))
            c.executescript(account); c.executescript(account)
            got = (c.execute(q).fetchone()[0],
                   list(c.execute("SELECT m.project_id, m.role, m.status, m.team_id, a.amount FROM members m LEFT JOIN allocations a ON a.holder_id = m.id WHERE m.email = 'harness@dev.invalid' ORDER BY m.project_id")),
                   c.execute("SELECT COUNT(*) FROM org_members WHERE user_id = 'usr_h'").fetchone()[0])
            want = (0, [(prj, "member", "active", None, 2_000_000), ("prj_other", "owner", "removed", None, 20_000_000)], 0)
            if c.execute("SELECT status FROM members WHERE id = 'mbr_alt'").fetchone() != ("removed",):
                p.append("the runbook's clean-up left a class membership under another address active")
            if got != want:
                p.append(f"the runbook's clean-up, then the bootstrap twice: {got}, wanted {want}")
            # (another project owner but no other organization owner, as Codex reproduced at 4f921ab: the organization keeps its
            # owner (the harness), and the guard still refuses, so the deploy never goes on over it)
            c3 = db(); harness_user(c3); member(c3, "mbr_a", prj, "owner", "active", 20_000_000)
            c3.execute("INSERT INTO org_members (org_id, user_id, role) VALUES ('o', 'usr_h', 'owner')")
            c3.execute("INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_o0', ?, 'usr_o', 'owner@example.com', 'owner', 'active', 1)", (prj,))
            c3.commit()
            c3.executescript(textwrap.dedent(cm.group(1)))
            owners = c3.execute("SELECT COUNT(*) FROM org_members WHERE org_id = 'o' AND role = 'owner'").fetchone()[0]
            if owners != 1 or c3.execute(q).fetchone()[0] == 0:
                p.append(f"the runbook's clean-up with no other organization owner: {owners} owner(s), guard {c3.execute(q).fetchone()[0]}; wanted the harness kept as its one owner and the guard refusing")
            c3.close()
            # (without another owner first, step 1 aborts: nothing half-done)
            c2 = db(); harness_user(c2); member(c2, "mbr_a", prj, "owner", "active", 20_000_000); c2.commit()
            try:
                c2.executescript(textwrap.dedent(cm.group(1)))
                p.append("the runbook's clean-up demoted the class project's last owner")
            except sqlite3.DatabaseError:
                pass
            c.close(); c2.close()
        for name, c, want in cases:
            got = c.execute(q).fetchone()[0]
            if got != want:
                p.append(f"harness_extra_sql, {name}: {got}, wanted {want}")
            c.close()
    return p

def harness_guard_problems(src):
    """Step 6d's guard and its put, run as written against a mock wrangler (the TESTS probe on #606): the put happens only
    when the count reads 0; a count above 0, or one that can't be read, stops the deploy before it. And the secret's
    shape check at its boundaries, in the C locale and in C.utf8."""
    p = []
    shape = re.search(r"^harness_secret_ok\(\) \{\n.*?^\}\n", src, re.S | re.M)
    extra = re.search(r"^harness_extra_sql\(\) \{\n.*?^\}\n", src, re.S | re.M)
    a, b = src.find("    HARNESS_EXTRA=$(wrangler"), src.find("    # (its account needs")
    if not shape or not extra or not (0 <= a < b):
        return ["step 6d's shape check, its guard or its put is missing"]
    env = {"PATH": os.environ["PATH"]}
    for loc in ("C", "C.UTF-8"):
        for value, want in [("A" * 42, False), ("A" * 43, True), ("Z_9-" * 32, True), ("A" * 129, False), ("\u00e9" * 43, False), ("A" * 42 + "=", False), ("A" * 42 + "\n", False)]:
            r = subprocess.run(["bash", "-c", shape.group(0) + 'HARNESS_SECRET=$1; harness_secret_ok', "-", value], env={**env, "LC_ALL": loc}, capture_output=True)
            if (r.returncode == 0) != want:
                p.append(f"the shape check, {loc}, {len(value)} characters: {'taken' if r.returncode == 0 else 'refused'}")
    common = ("set -uo pipefail\nDBNAME=fixture\nGEN=fixture.json\nDEV_PROJECT_ID=prj_dev00000000000000001\nHARNESS_SECRET=inert_fixture\n"
              "die() { echo REFUSED; exit 17; }\n"
              'wrangler() { if [ "$1" = d1 ]; then if [ "$MODE" = bad ]; then printf %s invalid; else printf \'[{"results":[{"n":%s}]}]\' "$MODE"; fi; '
              "else cat >/dev/null; echo PUT >&2; fi; }\n" + extra.group(0))
    for mode in ("0", "3", "bad"):
        r = subprocess.run(["bash", "-c", common + src[a:b]], env={**env, "MODE": mode}, capture_output=True, text=True)
        put = "PUT" in r.stderr
        if put != (mode == "0") or (r.returncode == 0) != (mode == "0"):
            p.append(f"the guard with the count {mode}: exit {r.returncode}, {'put' if put else 'not put'}")
    return p

def listing_problems(runbook):
    """The kill switch's listing of unfinished deploy runs, run as written in bash against a mock gh (Codex at 5868ba1 on
    #606): it ends with LISTED-OK only when every status query succeeded, with the paused run's id; a failed query
    anywhere means no LISTED-OK and a non-zero exit, so empty output never reads as nothing to cancel."""
    m = re.search(r"^\s*`((?:ok=1; )?for s in requested[^`]*)`$", runbook, re.M)
    if not m:
        return ["the kill switch's listing line is missing"]
    p = []
    with tempfile.TemporaryDirectory() as d:
        gh = os.path.join(d, "gh")
        # (the mock: a paused run waiting; FAIL names the one status whose query fails)
        open(gh, "w").write('#!/bin/sh\nwhile [ "$1" != --status ]; do shift; done\n'
                            '[ "$2" = "$FAIL" ] && { echo "query failed" >&2; exit 1; }\n'
                            '[ "$2" = waiting ] && echo 4242\nexit 0\n')
        os.chmod(gh, 0o755)
        for fail in ("", "requested", "waiting", "in_progress"):
            r = subprocess.run(["bash", "-c", m.group(1)], env={"PATH": d + os.pathsep + os.environ["PATH"], "FAIL": fail}, capture_output=True, text=True)
            lines = r.stdout.split()
            if not fail and (r.returncode != 0 or lines != ["4242", "LISTED-OK"]):
                p.append(f"every query ok: exit {r.returncode}, {lines}")
            if fail and (r.returncode == 0 or "LISTED-OK" in lines):
                p.append(f"the {fail} query failing: exit {r.returncode}, {lines}")
    return p

def harness_report_problems(src):
    """Step 6d's report after the account SQL, run as written against a mock wrangler (Codex at f6f4f30 on #606, 2): an
    active class membership reads as the account; one an owner removed (kept removed) reads NO class access."""
    a = src.find('    rm -f "$TMP/harness.sql"\n'); b = src.find("    fi\n  fi\nfi\n", a)
    if not (0 <= a < b):
        return ["step 6d's report after the account SQL is missing"]
    p = []
    common = ("set -uo pipefail\nDBNAME=fixture\nGEN=fixture.json\nTMP=/nonexistent\nDEV_PROJECT_ID=prj_dev00000000000000001\n"
              "die() { echo REFUSED; exit 17; }\n"
              'wrangler() { printf \'[{"results":[{"n":%s}]}]\' "$MODE"; }\n')
    for mode, want in (("1", "a member of prj_dev"), ("0", "NO class access")):
        r = subprocess.run(["bash", "-c", common + src[a:b]], env={"PATH": os.environ["PATH"], "MODE": mode}, capture_output=True, text=True)
        if r.returncode != 0 or want not in r.stdout or (mode == "0" and "a member of prj_dev" in r.stdout):
            p.append(f"the report with {mode} active class membership(s): exit {r.returncode}, {r.stdout.strip()!r}")
    return p

def stdin_handoff_problems(src):
    """Step 6d's put, run as written with a mock wrangler: wrangler gets exactly the fixture's bytes on stdin, and
    neither its arguments nor its environment hold them (Codex's later rounds on #606)."""
    fixture = "hArNeSsSeCrEt_" + "s" * 40  # (a well-formed test value)
    # (any line piping into the put, so a changed producer or an exported value is run through the mock, not just unmatched)
    m = re.search(r'^\s*([^\n]*\| *(?:[A-Z_]+="?[^ ]*"? )*wrangler secret put HARNESS_SECRET [^\n]*)$', src, re.M)
    if not m:
        return ["step 6d's put of HARNESS_SECRET on stdin is missing"]
    with tempfile.TemporaryDirectory() as d:
        got = os.path.join(d, "got")
        script = (f'die() {{ echo "$*" >&2; exit 1; }}\nGEN={d}/gen.json\nHARNESS_SECRET={fixture}\n'
                  f'wrangler() {{ cat > {got}; for a in "$@"; do case "$a" in *{fixture}*) echo ARG >> {got}.bad;; esac; done; '
                  f'env | grep -qF -- {fixture} && echo ENV >> {got}.bad; return 0; }}\n' + m.group(1) + "\n")
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env={"PATH": os.environ["PATH"]})
        p = []
        if r.returncode != 0 or not os.path.exists(got) or open(got, "rb").read() != fixture.encode():
            p.append("wrangler did not get exactly the fixture's bytes on stdin")
        if os.path.exists(got + ".bad"):
            p.append(f"the fixture reached wrangler's {open(got + '.bad').read().split()}")
        return p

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
    fails += [f"stdin handoff: {x}" for x in stdin_handoff_problems(src)]
    fails += [f"harness extra: {x}" for x in harness_extra_problems(src)]
    # (the Worker's harness sign-in takes the same class project the bootstrap gives the account)
    hp = re.search(r'export const HARNESS_PROJECT = "([^"]+)"', open(os.path.join(ROOT, "packages", "control", "src", "harness.ts")).read())
    dp = re.search(r"^DEV_PROJECT_ID=(\S+)$", src, re.M)
    if not hp or not dp or hp.group(1) != dp.group(1):
        fails.append("harness.ts HARNESS_PROJECT must equal dev-deploy.sh's DEV_PROJECT_ID")
    fails += [f"harness guard: {x}" for x in harness_guard_problems(src)]
    fails += [f"harness report: {x}" for x in harness_report_problems(src)]
    guard = '[ "$HARNESS_EXTRA" = 0 ] || die'
    if guard not in src or not harness_guard_problems(src.replace(guard, ": ||")):
        fails.append("harness guard mutant not refused: the refusal removed")
    # (the secret's shape is checked with its alphabet spelled out, in the C locale: no range, which another locale may
    # widen; and the check before the put, so a refused account never gets the route)
    checks = re.findall(r'^.*HARNESS_SECRET.*=~.*$', src, re.M)
    if not checks or any(re.search(r"[A-Za-z0-9]-[A-Za-z0-9]", c) for c in checks) or "local LC_ALL=C" not in src:
        fails.append("the harness secret's shape check must spell out its alphabet, in the C locale")
    six = src[src.find("step \"6d."):]
    if not (0 <= six.find("harness_extra_sql") < six.find("wrangler secret put HARNESS_SECRET")):
        fails.append("step 6d must check the harness address's memberships before it puts the secret")
    runbook = open(os.path.join(ROOT, "scripts", "DEV-DEPLOY-RUNBOOK.md")).read()
    fails += [f"mint line: {x}" for x in mint_line_problems(runbook)]
    mint = 'sys.exit(int(any([subprocess.run(["gh", "secret", "set", "HARNESS_SECRET", "--env", e, "-R", "sagemathinc/sagebrush-gpu"], input=v).returncode != 0 for e in ("dev", "dev-rehearsal")])))'
    # (and a short value, as a failed entropy pipe would give: refused before either update)
    if not mint_line_problems(runbook.replace("secrets.token_urlsafe(32)", "secrets.token_urlsafe(16)").replace('re.fullmatch(rb"[A-Za-z0-9_-]{43}", v) or sys.exit(1); ', "")):
        fails.append("mint line mutant not refused: a 22-character value published")
    for name, r2 in [("max of the codes (a signal reads as 0)", runbook.replace(mint, 'sys.exit(max(subprocess.run(["gh", "secret", "set", "HARNESS_SECRET", "--env", e, "-R", "sagemathinc/sagebrush-gpu"], input=v).returncode for e in ("dev", "dev-rehearsal")))')),
                     ("a short-circuit any", runbook.replace(mint, 'sys.exit(int(any(subprocess.run(["gh", "secret", "set", "HARNESS_SECRET", "--env", e, "-R", "sagemathinc/sagebrush-gpu"], input=v).returncode != 0 for e in ("dev", "dev-rehearsal"))))'))]:
        if r2 == runbook or not mint_line_problems(r2):
            fails.append(f"mint line mutant not refused: {name}")
    # (the kill switch's order: the environment's copy, then every unfinished deploy run, then the Worker's)
    ks = runbook[runbook.find("**Kill switch"):]
    order = [ks.find("gh secret delete HARNESS_SECRET --env dev"), ks.find("gh run cancel"), ks.find("wrangler secret delete HARNESS_SECRET")]
    fails += [f"kill switch listing: {x}" for x in listing_problems(runbook)]
    for name, r2 in [("a failed query not counted", runbook.replace(" --jq '.[].databaseId' || ok=0; done;", " --jq '.[].databaseId'; done;")),
                     ("the marker whatever happened", runbook.replace('[ "$ok" = 1 ] && echo LISTED-OK`', 'echo LISTED-OK`'))]:
        if r2 == runbook or not listing_problems(r2):
            fails.append(f"kill switch listing mutant not refused: {name}")
    # (the unfinished runs listed by status on GitHub's side, every unfinished status, past the default page)
    listing = ks[:ks.find("gh run cancel")]
    if not all(x in listing for x in ("--status", "--limit", "requested", "queued", "pending", "waiting", "in_progress")) or "select(.status" in listing:
        fails.append("the kill switch must list unfinished deploy runs by status on GitHub's side (every unfinished status, with --limit)")
    if -1 in order or order != sorted(order):
        fails.append("the runbook's kill switch must delete the environment's copy, cancel unfinished deploy runs, then delete the Worker's")
    put = 'printf %s "$HARNESS_SECRET" | wrangler secret put'
    for name, s2 in [("empty stdin", src.replace(put, 'printf %s "" | wrangler secret put')),
                     ("a trailing newline", src.replace(put, 'echo "$HARNESS_SECRET" | wrangler secret put')),
                     ("the value exported to wrangler", src.replace(put, 'printf %s "$HARNESS_SECRET" | HARNESS_SECRET="$HARNESS_SECRET" wrangler secret put'))]:
        if s2 == src or stdin_handoff_problems(s2) in ([], ["step 6d's put of HARNESS_SECRET on stdin is missing"]):
            fails.append(f"stdin handoff mutant not refused by the mock: {name}")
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
    for row in callback_rows():
        if len(row) == 3:
            fails.append(row[0]); continue
        name, loc, want, got = row
        if got != want:
            fails.append(f"callback check {name}: exit {got}, wanted {want}")
    om, omout = offmain_real_run()
    if om == "fail":
        fails.append(f"a real run off main didn't die at the main-only gate:\n{omout[-500:]}")
    sr = smoke_rows()
    for name, answers, want in sr:
        rc, out = smoke(answers)
        if rc != want:
            fails.append(f"smoke {name}: exit {rc}, wanted {want}\n{out[-400:]}")
    with tempfile.TemporaryDirectory() as t:
        fake = "fakeTOKENvalue_9f3c"
        secrets = os.path.join(t, "secrets"); os.mkdir(secrets)
        for f in ("workos", "runpod"):
            open(os.path.join(secrets, f), "w").write("unused\n")
        tokfile = os.path.join(t, "cf-token"); open(tokfile, "w").write(fake + "\n")
        none = os.path.join(t, "absent")
        HARNESS = "hArNeSsSeCrEt_" + "q" * 40  # (a well-formed test value; the rows check it never appears in any output)
        # (a file listing another client as dev, offered through the environment: never read, so that client is refused)
        envs = os.path.join(t, "workos-environments.json"); open(envs, "w").write('{"dev": "client_01OTHER", "prod": "client_01PROD"}')
        ci = {SECRET: fake, "DEV_WORKOS_CLIENT_ID": CLIENT, "DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": none}
        rows = [
            ("--ci: the saved token from the env, read-only R2 smoke", ["--ci"], ci, 0, ["saved DEV deploy token from CLOUDFLARE_GPU_DEV_TOKEN", "R2_SMOKE=read", "--ci writes none", "container launch: ", "the container-launch vars from scripts/dev-launch.json"]),
            ("--ci with --owner", ["--ci", "--owner", "Ada@Example.com"], ci, 0, ["ada@example.com"]),
            ("--ci --prebuilt: no install or build", ["--ci", "--prebuilt"], ci, 0, ["prebuilt: packages/ui/dist/web from the build job"]),
            ("--prebuilt without --ci", ["--prebuilt"], {"DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": secrets}, 2, ["--prebuilt is for --ci only"]),
            ("--ci: no token", ["--ci"], {**ci, SECRET: ""}, 1, ["CLOUDFLARE_GPU_DEV_TOKEN is unset"]),
            ("--ci: an API token too", ["--ci"], {**ci, "CLOUDFLARE_API_TOKEN": "x"}, 1, ["CLOUDFLARE_API_TOKEN must be unset"]),
            ("--ci: a bad client id", ["--ci"], {**ci, "DEV_WORKOS_CLIENT_ID": "client_x;id"}, 1, ["isn't a WorkOS client id"]),
            ("--ci with non-ASCII letters for the harness's secret, in a UTF-8 locale: refused before anything", ["--ci"], {**ci, "HARNESS_SECRET": "\u00e9" * 43, "LC_ALL": "C.UTF-8"}, 1, ["HARNESS_SECRET is malformed"]),
            ("--ci with the harness's secret: put on stdin, never shown", ["--ci"], {**ci, "HARNESS_SECRET": HARNESS}, 0, ["would check harness@dev.invalid holds nothing beyond its class membership", "put HARNESS_SECRET (on stdin, not shown)", "6d. the DEV rehearsal harness"]),
            ("--ci with a malformed harness secret: refused before anything, not shown", ["--ci"], {**ci, "HARNESS_SECRET": "bad-secret=="}, 1, ["HARNESS_SECRET is malformed"]),
            ("--ci --owner the harness's own address: refused", ["--ci", "--owner", "harness@dev.invalid"], ci, 2, ["reserved for the rehearsal harness"]),
            ("--ci: another WorkOS client, with a pin file naming it offered by the environment", ["--ci"], {**ci, "DEV_WORKOS_CLIENT_ID": "client_01OTHER", "WORKOS_ENVS_FILE": envs}, 1, ["isn't Sagebrush's DEV WorkOS client"]),
            ("--ci: another WorkOS environment's client", ["--ci"], {**ci, "DEV_WORKOS_CLIENT_ID": "client_01OTHER"}, 1, ["isn't Sagebrush's DEV WorkOS client"]),
            ("--ci: a bad owner", ["--ci", "--owner", "x';--@a.b"], ci, 2, ["not an email address"]),
            ("host: the saved token file, read-only R2 smoke", [], {"DEV_CF_TOKEN_FILE": tokfile, "DEV_SECRETS_DIR": secrets}, 0, [f"from {tokfile}", "R2_SMOKE=read"]),
            ("host: an environment token, the write round trip", [], {"CLOUDFLARE_API_TOKEN": "x", "DEV_CF_TOKEN_FILE": tokfile, "DEV_SECRETS_DIR": secrets}, 0, ["CLOUDFLARE_API_TOKEN from the environment", "R2_SMOKE=write"]),
            ("host: no token, the cf sign-in path, the write round trip", [], {"DEV_CF_TOKEN_FILE": none, "DEV_SECRETS_DIR": secrets}, 0, ["cf auth whoami", "R2_SMOKE=write"]),
        ]
        # (no child of the script ever sees HARNESS_SECRET in its environment: a git shim first on PATH notes, for every
        # git call the dry run makes, only whether the name or the fixture's value is in its environment, then runs the
        # real git; SEC's H1 on #606. It stores no environment value: an inert marker in the caller's environment must
        # never reach the file (Codex's later rounds on #606).)
        shim = os.path.join(t, "shim"); os.mkdir(shim); seen = os.path.join(t, "child-env")
        real_git = "/usr/bin/git" if os.path.exists("/usr/bin/git") else shutil.which("git")
        marker = "inert-ambient-marker-" + "7" * 12
        open(os.path.join(shim, "git"), "w").write(
            "#!/bin/sh\nv=clean\n"
            "if env | grep -q '^HARNESS_SECRET='; then v=named; fi\n"
            f"if env | grep -qF -- '{HARNESS}'; then v=value; fi\n"
            f"echo $v >> {seen}\nexec {real_git} \"$@\"\n")
        os.chmod(os.path.join(shim, "git"), 0o755)
        rc, out = dry(["--ci"], {**ci, "HARNESS_SECRET": HARNESS, "SBGPU_TEST_MARKER": marker, "PATH": shim + os.pathsep + os.environ["PATH"]})
        child = open(seen).read().split() if os.path.exists(seen) else []
        if not child:
            fails.append("the child-environment probe saw no git call")
        elif set(child) != {"clean"}:
            fails.append(f"HARNESS_SECRET reached a child process's environment ({sorted(set(child) - {'clean'})})")
        if os.path.exists(seen) and marker in open(seen).read():
            fails.append("the child-environment probe stored an ambient environment value")
        # (the probe itself is live: a child given the name, or the value under another name, is caught)
        for var, val, verdict in (("HARNESS_SECRET", "x" * 43, "named"), ("SOME_OTHER_NAME", HARNESS, "value")):
            r = subprocess.run([os.path.join(shim, "git"), "--version"], env={**os.environ, var: val}, capture_output=True)
            if r.returncode != 0 or open(seen).read().split()[-1] != verdict:
                fails.append(f"the child-environment probe missed {verdict}")
        # (run as bash -x: the script turns the trace off before anything expands the secret, so it never prints)
        envx = {k: v for k, v in os.environ.items() if k not in ("CLOUDFLARE_API_TOKEN", SECRET, "DEV_WORKOS_CLIENT_ID")}
        envx.update({**ci, "HARNESS_SECRET": HARNESS})
        rx = subprocess.run(["bash", "-x", os.path.join(ROOT, "scripts", "dev-deploy.sh"), "--dry-run", "--ci"], cwd=ROOT, env=envx, capture_output=True, text=True, timeout=120)
        if rx.returncode != 0 or HARNESS in rx.stdout + rx.stderr:
            fails.append(f"bash -x: exit {rx.returncode}, the harness secret printed {(rx.stdout + rx.stderr).count(HARNESS)} time(s)")
        for name, args, env, want_rc, want in rows:
            rc, out = dry(args, env)
            if HARNESS in out or "bad-secret==" in out:
                fails.append(f"dry run {name}: the harness secret's value appears in the output")
            if "malformed harness secret" in name and "deploy the Worker" in out:
                fails.append(f"dry run {name}: refused only after the deploy step began")
            if rc != want_rc:
                fails.append(f"dry run {name}: exit {rc}, wanted {want_rc}\n{out[-600:]}")
            for w in want:
                if w not in out:
                    fails.append(f"dry run {name}: missing {w!r}")
            if fake in out:
                fails.append(f"dry run {name}: the token's value was printed")
            if "--prebuilt" in args and "pnpm install" in out:
                fails.append(f"dry run {name}: --prebuilt still installs")
    # (DEV's launch vars come only from scripts/dev-launch.json, checked in the preflight, and the generator applies them;
    # no hard-coded launch value is left)
    pre = src.find('step "0. preflight"')
    lv = src.find('LAUNCH_VARS=$(python3 -I "$ROOT/scripts/dev-launch.py" "$PINS_FILE")')
    clean = src.find('"${cleangit[@]}" -C "$g/r" show "$HEAD_SHA:scripts/dev-launch.json" > "$PINS_FILE"')
    if not (0 <= pre < src.find("HEAD_SHA=$(git rev-parse HEAD)") < clean < lv < src.find('step "1. ')):
        fails.append("dev-deploy.sh must read the pins from the main check's fresh repository, then check them in its preflight (Codex on #402)")
    if 'dev-launch.py" "$ROOT/scripts/dev-launch.json"' in src or 'LAUNCH_VARS=$(git show' in src:
        fails.append("dev-deploy.sh must never read the working tree's or the local repository's pin file for a real run")
    if src.count("LAUNCH_VARS=") != 1:
        fails.append("LAUNCH_VARS is set once, from the checker, and never replaced before the generator (Codex's backlog on #402)")
    if 'git --no-replace-objects show "$HEAD_SHA:scripts/dev-launch.json" > "$PINS_FILE"' not in src:
        fails.append("a dry run's local read has replace objects off")
    if '"$R2_BUCKET" "$LAUNCH_VARS" "$PAIR_AUD" <<\'EOF\' || return 1' not in src:
        fails.append("a failed generator makes gen_config fail (never a stale config deployed; Codex on #402)")
    if '"$R2_BUCKET" "$LAUNCH_VARS" "$PAIR_AUD" <<\'EOF\'' not in src:
        fails.append("the generator must be passed the launch vars")
    # (P1': the pair attestations' aud is DEV's fleet service origin, exactly, as a var; the pair key is its own, under its
    # own kid, never the agent key, with only its public half printed; --ci reports it but never requires it)
    if "\nPAIR_AUD=https://dev.sagebrush.space " not in src or '"PAIR_ATTESTATION_AUD": pair_aud,' not in src:
        fails.append("PAIR_ATTESTATION_AUD is DEV's fleet service origin, set as a var")
    if 'pkid = "dev-pair-" + time.strftime' not in src or 'assert pjwk["x"] != json.loads(put.get("AGENT_SIGNING_JWK", "{}")).get("x")' not in src:
        fails.append("the pair key is generated as its own key under its own kid")
    if 'print("  pair-attestation public keys (for the fleet service\'s pins):", json.dumps(pub))' not in src or 'pub = {pkid: {"kty": "OKP", "crv": "Ed25519", "x": pjwk["x"]}}' not in src:
        fails.append("only the pair key's public half is printed")
    if '"$NAMES $PAIR_NAMES")' not in src or 'NAMES="WORKOS_API_KEY' not in src or "PAIR_ATTESTATION" in src[src.find('NAMES="WORKOS_API_KEY'):src.find("\n", src.find('NAMES="WORKOS_API_KEY'))]:
        fails.append("a host deploy requires the pair key; --ci doesn't")
    if src.count('[ "$GEN_WRITTEN" = 0 ] || rm -f "$GEN"') != 2 or 'GEN_WRITTEN=1' not in src:
        fails.append("only a run that wrote the generated config removes it")
    gi = src.find('python3 -I - "$CONTROL/wrangler.json" "$GEN" "$DB_ID"')
    if not (0 <= gi < src.find("\nEOF\n", gi) < src.find("GEN_WRITTEN=1", gi)):
        fails.append("GEN_WRITTEN is set only after the generator has written the config")
    if 'c["vars"].update(launch)' not in src or '"SBGPU_CONTAINER_LAUNCH": "off"' in src:
        fails.append("the generator must take the launch vars from dev-launch.py, with no hard-coded launch value")
    # (the env token leaves the environment before any child runs: right after the arguments are read)
    if src.find(f"unset {SECRET}") < 0 or src.find(f"unset {SECRET}") > src.find("ROOT=$(git"):
        fails.append(f"dev-deploy.sh must unset {SECRET} before running anything")
    # (the harness account's SQL, run for real; and a different amount is caught)
    fails += harness_bootstrap_problems(src)
    if not harness_bootstrap_problems(src.replace("alloc = 2_000_000", "alloc = 1_000_000")):
        fails.append("a harness allocation other than $2.00 isn't caught")
    # (the lowering of an earlier deploy's active allocation: each weakening is caught)
    import sqlite3
    lower = """UPDATE allocations SET amount = {alloc}, updated_ms = {now} WHERE project_id = {q(prj)} AND holder_kind = 'member' AND amount > {alloc}
  AND holder_id IN (SELECT id FROM members WHERE project_id = {q(prj)} AND email = {q(email)} AND status = 'active');
"""
    if src.count(lower) != 1:
        fails.append("step 6d's SQL must lower the harness's active class allocation to $2.00, exactly once")
    for what, new in [
        ("the lowering removed", ""),
        ("the lowering without amount > {alloc} (it would raise amounts too)", lower.replace(" AND amount > {alloc}\n", "\n")),
        ("the lowering on the invited row, not the active one", lower.replace("status = 'active');", "status = 'invited');")),
        ("the lowering in any project", lower.replace("WHERE project_id = {q(prj)} AND holder_kind", "WHERE holder_kind").replace("WHERE project_id = {q(prj)} AND email", "WHERE email")),
        ("the lowering for any address", lower.replace(" AND email = {q(email)} AND status = 'active'", " AND status = 'active'")),
        ("the lowering skipped where 0023's triggers would refuse it (a workaround, not a loud failure)",
         lower.replace("status = 'active');", "status = 'active')\n  AND NOT EXISTS (SELECT 1 FROM machines WHERE allocation_id = allocations.id)\n"
                       "  AND (SELECT COALESCE(SUM(total), 0) FROM ledger_entries WHERE allocation_id = allocations.id) <= {alloc};")),
    ]:
        mutated = src.replace(lower, new)
        try:
            caught = bool(harness_bootstrap_problems(mutated))
        except sqlite3.DatabaseError:
            caught = True  # (the mutated SQL aborts a fixture the real SQL passes: refused too)
        if mutated == src or new == lower or not caught:
            fails.append(f"harness bootstrap mutant not refused: {what}")
    # (the raise of an earlier, smaller active allocation: each weakening is caught)
    rais = """UPDATE allocations SET amount = {alloc}, updated_ms = {now} WHERE project_id = {q(prj)} AND holder_kind = 'member' AND amount < {alloc}
  AND holder_id IN (SELECT id FROM members WHERE project_id = {q(prj)} AND email = {q(email)} AND status = 'active')
  AND (SELECT COALESCE(SUM(amount), 0) FROM allocations WHERE project_id = {q(prj)}) - amount + {alloc} <= (SELECT budget FROM projects WHERE id = {q(prj)});
"""
    if src.count(rais) != 1:
        fails.append("step 6d's SQL must raise the harness's smaller active class allocation to $2.00 within the budget, exactly once")
    for what, new in [
        ("the raise removed", ""),
        ("the raise without the budget's room", rais.replace("\n  AND (SELECT COALESCE(SUM(amount), 0) FROM allocations WHERE project_id = {q(prj)}) - amount + {alloc} <= (SELECT budget FROM projects WHERE id = {q(prj)});", ";")),
        ("the raise for any address", rais.replace(" AND email = {q(email)} AND status = 'active'", " AND status = 'active'")),
        ("the raise refused at exact room", rais.replace(" + {alloc} <= (SELECT budget", " + {alloc} < (SELECT budget")),
    ]:
        mutated = src.replace(rais, new)
        try:
            caught = bool(harness_bootstrap_problems(mutated))
        except sqlite3.DatabaseError:
            caught = True
        if mutated == src or new == rais or not caught:
            fails.append(f"harness bootstrap mutant not refused: {what}")
    for f in fails:
        print("FAIL", f)
    print(f"test-dev-deploy: {'FAIL' if fails else 'ok'} ({len(mutants(text))} workflow mutants, {len(wm)} wrangler-pin mutants, {len(bm)} bundle mutants, {len(sr)} smoke rows, {len(rows)} dry-run rows, off-main real run: {om})")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
