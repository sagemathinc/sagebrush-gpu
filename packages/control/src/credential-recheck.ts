// The scheduled re-check of each organization's own provider keys (BYO): a key checked at set time may be revoked or
// limited at the provider later. Each run checks at most RECHECK_BATCH of the due keys (each at most every
// RECHECK_EVERY_MS), with the same check the set route uses (provider-check.ts), and records a definite answer on that
// exact key (recordCheck: its id and version as read, so an older check never marks a newer key, and an answer older
// than the one recorded never replaces it).
// - A key the provider refuses turns rejected or revoked, which stops NEW launches on it (admission takes only 'ok');
//   the pods it already made keep their key (container.ts opens a launch's pinned key whatever its status).
// - A key the provider takes again turns ok: an organization that fixed its key at the provider recovers without
//   setting it again.
// - An answer that isn't definite (the provider unreachable or slow, a check that throws) records nothing: a
//   provider's outage never pauses every organization's launches. Staff are alerted, one line a run.
// - Fair turns: the due keys, oldest checked first, are taken from an offset that moves on RECHECK_BATCH each minute,
//   so keys that never answer can't hold the batch and every due key gets its turn.
// - Bounded: each check at most RECHECK_CALL_DEADLINE_MS, no check begun past RECHECK_BUDGET_MS. The Worker runs it
//   after the cleanup jobs (worker.ts), so slow checks never take their time.
// - No credential store (its secrets unset): nothing is read or checked.
// - The key is opened for the check only, exactly the row read (pinned), never logged; nothing else is called.

import type { ProviderId } from "@sbgpu/api";
import type { Db } from "./db.ts";
import { recordCheck, type CredentialCheck } from "./credential-routes.ts";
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
/** The turn's step: the window moves on RECHECK_BATCH each of these. */
const TURN_MS = 60_000;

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
  const due = `FROM provider_credentials WHERE provider IN (${c.providers.map(() => "?").join(", ")}) AND (last_checked_ms IS NULL OR last_checked_ms <= ?)`;
  const dueParams = [...c.providers, now - RECHECK_EVERY_MS];
  const n = (await db.all<{ n: number }>(`SELECT COUNT(*) AS n ${due}`, dueParams))[0]?.n ?? 0;
  if (n === 0) return 0;
  // (this minute's window of the due keys, oldest checked first, wrapping to the start)
  const start = n <= RECHECK_BATCH ? 0 : (Math.floor(now / TURN_MS) * RECHECK_BATCH) % n;
  const page = (limit: number, offset: number) =>
    db.all<{ org_id: string; provider: ProviderId; id: string; version: number }>(
      `SELECT org_id, provider, id, version ${due} ORDER BY COALESCE(last_checked_ms, 0), id LIMIT ? OFFSET ?`,
      [...dueParams, limit, offset],
    );
  const keys = await page(RECHECK_BATCH, start);
  if (start > 0 && keys.length < RECHECK_BATCH) keys.push(...(await page(Math.min(RECHECK_BATCH - keys.length, start), 0)));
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
