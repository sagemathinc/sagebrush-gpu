# DEV deploy runbook (sagebrush-gpu, E2E-Dec12)

Four steps. Everything else is in `scripts/dev-deploy.sh`, which is idempotent and never prints a secret.

1. **Sign in to Cloudflare** (a browser window opens; click Allow, signed in to the account that owns `sagebrush.space`):
   ```
   cf auth login
   ```
2. **Run the deploy** (about 20–30 minutes, mostly waiting):
   ```
   scripts/dev-deploy.sh
   ```
   To see what it would do without changing anything, run `scripts/dev-deploy.sh --dry-run` first.
   **First time only:** add `--owner <the email you sign in to Sagebrush with>`. That makes you the owner of a DEV test org with a class project (safe to repeat with the same email; a different email is refused before anything is written, and changing the owner is an operator's job). Then sign in again on https://gpu-dev.sagebrush.space.
3. **Read the last 5 lines.** Each is PASS or FAIL, then `SMOKE PASS` or `SMOKE FAIL`. On any FAIL, send the whole output to gpu4 or gpu2; it contains no secrets (with `--owner` it does show your email, so don't paste it anywhere public).
4. **Sign out:**
   ```
   cf auth logout
   ```

If the script stops with "run: cf auth login", do step 1 and run it again.

The script makes its own short-lived Cloudflare token. If the sign-in can't delete it at the end, the script says so with the time it expires by itself (90 minutes after the start); nothing to do.
