// The spend reads (spend.ts): the meters against the ledger's own billing and the contract's budget
// functions, who sees which meter, the spend CSV and the ledger's pages. Mock-only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, entrySplit, minuteCharge, newId, reserveCharge, reserveSeconds, type SpendMeter } from "@sbgpu/api";
import { stmt, type SqlValue } from "./db.ts";
import { accrueAll, closeAccrual, openAccrual } from "./ledger.ts";
import { LEDGER_PAGE_SIZE, meters, spendCsv } from "./spend.ts";
import { ORIGIN, T0, addMember, call, person, signIn, world, type World } from "./testing/world.ts";

const RATE = 1_200_000; // $1.20/h, the provider's
const MARGIN = 3000; // the seed org's
const MIN = 60_000;
let w: World;
beforeEach(async () => {
  w = await world();
});

const allocOf = async (holderId: string) => (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [holderId]))[0]!.id;
const reserve = (estimate = 0) => reserveSeconds(10, estimate); // (the seed project's final-save reserve: 10 min)
const machineRate = (rate = RATE) => ({ providerCostPerHour: rate, marginBps: MARGIN });

/** A running machine of `memberId` (paid from `allocationId`), its accrual open at `startMs`. */
async function running(memberId: string, allocationId: string, startMs = T0, rate = RATE, estimate = 0) {
  const id = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, save_estimate_seconds, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'X', 'running', 1, ?, ?)`,
      `m:${w.projectId}:${memberId}`, id, w.projectId, allocationId, memberId, estimate, startMs,
    ),
    ...openAccrual(id, { incarnation: 1, provider: "runpod", providerCostPerHour: rate, marginBps: MARGIN, startMs }),
  ]);
  return id;
}
const meterOf = async (allocationId: string, at: number) => (await meters(w.db, w.projectId, at, [allocationId]))[0]!;

// ---------------------------------------------------------------- the meter

test("meter, billing caught up: spent is the ledger; reserved is the contract's reserveCharge; remaining and the rate follow", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const alloc = await allocOf(mbr);
  await running(mbr, alloc);
  const at = T0 + 5 * MIN;
  await accrueAll(w.db, at);
  const m = await meterOf(alloc, at);
  const five = entrySplit(RATE, 60, MARGIN);
  assert.deepEqual(m.spent, { providerCost: 5 * five.providerCost, margin: 5 * five.margin, total: 5 * five.total });
  assert.equal(m.reserved, reserveCharge([machineRate()], reserve()));
  assert.equal(m.remaining, 50_000_000 - m.spent.total - m.reserved);
  assert.deepEqual(m.currentRatePerHour, entrySplit(RATE, 3600, MARGIN));
  assert.equal(m.asOf, new Date(at).toISOString());
  assert.deepEqual(m.holder, { kind: "member", memberId: mbr });
  assert.equal(m.amount, 50_000_000);
});

test("meter, billing delayed: the unbilled minutes are held back, so spent plus reserved is what it is once billed", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const alloc = await allocOf(mbr);
  await running(mbr, alloc);
  await accrueAll(w.db, T0); // (billed-through set at T0, nothing billed)
  const at = T0 + 5 * MIN + 30_000;
  const lagged = await meterOf(alloc, at);
  assert.equal(lagged.spent.total, 0);
  assert.equal(lagged.asOf, new Date(T0).toISOString(), "asOf: the last minute spent includes");
  await accrueAll(w.db, at);
  const billed = await meterOf(alloc, at);
  assert.equal(billed.spent.total, 5 * minuteCharge(machineRate(), 60));
  assert.equal(lagged.spent.total + lagged.reserved, billed.spent.total + billed.reserved, "never overstated: the same commitment");
  assert.equal(lagged.remaining, billed.remaining);
});

test("meter: the machine's own save estimate, when longer than the project's reserve, sizes the reserve", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const alloc = await allocOf(mbr);
  const id = await running(mbr, alloc);
  await accrueAll(w.db, T0);
  const before = await meterOf(alloc, T0);
  await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 6000 WHERE id = ?`, id)]);
  const after = await meterOf(alloc, T0);
  assert.equal(before.reserved, reserveCharge([machineRate()], reserve()));
  assert.equal(after.reserved, reserveCharge([machineRate()], reserve(6000)));
  assert.ok(after.reserved > before.reserved);
});

test("meter: a restart within the minute keeps that minute at its pinned (first) rate, as the ledger charges it", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 500_000_000 });
  const alloc = await allocOf(mbr);
  const id = await running(mbr, alloc, T0, 6 * RATE);
  await w.db.batch([
    ...closeAccrual(id, 1, T0 + 5 * MIN + 10_000),
    stmt(`UPDATE machines SET incarnation = 2 WHERE id = ?`, id),
    ...openAccrual(id, { incarnation: 2, provider: "runpod", providerCostPerHour: RATE, marginBps: MARGIN, startMs: T0 + 5 * MIN + 20_000 }),
  ]);
  const at = T0 + 5 * MIN + 30_000;
  await accrueAll(w.db, at); // (bills the five closed minutes)
  const m = await meterOf(alloc, at);
  // the mock's formula: reserveCharge at the open rate, plus the current minute's pinned difference
  const expected = reserveCharge([machineRate()], reserve()) + minuteCharge(machineRate(6 * RATE), 60) - minuteCharge(machineRate(), 60);
  assert.equal(m.reserved, expected);
});

test("meter: a stopped machine's unbilled minutes count exactly; once billed they're spent", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const alloc = await allocOf(mbr);
  const id = await running(mbr, alloc);
  await accrueAll(w.db, T0);
  await w.db.batch([...closeAccrual(id, 1, T0 + 3 * MIN), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id)]);
  const lagged = await meterOf(alloc, T0 + 4 * MIN);
  assert.equal(lagged.reserved, 3 * minuteCharge(machineRate(), 60));
  assert.deepEqual(lagged.currentRatePerHour, { providerCost: 0, margin: 0, total: 0 });
  await accrueAll(w.db, T0 + 4 * MIN);
  const billed = await meterOf(alloc, T0 + 4 * MIN);
  assert.deepEqual([billed.reserved, billed.spent.total], [0, 3 * minuteCharge(machineRate(), 60)]);
});

test("meter: a machine counts against the allocation it's charged to: a member's team machine is the team's, not theirs", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const team = newId("team");
  const teamAlloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, mbr),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?)`, teamAlloc, w.projectId, team, T0),
  ]);
  await running(mbr, teamAlloc);
  await accrueAll(w.db, T0);
  const own = await meterOf(await allocOf(mbr), T0);
  const theirs = await meterOf(teamAlloc, T0);
  assert.deepEqual([own.reserved, own.currentRatePerHour.total], [0, 0]);
  assert.equal(theirs.reserved, reserveCharge([machineRate()], reserve()));
});

test("meter: a machine stopped for an hour, then restarted, holds nothing for the stopped time (the same before and after the billing pass that bills nothing)", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 5_000_000 });
  const alloc = await allocOf(mbr);
  const id = await running(mbr, alloc);
  await w.db.batch(closeAccrual(id, 1, T0 + MIN));
  await accrueAll(w.db, T0 + MIN);
  // (restarted an hour later, billing not yet run since: the billed-through mark is still the first minute's end)
  await w.db.batch([stmt(`UPDATE machines SET incarnation = 2 WHERE id = ?`, id), ...openAccrual(id, { incarnation: 2, provider: "runpod", providerCostPerHour: RATE, marginBps: MARGIN, startMs: T0 + 61 * MIN })]);
  const at = T0 + 61 * MIN;
  const before = await meterOf(alloc, at);
  const report = await accrueAll(w.db, at);
  assert.equal(report.entries, 0, "the stopped hour bills nothing");
  const after = await meterOf(alloc, at);
  assert.deepEqual([before.reserved, before.remaining], [after.reserved, after.remaining]);
  assert.equal(before.reserved, reserveCharge([machineRate()], reserve()));
});

test("meter: a placement closed but not yet billed before a restart stays held, exactly, beside the new one's hold", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const alloc = await allocOf(mbr);
  const id = await running(mbr, alloc);
  // (its first minute closed but never billed, then a restart an hour later)
  await w.db.batch([
    ...closeAccrual(id, 1, T0 + MIN),
    stmt(`UPDATE machines SET incarnation = 2 WHERE id = ?`, id),
    ...openAccrual(id, { incarnation: 2, provider: "runpod", providerCostPerHour: RATE, marginBps: MARGIN, startMs: T0 + 61 * MIN }),
  ]);
  const m = await meterOf(alloc, T0 + 61 * MIN);
  assert.equal(m.reserved, reserveCharge([machineRate()], reserve()) + minuteCharge(machineRate(), 60));
});

test("meter: a machine started mid-minute, its first partial minute closed but not yet billed: held as the ledger will bill it (the same before and after billing)", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 5_000_000 });
  const alloc = await allocOf(mbr);
  await running(mbr, alloc, T0 + 30_000);
  const at = T0 + MIN;
  const before = await meterOf(alloc, at);
  await accrueAll(w.db, at);
  const after = await meterOf(alloc, at);
  assert.equal(after.spent.total, minuteCharge(machineRate(), 30), "the partial minute, billed");
  assert.deepEqual([before.reserved + before.spent.total, before.remaining], [after.reserved + after.spent.total, after.remaining]);
  assert.equal(before.remaining, 5_000_000 - minuteCharge(machineRate(), 30) - reserveCharge([machineRate()], reserve()));
});

test("meter: a credit near the safe range's end, with a reserve larger than the amount: the exact remaining (no intermediate sum past the range)", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 100_000 });
  const alloc = await allocOf(mbr);
  const credit = 9_007_199_254_690_991;
  await w.db.batch([adjustment(alloc, -credit)]);
  await running(mbr, alloc);
  const m = await meterOf(alloc, T0);
  assert.equal(m.reserved, reserveCharge([machineRate()], reserve()));
  assert.equal(m.remaining, 100_000 - m.reserved + credit);
});

test("meter: an earlier, dearer placement and a restart not yet billed: the old minute exact at its rate, the forward hold at the open one's (the same before and after billing)", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const alloc = await allocOf(mbr);
  const id = await running(mbr, alloc, T0, 6 * RATE);
  await w.db.batch([
    ...closeAccrual(id, 1, T0 + MIN),
    stmt(`UPDATE machines SET incarnation = 2 WHERE id = ?`, id),
    ...openAccrual(id, { incarnation: 2, provider: "runpod", providerCostPerHour: RATE, marginBps: MARGIN, startMs: T0 + 61 * MIN }),
  ]);
  const at = T0 + 62 * MIN;
  const before = await meterOf(alloc, at);
  assert.equal(before.reserved, 468_000); // 156,000 old + 26,000 new + 286,000 forward
  await accrueAll(w.db, at);
  const after = await meterOf(alloc, at);
  assert.deepEqual([after.spent.total, after.reserved], [182_000, 286_000]);
  assert.equal(before.remaining, after.remaining);
});

test("meter: a net credit (spent below zero) adds to what remains", async () => {
  const alloc = await allocOf(await addMember(w, "a@example.com", "member", { allocation: 1_000_000 }));
  await w.db.batch([adjustment(alloc, -500_000)]);
  const m = await meterOf(alloc, T0);
  assert.deepEqual([m.spent.total, m.reserved, m.remaining], [-500_000, 0, 1_500_000]);
});

test("meter: no machines: nothing reserved, the full amount remaining; an overspent allocation never goes below zero", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 1_000 });
  const alloc = await allocOf(mbr);
  assert.deepEqual(
    { ...(await meterOf(alloc, T0)), asOf: null },
    { allocationId: alloc, holder: { kind: "member", memberId: mbr }, amount: 1_000, spent: { providerCost: 0, margin: 0, total: 0 }, reserved: 0, remaining: 1_000, currentRatePerHour: { providerCost: 0, margin: 0, total: 0 }, storage: { usedBytes: 0, quotaBytes: DEFAULT_POLICY.storageQuotaBytesPerMember }, asOf: null },
  );
  await running(mbr, alloc);
  await accrueAll(w.db, T0 + 60 * MIN);
  assert.equal((await meterOf(alloc, T0 + 60 * MIN)).remaining, 0);
});

// ---------------------------------------------------------------- who sees what

test("getSpend: a member sees their own meter and their team's; assistant and above see all", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const team = newId("team");
  const other = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?), (?, ?, 'U', ?)`, team, w.projectId, T0, other, w.projectId, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, a.memberId),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, other, b.memberId),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?), (?, ?, 'team', ?, 0, ?)`, newId("allocation"), w.projectId, team, T0, newId("allocation"), w.projectId, other, T0),
  ]);
  const seen = async (cookie: string) =>
    ((await call(w, "GET", `/v1/projects/${w.projectId}/spend`, { cookie })).json.meters as SpendMeter[]).map((m) => (m.holder.kind === "member" ? m.holder.memberId : m.holder.teamId)).sort();
  assert.deepEqual(await seen(a.cookie), [a.memberId, team].sort());
  assert.deepEqual(await seen(b.cookie), [b.memberId, other].sort());
  const staff = await person(w, "s@example.com", "assistant");
  assert.deepEqual(await seen(staff.cookie), [a.memberId, b.memberId, staff.memberId, team, other].sort());
  // a removed member sees nothing (no longer a member of the project)
  await w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, a.memberId)]);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/spend`, { cookie: a.cookie })).res.status, 404);
});

// ---------------------------------------------------------------- the CSV

const csv = async (cookie: string, by: string) => {
  const res = await w.app.fetch(new Request(`${ORIGIN}/v1/projects/${w.projectId}/spend.csv?by=${by}`, { headers: { cookie } }));
  return { res, text: await res.text() };
};

test("spend.csv: by member, team and day, exact to the micro-dollar, with member text neutralised", async () => {
  const staff = await person(w, "s@example.com", "assistant");
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 2_000_000 });
  await w.db.batch([stmt(`UPDATE members SET name = '=HYPERLINK(1)' WHERE id = ?`, mbr)]);
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, ?, ?)`, team, w.projectId, " @team", T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, mbr),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 3000000, ?)`, newId("allocation"), w.projectId, team, T0),
  ]).catch(async () => {
    // (team names are trimmed by a CHECK: use a name that starts with the formula character itself)
    await w.db.batch([
      stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, ?, ?)`, team, w.projectId, "@team", T0),
      stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, mbr),
      stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 3000000, ?)`, newId("allocation"), w.projectId, team, T0),
    ]);
  });
  // a removed member (in the team), a deleted team, and another project's ledger entry: none of them appear
  const gone = await addMember(w, "gone@example.com", "member", { allocation: 0 });
  const dead = newId("team");
  const elsewhere = newId("project");
  await w.db.batch([
    stmt(`UPDATE members SET team_id = ?, status = 'removed' WHERE id = ?`, team, gone),
    stmt(`INSERT INTO teams (id, project_id, name, created_ms, deleted_ms) VALUES (?, ?, 'Deleted', ?, ?)`, dead, w.projectId, T0, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?)`, newId("allocation"), w.projectId, dead, T0),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, elsewhere, w.orgId, T0, T0 + 1, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', 'mbr_x', 0, ?)`, "alc_00000000000000000099", elsewhere, T0),
    stmt(
      `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
       VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, 5, 0, 5, ?)`,
      newId("ledgerEntry"), w.orgId, elsewhere, "alc_00000000000000000099", T0 + 86_400_000, T0,
    ),
  ]);
  const id = await running(mbr, await allocOf(team));
  await accrueAll(w.db, T0 + 2 * MIN);
  await w.db.batch([...closeAccrual(id, 1, T0 + 2 * MIN)]);
  const one = minuteCharge(machineRate(), 60);
  const split = entrySplit(RATE, 60, MARGIN);
  const usd = (n: number) => String(Number((n / 1e6).toFixed(6)));

  const byMember = await csv(staff.cookie, "member");
  assert.equal(byMember.res.status, 200);
  assert.match(byMember.res.headers.get("content-type")!, /^text\/csv/);
  const lines = byMember.text.split("\r\n");
  assert.equal(lines[0], "email,name,team,allocation_usd,provider_cost_usd,margin_usd,total_usd,remaining_usd");
  const row = lines.find((l) => l.startsWith("a@example.com,"))!;
  assert.equal(lines.some((l) => l.startsWith("gone@")), false, "a removed member isn't listed");
  assert.match(row, /^a@example\.com,'=HYPERLINK\(1\),'@team,2,0,0,0,2$/);

  const byTeam = (await csv(staff.cookie, "team")).text.split("\r\n");
  assert.equal(byTeam[0], "team,members,allocation_usd,provider_cost_usd,margin_usd,total_usd,remaining_usd");
  assert.equal(byTeam.some((l) => l.startsWith("Deleted")), false, "a deleted team isn't listed");
  assert.equal(byTeam[1], `'@team,1,3,${usd(2 * split.providerCost)},${usd(2 * split.margin)},${usd(2 * one)},${usd(3_000_000 - 2 * one)}`);

  const byDay = (await csv(staff.cookie, "day")).text.split("\r\n");
  assert.deepEqual(byDay.slice(0, 2), ["date_utc,provider_cost_usd,margin_usd,total_usd", `2027-02-01,${usd(2 * split.providerCost)},${usd(2 * split.margin)},${usd(2 * one)}`]);
  assert.equal(byDay.length, 3, "only this project's days");
  assert.equal(byDay.at(-1), "");

  for (const bad of ["", "week", "Member", "member%00"]) assert.equal((await csv(staff.cookie, bad)).res.status, 400, bad);
  // a member can't read it
  assert.equal((await csv(await signIn(w, "a@example.com"), "member")).res.status, 403);
});

// ---------------------------------------------------------------- the ledger

test("ledger: managers only; newest first, in pages, every entry once; a malformed cursor is refused", async () => {
  const boss = await person(w, "m@example.com", "manager");
  const mbr = await person(w, "a@example.com", "member");
  const alloc = await allocOf(mbr.memberId);
  const n = 400; // (two full pages: the last one ends the listing)
  const ids: string[] = [];
  const stmts = [];
  for (let i = 0; i < n; i++) {
    const id = newId("ledgerEntry");
    ids.push(id);
    // (pairs share a creation time, so the keyset's second column matters)
    stmts.push(stmt(
      `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, note, created_ms)
       VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, ?, 0, ?, ?, ?)`,
      id, w.orgId, w.projectId, alloc, T0, -i, -i, i === 0 ? "=1+1" : null, T0 + Math.floor(i / 2),
    ));
  }
  for (let i = 0; i < stmts.length; i += 50) await w.db.batch(stmts.slice(i, i + 50));
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let lastKey: [number, string] | null = null;
  const sizes: number[] = [];
  do {
    const r = await call(w, "GET", `/v1/projects/${w.projectId}/ledger${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`, { cookie: boss.cookie });
    assert.equal(r.res.status, 200);
    const items = r.json.items as Array<{ id: string; createdAt: string; amount: { total: number }; note: string | null }>;
    sizes.push(items.length);
    for (const e of items) {
      const key: [number, string] = [Date.parse(e.createdAt), e.id];
      if (lastKey) assert.ok(key[0] < lastKey[0] || (key[0] === lastKey[0] && key[1] < lastKey[1]), "newest first, strictly");
      lastKey = key;
      seen.push(e.id);
    }
    cursor = r.json.next as string | null;
    pages++;
  } while (cursor !== null);
  assert.deepEqual([pages, sizes, LEDGER_PAGE_SIZE], [2, [200, 200], 200]);
  assert.deepEqual([...seen].sort(), [...ids].sort());
  for (const bad of ["x", "1.led_short", "abc.led_00000000000000000000", "99999999999999999.led_00000000000000000000", "9007199254740992.led_00000000000000000000", "",
    // (the ledger's own id form only: not another kind's prefix, nor a letter outside the id alphabet)
    `${T0}.mch_00000000000000000000`, `${T0}.led_0000000000000000000i`]) {
    assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/ledger?cursor=${encodeURIComponent(bad)}`, { cookie: boss.cookie })).res.status, 400, bad);
  }
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/ledger`, { cookie: mbr.cookie })).res.status, 403);
});

test("ledger: entries tied on one creation time across a page boundary: 200, then the last one, every entry once", async () => {
  const boss = await person(w, "m@example.com", "manager");
  const alloc = await allocOf((await person(w, "a@example.com", "member")).memberId);
  const ids: string[] = [];
  const stmts = [];
  for (let i = 0; i <= LEDGER_PAGE_SIZE; i++) {
    const id = newId("ledgerEntry");
    ids.push(id);
    stmts.push(stmt(
      `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
       VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, 1, 0, 1, ?)`,
      id, w.orgId, w.projectId, alloc, T0, T0,
    ));
  }
  for (let i = 0; i < stmts.length; i += 50) await w.db.batch(stmts.slice(i, i + 50));
  const page = async (cursor: string | null) =>
    (await call(w, "GET", `/v1/projects/${w.projectId}/ledger${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`, { cookie: boss.cookie })).json as { items: { id: string }[]; next: string | null };
  const first = await page(null);
  const second = await page(first.next);
  assert.deepEqual([first.items.length, second.items.length, second.next], [LEDGER_PAGE_SIZE, 1, null]);
  assert.deepEqual([...first.items, ...second.items].map((e) => e.id), [...ids].sort().reverse(), "by id, descending, within the tie");
});

void ({} as SqlValue);

test("who's spending: a team meter's line per member (former ones marked), their machines accruing now, and the rest as other", async () => {
  const [a, b, c, d, e] = (await Promise.all(["a", "b", "c", "d", "e"].map((x) => addMember(w, `${x}@example.com`, "member", { allocation: 0 })))) as [string, string, string, string, string];
  const team = newId("team");
  const other = newId("team");
  const alloc = newId("allocation");
  const otherAlloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?), (?, ?, 'U', ?)`, team, w.projectId, T0, other, w.projectId, T0),
    ...[a, b, c, d].map((m) => stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, m)),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, other, e),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?), (?, ?, 'team', ?, 50000000, ?)`,
      alloc, w.projectId, team, T0, otherAlloc, w.projectId, other, T0),
  ]);
  const ma = await running(a, alloc);
  const mb = await running(b, alloc);
  const mc = await running(c, alloc, T0 + 3 * MIN);
  const md = await running(d, alloc);
  const me = await running(e, otherAlloc);
  const mc0 = await running(c, otherAlloc); // (c's earlier spend on the other team's allocation)
  await accrueAll(w.db, T0);
  await w.db.batch([...closeAccrual(mc0, 1, T0 + MIN), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, mc0)]);
  await w.db.batch([...closeAccrual(mb, 1, T0 + 3 * MIN), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, mb)]);
  await w.db.batch([...closeAccrual(md, 1, T0 + 4 * MIN), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, md)]);
  const at = T0 + 5 * MIN;
  await accrueAll(w.db, at);
  // c moves to the other team while still running on this one; d is removed (still in the team);
  // non-compute entries, one of them about a's machine
  await w.db.batch([
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, other, c),
    stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, d),
    ...([["storage", 11, null], ["adjustment", 7, ma]] as const).map(([kind, total, machine]) => stmt(
      `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, machine_id, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?)`,
      newId("ledgerEntry"), w.orgId, w.projectId, alloc, kind, machine, T0, total, total, at,
    )),
  ]);
  const minute = minuteCharge(machineRate(), 60);
  const m = await meterOf(alloc, at);
  const L4 = (machineId: string) => ({ machineId, gpuType: "L4", gpuCount: 1 });
  assert.deepEqual(m.members, [
    { memberId: a, former: false, spent: 5 * minute, running: [L4(ma)] },
    { memberId: b, former: false, spent: 3 * minute, running: [] },
    { memberId: d, former: true, spent: 4 * minute, running: [] },
    { memberId: c, former: true, spent: 2 * minute, running: [L4(mc)] },
  ]);
  assert.equal(m.other, 18);
  assert.equal(m.spent.total, m.members!.reduce((t, x) => t + x.spent, 0) + m.other!, "the members' spent plus other is spent.total");
  // another team's meter has only its own; a member's meter has no lines
  const u = await meterOf(otherAlloc, at);
  assert.deepEqual([u.members, u.other], [[{ memberId: e, former: false, spent: 5 * minute, running: [L4(me)] }, { memberId: c, former: false, spent: minute, running: [] }], 0]);
  const own = await meterOf(await allocOf(a), at);
  assert.deepEqual(["members" in own, "other" in own], [false, false]);
  // (staff's unrestricted read gives each allocation exactly its own meter: c's spend on two team
  // allocations stays on each, and each machine counts only against its own allocation)
  const all = await meters(w.db, w.projectId, at, null);
  for (const x of [m, u, own]) assert.deepEqual(all.find((y) => y.allocationId === x.allocationId), x, x.allocationId);
});

test("who's spending: a former member's billed spend, a current member running, and an adjustment: both lines, the former marked, other the adjustment", async () => {
  const [gone, here] = (await Promise.all(["g", "h"].map((x) => addMember(w, `${x}@example.com`, "member", { allocation: 0 })))) as [string, string];
  const team = newId("team");
  const alloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    ...[gone, here].map((m) => stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, m)),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?)`, alloc, w.projectId, team, T0),
  ]);
  const old = await running(gone, alloc);
  await accrueAll(w.db, T0);
  await w.db.batch([...closeAccrual(old, 1, T0 + MIN), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, old)]);
  await accrueAll(w.db, T0 + MIN);
  const live = await running(here, alloc, T0 + MIN);
  await w.db.batch([stmt(`UPDATE members SET team_id = NULL WHERE id = ?`, gone), adjustment(alloc, 410)]);
  const m = await meterOf(alloc, T0 + MIN);
  const billed = minuteCharge(machineRate(), 60);
  assert.deepEqual([m.members, m.other, m.spent.total], [[
    { memberId: here, former: false, spent: 0, running: [{ machineId: live, gpuType: "L4", gpuCount: 1 }] },
    { memberId: gone, former: true, spent: billed, running: [] },
  ], 410, billed + 410]);
});

test("who's spending: a team with no spend yet has no lines and nothing other; ties go by member id", async () => {
  const [a, b] = (await Promise.all(["a", "b"].map((x) => addMember(w, `${x}@example.com`, "member", { allocation: 0 })))) as [string, string];
  const team = newId("team");
  const alloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?)`, alloc, w.projectId, team, T0),
  ]);
  assert.deepEqual([(await meterOf(alloc, T0)).members, (await meterOf(alloc, T0)).other], [[], 0]);
  await w.db.batch([a, b].map((m) => stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, m)));
  await running(a, alloc);
  await running(b, alloc);
  await accrueAll(w.db, T0);
  await accrueAll(w.db, T0 + 2 * MIN);
  assert.deepEqual((await meterOf(alloc, T0 + 2 * MIN)).members!.map((x) => x.memberId), [a, b].sort());
});

/** An adjustment of `total` micros (all provider cost) on `allocationId`, in the UTC day `day` after T0's. */
const adjustment = (allocationId: string, total: number, day = 0) => stmt(
  `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
   VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, ?, 0, ?, ?)`,
  newId("ledgerEntry"), w.orgId, w.projectId, allocationId, T0 + day * 86_400_000, total, total, T0,
);

/** The CSV's lines without its header and its final empty line. */
async function csvLines(cookie: string, by: string): Promise<string[]> {
  const r = await csv(cookie, by);
  assert.equal(r.res.status, 200);
  return r.text.split("\r\n").slice(1, -1);
}

async function memberAndTeam() {
  const staff = await person(w, "s@example.com", "assistant");
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 0 });
  const team = newId("team");
  const teamAlloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?)`, teamAlloc, w.projectId, team, T0),
  ]);
  return { staff, alloc: await allocOf(mbr), teamAlloc };
}

test("spend.csv: a credit is a negative number in every grouping, never text, and adds to what remains", async () => {
  const { staff, alloc, teamAlloc } = await memberAndTeam();
  await w.db.batch([adjustment(alloc, -500_000), adjustment(teamAlloc, -1)]);
  assert.ok((await csvLines(staff.cookie, "member")).includes("a@example.com,,,0,-0.5,0,-0.5,0.5"));
  assert.deepEqual(await csvLines(staff.cookie, "team"), ["T,0,0,-0.000001,0,-0.000001,0.000001"]);
  assert.deepEqual(await csvLines(staff.cookie, "day"), ["2027-02-01,-0.500001,0,-0.500001"]);
});

test("spend.csv: the safe integer range's ends export exactly, both signs", async () => {
  const { staff, alloc, teamAlloc } = await memberAndTeam();
  await w.db.batch([adjustment(alloc, Number.MAX_SAFE_INTEGER, 1), adjustment(teamAlloc, -Number.MAX_SAFE_INTEGER, 2)]);
  assert.ok((await csvLines(staff.cookie, "member")).includes("a@example.com,,,0,9007199254.740991,0,9007199254.740991,0"));
  assert.deepEqual(await csvLines(staff.cookie, "team"), ["T,0,0,-9007199254.740991,0,-9007199254.740991,9007199254.740991"]);
  assert.deepEqual(await csvLines(staff.cookie, "day"), ["2027-02-02,9007199254.740991,0,9007199254.740991", "2027-02-03,-9007199254.740991,0,-9007199254.740991"]);
});

// (each entry in range, and so are the cost and margin sums; two entries' total, 10^16 + 2, is not)
const BIG_COST = 3_000_000_000_000_001;
const BIG_MARGIN = 2_000_000_000_000_000;
const REFUSED = { name: "RangeError", message: "a sum past the safe integer range: 10000000000000002" };
const bigEntry = (allocationId: string, i: number) => stmt(
  `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
   VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, ?, ?, ?, ?)`,
  newId("ledgerEntry"), w.orgId, w.projectId, allocationId, T0 + i, BIG_COST, BIG_MARGIN, BIG_COST + BIG_MARGIN, T0,
);

test("money stays exact: an allocation's sum past the safe range is refused, not rounded", async () => {
  const alloc = await allocOf(await addMember(w, "a@example.com", "member", { allocation: 0 }));
  await w.db.batch([bigEntry(alloc, 0), bigEntry(alloc, 1)]);
  await assert.rejects(meters(w.db, w.projectId, T0, [alloc]), REFUSED);
});

test("money stays exact: a day's sum past the safe range is refused, while each allocation's meter reads", async () => {
  const a = await allocOf(await addMember(w, "a@example.com", "member", { allocation: 0 }));
  const b = await allocOf(await addMember(w, "b@example.com", "member", { allocation: 0 }));
  await w.db.batch([bigEntry(a, 0), bigEntry(b, 1)]);
  assert.deepEqual((await meters(w.db, w.projectId, T0, null)).map((m) => m.spent.total), [BIG_COST + BIG_MARGIN, BIG_COST + BIG_MARGIN]);
  await assert.rejects(spendCsv(w.db, w.projectId, T0, "day"), REFUSED);
});

test("spend.csv by day: each day's total in range exports, though the allocation's lifetime total is past it (no meter is read)", async () => {
  const { staff, alloc } = await memberAndTeam();
  const half = 5_000_000_000_000_000; // ($5,000,000,000: two of them pass 2^53 - 1)
  await w.db.batch([adjustment(alloc, half, 1), adjustment(alloc, half, 2)]);
  await assert.rejects(meters(w.db, w.projectId, T0, [alloc]), RangeError);
  assert.deepEqual(await csvLines(staff.cookie, "day"), ["2027-02-02,5000000000,0,5000000000", "2027-02-03,5000000000,0,5000000000"]);
});

test("spend.csv by member and by team: a member or team added at any point of the export's reads gives a consistent file (with it or without), never an error", async () => {
  const staff = await person(w, "s@example.com", "assistant");
  const real = w.db;
  for (const by of ["member", "team"] as const) {
    for (let k = 0; ; k++) {
      // (the addition lands after the export's k-th read)
      let reads = 0;
      let added = false;
      const tag = `${by}${k}`;
      const add = () => {
        const team = newId("team");
        return by === "member"
          ? addMember({ ...w, db: real }, `${tag}@example.com`, "member", { allocation: 0 })
          : real.batch([
            stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, ?, ?)`, team, w.projectId, tag, T0),
            stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?)`, newId("allocation"), w.projectId, team, T0),
          ]);
      };
      const db = { ...real, async all<T>(sql: string, p?: SqlValue[]) {
        const out = await real.all<T>(sql, p);
        if (reads++ === k) {
          added = true;
          await add();
        }
        return out;
      } };
      const text = await spendCsv(db, w.projectId, T0, by);
      if (!added) break;
      const lines = text.split("\r\n").slice(1, -1);
      const mine = lines.filter((l) => l.startsWith(by === "member" ? `${tag}@example.com,` : `${tag},`));
      assert.ok(mine.length <= 1, `${tag}: ${text}`);
    }
  }
});

test("spend.csv by member and by team: an excluded allocation (a removed member's, a deleted team's) is never summed, even past the safe range", async () => {
  const staff = await person(w, "s@example.com", "assistant");
  await addMember(w, "kept@example.com", "member", { allocation: 0 });
  const gone = await addMember(w, "gone@example.com", "member", { allocation: 0 });
  const team = newId("team");
  const teamAlloc = newId("allocation");
  const kept = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Gone', ?), (?, ?, 'Kept', ?)`, team, w.projectId, T0, kept, w.projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?), (?, ?, 'team', ?, 0, ?)`, teamAlloc, w.projectId, team, T0, newId("allocation"), w.projectId, kept, T0),
  ]);
  const half = 5_000_000_000_000_000;
  for (const alloc of [await allocOf(gone), teamAlloc]) await w.db.batch([adjustment(alloc, half, 1), adjustment(alloc, half, 2)]);
  await w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, gone), stmt(`UPDATE teams SET deleted_ms = ? WHERE id = ?`, T0, team)]);
  const members = await csvLines(staff.cookie, "member");
  assert.ok(members.some((l) => l.startsWith("kept@example.com,")) && !members.some((l) => l.startsWith("gone@example.com,")), members.join("|"));
  assert.deepEqual(await csvLines(staff.cookie, "team"), ["Kept,0,0,0,0,0,0"]);
});

test("spend.csv by member: an excluded allocation is never summed, even past SQLite's own integer range (the query is restricted before it sums)", async () => {
  const staff = await person(w, "staff@example.com", "assistant");
  await addMember(w, "kept@example.com", "member", { allocation: 0 });
  const gone = await addMember(w, "gone@example.com", "member", { allocation: 0 });
  const alloc = await allocOf(gone);
  // (each entry in range; their sum, past 2^63, overflows SQLite's SUM itself)
  await w.db.batch(Array.from({ length: 1025 }, () => adjustment(alloc, Number.MAX_SAFE_INTEGER)));
  await w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, gone)]);
  const r = await csv(staff.cookie, "member");
  assert.equal(r.res.status, 200);
  assert.ok(r.text.includes("kept@example.com") && !r.text.includes("gone@example.com"));
  await assert.rejects(meters(w.db, w.projectId, T0, [alloc]), /overflow/, "asked for, it's refused");
});

test("spend.csv by team: a deleted team's who's-spending lines are never summed, even when its compute total is past the safe range", async () => {
  const staff = await person(w, "staff@example.com", "assistant");
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 0 });
  const [gone, kept] = [newId("team"), newId("team")];
  const goneAlloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Gone', ?), (?, ?, 'Kept', ?)`, gone, w.projectId, T0, kept, w.projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?), (?, ?, 'team', ?, 0, ?)`, goneAlloc, w.projectId, gone, T0, newId("allocation"), w.projectId, kept, T0),
  ]);
  // (the highest hourly rate a compute entry allows: two days of its minutes total past 2^53 - 1)
  const id = await running(mbr, goneAlloc, T0, Math.floor(Number.MAX_SAFE_INTEGER / 60));
  await accrueAll(w.db, T0 + 1440 * MIN);
  await accrueAll(w.db, T0 + 2880 * MIN);
  await w.db.batch([...closeAccrual(id, 1, T0 + 2880 * MIN), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id)]);
  const sum = (await w.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ledger_entries WHERE allocation_id = ?`, [goneAlloc]))[0]!.n;
  assert.equal(sum, 2880);
  await assert.rejects(meters(w.db, w.projectId, T0 + 2880 * MIN, [goneAlloc]), RangeError, "asked for, it's refused");
  await w.db.batch([stmt(`UPDATE teams SET deleted_ms = ? WHERE id = ?`, T0, gone)]);
  const r = await csv(staff.cookie, "team");
  assert.equal(r.res.status, 200, r.text);
  assert.deepEqual(r.text.split("\r\n").slice(1, -1), ["Kept,0,0,0,0,0,0"]);
});

test("money stays exact: no parseFloat or toFixed in the money modules (api, control)", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const dirs = [new URL("../../api/src/", import.meta.url), new URL("./", import.meta.url)];
  for (const dir of dirs) {
    const files = readdirSync(dir).filter((x) => x.endsWith(".ts") && !x.endsWith(".test.ts"));
    assert.ok(files.includes("money.ts") || files.includes("spend.ts"), dir.pathname);
    for (const f of files) {
      assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /\b(parseFloat|toFixed)\s*\(/, `${dir.pathname}${f}`);
    }
  }
});
