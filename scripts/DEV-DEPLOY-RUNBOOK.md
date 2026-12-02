# DEV deploy runbook (sagebrush-gpu, E2E-Dec12)

These are only the steps a person must do. Everything else is in `scripts/dev-deploy.sh`, which is idempotent: re-running it changes nothing that's already in place and never rotates a key. **Expected total: about 30–40 minutes**, most of it waiting on deploy output.

Run everything in this project's terminal, from a clean sagebrush-gpu checkout that contains this script (the PR branch `gpu2/dev-deploy` until it merges, then `main`). For example: `cd /home/user/sagebrush-gpu-wt/gpu2-deploy`. The script deploys the commit that's checked out and prints its sha. It must contain the pinned migrations commit fb8c567 (main after #166). Logs from the migration step go to `~/sagebrush-gpu-deploy-logs`.

## 1. Look before doing (2 min)

```
scripts/dev-deploy.sh --dry-run
```

It prints every step it would take, and changes nothing. Secrets are shown as names only, never values.

## 2. Cloudflare sign-in (3 min): the one manual step

Use an **API token**. A browser `wrangler login` isn't enough: the migration step runs the SEC-reviewed, pinned Cloudflare CLI (gpu-d1 r8), which authenticates only from `CLOUDFLARE_API_TOKEN`.

- Create it at dash.cloudflare.com → My Profile → API Tokens → Create Custom Token, with exactly these permissions:
  - Account / Workers Scripts: Edit
  - Account / D1: Edit
  - Account / Workers R2 Storage: Edit
  - Account / Account Settings: Read
  - Zone (`sagebrush.space` only) / Workers Routes: Edit
  - Zone (`sagebrush.space` only) / DNS: Edit
  - User / User Details: Read

- Paste it when the script asks: `paste the Cloudflare API token (input hidden)`. It's never echoed, saved to disk or put on a command line. Or set it beforehand, with `read -rs CLOUDFLARE_API_TOKEN; export CLOUDFLARE_API_TOKEN`.
- If the token sees more than one account, also `export CLOUDFLARE_ACCOUNT_ID=<the account that owns sagebrush.space>`.

## 3. WorkOS DEV redirect (2 min): skip if already present

WorkOS dashboard → the **DEV (staging)** environment → **Redirects** → add the redirect URI:

```
https://gpu-dev.sagebrush.space/v1/auth/callback
```

The script can't do this through the API. Without it, sign-in fails at the callback (smoke check 5).

## 4. Deploy (20–30 min, mostly waiting)

```
scripts/dev-deploy.sh
```

In order, it:
1. verifies the token and picks the account;
2. creates the D1 database `sbgpu-control` if it's missing;
3. applies the reviewed, pinned migrations: gpu-d1 r8 (SEC-carried), from a sha-checked copy, list first, then apply;
4. builds the UI (`packages/ui` → `dist/web`);
5. deploys the Worker, with a generated config:
   - the database id;
   - the DEV vars: the WorkOS issuer and key set from the discovery document;
   - the existing DEV R2 bucket bound (`R2_BUCKET`, else the one `sagebrush-gpu-dev*` bucket);
   - the custom domain `gpu-dev.sagebrush.space`, whose DNS record Cloudflare creates;
6. sets only the Worker secrets that aren't set yet. They're read from the project secrets or generated locally, never printed, and never rotated on a re-run;
7. runs the smoke check.

If the deploy fails on the custom domain, the script prints what to fix: a leftover `gpu-dev` DNS record, or the token's Zone permissions. Fix it and re-run.

## 5. Read the smoke result (1 min)

The script ends with five lines and a verdict:

```
PASS  ui: ...
PASS  api: /v1/me is 401 JSON signed out
PASS  d1: sbgpu-control reachable and migrated
PASS  r2: <bucket> put/get round trip
PASS  sign-in: /v1/auth/start redirects to WorkOS with our client id and callback
SMOKE PASS
```

On any FAIL, send the whole output to gpu4. It contains no secrets. You can re-run the check alone:

```
R2_BUCKET=<bucket> scripts/dev-smoke.sh https://gpu-dev.sagebrush.space
```

## What this deploy does NOT turn on yet

- **Container launches** (`SBGPU_CONTAINER_LAUNCH` is off): they need the GPU image (#112) and a hosted agent tarball first. They're turned on for the first paid smoke run, about Dec 4.
- **Stripe:** not needed for the E2E, so no secrets are set.
- **Save and restore:** the R2 credential mint lands about Dec 5.
