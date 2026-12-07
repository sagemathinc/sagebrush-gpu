// Control's alerts, kept where staff can read them (0048; the coordinator's ruling on #276, Dec 4 2026): every
// "control: alert: ..." line is logged as before and also recorded as one staff_alerts row of ids only (its kind, the
// machine and incarnation, the member, a hold's end), never its free text. GET /v1/staff/alerts lists them to a
// project's staff (their projects' machines) or to the alerts-reader token, whose sha256 is a Worker secret set only by
// scripts/alerts-reader-token.sh: the token lists alerts and nothing else, at most READER_POLLS_PER_MINUTE a minute.

import { toIso, type StaffAlert, type StaffAlertKind, type StaffAlertsResponse } from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import type { ScheduledJob } from "./jobs.ts";
import { stmt, type Db, type Stmt } from "./db.ts";
import { HttpError, json, sha256Hex } from "./http.ts";

export const ALERT_PREFIX = "control: alert: ";
/** Rows a read answers at most (the next read starts after the last id). */
export const STAFF_ALERTS_PAGE = 100;
/** The reader token's requests a minute, at most (one watcher polls once a minute). */
export const READER_POLLS_PER_MINUTE = 30;

/** The line with exactly one prefix (a caller may have added its own already). */
export function normalizeAlert(line: string): string {
  let s = line;
  while (s.startsWith(ALERT_PREFIX)) s = s.slice(ALERT_PREFIX.length);
  return ALERT_PREFIX + s;
}

export interface AlertRecord {
  kind: StaffAlertKind;
  machineId: string | null;
  incarnation: number | null;
  memberId: string | null;
  untilMs: number | null;
}

// (the machine wherever it appears, "machine mch_x/3", "launch mch_x/3" or "(mch_x incarnation 3)": Codex 6 on #285)
const MACHINE = /\b(mch_[0-9a-z]{20})(?:\/(\d{1,16})\b| incarnation (\d{1,16})\b)?/;
const MEMBER = /\(member (mbr_[0-9a-z]{20})\)/;
const UNTIL = /\buntil (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)\b/;

/**
 * An alert line's ids and kind. The kinds, by the alert lines' own words: a grace begun ("its agent is silent"), a pod
 * ended at its grace's end ("stayed silent past its grace"), a hold ended ("its hold ended"), a final save held
 * ("its final save ... the pod is kept running ... until"); anything else is other.
 */
export function parseAlert(line: string): AlertRecord {
  const s = normalizeAlert(line);
  const m = MACHINE.exec(s);
  const member = MEMBER.exec(s);
  let kind: StaffAlertKind = "other";
  if (s.includes("its agent is silent;")) kind = "agent-silent";
  else if (s.includes("stayed silent past its grace")) kind = "heartbeat-lost";
  else if (s.includes("its hold ended")) kind = "hold-ended";
  else if (s.includes("its final save") && s.includes("the pod is kept running")) kind = "hold";
  const until = kind === "hold" ? UNTIL.exec(s) : null;
  const untilMs = until ? Date.parse(until[1]!) : null;
  const incText = m ? (m[2] ?? m[3]) : undefined;
  const inc = incText !== undefined ? Number(incText) : null;
  return {
    kind,
    machineId: m ? m[1]! : null,
    incarnation: inc !== null && Number.isSafeInteger(inc) ? inc : null,
    memberId: member ? member[1]! : null,
    untilMs: untilMs !== null && Number.isSafeInteger(untilMs) && untilMs >= 0 ? untilMs : null,
  };
}

/** How long an alert is kept (then pruned, STAFF_ALERTS_PRUNE_BATCH a run). */
export const STAFF_ALERTS_KEPT_MS = 90 * 86_400_000;
export const STAFF_ALERTS_PRUNE_BATCH = 1000;

/**
 * The row. An "other" alert with no machine (some come from requests nobody authenticated, e.g. an agent route while
 * its keys aren't ready) is recorded at most once a minute, so such requests can't fill the table (SEC's N1 on #285);
 * every alert is still logged.
 */
export function recordAlertStmt(atMs: number, r: AlertRecord): Stmt {
  return stmt(
    `INSERT INTO staff_alerts (at_ms, kind, machine_id, incarnation, member_id, until_ms) SELECT ?, ?, ?, ?, ?, ?
     WHERE NOT (? = 'other' AND ? IS NULL AND EXISTS (SELECT 1 FROM staff_alerts WHERE kind = 'other' AND machine_id IS NULL AND at_ms > ?))`,
    atMs, r.kind, r.machineId, r.incarnation, r.memberId, r.untilMs, r.kind, r.machineId, atMs - 60_000,
  );
}

/** The scheduled prune: alerts older than STAFF_ALERTS_KEPT_MS, oldest first, a batch a run. */
export const pruneStaffAlerts: ScheduledJob = {
  name: "prune staff alerts",
  async run({ db, now }) {
    const r = await db.run(
      `DELETE FROM staff_alerts WHERE id IN (SELECT id FROM staff_alerts WHERE at_ms < ? ORDER BY id LIMIT ?)`,
      [now - STAFF_ALERTS_KEPT_MS, STAFF_ALERTS_PRUNE_BATCH],
    );
    return r.changes;
  },
};

/**
 * The alert sink: the line logged (with one prefix), and its row recorded through `defer` (the Worker's waitUntil, or
 * the scheduled run's own list it awaits). A recording that fails is logged by its kind only; the alert is never lost
 * from the log, and an alert never fails the work that raised it.
 */
export function recordingAlert(log: (line: string) => void, db: Db, now: () => number, defer: (work: Promise<unknown>) => void): (line: string) => void {
  return (line) => {
    const s = normalizeAlert(line);
    log(s);
    // (a fixed line: no part of the error, not even its name, which could be anything, reaches the log: Codex 13 on #285)
    defer(db.batch([recordAlertStmt(now(), parseAlert(s))]).catch(() => log("control: an alert wasn't recorded")));
  };
}

interface Row { id: number; at_ms: number; kind: StaffAlertKind; machine_id: string | null; incarnation: number | null; member_id: string | null; until_ms: number | null }

const viewOf = (r: Row): StaffAlert => ({
  id: r.id,
  at: toIso(r.at_ms),
  kind: r.kind,
  machineId: r.machine_id as StaffAlert["machineId"],
  incarnation: r.incarnation,
  memberId: r.member_id as StaffAlert["memberId"],
  until: r.until_ms === null ? null : toIso(r.until_ms),
});

const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const COLS = `a.id, a.at_ms, a.kind, a.machine_id, a.incarnation, a.member_id, a.until_ms`;

/** The two hex digests, compared in time independent of where they differ. */
function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** The cursor: the last id read (0 for the first read). */
function sinceOf(ctx: Ctx): number {
  const all = ctx.query.getAll("since");
  if (all.length === 0) return 0;
  const v = all[0]!;
  if (all.length !== 1 || !/^\d{1,15}$/.test(v)) throw new HttpError("badRequest", "since is the last alert id read");
  return Number(v);
}

export const STAFF_ALERT_HANDLERS: Handlers = {
  async listStaffAlerts(ctx: Ctx) {
    const { deps } = ctx;
    const auth = ctx.req.headers.get("authorization");
    let rows: Row[];
    if (auth !== null) {
      // (the alerts-reader token: every alert, ids only, rate-limited; refused alike when unset, malformed or wrong)
      const want = deps.config.alertsReaderSha256;
      const m = BEARER.exec(auth);
      if (want === undefined || !m || !sameDigest(await sha256Hex(m[1]!), want)) throw new HttpError("unauthenticated", "not a reader token");
      const t = deps.now();
      const window = t - (t % 60_000);
      // (counted and read in one statement, so two overlapping reads get one count each: Codex 10 on #285)
      const n = (await deps.db.all<{ n: number }>(
        `INSERT INTO alerts_feed_polls (window_ms, n) VALUES (?, 1) ON CONFLICT (window_ms) DO UPDATE SET n = n + 1 RETURNING n`,
        [window],
      ))[0]?.n ?? 0;
      await deps.db.batch([stmt(`DELETE FROM alerts_feed_polls WHERE window_ms < ?`, window - 3_600_000)]);
      if (n > READER_POLLS_PER_MINUTE) throw new HttpError("rateLimited", "at most 30 reads a minute");
      const since = sinceOf(ctx);
      rows = await deps.db.all<Row>(`SELECT ${COLS} FROM staff_alerts a WHERE a.id > ? ORDER BY a.id LIMIT ?`, [since, STAFF_ALERTS_PAGE]);
    } else {
      // (a staff session: the alerts of machines in projects where the caller is an active assistant, manager or owner)
      // (app.ts imports this module for its routes: its session check is loaded at the call, not at import)
      const { sessionUser } = await import("./app.ts");
      const s = await sessionUser(deps, ctx.req);
      // (after authentication: an unauthenticated request never learns its cursor was bad, Codex 12 on #285)
      const since = sinceOf(ctx);
      // (a DEV harness session is never staff, whatever role its account was given: an empty feed, as a member's (Codex on #604))
      if (s.harness) return json(200, { alerts: [], next: since } satisfies StaffAlertsResponse, { "cache-control": "no-store" });
      // (staff of the machine's project: an active assistant, manager or owner, or the owner of its organization, who
      // is the project's owner too (effectiveProjectRole): Codex 11 on #285)
      rows = await deps.db.all<Row>(
        `SELECT ${COLS} FROM staff_alerts a JOIN machines m ON m.id = a.machine_id
         WHERE a.id > ? AND (EXISTS (SELECT 1 FROM members x WHERE x.project_id = m.project_id AND x.user_id = ? AND x.status = 'active'
             AND x.role IN ('assistant', 'manager', 'owner'))
           OR EXISTS (SELECT 1 FROM projects p JOIN org_members o ON o.org_id = p.org_id WHERE p.id = m.project_id AND o.user_id = ? AND o.role = 'owner'))
         ORDER BY a.id LIMIT ?`,
        [since, s.userId, s.userId, STAFF_ALERTS_PAGE],
      );
    }
    const out: StaffAlertsResponse = { alerts: rows.map(viewOf), next: rows.length > 0 ? rows[rows.length - 1]!.id : sinceOf(ctx) };
    return json(200, out, { "cache-control": "no-store" });
  },
};
