// The scheduled re-check of each organization's own provider keys (BYO): a key checked at set time may be revoked or
// limited at the provider later. Each run checks at most RECHECK_BATCH of the due keys (each at most every
// RECHECK_EVERY_MS), with the same check the set route uses (provider-check.ts), and records a definite answer on that
// exact key (recordCheck: its id and version as read, so an older check never marks a newer key, and an answer older
// than the one recorded never replaces it).
// - A key the provider refuses turns rejected or revoked, which stops NEW launches on it (admission takes only 'ok');
//   the pods it already made keep their key (container.ts opens a launch's pinned key whatever its status).
// - A key the provider takes again turns ok: an organization that fixed its key at the provider recovers without
//   setting it again.
// - An answer that isn't definite (the provider unreachable or slow, a check that throws) leaves the key's status as
//   it is: a provider's outage never pauses every organization's launches. Only the attempt is recorded (a check
//   event with status 'error'), and staff are alerted, one line a run.
// - Fair turns: the due keys are taken least recently attempted first (a check event, of any answer), and a key
//   attempted within RECHECK_RETRY_MS waits; so keys that never answer, or a run cut short by its budget, can't
//   hold the batch: every due key gets its turn.
// - Bounded: each check at most RECHECK_CALL_DEADLINE_MS, no check begun past RECHECK_BUDGET_MS. The Worker runs it
//   after the cleanup jobs (worker.ts), so slow checks never take their time.
// - No credential store (its secrets unset): nothing is read or checked.
// - The key is opened for the check only, exactly the row read (pinned), never logged; nothing else is called.

import type { ProviderId } from "@sbgpu/api";
import type { Db } from "./db.ts";
import { recordAttempt, recordCheck, type CredentialCheck } from "./credential-routes.ts";
import { openCredential, type CredentialSecrets } from "./credentials.ts";
import { withDeadline } from "./vm.ts";

/** How often each key is checked again, at most. */
export const RECHECK_EVERY_MS = 6 * 3_600_000;
/** Keys one run checks, at most (the rest wait for their turn). */
export const RECHECK_BATCH = 20;
/** One check's time, at most: past it the answer isn't definite. */
export const RECHECK_CALL_DEADLINE_MS = 10_000;
/** No check is begun once a run has taken this long. */
export const RECHECK_BUDGET_MS = 20_000;
/** A key whose check wasn't definite is tried again after this, at the soonest. */
export const RECHECK_RETRY_MS = 10 * 60_000;

export interface RecheckEnv {
  db: Db;
  now: number;
  credentialCheck: CredentialCheck;
  credentialSecrets: CredentialSecrets;
  alert?: ((line: string) => void) | undefined;
  /** Milliseconds since this run began (default: measured from its start). */
  elapsedMs?: (() => number) | undefined;
  /** One check's deadline (default RECHECK_CALL_DEADLINE_MS; tests shorten it). */
  callDeadlineMs?: number | undefined;
}

/** One run: how many keys got a definite answer recorded. */
export async function runCredentialRecheck(env: RecheckEnv): Promise<number> {
  const { db, now, credentialCheck: c } = env;
  if (c.providers.length === 0 || !env.credentialSecrets.CREDENTIAL_KEKS || !env.credentialSecrets.CREDENTIAL_FINGERPRINT_KEY) return 0;
  const began = Date.now();
  const elapsed = env.elapsedMs ?? (() => Date.now() - began);
  // (the key's last attempt: its latest check event, whatever the answer)
  const attempted = `(SELECT MAX(e.at_ms) FROM credential_events e WHERE e.org_id = c.org_id AND e.provider = c.provider AND e.credential_id = c.id AND e.credential_version = c.version AND e.kind = 'check')`;
  const keys = await db.all<{ org_id: string; provider: ProviderId; id: string; version: number }>(
    `SELECT org_id, provider, id, version FROM provider_credentials c
     WHERE provider IN (${c.providers.map(() => "?").join(", ")}) AND (last_checked_ms IS NULL OR last_checked_ms <= ?)
       AND COALESCE(${attempted}, 0) <= ?
     ORDER BY MAX(COALESCE(${attempted}, 0), COALESCE(last_checked_ms, 0)), id LIMIT ?`,
    [...c.providers, now - RECHECK_EVERY_MS, now - RECHECK_RETRY_MS, RECHECK_BATCH],
  );
  let recorded = 0;
  const unanswered: string[] = [];
  for (const k of keys) {
    if (elapsed() >= RECHECK_BUDGET_MS) break;
    const opened = await openCredential(db, env.credentialSecrets, k.org_id, k.provider, now, { anyStatus: true, pinned: { id: k.id, version: k.version } });
    if (!opened.ok) {
      // (no-credential or mismatch: the key changed since the read, and its own set or replace checked it)
      if (opened.reason === "unavailable" || opened.reason === "unopenable") env.alert?.(`control: alert: organization ${k.org_id}'s ${k.provider} key can't be opened for its re-check (${opened.reason})`);
      continue;
    }
    const key = opened.key;
    const status = await withDeadline<"ok" | "rejected" | "revoked" | "error">(() => c.check(k.provider, key), "error", env.callDeadlineMs ?? RECHECK_CALL_DEADLINE_MS);
    if (status === "error") {
      // (the attempt only, for its turn: the key's status and last check stand)
      await recordAttempt(db, { orgId: k.org_id, provider: k.provider, id: k.id, version: k.version }, now);
      unanswered.push(`${k.org_id} (${k.provider})`);
      continue;
    }
    if (await recordCheck(db, { orgId: k.org_id, provider: k.provider, id: k.id, version: k.version }, status, now)) recorded++;
  }
  if (unanswered.length > 0) {
    const named = unanswered.slice(0, 5).join(", ") + (unanswered.length > 5 ? ` and ${unanswered.length - 5} more` : "");
    env.alert?.(`control: alert: ${unanswered.length} organization key(s) couldn't be re-checked (the provider didn't answer in time); their status is kept: ${named}`);
  }
  return recorded;
}
