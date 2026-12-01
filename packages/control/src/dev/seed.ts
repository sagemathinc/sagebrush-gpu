// The demo data for local development (scripts/dev-local.ts): one organization with credit, a project
// with an owner, a teaching assistant, three students and a team, their allocations, a machine running
// now and one that ran yesterday, billed minute by minute, and a credit adjustment. Never deployed:
// only the local runner calls it, once, against a fresh local D1 (or node:sqlite in its own test).
//
// The ids are fixed, so the README's flows can name them. The rows are the statements control's writers
// and routes write (addOrgCredit, createProject, inviteMembers, createTeam, setTeamAllocation, the
// accruals as the launch path opens them), with these ids, in one batch; the ledger's own accrueAll
// then bills the minutes. The users have no
// identity yet: signing in with a seeded email links one, as it does for an invitation.

import { minuteStart, newId } from "@sbgpu/api";
import { stmt, type Db, type Stmt } from "../db.ts";
import { accrueAll, closeAccrual, openAccrual } from "../ledger.ts";
import { memberAreaKey, teamAreaKey } from "../start.ts";

const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(20, "0")}`;

/** The demo project's policy: the mock RunPod's GPU types, on RunPod (the defaults otherwise). */
export const DEMO_POLICY = Object.freeze({ allowedGpuTypes: ["L4", "RTX-A4000", "A40", "RTX-4090", "A100-80GB-PCIE", "H100-80GB-SXM"], allowedProviders: ["runpod"] });

export const DEMO = {
  orgId: id("org", 1),
  projectId: id("prj", 1),
  teamId: id("team", 1),
  users: {
    owner: { id: id("usr", 1), email: "owner@demo.test", name: "Olive Owner" },
    assistant: { id: id("usr", 2), email: "ta@demo.test", name: "Tariq Assistant" },
    student1: { id: id("usr", 3), email: "student1@demo.test", name: "Sam Student" },
    student2: { id: id("usr", 4), email: "student2@demo.test", name: "Robin Student" },
    student3: { id: id("usr", 5), email: "student3@demo.test", name: "Kai Student" },
  },
  members: { owner: id("mbr", 1), assistant: id("mbr", 2), student1: id("mbr", 3), student2: id("mbr", 4), student3: id("mbr", 5) },
  allocations: { student1: id("alc", 3), student2: id("alc", 4), student3: id("alc", 5), team: id("alc", 10) },
  machines: { running: id("mch", 1), yesterday: id("mch", 2) },
  /** In micro-dollars. */
  money: { orgCredit: 5_000_000_000, projectBudget: 2_000_000_000, student: 100_000_000, team: 300_000_000, adjustment: -5_000_000 },
  /** The machines' rate: RunPod's L4 at $0.44 an hour, at the org's 30% margin. */
  rate: { provider: "runpod", gpuType: "L4", dataCenter: "EU-SE-1", providerCostPerHour: 440_000, marginBps: 3000 },
} as const;

const DAY = 86_400_000;
/**
 * Billing runs a seed takes at most (each bills or crosses up to a day a machine): a seed up to 3,699 days
 * behind always catches up; one further behind may throw (the cutoff is in billing runs, not exact days), and
 * a rerun continues from where it stopped.
 */
const MAX_BILLING_RUNS = 3700;
const MIN = 60_000;

/**
 * Seeds the demo: every row in one batch (all or nothing), then the ledger bills the machines' minutes.
 * True when this call wrote the rows; false when they were already there. Either way it ends with the
 * billing caught up, so a run interrupted after the rows completes on the next one.
 */
export async function seedDemo(db: Db, nowMs: number): Promise<boolean> {
  const d = DEMO;
  const now = minuteStart(nowMs);
  const fresh = (await db.all(`SELECT 1 FROM orgs WHERE id = ?`, [d.orgId])).length === 0;
  if (fresh) await db.batch(rows(now));
  // (a demo seeded before its policy existed has the default policy, which allows nothing: give it
  // DEMO_POLICY, unless its policy was changed since)
  else await db.run(`UPDATE projects SET policy_json = ? WHERE id = ? AND policy_json = '{}'`, [JSON.stringify(DEMO_POLICY), d.projectId]);
  // (a run bills at most MAX_MINUTES_PER_RUN a machine, and may move a machine's billed-through mark
  // across an idle stretch without billing anything: so it runs until a run neither bills nor moves any
  // machine's mark, this project's or another's in the same database. The bound allows that many runs
  // that still moved something, and then one more to see it settled)
  const marks = async () => JSON.stringify(await db.all(`SELECT id, billed_through_ms FROM machines ORDER BY id`));
  const settled = async () => {
    const before = await marks();
    const billed = await accrueAll(db, now);
    if (billed.failed.length > 0) throw new Error(`the demo's billing failed: ${billed.failed.join(", ")}`);
    return billed.entries === 0 && (await marks()) === before;
  };
  for (let run = 0; run <= MAX_BILLING_RUNS; run++) if (await settled()) return fresh;
  throw new Error("the demo's billing didn't catch up");
}

function rows(now: number): Stmt[] {
  const d = DEMO;
  const t0 = now - 7 * DAY;
  const u = d.users;
  const m = d.members;
  const a = d.allocations;
  const r = d.rate;
  const person = (key: keyof typeof m, role: string, team: string | null) =>
    stmt(`INSERT INTO members (id, project_id, user_id, email, name, role, status, team_id, created_ms) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      m[key], d.projectId, u[key].id, u[key].email, u[key].name, role, team, t0);
  const allocation = (allocId: string, kind: "member" | "team", holder: string, amount: number) =>
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, ?, ?, ?, ?)`, allocId, d.projectId, kind, holder, amount, t0);
  const machine = (machineId: string, memberId: string, allocId: string, teamKey: string | null, startMs: number) => [
    stmt(
      `INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms,
                             member_area_key, team_area_key, admitted_cost_per_hour, admitted_margin_bps)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'running', 1, ?, ?, ?, ?, ?)`,
      machineId, d.projectId, allocId, memberId, r.provider, r.gpuType, r.dataCenter, startMs,
      memberAreaKey(d.projectId, memberId), teamKey, r.providerCostPerHour, r.marginBps,
    ),
    ...openAccrual(machineId, { incarnation: 1, provider: r.provider, providerCostPerHour: r.providerCostPerHour, marginBps: r.marginBps, startMs }),
  ];
  // (yesterday's run: 10:00 to 12:00 UTC of the previous UTC day, whatever the time of day now)
  const yesterday = now - (now % DAY) - DAY + 10 * 60 * MIN;
  return [
    // the organization (an operator's, outside the API), its owner, and its credit (addOrgCredit's statements)
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms) VALUES (?, 'Demo Institute', 'resold', ?, ?)`, d.orgId, r.marginBps, t0),
    ...Object.values(u).map((x) => stmt(`INSERT INTO users (id, email, name, created_ms) VALUES (?, ?, ?, ?)`, x.id, x.email, x.name, t0)),
    stmt(`INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, 'owner')`, d.orgId, u.owner.id),
    stmt(`UPDATE orgs SET unassigned_credit = unassigned_credit + ?, total_credit = total_credit + ? WHERE id = ?`, d.money.orgCredit, d.money.orgCredit, d.orgId),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES (?, ?, 'credit', ?, 'demo seed', ?)`, newId("creditEvent"), d.orgId, d.money.orgCredit, t0),
    // the project, its budget from the org's credit (createProject), its people (inviteMembers, already
    // signed in: active), the team and its allocation (createTeam, setTeamAllocation)
    stmt(`UPDATE orgs SET unassigned_credit = unassigned_credit - ? WHERE id = ?`, d.money.projectBudget, d.orgId),
    // (its policy allows the GPU types the mock RunPod offers, on RunPod: an empty list allows nothing,
    // so a project without one lists no offer and admits no start)
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms, policy_json) VALUES (?, ?, 'GPU Course (demo)', ?, ?, ?, ?, ?)`,
      d.projectId, d.orgId, t0, now + 90 * DAY, d.money.projectBudget, t0, JSON.stringify(DEMO_POLICY)),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms) VALUES (?, ?, 'to_project', ?, ?, ?)`, newId("creditEvent"), d.orgId, d.money.projectBudget, d.projectId, t0),
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Team Alpha', ?)`, d.teamId, d.projectId, t0),
    person("owner", "owner", null),
    person("assistant", "assistant", null),
    person("student1", "member", null),
    person("student2", "member", d.teamId),
    person("student3", "member", d.teamId),
    allocation(id("alc", 1), "member", m.owner, 0),
    allocation(id("alc", 2), "member", m.assistant, 0),
    allocation(a.student1, "member", m.student1, d.money.student),
    allocation(a.student2, "member", m.student2, d.money.student),
    allocation(a.student3, "member", m.student3, d.money.student),
    allocation(a.team, "team", d.teamId, d.money.team),
    // the machines (their accruals as the launch path opens them; the ledger bills them after the batch):
    // student2's on the team's money, two hours yesterday, then stopped; student1's own, running for the
    // last 95 minutes
    ...machine(d.machines.yesterday, m.student2, a.team, teamAreaKey(d.projectId, d.teamId), yesterday),
    ...closeAccrual(d.machines.yesterday, 1, yesterday + 120 * MIN),
    stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, d.machines.yesterday),
    ...machine(d.machines.running, m.student1, a.student1, null, now - 95 * MIN),
    // a credit to student3 (an operator's adjustment, as the ledger records one)
    stmt(
      `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, note, created_ms)
       VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, ?, 0, ?, 'demo: a refund for a failed start', ?)`,
      id("led", 1), d.orgId, d.projectId, a.student3, now - 2 * DAY, d.money.adjustment, d.money.adjustment, now - 2 * DAY,
    ),
  ];
}
