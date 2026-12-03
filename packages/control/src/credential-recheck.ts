// The scheduled re-check of each organization's own provider keys (BYO): a key checked at set time may be revoked or
// limited at the provider later. Each run checks the keys checked longest ago, at most RECHECK_BATCH, each at most
// every RECHECK_EVERY_MS, with the same check the set route uses (provider-check.ts), and records a definite answer
// on that exact key (recordCheck: its id and version as read, so an older check never marks a newer key).
// - A key the provider refuses turns rejected or revoked, which stops NEW launches on it (admission takes only 'ok');
//   the pods it already made keep their key (container.ts opens a launch's pinned key whatever its status).
// - A key the provider takes again turns ok: an organization that fixed its key at the provider recovers without
//   setting it again.
// - An answer that isn't definite (the provider unreachable, a check that throws) records nothing: a provider's
//   outage never pauses every organization's launches. Staff are alerted.
// - The key is opened for the check only, exactly the row read (pinned), never logged; nothing else is called.

import type { ProviderId } from "@sbgpu/api";
import type { Db } from "./db.ts";
import { recordCheck, type CredentialCheck } from "./credential-routes.ts";
import { openCredential, type CredentialSecrets } from "./credentials.ts";

/** How often each key is checked again, at most. */
export const RECHECK_EVERY_MS = 6 * 3_600_000;
/** Keys one run checks, at most (the rest wait for the next run, oldest checked first). */
export const RECHECK_BATCH = 20;

export interface RecheckEnv {
  db: Db;
  now: number;
  credentialCheck: CredentialCheck;
  credentialSecrets: CredentialSecrets;
  alert?: ((line: string) => void) | undefined;
}

/** One run: how many keys got a definite answer recorded. */
export async function runCredentialRecheck(env: RecheckEnv): Promise<number> {
  const { db, now, credentialCheck: c } = env;
  if (c.providers.length === 0) return 0;
  const due = await db.all<{ org_id: string; provider: ProviderId; id: string; version: number }>(
    `SELECT org_id, provider, id, version FROM provider_credentials
     WHERE provider IN (${c.providers.map(() => "?").join(", ")}) AND (last_checked_ms IS NULL OR last_checked_ms <= ?)
     ORDER BY COALESCE(last_checked_ms, 0), id LIMIT ?`,
    [...c.providers, now - RECHECK_EVERY_MS, RECHECK_BATCH],
  );
  let recorded = 0;
  for (const k of due) {
    const opened = await openCredential(db, env.credentialSecrets, k.org_id, k.provider, now, { anyStatus: true, pinned: { id: k.id, version: k.version } });
    if (!opened.ok) {
      // (no-credential or mismatch: the key changed since the read, and its own set or replace checked it)
      if (opened.reason === "unavailable" || opened.reason === "unopenable") env.alert?.(`control: alert: organization ${k.org_id}'s ${k.provider} key can't be opened for its re-check (${opened.reason})`);
      continue;
    }
    let status: "ok" | "rejected" | "revoked" | "error";
    try {
      status = await c.check(k.provider, opened.key);
    } catch {
      status = "error";
    }
    if (status === "error") {
      env.alert?.(`control: alert: organization ${k.org_id}'s ${k.provider} key couldn't be re-checked (the provider didn't answer); its status is kept`);
      continue;
    }
    if (await recordCheck(db, { orgId: k.org_id, provider: k.provider, id: k.id, version: k.version }, status, now)) recorded++;
  }
  return recorded;
}
