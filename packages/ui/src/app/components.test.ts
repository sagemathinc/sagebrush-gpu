// The screens rendered to HTML in Node, from a store filled by the mock backend.

import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToString } from "preact-render-to-string";
import { createClient } from "../client.ts";
import { mockFetch } from "../mock/fetch.ts";
import { seedDemo } from "../mock/seed.ts";
import { App, GpuRow, html, MachineCard, MeterCard, ProjectPage, type Nav } from "./components.ts";
import { GENERIC_LABELS } from "../labels.ts";
import { Store } from "./store.ts";
import { signInAs } from "./testkit.ts";
import { formatBytes } from "../view.ts";

const MIN = 60_000;

function nav(path: string, search = "?mock=1"): Nav {
  return { path, search, go: () => {} };
}

/** Visible text, roughly: tags dropped, whitespace collapsed, entities decoded. */
function text(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

async function memberStore(email?: string) {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }), () => demo.backend.now());
  await signInAs(store, demo.backend, email ?? demo.emails.member);
  await store.openProject(demo.projectId);
  return { demo, store };
}

test("before /me loads: a loading page; signed out: one sign-in link, with demo accounts only when given", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }));
  assert.match(text(renderToString(html`<${App} store=${store} nav=${nav("/")} />`)), /Loading/);
  await store.loadMe();
  const out = renderToString(html`<${App} store=${store} nav=${nav("/")} />`);
  assert.equal(text(out), "sagebrush-gpu Sign in Sign in with your Sagebrush account");
  assert.match(out, /<a class="button" href="\/v1\/auth\/start">/);
  assert.doesNotMatch(out, /<form|<input|role="status"|role="alert"/);
  assert.doesNotMatch(renderToString(html`<${App} store=${store} nav=${nav("/")} demoAccounts=${[]} />`), /Demo accounts/);
  // Signed out on a deeper page: come back to it.
  assert.match(renderToString(html`<${App} store=${store} nav=${nav("/p/prj_1/manage")} />`), /href="\/v1\/auth\/start\?return=%2Fp%2Fprj_1%2Fmanage"/);
  const withDemo = renderToString(
    html`<${App} store=${store} nav=${nav("/")} demoAccounts=${[{ label: "A member", email: "ada@example.org", signIn: async () => {} }]} />`,
  );
  assert.match(text(withDemo), /Demo accounts \(mock data\) A member ada@example.org/);
  assert.doesNotMatch(withDemo, /Sign out/);
});

test("the sign-in screen says why it is showing; only a passing failure offers Try again", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }));
  await store.loadMe();
  const shown = () => {
    const out = renderToString(html`<${App} store=${store} nav=${nav("/")} />`);
    const notice = /<p class="([^"]*)" role="status">([^<]*)<\/p>/.exec(out);
    const link = /<a class="button"[^>]*>([^<]*)<\/a>/.exec(out);
    return [notice?.[1], notice?.[2]?.replace(/&#39;|&apos;/g, "'"), link?.[1]];
  };
  store.signInNotice.value = "refused";
  assert.deepEqual(shown(), [
    "notice warn",
    "This Sagebrush account hasn't been invited to a project here. Ask whoever runs your project to invite the email address you use with Sagebrush.",
    "Sign in with your Sagebrush account",
  ]);
  store.signInNotice.value = "error";
  assert.deepEqual(shown(), ["notice warn", "Signing in didn't work.", "Try again"]);
  store.signInNotice.value = "expired";
  assert.deepEqual(shown(), ["notice warn", "Signing in took too long or was interrupted.", "Try again"]);
  store.signInNotice.value = "unavailable";
  assert.deepEqual(shown(), ["notice warn", "Signing in isn't possible at the moment.", "Try again"]);
  store.signInNotice.value = "signedOut";
  assert.deepEqual(shown(), ["notice", "Signed out of sagebrush-gpu.", "Sign in with your Sagebrush account"]);
});

test("home lists the user's projects with links that keep ?mock=1", async () => {
  const { demo, store } = await memberStore();
  const out = renderToString(html`<${App} store=${store} nav=${nav("/")} />`);
  assert.match(out, new RegExp(`href="/p/${demo.projectId}\\?mock=1"`));
  assert.match(text(out), /Your projects Fine-tuning lab member/);
  assert.match(text(out), /ada@example.org Sign out/);
  const nowhere = text(renderToString(html`<${App} store=${store} nav=${nav("/nope")} />`));
  assert.match(nowhere, /Not found/);
});

test("project page: meters, prices with their split, and why a type can't start", async () => {
  const { store } = await memberStore();
  const out = renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`);
  const t = text(out);
  assert.match(t, /Fine-tuning lab Course · you are a student/);
  assert.match(t, /Your allocation Remaining \$25\.00 Used \$0\.00 of \$25\.00/);
  assert.match(t, /Your team's allocation Remaining \$50\.00/);
  assert.match(t, /1× L4 24 GB \$0\.62\/h provider \$0\.48 \+ service \$0\.14 Your allocation buys about 40 h at this price\. Start/);
  assert.match(t, /1× A6000 48 GB \$1\.03\/h provider \$0\.79 \+ service \$0\.24 Your allocation buys about 24 h at this price\. · Few left Start/);
  assert.match(t, /Over the course's price limit\./);
  assert.match(t, /No capacity right now\./);
  assert.match(t, /None yet\. Start one above\./);
  assert.equal((out.match(/<button disabled/g) ?? []).length, 2); // A100-80GB and A10
  assert.doesNotMatch(t, /Held for the final save/);
});

test("a running machine: actions, cost, and the reserve on the meter", async () => {
  const { demo, store } = await memberStore();
  await store.start("L4");
  demo.backend.advance(30 * MIN);
  await store.refresh();
  const t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /1× L4 Running runpod · EU-SE-1 · provider \$0\.48\/h \+ service \$0\.14\/h = \$0\.62\/h/);
  assert.match(t, /Cost so far: \$0\.31 · started 28 min ago/);
  assert.match(t, /Save now Save with a name… Save & stop/);
  assert.doesNotMatch(t, /Open Jupyter|Open terminal/); // the GPU UI opens neither (the machine is an ordinary Sagebrush host)
  assert.match(t, /Held for the final save \$0\.11/); // reserveCharge: 11 ledger minutes
  assert.match(t, /Now: provider \$0\.48\/h \+ service \$0\.14\/h = \$0\.62\/h\. About 1 d 15 h left at \$0\.62\/h\./);
  assert.match(t, /Too many machines running\. Stop one first\./); // one machine per member
});

test("saving and stopped machines say what is happening and why", async () => {
  const { demo, store } = await memberStore();
  await store.start("L4");
  demo.backend.advance(90_000);
  const id = store.machines.value[0]?.id as string;
  await store.stop(id);
  demo.backend.advance(3000);
  await store.refresh();
  let t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /Saving, then stopping/);
  assert.match(t, /Saving your files before stopping: 50%/);
  assert.match(t, /You stopped it\./);
  assert.doesNotMatch(t, /Save now/);
  demo.backend.advance(MIN);
  await store.refresh();
  t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /Stopped .* Last saved just now\. You stopped it\. Start again Delete/);
});

test("a hard stop is explained, and an empty allocation is called out", async () => {
  const demo = seedDemo();
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.manager);
  const grace = [...demo.backend.members.values()].find((m) => m.email === demo.emails.lowMember);
  assert.ok(grace);
  await store.client.call("setMemberAllocation", { params: { projectId: demo.projectId, memberId: grace.id }, body: { amount: 400_000 } });
  await signInAs(store, demo.backend, demo.emails.lowMember);
  await store.openProject(demo.projectId);
  await store.start("L4");
  demo.backend.advance(40 * MIN);
  await store.refresh();
  const t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /Stopped because the allocation was nearly used up\./);
  assert.match(t, /Remaining \$0\.12 Used \$0\.28 of \$0\.40/);
  assert.match(t, /Last saved 12 min ago\./);
  assert.match(t, /Not enough allocation left to start\./);
});

test("meter card: an empty allocation", () => {
  const out = text(
    renderToString(
      html`<${MeterCard} title="Your allocation" now=${Date.parse("2027-02-01T10:00:00.000Z")} meter=${{
        allocationId: "alc_1",
        holder: { kind: "member", memberId: "mbr_1" },
        amount: 1_000_000,
        spent: { providerCost: 800_000, margin: 240_000, total: 1_040_000 },
        reserved: 0,
        remaining: 0,
        currentRatePerHour: { providerCost: 0, margin: 0, total: 0 },
        storage: { usedBytes: 1536, quotaBytes: 1024 ** 3 },
        asOf: "2027-02-01T09:57:00.000Z",
      }} />`,
    ),
  );
  assert.match(out, /Remaining \$0\.00 Used \$1\.04 of \$1\.00 Storage 1\.5 KB of 1\.0 GB/);
  assert.match(out, /This allocation is used up\. Ask a manager for more\./);
  assert.match(out, /Updated 3 min ago\./);
});

test("an error banner shows the last failure", async () => {
  const { store } = await memberStore();
  await store.save("mch_00000000000000000099"); // (no such machine: an action's failure with no words of its own)
  const out = renderToString(html`<${App} store=${store} nav=${nav("/")} />`);
  assert.match(out, /role="alert"/);
  assert.match(text(out), /no such machine Dismiss/);
});

test("a stop without a save and a provider failure are both shown", async () => {
  const { demo, store } = await memberStore();
  await store.start("L4");
  demo.backend.advance(90_000);
  const id = store.machines.value[0]?.id as string;
  await signInAs(store, demo.backend, demo.emails.manager);
  await store.client.call("stopMachine", { params: { machineId: id }, body: { save: false } });
  await signInAs(store, demo.backend, demo.emails.member);
  demo.backend.advance(MIN);
  await store.refresh();
  let t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /Stopped by an instructor\. The final save didn't finish; work after the last save was lost\./);
  await store.restart(id);
  demo.backend.advance(90_000);
  demo.backend.failMachine(id, "GPU host lost");
  await store.refresh();
  t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /Failed .* GPU host lost Stop Delete/);
  assert.doesNotMatch(t, /didn't finish/);
});

test("save now hides Save now and keeps Stop", async () => {
  const { demo, store } = await memberStore();
  await store.start("L4");
  demo.backend.advance(90_000);
  await store.save(store.machines.value[0]?.id as string);
  const t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /Running, saving .* Saving your files: 0% .* Save & stop/);
  assert.doesNotMatch(t, /Save now/);
});

test("Codex r1 on #885: a save the agent reports without a total yet shows its bytes and an indeterminate bar; with a total, its bytes line too", async () => {
  const { demo, store } = await memberStore();
  await store.start("L4");
  demo.backend.advance(90_000);
  const id = store.machines.value[0]?.id as string;
  await store.save(id);
  const rec = demo.backend.machines.get(id)!;
  rec.m.save = { ...rec.m.save, state: "saving", progress: { bytesDone: 5_242_880, bytesTotal: null } };
  await store.refresh();
  let html1 = renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`);
  assert.match(text(html1), new RegExp(`Saving your files ${formatBytes(5_242_880).replace(".", "\\.")} uploaded \\(only what changed\\)`));
  assert.match(html1, /<progress max="100"><\/progress>/, "an indeterminate bar (no value)");
  rec.m.save = { ...rec.m.save, progress: { bytesDone: 1_000_000, bytesTotal: 4_000_000 } };
  await store.refresh();
  html1 = renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`);
  assert.match(text(html1), new RegExp(`Saving your files: 25% .*${formatBytes(1_000_000).replace(".", "\\.")} of ${formatBytes(4_000_000).replace(".", "\\.")} uploaded`));
});

test("an assistant's page names their role", async () => {
  const demo = seedDemo();
  const { store } = await memberStore(demo.emails.assistant);
  assert.match(text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`)), /you are a TA/);
});

test("a GPU row shows the quote's price, with parts that add up", async () => {
  const { store } = await memberStore();
  const item = { gpuType: "L4", gpuCount: 1, gpuMemoryGb: 24, pricePerHour: { providerCost: 480_000, margin: 144_000, total: 624_000 }, stock: "high" };
  const quote = {
    gpuType: "L4", gpuCount: 1, allocationId: null, remaining: 0, requiredToStart: 1, canStart: true,
    offers: [{ provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "x", country: "SE", stock: "high", pricePerHour: { providerCost: 125_000, margin: 125_000, total: 250_000 } }],
  };
  const t = text(renderToString(html`<table><tbody><${GpuRow} store=${store} item=${item} quote=${quote} labels=${GENERIC_LABELS} /></tbody></table>`));
  assert.match(t, /\$0\.250\/h provider \$0\.125 \+ service \$0\.125 Start/);
});

test("meter card: a low allocation says so", () => {
  const out = text(
    renderToString(
      html`<${MeterCard} title="Your allocation" now=${Date.parse("2027-02-01T10:00:00.000Z")} meter=${{
        allocationId: "alc_1",
        holder: { kind: "member", memberId: "mbr_1" },
        amount: 10_000_000,
        spent: { providerCost: 7_000_000, margin: 1_500_000, total: 8_500_000 },
        reserved: 0,
        remaining: 1_500_000,
        currentRatePerHour: { providerCost: 0, margin: 0, total: 0 },
        storage: { usedBytes: 0, quotaBytes: 1024 ** 3 },
        asOf: "2027-02-01T10:00:00.000Z",
      }} />`,
    ),
  );
  assert.match(out, /Remaining \$1\.50 .* Running low\./);
  assert.doesNotMatch(out, /used up/);
});

test("a start that never came up says so on its card, with what it cost, and offers no stop", async () => {
  const { demo, store } = await memberStore();
  await store.start("L4");
  demo.backend.advance(30_000);
  const id = store.machines.value[0]!.id;
  demo.backend.failStart(id, "podExited");
  assert.throws(() => demo.backend.failStart(id, "createDeadline"), /only a starting machine fails to start \(this one is failed\)/);
  const spent = demo.backend.machines.get(id)!.m.spent.total;
  demo.backend.advance(10 * MIN); // (nothing more is charged)
  assert.equal(demo.backend.machines.get(id)!.m.spent.total, spent);
  await store.refresh();
  const t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /1× L4 Didn't start/);
  assert.match(t, /The machine didn't start: it stopped on its own before it was ready\. This machine was charged \$0\.01 while it was starting, and nothing after that\. You can start a new one\./);
  assert.match(t, /Delete/);
  assert.doesNotMatch(t, /Stop\b|Start again/);
  // stopped through the API anyway, then started again: the new start has no start failure
  demo.backend.request("POST", `/v1/machines/${id}/stop`, {}, {});
  demo.backend.advance(MIN);
  assert.equal(demo.backend.machines.get(id)!.m.state, "stopped");
  demo.backend.request("POST", `/v1/machines/${id}/start`, {}, {});
  assert.deepEqual([demo.backend.machines.get(id)!.m.state, demo.backend.machines.get(id)!.m.startFailure], ["starting", null]);
});

test("the two newer start failures each show their own explanation on the rendered card", async () => {
  for (const [reason, words] of [
    ["providerRefused", "the provider couldn't start this GPU"],
    ["setupFailed", "its setup couldn't be completed"],
  ] as const) {
    const { demo, store } = await memberStore();
    await store.start("L4");
    demo.backend.advance(30_000);
    demo.backend.failStart(store.machines.value[0]!.id, reason);
    await store.refresh();
    const t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
    assert.match(t, /1× L4 Didn't start/, reason);
    assert.ok(t.includes(`The machine didn't start: ${words}.`), reason);
  }
});

test("under byok the failed start shows its metered use, and says the provider bills the organization", async () => {
  const demo = seedDemo({ billingMode: "byok" });
  for (const provider of ["runpod", "hyperstack", "nebius"] as const) {
    demo.backend.credentials.set(`${demo.orgId}|${provider}`, { fingerprint: "0badf00d", setBy: demo.emails.owner, setAt: demo.backend.now(), lastCheckedAt: demo.backend.now(), status: "ok" });
  }
  const store = new Store(createClient({ fetch: mockFetch(demo.backend) }), () => demo.backend.now());
  await signInAs(store, demo.backend, demo.emails.member);
  await store.openProject(demo.projectId);
  assert.equal(await store.start("L4"), true);
  demo.backend.advance(30_000);
  demo.backend.failStart(store.machines.value[0]!.id, "createDeadline");
  await store.refresh();
  const t = text(renderToString(html`<${ProjectPage} store=${store} projectId=${store.projectId.value} />`));
  assert.match(t, /The machine didn't start: the provider didn't have it ready in time\. Metered use while starting: \$0\.\d\d\. No further use is being metered for this machine\. Your provider bills your organization separately\./);
  assert.doesNotMatch(t, /was charged/);
});

test("a held final save tells the member the deadline, that the work is kept and a person will help, and what is lost (William, Dec 3; the coordinator's ruling on #276 until #280)", async () => {
  const { demo, store } = await memberStore();
  await store.start("L4");
  demo.backend.advance(90_000);
  const until = "2027-01-01T00:00:00.000Z";
  const m0 = store.machines.value[0]!;
  const m = { ...m0, state: "saving" as const, saveHeldUntil: until as typeof m0.saveHeldUntil };
  const t = text(renderToString(html`<${MachineCard} store=${store} machine=${m} labels=${GENERIC_LABELS} now=${Date.parse(until) - 3_600_000} />`));
  assert.ok(t.includes(new Date(until).toLocaleString()), t);
  assert.match(t, /The final save didn't finish\. Your work is kept: the machine stays running, and billed, until .*, and a person will help save it\. If it can't be saved by then, the machine is stopped and changes made since its last successful save are lost\./);
  // (no promise of automatic retries, nor of Save now, until a held retry really re-runs the save: #280)
  assert.doesNotMatch(t, /retried|Save now again/);
});
