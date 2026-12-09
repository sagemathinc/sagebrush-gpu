// The agent host's control side (@sbgpu/api host.ts): each user's own fleet and SSH public keys (the /v1/me
// routes), the pairing a machine's agent reports (POST /v1/agent/pairing), and what the enroll answer and the
// machine view carry from them.
//
// - A pod joins its own member's fleet only, and gets its own member's keys only (SEC's C2 on #181): the enroll
//   answer reads them through the machine's member, never the caller's or staff's.
// - Control never fetches a fleet's service origin or sends anything to it (C3): it stores and passes it on.
// - A pairing is the agent token's own machine at its current incarnation only, while starting, running or
//   saving, with an expiry within the hour (C4). The code is shown to the machine's own member only (C1;
//   machines.ts).

import { PAIRING_TTL_MAX_MS, isSshPublicKey, parseAgentPairingRequest, parsePutFleetRequest, parsePutSshKeysRequest, type AgentClaims, type Fleet, type Ok } from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { stmt, type Db } from "./db.ts";
import { HttpError, json } from "./http.ts";

const OK: Ok = { ok: true };

/** A user's own fleet, or null. */
export async function fleetOf(db: Db, userId: string): Promise<Fleet | null> {
  const r = (await db.all<{ fingerprint: string; service_origin: string }>(`SELECT fingerprint, service_origin FROM user_fleets WHERE user_id = ?`, [userId]))[0];
  return r ? { fingerprint: r.fingerprint, serviceOrigin: r.service_origin } : null;
}

/** A user's own SSH public keys (none: []). */
export async function sshKeysOf(db: Db, userId: string): Promise<string[]> {
  const r = (await db.all<{ keys_json: string }>(`SELECT keys_json FROM user_ssh_keys WHERE user_id = ?`, [userId]))[0];
  if (!r) return [];
  const keys = JSON.parse(r.keys_json) as unknown;
  // (checked again on read, so only a one-line key ever reaches authorized_keys, whoever wrote the row: SEC's N1)
  return Array.isArray(keys) ? keys.filter(isSshPublicKey) : [];
}

/** The fleet and SSH keys a machine's pod gets: its own member's (the member's user), whoever asks. */
export async function hostOf(db: Db, machineId: string): Promise<{ fleet: Fleet | null; sshPublicKeys: string[] }> {
  const u = (await db.all<{ user_id: string }>(`SELECT b.user_id FROM machines m JOIN members b ON b.id = m.member_id WHERE m.id = ?`, [machineId]))[0];
  if (!u) return { fleet: null, sshPublicKeys: [] };
  return { fleet: await fleetOf(db, u.user_id), sshPublicKeys: await sshKeysOf(db, u.user_id) };
}

const BAD_FLEET = () => new HttpError("badRequest", "the body is { fleet }: { fingerprint, serviceOrigin } (https) or null");
const BAD_KEYS = () => new HttpError("badRequest", "the body is { keys }: at most 16 one-line SSH public keys, no repeats");
const BAD_PAIRING = () => new HttpError("badRequest", "the body is { incarnation, code, hostFingerprint, expiresAt } or { incarnation, paired: true }");

export const HOST_HANDLERS: Handlers = {
  async getMyFleet(ctx: Ctx) {
    return json(200, { fleet: await fleetOf(ctx.deps.db, ctx.userId as string) });
  },

  async putMyFleet(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const body = parsePutFleetRequest(ctx.body);
    if (!body) throw BAD_FLEET();
    const userId = ctx.userId as string;
    if (body.fleet === null) {
      await db.batch([stmt(`DELETE FROM user_fleets WHERE user_id = ?`, userId)]);
    } else {
      await db.batch([
        stmt(
          `INSERT INTO user_fleets (user_id, fingerprint, service_origin, updated_ms) VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET fingerprint = excluded.fingerprint, service_origin = excluded.service_origin, updated_ms = excluded.updated_ms`,
          userId, body.fleet.fingerprint, body.fleet.serviceOrigin, now(),
        ),
      ]);
    }
    return json(200, { fleet: await fleetOf(db, userId) });
  },

  async getMySshKeys(ctx: Ctx) {
    return json(200, { keys: await sshKeysOf(ctx.deps.db, ctx.userId as string) });
  },

  async putMySshKeys(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const body = parsePutSshKeysRequest(ctx.body);
    if (!body) throw BAD_KEYS();
    const userId = ctx.userId as string;
    await db.batch([
      stmt(
        `INSERT INTO user_ssh_keys (user_id, keys_json, updated_ms) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET keys_json = excluded.keys_json, updated_ms = excluded.updated_ms`,
        userId, JSON.stringify(body.keys), now(),
      ),
    ]);
    return json(200, { keys: await sshKeysOf(db, userId) });
  },

  async agentPairing(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const c = ctx.agent as AgentClaims;
    const r = parseAgentPairingRequest(ctx.body);
    if (!r) throw BAD_PAIRING();
    if (r.incarnation !== c.inc) throw new HttpError("invalidState", "not this machine's current incarnation");
    const t = now();
    let code: string | null = null;
    let fingerprint: string | null = null;
    let expires: number | null = null;
    if ("code" in r) {
      // (an expiry ahead, within the hour)
      expires = Date.parse(r.expiresAt);
      if (!(expires > t && expires <= t + PAIRING_TTL_MAX_MS)) throw new HttpError("badRequest", "expiresAt is ahead, within an hour");
      code = r.code;
      fingerprint = r.hostFingerprint;
    }
    // (written only while the machine is at that incarnation, starting, running or saving, on its enrolled
    // launch: as the agent token itself admits it, read again at the write)
    const out = await db.batch([
      stmt(
        `INSERT INTO machine_pairings (machine_id, incarnation, code, host_fingerprint, expires_ms, paired_ms, updated_ms, paired_host_fingerprint, paired_host_ms)
         SELECT ?, ?, ?, ?, ?, ?, ?, NULL, NULL WHERE EXISTS (
           SELECT 1 FROM machines m JOIN launches v ON v.machine_id = m.id AND v.incarnation = m.incarnation AND v.outcome = 'enrolled'
           WHERE m.id = ? AND m.incarnation = ? AND m.state IN ('starting', 'running', 'saving'))
         ON CONFLICT (machine_id, incarnation) DO UPDATE SET code = excluded.code, host_fingerprint = excluded.host_fingerprint,
           expires_ms = excluded.expires_ms, updated_ms = excluded.updated_ms,
           -- (paired takes the host key the latest code was shown with, as the paired host id; a resend, which finds no code
           -- row left, keeps the id already taken; a new code clears it. The latest code wins even when an older Worker wrote
           -- that code without clearing this column, during deploy skew: Codex on #862. The right side reads the row as it was)
           paired_host_fingerprint = CASE WHEN excluded.code IS NULL THEN COALESCE(machine_pairings.host_fingerprint, machine_pairings.paired_host_fingerprint) ELSE NULL END,
           -- (the id's own time: the paired time it was taken at, when it is taken from a code row now; else the time it had.
           -- The view shows the id only while this equals paired_ms, so an older Worker's code and paired, which move
           -- paired_ms but not this, hide a stale id instead of showing it: Codex on #885)
           paired_host_ms = CASE WHEN excluded.code IS NOT NULL THEN NULL
             WHEN machine_pairings.host_fingerprint IS NOT NULL THEN COALESCE(machine_pairings.paired_ms, excluded.paired_ms)
             ELSE machine_pairings.paired_host_ms END,
           -- (paired again keeps the first time: a resend after a lost answer changes nothing)
           paired_ms = CASE WHEN excluded.paired_ms IS NULL THEN NULL ELSE COALESCE(machine_pairings.paired_ms, excluded.paired_ms) END`,
        c.mch, c.inc, code, fingerprint, expires, code === null ? t : null, t, c.mch, c.inc,
      ),
    ]);
    if (out[0]?.changes !== 1) throw new HttpError("invalidState", "not starting, running or saving at this incarnation");
    return json(200, OK);
  },
};
