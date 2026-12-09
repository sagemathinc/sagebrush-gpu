// The DEV rehearsal harness's sign-in (William, Dec 6 2026: a DEV-only sign-in that skips WorkOS, for an agent-owned
// test account; SEC's conditions 1-5, Dec 7). It is never part of the API contract or the app's handler table: the
// Worker answers HARNESS_PATH itself, and only when this deployment's config has `harness`, which configFromEnv
// gives only to DEV (its origin and installation) with SBGPU_HARNESS=on and HARNESS_SECRET set. Anywhere else the
// flag is a startup error, and without it the path is the app's ordinary 404.
//
// - One fixed account: HARNESS_EMAIL, never one the caller names. Its user must already exist (the DEV bootstrap
//   writes it, with its one project and its allocation); the route creates nothing but the session. And it signs in only
//   while it holds no more than that: at most one active membership, a plain member with no team, at most
//   HARNESS_MAX_ALLOCATION, under its own address, and no organization role. So an owner's later change (a team, a
//   raised allocation) refuses the next sign-in, whatever the deploy saw (Codex at 4a7f5d9 on #606).
// - The credential: a high-entropy secret (HARNESS_SECRET, a Worker secret), sent as a bearer token and compared in
//   constant time (sha256 of both, then every byte). Removing the secret or the flag removes the route.
// - The session: kind 'harness' (0051), HARNESS_SESSION_TTL_MS at most, no WorkOS refresh token (so never refreshed).
//   app.ts' authorize admits a harness session to member routes only (its role capped at member) and to no
//   organization route; members.ts refuses to invite HARNESS_EMAIL anywhere.
// - Audit and rate: every attempt writes a harness_signins row (when, the run id if one is given, the result), and
//   more than HARNESS_SIGNINS_PER_HOUR attempts in an hour are refused. A refusal says only "refused".

import type { AppDeps } from "./app.ts";
import { base64url, json, sessionCookie, sha256Hex } from "./http.ts";

export const HARNESS_PATH = "/v1/auth/harness";
/** The one account the harness signs in as (.invalid: never a real mailbox, RFC 2606). */
export const HARNESS_EMAIL = "harness@dev.invalid";
/** Only this deployment may enable it: DEV's origin and installation (scripts/dev-deploy.sh). */
export const HARNESS_ORIGIN = "https://gpu-dev.sagebrush.space";
export const HARNESS_INSTALLATION = "gpudev";
export const HARNESS_SESSION_TTL_MS = 60 * 60_000;
export const HARNESS_SIGNINS_PER_HOUR = 10;
/** The most the account's one allocation may hold: the DEV bootstrap's $2.00 (scripts/dev-deploy.sh, step 6d; raised from
 * $1.00 for the held rehearsal pod, the coordinator Dec 9). */
export const HARNESS_MAX_ALLOCATION = 2_000_000;
/** A secret of at least 256 bits as base64url (43 characters), at most 128. */
const SECRET = /^[A-Za-z0-9_-]{43,128}$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;

export interface HarnessConfig {
  secret: string;
  /** The one project the account may be a member of: DEV's class project (scripts/dev-deploy.sh DEV_PROJECT_ID). */
  project: string;
}

/** DEV's class project, the account's one membership (scripts/dev-deploy.sh DEV_PROJECT_ID; the deploy test pins the two equal). */
export const HARNESS_PROJECT = "prj_dev00000000000000001";

/**
 * The account holds no more than the DEV bootstrap gives it: exactly one active membership, in `project`, a plain member
 * with no team, under its own address and user, with an allocation of at most HARNESS_MAX_ALLOCATION; no organization
 * role. A condition on `u` (a users row), with its parameters (project, cap). Checked at sign-in, in the session's own
 * insert, and again at every request a harness session makes (app.ts authorize), so an owner's change (another project,
 * a team, a raised allocation) refuses both the next sign-in and a session already issued (Codex at 4a7f5d9 and 7071432 on #606).
 */
export const HARNESS_ACCOUNT_OK = `NOT EXISTS (SELECT 1 FROM org_members o WHERE o.user_id = u.id)
  AND (SELECT COUNT(*) FROM members m WHERE (m.user_id = u.id OR m.email = u.email) AND m.status = 'active') = 1
  AND EXISTS (SELECT 1 FROM members m WHERE m.user_id = u.id AND m.email = u.email AND m.status = 'active' AND m.project_id = ?
    AND m.role = 'member' AND m.team_id IS NULL
    AND COALESCE((SELECT a.amount FROM allocations a WHERE a.project_id = m.project_id AND a.holder_kind = 'member' AND a.holder_id = m.id), 0) <= ?)`;

/** True while the harness account `userId` is still within HARNESS_ACCOUNT_OK. */
export async function harnessAccountOk(db: AppDeps["db"], userId: string, project: string): Promise<boolean> {
  return (await db.all(`SELECT 1 FROM users u WHERE u.id = ? AND u.email = ? AND ${HARNESS_ACCOUNT_OK}`, [userId, HARNESS_EMAIL, project, HARNESS_MAX_ALLOCATION])).length === 1;
}

/**
 * The harness config from the Worker's environment: null unless SBGPU_HARNESS=on. On, it must be DEV (its origin and
 * installation), or this throws, so a deploy with the flag on anywhere else fails to start rather than serve the route.
 * Without HARNESS_SECRET it's null too: removing the secret switches the route off (SEC's condition 3), never the Worker.
 * A secret that is set but malformed is a deploy error, and throws.
 */
export function harnessFromEnv(env: Record<string, unknown>, appOrigin: string, installation: unknown): HarnessConfig | null {
  if (env.SBGPU_HARNESS === undefined || env.SBGPU_HARNESS === "off") return null;
  if (env.SBGPU_HARNESS !== "on") throw new Error("SBGPU_HARNESS must be on or off");
  if (appOrigin !== HARNESS_ORIGIN || installation !== HARNESS_INSTALLATION) throw new Error("SBGPU_HARNESS is for DEV only");
  const secret = env.HARNESS_SECRET;
  if (secret === undefined || secret === "") return null;
  if (typeof secret !== "string" || !SECRET.test(secret)) throw new Error("HARNESS_SECRET must be 43 to 128 base64url characters");
  return { secret, project: HARNESS_PROJECT };
}

/** Equal strings, compared over every byte of both digests whatever they hold. */
async function sameSecret(given: string, secret: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(secret)]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const refused = (status: 403 | 429) => json(status, { error: { code: status === 429 ? "rateLimited" : "forbidden", message: "refused" } });

/** POST HARNESS_PATH: a harness session, or "refused". Only called with a harness config (worker.ts). */
export async function harnessSignIn(deps: AppDeps, req: Request, h: HarnessConfig): Promise<Response> {
  if (req.method !== "POST") return json(404, { error: { code: "notFound", message: "no such endpoint" } });
  const now = deps.now();
  // (the run id, when given, as a query parameter: the audit's only caller-supplied text, so a strict shape)
  const run = new URL(req.url).searchParams.get("run");
  const runId = run !== null && RUN_ID.test(run) ? run : null;
  const record = (result: "ok" | "refused" | "limited") =>
    deps.db.run(`INSERT INTO harness_signins (at_ms, run_id, result) VALUES (?, ?, ?)`, [now, runId, result]);
  const recent = (await deps.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM harness_signins WHERE at_ms > ?`, [now - 3_600_000]))[0]?.n ?? 0;
  if (recent >= HARNESS_SIGNINS_PER_HOUR) {
    await record("limited");
    return refused(429);
  }
  const auth = req.headers.get("authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  if (!(await sameSecret(given, h.secret))) {
    await record("refused");
    return refused(403);
  }
  const sessionValue = base64url(deps.randomBytes(32));
  const r = await deps.db.batch([
    {
      sql: `INSERT INTO sessions (id_sha256, user_id, created_ms, expires_ms, kind) SELECT ?, u.id, ?, ?, 'harness' FROM users u WHERE u.email = ?
              AND ${HARNESS_ACCOUNT_OK}`,
      params: [await sha256Hex(sessionValue), now, now + HARNESS_SESSION_TTL_MS, HARNESS_EMAIL, h.project, HARNESS_MAX_ALLOCATION],
    },
    { sql: `INSERT INTO harness_signins (at_ms, run_id, result) SELECT ?, ?, CASE WHEN changes() = 1 THEN 'ok' ELSE 'refused' END`, params: [now, runId] },
  ]);
  // (no harness user yet, or one holding more than the bootstrap gives it: nothing signed in, refused as any other)
  if (r[0]?.changes !== 1) return refused(403);
  return json(200, { ok: true, expiresAt: new Date(now + HARNESS_SESSION_TTL_MS).toISOString() }, { "set-cookie": sessionCookie(sessionValue, Math.floor(HARNESS_SESSION_TTL_MS / 1000)) });
}
