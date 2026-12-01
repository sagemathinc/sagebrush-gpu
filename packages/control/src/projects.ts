// Organizations and projects: an organization's credit, its projects, and each project's
// policy, labels and budget. Credit moves between an organization and its projects only
// in single batches that also record a credit event, so no balance is ever half-moved;
// CHECK constraints keep every balance non-negative, and the budget triggers keep a
// project's budget at or above its allocations.

import {
  DEFAULT_POLICY,
  type BillingMode,
  isIsoTime,
  isNonNegativeMicros,
  mergePolicy,
  newId,
  toIso,
  validateLabels,
  validatePolicyPatch,
  type Organization,
  type Project,
  type ProjectLabels,
  type ProjectPolicy,
} from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { D1_MAX_BOUND_PARAMETERS, chunks, type Db, type Stmt } from "./db.ts";
import { HttpError, json } from "./http.ts";

export const PROJECTS_PAGE_SIZE = 50;
export const MAX_PROJECT_NAME_LENGTH = 200;
export const MAX_CREDIT_REFERENCE_LENGTH = 200;
const ID_CHUNK = D1_MAX_BOUND_PARAMETERS - 2;
const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

const ORG_COLUMNS = `id, name, billing_mode, margin_bps, unassigned_credit, total_credit, created_ms`;

interface OrgRow {
  id: string;
  name: string;
  billing_mode: BillingMode;
  margin_bps: number;
  unassigned_credit: number;
  total_credit: number;
  created_ms: number;
}

interface ProjectRow {
  id: string;
  org_id: string;
  name: string;
  starts_ms: number;
  ends_ms: number;
  margin_bps_override: number | null;
  budget: number;
  final_save_reserve_minutes: number;
  policy_json: string;
  labels_json: string | null;
  created_ms: number;
  billing_mode: BillingMode;
}

// (always read FROM projects: the organization's billing mode comes along, for the project's pages)
const PROJECT_COLUMNS = `id, org_id, name, starts_ms, ends_ms, margin_bps_override, budget, final_save_reserve_minutes, policy_json, labels_json, created_ms,
  (SELECT billing_mode FROM orgs WHERE orgs.id = projects.org_id) AS billing_mode`;

function toOrg(r: OrgRow): Organization {
  return {
    id: r.id,
    name: r.name,
    billingMode: r.billing_mode,
    marginBps: r.margin_bps,
    unassignedCredit: r.unassigned_credit,
    totalCredit: r.total_credit,
    createdAt: toIso(r.created_ms),
  };
}

/** The stored policy (fields that differ from the defaults) over the defaults, with the reserve from its column. */
function policyOf(r: ProjectRow): ProjectPolicy {
  return { ...mergePolicy(DEFAULT_POLICY, JSON.parse(r.policy_json) as Partial<ProjectPolicy>), finalSaveReserveMinutes: r.final_save_reserve_minutes };
}

/**
 * A summed money figure, only if it's exact (S10-F4): every row is a safe integer, but a SUM of them need
 * not be, and a sum past 2^53 - 1 reads back as a Number of at least 2^53, which this refuses. Money is
 * never shown rounded.
 */
export function exactSum(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new HttpError("internal", "a total is past the exact range");
  return v;
}

/** Projects as the API returns them, with what is allocated and spent, from grouped queries per chunk. */
async function toProjects(db: Db, rows: ProjectRow[]): Promise<Project[]> {
  const allocated = new Map<string, number>();
  const spent = new Map<string, { p: number; m: number; t: number }>();
  for (const ids of chunks(rows.map((r) => r.id), ID_CHUNK)) {
    for (const a of await db.all<{ project_id: string; n: unknown }>(
      `SELECT project_id, COALESCE(SUM(amount), 0) AS n FROM allocations WHERE project_id IN (${placeholders(ids.length)}) GROUP BY project_id`,
      ids,
    )) allocated.set(a.project_id, exactSum(a.n));
    for (const s of await db.all<{ project_id: string; p: unknown; m: unknown; t: unknown }>(
      `SELECT project_id, SUM(provider_cost) AS p, SUM(margin) AS m, SUM(total) AS t FROM ledger_entries WHERE project_id IN (${placeholders(ids.length)}) GROUP BY project_id`,
      ids,
    )) spent.set(s.project_id, { p: exactSum(s.p), m: exactSum(s.m), t: exactSum(s.t) });
  }
  return rows.map((r) => {
    const s = spent.get(r.id) ?? { p: 0, m: 0, t: 0 };
    return {
      id: r.id,
      orgId: r.org_id,
      billingMode: r.billing_mode,
      name: r.name,
      labels: r.labels_json === null ? null : (JSON.parse(r.labels_json) as ProjectLabels),
      startsAt: toIso(r.starts_ms),
      endsAt: toIso(r.ends_ms),
      marginBpsOverride: r.margin_bps_override,
      budget: r.budget,
      allocated: allocated.get(r.id) ?? 0,
      spent: { providerCost: s.p, margin: s.m, total: s.t },
      policy: policyOf(r),
      createdAt: toIso(r.created_ms),
    };
  });
}

async function loadProject(db: Db, projectId: string): Promise<ProjectRow> {
  const r = await db.all<ProjectRow>(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ?`, [projectId]);
  if (!r[0]) throw new HttpError("notFound", "no such project");
  return r[0];
}

async function projectResponse(db: Db, projectId: string): Promise<Response> {
  const [p] = await toProjects(db, [await loadProject(db, projectId)]);
  return json(200, p);
}

/** The database refused a credit or budget write: say why. (Nothing here can push total credit or a budget past the safe range: moves leave the total alone, and a budget is at most the total.) */
function creditWriteError(e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("unassigned_credit")) throw new HttpError("conflict", "the organization doesn't have that much unassigned credit");
  if (msg.includes("over-allocation")) throw new HttpError("conflict", "the budget would be below its allocations");
  if (msg.includes("budget BETWEEN")) throw new HttpError("conflict", "the project's budget isn't that large");
  throw e;
}

async function batch(db: Db, stmts: Stmt[]): Promise<void> {
  try {
    await db.batch(stmts);
  } catch (e) {
    creditWriteError(e);
  }
}

function projectName(x: unknown): string {
  if (typeof x !== "string") throw new HttpError("badRequest", "a project name is a string");
  const name = x.trim();
  if (name.length < 1 || name.length > MAX_PROJECT_NAME_LENGTH) throw new HttpError("badRequest", `a project name has 1 to ${MAX_PROJECT_NAME_LENGTH} characters`);
  return name;
}

function time(x: unknown, what: string): number {
  if (!isIsoTime(x)) throw new HttpError("badRequest", `${what} is an ISO-8601 UTC time`);
  return Date.parse(x);
}

function policyPatch(x: unknown): Partial<ProjectPolicy> {
  const r = validatePolicyPatch(x);
  if (!r.ok) throw new HttpError("badRequest", r.reason);
  return r.value;
}

function labels(x: unknown): ProjectLabels | null {
  const r = validateLabels(x);
  if (!r.ok) throw new HttpError("badRequest", r.reason);
  return r.value;
}

/** What to store for a policy: the fields that differ from the defaults, without the reserve (its own column). */
function storedPolicy(p: ProjectPolicy): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === "finalSaveReserveMinutes") continue;
    if (JSON.stringify(v) !== JSON.stringify((DEFAULT_POLICY as Record<string, unknown>)[k])) out[k] = v;
  }
  return JSON.stringify(out);
}

/** The same reference already credited this organization a different amount (G02-2): nothing is written. */
export class CreditReferenceConflict extends Error {}

/**
 * A credit reference as typed by an operator, in the one form that is both its key and what is stored: trimmed,
 * inner whitespace collapsed to single spaces, upper-cased. So "WIRE 7", " wire 7" and "Wire\t 7" are one
 * reference. Empty after that is no reference.
 */
export function normalizeCreditReference(reference: string): string {
  return reference.trim().replace(/\s+/g, " ").toUpperCase();
}

/** 0006's opening balance, normalized: written only by that migration, so never an operator's reference. */
const OPENING_BALANCE_REFERENCE = normalizeCreditReference("opening balance: project budgets before credit accounting");

/**
 * Operators add credit to an organization (an invoice, a purchase order, a wire): never over HTTP. One batch:
 * the credit event, then both balances, moved only for this call's own new event. The reference is the
 * credit's key, once per organization (0039; Codex audit G02-2): the same reference and amount again is a
 * replay, which credits nothing and returns the organization as it is; the same reference with another amount
 * throws CreditReferenceConflict. The reference is normalized first (normalizeCreditReference), so case and
 * spacing typed by hand don't make a second credit.
 */
export async function addOrgCredit(db: Db, orgId: string, amount: number, reference: string, nowMs: number): Promise<Organization> {
  if (!Number.isSafeInteger(amount) || amount < 1) throw new RangeError("amount must be a positive safe integer");
  if (typeof reference !== "string") throw new RangeError("reference: 1 to 200 characters");
  // (a lone surrogate is bound to the database as U+FFFD, so two different ones would be one key)
  if (/[\uD800-\uDFFF]/u.test(reference)) throw new RangeError("reference: not well-formed text");
  // (the key and the stored form are the same normalized reference, checked after normalizing)
  reference = normalizeCreditReference(reference);
  if (reference.length < 1 || reference.length > MAX_CREDIT_REFERENCE_LENGTH) throw new RangeError("reference: 1 to 200 characters");
  // (no control character: a NUL in particular, which SQLite's text functions stop at, so the
  // database could not compare or check what follows it)
  // (C1 controls too: U+0085 is whitespace to neither trim() nor \s, so "WIRE\u00857" would be a second key)
  if (/[\u0000-\u001f\u007f-\u009f]/.test(reference)) throw new RangeError("reference: no control characters");
  // (references written by code: 0027's stripe: and manual: credits, 0006's opening balance; typed in
  // another case they'd be a second key for the same credit)
  if (/^(STRIPE|MANUAL):/.test(reference) || reference === OPENING_BALANCE_REFERENCE) throw new RangeError("reference: reserved for credits written by code");
  const exists = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM orgs WHERE id = ?`, [orgId]);
  if (exists[0]?.n !== 1) throw new RangeError("no such organization");
  const r = await db.batch(creditStatements(newId("creditEvent"), orgId, amount, reference, nowMs));
  if (r[0]!.changes !== 1) {
    const kept = await db.all<{ amount: number }>(`SELECT amount FROM credit_events WHERE kind = 'credit' AND org_id = ? AND reference = ?`, [orgId, reference]);
    if (kept[0]?.amount !== amount) throw new CreditReferenceConflict("that reference already credited this organization a different amount");
  }
  const o = await db.all<OrgRow>(`SELECT ${ORG_COLUMNS} FROM orgs WHERE id = ?`, [orgId]);
  return toOrg(o[0]!);
}

/**
 * addOrgCredit's one batch: the credit event, only if the reference is new for this organization (a racing
 * replay writes nothing), then both balances, moved only when that insert itself added the event. changes()
 * is the insert's own count, so an id that happened to name an older event can't move a balance (Codex
 * review of 3ff5799f, 1). Exported for that test.
 */
export function creditStatements(id: string, orgId: string, amount: number, reference: string, nowMs: number): Stmt[] {
  return [
    {
      sql: `INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms)
            SELECT ?, ?, 'credit', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM credit_events WHERE kind = 'credit' AND org_id = ? AND reference = ?)`,
      params: [id, orgId, amount, reference, nowMs, orgId, reference],
    },
    {
      sql: `UPDATE orgs SET unassigned_credit = unassigned_credit + ?, total_credit = total_credit + ?
            WHERE id = ? AND changes() = 1 AND EXISTS (SELECT 1 FROM credit_events WHERE id = ? AND org_id = ? AND reference = ? AND amount = ?)`,
      params: [amount, amount, orgId, id, orgId, reference, amount],
    },
  ];
}

const creditEventId = () => newId("creditEvent");

export const PROJECT_HANDLERS: Handlers = {
  async getOrg(ctx: Ctx) {
    const r = await ctx.deps.db.all<OrgRow>(`SELECT ${ORG_COLUMNS} FROM orgs WHERE id = ?`, [ctx.params.orgId as string]);
    if (!r[0]) throw new HttpError("notFound", "no such organization");
    return json(200, toOrg(r[0]));
  },

  async listProjects(ctx: Ctx) {
    const { db } = ctx.deps;
    const rows = await db.all<ProjectRow>(
      `SELECT ${PROJECT_COLUMNS} FROM projects WHERE org_id = ? AND id > ? ORDER BY id LIMIT ?`,
      [ctx.params.orgId as string, ctx.query.get("cursor") ?? "", PROJECTS_PAGE_SIZE + 1],
    );
    const page = rows.slice(0, PROJECTS_PAGE_SIZE);
    return json(200, { items: await toProjects(db, page), next: rows.length > PROJECTS_PAGE_SIZE ? (page.at(-1)?.id ?? null) : null });
  },

  async createProject(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const orgId = ctx.params.orgId as string;
    const b = ctx.body;
    const name = projectName(b.name);
    const starts = time(b.startsAt, "startsAt");
    const ends = time(b.endsAt, "endsAt");
    if (!(ends > starts)) throw new HttpError("badRequest", "endsAt must be after startsAt");
    const budget = b.budget;
    if (!isNonNegativeMicros(budget)) throw new HttpError("badRequest", "budget is a non-negative whole number of micro-dollars");
    const policy = mergePolicy(DEFAULT_POLICY, b.policy === undefined ? {} : policyPatch(b.policy));
    const lab = b.labels === undefined ? null : labels(b.labels);
    const id = newId("project");
    const t = now();
    const stmts: Stmt[] = [
      // the budget comes out of the organization's unassigned credit (the CHECK refuses an overdraft)
      { sql: `UPDATE orgs SET unassigned_credit = unassigned_credit - ? WHERE id = ?`, params: [budget, orgId] },
      {
        sql: `INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, final_save_reserve_minutes, policy_json, labels_json, created_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [id, orgId, name, starts, ends, budget, policy.finalSaveReserveMinutes, storedPolicy(policy), lab === null ? null : JSON.stringify(lab), t],
      },
    ];
    if (budget > 0) {
      stmts.push({ sql: `INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms) VALUES (?, ?, 'to_project', ?, ?, ?)`, params: [creditEventId(), orgId, budget, id, t] });
    }
    await batch(db, stmts);
    return projectResponse(db, id);
  },

  async getProject(ctx: Ctx) {
    return projectResponse(ctx.deps.db, ctx.params.projectId as string);
  },

  async updateProject(ctx: Ctx) {
    const { db } = ctx.deps;
    const p = await loadProject(db, ctx.params.projectId as string);
    const b = ctx.body;
    const name = b.name === undefined ? p.name : projectName(b.name);
    const starts = b.startsAt === undefined ? p.starts_ms : time(b.startsAt, "startsAt");
    const ends = b.endsAt === undefined ? p.ends_ms : time(b.endsAt, "endsAt");
    if (!(ends > starts)) throw new HttpError("badRequest", "endsAt must be after startsAt");
    const policy = b.policy === undefined ? policyOf(p) : mergePolicy(policyOf(p), policyPatch(b.policy));
    const lab = b.labels === undefined ? p.labels_json : (() => {
      const l = labels(b.labels);
      return l === null ? null : JSON.stringify(l);
    })();
    await batch(db, [
      {
        sql: `UPDATE projects SET name = ?, starts_ms = ?, ends_ms = ?, final_save_reserve_minutes = ?, policy_json = ?, labels_json = ? WHERE id = ?`,
        params: [name, starts, ends, policy.finalSaveReserveMinutes, storedPolicy(policy), lab, p.id],
      },
    ]);
    return projectResponse(db, p.id);
  },

  async moveProjectBudget(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const p = await loadProject(db, ctx.params.projectId as string);
    // money moves only for someone who owns the organization, not just the project
    const org = await db.all<{ role: string }>(`SELECT role FROM org_members WHERE org_id = ? AND user_id = ?`, [p.org_id, ctx.userId]);
    if (org[0]?.role !== "owner") throw new HttpError("forbidden", "only an owner of the organization moves credit");
    const amount = ctx.body.amount;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount === 0) {
      throw new HttpError("badRequest", "amount is a non-zero whole number of micro-dollars (negative returns credit to the organization)");
    }
    await batch(db, [
      { sql: `UPDATE orgs SET unassigned_credit = unassigned_credit - ? WHERE id = ?`, params: [amount, p.org_id] },
      { sql: `UPDATE projects SET budget = budget + ? WHERE id = ?`, params: [amount, p.id] },
      {
        sql: `INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms) VALUES (?, ?, ?, ?, ?, ?)`,
        params: [creditEventId(), p.org_id, amount > 0 ? "to_project" : "from_project", Math.abs(amount), p.id, now()],
      },
    ]);
    return projectResponse(db, p.id);
  },
};
