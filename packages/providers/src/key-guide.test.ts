import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * The per-provider key guides (`<provider>/key-guide.json`): the permissions a customer grants their provider key,
 * shown next to the key field in onboarding. Each row's `routes` are in the plugin allowlist's form ("METHOD /path",
 * `:id` for an id segment, no query); the conformance suite checks that every allowlisted route has a row.
 */
const SRC = new URL("./", import.meta.url);
/** Every provider folder that has a guide (found, not hand-listed, so a new provider's guide is tested as soon as it lands). */
const PROVIDERS = readdirSync(SRC, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(new URL(`./${d.name}/key-guide.json`, SRC)))
  .map((d) => d.name)
  .sort();

test("the guides found include Vast and RunPod", () => {
  for (const p of ["runpod", "vast"]) assert.ok(PROVIDERS.includes(p), p);
});
const ROUTE = /^(GET|POST|PUT|PATCH|DELETE) \/(?:[a-z0-9_.-]+|:id)(?:\/(?:[a-z0-9_.-]+|:id))*\/?$/;

function load(provider: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`./${provider}/key-guide.json`, import.meta.url), "utf8")) as Record<string, unknown>;
}

for (const provider of PROVIDERS) {
  test(`${provider} key guide: shape, route form, no route or scope twice, nothing both granted and avoided`, () => {
    const g = load(provider);
    assert.deepEqual(Object.keys(g).sort(), ["avoid", "consoleUrl", "keyKind", "note", "provider", "rows"]);
    assert.equal(g["provider"], provider);
    assert.ok(typeof g["consoleUrl"] === "string" && g["consoleUrl"].startsWith("https://"));
    assert.ok(typeof g["keyKind"] === "string" && g["keyKind"] !== "");
    assert.ok(typeof g["note"] === "string");
    const rows = g["rows"] as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(rows) && rows.length > 0);
    const scopes = new Set<string>();
    const routes = new Set<string>();
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ["routes", "scope", "why"]);
      assert.ok(typeof row["scope"] === "string" && row["scope"] !== "");
      assert.ok(typeof row["why"] === "string" && row["why"] !== "");
      assert.ok(!scopes.has(row["scope"] as string), `scope ${String(row["scope"])} listed twice`);
      scopes.add(row["scope"] as string);
      const rs = row["routes"] as unknown[];
      assert.ok(Array.isArray(rs) && rs.length > 0);
      for (const r of rs) {
        assert.ok(typeof r === "string" && ROUTE.test(r), `route ${String(r)} not in "METHOD /path" form`);
        assert.ok(!routes.has(r), `route ${r} listed twice`);
        routes.add(r);
      }
    }
    const avoid = g["avoid"] as unknown[];
    assert.ok(Array.isArray(avoid));
    assert.equal(new Set(avoid).size, avoid.length, "an avoid entry listed twice");
    for (const a of avoid) assert.ok(typeof a === "string" && !scopes.has(a), `${String(a)} both granted and avoided`);
  });
}

test("the route form refuses queries, full URLs, lower-case methods and other placeholders", () => {
  for (const ok of ["GET /v2/pods", "DELETE /api/v0/instances/:id/", "POST /api/v0/bundles/"]) assert.ok(ROUTE.test(ok), ok);
  for (const bad of ["GET /v2/pods?limit=1", "GET https://api.runpod.io/v2/pods", "get /v2/pods", "GET /v2/pods/{id}", "GET v2/pods", "GET /v2//pods"]) {
    assert.ok(!ROUTE.test(bad), bad);
  }
});
