import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../client.ts";
import { mockFetch } from "../mock/fetch.ts";
import { seedDemo, type Demo } from "../mock/seed.ts";
import { FAST_POLL_MS, isNotImplemented, MAX_LIST_PAGES, NOT_IMPLEMENTED_MESSAGE, SLOW_POLL_MS, Store } from "./store.ts";
import { controllable, signInAs } from "./testkit.ts";

const MIN = 60_000;

export async function signedIn(email?: string): Promise<{ demo: Demo; store: Store }> {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }), () => demo.backend.now());
  await signInAs(store, demo.backend, email ?? demo.emails.member);
  return { demo, store };
}

test("loadMe: signed out is not an error", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }));
  assert.equal(store.meLoaded.value, false);
  await store.loadMe();
  assert.equal(store.me.value, null);
  assert.equal(store.meLoaded.value, true);
  assert.equal(store.error.value, null);
});

test("a signed-out load asks the session check only: no /v1/me, so no 401; signed in, then /v1/me; a session check that fails is reported", async () => {
  const demo = seedDemo();
  const inner = mockFetch(demo.backend);
  const log: string[] = [];
  let down = false;
  const store = new Store(createClient({
    fetch: (url, init) => {
      log.push(`${init.method} ${new URL(url, "https://x.test").pathname}`);
      if (down && url.endsWith("/v1/auth/session")) return Promise.resolve(Response.json({ error: { code: "internal", message: "down" } }, { status: 500 }));
      return inner(url, init);
    },
  }));
  await store.loadMe();
  assert.deepEqual(log, ["GET /v1/auth/session"]);
  assert.deepEqual([store.me.value, store.meLoaded.value, store.error.value], [null, true, null]);
  log.length = 0;
  await signInAs(store, demo.backend, demo.emails.member);
  assert.deepEqual(log, ["GET /v1/auth/session", "GET /v1/me"]);
  assert.equal(store.me.value?.user.email, demo.emails.member);
  down = true;
  await store.loadMe();
  assert.equal(store.me.value, null);
  assert.match(store.error.value ?? "", /down/);
});

test("a session check answered late changes nothing: a stale 'signed out' after a newer sign-in, or a stale 'signed in' after a sign-out (no /v1/me then) (Codex 1 on #249)", async () => {
  for (const order of ["false after a sign-in", "true after a sign-out"] as const) {
    const demo = seedDemo();
    const inner = mockFetch(demo.backend);
    const log: string[] = [];
    let holdNext = false;
    let held: ((r: Response) => void) | null = null;
    const store = new Store(createClient({
      fetch: (url, init) => {
        log.push(`${init.method} ${new URL(url, "https://x.test").pathname}`);
        if (holdNext && url.endsWith("/v1/auth/session")) {
          holdNext = false;
          return new Promise<Response>((r) => (held = r));
        }
        return inner(url, init);
      },
    }));
    if (order === "true after a sign-out") await signInAs(store, demo.backend, demo.emails.member);
    holdNext = true;
    const late = store.loadMe();
    if (order === "false after a sign-in") {
      await signInAs(store, demo.backend, demo.emails.member);
      held!(Response.json({ signedIn: false }));
      await late;
      assert.equal(store.me.value?.user.email, demo.emails.member, order);
    } else {
      await store.signOut();
      log.length = 0;
      held!(Response.json({ signedIn: true }));
      await late;
      assert.deepEqual([store.me.value, log], [null, []], order);
    }
    assert.equal(store.error.value, null, order);
  }
});

test("the session check failing, a 401 included, is reported (it never answers 401 by design); /v1/me isn't asked (Codex 2 on #249)", async () => {
  const demo = seedDemo();
  const inner = mockFetch(demo.backend);
  const log: string[] = [];
  const store = new Store(createClient({
    fetch: (url, init) => {
      log.push(`${init.method} ${new URL(url, "https://x.test").pathname}`);
      if (url.endsWith("/v1/auth/session")) return Promise.resolve(Response.json({ error: { code: "unauthenticated", message: "the check refused" } }, { status: 401 }));
      return inner(url, init);
    },
  }));
  await store.loadMe();
  assert.deepEqual(log, ["GET /v1/auth/session"]);
  assert.match(store.error.value ?? "", /the check refused/);
  assert.deepEqual([store.me.value, store.meLoaded.value], [null, true]);
});

test("sessionStarted loads the new session's /me; signing out says so, but not a 401", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }));
  store.signInNotice.value = "expired";
  await signInAs(store, demo.backend, demo.emails.member);
  assert.equal(store.me.value?.user.email, demo.emails.member);
  assert.equal(store.signInNotice.value, null); // a new session clears an old notice
  await store.signOut();
  assert.equal(store.me.value, null);
  assert.equal(store.signInNotice.value, "signedOut");
  // A session that ends on its own (a 401) isn't a sign-out.
  await signInAs(store, demo.backend, demo.emails.member);
  demo.backend.currentUserId = null;
  await store.openProject(demo.projectId);
  assert.equal(store.me.value, null);
  assert.equal(store.signInNotice.value, null);
});

test("a sign-out the server refused isn't reported as one", async () => {
  const demo = seedDemo();
  const inner = mockFetch(demo.backend);
  const store = new Store(
    createClient({
      fetch: (url, init) =>
        url.endsWith("/v1/auth/sign-out") ? Promise.resolve(Response.json({ error: { code: "internal", message: "down" } }, { status: 500 })) : inner(url, init),
    }),
  );
  await signInAs(store, demo.backend, demo.emails.member);
  await store.signOut();
  assert.equal(store.signInNotice.value, null);
  assert.match(store.error.value ?? "", /down/);
});

test("openProject loads the project, meters, machines and a quote per GPU type", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  assert.equal(store.project.value?.name, "Fine-tuning lab");
  assert.equal(store.role.value, "member");
  assert.equal(store.labels.value.member, "student");
  assert.deepEqual(store.gpuTypes.value.map((t) => t.gpuType), ["L4", "A6000", "A100-80GB", "A10"]);
  assert.deepEqual(Object.keys(store.quotes.value).sort(), ["A10", "A100-80GB", "A6000", "L4"]);
  assert.equal(store.quotes.value.L4?.canStart, true);
  assert.equal(store.myMeter.value?.amount, 25_000_000);
  assert.equal(store.teamMeter.value?.amount, 50_000_000);
  assert.equal(store.machines.value.length, 0);
  assert.equal(store.busy.value.size, 0);
});

test("a manager sees no team meter of their own", async () => {
  const { demo, store } = await signedIn(seedDemo().emails.manager);
  await store.openProject(demo.projectId);
  assert.equal(store.role.value, "manager");
  assert.equal(store.teamMeter.value, null);
  assert.equal(store.meters.value.length, 10);
  assert.equal(store.myMeter.value?.allocationId, store.membership.value && demo.backend.members.get(store.membership.value.memberId)?.allocationId);
  assert.equal(store.myMeter.value?.amount, 0);
});

test("start, poll, stop: the machine moves through its states", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  assert.equal(await store.start("L4"), true);
  assert.equal(store.machines.value[0]?.state, "starting");
  assert.equal(store.pollDelayMs(), FAST_POLL_MS);
  assert.equal(store.activeMachines.value.length, 1);
  assert.equal(store.quotes.value.L4?.reason, "concurrencyCap");
  demo.backend.advance(90_000);
  await store.refresh();
  const id = store.machines.value[0]?.id as string;
  assert.equal(store.machines.value[0]?.state, "running");
  assert.equal(store.pollDelayMs(), SLOW_POLL_MS);
  assert.equal(await store.save(id), true);
  assert.equal(store.pollDelayMs(), FAST_POLL_MS);
  demo.backend.advance(10 * MIN);
  assert.equal(await store.stop(id), true);
  assert.equal(store.machines.value[0]?.state, "saving");
  demo.backend.advance(MIN);
  await store.refresh();
  assert.equal(store.machines.value[0]?.state, "stopped");
  assert.equal(store.activeMachines.value.length, 0);
  assert.equal(await store.restart(id), true);
  assert.equal(store.machines.value[0]?.state, "starting");
  assert.equal(await store.stop(id), true);
  demo.backend.advance(MIN);
  await store.refresh();
  assert.equal(await store.remove(id), true);
  assert.deepEqual(store.machines.value, []);
});

test("start uses the price the member saw as a ceiling", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  // The price goes up after the quote was shown.
  demo.backend.offers = demo.backend.offers.map((o) => (o.gpuType === "L4" ? { ...o, providerCostPerHour: o.providerCostPerHour + 10_000 } : o));
  assert.equal(await store.start("L4"), false);
  assert.match(store.startRefusal.value?.text ?? "", /The price is now higher than the one you saw/);
  assert.equal(store.startRefusal.value?.gpuType, "L4");
  assert.equal(store.error.value, null);
  await store.refresh();
  assert.equal(await store.start("L4"), true);
  assert.equal(store.error.value, null);
  assert.equal(store.startRefusal.value, null, "a new start clears it");
});

test("refused and unknown starts", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  assert.equal(await store.start("A10"), false); // no capacity: refused by the server
  assert.deepEqual(store.startRefusal.value, { gpuType: "A10", text: "No capacity right now. Try another type or try again soon." });
  assert.equal(await store.start("H100"), false); // not in the price list: never sent
  assert.equal(store.machines.value.length, 0);
});

test("an action while signed out clears the session", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  demo.backend.currentUserId = null; // the session expired on the server
  assert.equal(await store.start("L4"), false);
  assert.equal(store.me.value, null);
  assert.equal(store.meLoaded.value, true);
});

test("signOut", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  await store.signOut();
  assert.equal(store.me.value, null);
  assert.equal(store.project.value, null);
  assert.equal(store.projectId.value, null);
});

test("jupyterLink returns the one-time URL", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  await store.start("L4");
  const id = store.machines.value[0]?.id as string;
  assert.equal(await store.jupyterLink(id), null); // not running yet
  demo.backend.advance(90_000);
  assert.match((await store.jupyterLink(id)) ?? "", /^https:\/\/m-mch_[0-9a-z]+\.machines\.invalid\/\?code=/);
});

/** A store whose fetches are counted per "METHOD path". */
async function counted(email?: string) {
  const demo = seedDemo();
  const sent: string[] = [];
  const inner = mockFetch(demo.backend);
  const store = new Store(createClient({ fetch: (url, init) => (sent.push(`${init.method} ${url}`), inner(url, init)) }), () => demo.backend.now());
  await signInAs(store, demo.backend, email ?? demo.emails.member);
  await store.openProject(demo.projectId);
  return { demo, store, starts: () => sent.filter((x) => x === `POST /v1/projects/${demo.projectId}/machines`).length };
}

test("a busy action is not sent twice", async () => {
  const { store, starts } = await counted();
  const [a, b] = await Promise.all([store.start("L4"), store.start("L4")]);
  assert.deepEqual([a, b].sort(), [false, true]);
  assert.equal(starts(), 1);
  assert.equal(store.machines.value.length, 1);
  assert.equal(store.error.value, null);
});

test("a type with no offer to show is never sent", async () => {
  const { demo, store, starts } = await counted();
  demo.backend.projects.get(demo.projectId)!.policy.allowedProviders = ["nebius"];
  await store.refresh();
  assert.deepEqual(store.quotes.value.L4?.offers, []);
  assert.equal(await store.start("L4"), false);
  assert.equal(starts(), 0);
  assert.equal(store.error.value, null);
});

test("switching projects clears the old project's data", async () => {
  const { demo, store } = await signedIn();
  await store.openProject(demo.projectId);
  await store.openProject("prj_zzzzzzzzzzzzzzzzzzzz");
  assert.equal(store.project.value, null);
  assert.deepEqual(store.gpuTypes.value, []);
  assert.deepEqual(store.meters.value, []);
  assert.match(store.error.value ?? "", /no such project/);
});

test("navigation race: the latest project wins, even when an older load answers last", async () => {
  const t = await controllable();
  const a = t.demo.projectId;
  const b = t.otherId;
  t.hold(new RegExp(`^GET /v1/projects/${a}$`));
  const first = t.store.openProject(a); // its getProject waits
  await t.store.openProject(b);
  assert.equal(t.store.project.value?.id, b);
  t.release();
  await first;
  assert.equal(t.store.projectId.value, b);
  assert.equal(t.store.project.value?.id, b);
  assert.deepEqual(t.store.gpuTypes.value.map((g) => g.gpuType), ["A6000"]);
  assert.deepEqual(Object.keys(t.store.quotes.value), ["A6000"]);
  assert.equal(t.store.myMeter.value?.amount, 5_000_000);
  assert.ok(t.log.includes(`GET /v1/projects/${b}`));
  // A's late answer led to nothing more for A.
  assert.ok(!t.log.some((x) => x === `GET /v1/projects/${a}/spend` || x === `GET /v1/projects/${a}/machines`));
  assert.equal(t.store.error.value, null);
  assert.equal(t.store.busy.value.size, 0);
});

test("navigation race: a superseded load's refresh is dropped too", async () => {
  const t = await controllable();
  const a = t.demo.projectId;
  const b = t.otherId;
  t.hold(new RegExp(`^GET /v1/projects/${a}/spend$`)); // A gets as far as its meters
  const first = t.store.openProject(a);
  await new Promise((r) => setTimeout(r, 0));
  await t.store.openProject(b);
  t.release();
  await first;
  assert.equal(t.store.project.value?.id, b);
  assert.ok(t.store.meters.value.every((m) => m.amount === 5_000_000));
  assert.deepEqual(t.store.gpuTypes.value.map((g) => g.gpuType), ["A6000"]);
});

test("navigation race: a superseded load's error stays hidden", async () => {
  const t = await controllable();
  t.hold(/^GET \/v1\/projects\/prj_zzzzzzzzzzzzzzzzzzzz/); // both of its requests fail late
  const first = t.store.openProject("prj_zzzzzzzzzzzzzzzzzzzz"); // will be notFound
  await t.store.openProject(t.otherId);
  t.release();
  await first;
  assert.equal(t.store.error.value, null);
  assert.equal(t.store.project.value?.id, t.otherId);
});

test("reopening the same project while it loads still loads it", async () => {
  const t = await controllable();
  const a = t.demo.projectId;
  t.hold(new RegExp(`^GET /v1/projects/${a}$`));
  const first = t.store.openProject(a);
  const second = t.store.openProject(a);
  t.release();
  await Promise.all([first, second]);
  assert.equal(t.store.project.value?.id, a);
  assert.equal(t.store.gpuTypes.value.length, 4);
});

test("poll: a failure keeps polling alive and clears itself when a later round succeeds", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  t.failOnce(new TypeError("connection reset"));
  await t.store.poll(); // never throws
  assert.match(t.store.error.value ?? "", /^Couldn't refresh: network error: connection reset/);
  assert.notEqual(t.store.me.value, null);
  await t.store.poll();
  assert.equal(t.store.error.value, null);
});

test("poll: an action's error is not cleared by a good poll", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  await t.store.save("mch_00000000000000000099"); // (no such machine)
  const message = t.store.error.value;
  assert.match(message ?? "", /no such machine/);
  await t.store.poll();
  assert.equal(t.store.error.value, message);
});

test("poll: an ended session signs the page out", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  t.demo.backend.currentUserId = null;
  await t.store.poll();
  assert.equal(t.store.me.value, null);
  assert.equal(t.store.meLoaded.value, true);
});

test("signing out drops a load still in flight", async () => {
  const t = await controllable();
  const a = t.demo.projectId;
  t.hold(new RegExp(`^GET /v1/projects/${a}$`));
  const first = t.store.openProject(a);
  await t.store.signOut();
  t.release();
  await first;
  assert.equal(t.store.project.value, null);
  assert.equal(t.store.projectId.value, null);
});

test("navigation race: an older load of the same project can't overwrite a newer one", async () => {
  const t = await controllable();
  const a = t.demo.projectId;
  t.hold(new RegExp(`^GET /v1/projects/${a}/machines$`), true); // only the first load's answer is late
  const first = t.store.openProject(a);
  await new Promise((r) => setTimeout(r, 0));
  // Meanwhile a machine starts (by another tab, say), and the project is opened again.
  await t.store.client.call("startMachine", { params: { projectId: a }, body: { gpuType: "L4" } });
  await t.store.openProject(t.otherId);
  await t.store.openProject(a);
  assert.equal(t.store.machines.value.length, 1);
  t.release();
  await first; // its stale answer (no machines) arrives last
  assert.equal(t.store.machines.value.length, 1);
});

test("an action that finds the session over clears every protected object", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  t.demo.backend.currentUserId = null;
  assert.equal(await t.store.start("L4"), false);
  assert.equal(t.store.me.value, null);
  assert.equal(t.store.projectId.value, null);
  assert.equal(t.store.project.value, null);
  assert.deepEqual([t.store.meters.value, t.store.machines.value, t.store.gpuTypes.value], [[], [], []]);
  assert.deepEqual(t.store.quotes.value, {});
});

test("a manager's people, teams and machines go when the session ends", async () => {
  const t = await controllable(seedDemo().emails.manager);
  await t.store.openProject(t.demo.projectId);
  assert.ok(t.store.members.value.length > 0);
  t.demo.backend.currentUserId = null;
  assert.equal(await t.store.poll(), false);
  assert.deepEqual([t.store.members.value, t.store.teams.value, t.store.allMachines.value], [[], [], []]);
});

test("a poll that finds the session over clears every protected object too", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  t.demo.backend.currentUserId = null;
  assert.equal(await t.store.poll(), false);
  assert.equal(t.store.me.value, null);
  assert.equal(t.store.project.value, null);
  assert.deepEqual(t.store.meters.value, []);
  assert.deepEqual(t.store.quotes.value, {});
});

test("jupyterLink opens only the machine's own https origin", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  await t.store.start("L4");
  t.demo.backend.advance(90_000);
  const id = t.store.machines.value[0]!.id;
  assert.match((await t.store.jupyterLink(id)) ?? "", new RegExp(`^https://m-${id}\\.machines\\.invalid/\\?code=`));
  assert.equal(t.store.error.value, null);
  // A server that answers with someone else's address: refused, and said so.
  const real = t.store.client.call.bind(t.store.client);
  (t.store.client as { call: typeof real }).call = (async (name: string, args: unknown) =>
    name === "openJupyterLink" ? { url: "https://evil.example/", expiresAt: "2027-02-01T09:02:30.000Z" } : real(name as never, args as never)) as typeof real;
  assert.equal(await t.store.jupyterLink(id), null);
  assert.match(t.store.error.value ?? "", /isn't the machine's own address/);
});

const unauthenticated = () => Response.json({ error: { code: "unauthenticated", message: "session expired" } }, { status: 401 });

/** Open A, start a poll of A whose spend answer is held (and replaced by `answer`), then open B. */
async function stalePoll(answer?: () => Response) {
  const t = await controllable();
  const a = t.demo.projectId;
  await t.store.openProject(a);
  const spendA = new RegExp(`^GET /v1/projects/${a}/spend$`);
  t.hold(spendA, true);
  if (answer) t.respondOnce(spendA, answer);
  const poll = t.store.poll();
  await new Promise((r) => setTimeout(r, 0));
  await t.store.openProject(t.otherId);
  return { t, poll };
}

test("stale poll: a 401 asked in the current session ends it, even after navigating", async () => {
  const { t, poll } = await stalePoll(unauthenticated);
  t.release();
  assert.equal(await poll, false);
  assert.equal(t.store.me.value, null);
  assert.equal(t.store.project.value, null);
});

test("stale poll: a 401 from before a re-sign-in doesn't end the new session", async () => {
  const { t, poll } = await stalePoll(unauthenticated);
  await t.store.signOut();
  await signInAs(t.store, t.demo.backend, t.demo.emails.member);
  await t.store.openProject(t.otherId);
  t.release();
  assert.equal(await poll, true);
  assert.equal(t.store.me.value?.user.email, t.demo.emails.member);
  assert.equal(t.store.project.value?.id, t.otherId);
  assert.equal(t.store.error.value, null);
});

test("stale poll: an older project's network error doesn't banner the current one", async () => {
  const { t, poll } = await stalePoll(() => {
    throw new TypeError("connection reset");
  });
  t.release();
  assert.equal(await poll, true);
  assert.equal(t.store.error.value, null);
  assert.equal(t.store.project.value?.id, t.otherId);
});

test("stale poll: an older project's success doesn't clear the current one's newer banner", async () => {
  const { t, poll } = await stalePoll();
  t.failOnce(new TypeError("B is unreachable"));
  assert.equal(await t.store.poll(), false);
  const banner = t.store.error.value;
  assert.match(banner ?? "", /Couldn't refresh: network error: B is unreachable/);
  t.release();
  assert.equal(await poll, true);
  assert.equal(t.store.error.value, banner);
  assert.equal(t.store.project.value?.id, t.otherId);
});

test("an action's 401 from before a re-sign-in doesn't end the new session", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  const start = new RegExp(`^POST /v1/projects/${t.demo.projectId}/machines$`);
  t.hold(start, true);
  t.respondOnce(start, unauthenticated);
  const started = t.store.start("L4");
  await new Promise((r) => setTimeout(r, 0));
  await t.store.signOut();
  await signInAs(t.store, t.demo.backend, t.demo.emails.member);
  t.release();
  assert.equal(await started, false);
  assert.equal(t.store.me.value?.user.email, t.demo.emails.member);
  assert.equal(t.store.error.value, null); // and its message doesn't banner the new session
});

test("signing in as someone else drops the previous session's load in flight", async () => {
  const t = await controllable();
  const a = t.demo.projectId;
  t.hold(new RegExp(`^GET /v1/projects/${a}$`));
  const first = t.store.openProject(a);
  await new Promise((r) => setTimeout(r, 0));
  await signInAs(t.store, t.demo.backend, t.demo.emails.manager);
  t.release();
  await first;
  assert.equal(t.store.me.value?.user.email, t.demo.emails.manager);
  assert.equal(t.store.project.value, null); // the member's answer never reaches the manager's page
});

test("an action's success from a replaced session changes nothing in the new one", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  const start = new RegExp(`^POST /v1/projects/${t.demo.projectId}/machines$`);
  t.hold(start, true); // the server starts it; the answer arrives late
  const started = t.store.start("L4");
  await new Promise((r) => setTimeout(r, 0));
  await t.store.signOut();
  await signInAs(t.store, t.demo.backend, t.demo.emails.teamMember);
  await t.store.openProject(t.otherId);
  t.store.error.value = "the new session's own message";
  t.release();
  assert.equal(await started, false);
  assert.equal(t.store.me.value?.user.email, t.demo.emails.teamMember);
  assert.equal(t.store.projectId.value, t.otherId);
  assert.deepEqual(t.store.machines.value, []); // not the old member's machine
  assert.equal(t.store.error.value, "the new session's own message");
});

test("an action's success after navigating away returns nothing (no link to open)", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  await t.store.start("L4");
  t.demo.backend.advance(90_000);
  const id = t.store.machines.value[0]!.id;
  t.hold(/\/jupyter-link$/, true);
  const link = t.store.jupyterLink(id);
  await new Promise((r) => setTimeout(r, 0));
  await t.store.openProject(t.otherId);
  t.release();
  assert.equal(await link, null);
  assert.equal(t.store.error.value, null);
});

test("staff refresh loads people, teams and every machine; members don't ask", async () => {
  const m = await controllable(); // a member
  await m.store.openProject(m.demo.projectId);
  assert.equal(m.store.isStaff.value, false);
  assert.equal(m.log.filter((x) => x.endsWith("/members") || x.includes("all=1")).length, 0);
  assert.deepEqual(m.store.members.value, []);
  const t = await controllable(seedDemo().emails.manager);
  await t.store.openProject(t.demo.projectId);
  assert.equal(t.store.isStaff.value, true);
  assert.equal(t.store.canManage.value, true);
  assert.equal(t.store.members.value.length, 8);
  assert.equal(t.store.teams.value.length, 2);
  assert.ok(t.log.includes(`GET /v1/projects/${t.demo.projectId}/machines?all=1`));
  const a = await controllable(seedDemo().emails.assistant);
  await a.store.openProject(a.demo.projectId);
  assert.deepEqual([a.store.isStaff.value, a.store.canManage.value], [true, false]);
  // Switching projects, or the session ending, forgets them.
  await t.store.openProject(t.otherId);
  assert.deepEqual([t.store.members.value, t.store.teams.value, t.store.allMachines.value], [[], [], []]);
});

test("manager actions: one allocation, a bulk change that stops at a refusal, invites, Stop all, CSV", async () => {
  const t = await controllable(seedDemo().emails.manager);
  const p = t.demo.projectId;
  await t.store.openProject(p);
  const id = (email: string) => t.store.members.value.find((m) => m.email === email)!.id;
  assert.equal(await t.store.setAllocation(id("ada@example.org"), 30_000_000), true);
  assert.equal(t.store.project.value?.allocated, 205_200_000); // refreshed
  // Bulk: the second change would pass the budget, so the server refuses it.
  const applied = await t.store.setAllocations([
    { memberId: id("alan@example.org"), to: 10_000_000 },
    { memberId: id("grace@example.org"), to: 5_000_000_000 },
    { memberId: id("edsger@example.org"), to: 1 },
  ]);
  assert.equal(applied, 1);
  assert.match(t.store.error.value ?? "", /^1 of 3 allocations changed, then: allocations would add up to more than the budget/);
  assert.equal(t.store.meters.value.find((m) => m.allocationId === t.store.members.value.find((x) => x.email === "edsger@example.org")!.allocationId)?.amount, 25_000_000);
  assert.equal(await t.store.setAllocations([]), 0);
  assert.equal(await t.store.invite(["new@example.org", "ada@example.org"], 2_000_000), 2);
  assert.equal(t.store.members.value.length, 9);
  const newcomer = t.store.members.value.find((m) => m.email === "new@example.org")!;
  assert.equal(t.store.meters.value.find((m) => m.allocationId === newcomer.allocationId)?.amount, 2_000_000);
  const sent = t.log.length;
  assert.equal(await t.store.invite([], 1), 0);
  assert.equal(t.log.length, sent); // nothing sent
  assert.equal(await t.store.stopAll(), 0);
  const me = t.store.members.value.find((m) => m.email === "manager@example.org")!;
  await t.store.setAllocation(me.id, 10_000_000);
  await t.store.client.call("startMachine", { params: { projectId: p }, body: { gpuType: "L4" } });
  assert.equal(await t.store.stopAll(), 1);
  const csv = await t.store.spendCsv("member");
  assert.match(csv ?? "", /^email,name,team,allocation_usd/);
  assert.equal(await t.store.removeMember(id("new@example.org")), true);
  assert.equal(t.store.members.value.find((m) => m.email === "new@example.org")?.status, "removed");
});

test("updateProject sends the request, then reloads the project", async () => {
  const t = await controllable(seedDemo().emails.manager);
  await t.store.openProject(t.demo.projectId);
  t.log.length = 0;
  assert.equal(await t.store.updateProject({ policy: { idleStopMinutes: 45 } }), true);
  assert.equal(t.log[0], `PATCH /v1/projects/${t.demo.projectId}`);
  assert.ok(t.log.includes(`GET /v1/projects/${t.demo.projectId}`));
  assert.equal(t.store.project.value?.policy.idleStopMinutes, 45);
  assert.equal(await t.store.updateProject({ policy: { idleStopMinutes: 4 } }), false);
  assert.match(t.store.error.value ?? "", /idleStopMinutes must be a whole number/);
  assert.equal(t.store.project.value?.policy.idleStopMinutes, 45);
});

test("manager actions need a project", async () => {
  const t = await controllable(seedDemo().emails.manager);
  assert.equal(await t.store.setAllocation("mbr_x", 1), false);
  assert.equal(await t.store.setAllocations([{ memberId: "mbr_x", to: 1 }]), 0);
  assert.equal(await t.store.invite(["a@b.co"], 1), 0);
  assert.equal(await t.store.removeMember("mbr_x"), false);
  assert.equal(await t.store.stopAll(), null);
  assert.equal(await t.store.spendCsv("day"), null);
  assert.equal(await t.store.updateProject({ name: "x" }), false);
  assert.equal(await t.store.createTeam("x", 0), false);
  assert.equal(await t.store.renameTeam("team_x", "y"), false);
  assert.equal(await t.store.setTeamAllocation("team_x", 1), false);
  assert.equal(await t.store.deleteTeam("team_x"), false);
  assert.deepEqual(t.log, ["GET /v1/auth/session", "GET /v1/me"]); // signing in; nothing since
});

/** A manager of both projects, with a bulk change whose first PUT answers late. */
async function heldBulk() {
  const t = await controllable(seedDemo().emails.manager);
  const manager = [...t.demo.backend.users.values()].find((u) => u.email === t.demo.emails.manager)!;
  t.demo.backend.addMember(t.otherId, { email: manager.email, role: "manager", userId: manager.id });
  await t.store.openProject(t.demo.projectId);
  const id = (email: string) => t.store.members.value.find((m) => m.email === email)!.id;
  t.hold(/^PUT .*\/allocation$/, true);
  const bulk = t.store.setAllocations([
    { memberId: id("ada@example.org"), to: 1_000_000 },
    { memberId: id("alan@example.org"), to: 2_000_000 },
  ]);
  await new Promise((r) => setTimeout(r, 0));
  const amount = (email: string) => {
    const m = [...t.demo.backend.members.values()].find((x) => x.email === email && x.projectId === t.demo.projectId)!;
    return t.demo.backend.allocations.get(m.allocationId)?.amount;
  };
  const puts = () => t.log.filter((x) => x.startsWith("PUT ")).length;
  return { t, bulk, amount, puts };
}

test("a bulk change stops quietly after a sign-out and sign-in; nothing more is sent", async () => {
  const { t, bulk, amount, puts } = await heldBulk();
  await t.store.signOut();
  await signInAs(t.store, t.demo.backend, t.demo.emails.manager);
  t.release();
  assert.equal(await bulk, null);
  assert.equal(puts(), 1);
  assert.equal(amount("ada@example.org"), 1_000_000); // sent before: done on the server
  assert.equal(amount("alan@example.org"), 25_000_000); // never sent
  assert.equal(t.store.error.value, null);
});

test("a bulk change stops quietly when the page moves on; what was sent stays sent", async () => {
  const { t, bulk, amount, puts } = await heldBulk();
  await t.store.openProject(t.otherId);
  t.store.error.value = "B's own message";
  const sentBefore = t.log.length;
  t.release();
  assert.equal(await bulk, null);
  assert.equal(t.log.length, sentBefore); // not even a refresh: the stale run sends nothing more
  assert.equal(puts(), 1); // nothing more went to the old project
  assert.equal(t.store.error.value, "B's own message");
  assert.equal(t.store.project.value?.id, t.otherId);
  assert.equal(amount("ada@example.org"), 1_000_000); // the first change did happen
  assert.equal(amount("alan@example.org"), 25_000_000);
});

test("paging: everyone is read, page by page", async () => {
  const t = await controllable(seedDemo().emails.manager);
  for (let i = 0; i < 450; i++) t.demo.backend.addMember(t.demo.projectId, { email: `x${i}@example.org` });
  await t.store.openProject(t.demo.projectId);
  assert.equal(t.store.members.value.length, 458);
  assert.equal(t.store.truncated.value.size, 0);
  const pages = t.log.filter((x) => x.startsWith(`GET /v1/projects/${t.demo.projectId}/members`));
  assert.deepEqual(pages, [
    `GET /v1/projects/${t.demo.projectId}/members`,
    `GET /v1/projects/${t.demo.projectId}/members?cursor=200`,
    `GET /v1/projects/${t.demo.projectId}/members?cursor=400`,
  ]);
});

test("paging: a list stops at the cap and says so", async () => {
  assert.equal(MAX_LIST_PAGES, 25); // the default: 5,000 at 200 a page
  // A cap of 2 pages here, so the test stays small.
  const t = await controllable(seedDemo().emails.manager, { maxListPages: 2 });
  for (let i = 0; i < 400; i++) t.demo.backend.addMember(t.demo.projectId, { email: `y${i}@example.org` }); // 408 in all
  await t.store.openProject(t.demo.projectId);
  assert.equal(t.store.members.value.length, 400);
  assert.deepEqual([...t.store.truncated.value], ["members"]);
  assert.equal(t.log.filter((x) => x.startsWith(`GET /v1/projects/${t.demo.projectId}/members`)).length, 2);
  // Exactly the cap is not "truncated": a full last page with no next.
  const u = await controllable(seedDemo().emails.manager, { maxListPages: 2 });
  for (let i = 0; i < 392; i++) u.demo.backend.addMember(u.demo.projectId, { email: `z${i}@example.org` }); // 400 in all
  await u.store.openProject(u.demo.projectId);
  assert.equal(u.store.members.value.length, 400);
  assert.equal(u.store.truncated.value.size, 0);
});

test("paging: a navigation stops a list mid-way; no more pages of the old project", async () => {
  const t = await controllable(seedDemo().emails.manager);
  const manager = [...t.demo.backend.users.values()].find((u) => u.email === t.demo.emails.manager)!;
  t.demo.backend.addMember(t.otherId, { email: manager.email, role: "manager", userId: manager.id });
  for (let i = 0; i < 450; i++) t.demo.backend.addMember(t.demo.projectId, { email: `w${i}@example.org` });
  const a = t.demo.projectId;
  t.hold(new RegExp(`^GET /v1/projects/${a}/members\\?cursor=200$`), true);
  const first = t.store.openProject(a);
  for (let i = 0; i < 20 && !t.log.some((x) => x.endsWith("?cursor=200")); i++) await new Promise((r) => setTimeout(r, 0));
  await t.store.openProject(t.otherId);
  t.release();
  await first;
  assert.equal(t.log.some((x) => x.endsWith(`/projects/${a}/members?cursor=400`)), false);
  assert.equal(t.store.project.value?.id, t.otherId);
  assert.ok(t.store.members.value.every((m) => m.projectId === t.otherId));
});

test("team actions send their request, then reload; a refusal is false with the server's words", async () => {
  const t = await controllable(seedDemo().emails.manager);
  await t.store.openProject(t.demo.projectId);
  const teamId = t.store.teams.value.find((x) => x.name === "Team Qwen")!.id;
  t.log.length = 0;
  assert.equal(await t.store.createTeam("Team Phi", 1_000_000), true);
  assert.equal(t.log[0], `POST /v1/projects/${t.demo.projectId}/teams`);
  assert.ok(t.store.teams.value.some((x) => x.name === "Team Phi"));
  assert.equal(await t.store.renameTeam(teamId, "Team Rho"), true);
  assert.ok(t.store.teams.value.some((x) => x.id === teamId && x.name === "Team Rho"));
  assert.equal(await t.store.setTeamAllocation(teamId, 7_000_000), true);
  const allocationId = t.store.teams.value.find((x) => x.id === teamId)!.allocationId;
  assert.equal(t.store.meters.value.find((x) => x.allocationId === allocationId)?.amount, 7_000_000);
  assert.equal(await t.store.renameTeam(teamId, "Team Phi"), false);
  assert.match(t.store.error.value ?? "", /a team with that name exists/);
  assert.equal(await t.store.deleteTeam(teamId), true);
  assert.equal(t.store.teams.value.some((x) => x.id === teamId), false);
  assert.equal(await t.store.deleteTeam(teamId), false);
});

test("sign-out follows control's WorkOS logout URL (WorkOS's logout endpoint only), after our session has ended", async () => {
  for (const [answer, expect] of [
    ["https://api.workos.com/user_management/sessions/logout?session_id=session_01ABC&return_to=x", "https://api.workos.com/user_management/sessions/logout?session_id=session_01ABC&return_to=x"],
    ["javascript:alert(1)", null],
    ["https://evil.example/user_management/sessions/logout?session_id=x", null],
    ["https://api.workos.com/user_management/authorize?x=1", null],
    ["https://user@api.workos.com/user_management/sessions/logout", null],
    [undefined, null],
  ] as const) {
    const demo = seedDemo();
    const inner = mockFetch(demo.backend);
    const fetchFn = async (input: string, init: RequestInit) =>
      /\/v1\/auth\/sign-out$/.test(new URL(input, "https://mock.invalid").pathname)
        ? Response.json(answer === undefined ? { ok: true } : { ok: true, logoutUrl: answer })
        : inner(input, init);
    const went: string[] = [];
    const store = new Store(createClient({ fetch: fetchFn }), () => demo.backend.now(), { navigate: (u) => went.push(u) });
    await signInAs(store, demo.backend, demo.emails.member);
    await store.signOut();
    assert.equal(store.me.value, null, "signed out here first");
    assert.deepEqual(went, expect === null ? [] : [expect]);
  }
});

test("sign-out: a second click while it's pending does nothing, and a navigation meanwhile keeps the WorkOS logout", async () => {
  const LOGOUT = "https://api.workos.com/user_management/sessions/logout?session_id=session_01ABC&return_to=x";
  for (const meanwhile of ["click again", "open a project"] as const) {
    const demo = seedDemo();
    const inner = mockFetch(demo.backend);
    let calls = 0;
    let answer!: () => void;
    const fetchFn = async (input: string, init: RequestInit) => {
      if (!/\/v1\/auth\/sign-out$/.test(new URL(input, "https://mock.invalid").pathname)) return inner(input, init);
      calls++;
      await new Promise<void>((r) => (answer = r));
      return Response.json({ ok: true, logoutUrl: LOGOUT });
    };
    const went: string[] = [];
    const store = new Store(createClient({ fetch: fetchFn }), () => demo.backend.now(), { navigate: (u) => went.push(u) });
    await signInAs(store, demo.backend, demo.emails.member);
    const first = store.signOut();
    await new Promise((r) => setTimeout(r, 0));
    if (meanwhile === "click again") {
      await store.signOut();
      assert.notEqual(store.me.value, null, `${meanwhile}: still signed in until control answers`);
    } else {
      await store.openProject(demo.projectId);
    }
    answer();
    await first;
    assert.equal(calls, 1, meanwhile);
    assert.equal(store.me.value, null, meanwhile);
    assert.equal(store.signInNotice.value, "signedOut", meanwhile);
    assert.deepEqual(went, [LOGOUT], meanwhile);
  }
});

/** The demo's mock, except that `missing` routes answer as control does for a declared route with no handler yet. */
function withMissingRoutes(demo: Demo, missing: RegExp) {
  const inner = mockFetch(demo.backend);
  return async (input: string, init: RequestInit) =>
    missing.test(`${init.method ?? "GET"} ${new URL(input, "https://mock.invalid").pathname}`)
      ? new Response(JSON.stringify({ error: { code: "notFound", message: NOT_IMPLEMENTED_MESSAGE } }), { status: 404, headers: { "content-type": "application/json" } })
      : inner(input, init);
}

test("a server without the GPU types, quotes or machines routes still opens the project, with those marked unavailable", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: withMissingRoutes(demo, /\/(gpu-types|quote|machines)\b/) }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.owner);
  await store.openProject(demo.projectId);
  assert.equal(store.project.value?.name, "Fine-tuning lab");
  assert.equal(store.error.value, null);
  assert.deepEqual([...store.unavailable.value].sort(), ["gpuTypes", "machines"]); // (no types, so no quote is asked)
  assert.deepEqual(store.gpuTypes.value, []);
  assert.deepEqual(store.machines.value, []);
  assert.ok(store.meters.value.length > 0, "the meters still load");
  assert.ok(store.members.value.length > 0, "a manager's members still load");
  // a poll is fine too
  assert.equal(await store.poll(), true);
  assert.equal(store.error.value, null);
});

test("only the 'not implemented yet' 404 is tolerated: any other error on those routes still shows", async () => {
  const demo = seedDemo();
  const inner = mockFetch(demo.backend);
  const fetchFn = async (input: string, init: RequestInit) =>
    /\/gpu-types\b/.test(input)
      ? new Response(JSON.stringify({ error: { code: "notFound", message: "project not found" } }), { status: 404, headers: { "content-type": "application/json" } })
      : inner(input, init);
  const store = new Store(createClient({ fetch: fetchFn }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  assert.equal(store.error.value, "project not found");
  assert.equal(store.unavailable.value.size, 0);
  assert.equal(isNotImplemented(new Error(NOT_IMPLEMENTED_MESSAGE)), false);
});

test("a feature marked unavailable becomes available again once its route answers", async () => {
  const demo = seedDemo();
  let missing = true;
  const inner = mockFetch(demo.backend);
  const fetchFn = async (input: string, init: RequestInit) =>
    missing && /\/gpu-types\b/.test(input)
      ? new Response(JSON.stringify({ error: { code: "notFound", message: NOT_IMPLEMENTED_MESSAGE } }), { status: 404, headers: { "content-type": "application/json" } })
      : inner(input, init);
  const store = new Store(createClient({ fetch: fetchFn }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  assert.ok(store.unavailable.value.has("gpuTypes"));
  missing = false;
  await store.openProject(demo.projectId);
  assert.equal(store.unavailable.value.has("gpuTypes"), false);
  assert.ok(store.gpuTypes.value.length > 0);
});

test("the GPU list recovering mid-session is published, and quoted, by the next poll (no reopen needed)", async () => {
  const demo = seedDemo();
  let missing = true;
  const inner = mockFetch(demo.backend);
  const fetchFn = async (input: string, init: RequestInit) =>
    missing && /\/gpu-types\b/.test(input)
      ? new Response(JSON.stringify({ error: { code: "notFound", message: NOT_IMPLEMENTED_MESSAGE } }), { status: 404, headers: { "content-type": "application/json" } })
      : inner(input, init);
  const store = new Store(createClient({ fetch: fetchFn }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  assert.equal(store.gpuTypes.value.length, 0);
  missing = false;
  assert.equal(await store.poll(), true);
  assert.equal(store.unavailable.value.has("gpuTypes"), false);
  assert.deepEqual(store.gpuTypes.value.map((t) => t.gpuType), ["L4", "A6000", "A100-80GB", "A10"]);
  assert.deepEqual(Object.keys(store.quotes.value).sort(), ["A10", "A100-80GB", "A6000", "L4"]);
  assert.equal(store.error.value, null);
});

test("the DEV hang, as on main: only the GPU list missing; the project, meters and polls all still work (from #219)", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: withMissingRoutes(demo, /\/gpu-types$/) }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  assert.equal(store.error.value, null, "no error banner");
  assert.equal(store.project.value?.id, demo.projectId, "the project loaded");
  assert.ok(store.unavailable.value.has("gpuTypes"));
  assert.deepEqual(store.gpuTypes.value, []);
  assert.ok(store.meters.value.length > 0, "the meters loaded");
  await store.refresh();
  assert.equal(store.error.value, null, "a refresh doesn't fail on it either");
  assert.ok(store.unavailable.value.has("gpuTypes"));
  const ok = await signedIn();
  await ok.store.openProject(ok.demo.projectId);
  assert.equal(ok.store.unavailable.value.size, 0);
  assert.ok(ok.store.gpuTypes.value.length > 0);
});

test("polling never flickers a missing feature back to available (the empty quote batch must not clear 'gpuTypes')", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: withMissingRoutes(demo, /\/(gpu-types|quote|machines)\b/) }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  const seen: boolean[] = [];
  const stop = store.unavailable.subscribe((v) => seen.push(v.has("gpuTypes")));
  for (let i = 0; i < 3; i++) assert.equal(await store.poll(), true);
  stop();
  assert.ok(seen.length > 0);
  assert.deepEqual(seen.filter((x) => !x), [], "gpuTypes stayed unavailable through every poll");
});

test("GPU types present but the quote route missing: quotes are marked unavailable, and the panel says coming soon", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: withMissingRoutes(demo, /\/quote\b/) }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  assert.ok(store.gpuTypes.value.length > 0);
  assert.ok(store.unavailable.value.has("quotes"));
  assert.equal(store.unavailable.value.has("gpuTypes"), false);
  assert.equal(store.error.value, null);
});

const notImplemented = () => Response.json({ error: { code: "notFound", message: NOT_IMPLEMENTED_MESSAGE } }, { status: 404 });

test("a superseded project's late 'not implemented yet' never marks the current project's features unavailable", async () => {
  const t = await controllable();
  const a = t.demo.projectId;
  const typesA = new RegExp(`^GET /v1/projects/${a}/gpu-types$`);
  t.hold(typesA, true);
  t.respondOnce(typesA, notImplemented);
  const openA = t.store.openProject(a);
  await new Promise((r) => setTimeout(r, 0));
  await t.store.openProject(t.otherId);
  assert.ok(t.store.gpuTypes.value.length > 0, "the second project's GPU types loaded");
  t.release();
  await openA;
  assert.equal(t.store.unavailable.value.has("gpuTypes"), false, "the late 404 for the first project changed nothing");
  assert.ok(t.store.gpuTypes.value.length > 0);
});

test("an unavailable machine list keeps the machines already shown, and says so (it isn't 'none')", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  assert.equal(await t.store.start("L4"), true);
  await t.store.refresh();
  assert.equal(t.store.machines.value.length, 1);
  t.respondOnce(new RegExp(`^GET /v1/projects/${t.demo.projectId}/machines$`), notImplemented);
  await t.store.refresh();
  assert.ok(t.store.unavailable.value.has("machines"));
  assert.equal(t.store.machines.value.length, 1, "the running machine (and its Stop) is still shown");
  assert.equal(t.store.error.value, null);
});

test("a real quote error isn't masked by another quote's 'not implemented yet': the poll fails and the banner shows it", async () => {
  const demo = seedDemo();
  const inner = mockFetch(demo.backend);
  let failQuotes = false;
  let seen = 0;
  const fetchFn = async (input: string, init: RequestInit) => {
    if (failQuotes && /\/quote$/.test(new URL(input, "https://mock.invalid").pathname)) {
      seen++;
      if (seen === 1) return notImplemented(); // answers first
      await new Promise((r) => setTimeout(r, 5)); // the real failure answers later
      return Response.json({ error: { code: "internal", message: "quote failed" } }, { status: 500 });
    }
    return inner(input, init);
  };
  const store = new Store(createClient({ fetch: fetchFn }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  assert.ok(store.gpuTypes.value.length > 1);
  failQuotes = true;
  assert.equal(await store.poll(), false);
  assert.match(store.error.value ?? "", /quote failed/);
  assert.equal(store.unavailable.value.has("quotes"), false);
});

test("a quote that never answers doesn't hold back another quote's real error: the poll fails at once", async () => {
  const demo = seedDemo();
  const inner = mockFetch(demo.backend);
  let failQuotes = false;
  let seen = 0;
  const fetchFn = async (input: string, init: RequestInit) => {
    if (failQuotes && /\/quote$/.test(new URL(input, "https://mock.invalid").pathname)) {
      seen++;
      if (seen === 1) return Response.json({ error: { code: "internal", message: "quote failed" } }, { status: 500 });
      return new Promise<Response>(() => {}); // never answers
    }
    return inner(input, init);
  };
  const store = new Store(createClient({ fetch: fetchFn }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  failQuotes = true;
  const outcome = await Promise.race([store.poll(), new Promise((r) => setTimeout(() => r("stuck"), 500))]);
  assert.equal(outcome, false, "the poll ends (failed) without waiting for the hung quote");
  assert.match(store.error.value ?? "", /quote failed/);
});
