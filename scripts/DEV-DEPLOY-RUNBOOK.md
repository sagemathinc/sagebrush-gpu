# DEV deploy runbook (sagebrush-gpu, E2E-Dec12)

These are only the steps a person must do. Everything else is in `scripts/dev-deploy.sh`, which is idempotent: re-running it changes nothing that's already in place and never rotates a key. **Expected total: about 30–40 minutes**, most of it waiting on deploy output.

Run everything in this project's terminal, from the sagebrush-gpu checkout gpu4 names in the hand-off message.

## 1. Look before doing (2 min)

```
scripts/dev-deploy.sh --dry-run
```

It prints every step it would take, and changes nothing. Secrets are shown as names only, never values.

## 2. Cloudflare sign-in (3 min): the one manual step

Pick ONE of these.

- **a. Browser login (simplest).**
  ```
  npx wrangler login
  ```
  Click **Allow** in the browser, signed in to the Cloudflare account that owns the `sagebrush.space` zone. Then check:
  ```
  npx wrangler whoami
  ```
  It should list that account.
- **b. An API token.** Create it at dash.cloudflare.com → My Profile → API Tokens → Create Custom Token, with exactly these permissions:
  - Account / Workers Scripts: Edit
  - Account / D1: Edit
  - Account / Workers R2 Storage: Edit
  - Account / Account Settings: Read
  - Zone (`sagebrush.space` only) / Workers Routes: Edit
  - Zone (`sagebrush.space` only) / DNS: Edit
  - User / User Details: Read

  Then, in the terminal (the token isn't echoed, and isn't saved to disk):
  ```
  read -rs CLOUDFLARE_API_TOKEN; export CLOUDFLARE_API_TOKEN
  ```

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
1. creates the D1 database `sbgpu-control` if it's missing;
2. applies the reviewed, pinned migrations (gpu-d1 r8: a list first, then apply);
3. sets the Worker secrets (read from the project secrets or generated locally, never printed);
4. binds the DEV R2 bucket;
5. routes `gpu-dev.sagebrush.space`;
6. builds the UI and deploys the pinned revision;
7. runs the smoke check.

If it prints a DNS record it couldn't create, add it in Cloudflare → `sagebrush.space` → DNS → Add record, exactly as printed, and re-run the script.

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
