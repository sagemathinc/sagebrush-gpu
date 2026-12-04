// The storage credentials route (POST /v1/agent/storage-credentials; the contract is @sbgpu/api's
// storage.ts): an enrolled agent gets S3-compatible temporary credentials for its member's prefix, for
// one purpose, at its machine's current incarnation, only in that purpose's states (S4).
//
// - Minting is behind StorageDeps.mint: R2's temporary credentials in production (with their own proof
//   rows against real R2, S1 and P2), and mockStorage's in tests and local mode. Null where no storage is
//   wired: the route then answers unavailable, never a credential for nothing.
// - Every mint is recorded in storage_mints (0036) in its own batch before it's answered (P4): machine,
//   incarnation, purpose, access key id and expiry, never a secret (P3). With no per-credential
//   revocation, that record is what bounds a leak's window.
// - A final save's credential (a machine saving before its stop, design r1 C) lives at most until the
//   stop's hard ceiling (the stop request's time plus an hour), fixed when the stop was asked, so asking again
//   never stretches it (SEC's R1, and its (a) on the final-save ruling: the deadline job ends a save at its
//   effective deadline, which a moving save extends up to that ceiling). Under a first-save hold (save_holds),
//   until the hold's end. A stop that skips the save never moves a machine to saving, and is refused here
//   besides (R2).

import {
  STORAGE_CREDENTIAL_TTL_MS,
  STORAGE_FINAL_TTL_MAX_MS,
  STORAGE_PURPOSE_ACTIONS,
  STORAGE_PURPOSE_STATES,
  STORAGE_REFRESH_MARGIN_MS,
  isAgentRestorePointRequest,
  isAgentStorageCredentialsRequest,
  storagePrefix,
  toIso,
  type AgentClaims,
  type AgentRestorePointResponse,
  type AgentStorageCredentialsResponse,
  type MachineState,
  type StorageAction,
  type StoragePurpose,
} from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { stmt, type Db } from "./db.ts";
import { HttpError, json } from "./http.ts";

/** One credential: scoped to `prefix`, for exactly `actions`, living `ttlMs`. */
export interface MintRequest {
  prefix: string;
  actions: readonly StorageAction[];
  ttlMs: number;
  /** Never expiring after this (a final save's deadline), whenever the mint runs; a minter that can't bound it reports its expiry. */
  notAfterMs?: number;
}

export interface MintedCredential {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** When the credential itself expires, if the minter knows (R2's signed exp): the answer never advertises later. */
  expiresMs?: number;
}

export interface StorageDeps {
  bucket: string;
  /** https; http only to a loopback host, in local mode. */
  endpoint: string;
  mint(r: MintRequest): Promise<MintedCredential>;
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Tests' and local mode's storage (the agent's S3 stub accepts any credential): random values, no network. */
export function mockStorage(randomBytes: (n: number) => Uint8Array, endpoint = "http://127.0.0.1:9000", bucket = "sbgpu-local"): StorageDeps {
  return {
    bucket,
    endpoint,
    async mint() {
      return { accessKeyId: `mock${b64(randomBytes(12))}`, secretAccessKey: b64(randomBytes(30)), sessionToken: b64(randomBytes(30)) };
    },
  };
}

const refused = (message: string) => new HttpError("invalidState", message);
const TOO_SOON = () => new HttpError("rateLimited", "this machine already holds a live credential for that purpose");

/** How far past the final-save deadline a final credential may live, by its mint's own latency, at most. */
export const FINAL_MINT_SLACK_MS = 5_000;

/** A new credential only once the latest one for that purpose has this little left: the refresh margin, plus slack for clocks. */
export const RENEW_WITHIN_MS = STORAGE_REFRESH_MARGIN_MS + 30_000;
/** A mint of that machine incarnation and purpose still live past now + RENEW_WITHIN_MS (parameters: machine, incarnation, purpose, that time). */
const LIVE_MINT = `SELECT 1 FROM storage_mints WHERE machine_id = ? AND incarnation = ? AND purpose = ? AND expires_ms > ?`;

async function tooSoon(db: Db, machineId: string, incarnation: number, purpose: string, nowMs: number): Promise<boolean> {
  return (await db.all(LIVE_MINT, [machineId, incarnation, purpose, nowMs + RENEW_WITHIN_MS])).length > 0;
}

export const STORAGE_HANDLERS: Handlers = {
  async agentRestorePoint(ctx: Ctx) {
    const { deps } = ctx;
    const c = ctx.agent as AgentClaims;
    if (!isAgentRestorePointRequest(ctx.body)) throw new HttpError("badRequest", "the body is exactly { incarnation }");
    if (ctx.body.incarnation !== c.inc) throw refused("not this machine's current incarnation");
    // (only for the machine at its current, enrolled incarnation, running (the restore at its start))
    const m = (await deps.db.all(
      `SELECT 1 FROM machines m JOIN launches v ON v.machine_id = m.id AND v.incarnation = m.incarnation AND v.outcome = 'enrolled'
       WHERE m.id = ? AND m.incarnation = ? AND m.state = 'running'`,
      [c.mch, c.inc],
    ))[0];
    if (!m) throw refused("not in a state for a restore");
    // (the latest save control recorded done, across the machine's incarnations: the last one closed, ties by the
    // order written; null when none was ever recorded. Never the repository's newest, which another writer may have made)
    const r = (await deps.db.all<{ snapshot_id: string }>(
      `SELECT snapshot_id FROM machine_commands WHERE machine_id = ? AND outcome = 'done' AND snapshot_id IS NOT NULL
       ORDER BY done_ms DESC, rowid DESC LIMIT 1`,
      [c.mch],
    ))[0];
    const out: AgentRestorePointResponse = { snapshotId: (r?.snapshot_id ?? null) as AgentRestorePointResponse["snapshotId"] };
    return json(200, out);
  },

  async agentStorageCredentials(ctx: Ctx) {
    const { deps } = ctx;
    const c = ctx.agent as AgentClaims;
    if (!isAgentStorageCredentialsRequest(ctx.body)) throw new HttpError("badRequest", "the body is exactly { incarnation, purpose }");
    const { incarnation, purpose } = ctx.body;
    if (incarnation !== c.inc) throw refused("not this machine's current incarnation");
    const storage = deps.storage;
    if (!storage) throw new HttpError("unavailable", "storage isn't configured");
    // (the machine as it is now, at this incarnation: the agent token's own check ran before the handler,
    // and this re-reads the state the purpose needs)
    const m = (
      await deps.db.all<{ state: MachineState; project_id: string; member_id: string }>(
        `SELECT m.state, m.project_id, m.member_id FROM machines m
         JOIN launches v ON v.machine_id = m.id AND v.incarnation = m.incarnation AND v.outcome = 'enrolled'
         WHERE m.id = ? AND m.incarnation = ?`,
        [c.mch, incarnation],
      )
    )[0];
    if (!m || !(STORAGE_PURPOSE_STATES[purpose as StoragePurpose] as readonly string[]).includes(m.state)) throw refused(`not in a state for ${purpose}`);
    const prefix = storagePrefix(m.project_id, m.member_id, c.mch);
    const actions = STORAGE_PURPOSE_ACTIONS[purpose as StoragePurpose];
    const now = deps.now();
    // (a final save's credential lives at most until the stop's final-save deadline, fixed when the stop was
    // asked (SEC R1), and never for a stop that skips the save (R2): asking again never stretches it)
    let ttlMs = STORAGE_CREDENTIAL_TTL_MS;
    let deadlineMs = Number.MAX_SAFE_INTEGER;
    if (purpose === "final") {
      const s = (
        await deps.db.all<{ at_ms: number; skip_save: number; held_until: number | null }>(
          `SELECT s.at_ms, s.skip_save, h.until_ms AS held_until
           FROM machine_stops s LEFT JOIN save_holds h ON h.machine_id = s.machine_id AND h.incarnation = s.incarnation
           WHERE s.machine_id = ? AND s.incarnation = ?`,
          [c.mch, incarnation],
        )
      )[0];
      if (!s || s.skip_save !== 0) throw refused("this stop skips the final save");
      // (SEC's (a) on the final-save ruling: the stop's hard ceiling, from the stop row only, never the agent's
      // report: a moving save may run to it, and the deadline job ends the machine at its effective deadline. Under
      // a first-save hold, the hold's end (at most a day: save_holds); never once the machine has ended, as only a
      // machine still saving gets a final credential at all)
      deadlineMs = s.held_until ?? s.at_ms + STORAGE_FINAL_TTL_MAX_MS;
      ttlMs = Math.min(STORAGE_FINAL_TTL_MAX_MS, deadlineMs - now);
      // (a credential lives at least a second: less than that left is the window's end)
      if (ttlMs < 1000) throw refused("the final save's window has passed");
    }
    // (SEC C1: one live credential per incarnation and purpose, renewed only within the refresh margin;
    // checked before the mint, so a repeat costs nothing, and again in the record's own guard)
    if (await tooSoon(deps.db, c.mch, incarnation, purpose, now)) throw TOO_SOON();
    const cred = await storage.mint({ prefix, actions, ttlMs, ...(purpose === "final" ? { notAfterMs: deadlineMs } : {}) });
    // (timed from when the mint answered, never before: the record's window is never shorter than the credential's)
    const mintedMs = Math.max(now, deps.now());
    const expiresMs = mintedMs + ttlMs;
    // (a final credential whose mint answered so late that it would outlive the deadline by more than the
    // slack is never answered (nor recorded): the window is the deadline, however slow the minter)
    if (expiresMs > deadlineMs + FINAL_MINT_SLACK_MS) throw refused("the final save's window has passed");
    // (and never one past the deadline by its own expiry, nor one with under a second left by the time it's
    // answered (a final save's window has ended; its minter bounds it by the deadline however late it ran). One
    // with no signed expiry of its own is answered, and recorded, as ending at the deadline at the latest)
    const credExpiresMs = Math.min(expiresMs, cred.expiresMs ?? expiresMs, deadlineMs);
    if ((cred.expiresMs ?? 0) > deadlineMs || credExpiresMs - deps.now() < 1000) throw refused("the credential's window has passed");
    // (recorded before it's answered, and only while the machine is still as read, its project and member
    // too, so the prefix answered is still its own: a stop marked meanwhile writes nothing and answers invalidState)
    const recorded = await deps.db.batch([
      stmt(
        `INSERT INTO storage_mints (machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms)
         SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
           SELECT 1 FROM machines m JOIN launches v ON v.machine_id = m.id AND v.incarnation = m.incarnation AND v.outcome = 'enrolled'
           WHERE m.id = ? AND m.incarnation = ? AND m.state = ? AND m.project_id = ? AND m.member_id = ?)
           AND NOT EXISTS (${LIVE_MINT})`,
        c.mch, incarnation, purpose, cred.accessKeyId, mintedMs, cred.expiresMs === undefined ? Math.min(expiresMs, deadlineMs) : expiresMs, c.mch, incarnation, m.state, m.project_id, m.member_id, c.mch, incarnation, purpose, mintedMs + RENEW_WITHIN_MS,
      ),
    ]);
    if (recorded[0]?.changes !== 1) {
      // (which guard: the machine moved on first, whatever else happened; else another mint was recorded)
      const still = await deps.db.all(
        `SELECT 1 FROM machines m JOIN launches v ON v.machine_id = m.id AND v.incarnation = m.incarnation AND v.outcome = 'enrolled'
         WHERE m.id = ? AND m.incarnation = ? AND m.state = ? AND m.project_id = ? AND m.member_id = ?`,
        [c.mch, incarnation, m.state, m.project_id, m.member_id],
      );
      if (still.length === 1 && (await tooSoon(deps.db, c.mch, incarnation, purpose, mintedMs))) throw TOO_SOON();
      throw refused(`not in a state for ${purpose}`);
    }
    // (recorded so late that it has under a second left now (a slow write): never answered, as before the record)
    if (credExpiresMs - deps.now() < 1000) throw refused("the credential's window has passed");
    // (exactly the credential's three fields: nothing else a minter returns reaches the agent)
    const out: AgentStorageCredentialsResponse = {
      accessKeyId: cred.accessKeyId,
      secretAccessKey: cred.secretAccessKey,
      sessionToken: cred.sessionToken,
      endpoint: storage.endpoint,
      bucket: storage.bucket,
      prefix,
      purpose: purpose as StoragePurpose,
      actions,
      // (the earlier of the record's window and the credential's own expiry: the agent refreshes in time)
      expiresAt: toIso(credExpiresMs),
    };
    return json(200, out);
  },
};
