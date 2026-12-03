// The mock's credential routes, as the control plane will serve them: an organization's
// owners only, byok only, the key's shape first, then a recent sign-in, then the provider's
// check; only facts about a key are kept, and every refusal is one of CREDENTIAL_REFUSALS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { CREDENTIAL_REFUSALS, RECENT_AUTH_WINDOW_MS, type CredentialRefusal } from "@sbgpu/api";
import { ApiError, createClient, type Client } from "../client.ts";
import { mockFetch } from "./fetch.ts";
import { seedDemo } from "./seed.ts";
import { MOCK_KEY_PROVIDERS, mockFingerprint } from "./backend.ts";

const KEY = "sk_live_Q7f!x~K3";

/** The seed, plus a byok organization the seed's owner owns and its manager views, with a project. */
function setup() {
  const demo = seedDemo();
  const b = demo.backend;
  const user = (e: string) => [...b.users.values()].find((u) => u.email === e)!;
  const org = b.addOrg("Own keys org", 0, 1_000_000_000, "byok");
  b.setOrgRole(org.id, user(demo.emails.owner).id, "owner");
  b.setOrgRole(org.id, user(demo.emails.manager).id, "viewer");
  const project = b.addProject(org.id, {
    name: "Own keys lab",
    budget: 500_000_000,
    startsAt: "2027-01-01T00:00:00.000Z",
    endsAt: "2027-12-01T00:00:00.000Z",
    policy: { allowedGpuTypes: ["L4"], allowedProviders: ["hyperstack", "runpod"] },
  });
  const client = createClient({ fetch: mockFetch(b) });
  const as = (email: string): Client => {
    assert.ok(b.signInAs(email), email);
    return client;
  };
  return { b, demo, org, project, client, as, user };
}

async function refused(p: Promise<unknown>, refusal: CredentialRefusal): Promise<void> {
  const { code, message } = CREDENTIAL_REFUSALS[refusal];
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ApiError, String(err));
    assert.deepEqual([err.code, err.message], [code, message], refusal);
    return true;
  });
}

const put = (c: Client, orgId: string, provider: string, key: unknown, expected: unknown = null) =>
  c.call("putCredential", { params: { orgId, provider: provider as never }, body: { key, expected } as never });
const del = (c: Client, orgId: string, provider: string, id: string, version: number | string) =>
  c.call("deleteCredential", { params: { orgId, provider: provider as never }, query: { id, version: String(version) } });

test("access: no session, someone not an owner, a stranger, a resold organization and a provider not taken each get their fixed refusal", async () => {
  const s = setup();
  const orgId = s.org.id;
  await refused(s.client.call("listCredentials", { params: { orgId } }), "signedOut");
  await refused(put(s.client, orgId, "shadeform", KEY), "signedOut");
  await refused(s.client.call("deleteCredential", { params: { orgId, provider: "shadeform" } }), "signedOut");
  for (const email of [s.demo.emails.manager, s.demo.emails.member]) {
    const c = s.as(email); // (a viewer of the organization, and a stranger to it)
    await refused(c.call("listCredentials", { params: { orgId } }), "notOwner");
    await refused(put(c, orgId, "shadeform", KEY), "notOwner");
    await refused(c.call("deleteCredential", { params: { orgId, provider: "shadeform" } }), "notOwner");
  }
  const owner = s.as(s.demo.emails.owner);
  await refused(owner.call("listCredentials", { params: { orgId: s.demo.orgId } }), "notByok"); // the seed's resold org
  await refused(put(owner, s.demo.orgId, "shadeform", KEY), "notByok");
  for (const provider of ["runpod", "nebius"]) {
    await refused(put(owner, orgId, provider, KEY), "unknownProvider");
    await refused(owner.call("deleteCredential", { params: { orgId, provider: provider as never } }), "unknownProvider");
  }
  assert.equal(s.b.credentials.size, 0);
});

test("the list: one row per provider taken (RunPod only behind the test flag), none set at first", async () => {
  const s = setup();
  const owner = s.as(s.demo.emails.owner);
  const { items } = await owner.call("listCredentials", { params: { orgId: s.org.id } });
  assert.deepEqual(items.map((i) => i.provider), ["shadeform", "hyperstack", "vast"]);
  assert.deepEqual([...MOCK_KEY_PROVIDERS], ["shadeform", "hyperstack", "vast"]);
  for (const i of items) {
    assert.deepEqual(i, { provider: i.provider, id: null, version: null, status: "none", fingerprint: null, setBy: null, setAt: null, lastCheckedAt: null, runningMachines: 0 });
  }
  s.b.runpodKeys = true;
  const listed = await owner.call("listCredentials", { params: { orgId: s.org.id } });
  assert.deepEqual(listed.items.map((i) => i.provider), ["shadeform", "hyperstack", "vast", "runpod"]);
  assert.equal((await put(owner, s.org.id, "runpod", KEY)).status, "ok");
});

test("the reauth window: /me says what's left from a sign-in, to the millisecond, and null once it has closed", async () => {
  const s = setup();
  const owner = s.as(s.demo.emails.owner);
  // The window is one organization's: none without orgId, none for an organization they don't own; a malformed orgId is refused.
  assert.equal((await owner.call("getMe")).recentAuthForMs, null);
  const other = s.b.addOrg("Not theirs", 0, 1_000_000, "byok");
  assert.equal((await owner.call("getMe", { query: { orgId: other.id } })).recentAuthForMs, null);
  s.b.setOrgRole(other.id, [...s.b.users.values()].find((u) => u.email === s.demo.emails.owner)!.id, "viewer");
  assert.equal((await owner.call("getMe", { query: { orgId: other.id } })).recentAuthForMs, null, "a viewer");
  await assert.rejects(owner.call("getMe", { query: { orgId: "org_x" } }), (e: unknown) => (e as { code?: string }).code === "badRequest");
  await assert.rejects(owner.call("getMe", { query: { orgId: s.demo.projectId } }), (e: unknown) => (e as { code?: string }).code === "badRequest");
  assert.equal((await owner.call("getMe", { query: { orgId: s.org.id } })).recentAuthForMs, RECENT_AUTH_WINDOW_MS);
  s.b.advance(1000);
  assert.equal((await owner.call("getMe", { query: { orgId: s.org.id } })).recentAuthForMs, RECENT_AUTH_WINDOW_MS - 1000);
  s.b.advance(RECENT_AUTH_WINDOW_MS - 2000);
  assert.equal((await owner.call("getMe", { query: { orgId: s.org.id } })).recentAuthForMs, 1000);
  const kept = await put(owner, s.org.id, "shadeform", KEY); // (still open)
  s.b.advance(1000);
  assert.equal((await owner.call("getMe", { query: { orgId: s.org.id } })).recentAuthForMs, null);
  await refused(put(owner, s.org.id, "hyperstack", KEY), "reauthenticate");
  await refused(del(owner, s.org.id, "shadeform", kept.id!, kept.version!), "reauthenticate");
  assert.equal(s.b.credentials.size, 1, "a refused delete removes nothing");
  // Signing in again opens it again; signing out closes it.
  s.as(s.demo.emails.owner);
  assert.equal((await owner.call("getMe", { query: { orgId: s.org.id } })).recentAuthForMs, RECENT_AUTH_WINDOW_MS);
  await owner.call("signOut", { body: {} });
  assert.equal(s.b.authenticatedAt, null);
});

test("a key's shape is checked before anything else, even with the window closed", async () => {
  const s = setup();
  const owner = s.as(s.demo.emails.owner);
  s.b.advance(RECENT_AUTH_WINDOW_MS);
  let checks = 0;
  s.b.keyCheck = () => (checks++, "ok");
  for (const bad of [undefined, null, 5, "", "a b", "k\u007f", "kéy", "x".repeat(4097), ["k"]]) {
    await refused(put(owner, s.org.id, "shadeform", bad), "badShape");
  }
  await refused(owner.call("putCredential", { params: { orgId: s.org.id, provider: "shadeform" }, body: {} as never }), "badShape");
  await refused(put(owner, s.org.id, "shadeform", "x".repeat(4096)), "reauthenticate"); // (the longest key is a key)
  assert.equal(checks, 0, "the provider is never asked about a refused request");
});

test("set, replace and remove: only a fingerprint and facts are kept; a refused replace keeps the previous key", async () => {
  const s = setup();
  const owner = s.as(s.demo.emails.owner);
  const orgId = s.org.id;
  const seen: string[] = [];
  s.b.keyCheck = (key, provider) => (seen.push(`${provider}:${key === KEY ? "KEY" : "other"}`), "ok");
  s.b.advance(2000);
  const set = await put(owner, orgId, "shadeform", KEY);
  assert.match(set.id ?? "", /^crd_[0-9a-z]{20}$/);
  assert.deepEqual(set, {
    provider: "shadeform",
    id: set.id,
    version: 1,
    status: "ok",
    fingerprint: mockFingerprint(KEY),
    setBy: s.demo.emails.owner,
    setAt: "2027-02-01T09:00:02.000Z",
    lastCheckedAt: "2027-02-01T09:00:02.000Z",
    runningMachines: 0,
  });
  assert.deepEqual(seen, ["shadeform:KEY"]);
  assert.match(set.fingerprint!, /^[0-9a-f]{8}$/);
  assert.notEqual(mockFingerprint(KEY), mockFingerprint(KEY + "x"));
  assert.equal(mockFingerprint("k120"), "0493fd3b"); // (always eight digits)
  // Nothing the mock keeps, or answers, holds the key.
  assert.doesNotMatch(JSON.stringify([...s.b.credentials]), /sk_live/);
  const listed = await owner.call("listCredentials", { params: { orgId } });
  assert.doesNotMatch(JSON.stringify(listed), /sk_live/);
  assert.deepEqual(listed.items.find((i) => i.provider === "shadeform"), set);

  // A replace the provider refuses, or can't check, changes nothing.
  s.b.keyCheck = () => "rejected";
  const current = { id: set.id, version: 1 };
  await refused(put(owner, orgId, "shadeform", "other_key", current), "rejected");
  s.b.keyCheck = () => "unavailable";
  await refused(put(owner, orgId, "shadeform", "other_key", current), "checkUnavailable");
  await refused(put(owner, orgId, "hyperstack", "other_key"), "checkUnavailable");
  assert.deepEqual((await owner.call("listCredentials", { params: { orgId } })).items.map((i) => [i.provider, i.fingerprint]), [
    ["shadeform", mockFingerprint(KEY)],
    ["hyperstack", null],
    ["vast", null],
  ]);
  s.b.keyCheck = () => "ok";
  s.b.advance(1000);
  const replaced = await put(owner, orgId, "shadeform", "other_key", current);
  assert.deepEqual([replaced.fingerprint, replaced.setAt, replaced.id, replaced.version], [mockFingerprint("other_key"), "2027-02-01T09:00:03.000Z", set.id, 2]);

  assert.deepEqual(await del(owner, orgId, "shadeform", set.id!, 2), { removed: true });
  await refused(del(owner, orgId, "shadeform", set.id!, 2), "noKey");
  assert.equal((await owner.call("listCredentials", { params: { orgId } })).items[0]!.status, "none");
  assert.equal(s.b.credentials.size, 0);
});

test("runningMachines counts the organization's machines on that provider that still run there", async () => {
  const s = setup();
  const b = s.b;
  b.offers = b.offers.filter((o) => o.provider !== "runpod"); // (so an L4 lands on hyperstack, in either org)
  const ada = s.user(s.demo.emails.member);
  b.addMember(s.project.id, { email: ada.email, userId: ada.id, allocation: 25_000_000 });
  const owner = s.as(s.demo.emails.owner);
  const ownerId = b.currentUserId;
  const rows = async () =>
    Object.fromEntries((await owner.call("listCredentials", { params: { orgId: s.org.id } })).items.map((i) => [i.provider, i.runningMachines]));
  assert.deepEqual(await rows(), { shadeform: 0, hyperstack: 0, vast: 0 });
  // (a byok organization launches only where it has a key)
  b.credentials.set(`${s.org.id}|hyperstack`, { fingerprint: "0badf00d", setBy: s.demo.emails.owner, setAt: b.now(), lastCheckedAt: b.now(), status: "ok" });
  // Ada starts one in the byok organization and one in the seed's (which isn't counted).
  b.currentUserId = ada.id;
  const started = b.request("POST", `/v1/projects/${s.project.id}/machines`, {}, { gpuType: "L4" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const m = started.body as { id: string; provider: string };
  assert.equal(m.provider, "hyperstack");
  const other = b.request("POST", `/v1/projects/${s.demo.projectId}/machines`, {}, { gpuType: "L4" });
  assert.equal((other.body as { provider: string }).provider, "hyperstack");
  b.currentUserId = ownerId;
  assert.deepEqual(await rows(), { shadeform: 0, hyperstack: 1, vast: 0 });
  b.advance(120_000); // (it's running now)
  assert.deepEqual(await rows(), { shadeform: 0, hyperstack: 1, vast: 0 });
  // Once it's stopped it no longer runs at the provider.
  b.currentUserId = ada.id;
  assert.equal(b.request("POST", `/v1/machines/${m.id}/stop`, {}, {}).status, 200);
  b.currentUserId = ownerId;
  b.advance(120_000);
  assert.deepEqual(await rows(), { shadeform: 0, hyperstack: 0, vast: 0 });
});

test("every change names the key as listed: a stale or crossed one is busy and changes nothing; a malformed one is badExpected", async () => {
  const s = setup();
  const owner = s.as(s.demo.emails.owner);
  const orgId = s.org.id;
  let checks = 0;
  s.b.keyCheck = () => (checks++, "ok");
  // Replacing where nothing is set, or removing it: busy and noKey.
  await refused(put(owner, orgId, "shadeform", KEY, { id: "crd_0123456789abcdefghjk", version: 1 }), "busy");
  await refused(del(owner, orgId, "shadeform", "crd_0123456789abcdefghjk", 1), "noKey");
  const v1 = await put(owner, orgId, "shadeform", KEY);
  // A second set where one now is (another owner set it meanwhile): busy.
  await refused(put(owner, orgId, "shadeform", KEY), "busy");
  const v2 = await put(owner, orgId, "shadeform", "second", { id: v1.id, version: 1 });
  // The old version, another id, or another provider's id: busy, with nothing changed.
  await refused(put(owner, orgId, "shadeform", "third", { id: v1.id, version: 1 }), "busy");
  await refused(del(owner, orgId, "shadeform", v1.id!, 1), "busy");
  await refused(put(owner, orgId, "shadeform", "third", { id: "crd_0123456789abcdefghjk", version: 2 }), "busy");
  const other = await put(owner, orgId, "vast", KEY);
  await refused(put(owner, orgId, "shadeform", "third", { id: other.id, version: 1 }), "busy");
  await refused(del(owner, orgId, "shadeform", other.id!, 1), "busy");
  const now = (await owner.call("listCredentials", { params: { orgId } })).items.find((i) => i.provider === "shadeform")!;
  assert.deepEqual([now.id, now.version, now.fingerprint], [v1.id, 2, v2.fingerprint]);
  assert.equal(checks, 3, "a stale change never reaches the provider's check");
  // Malformed: refused before anything else is looked at.
  await refused(owner.call("putCredential", { params: { orgId, provider: "shadeform" }, body: { key: "third" } as never }), "badExpected"); // (no expected at all)
  for (const bad of [{ id: v1.id }, { version: 2 }, { id: v1.id, version: "2" }, { id: v1.id, version: 0 }, { id: v1.id, version: 2, x: 1 }, { id: "mch_0123456789abcdefghjk", version: 2 }, [v1.id, 2]]) {
    await refused(put(owner, orgId, "shadeform", "third", bad), "badExpected");
  }
  for (const [id, version] of [[v1.id!, "0"], [v1.id!, "02"], [v1.id!, "2.0"], [v1.id!, ""], ["crd_x", "2"], [v1.id!, "-2"]] as const) {
    await refused(del(owner, orgId, "shadeform", id, version), "badExpected");
  }
  await refused(owner.call("deleteCredential", { params: { orgId, provider: "shadeform" } }), "badExpected");
  assert.equal(s.b.credentials.size, 2);
  assert.deepEqual(await del(owner, orgId, "shadeform", v1.id!, 2), { removed: true });
});

test("the assurance route: a fresh sign-in, then the authenticator's code; owners of byok organizations only", async () => {
  const s = setup();
  const orgId = s.org.id;
  const verify = (c: Client, code: unknown, org = orgId) => c.call("verifyCredentialAssurance", { params: { orgId: org }, body: { code } as never });
  await refused(verify(s.client, "246810"), "signedOut");
  await refused(verify(s.as(s.demo.emails.manager), "246810"), "notOwner");
  const owner = s.as(s.demo.emails.owner);
  await refused(verify(owner, "246810", s.demo.orgId), "notByok");
  s.b.advance(1000);
  assert.deepEqual(await verify(owner, "246810"), { recentAuthForMs: RECENT_AUTH_WINDOW_MS - 1000 });
  for (const bad of ["135791", "24681", "2468100", 246810, null, "24681a"]) await refused(verify(owner, bad), "mfaInvalid");
  s.b.hasAuthenticator = false;
  await refused(verify(owner, "246810"), "mfaRequired");
  s.b.hasAuthenticator = true;
  s.b.advance(RECENT_AUTH_WINDOW_MS);
  await refused(verify(owner, "246810"), "reauthenticate");
});

test("replace: refused while a machine started on the key itself still runs (machinesRunning); a new key set after a removal isn't held by the old key's machines (Codex on #207)", async () => {
  const s = setup();
  const b = s.b;
  b.offers = b.offers.filter((o) => o.provider !== "runpod"); // (so an L4 lands on hyperstack)
  const ada = s.user(s.demo.emails.member);
  b.addMember(s.project.id, { email: ada.email, userId: ada.id, allocation: 25_000_000 });
  const owner = s.as(s.demo.emails.owner);
  const ownerId = b.currentUserId;
  const first = (await put(owner, s.org.id, "hyperstack", KEY)) as { id: string; version: number };
  b.currentUserId = ada.id;
  assert.equal(b.request("POST", `/v1/projects/${s.project.id}/machines`, {}, { gpuType: "L4" }).status, 200);
  b.currentUserId = ownerId;
  await refused(put(owner, s.org.id, "hyperstack", `${KEY}2`, { id: first.id, version: 1 }), "machinesRunning");
  // (removed, then a new key set: the running machine is on the old key, so the new one may be replaced)
  await del(owner, s.org.id, "hyperstack", first.id, 1);
  const second = (await put(owner, s.org.id, "hyperstack", `${KEY}3`)) as { id: string; version: number };
  const replaced = (await put(owner, s.org.id, "hyperstack", `${KEY}4`, { id: second.id, version: 1 })) as { id: string; version: number };
  assert.deepEqual([replaced.id, replaced.version], [second.id, 2]);
});
