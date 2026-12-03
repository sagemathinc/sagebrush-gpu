// R2's locally signed temporary credentials (r2.ts): the config's checks, and each credential's
// claims, derivation and bounds. Nothing here calls R2; the proof rows against real R2 run on DEV.
import { test } from "node:test";
import assert from "node:assert/strict";
import { jwtVerify } from "jose";
import { STORAGE_PURPOSE_ACTIONS } from "@sbgpu/api";
import { r2Config, r2Storage, type R2Config } from "./r2.ts";

const C: R2Config = { accountId: "0123456789abcdef0123456789abcdef", bucket: "sbgpu-dev", parentAccessKeyId: "parent-key", parentSecretAccessKey: "parent-secret" };
const ENV = { R2_ACCOUNT_ID: C.accountId, R2_BUCKET: C.bucket, R2_PARENT_ACCESS_KEY_ID: C.parentAccessKeyId, R2_PARENT_SECRET_ACCESS_KEY: C.parentSecretAccessKey };
const T = 1_800_000_000_123;
const PREFIX = "p/prj_00000000000000000000/m/mbr_00000000000000000000/mch_00000000000000000000/";

async function open(sessionToken: string, secret = C.parentSecretAccessKey, at = T) {
  const s = atob(sessionToken);
  assert.ok(s.startsWith("jwt/"), "the session token is base64 of jwt/<JWT>");
  const jwt = s.slice(4);
  // (verified at the mint's own time, not the calendar's)
  return { jwt, ...(await jwtVerify(jwt, new TextEncoder().encode(secret), { algorithms: ["HS256"], currentDate: new Date(at) })) };
}
const sha256 = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (x) => x.toString(16).padStart(2, "0")).join("");

test("config: all four fields, each well formed, else none (the route answers unavailable)", () => {
  assert.deepEqual(r2Config(ENV), C);
  assert.equal(r2Config({}), null, "nothing set");
  for (const [k, bad] of [
    ["R2_ACCOUNT_ID", undefined], ["R2_ACCOUNT_ID", "0123456789ABCDEF0123456789ABCDEF"], ["R2_ACCOUNT_ID", "0123"], ["R2_ACCOUNT_ID", 5],
    ["R2_BUCKET", undefined], ["R2_BUCKET", "ab"], ["R2_BUCKET", "-bucket"], ["R2_BUCKET", "Bucket"], ["R2_BUCKET", "b".repeat(64)],
    ["R2_PARENT_ACCESS_KEY_ID", undefined], ["R2_PARENT_ACCESS_KEY_ID", ""], ["R2_PARENT_ACCESS_KEY_ID", "k".repeat(129)], ["R2_PARENT_ACCESS_KEY_ID", "   "], ["R2_PARENT_ACCESS_KEY_ID", "key id"], ["R2_PARENT_ACCESS_KEY_ID", "k\n"], ["R2_PARENT_ACCESS_KEY_ID", "key.id"], ["R2_PARENT_ACCESS_KEY_ID", "key/id"], ["R2_PARENT_ACCESS_KEY_ID", "key+id"],
    ["R2_PARENT_SECRET_ACCESS_KEY", undefined], ["R2_PARENT_SECRET_ACCESS_KEY", ""], ["R2_PARENT_SECRET_ACCESS_KEY", " "], ["R2_PARENT_SECRET_ACCESS_KEY", "s".repeat(257)],
  ] as const) {
    assert.equal(r2Config({ ...ENV, [k]: bad }), null, `${k}=${String(bad)}`);
  }
  assert.equal(r2Config({ ...ENV, R2_BUCKET: "abc" })?.bucket, "abc", "the shortest bucket name");
  assert.equal(r2Config({ ...ENV, R2_PARENT_ACCESS_KEY_ID: "k".repeat(128) })?.parentAccessKeyId.length, 128, "the longest key id");
  assert.equal(r2Config({ ...ENV, R2_PARENT_ACCESS_KEY_ID: "Az09_-" })?.parentAccessKeyId, "Az09_-", "the agent's own key id alphabet");
});

test("a credential: the parent's key id, the JWT's SHA-256 as the secret, base64(jwt/JWT) as the session token; signed with the parent secret", async () => {
  const s = r2Storage(C, () => T);
  assert.deepEqual([s.bucket, s.endpoint], [C.bucket, `https://${C.accountId}.r2.cloudflarestorage.com`]);
  const cred = await s.mint({ prefix: PREFIX, actions: STORAGE_PURPOSE_ACTIONS.save, ttlMs: 900_000 });
  assert.equal(cred.accessKeyId, C.parentAccessKeyId);
  const { jwt, payload, protectedHeader } = await open(cred.sessionToken);
  assert.equal(cred.secretAccessKey, await sha256(jwt));
  assert.deepEqual(protectedHeader, { alg: "HS256", typ: "JWT" });
  assert.deepEqual(payload, {
    bucket: C.bucket,
    actions: ["GetObject", "HeadObject", "ListObjectsV2", "PutObject"],
    paths: { prefixPaths: [`${PREFIX}data/`, `${PREFIX}index/`, `${PREFIX}snapshots/`, `${PREFIX}keys/`], objectPaths: [`${PREFIX}config`] },
    sub: C.accountId,
    iss: C.parentAccessKeyId,
    aud: `${C.accountId}.r2.cloudflarestorage.com`,
    iat: Math.floor(T / 1000),
    exp: Math.floor(T / 1000) + 900,
  });
  await assert.rejects(open(cred.sessionToken, "another secret"), "not signed with another key");
});

test("each purpose's actions exactly: a restore reads and lists; a save and a final save also put, never delete (the G3b ruling)", async () => {
  const s = r2Storage(C, () => T);
  const actions = async (purpose: keyof typeof STORAGE_PURPOSE_ACTIONS) =>
    (await open((await s.mint({ prefix: PREFIX, actions: STORAGE_PURPOSE_ACTIONS[purpose], ttlMs: 60_000 })).sessionToken)).payload.actions;
  assert.deepEqual(await actions("restore"), ["GetObject", "HeadObject", "ListObjectsV2"]);
  assert.deepEqual(await actions("save"), ["GetObject", "HeadObject", "ListObjectsV2", "PutObject"]);
  assert.deepEqual(await actions("final"), ["GetObject", "HeadObject", "ListObjectsV2", "PutObject"]);
});

test("the expiry is the last whole second at or before now + ttl (the record's window always covers it)", async () => {
  for (const [now, ttlMs, exp] of [
    [T, 60_999, Math.floor(T / 1000) + 61], [1_800_000_000_999, 1_000, 1_800_000_001], [1_800_000_000_000, 3_600_000, 1_800_003_600],
    // (late in a second, the credential still reaches the last whole second within the window, not a second short)
    [1_800_000_000_999, 1_001, 1_800_000_002], [1_800_000_000_999, 1_999, 1_800_000_002], [1_800_000_000_500, 1_499, 1_800_000_001],
  ] as const) {
    const cred = await r2Storage(C, () => now).mint({ prefix: PREFIX, actions: ["get"], ttlMs });
    const { payload } = await open(cred.sessionToken, C.parentSecretAccessKey, now);
    assert.equal(payload.exp, exp, `${now} + ${ttlMs}`);
    assert.equal(cred.expiresMs, exp * 1000, "the minter reports its signed expiry");
    assert.ok(payload.exp! * 1000 <= now + ttlMs && payload.exp! * 1000 > now + ttlMs - 1000, "the last whole second within the window");
  }
});

test("refused, never a whole-bucket or empty credential: no prefix, the root, a leading slash, no trailing slash, anything but a machine's prefix; no action; under a second", async () => {
  const s = r2Storage(C, () => T);
  for (const prefix of ["", "/", "/p/x/", "p/x", "a", "a/", `${PREFIX}data/`]) {
    await assert.rejects(s.mint({ prefix, actions: ["get"], ttlMs: 60_000 }), RangeError, JSON.stringify(prefix));
  }
  await assert.rejects(s.mint({ prefix: PREFIX, actions: [], ttlMs: 60_000 }), RangeError);
  await assert.rejects(s.mint({ prefix: PREFIX, actions: ["get"], ttlMs: 999 }), RangeError);
  await assert.rejects(s.mint({ prefix: PREFIX, actions: ["get"], ttlMs: Number.NaN }), RangeError);
  assert.ok(await s.mint({ prefix: PREFIX, actions: ["get"], ttlMs: 1_000 }), "the shortest ttl");
});

test("bounded by notAfterMs (a final save's deadline): the last whole second within both, whenever the mint runs; at or past it, already expired", async () => {
  for (const [now, ttlMs, notAfterMs, exp] of [
    [1_800_000_000_000, 600_000, 1_800_000_300_500, 1_800_000_300],
    [1_800_000_000_999, 1_000, 1_800_000_001_999, 1_800_000_001],
    [1_800_000_000_000, 60_000, 1_800_000_900_000, 1_800_000_060],
    [1_800_000_001_000, 1_000, 1_800_000_001_000, 1_800_000_001],
  ] as const) {
    const cred = await r2Storage(C, () => now).mint({ prefix: PREFIX, actions: ["get"], ttlMs, notAfterMs });
    assert.equal(cred.expiresMs, exp * 1000, `${now} ${ttlMs} ${notAfterMs}`);
    assert.ok(cred.expiresMs! <= notAfterMs && cred.expiresMs! <= now + ttlMs);
  }
});
