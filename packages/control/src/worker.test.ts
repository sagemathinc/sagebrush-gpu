import { HARNESS_PROJECT } from "./harness.ts";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newId, type Key } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { SECURITY_HEADERS } from "./http.ts";
import { inspect } from "node:util";
import { renderBootCommand } from "@sbgpu/machine";
import { RunPodAdapter } from "@sbgpu/providers";
import { configFromEnv } from "./app.ts";
import { CONTAINER_WATCHDOG_SELECT } from "./container.ts";
import { ERADICATION_CHECKS } from "./enroll.ts";
import { CONTAINER_PENDING_SELECT, apiDeps, backgroundFailureLine, cleanupDepsFrom, containerDeps, createWorker, guardedWaitUntil, placementDeps, runpodOrgProvider } from "./worker.ts";
import type { ContainerProvider } from "./container.ts";
import { AFTER_CLEANUP_JOBS, PRUNE_BATCH, credentialRecheck } from "./jobs.ts";
import { d1Db, type D1Like } from "./db.ts";
import { credentialKeys, sealCredential } from "./credential-seal.ts";

// The deploy config, as deployed: the tests take its bindings, vars and asset handling
// from it (only the assets directory is a fixture, as the UI's build isn't in the repo).
const WRANGLER = JSON.parse(readFileSync(new URL("../wrangler.json", import.meta.url), "utf8")) as {
  main: string;
  assets: { binding: string; not_found_handling: "single-page-application"; run_worker_first: boolean };
  d1_databases: Array<{ binding: string; database_name: string; migrations_dir: string }>;
  durable_objects: { bindings: Array<{ name: string; class_name: string }> };
  triggers: { crons: string[] };
  vars: Record<string, string>;
};
const APP = WRANGLER.vars.APP_ORIGIN!;

function start(vars: Record<string, string> = WRANGLER.vars): Promise<StartedWorker> {
  const d1 = WRANGLER.d1_databases[0]!;
  return startWorker({
    entry: `packages/control/${WRANGLER.main}`,
    durableObjects: Object.fromEntries(WRANGLER.durable_objects.bindings.map((b) => [b.name, b.class_name])),
    bindings: vars,
    d1Databases: [d1.binding],
    migrations: { [d1.binding]: [`packages/control/${d1.migrations_dir}`] },
    assets: {
      directory: "packages/control/fixtures/assets",
      binding: WRANGLER.assets.binding,
      notFoundHandling: WRANGLER.assets.not_found_handling,
      runWorkerFirst: WRANGLER.assets.run_worker_first,
    },
  });
}

let w: StartedWorker;
before(async () => {
  w = await start();
});
after(async () => {
  await w?.dispose();
});

const get = (url: string, init?: RequestInit) => w.mf.dispatchFetch(url, init as never) as unknown as Promise<Response>;

function secured(res: Response, what: string) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (k === "cache-control") continue; // (left to the asset)
    assert.equal(res.headers.get(k), v, `${what}: ${k}`);
  }
}

test("the deploy config: the Worker runs before every asset, the SPA fallback, a cron every minute, placeholders only", () => {
  assert.equal(WRANGLER.assets.run_worker_first, true);
  // no workers.dev route around the zone's edge (the VM announce trusts the edge's client-IP header)
  assert.equal((WRANGLER as unknown as { workers_dev: unknown }).workers_dev, false);
  assert.equal(WRANGLER.assets.not_found_handling, "single-page-application");
  assert.deepEqual(WRANGLER.triggers.crons, ["* * * * *"]);
  // (Workers Logs on: control's "control: alert: ..." lines, a final-save hold's among them, are kept and searchable,
  // not only seen by a live tail (the coordinator's ruling on #276). Its own console lines only: the invocation records
  // stay off, as they carry each request's URL, and the sign-in callback's carries a one-time code (Codex on #283))
  assert.deepEqual((WRANGLER as unknown as { observability: unknown }).observability, { enabled: true, logs: { enabled: true, invocation_logs: false } });
  const text = readFileSync(new URL("../wrangler.json", import.meta.url), "utf8");
  assert.doesNotMatch(text, /account_id/);
  for (const id of text.match(/"database_id":\s*"([^"]*)"/g) ?? []) assert.match(id, /"0{8}-0{4}-0{4}-0{4}-0{12}"/);
  // the app's origin is decided per environment (top level is DEV, env.prod is PROD); the machine domain is still
  // example.com; WorkOS ids are the all-zero placeholder (the issuer and JWKS are the environment's, set at deploy); the
  // pair attestations' aud is the tier's fleet service origin, never control's (P1')
  const prod = (WRANGLER as unknown as { env: { prod: typeof WRANGLER } }).env.prod;
  assert.deepEqual(Object.keys((WRANGLER as unknown as { env: object }).env), ["prod"]);
  for (const [vars, origin, aud] of [[WRANGLER.vars, "https://gpu-dev.sagebrush.space", "https://dev.sagebrush.space"], [prod.vars, "https://gpu.sagebrush.space", "https://sagebrush.space"]] as const) {
    assert.deepEqual(Object.keys(vars).sort(), ["APP_ORIGIN", "MACHINE_DOMAIN", "PAIR_ATTESTATION_AUD", "WORKOS_CLIENT_ID", "WORKOS_ISSUER", "WORKOS_JWKS_URL"]);
    for (const [k, v] of Object.entries(vars)) {
      if (k === "APP_ORIGIN") assert.equal(v, origin, k);
      else if (k === "PAIR_ATTESTATION_AUD") assert.equal(v, aud, k);
      else if (k.startsWith("WORKOS_")) assert.match(v, /client_0{26}$/, k);
      else assert.match(v, /example\.com$/, k);
    }
  }
  // PROD repeats DEV's bindings (wrangler doesn't inherit them into an env), with its own database
  assert.deepEqual(prod.durable_objects, WRANGLER.durable_objects);
  assert.deepEqual(prod.triggers, WRANGLER.triggers);
  assert.deepEqual(prod.d1_databases.map((d) => ({ ...d, database_name: "" })), WRANGLER.d1_databases.map((d) => ({ ...d, database_name: "" })));
  assert.notEqual(prod.d1_databases[0]!.database_name, WRANGLER.d1_databases[0]!.database_name);
});

test("static assets: the app's files and its paths, each with the security headers", async () => {
  for (const [path, body] of [
    ["/", "fixture index"],
    ["/?token=a-one-time-token", "fixture index"], // (the sign-in landing page)
    ["/p/prj_00000000000000000000/members", "fixture index"], // (an app path: the SPA fallback)
    ["/app.js", "fixture app"],
    ["/v1beta", "fixture index"], // (only /v1 and /v1/... are the API)
  ] as const) {
    const res = await get(APP + path);
    assert.equal(res.status, 200, path);
    assert.match(await res.text(), new RegExp(body), path);
    secured(res, path);
  }
  const head = await get(APP + "/", { method: "HEAD" });
  assert.equal(head.status, 200);
  secured(head, "HEAD /");
});

test("the API: answered by the app, with its headers; other paths and methods get nothing", async () => {
  const me = await get(APP + "/v1/me");
  assert.equal(me.status, 401);
  assert.equal(((await me.json()) as { error: { code: string } }).error.code, "unauthenticated");
  assert.equal(me.headers.get("cache-control"), "no-store");
  secured(me, "/v1/me");
  for (const [method, path] of [["GET", "/v1"], ["GET", "/v1/nope"], ["GET", "/api/nope"], ["POST", "/"], ["DELETE", "/app.js"], ["PUT", "/p/x"]] as const) {
    const res = await get(APP + path, { method, headers: { origin: APP } });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "notFound", `${method} ${path}`);
    secured(res, `${method} ${path}`);
  }
});

test("no email sign-in: the link routes answer not implemented, and nothing is stored", async () => {
  const db = await w.mf.getD1Database("DB");
  await db.prepare(`INSERT INTO users (id, email, created_ms) VALUES (?, 'known@example.com', 0)`).bind(newId("user")).run();
  const res = await get(APP + "/v1/auth/email-link", { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify({ email: "known@example.com" }) });
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, "notFound");
  secured(res, "email-link");
  assert.equal(await db.prepare(`SELECT name FROM sqlite_master WHERE name = 'sign_in_links'`).first(), null);
});

test("only the app's origin: machine hosts, other hosts and plain http get nothing", async () => {
  for (const url of [
    `https://m-${newId("machine")}.${WRANGLER.vars.MACHINE_DOMAIN}/`,
    "https://other.example.net/",
    APP.replace("https:", "http:") + "/",
    APP + ":8443/",
  ]) {
    const res = await get(url);
    assert.equal(res.status, 404, url);
    secured(res, url);
    assert.doesNotMatch(await res.text(), /fixture/, url);
  }
});

test("the relay: its refusals carry the headers; an upgrade reaches the machine's Durable Object", async () => {
  const mch = newId("machine");
  for (const [path, status] of [
    [`/api/relay/v1/peer?machine=${mch}`, 426], // (not an upgrade)
    ["/api/relay/v1/nope", 404],
  ] as const) {
    const res = await get(APP + path);
    assert.equal(res.status, status, path);
    secured(res, path);
  }
  const bad = await get(APP + "/api/relay/v1/peer?machine=nope", { headers: { upgrade: "websocket" } });
  assert.equal(bad.status, 400);
  secured(bad, "bad machine id");
  // (Miniflare's response carries the client end of the socket, workerd-style: accept, then close)
  const up = (await get(APP + `/api/relay/v1/peer?machine=${mch}`, { headers: { upgrade: "websocket" } })) as Response & { webSocket: { accept(): void; close(code: number): void } | null };
  assert.equal(up.status, 101);
  assert.ok(up.webSocket);
  up.webSocket.accept();
  up.webSocket.close(1000);
});

test("the scheduled run prunes expired sessions, at most a batch per run, soonest expired first", async () => {
  const db = await w.mf.getD1Database("DB");
  const now = Date.now();
  const user = newId("user");
  await db.prepare(`INSERT INTO users (id, email, created_ms) VALUES (?, 'p@example.com', 0)`).bind(user).run();
  const hex = (i: number, tag: string) => (tag + i.toString(16)).padStart(64, "0");
  const stmts = [];
  // (session i expired i seconds before session 0)
  for (let i = 0; i < PRUNE_BATCH + 100; i++) {
    stmts.push(db.prepare(`INSERT INTO sessions (id_sha256, user_id, created_ms, expires_ms) VALUES (?, ?, ?, ?)`).bind(hex(i, "b"), user, 0, now - 1000 - i * 1000));
  }
  // kept: a live session
  stmts.push(db.prepare(`INSERT INTO sessions (id_sha256, user_id, created_ms, expires_ms) VALUES (?, ?, ?, ?)`).bind(hex(1, "d"), user, now, now + 3_600_000));
  await db.batch(stmts);
  const count = async () => (await db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?`).bind(user).first<{ n: number }>())!.n;
  const has = async (id: string) => !!(await db.prepare(`SELECT 1 FROM sessions WHERE id_sha256 = ?`).bind(id).first());
  const worker = await w.mf.getWorker();
  await worker.scheduled({ cron: WRANGLER.triggers.crons[0]!, scheduledTime: new Date(now) });
  assert.equal(await count(), 101);
  assert.deepEqual([await has(hex(0, "b")), await has(hex(PRUNE_BATCH + 99, "b"))], [true, false]);
  await worker.scheduled({ cron: WRANGLER.triggers.crons[0]!, scheduledTime: new Date(now) });
  assert.equal(await count(), 1);
  assert.ok(await has(hex(1, "d")));
});

test("a bad deploy config: every request refused with the headers, nothing served", async () => {
  const bad = await start({ ...WRANGLER.vars, APP_ORIGIN: "http://gpu.example.com" });
  try {
    for (const path of ["/", "/v1/me", "/app.js"]) {
      const res = (await bad.mf.dispatchFetch("https://gpu.example.com" + path)) as unknown as Response;
      assert.equal(res.status, 500, path);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "internal");
      secured(res, path);
    }
  } finally {
    await bad.dispose();
  }
});

// ---- in Node: the parts the runtime doesn't show

test("background failures log their kind only, never their message", () => {
  const line = backgroundFailureLine(new TypeError("mail to someone@example.com with https://x/?token=secret failed"));
  assert.equal(line, "control: background work failed (TypeError)");
  assert.equal(backgroundFailureLine("x"), "control: background work failed (string)");
});

test("background work: a failure is caught (the Worker sees settled work) and logged by kind", async () => {
  const handed: Promise<unknown>[] = [];
  const logs: string[] = [];
  const wait = guardedWaitUntil({ waitUntil: (p) => handed.push(p) }, (l) => logs.push(l));
  wait(Promise.reject(new RangeError("to someone@example.com")));
  wait(Promise.resolve(1));
  await Promise.all(handed); // (would reject if a failure got through)
  assert.deepEqual(logs, ["control: background work failed (RangeError)"]);
});

test("scheduled: every job runs even if one fails; then the run fails, naming it; failures log no message", async () => {
  const ran: string[] = [];
  const logs: string[] = [];
  const worker = createWorker({
    now: () => 123,
    log: (l) => logs.push(l),
    jobs: [
      { name: "one", run: async (e) => (ran.push(`one@${e.now}`), 2) },
      { name: "two", run: async () => { ran.push("two"); throw new Error("secret detail"); } },
      { name: "three", run: async () => (ran.push("three"), 0) },
    ],
  });
  const env = { DB: { prepare() { throw new Error("unused"); }, batch() { throw new Error("unused"); } } } as never;
  await assert.rejects(worker.scheduled({ scheduledTime: 0, cron: "* * * * *" }, env, { waitUntil() {} }), /scheduled jobs failed: two$/);
  assert.deepEqual(ran, ["one@123", "two", "three"]);
  assert.deepEqual(logs, ["control: one: 2", "control: scheduled job two failed (Error)"]);
  // all well: no error
  await createWorker({ log: () => {}, jobs: [{ name: "ok", run: async () => 0 }] }).scheduled({ scheduledTime: 0, cron: "" }, env, { waitUntil() {} });
});

// ---- container launch (off by default): the Worker's wiring

const BASE_VARS = { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" };
const RELEASE = {
  SBGPU_CONTAINER_IMAGE: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
  SBGPU_AGENT_URL: "https://cdn.example.com/agent/sbgpu-agent.tar.gz",
  SBGPU_AGENT_SHA256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
};

test("cleanupDepsFrom asks its provider source once, and keeps the release's image and launcher on that provider", () => {
  const full = configFromEnv({ ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod" });
  const provider = {} as ContainerProvider;
  let asked = 0;
  // (usable the first time, then not: a second ask would lose the launch deps)
  const d = cleanupDepsFrom(full, () => (asked++ === 0 ? { provider } : { unusable: "gone" }));
  assert.equal(asked, 1);
  assert.ok("deps" in d);
  assert.equal(d.deps.provider, provider);
  assert.equal(d.deps.expect.image, RELEASE.SBGPU_CONTAINER_IMAGE);
  assert.ok(d.deps.expect.launcher.length > 0);
});

test("containerDeps: off by default; on but unusable without the installation or the key; usable: our RunPod adapter, the release's image and launcher", () => {
  assert.deepEqual(containerDeps(configFromEnv(BASE_VARS), "k", fetch), { off: true });
  const on = configFromEnv({ ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on" });
  assert.deepEqual(containerDeps(on, "k", fetch), { unusable: "SBGPU_INSTALLATION is unset" });
  const full = configFromEnv({ ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod" });
  for (const key of [undefined, "", 5]) assert.deepEqual(containerDeps(full, key, fetch), { unusable: "RUNPOD_API_KEY is unset" }, String(key));
  const d = containerDeps(full, "rpa_SECRETKEYVALUE0000", fetch);
  assert.ok("deps" in d);
  assert.ok(d.deps.provider instanceof RunPodAdapter);
  const boot = renderBootCommand({ agentUrl: RELEASE.SBGPU_AGENT_URL, agentSha256: RELEASE.SBGPU_AGENT_SHA256, controlUrl: "https://gpu.example.com", mode: "container" });
  assert.ok("argv" in boot);
  assert.deepEqual(d.deps.expect, { image: RELEASE.SBGPU_CONTAINER_IMAGE, launcher: boot.argv, bootEnv: "SBGPU_BOOT_TOKEN", ports: ["7780/http", "22/tcp"] });
  assert.ok(!inspect(d, { depth: null, showHidden: true }).includes("SECRETKEYVALUE"), "the key isn't visible in the deps");
});

/**
 * A D1 that answers every read with no rows and records each statement's SQL; `pending` makes the
 * due-container-launch read find one (or, "fail", throw), `failReads` every read throw.
 */
function recordingD1(failReads = false, pending: boolean | "fail" = false) {
  const sqls: string[] = [];
  const stmt = (sql: string) => ({
    bind: () => ({
      all: async () => {
        sqls.push(sql);
        if (failReads) throw new Error("d1 down");
        if (sql === CONTAINER_PENDING_SELECT && pending === "fail") throw new Error("d1 down");
        if (sql === CONTAINER_PENDING_SELECT && pending === true) return { results: [{ one: 1 }] };
        return { results: [] };
      },
      run: async () => (sqls.push(sql), { meta: { changes: 0 } }),
    }),
  });
  return { sqls, d1: { prepare: (sql: string) => stmt(sql), batch: async () => [] } };
}

/**
 * Runs `f` with the global fetch answering RunPod's pod list as empty (or failing), recording each
 * URL; the scheduled run's adapters use the global fetch.
 */
async function withRunPod<T>(f: (urls: string[]) => Promise<T>, fails = false): Promise<T> {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    urls.push(String(input instanceof Request ? input.url : input));
    if (fails) return new Response("{}", { status: 503 });
    return new Response(JSON.stringify({ pods: [], pagination: { hasNextPage: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    return await f(urls);
  } finally {
    globalThis.fetch = real;
  }
}

test("placementDeps: RunPod's lister only when container launch is on and usable; none when off or unusable", () => {
  const clock = () => 5;
  const on = configFromEnv({ ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod" });
  const p = placementDeps(on, "k", fetch, clock);
  assert.ok(p !== null && p.listers.runpod instanceof RunPodAdapter && Object.keys(p.listers).length === 1 && p.clock === clock);
  assert.equal(placementDeps(configFromEnv(BASE_VARS), "k", fetch, clock), null, "off");
  assert.equal(placementDeps(on, undefined, fetch, clock), null, "on but no key");
  assert.equal(placementDeps(configFromEnv({ ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on" }), "k", fetch, clock), null, "on but no installation");
});

test("the API's dependencies: on and usable, the start route gets RunPod's lister at the Worker's clock and the container launch; off, neither", () => {
  const now = () => 7;
  const ON = { ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod" };
  const on = apiDeps({ DB: recordingD1().d1, ...ON, RUNPOD_API_KEY: "k" } as never, configFromEnv(ON), now, () => {}, () => {});
  assert.ok(on.placement !== null && on.placement !== undefined && on.placement.listers.runpod instanceof RunPodAdapter && on.placement.clock === now);
  assert.ok(on.container !== null && on.container !== undefined);
  const off = apiDeps({ DB: recordingD1().d1, ...BASE_VARS, RUNPOD_API_KEY: "k" } as never, configFromEnv(BASE_VARS), now, () => {}, () => {});
  assert.deepEqual([off.placement, off.container], [null, null]);
});

test("scheduled: the orphan sweep reads RunPod's pod list whenever this deployment has an installation and a key, whatever the flag; a sweep that fails fails the run by name", async () => {
  const KEYED = { SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k" };
  const cases: Array<[string, Record<string, string>, boolean]> = [
    ["on and usable", { ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", ...KEYED }, true],
    ["off, keyed, nothing due", { ...KEYED }, true],
    ["off, no key", { SBGPU_INSTALLATION: "prod" }, false],
    ["off, no installation", { RUNPOD_API_KEY: "k" }, false],
  ];
  for (const [why, vars, lists] of cases) {
    const logs: string[] = [];
    await withRunPod(async (urls) => {
      await createWorker({ now: () => 123, log: (l) => logs.push(l), jobs: [] }).scheduled({ scheduledTime: 0, cron: "" }, { DB: recordingD1().d1, ...BASE_VARS, ...vars } as never, { waitUntil() {} });
      assert.equal(urls.some((u) => /\/v2\/pods\?/.test(u)), lists, why);
    });
    assert.deepEqual(logs, [], why);
  }
  const logs: string[] = [];
  await withRunPod(async () => {
    await assert.rejects(
      createWorker({ now: () => 123, log: (l) => logs.push(l), jobs: [] }).scheduled({ scheduledTime: 0, cron: "" }, { DB: recordingD1().d1, ...BASE_VARS, ...KEYED } as never, { waitUntil() {} }),
      /scheduled jobs failed: container sweep$/,
    );
  }, true);
  assert.deepEqual(logs, ["control: scheduled job container sweep failed (Error)"]);
});

test("scheduled: the container watchdog runs only when container launch is on and usable; on but unusable is one alert line a run", async () => {
  const cases: Array<[Record<string, string>, boolean, string[]]> = [
    [{}, false, []],
    [{ ...RELEASE, SBGPU_CONTAINER_LAUNCH: "off" }, false, []],
    [{ ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on" }, false, ["control: alert: container launch is on but SBGPU_INSTALLATION is unset: launches not started"]],
    [{ ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod" }, false, ["control: alert: container launch is on but RUNPOD_API_KEY is unset: launches not started"]],
    [{ ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k" }, true, []],
  ];
  for (const [vars, ran, lines] of cases) {
    const logs: string[] = [];
    const r = recordingD1();
    const other: string[] = [];
    await withRunPod(() =>
      createWorker({ now: () => 123, log: (l) => logs.push(l), jobs: [{ name: "other", run: async () => (other.push("ran"), 0) }] }).scheduled(
        { scheduledTime: 0, cron: "" },
        { DB: r.d1, ...BASE_VARS, ...vars } as never,
        { waitUntil() {} },
      ),
    );
    assert.equal(r.sqls.includes(CONTAINER_WATCHDOG_SELECT), ran, JSON.stringify(vars));
    assert.deepEqual([logs, other], [lines, ["ran"]], JSON.stringify(vars));
  }
  // a failing container watchdog (and sweep) fails the run by name, after the other jobs; a bad deploy config only skips it
  const logs: string[] = [];
  const failing = recordingD1(true);
  await withRunPod(() =>
    assert.rejects(
      createWorker({ now: () => 123, log: (l) => logs.push(l), jobs: [] }).scheduled(
        { scheduledTime: 0, cron: "" },
        { DB: failing.d1, ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k" } as never,
        { waitUntil() {} },
      ),
      // (with the database down, the sweep fails too: it reads which organizations hold keys, #204)
      /scheduled jobs failed: container watchdog, container sweep$/,
    ),
  );
  assert.deepEqual(logs, ["control: scheduled job container watchdog failed (Error)", "control: scheduled job container sweep failed (Error)"]);
  const bad: string[] = [];
  await createWorker({ now: () => 123, log: (l) => bad.push(l), jobs: [] }).scheduled({ scheduledTime: 0, cron: "" }, { DB: recordingD1().d1, MACHINE_DOMAIN: "m.example.com", SBGPU_CONTAINER_LAUNCH: "on" } as never, { waitUntil() {} });
  assert.deepEqual(bad, ["control: the deploy config is invalid; no container watchdog"]);
});

test("scheduled: the late jobs (the key re-check) run after the container watchdog, so slow provider checks never take its time; a late job failing fails the run by name (Codex HOLD 1 on the re-check)", async () => {
  assert.deepEqual(AFTER_CLEANUP_JOBS, [credentialRecheck]);
  const r = recordingD1();
  const seen: boolean[] = [];
  const logs: string[] = [];
  await withRunPod(() =>
    assert.rejects(
      createWorker({
        now: () => 123,
        log: (l) => logs.push(l),
        jobs: [],
        lateJobs: [
          { name: "late", run: async () => (seen.push(r.sqls.includes(CONTAINER_WATCHDOG_SELECT)), 0) },
          { name: "late failing", run: async () => { throw new Error("secret detail"); } },
        ],
      }).scheduled({ scheduledTime: 0, cron: "" }, { DB: r.d1, ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k" } as never, { waitUntil() {} }),
      /scheduled jobs failed: late failing$/,
    ),
  );
  assert.deepEqual(seen, [true], "the watchdog had already read its due launches");
  assert.deepEqual(logs, ["control: scheduled job late failing failed (Error)"]);
});

test("scheduled: switched off, the container watchdog still runs while a container launch is due; if it can't, one alert line a run", async () => {
  const KEYED = { SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k" };
  const cases: Array<[string, Record<string, string>, boolean | "fail", boolean, string[]]> = [
    ["off, nothing due", { ...KEYED }, false, false, []],
    ["off, a launch due", { ...KEYED }, true, true, []],
    ["off with the release still set, a launch due", { ...RELEASE, SBGPU_CONTAINER_LAUNCH: "off", ...KEYED }, true, true, []],
    ["off, the due read failing (as if due)", { ...KEYED }, "fail", true, []],
    ["off, due, no installation", { RUNPOD_API_KEY: "k" }, true, false, ["control: alert: container launches are due but SBGPU_INSTALLATION is unset: they can't be ended"]],
    ["off, due, no key", { SBGPU_INSTALLATION: "prod" }, true, false, ["control: alert: container launches are due but RUNPOD_API_KEY is unset: they can't be ended"]],
    [
      "on but no key, due",
      { ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod" },
      true,
      false,
      ["control: alert: container launch is on but RUNPOD_API_KEY is unset: launches not started", "control: alert: container launches are due but RUNPOD_API_KEY is unset: they can't be ended"],
    ],
  ];
  for (const [why, vars, pending, ran, lines] of cases) {
    const logs: string[] = [];
    const r = recordingD1(false, pending);
    await withRunPod(() => createWorker({ now: () => 123, log: (l) => logs.push(l), jobs: [] }).scheduled({ scheduledTime: 0, cron: "" }, { DB: r.d1, ...BASE_VARS, ...vars } as never, { waitUntil() {} }));
    assert.equal(r.sqls.includes(CONTAINER_WATCHDOG_SELECT), ran, why);
    assert.deepEqual(logs, lines, why);
  }
});

test("the wiring, end to end: on and usable, a container enroll reaches its token lookup; the scheduled watchdog reads RunPod's list with the installation", async () => {
  const k = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as { privateKey: Parameters<typeof crypto.subtle.exportKey>[1]; publicKey: Parameters<typeof crypto.subtle.exportKey>[1] };
  const priv = (await crypto.subtle.exportKey("jwk", k.privateKey)) as Record<string, unknown>;
  const pub = (await crypto.subtle.exportKey("jwk", k.publicKey)) as Record<string, unknown>;
  const SIGNER = {
    AGENT_SIGNING_JWK: JSON.stringify({ kty: priv.kty, crv: priv.crv, d: priv.d, x: priv.x }),
    AGENT_SIGNING_KID: "k1",
    AGENT_PUBLIC_KEYS: JSON.stringify({ k1: { kty: pub.kty, crv: pub.crv, x: pub.x } }),
  };
  const ON = { ...RELEASE, SBGPU_CONTAINER_LAUNCH: "on", SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k" };
  const enrollBody = {
    bootToken: "A".repeat(43), agentVersion: "0.1.0", agentSha256: "0".repeat(64), providerMachineId: "pod1", mode: "container",
    eradication: { ok: true, checks: ERADICATION_CHECKS.map((name) => ({ name, ok: true })) }, gpu: null, hostname: "pod1",
  };
  // (1) a request: the app gets the container dependencies only when on and usable
  for (const [vars, reaches] of [[ON, true], [{ ...ON, SBGPU_CONTAINER_LAUNCH: "off" }, false], [{ ...ON, SBGPU_INSTALLATION: undefined }, false]] as const) {
    const r = recordingD1();
    const env: Record<string, unknown> = { DB: r.d1, ...BASE_VARS, ...SIGNER, ...vars };
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    const res = await createWorker({ log: () => {} }).fetch(
      new Request("https://gpu.example.com/v1/agent/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(enrollBody) }),
      env as never,
      { waitUntil() {} },
    );
    assert.equal(res.status, 403);
    assert.equal(r.sqls.some((q) => /FROM boot_tokens b[\s\S]*b\.mode = 'container'/.test(q)), reaches, JSON.stringify(vars));
  }
  // (2) the scheduled watchdog: a creating launch with no id is looked for by name, in RunPod's list,
  // which needs the installation (without it, the name can't be built and nothing is read): two
  // reads by the watchdog (its recovery by name, then its termination's), and one by the orphan sweep
  const real = globalThis.fetch;
  for (const [installation, reads] of [["prod", 3], [undefined, 0]] as const) {
    const urls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response("{}", { status: 503 });
    }) as typeof fetch;
    try {
      const r = recordingD1(false, true);
      const row = { machine_id: "mch_0a7km2x6veews5590ctj", incarnation: 1, provider_machine_id: null, watchdog_version: 0, outcome: "creating", created_ms: 0, reason: "create-deadline" };
      const d1 = {
        prepare: (sql: string) =>
          sql === CONTAINER_WATCHDOG_SELECT
            ? { bind: () => ({ all: async () => (r.sqls.push(sql), { results: [row] }), run: async () => ({ meta: { changes: 0 } }) }) }
            : /^SELECT provider, account_kind, account_org_id, credential_id, credential_version FROM launches/.test(sql)
              // (the launch's pinned account, for providerFor: ours)
              ? { bind: () => ({ all: async () => ({ results: [{ provider: "runpod", account_kind: "platform", account_org_id: null, credential_id: null, credential_version: null }] }), run: async () => ({ meta: { changes: 0 } }) }) }
              : r.d1.prepare(sql),
        batch: r.d1.batch,
      };
      const env: Record<string, unknown> = { DB: d1, ...BASE_VARS, ...ON };
      if (installation === undefined) delete env.SBGPU_INSTALLATION;
      const logs: string[] = [];
      await createWorker({ now: () => 10 ** 12, log: (l) => logs.push(l), jobs: [] }).scheduled({ scheduledTime: 0, cron: "" }, env as never, { waitUntil() {} }).catch(() => {});
      assert.equal(urls.filter((u) => /^https:\/\/(rest|api)\.runpod\.io\/v2\/pods\?/.test(u)).length, reads, `${String(installation)}: ${urls.join(" ")}`);
    } finally {
      globalThis.fetch = real;
    }
  }
});

// ---- the enroll batch's guard on D1 itself (SEC): the all-or-nothing proof rests on D1
// running a batch's statements in order, on one connection, in one transaction, so that
// changes() in a guard sees the write just before it. The native SQLite suite can't show that.

const WRITE_TOOK = "INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1";

test("D1: a write followed by the enroll guard commits when it changed one row, and rolls the whole batch back when it changed none", async () => {
  // (the guard the handler uses is exactly this statement)
  assert.ok(readFileSync(new URL("./enroll.ts", import.meta.url), "utf8").includes("`" + WRITE_TOOK + "`"));
  const db = d1Db((await w.mf.getD1Database("DB")) as unknown as D1Like);
  const [a, b, c] = [newId("user"), newId("user"), newId("user")];
  await db.batch([{ sql: `INSERT INTO users (id, email, created_ms) VALUES (?, ?, 0)`, params: [a, `${a}@example.com`] }]);
  const email = async (id: string) => (await db.all<{ email: string }>(`SELECT email FROM users WHERE id = ?`, [id]))[0]?.email ?? null;
  // one row changed, then the guard: committed
  await db.batch([
    { sql: `UPDATE users SET email = ? WHERE id = ?`, params: [`a2-${a}@example.com`, a] },
    { sql: WRITE_TOOK, params: [] },
    { sql: `INSERT INTO users (id, email, created_ms) VALUES (?, ?, 0)`, params: [b, `${b}@example.com`] },
    { sql: WRITE_TOOK, params: [] },
  ]);
  assert.deepEqual([await email(a), await email(b)], [`a2-${a}@example.com`, `${b}@example.com`]);
  // an earlier write, then a write that changed nothing, then the guard: all of it rolled back
  await assert.rejects(
    db.batch([
      { sql: `UPDATE users SET email = ? WHERE id = ?`, params: [`a3-${a}@example.com`, a] },
      { sql: WRITE_TOOK, params: [] },
      { sql: `INSERT INTO users (id, email, created_ms) VALUES (?, ?, 0)`, params: [c, `${c}@example.com`] },
      { sql: `UPDATE users SET email = 'x' WHERE id = ?`, params: [newId("user")] },
      { sql: WRITE_TOOK, params: [] },
    ]),
  );
  assert.deepEqual([await email(a), await email(c)], [`a2-${a}@example.com`, null]);
  assert.deepEqual(await db.all(`SELECT * FROM enroll_guard`), []);
});

// ---- the heartbeat's ordering on D1 itself: an upsert whose DO UPDATE is skipped changes no
// row, and the next statement's changes() sees that (so the save estimate follows the report)

test("D1: an upsert skipped by its WHERE changes nothing, and a write gated on changes() = 1 after it doesn't happen", async () => {
  const hb = readFileSync(new URL("./heartbeat.ts", import.meta.url), "utf8");
  assert.ok(hb.includes("WHERE excluded.uptime_s > machine_heartbeats.uptime_s OR (excluded.uptime_s = machine_heartbeats.uptime_s AND excluded.last_ms > machine_heartbeats.last_ms)`") && hb.includes("AND changes() = 1`"));
  const db = d1Db((await w.mf.getD1Database("DB")) as unknown as D1Like);
  const [a, b] = [newId("user"), newId("user")];
  await db.batch([{ sql: `INSERT INTO users (id, email, created_ms) VALUES (?, ?, 10)`, params: [a, `${a}@example.com`] }]);
  await db.batch([{ sql: `INSERT INTO users (id, email, created_ms) VALUES (?, ?, 0)`, params: [b, `${b}@example.com`] }]);
  const upsert = (ms: number, email: string) => ({
    sql: `INSERT INTO users (id, email, created_ms) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET email = excluded.email, created_ms = excluded.created_ms
          WHERE excluded.created_ms > users.created_ms`,
    params: [a, email, ms],
  });
  const follow = (email: string) => ({ sql: `UPDATE users SET email = ? WHERE id = ? AND changes() = 1`, params: [email, b] });
  const rows = async () => (await db.all<{ email: string; created_ms: number }>(`SELECT email, created_ms FROM users WHERE id IN (?, ?) ORDER BY created_ms DESC`, [a, b])).map((r) => [r.email, r.created_ms]);
  // older (and equal): neither written
  await db.batch([upsert(9, `old-${a}@example.com`), follow(`old-${b}@example.com`)]);
  await db.batch([upsert(10, `eq-${a}@example.com`), follow(`eq-${b}@example.com`)]);
  assert.deepEqual(await rows(), [[`${a}@example.com`, 10], [`${b}@example.com`, 0]]);
  // newer: both
  await db.batch([upsert(11, `new-${a}@example.com`), follow(`new-${b}@example.com`)]);
  assert.deepEqual(await rows(), [[`new-${a}@example.com`, 11], [`new-${b}@example.com`, 0]]);
});

test("BYO: the scheduled watchdog reaches an org launch's pod with that org's own key, opened under this deployment's seal, on and off (never ours)", async () => {
  const kek = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 7)).toString("base64");
  const fpk = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => 250 - i)).toString("base64");
  const SECRETS = { CREDENTIAL_KEKS: `k1:${kek}`, CREDENTIAL_FINGERPRINT_KEY: fpk };
  const keys = (await credentialKeys(SECRETS.CREDENTIAL_KEKS, SECRETS.CREDENTIAL_FINGERPRINT_KEY))!;
  const ORG = "org_0a7km2x6veews5590ctj";
  const CRED = "crd_0a7km2x6veews5590ctj";
  const KEY = "rpa_ORGKEY0123456789abcdefghijklmnop";
  // (sealed under the deployment's environment: its app origin)
  const sealed = await sealCredential(keys, { env: BASE_VARS.APP_ORIGIN, orgId: ORG, provider: "runpod", credentialId: CRED, version: 1 }, KEY);
  const row = { machine_id: "mch_0a7km2x6veews5590ctj", incarnation: 1, provider_machine_id: null, watchdog_version: 0, outcome: "creating", created_ms: 0, reason: "create-deadline" };
  const answer = (sql: string): unknown[] => {
    if (sql === CONTAINER_WATCHDOG_SELECT) return [row];
    if (sql === CONTAINER_PENDING_SELECT) return [{ one: 1 }];
    if (/^SELECT provider, account_kind, account_org_id, credential_id, credential_version FROM launches/.test(sql)) return [{ provider: "runpod", account_kind: "org", account_org_id: ORG, credential_id: CRED, credential_version: 1 }];
    if (/FROM provider_credentials WHERE org_id = \? AND provider = \?/.test(sql)) {
      return [{ id: CRED, version: 1, sealed: sealed.sealed, nonce: sealed.nonce, kek_version: sealed.kekVersion, status: "ok" }];
    }
    return [];
  };
  const d1 = {
    prepare: (sql: string) => ({ bind: () => ({ all: async () => ({ results: answer(sql) }), run: async () => ({ meta: { changes: 0 } }) }) }),
    batch: async () => [],
  };
  for (const launch of ["on", "off"]) {
    const keysSeen: string[] = [];
    const orgCalls: string[] = [];
    const orgProvider = (k: string) => {
      keysSeen.push(k);
      // (not a thenable: it's returned from an async function)
      return new Proxy({}, { get: (_t, name) => (name === "then" ? undefined : async () => { orgCalls.push(String(name)); if (name === "listMachines") return []; throw new Error("not modelled"); }) }) as unknown as ContainerProvider;
    };
    const env: Record<string, unknown> = { DB: d1, ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: launch, SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k", ...SECRETS };
    await withRunPod(async (urls) => {
      await createWorker({ now: () => 10 ** 12, log: () => {}, jobs: [], orgProvider }).scheduled({ scheduledTime: 0, cron: "" }, env as never, { waitUntil() {} }).catch(() => {});
      assert.ok(keysSeen.length > 0 && keysSeen.every((k) => k === KEY), `${launch}: the org's key reached its adapter (${keysSeen.length})`);
      assert.ok(orgCalls.includes("listMachines"), `${launch}: the recovery by name listed on the org's account`);
      // (our RunPod: only the orphan sweep's own list, never a call about the org's launch)
      assert.ok(urls.every((u) => /\/v2\/pods\?/.test(u)), `${launch}: ${urls.join(" ")}`);
    });
  }
});

test("BYO: the deployed org adapter is RunPod with exactly the organization's key", async () => {
  const seen: Array<string | null> = [];
  const f = (async (_input: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("authorization"));
    return new Response(JSON.stringify({ status: 404 }), { status: 404 });
  }) as typeof fetch;
  const a = runpodOrgProvider(f)("rpa_ORGKEY0123456789abcdefghijklmnop");
  await a.status("podxyz");
  assert.deepEqual(seen, ["Bearer rpa_ORGKEY0123456789abcdefghijklmnop"]);
});

test("BYO: the scheduled orphan sweep lists each organization's own account with its key (Codex 1)", async () => {
  const kek = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 9)).toString("base64");
  const fpk = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => 240 - i)).toString("base64");
  const SECRETS = { CREDENTIAL_KEKS: `k1:${kek}`, CREDENTIAL_FINGERPRINT_KEY: fpk };
  const keys = (await credentialKeys(SECRETS.CREDENTIAL_KEKS, SECRETS.CREDENTIAL_FINGERPRINT_KEY))!;
  const ORG = "org_0a7km2x6veews5590ctk";
  const CRED = "crd_0a7km2x6veews5590ctk";
  const KEY = "rpa_ORGKEY0123456789abcdefghijklmnop";
  const sealed = await sealCredential(keys, { env: BASE_VARS.APP_ORIGIN, orgId: ORG, provider: "runpod", credentialId: CRED, version: 1 }, KEY);
  // (no container launch is due: only the sweep runs)
  const answer = (sql: string): unknown[] => {
    if (/SELECT DISTINCT org_id FROM provider_credentials/.test(sql)) return [{ org_id: ORG }];
    if (/FROM provider_credentials WHERE org_id = \? AND provider = \?/.test(sql)) return [{ id: CRED, version: 1, sealed: sealed.sealed, nonce: sealed.nonce, kek_version: sealed.kekVersion, status: "ok" }];
    return [];
  };
  const d1 = {
    prepare: (sql: string) => ({ bind: () => ({ all: async () => ({ results: answer(sql) }), run: async () => ({ meta: { changes: 0 } }) }) }),
    batch: async () => [],
  };
  for (const launch of ["on", "off"]) {
    const keysSeen: string[] = [];
    const listed: string[] = [];
    const orgProvider = (k: string) => {
      keysSeen.push(k);
      return new Proxy({}, { get: (_t, name) => (name === "then" ? undefined : async () => { listed.push(String(name)); return []; }) }) as unknown as ContainerProvider;
    };
    const env: Record<string, unknown> = { DB: d1, ...BASE_VARS, ...RELEASE, SBGPU_CONTAINER_LAUNCH: launch, SBGPU_INSTALLATION: "prod", RUNPOD_API_KEY: "k", ...SECRETS };
    await withRunPod(async () => {
      await createWorker({ now: () => 10 ** 12, log: () => {}, jobs: [], orgProvider }).scheduled({ scheduledTime: 0, cron: "" }, env as never, { waitUntil() {} }).catch(() => {});
    });
    assert.deepEqual(keysSeen, [KEY], `${launch}: the org's key opened for the sweep`);
    assert.deepEqual(listed, ["listMachines"], `${launch}: its account listed`);
  }
});

test("the Worker's pair signer is the separate pair key (P1'): absent with only the agent key, and refused if it's the agent key under another name", async () => {
  const make = async (kid: string) => {
    const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as { privateKey: Key; publicKey: Key };
    const priv = (await crypto.subtle.exportKey("jwk", kp.privateKey)) as Record<string, unknown>;
    const pub = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as Record<string, unknown>;
    return { jwk: JSON.stringify({ kty: priv.kty, crv: priv.crv, d: priv.d, x: priv.x }), kid, pins: JSON.stringify({ [kid]: { kty: pub.kty, crv: pub.crv, x: pub.x } }), pub };
  };
  const a = await make("agent-only");
  const p = await make("pair-only");
  const env = { DB: recordingD1().d1, ...BASE_VARS, AGENT_SIGNING_JWK: a.jwk, AGENT_SIGNING_KID: a.kid, AGENT_PUBLIC_KEYS: a.pins,
    PAIR_ATTESTATION_JWK: p.jwk, PAIR_ATTESTATION_KID: p.kid, PAIR_ATTESTATION_PUBLIC_KEYS: p.pins, PAIR_ATTESTATION_AUD: "https://dev.sagebrush.space" };
  const deps = (e: object) => apiDeps(e as never, configFromEnv(BASE_VARS), () => 7, () => {}, () => {});
  assert.equal((await deps(env).pairSigner())?.kid, "pair-only");
  assert.equal((await deps(env).pairSigner())?.aud, "https://dev.sagebrush.space");
  // (no verifier, or not a bare https origin: no signer, so no attestation without its aud (SEC, P1'))
  for (const aud of [undefined, "", "http://dev.sagebrush.space", "https://dev.sagebrush.space/", "https://dev.sagebrush.space/approve", "https://u:p@dev.sagebrush.space", "https://DEV.sagebrush.space", 1]) {
    assert.equal(await deps({ ...env, PAIR_ATTESTATION_AUD: aud }).pairSigner(), null, String(aud));
  }
  assert.equal(await deps({ ...env, PAIR_ATTESTATION_JWK: undefined, PAIR_ATTESTATION_KID: undefined, PAIR_ATTESTATION_PUBLIC_KEYS: undefined }).pairSigner(), null, "only the agent key: none");
  // (the agent's own key configured as the pair key, under its kid or another: refused)
  assert.equal(await deps({ ...env, PAIR_ATTESTATION_JWK: a.jwk, PAIR_ATTESTATION_KID: a.kid, PAIR_ATTESTATION_PUBLIC_KEYS: a.pins }).pairSigner(), null);
  assert.equal(await deps({ ...env, PAIR_ATTESTATION_JWK: a.jwk, PAIR_ATTESTATION_KID: "renamed", PAIR_ATTESTATION_PUBLIC_KEYS: JSON.stringify({ renamed: { kty: a.pub.kty, crv: a.pub.crv, x: a.pub.x } }) }).pairSigner(), null);
  // (a distinct pair key that merely reuses the agent's kid: refused too)
  assert.equal(await deps({ ...env, PAIR_ATTESTATION_KID: a.kid, PAIR_ATTESTATION_PUBLIC_KEYS: JSON.stringify({ [a.kid]: { kty: p.pub.kty, crv: p.pub.crv, x: p.pub.x } }) }).pairSigner(), null);
  // (a retiring agent key, still in AGENT_PUBLIC_KEYS but no longer the signing key, as the pair key under its own kid
  // or another: refused, so no attestation ever verifies against the agents' pins)
  const r = await make("agent-retiring");
  const agentPins = JSON.stringify({ ...JSON.parse(a.pins), ...JSON.parse(r.pins) });
  assert.equal(await deps({ ...env, AGENT_PUBLIC_KEYS: agentPins, PAIR_ATTESTATION_JWK: r.jwk, PAIR_ATTESTATION_KID: r.kid, PAIR_ATTESTATION_PUBLIC_KEYS: r.pins }).pairSigner(), null, "a retiring agent key");
  assert.equal(await deps({ ...env, AGENT_PUBLIC_KEYS: agentPins, PAIR_ATTESTATION_JWK: r.jwk, PAIR_ATTESTATION_KID: "renamed", PAIR_ATTESTATION_PUBLIC_KEYS: JSON.stringify({ renamed: JSON.parse(r.pins)[r.kid] }) }).pairSigner(), null, "a retiring agent key renamed");
  // (a distinct pair key under a retiring agent key's kid: refused; the same pair key beside the retiring pin: kept)
  assert.equal(await deps({ ...env, AGENT_PUBLIC_KEYS: agentPins, PAIR_ATTESTATION_KID: r.kid, PAIR_ATTESTATION_PUBLIC_KEYS: JSON.stringify({ [r.kid]: JSON.parse(p.pins)[p.kid] }) }).pairSigner(), null, "a retiring agent kid");
  assert.equal((await deps({ ...env, AGENT_PUBLIC_KEYS: agentPins }).pairSigner())?.kid, "pair-only");
  // (agent pins that don't parse: no signer, never an unchecked one)
  assert.equal(await deps({ ...env, AGENT_PUBLIC_KEYS: "{" }).pairSigner(), null, "unparseable agent pins");
  // (a former agent key the relay still trusts, gone from AGENT_PUBLIC_KEYS, as the pair key under its kid or renamed:
  // refused, so no attestation verifies as a token the relay accepts; the real pair key beside it is kept)
  const relayPins = JSON.stringify({ ...JSON.parse(a.pins), ...JSON.parse(r.pins) });
  assert.equal(await deps({ ...env, RELAY_TOKEN_KEYS: relayPins, PAIR_ATTESTATION_JWK: r.jwk, PAIR_ATTESTATION_KID: r.kid, PAIR_ATTESTATION_PUBLIC_KEYS: r.pins }).pairSigner(), null, "a key the relay still trusts");
  assert.equal(await deps({ ...env, RELAY_TOKEN_KEYS: relayPins, PAIR_ATTESTATION_JWK: r.jwk, PAIR_ATTESTATION_KID: "renamed", PAIR_ATTESTATION_PUBLIC_KEYS: JSON.stringify({ renamed: JSON.parse(r.pins)[r.kid] }) }).pairSigner(), null, "renamed");
  assert.equal(await deps({ ...env, RELAY_TOKEN_KEYS: relayPins, PAIR_ATTESTATION_KID: r.kid, PAIR_ATTESTATION_PUBLIC_KEYS: JSON.stringify({ [r.kid]: JSON.parse(p.pins)[p.kid] }) }).pairSigner(), null, "a relay kid");
  assert.equal((await deps({ ...env, RELAY_TOKEN_KEYS: relayPins }).pairSigner())?.kid, "pair-only");
  assert.equal(await deps({ ...env, RELAY_TOKEN_KEYS: "{" }).pairSigner(), null, "unparseable relay pins");
  // (the relay's pins as an exported JWK carries them, ext and key_ops included, which the relay accepts: read as the relay
  // reads them, so a separate pair key still signs, and the same key under them is still refused (Codex at d2fc74e))
  const exported = async (k: { pub: Record<string, unknown> }) => ({ ...k.pub, ext: true, key_ops: ["verify"] });
  const full = JSON.stringify({ relay: await exported(a) });
  assert.equal((await deps({ ...env, RELAY_TOKEN_KEYS: full }).pairSigner())?.kid, "pair-only", "a full exported relay JWK");
  assert.equal(await deps({ ...env, RELAY_TOKEN_KEYS: JSON.stringify({ relay: await exported(p) }) }).pairSigner(), null, "the pair key itself among the relay's full JWKs");
  assert.equal(await deps({ ...env, RELAY_TOKEN_KEYS: JSON.stringify({ relay: { kty: "RSA", n: "x", e: "AQAB" } }) }).pairSigner(), null, "a key the relay refuses");
});

// ---------------------------------------------------------------- the DEV harness sign-in is never in PROD (SEC's condition 1)

test("the harness sign-in never exists in PROD: PROD's config names neither its flag nor its secret; with the flag on, PROD's config refuses to start; PROD's Worker answers its path 404", async () => {
  const wrangler = JSON.parse(readFileSync(new URL("../wrangler.json", import.meta.url), "utf8")) as { vars: Record<string, string>; env: { prod: { vars: Record<string, string> } } };
  const prod = wrangler.env.prod.vars;
  for (const k of ["SBGPU_HARNESS", "HARNESS_SECRET"]) {
    assert.equal(Object.hasOwn(prod, k), false, `PROD's vars name ${k}`);
    assert.equal(Object.hasOwn(wrangler.vars, k), false, `the default vars name ${k}`);
  }
  const SECRET = "h".repeat(43);
  // (the flag on with PROD's origin and any installation: a startup error, never the route)
  for (const installation of [undefined, "gpudev", "gpuprod"]) {
    assert.throws(() => configFromEnv({ ...prod, ...(installation ? { SBGPU_INSTALLATION: installation } : {}), SBGPU_HARNESS: "on", HARNESS_SECRET: SECRET }), /DEV only/, String(installation));
  }
  // (DEV's origin but another installation, and DEV with a short secret: refused too)
  assert.throws(() => configFromEnv({ ...BASE_VARS, APP_ORIGIN: "https://gpu-dev.sagebrush.space", SBGPU_INSTALLATION: "other1", SBGPU_HARNESS: "on", HARNESS_SECRET: SECRET }), /DEV only/);
  assert.throws(() => configFromEnv({ ...BASE_VARS, APP_ORIGIN: "https://gpu-dev.sagebrush.space", SBGPU_INSTALLATION: "gpudev", SBGPU_HARNESS: "on", HARNESS_SECRET: "short" }), /HARNESS_SECRET/);
  assert.equal(configFromEnv({ ...BASE_VARS, APP_ORIGIN: "https://gpu-dev.sagebrush.space", SBGPU_INSTALLATION: "gpudev", SBGPU_HARNESS: "on", HARNESS_SECRET: SECRET }).harness?.secret, SECRET);
  // (the kill switch: DEV with the flag on but the secret removed starts, without the route)
  for (const gone of [undefined, ""]) {
    assert.equal(configFromEnv({ ...BASE_VARS, APP_ORIGIN: "https://gpu-dev.sagebrush.space", SBGPU_INSTALLATION: "gpudev", SBGPU_HARNESS: "on", ...(gone === undefined ? {} : { HARNESS_SECRET: gone }) }).harness, undefined);
  }
  assert.equal(configFromEnv({ ...prod }).harness, undefined, "PROD as configured: no harness");
  // (PROD's Worker as configured: the path is an unknown endpoint, with the secret or without)
  const worker = createWorker({ now: () => 123, log: () => {}, jobs: [] });
  const r = await worker.fetch(
    new Request(`${prod.APP_ORIGIN}/v1/auth/harness`, { method: "POST", headers: { authorization: `Bearer ${SECRET}`, origin: prod.APP_ORIGIN } }),
    { DB: recordingD1().d1, ...prod, HARNESS_SECRET: SECRET } as never,
    { waitUntil() {} },
  );
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("set-cookie"), null);
});

test("DEV's Worker with the harness on dispatches its path to the sign-in (a wrong secret: its own 'refused'); off, or on without the secret, the same request is the app's 404", async () => {
  const SECRET = "h".repeat(43);
  const DEV = { ...BASE_VARS, APP_ORIGIN: "https://gpu-dev.sagebrush.space", SBGPU_INSTALLATION: "gpudev" };
  const post = (vars: Record<string, string>) =>
    createWorker({ now: () => 123, log: () => {}, jobs: [] }).fetch(
      new Request(`${DEV.APP_ORIGIN}/v1/auth/harness`, { method: "POST", headers: { authorization: "Bearer wrong" } }),
      { DB: recordingD1().d1, ...vars } as never,
      { waitUntil() {} },
    );
  const on = await post({ ...DEV, SBGPU_HARNESS: "on", HARNESS_SECRET: SECRET });
  assert.equal(on.status, 403);
  assert.deepEqual(await on.json(), { error: { code: "forbidden", message: "refused" } });
  for (const vars of [DEV, { ...DEV, SBGPU_HARNESS: "on" }]) assert.equal((await post(vars)).status, 404, JSON.stringify(vars));
});

test("DEV's Worker signs the harness in end to end: 200, an hour's cookie that the API accepts, the session's kind and the 'ok' audit row (Codex C2 on #604)", async () => {
  const { sqliteDb } = await import("./testing/sqlite.ts");
  const db = sqliteDb();
  // (a D1 binding over the migrated sqlite database: what the Worker's d1Db calls)
  type Bound = { sql: string; params: SqlValueLike[]; all(): Promise<{ results: unknown[] }>; run(): Promise<{ meta: { changes: number } }> };
  type SqlValueLike = string | number | null;
  const d1 = {
    prepare: (sql: string) => ({
      bind: (...params: SqlValueLike[]): Bound => ({
        sql, params,
        all: async () => ({ results: await db.all(sql, params) }),
        run: async () => ({ meta: { changes: (await db.run(sql, params)).changes } }),
      }),
    }),
    batch: async (stmts: Bound[]) => (await db.batch(stmts.map((s) => ({ sql: s.sql, params: s.params })))).map((r) => ({ meta: { changes: r.changes } })),
  };
  // (the account as the DEV bootstrap leaves it: a plain member of DEV's class project)
  const uid = newId("user");
  await db.batch([
    { sql: `INSERT INTO users (id, email, created_ms) VALUES (?, 'harness@dev.invalid', 0)`, params: [uid] },
    { sql: `INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES ('org_dev00000000000000001', 'DEV', 'resold', 3000, 0, 0)`, params: [] },
    { sql: `INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, 'org_dev00000000000000001', 'class', 0, 9000000000000, 3000000, 0)`, params: [HARNESS_PROJECT] },
    { sql: `INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_dev00000000000000009', ?, ?, 'harness@dev.invalid', 'member', 'active', 0)`, params: [HARNESS_PROJECT, uid] },
    { sql: `INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES ('alc_dev00000000000000009', ?, 'member', 'mbr_dev00000000000000009', 3000000, 0)`, params: [HARNESS_PROJECT] },
  ]);
  const SECRET = "h".repeat(43);
  const env = { DB: d1, ...BASE_VARS, APP_ORIGIN: "https://gpu-dev.sagebrush.space", SBGPU_INSTALLATION: "gpudev", SBGPU_HARNESS: "on", HARNESS_SECRET: SECRET };
  const worker = createWorker({ now: () => 1_000_000, log: () => {}, jobs: [] });
  const r = await worker.fetch(new Request(`${env.APP_ORIGIN}/v1/auth/harness?run=r1`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` } }), env as never, { waitUntil() {} });
  assert.equal(r.status, 200);
  const cookie = r.headers.get("set-cookie")!;
  assert.match(cookie, /Max-Age=3600/i);
  assert.deepEqual((await db.all<object>(`SELECT kind, expires_ms - created_ms AS ttl FROM sessions`)).map((x) => ({ ...x })), [{ kind: "harness", ttl: 3_600_000 }]);
  assert.deepEqual((await db.all<object>(`SELECT run_id, result FROM harness_signins`)).map((x) => ({ ...x })), [{ run_id: "r1", result: "ok" }]);
  const me = await worker.fetch(new Request(`${env.APP_ORIGIN}/v1/me`, { headers: { cookie: cookie.split(";")[0]! } }), env as never, { waitUntil() {} });
  assert.equal(me.status, 200, "the cookie is a usable session");
});
