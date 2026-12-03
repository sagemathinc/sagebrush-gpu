import { test } from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_IDS } from "@sbgpu/api";
import { providerCredentialCheck } from "./provider-check.ts";

test("the provider key check: RunPod only, the key as the bearer of a list and an impossible delete, to RunPod only", async () => {
  const seen: Array<[string, string, string | null]> = [];
  const replies = [new Response(JSON.stringify({ pods: [], pagination: { hasNextPage: false, nextCursor: null } }), { status: 200 }), new Response(JSON.stringify({ status: 404 }), { status: 404 })];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push([String(init?.method), String(input), new Headers(init?.headers).get("authorization")]);
    return replies.shift()!;
  }) as typeof fetch;
  const c = providerCredentialCheck(f);
  assert.deepEqual(c.providers, ["runpod"]);
  assert.equal(await c.check("runpod", "rpa_test_key_not_a_secret_0000"), "ok");
  assert.deepEqual(seen.map(([m, u]) => [m, new URL(u).origin + new URL(u).pathname]), [["GET", "https://api.runpod.io/v2/pods"], ["DELETE", "https://api.runpod.io/v2/pods/sbgpu-keycheck-0"]]);
  assert.ok(seen.every(([, , a]) => a === "Bearer rpa_test_key_not_a_secret_0000"));
  seen.length = 0;
  for (const p of PROVIDER_IDS.filter((p) => p !== "runpod")) assert.equal(await c.check(p, "k"), "error", p);
  assert.equal(seen.length, 0, "no other provider's key goes anywhere");
});
