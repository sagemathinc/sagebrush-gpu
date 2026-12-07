# Control's first PROD deploy: the settings outside this repo

Control has never been deployed to PROD. The D1 migrations have their own checklist (`packages/control/migrations/PROD-CHECKLIST.md`). This file lists what PROD needs outside the repo and the Worker, each checked before the first PROD deploy.

## WorkOS (production environment)

The application whose client id PROD's `WORKOS_CLIENT_ID` names, in WorkOS's **production** environment:

- **Redirect URIs:** `https://gpu.sagebrush.space/v1/auth/callback`. Without it, sign-in fails.
- **The same WorkOS environment as Sagebrush (sagebrush.space):** PROD's `WORKOS_CLIENT_ID` must be the `prod` client id in `scripts/workos-environments.json` (Sagebrush's, `client_01M7CB1F60PV06FS8WW13AQ1BK`, read from sagebrush.space's sign-in link on Dec 7, 2026). A pair attestation names the member by WorkOS `sub`, which is per environment, so another environment would name another person and the verified pairing flow would fail. Check it from the 302 of `GET https://gpu.sagebrush.space/v1/auth/start`, as below, against sagebrush.space's own sign-in link.
- **Sign-out URIs:** `https://gpu.sagebrush.space/`, exactly, with the trailing slash. WorkOS honours the `return_to` that sign-out sends (`appOrigin + "/"`) only when it matches one of that application's Sign-out URIs. Otherwise sign-out lands on WorkOS's error page (`app-homepage-url-not-found`), as gpu-dev did until its own entry was added on Dec 3, 2026.

To check which application a deploy uses, read the `client_id` from the 302 that `GET https://gpu.sagebrush.space/v1/auth/start` returns. Its discovery document's issuer (`https://api.workos.com/user_management/<client>/.well-known/openid-configuration`) names that environment's default application.

To verify after the deploy, sign in on gpu.sagebrush.space, then sign out. You should land on `https://gpu.sagebrush.space/`.

For reference, DEV (gpu-dev.sagebrush.space) uses the Staging environment's default application, `client_01M7CB1DZV2VJEV3A8PBP62ZVN`, with both entries for `https://gpu-dev.sagebrush.space`.
