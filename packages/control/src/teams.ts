// Teams of a project: list, create, change (name, members), delete, and set the team's
// allocation. A member belongs to at most one team. The database (migrations/0005) keeps
// a member's team a live team of its project, caps a project at 200 live teams, and keeps
// deleted teams on record without members.

import { PROJECT_ROLES, isNonNegativeMicros, manageableRoles, newId, projectRoleAtLeast, toIso, type Allocation, type ProjectRole, type Team } from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { D1_MAX_BOUND_PARAMETERS, chunks, type Db, type Stmt } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { TARGET_CHANGED, committedMessage } from "./members.ts";

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

/**
 * The first statement of every write to a team: a no-op that a deleted team refuses
 * (teams_tombstone_fixed), so a team deleted between our check and our write makes the
 * whole batch a conflict instead of a write to a tombstone.
 */
function live(team: TeamRow): Stmt {
  return { sql: `UPDATE teams SET name = name WHERE id = ? AND project_id = ?`, params: [team.id, team.project_id] };
}

/** Statements that put the given members in `teamId`, each within D1's parameter cap. */
function joinTeam(teamId: string, projectId: string, ids: string[]): Stmt[] {
  return chunks(ids, ID_CHUNK).map((part) => ({
    sql: `UPDATE members SET team_id = ? WHERE project_id = ? AND id IN (${placeholders(part.length)})`,
    params: [teamId, projectId, ...part],
  }));
}

export const MAX_TEAMS_PER_PROJECT = 200;
export const MAX_TEAM_NAME_LENGTH = 100;
export const MAX_TEAM_MEMBERS_PER_REQUEST = 500;

interface TeamRow {
  id: string;
  project_id: string;
  name: string;
  created_ms: number;
  allocation_id: string;
}

const TEAM_SELECT = `SELECT t.id, t.project_id, t.name, t.created_ms, a.id AS allocation_id
  FROM teams t JOIN allocations a ON a.project_id = t.project_id AND a.holder_kind = 'team' AND a.holder_id = t.id`;

/** Ids per IN-list, leaving room for a statement's other parameters (D1 allows 100 in all). */
const ID_CHUNK = D1_MAX_BOUND_PARAMETERS - 2;

/**
 * Teams as the API returns them: a member COUNT per team, never the member ids (a team
 * can grow without bound; its members are listed, paged, by listMembers?teamId=).
 */
async function toTeams(db: Db, rows: TeamRow[]): Promise<Team[]> {
  const counts = new Map<string, number>();
  for (const ids of chunks(rows.map((r) => r.id), ID_CHUNK)) {
    const r = await db.all<{ team_id: string; n: number }>(
      `SELECT team_id, COUNT(*) AS n FROM members WHERE team_id IN (${placeholders(ids.length)}) AND status <> 'removed' GROUP BY team_id`,
      ids,
    );
    for (const x of r) counts.set(x.team_id, x.n);
  }
  return rows.map((r) => ({
    id: r.id,
    projectId: r.project_id,
    name: r.name,
    memberCount: counts.get(r.id) ?? 0,
    allocationId: r.allocation_id,
    createdAt: toIso(r.created_ms),
  }));
}

async function loadTeam(db: Db, projectId: string, teamId: string): Promise<TeamRow> {
  const r = await db.all<TeamRow>(`${TEAM_SELECT} WHERE t.project_id = ? AND t.id = ? AND t.deleted_ms IS NULL`, [projectId, teamId]);
  if (!r[0]) throw new HttpError("notFound", "no such team");
  return r[0];
}

/** The database refused a write because of an invariant: say which. */
export function teamWriteError(e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("over-allocation")) throw new HttpError("conflict", "allocations would exceed the project budget");
  if (msg.includes("committed:")) throw new HttpError("conflict", committedMessage(msg));
  if (msg.includes("team-cap")) throw new HttpError("conflict", `a project has at most ${MAX_TEAMS_PER_PROJECT} teams`);
  if (msg.includes("teams_live_name")) throw new HttpError("conflict", "a team with that name exists");
  // the team was deleted between the check and the write
  if (msg.includes("team:")) throw new HttpError("conflict", "the team was deleted");
  // a member's role changed between the check and the write (teamGuards)
  if (msg.includes(TARGET_CHANGED)) throw new HttpError("conflict", "a member changed meanwhile; reload and try again");
  throw e;
}

async function batch(db: Db, stmts: Stmt[]): Promise<void> {
  try {
    await db.batch(stmts);
  } catch (e) {
    teamWriteError(e);
  }
}

function teamName(x: unknown): string {
  if (typeof x !== "string") throw new HttpError("badRequest", "a team name is a string");
  const name = x.trim();
  if (name.length < 1 || name.length > MAX_TEAM_NAME_LENGTH) {
    throw new HttpError("badRequest", `a team name has 1 to ${MAX_TEAM_NAME_LENGTH} characters`);
  }
  return name;
}

/**
 * The roles `actor` may NOT move between teams, as SQL literals (a closed list, never user text), or
 * null when there are none (an owner manages everyone).
 */
function unmanaged(actor: ProjectRole): string | null {
  const may = new Set<string>(manageableRoles(actor));
  const not = PROJECT_ROLES.filter((r) => !may.has(r));
  if (not.length === 0) return null;
  for (const r of not) if (!/^[a-z]+$/.test(r)) throw new Error("a role is a lower-case word");
  return not.map((r) => `'${r}'`).join(",");
}

/**
 * Team membership follows the member hierarchy (Codex audit G04-1): a team write may not change the
 * team of anyone the caller may not manage (a manager: owners and managers). Listing such a person
 * already in the team changes nothing and is allowed; adding one, moving one from another team, or
 * leaving one out of a replaced list (or deleting their team) is refused. Checked once on read (a
 * clear 403) and again by the batch's own first statements (teamGuards), so a promotion between the
 * two makes the write a conflict.
 */
async function checkTeamWrite(db: Db, actor: ProjectRole, projectId: string, teamId: string, listed: string[], replaces: boolean): Promise<string[]> {
  const not = unmanaged(actor);
  if (not === null) return [];
  const keepers: string[] = [];
  if (replaces) {
    const inTeam = await db.all<{ id: string }>(
      `SELECT id FROM members WHERE project_id = ? AND team_id = ? AND status <> 'removed' AND role IN (${not})`,
      [projectId, teamId],
    );
    const list = new Set(listed);
    if (inTeam.some((m) => !list.has(m.id))) throw new HttpError("forbidden", "your role doesn't allow changing an owner's or manager's team");
    keepers.push(...inTeam.map((m) => m.id));
    if (keepers.length > ID_CHUNK - 2) throw new HttpError("conflict", "too many owners and managers in this team to check at once");
  }
  for (const part of chunks(listed, ID_CHUNK)) {
    const moved = await db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM members WHERE project_id = ? AND id IN (${placeholders(part.length)}) AND role IN (${not}) AND team_id IS NOT ?`,
      [projectId, ...part, teamId],
    );
    if ((moved[0]?.n ?? 0) > 0) throw new HttpError("forbidden", "your role doesn't allow changing an owner's or manager's team");
  }
  return keepers;
}

/**
 * The same rule as checkTeamWrite, in the write itself: each statement refuses the whole batch (as
 * TARGET_CHANGED) if, now, a listed person outside the caller's reach would change team, or (for a
 * replaced list or a delete) one in the team would leave it. Empty for an owner.
 */
export function teamGuards(actor: ProjectRole, projectId: string, teamId: string, listed: string[], keepers: string[] | null): Stmt[] {
  const not = unmanaged(actor);
  if (not === null) return [];
  const out: Stmt[] = [];
  if (keepers !== null) {
    const keep = keepers.length === 0 ? "" : ` AND id NOT IN (${placeholders(keepers.length)})`;
    out.push({
      sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM members WHERE project_id = ? AND team_id = ? AND status <> 'removed' AND role IN (${not})${keep})
        THEN json('a member changed') END`,
      params: [projectId, teamId, ...keepers],
    });
  }
  for (const part of chunks(listed, ID_CHUNK)) {
    out.push({
      sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM members WHERE project_id = ? AND id IN (${placeholders(part.length)}) AND role IN (${not}) AND team_id IS NOT ?)
        THEN json('a member changed') END`,
      params: [projectId, ...part, teamId],
    });
  }
  return out;
}

/** Distinct member ids, each a member (not removed) of the project. */
async function memberIds(db: Db, projectId: string, x: unknown): Promise<string[]> {
  if (!Array.isArray(x) || x.length > MAX_TEAM_MEMBERS_PER_REQUEST || x.some((v) => typeof v !== "string")) {
    throw new HttpError("badRequest", `memberIds is a list of at most ${MAX_TEAM_MEMBERS_PER_REQUEST} member ids`);
  }
  const ids = [...new Set(x as string[])];
  let found = 0;
  for (const part of chunks(ids, ID_CHUNK)) {
    const r = await db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM members WHERE project_id = ? AND status <> 'removed' AND id IN (${placeholders(part.length)})`,
      [projectId, ...part],
    );
    found += r[0]?.n ?? 0;
  }
  if (found !== ids.length) throw new HttpError("badRequest", "memberIds names a member that isn't in this project");
  return ids;
}


export const TEAM_HANDLERS: Handlers = {
  async listTeams(ctx: Ctx) {
    const { db } = ctx.deps;
    const projectId = ctx.params.projectId as string;
    let rows: TeamRow[];
    if (projectRoleAtLeast(ctx.projectRole as ProjectRole, "assistant")) {
      rows = await db.all<TeamRow>(`${TEAM_SELECT} WHERE t.project_id = ? AND t.deleted_ms IS NULL ORDER BY t.name, t.id`, [projectId]);
    } else {
      // members see their own team only
      rows = await db.all<TeamRow>(
        `${TEAM_SELECT} WHERE t.project_id = ? AND t.deleted_ms IS NULL
           AND t.id = (SELECT team_id FROM members WHERE project_id = ? AND user_id = ? AND status = 'active')`,
        [projectId, projectId, ctx.userId],
      );
    }
    return json(200, { teams: await toTeams(db, rows) });
  },

  async createTeam(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const projectId = ctx.params.projectId as string;
    const name = teamName(ctx.body.name);
    const ids = ctx.body.memberIds === undefined ? [] : await memberIds(db, projectId, ctx.body.memberIds);
    const allocation = ctx.body.allocation === undefined ? 0 : ctx.body.allocation;
    if (!isNonNegativeMicros(allocation)) throw new HttpError("badRequest", "an allocation is a non-negative whole number of micro-dollars");
    const actor = ctx.projectRole as ProjectRole;
    const t = now();
    const id = newId("team");
    // (the new team's id: nobody is in it yet, so every listed person changes team)
    await checkTeamWrite(db, actor, projectId, id, ids, false);
    const stmts: Stmt[] = [
      ...teamGuards(actor, projectId, id, ids, null),
      { sql: `INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, ?, ?)`, params: [id, projectId, name, t] },
      {
        sql: `INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, ?, ?)`,
        params: [newId("allocation"), projectId, id, allocation, t],
      },
    ];
    stmts.push(...joinTeam(id, projectId, ids));
    await batch(db, stmts);
    const [team] = await toTeams(db, [await loadTeam(db, projectId, id)]);
    return json(200, team);
  },

  async updateTeam(ctx: Ctx) {
    const { db } = ctx.deps;
    const projectId = ctx.params.projectId as string;
    const team = await loadTeam(db, projectId, ctx.params.teamId as string);
    const stmts: Stmt[] = [live(team)];
    if (ctx.body.name !== undefined) {
      stmts.push({ sql: `UPDATE teams SET name = ? WHERE id = ? AND project_id = ?`, params: [teamName(ctx.body.name), team.id, projectId] });
    }
    if (ctx.body.memberIds !== undefined) {
      // the list replaces the team's membership
      // (in one batch: the hierarchy re-checked, everyone leaves, then the listed members join)
      const ids = await memberIds(db, projectId, ctx.body.memberIds);
      const actor = ctx.projectRole as ProjectRole;
      const keepers = await checkTeamWrite(db, actor, projectId, team.id, ids, true);
      stmts.push(...teamGuards(actor, projectId, team.id, ids, keepers));
      stmts.push({ sql: `UPDATE members SET team_id = NULL WHERE team_id = ? AND project_id = ?`, params: [team.id, projectId] });
      stmts.push(...joinTeam(team.id, projectId, ids));
    }
    await batch(db, stmts);
    const [out] = await toTeams(db, [await loadTeam(db, projectId, team.id)]);
    return json(200, out);
  },

  async deleteTeam(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const team = await loadTeam(db, ctx.params.projectId as string, ctx.params.teamId as string);
    // (deleting a team takes everyone out of it: refused if that includes someone the caller may not manage)
    const actor = ctx.projectRole as ProjectRole;
    await checkTeamWrite(db, actor, team.project_id, team.id, [], true);
    // members leave the team, its allocation's unspent part returns to the project, and it stays on record
    // (what it spent stays allocated, so the budget keeps covering it: 0023; refused while it has machines)
    // (live() refuses a team deleted meanwhile, so a second delete is a conflict)
    await batch(db, [
      live(team),
      ...teamGuards(actor, team.project_id, team.id, [], []),
      { sql: `UPDATE members SET team_id = NULL WHERE team_id = ? AND project_id = ?`, params: [team.id, team.project_id] },
      {
        sql: `UPDATE allocations SET amount = MIN(amount, MAX(0, (SELECT COALESCE(SUM(e.total), 0) FROM ledger_entries e WHERE e.allocation_id = allocations.id))), updated_ms = ?
              WHERE id = ? AND project_id = ?`,
        params: [now(), team.allocation_id, team.project_id],
      },
      { sql: `UPDATE teams SET deleted_ms = ? WHERE id = ? AND project_id = ?`, params: [now(), team.id, team.project_id] },
    ]);
    return json(200, { ok: true });
  },

  async setTeamAllocation(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const team = await loadTeam(db, ctx.params.projectId as string, ctx.params.teamId as string);
    const amount = ctx.body.amount;
    if (!isNonNegativeMicros(amount)) throw new HttpError("badRequest", "amount is a non-negative whole number of micro-dollars");
    // A team's allocation is its members' spending authority, so it follows the same hierarchy as a
    // member's own (G04-2): a manager may not set it while an owner or a manager is in the team. Checked
    // on read and again in the batch, as for a delete (everyone in the team counts; nobody is kept).
    const actor = ctx.projectRole as ProjectRole;
    await checkTeamWrite(db, actor, team.project_id, team.id, [], true);
    await batch(db, [
      live(team),
      ...teamGuards(actor, team.project_id, team.id, [], []),
      { sql: `UPDATE allocations SET amount = ?, updated_ms = ? WHERE id = ? AND project_id = ?`, params: [amount, now(), team.allocation_id, team.project_id] },
    ]);
    const a = await db.all<{ amount: number; updated_ms: number }>(`SELECT amount, updated_ms FROM allocations WHERE id = ?`, [team.allocation_id]);
    const out: Allocation = {
      id: team.allocation_id,
      projectId: team.project_id,
      holder: { kind: "team", teamId: team.id },
      amount: a[0]!.amount,
      updatedAt: toIso(a[0]!.updated_ms),
    };
    return json(200, out);
  },
};
