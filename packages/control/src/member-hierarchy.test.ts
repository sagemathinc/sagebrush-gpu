// The member hierarchy on every write path (Codex audit G04): a manager may change, move between
// teams, allocate to or remove members and assistants only, and only an owner may do any of that to
// a manager or an owner. Each write re-checks the target's role in the write itself, so a promotion
// between the check and the write makes it a conflict.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PROJECT_ROLES, manageableRoles, type Team } from "@sbgpu/api";
import { stmt, type Db } from "./db.ts";
import { addMember, call, code, person, world, type World } from "./testing/world.ts";

const MP = (w: World) => `/v1/projects/${w.projectId}/members`;
const TP = (w: World) => `/v1/projects/${w.projectId}/teams`;
const teamOf = async (w: World, id: string) => (await w.db.all<{ t: string | null }>(`SELECT team_id AS t FROM members WHERE id = ?`, [id]))[0]!.t;
const roleOf = async (w: World, id: string) => (await w.db.all<{ r: string; s: string }>(`SELECT role AS r, status AS s FROM members WHERE id = ?`, [id]))[0]!;
const allocationOf = async (w: World, id: string) =>
  (await w.db.all<{ a: number }>(`SELECT amount AS a FROM allocations WHERE holder_kind = 'member' AND holder_id = ?`, [id]))[0]!.a;

/** Before the request's write, another request runs `sql` (a concurrent change by an owner). */
function beforeTheWrite(w: World, ...sql: ReturnType<typeof stmt>[]) {
  const inner: Db = w.deps.db;
  w.deps.db = {
    ...inner,
    async batch(stmts) {
      w.deps.db = inner;
      await inner.batch(sql);
      return inner.batch(stmts);
    },
  };
}

test("manageableRoles: an owner manages every role, a manager members and assistants, nobody else anyone", () => {
  assert.deepEqual(manageableRoles("owner"), [...PROJECT_ROLES]);
  assert.deepEqual(manageableRoles("manager"), ["member", "assistant"]);
  assert.deepEqual(manageableRoles("assistant"), []);
  assert.deepEqual(manageableRoles("member"), []);
  assert.deepEqual(manageableRoles("admin" as never), []);
});

// ---------------------------------------------------------------- G04-2: allocations

test("G04-2: a manager can't change an owner's or a manager's allocation; an owner can; members and assistants as before", async () => {
  const w = await world({ budget: 1000 });
  const mgr = await person(w, "mgr@example.com", "manager");
  const own = await person(w, "own@example.com", "owner");
  const other = await addMember(w, "m2@example.com", "manager");
  const asst = await addMember(w, "a@example.com", "assistant");
  const mem = await addMember(w, "m@example.com", "member");
  const put = (cookie: string, id: string, amount: number) => call(w, "PUT", `${MP(w)}/${id}/allocation`, { cookie, body: { amount } });
  for (const id of [own.memberId, other]) {
    const r = await put(mgr.cookie, id, 100);
    assert.equal(code(r), "forbidden", id);
    assert.equal(await allocationOf(w, id), 0, "unchanged");
  }
  for (const id of [asst, mem]) assert.equal((await put(mgr.cookie, id, 10)).res.status, 200, id);
  for (const id of [other, mgr.memberId, asst]) assert.equal((await put(own.cookie, id, 20)).res.status, 200, id);
  assert.deepEqual([await allocationOf(w, other), await allocationOf(w, asst), await allocationOf(w, mem)], [20, 20, 10]);
});

test("G04-2/3: a target promoted between a manager's check and the write: the allocation is a conflict and unchanged", async () => {
  const w = await world({ budget: 1000 });
  const mgr = await person(w, "mgr@example.com", "manager");
  const mem = await addMember(w, "m@example.com", "member");
  beforeTheWrite(w, stmt(`UPDATE members SET role = 'manager' WHERE id = ?`, mem));
  const r = await call(w, "PUT", `${MP(w)}/${mem}/allocation`, { cookie: mgr.cookie, body: { amount: 50 } });
  assert.deepEqual([code(r), r.json.error?.message], ["conflict", "that member changed meanwhile; reload and try again"]);
  assert.equal(await allocationOf(w, mem), 0);
});

// ---------------------------------------------------------------- G04-3: update and remove

test("G04-3: a member promoted to manager between a manager's check and the write: update and remove are conflicts, nothing written", async () => {
  for (const op of ["rename", "role", "team", "remove"] as const) {
    const w = await world();
    const mgr = await person(w, "mgr@example.com", "manager");
    const own = await person(w, "own@example.com", "owner");
    const t = (await call(w, "POST", TP(w), { cookie: own.cookie, body: { name: "T" } })).json as unknown as Team;
    const mem = await addMember(w, "m@example.com", "member");
    beforeTheWrite(w, stmt(`UPDATE members SET role = 'manager' WHERE id = ?`, mem));
    const r =
      op === "remove"
        ? await call(w, "DELETE", `${MP(w)}/${mem}`, { cookie: mgr.cookie })
        : await call(w, "PATCH", `${MP(w)}/${mem}`, { cookie: mgr.cookie, body: op === "rename" ? { name: "X" } : op === "role" ? { role: "assistant" } : { teamId: t.id } });
    assert.deepEqual([code(r), r.json.error?.message], ["conflict", "that member changed meanwhile; reload and try again"], op);
    assert.deepEqual({ ...(await roleOf(w, mem)) }, { r: "manager", s: "invited" }, op);
    assert.equal(await teamOf(w, mem), null, op);
  }
});

test("G04-3: removed between the check and the write, or re-invited: a stale status is a conflict too", async () => {
  const w = await world();
  const own = await person(w, "own@example.com", "owner");
  const mem = await addMember(w, "m@example.com", "member");
  beforeTheWrite(w, stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, mem));
  const r = await call(w, "PATCH", `${MP(w)}/${mem}`, { cookie: own.cookie, body: { name: "X" } });
  assert.equal(code(r), "conflict");
  assert.equal((await w.db.all<{ n: string | null }>(`SELECT name AS n FROM members WHERE id = ?`, [mem]))[0]!.n, null);
});

test("G04-3: with no concurrent change, a manager still updates and removes members and assistants, and an owner anyone", async () => {
  const w = await world();
  const mgr = await person(w, "mgr@example.com", "manager");
  const own = await person(w, "own@example.com", "owner");
  const a = await addMember(w, "a@example.com", "assistant");
  const m = await addMember(w, "m@example.com", "member");
  const other = await addMember(w, "m2@example.com", "manager");
  assert.equal((await call(w, "PATCH", `${MP(w)}/${a}`, { cookie: mgr.cookie, body: { role: "member" } })).res.status, 200);
  assert.equal((await call(w, "DELETE", `${MP(w)}/${m}`, { cookie: mgr.cookie })).res.status, 200);
  assert.equal(code(await call(w, "DELETE", `${MP(w)}/${other}`, { cookie: mgr.cookie })), "forbidden");
  assert.equal((await call(w, "DELETE", `${MP(w)}/${other}`, { cookie: own.cookie })).res.status, 200);
});

// ---------------------------------------------------------------- G04-1: teams

test("G04-1: a manager can't put an owner or a manager in a team, move one between teams, or take one out", async () => {
  const w = await world();
  const mgr = await person(w, "mgr@example.com", "manager");
  const own = await person(w, "own@example.com", "owner");
  const other = await addMember(w, "m2@example.com", "manager");
  const mem = await addMember(w, "m@example.com", "member");
  const create = (cookie: string, body: unknown) => call(w, "POST", TP(w), { cookie, body });
  // create: with an owner or a manager listed
  for (const id of [own.memberId, other, mgr.memberId]) {
    const r = await create(mgr.cookie, { name: `T-${id}`, memberIds: [mem, id] });
    assert.equal(code(r), "forbidden", id);
  }
  assert.equal(await teamOf(w, mem), null, "nothing written");
  // the owner builds two teams: A with the owner, the other manager and a member; B empty
  const A = (await create(own.cookie, { name: "A", memberIds: [own.memberId, other, mem] })).json as unknown as Team;
  const B = (await create(own.cookie, { name: "B" })).json as unknown as Team;
  const patch = (cookie: string, t: Team, memberIds: string[]) => call(w, "PATCH", `${TP(w)}/${t.id}`, { cookie, body: { memberIds } });
  // leaving the owner out of A's list, moving the manager into B, deleting A: all refused, nothing changes
  assert.equal(code(await patch(mgr.cookie, A, [other, mem])), "forbidden");
  assert.equal(code(await patch(mgr.cookie, B, [other])), "forbidden");
  assert.equal(code(await call(w, "DELETE", `${TP(w)}/${A.id}`, { cookie: mgr.cookie })), "forbidden");
  assert.deepEqual([await teamOf(w, own.memberId), await teamOf(w, other), await teamOf(w, mem)], [A.id, A.id, A.id]);
  // listing them where they already are changes nothing for them: allowed, and the member moves out
  assert.equal((await patch(mgr.cookie, A, [own.memberId, other])).res.status, 200);
  assert.deepEqual([await teamOf(w, own.memberId), await teamOf(w, other), await teamOf(w, mem)], [A.id, A.id, null]);
  // members and assistants: a manager moves them freely; an owner moves anyone
  assert.equal((await patch(mgr.cookie, B, [mem])).res.status, 200);
  assert.equal((await patch(own.cookie, B, [mem, other])).res.status, 200);
  assert.deepEqual([await teamOf(w, other), await teamOf(w, mem)], [B.id, B.id]);
  assert.equal((await call(w, "DELETE", `${TP(w)}/${A.id}`, { cookie: own.cookie })).res.status, 200);
});

test("G04-1: a member promoted between a manager's team check and the write: create, replace and delete are conflicts", async () => {
  const cases = ["create", "add", "drop", "delete"] as const;
  for (const op of cases) {
    const w = await world();
    const mgr = await person(w, "mgr@example.com", "manager");
    const own = await person(w, "own@example.com", "owner");
    const mem = await addMember(w, "m@example.com", "member");
    const T = (await call(w, "POST", TP(w), { cookie: own.cookie, body: { name: "T", memberIds: op === "add" || op === "create" ? [] : [mem] } })).json as unknown as Team;
    beforeTheWrite(w, stmt(`UPDATE members SET role = 'manager' WHERE id = ?`, mem));
    const r =
      op === "create"
        ? await call(w, "POST", TP(w), { cookie: mgr.cookie, body: { name: "U", memberIds: [mem] } })
        : op === "add"
          ? await call(w, "PATCH", `${TP(w)}/${T.id}`, { cookie: mgr.cookie, body: { memberIds: [mem] } })
          : op === "drop"
            ? await call(w, "PATCH", `${TP(w)}/${T.id}`, { cookie: mgr.cookie, body: { memberIds: [] } })
            : await call(w, "DELETE", `${TP(w)}/${T.id}`, { cookie: mgr.cookie });
    assert.deepEqual([code(r), r.json.error?.message], ["conflict", "a member changed meanwhile; reload and try again"], op);
    assert.equal(await teamOf(w, mem), op === "add" || op === "create" ? null : T.id, op);
    assert.equal((await w.db.all(`SELECT 1 FROM teams WHERE name = 'U'`)).length, 0, op);
  }
});

test("G04-1: an owner's team writes take no guard and still work for any role", async () => {
  const w = await world();
  const own = await person(w, "own@example.com", "owner");
  const mgr = await addMember(w, "mgr@example.com", "manager");
  const T = (await call(w, "POST", TP(w), { cookie: own.cookie, body: { name: "T", memberIds: [own.memberId, mgr] } })).json as unknown as Team;
  assert.equal((await call(w, "PATCH", `${TP(w)}/${T.id}`, { cookie: own.cookie, body: { memberIds: [] } })).res.status, 200);
  assert.deepEqual([await teamOf(w, own.memberId), await teamOf(w, mgr)], [null, null]);
});

test("a team's allocation follows the hierarchy: a manager can't set it while an owner or a manager is in the team (also under a concurrent move)", async () => {
  const w = await world({ budget: 1000 });
  const mgr = await person(w, "mgr@example.com", "manager");
  const own = await person(w, "own@example.com", "owner");
  const mem = await addMember(w, "m@example.com", "member");
  const put = (cookie: string, t: Team, amount: number) => call(w, "PUT", `${TP(w)}/${t.id}/allocation`, { cookie, body: { amount } });
  const amountOf = async (t: Team) => (await w.db.all<{ a: number }>(`SELECT amount AS a FROM allocations WHERE id = ?`, [t.allocationId]))[0]!.a;
  const withOwner = (await call(w, "POST", TP(w), { cookie: own.cookie, body: { name: "O", memberIds: [own.memberId, mem] } })).json as unknown as Team;
  const plain = (await call(w, "POST", TP(w), { cookie: own.cookie, body: { name: "P" } })).json as unknown as Team;
  assert.equal(code(await put(mgr.cookie, withOwner, 100)), "forbidden");
  assert.equal(await amountOf(withOwner), 0);
  assert.equal((await put(own.cookie, withOwner, 100)).res.status, 200, "an owner may");
  assert.equal((await put(mgr.cookie, plain, 50)).res.status, 200, "a team of members and assistants is a manager's");
  // an owner moves into the plain team between the manager's check and the write: a conflict, unchanged
  beforeTheWrite(w, stmt(`UPDATE members SET team_id = ? WHERE id = ?`, plain.id, own.memberId));
  const r = await put(mgr.cookie, plain, 70);
  assert.deepEqual([code(r), r.json.error?.message], ["conflict", "a member changed meanwhile; reload and try again"]);
  assert.equal(await amountOf(plain), 50);
});
