// The storage contract (storage.ts): the member's prefix and the only keys built under it (S3, S5, S6),
// each purpose's actions and states (S4, P1: a restore reads only; nothing deletes), the lifetimes, the
// request's exact shape, and the route.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newId } from "./ids.ts";
import { ROUTES } from "./routes.ts";
import { teamStoragePrefix, isTeamStoragePrefix, TEAM_STORAGE_ROOT, storageLayout,
  STORAGE_ACTIONS,
  STORAGE_CREDENTIAL_TTL_MS,
  STORAGE_FINAL_TTL_MAX_MS,
  STORAGE_PURPOSES,
  STORAGE_PURPOSE_ACTIONS,
  STORAGE_PURPOSE_STATES,
  STORAGE_REFRESH_MARGIN_MS,
  blobKey,
  headKey,
  isAgentStorageCredentialsRequest,
  isStoragePrefix,
  manifestKey,
  storagePrefix,
  isAgentRestorePointRequest,
} from "./storage.ts";

import type { Endpoints } from "./routes.ts";
import type { AgentStorageCredentialsResponse, StorageAction, StoragePurpose } from "./storage.ts";

// (compile-time checks, held by the workspace typecheck: the route's response has every field required, and its
// request's purpose is exactly the closed set)
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type RequiredKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T];
type Route = Endpoints["agentStorageCredentials"];
const TYPES_HOLD: [Same<RequiredKeys<Route["response"]>, keyof AgentStorageCredentialsResponse>, Same<Route["body"]["purpose"], "restore" | "save" | "final" | "forget">, Same<StoragePurpose, "restore" | "save" | "final" | "forget">, Same<Route["response"]["actions"], readonly StorageAction[]>] = [true, true, true, true];

const prj = "prj_00000000000000000001";
const mbr = "mbr_00000000000000000001";
const mch = "mch_00000000000000000001";
const P = `p/${prj}/m/${mbr}/${mch}/`;
const SHA = "ab".repeat(32);

test("the prefix: p/<project>/m/<member>/<machine>/, with no team, ending in /; no machine's is another's prefix", () => {
  assert.equal(storagePrefix(prj, mbr, mch), P);
  // (ids with letters, in any segment, as valid as digits)
  const letters = `p/prj_a${"0".repeat(19)}/m/mbr_z${"9".repeat(19)}/mch_q${"1".repeat(19)}/`;
  assert.equal(storagePrefix(`prj_a${"0".repeat(19)}` as never, `mbr_z${"9".repeat(19)}` as never, `mch_q${"1".repeat(19)}` as never), letters);
  assert.equal(isStoragePrefix(letters), true);
  const snap = `snp_${"k".repeat(20)}`;
  assert.deepEqual([blobKey(letters, SHA), manifestKey(letters, snap as never), headKey(letters)], [`${letters}b/${SHA}`, `${letters}s/${snap}.json`, `${letters}HEAD`]);
  assert.equal(isStoragePrefix(P), true);
  // (S1's case: ids of one length, and the trailing /, so neither another member's nor another machine's prefix starts this one)
  for (const other of [storagePrefix(prj, "mbr_00000000000000000010", mch), storagePrefix(prj, mbr, "mch_00000000000000000010")]) {
    assert.equal(other.startsWith(P) || P.startsWith(other), false, other);
  }
  for (const [p, m, c] of [["prj_x", mbr, mch], [prj, "mbr_x", mch], [prj, mbr, "mch_x"], [mbr, prj, mch], [prj, mbr, mbr], [prj, "team_00000000000000000001", mch], ["", "", ""]]) {
    assert.throws(() => storagePrefix(p as never, m as never, c as never), RangeError, `${p} ${m} ${c}`);
  }
  for (const bad of [`p/${prj}/m/${mbr}/`, `p/${prj}/m/${mbr}/${mch}`, `p/${prj}/t/team_00000000000000000001/m/${mbr}/${mch}/`, `/p/${prj}/m/${mbr}/${mch}/`, `x${P}`, `${P}/`, `${P}x/`, `p/${prj}/m/${mbr}/${mbr}/`, `p/${prj}/m/${mbr}/mch_0000000000000000000i/`, `p/${prj.toUpperCase()}/m/${mbr}/${mch}/`, `p/prj_0000000000000000000i/m/${mbr}/${mch}/`, `p/${prj}/m/mbr_0000000000000000000i/${mch}/`, 7, null]) {
    assert.equal(isStoragePrefix(bad), false, String(bad));
  }
});

test("keys: only <prefix>b/<64 hex>, <prefix>s/<snapshot id>.json and <prefix>HEAD; anything else is refused", () => {
  assert.equal(blobKey(P, SHA), `${P}b/${SHA}`);
  // (every lowercase hex digit is a digit of a name)
  for (const sha of ["0".repeat(64), "0123456789abcdef".repeat(4), "f".repeat(64)]) assert.equal(blobKey(P, sha), `${P}b/${sha}`, sha);
  const snap = newId("snapshot");
  assert.equal(manifestKey(P, snap), `${P}s/${snap}.json`);
  assert.equal(headKey(P), `${P}HEAD`);
  for (const sha of ["", SHA.slice(1), SHA + "a", SHA.toUpperCase(), "../" + SHA.slice(3), `${SHA.slice(2)}/x`, "g".repeat(64)]) {
    assert.throws(() => blobKey(P, sha), RangeError, sha);
  }
  // (a name that isn't a string at all, however it prints)
  for (const sha of [[SHA], new String(SHA), { toString: () => SHA }, 7, null]) assert.throws(() => blobKey(P, sha as never), RangeError, String(sha));
  for (const id of ["", "snp_x", "../HEAD", newId("machine")]) assert.throws(() => manifestKey(P, id as never), RangeError, id);
  // (a key is only ever under a member's prefix, never a prefix a manifest or a caller makes up)
  for (const p of ["", "p/", `p/${prj}/`, `p/${prj}/m/../`, "b/", `${P}..`, `p/${prj}/m/mbr_0000000000000000000i/`]) {
    assert.throws(() => blobKey(p, SHA), RangeError, p);
    assert.throws(() => manifestKey(p, snap), RangeError, p);
    assert.throws(() => headKey(p), RangeError, p);
  }
});

test("purposes: a restore reads and lists; a save and a final save also write, never delete (the G3b ruling); a forget deletes and is minted in no state; each only in its states", () => {
  assert.deepEqual([...STORAGE_PURPOSES], ["restore", "save", "final", "forget"]);
  // (the closed sets can't grow at runtime: a caller adding a purpose or an action is refused)
  assert.ok(Object.isFrozen(STORAGE_PURPOSES) && Object.isFrozen(STORAGE_ACTIONS));
  assert.throws(() => (STORAGE_PURPOSES as unknown as string[]).push("archive"), TypeError);
  assert.equal(isAgentStorageCredentialsRequest({ incarnation: 1, purpose: "archive" }), false);
  assert.deepEqual([...STORAGE_ACTIONS].sort(), ["delete", "get", "head", "list", "put"]);
  assert.deepEqual(STORAGE_PURPOSE_ACTIONS.restore, ["get", "head", "list"]);
  assert.deepEqual(STORAGE_PURPOSE_ACTIONS.save, ["get", "head", "list", "put"]);
  assert.deepEqual(STORAGE_PURPOSE_ACTIONS.final, ["get", "head", "list", "put"]);
  assert.deepEqual(STORAGE_PURPOSE_ACTIONS.forget, ["get", "list", "delete"]);
  // (delete is a forget's only: no other purpose can remove a backup)
  assert.deepEqual(STORAGE_PURPOSES.filter((p) => (STORAGE_PURPOSE_ACTIONS[p] as readonly string[]).includes("delete")), ["forget"]);
  for (const p of STORAGE_PURPOSES) assert.ok(STORAGE_PURPOSE_ACTIONS[p].every((a) => (STORAGE_ACTIONS as readonly string[]).includes(a)), p);
  assert.deepEqual(STORAGE_PURPOSE_STATES, { restore: ["running"], save: ["running"], final: ["saving"], forget: [] });
  for (const table of [STORAGE_PURPOSE_ACTIONS, STORAGE_PURPOSE_STATES]) {
    assert.ok(Object.isFrozen(table));
    for (const p of STORAGE_PURPOSES) assert.ok(Object.isFrozen(table[p]), p);
  }
  assert.deepEqual([STORAGE_CREDENTIAL_TTL_MS, STORAGE_FINAL_TTL_MAX_MS, STORAGE_REFRESH_MARGIN_MS], [900_000, 3_600_000, 60_000]);
});

test("the request: exactly an incarnation (a whole number, at least 1) and a purpose", () => {
  for (const ok of [{ incarnation: 1, purpose: "restore" }, { incarnation: 9007199254740991, purpose: "final" }, { purpose: "save", incarnation: 3 }]) {
    assert.equal(isAgentStorageCredentialsRequest(ok), true, JSON.stringify(ok));
  }
  for (const bad of [
    null, [], "x", {}, { incarnation: 1 }, { purpose: "save" }, { incarnation: 0, purpose: "save" }, { incarnation: -1, purpose: "save" },
    { incarnation: 1.5, purpose: "save" }, { incarnation: "1", purpose: "save" }, { incarnation: 9007199254740992, purpose: "save" },
    { incarnation: 1, purpose: "delete" }, { incarnation: 1, purpose: "SAVE" }, { incarnation: 1, purpose: "save", prefix: "p/" },
    { incarnation: 1, purpose: "save", extra: undefined }, Object.assign(Object.create(null), { incarnation: 1, purpose: "save" }),
    Object.defineProperty({ incarnation: 1, extra: true }, "purpose", { value: "save" }),
    Object.defineProperty({ incarnation: 1, purpose: "save" }, "hidden", { value: 1 }),
    { incarnation: 1, purpose: "save", [Symbol("extra")]: true },
    Object.defineProperty({ incarnation: 1, purpose: "save" }, Symbol("hidden"), { value: 1 }),
    Object.defineProperty({ incarnation: 1 }, "purpose", { get: () => "save", enumerable: true }),
    Object.defineProperty({ purpose: "save" }, "incarnation", { get: () => 1, enumerable: true }),
    // (one key that reads as both, with a hidden one; and either expected field hidden)
    Object.defineProperty({ "incarnation,purpose": true }, "hidden", { value: 1 }),
    Object.defineProperty({ "incarnation,purpose": true }, Symbol("hidden"), { value: 1 }),
    Object.defineProperty({ incarnation: 1 }, "purpose", { value: "save" }),
    Object.defineProperty({ purpose: "save" }, "incarnation", { value: 1 }),
  ]) {
    assert.equal(isAgentStorageCredentialsRequest(bad), false, JSON.stringify(bad));
  }
  // (a refused accessor is never read: no getter runs)
  let reads = 0;
  const getter = Object.defineProperty({ incarnation: 1 }, "purpose", { get: () => { reads++; throw new Error("read"); }, enumerable: true });
  assert.equal(isAgentStorageCredentialsRequest(getter), false);
  assert.equal(reads, 0);
  assert.deepEqual(TYPES_HOLD, [true, true, true, true]);
});

test("the route: POST /v1/agent/storage-credentials, on the agent token", () => {
  assert.equal(ROUTES.agentStorageCredentials.method, "POST");
  assert.equal(ROUTES.agentStorageCredentials.path, "/v1/agent/storage-credentials");
  assert.deepEqual(ROUTES.agentStorageCredentials.access, { auth: "agent" });
});

test("the package's own exports: the storage contract is public", async () => {
  const api = await import("./index.ts");
  for (const name of ["storagePrefix", "isStoragePrefix", "blobKey", "manifestKey", "headKey", "isAgentStorageCredentialsRequest"]) assert.equal(typeof (api as Record<string, unknown>)[name], "function", name);
  for (const name of ["STORAGE_PURPOSES", "STORAGE_ACTIONS", "STORAGE_PURPOSE_ACTIONS", "STORAGE_PURPOSE_STATES"]) assert.equal(typeof (api as Record<string, unknown>)[name], "object", name);
});

test("the layout a credential is scoped to: rustic's data/, index/, snapshots/ and keys/, and its config object, under the machine's prefix; nothing else", () => {
  assert.deepEqual(storageLayout(P), { prefixPaths: [`${P}data/`, `${P}index/`, `${P}snapshots/`, `${P}keys/`], objectPaths: [`${P}config`] });
  for (const bad of ["", "/", "p/", `${P}data/`, P.slice(0, -1), "a/"]) assert.throws(() => storageLayout(bad), RangeError, JSON.stringify(bad));
});

test("isAgentRestorePointRequest: exactly { incarnation }, a whole number at least 1; nothing else", () => {
  assert.equal(isAgentRestorePointRequest({ incarnation: 1 }), true);
  for (const x of [{}, { incarnation: 0 }, { incarnation: 1.5 }, { incarnation: "1" }, { incarnation: 1, purpose: "restore" }, [], null, Object.create({ incarnation: 1 })]) {
    assert.equal(isAgentRestorePointRequest(x), false, JSON.stringify(x));
  }
  const accessor = {};
  Object.defineProperty(accessor, "incarnation", { get: () => 1, enumerable: true });
  assert.equal(isAgentRestorePointRequest(accessor), false, "an accessor");
});

test("a team's prefix (0050): teams/<project>/<team>/, ending in /, under its own root; no id can reach p/ or another team", () => {
  const prj = newId("project"), team = newId("team"), other = newId("team");
  const p = teamStoragePrefix(prj, team);
  assert.equal(p, `teams/${prj}/${team}/`);
  assert.ok(p.startsWith(TEAM_STORAGE_ROOT) && !p.startsWith("p/") && isTeamStoragePrefix(p));
  assert.ok(!teamStoragePrefix(prj, other).startsWith(p) && !p.startsWith(teamStoragePrefix(prj, other)), "no team's is another's");
  for (const [a, b] of [
    [prj, ""], ["", team], [prj, "../p"], [prj, `${team}/..`], ["p/x", team], [prj, newId("member")], [newId("member"), team],
    [prj, team.toUpperCase()], [prj, `${team}/`], [`${prj}/m`, team], [prj, "team_" + "a".repeat(19)],
  ]) {
    assert.throws(() => teamStoragePrefix(a as string, b as string), RangeError, `${a} ${b}`);
  }
  for (const x of [`p/${prj}/m/${newId("member")}/${newId("machine")}/`, `teams/${prj}/${team}`, `teams/${prj}/${team}/x/`, `teams/${prj}/../${team}/`, `teams//${team}/`, ""]) {
    assert.equal(isTeamStoragePrefix(x), false, x);
  }
  // (a credential's layout works on a team's prefix exactly as on a machine's)
  const l = storageLayout(p);
  assert.deepEqual(l.objectPaths, [`${p}config`]);
  assert.deepEqual(l.prefixPaths, ["data/", "index/", "snapshots/", "keys/"].map((d) => p + d));
});
