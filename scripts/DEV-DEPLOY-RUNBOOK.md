# DEV deploy runbook (sagebrush-gpu, E2E-Dec12)

Four steps. Everything else is in `scripts/dev-deploy.sh`, which is idempotent and never prints a secret.

**Agents deploying DEV:** when the saved DEV deploy token exists at `/run/secrets/cocalc/cloudflare-gpu-dev` (one line, the token only), `scripts/dev-deploy.sh` uses it, and no one signs in: skip steps 1 and 4 below. The token's permissions: account-scoped Workers Scripts Edit, D1 Edit, Account Settings Read and Workers R2 Storage **Read** (the deploy reads the existing DEV bucket's info; with this token the smoke checks the bucket is reachable and reports its R2 write round trip as SKIP, which still runs on the cf-login path); zone sagebrush.space Workers Routes Edit; no DNS Edit (the custom domain already exists); expiry 400 days or less. If wrangler ever needs more, the run fails closed at that step. Create it with an expiry of **400 days or less** (about a year) (the script refuses a token with no expiry or a later one; the cap returns to 30 days when DEV and PROD get separate accounts, #225) and, ideally, Client IP Address Filtering pinned to the deploying host's egress address, so a copied token is useless elsewhere. The script never prints it, keeps it out of the UI install and build, and doesn't delete it.

**Automatic DEV deploys (GitHub):** `.github/workflows/dev-deploy.yml` deploys DEV on every push to main (so after every merge), and on demand: Actions -> dev-deploy -> Run workflow, from main, with an optional owner email that sets up the DEV test orgs (step 6c; first run only). It runs `scripts/dev-deploy.sh --ci` and then a signed-out smoke (`scripts/dev-smoke.sh --public`).
- The token is the **"dev" environment's** secret `CLOUDFLARE_GPU_DEV_TOKEN`, with the same permissions and expiry rule as the saved token above. The environment lets only main deploy, so no branch's copy of the workflow can read it.
- `--ci` never writes the Worker's secrets or WorkOS's redirect, with one exception: `HARNESS_SECRET`, which step 6d puts on stdin when the workflow passes it (the harness section below). A deploy from the host sets the rest once; `--ci` fails if any is missing.
- A failure fails the run visibly. The merging agent reads the run's log and reports.
- **Setup, once (William): one paste.** Open https://github.com/sagemathinc/sagebrush-gpu/settings/environments/29382244212/edit, then Environment secrets -> Add environment secret. Name it `CLOUDFLARE_GPU_DEV_TOKEN` and paste the token. **Never add it as a repository secret:** every branch could read that.
- **Check after the paste:** `gh secret list -R sagemathinc/sagebrush-gpu` must NOT list `CLOUDFLARE_GPU_DEV_TOKEN`, and `gh secret list -R sagemathinc/sagebrush-gpu --env dev` must.

1. **Sign in to Cloudflare** (a browser window opens; click Allow, signed in to the account that owns `sagebrush.space`):
   ```
   cf auth login
   ```
2. **Run the deploy** (about 20–30 minutes, mostly waiting):
   ```
   scripts/dev-deploy.sh
   ```
   To see what it would do without deploying anything, run `scripts/dev-deploy.sh --dry-run` first (it only fetches main into a throwaway temporary repository).
   **First time only:** add `--owner <the email you sign in to Sagebrush with>`. That makes you the owner of two DEV orgs, each with a class project: "DEV test org" (on our RunPod account) and "DEV BYO org" (bring your own key: set its RunPod key under the org's provider keys before a machine can start there). It's safe to repeat with the same email, and repeating it after an earlier run adds the BYO org. A different email is refused before anything is written; changing the owner is an operator's job. Then sign in again on https://gpu-dev.sagebrush.space.
3. **Read the last 5 lines.** Each is PASS or FAIL, then `SMOKE PASS` or `SMOKE FAIL`. On any FAIL, send the whole output to gpu4 or gpu2; it contains no secrets (with `--owner` it does show your email, so don't paste it anywhere public).
4. **Sign out:**
   ```
   cf auth logout
   ```

If the script stops with "run: cf auth login", do step 1 and run it again.

The script makes its own short-lived Cloudflare token. If the sign-in can't delete it at the end, the script says so with the time it expires by itself (90 minutes after the start); nothing to do.

## The DEV rehearsal harness (its sign-in and account)

- **What it is:** `POST https://gpu-dev.sagebrush.space/v1/auth/harness` signs in the one test account `harness@dev.invalid` for an hour (control's harness.ts; DEV only, the Worker refuses it anywhere else). Its secret `HARNESS_SECRET` lives in the GitHub environments `dev` (the deploy, which puts it as the Worker secret on stdin) and `dev-rehearsal` (the rehearsal workflow). Both are main only, and the secret is minted there once, never seen by anyone.
- **Rotate (and the first mint):** from an empty directory, one isolated Python process mints the value itself (32 random bytes, 43 base64url characters, checked before any update), sets it in both environments, and neither prints nor stores it; it fails if either update fails. Then push to main (the deploy puts the new one):
  `cd "$(mktemp -d)" && python3 -I -c 'import re, secrets, subprocess, sys; v = secrets.token_urlsafe(32).encode(); re.fullmatch(rb"[A-Za-z0-9_-]{43}", v) or sys.exit(1); sys.exit(int(any([subprocess.run(["gh", "secret", "set", "HARNESS_SECRET", "--env", e, "-R", "sagemathinc/sagebrush-gpu"], input=v).returncode != 0 for e in ("dev", "dev-rehearsal")])))'`
  The value exists only in that one process's memory and on `gh`'s stdin; no pipeline feeds it, so nothing upstream can fail into a short value. Both updates always run, and any that doesn't exit 0 (an error, or killed by a signal) makes the line exit 1. On a non-zero exit, rerun the whole line (a fresh value into both); never set one environment alone. Afterwards `gh secret list --env dev` and `--env dev-rehearsal` show the same fresh update time.
- **Kill switch, in this order** (a deploy that started earlier already holds the value, and its step 6d would put it back):
  1. Delete `HARNESS_SECRET` from the `dev` environment, so no new deploy gets it: `gh secret delete HARNESS_SECRET --env dev -R sagemathinc/sagebrush-gpu`.
  2. Cancel every dev-deploy run that isn't finished, and wait until none is left. List them by status on GitHub's side (a client-side filter sees only the newest page of runs, and can miss a paused one behind newer finished ones):
     `ok=1; for s in requested queued pending waiting in_progress; do gh run list -R sagemathinc/sagebrush-gpu --workflow dev-deploy.yml --status "$s" --limit 1000 --json databaseId --jq '.[].databaseId' || ok=0; done; [ "$ok" = 1 ] && echo LISTED-OK`
     It prints `LISTED-OK` last only if every status query succeeded; without it the listing failed, and empty output means nothing. Then `gh run cancel <id> -R sagemathinc/sagebrush-gpu` for each id, and repeat the listing until it prints `LISTED-OK` and no id. Go on to step 3 only then.
  3. Only then delete it from the Worker, with the deploy's own pinned wrangler (installed with its lockfile's integrity, no install scripts) and the DEV token: `npm ci --ignore-scripts --prefix scripts/wrangler && scripts/wrangler/node_modules/.bin/wrangler secret delete HARNESS_SECRET --name sbgpu-control`.

  The route is then off, and stays off until a fresh mint (Rotate, above) and a deploy put it back on purpose. The Worker keeps running. New sign-ins stop at once, but sessions already issued work until their TTL (at most an hour). For an immediate cut, also end them in DEV's D1: `DELETE FROM sessions WHERE kind = 'harness'`.
- **An account from before `--owner` refused the address:** step 6d refuses to put the secret while `harness@dev.invalid` holds any organization role, or any active membership other than a member of the class project with at most $3.00. Clean it up by hand in DEV's D1. First make another account the active owner of every project the harness owns (a project keeps one owner, so step 1 aborts otherwise), and an owner (`org_members` role `owner`) of every organization it owns (step 3 keeps the harness's owner row of an organization with no other owner, and the deploy keeps refusing until there is one). Then run this, as written, with `wrangler d1 execute <DEV db> --remote --file <it>`: it keeps the harness's class membership as a plain member (the bootstrap leaves a removed member removed, so removing it there would leave the harness with no class access), and removes everything else:
  ```sql
  -- 1. The class project: a plain member with no team, at most $3.00 (lowering is refused if it has spent more: then lower it by hand to what it spent, at most)
  UPDATE members SET role = 'member', team_id = NULL WHERE project_id = 'prj_dev00000000000000001' AND email = 'harness@dev.invalid' AND status = 'active';
  UPDATE allocations SET amount = 3000000 WHERE project_id = 'prj_dev00000000000000001' AND holder_kind = 'member' AND amount > 3000000
    AND holder_id IN (SELECT id FROM members WHERE project_id = 'prj_dev00000000000000001' AND email = 'harness@dev.invalid');
  -- 2. Everything else: removed (by its address, or linked to its user under another; in the class project, one under another address)
  UPDATE members SET status = 'removed' WHERE status = 'active' AND (project_id <> 'prj_dev00000000000000001' OR email <> 'harness@dev.invalid')
    AND (email = 'harness@dev.invalid' OR user_id IN (SELECT id FROM users WHERE email = 'harness@dev.invalid'));
  -- 3. No organization role (an owner row only where another owner remains: an organization is never left without one)
  DELETE FROM org_members WHERE user_id IN (SELECT id FROM users WHERE email = 'harness@dev.invalid')
    AND (role <> 'owner' OR EXISTS (SELECT 1 FROM org_members o WHERE o.org_id = org_members.org_id AND o.role = 'owner' AND o.user_id <> org_members.user_id));
  ```
  Then rerun the deploy; step 6d checks again before it puts the secret.
- **A class membership an owner changed:** in a team, the deploy refuses as above (step 1 of the clean-up clears it). Removed, the deploy keeps it removed and says `NO class access`; to bring the harness back, set that membership `status = 'active'` (no team, at most $3.00) and rerun.
- **Audit:** every attempt is a `harness_signins` row (time, run id, result: ok, refused, limited): `SELECT * FROM harness_signins ORDER BY id DESC LIMIT 20`.
