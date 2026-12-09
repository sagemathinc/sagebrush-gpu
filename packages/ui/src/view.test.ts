import { test } from "node:test";
import assert from "node:assert/strict";
import { MACHINE_STATES, QUOTE_REFUSALS, STOP_REASONS, type Machine, type SpendMeter } from "@sbgpu/api";
import { capitalize, GENERIC_LABELS, plural, resolveLabels, withArticle } from "./labels.ts";
import { ago, formatBytes, hoursOnAllocation, startRefusalText, machineActions, keysPairUrl, pairingView, PAIRING_EXPIRED_TEXT, saveBytesText, sagebrushLinks, machineStateLabel, meterView, pausedStartText, pauseView, refusalText, restoreView, savePercent, START_FAILURE_WORDS, startFailureText, STORAGE_NEAR_FRACTION, stopReasonText, storageLevel, storageWarning } from "./view.ts";

const COURSE = resolveLabels({ project: "course", member: "student", manager: "instructor", assistant: "TA", team: "group" });

export function machine(over: Partial<Machine> = {}): Machine {
  return {
    id: "mch_00000000000000000001",
    projectId: "prj_00000000000000000001",
    memberId: "mbr_00000000000000000001",
    allocationId: "alc_00000000000000000001",
    gpuType: "L4",
    gpuCount: 1,
    provider: "runpod",
    dataCenter: "EU-SE-1",
    pricePerHour: { providerCost: 480_000, margin: 144_000, total: 624_000 },
    state: "running",
    incarnation: 1,
    stopReason: null,
    finalSaveIncomplete: false,
    saveHeldUntil: null,
    startStage: null,
    restorePercent: null,
    startFailure: null,
    team: null,
    save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null },
    spent: { providerCost: 0, margin: 0, total: 0 },
    createdAt: "2027-02-01T09:00:00.000Z",
    startedAt: "2027-02-01T09:01:30.000Z",
    stoppedAt: null,
    maxSessionEndsAt: null,
    terminalAvailable: true,
    jupyterAvailable: true,
    error: null,
    pairing: null,
    paired: false,
    hostName: null,
    hostId: null,
    sshEndpoint: null,
    ...over,
  };
}

function meter(over: Partial<SpendMeter> = {}): SpendMeter {
  return {
    allocationId: "alc_00000000000000000001",
    holder: { kind: "member", memberId: "mbr_00000000000000000001" },
    amount: 25_000_000,
    spent: { providerCost: 480_000, margin: 144_000, total: 624_000 },
    reserved: 0,
    remaining: 24_376_000,
    currentRatePerHour: { providerCost: 0, margin: 0, total: 0 },
    storage: { usedBytes: 0, quotaBytes: 50 * 1024 ** 3 },
    asOf: "2027-02-01T10:00:00.000Z",
    ...over,
  };
}

test("labels: project words replace generic ones; blanks fall back", () => {
  assert.deepEqual(resolveLabels(null), GENERIC_LABELS);
  assert.deepEqual(resolveLabels(undefined), GENERIC_LABELS);
  assert.equal(COURSE.member, "student");
  assert.deepEqual(resolveLabels({ member: "  ", manager: " PI " }), { ...GENERIC_LABELS, manager: "PI" });
  assert.deepEqual(["student", "instructor", "TA", "assistant", "Owner"].map(withArticle),
    ["a student", "an instructor", "a TA", "an assistant", "an Owner"]);
  assert.equal(capitalize("student"), "Student");
  assert.equal(capitalize("TA"), "TA");
  assert.equal(capitalize(""), "");
  assert.deepEqual(["TA", "student", "class", "box", "batch", "dish", "quiz", "company", "day"].map(plural),
    ["TAs", "students", "classes", "boxes", "batches", "dishes", "quizes", "companies", "days"]);
});

test("every machine state, stop reason and refusal has its own text", () => {
  const states = MACHINE_STATES.map((state) => machineStateLabel(machine({ state })));
  assert.equal(new Set(states).size, MACHINE_STATES.length);
  assert.equal(machineStateLabel(machine({ save: { ...machine().save, state: "saving" } })), "Running, saving");
  assert.equal(machineStateLabel(machine({ state: "saving" })), "Saving, then stopping");
  // (the agent host still installing at boot, 0049: Codex 8 on #300)
  assert.equal(machineStateLabel(machine({ startStage: "installing", terminalAvailable: false, jupyterAvailable: false })), "Installing…");
  const reasons = STOP_REASONS.map((r) => stopReasonText(r, COURSE));
  assert.equal(new Set(reasons).size, STOP_REASONS.length);
  assert.equal(stopReasonText("manager", COURSE), "Stopped by an instructor.");
  assert.equal(stopReasonText("manager", GENERIC_LABELS), "Stopped by a manager.");
  assert.equal(stopReasonText("projectEnded", COURSE), "Stopped because the course ended.");
  assert.equal(stopReasonText("budget", COURSE), "Stopped because the allocation was nearly used up.");
  const refusals = QUOTE_REFUSALS.map((r) => refusalText(r, COURSE));
  assert.equal(new Set(refusals).size, QUOTE_REFUSALS.length);
  assert.equal(refusalText("priceCap", COURSE), "Over the course's price limit.");
  assert.equal(refusalText("policy", GENERIC_LABELS), "Not allowed in this project.");
});

test("machine actions per state", () => {
  const on = (m: Machine) => Object.entries(machineActions(m)).filter(([, v]) => v).map(([k]) => k);
  assert.deepEqual(on(machine({ state: "starting", terminalAvailable: false, jupyterAvailable: false })), ["stop"]);
  assert.deepEqual(on(machine()), ["save", "stop"]);
  assert.deepEqual(on(machine({ save: { ...machine().save, state: "saving" } })), ["stop"]);
  assert.deepEqual(on(machine({ state: "saving" })), []);
  // (no Save now while the start isn't through: installing, restoring or awaiting the member's key; control refuses it then)
  for (const startStage of ["installing", "restoring", "awaiting_key"] as const) {
    assert.deepEqual(on(machine({ startStage, terminalAvailable: false, jupyterAvailable: false })), ["stop"], startStage);
  }
  // (a first save held after its deadline: a retry, even while the last heartbeat still says the failed save was
  // saving (Codex 4 on #222 at 653ad5b): the server answers a repeat without queuing another)
  assert.deepEqual(on(machine({ state: "saving", saveHeldUntil: "2027-01-01T00:00:00.000Z" as Machine["saveHeldUntil"] })), ["save"]);
  assert.deepEqual(on(machine({ state: "saving", saveHeldUntil: "2027-01-01T00:00:00.000Z" as Machine["saveHeldUntil"], save: { ...machine().save, state: "saving" } })), ["save"]);
  assert.deepEqual(on(machine({ state: "stopping" })), []);
  assert.deepEqual(on(machine({ state: "stopped" })), ["restart", "delete"]);
  assert.deepEqual(on(machine({ state: "failed" })), ["stop", "delete"]);
  assert.deepEqual(on(machine({ state: "deleted" })), []);
});

test("save percent", () => {
  const at = (bytesDone: number, bytesTotal: number) =>
    savePercent(machine({ save: { ...machine().save, state: "saving", progress: { bytesDone, bytesTotal } } }));
  assert.equal(savePercent(machine()), null);
  assert.equal(at(0, 100), 0);
  assert.equal(at(999, 1000), 99);
  assert.equal(at(1000, 1000), 100);
  assert.equal(at(5, 0), 100);
  assert.equal(at(0, 0), 100);
  assert.equal(at(2000, 1000), 100);
  assert.equal(at(-5, 1000), 0);
  // (a restore's progress is never a save's: no save percent (Codex 5 on #252))
  for (const state of ["restoring", "awaiting_key", "idle", "failed"] as const) {
    assert.equal(savePercent(machine({ save: { ...machine().save, state, progress: { bytesDone: 50, bytesTotal: 200 } } })), null, state);
  }
});

test("formatBytes", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 ** 2 - 1), "1024.0 KB");
  assert.equal(formatBytes(50 * 1024 ** 3), "50.0 GB");
  assert.equal(formatBytes(3 * 1024 ** 5), "3072.0 TB");
  assert.equal(formatBytes(-1), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
});

test("meterView: idle allocation", () => {
  const v = meterView(meter());
  assert.equal(v.band, "ok");
  assert.equal(v.usedPercent, 2); // 0.624 of 25 = 2.5%, rounded
  assert.equal(v.remaining, "$24.38");
  assert.equal(v.used, "$0.62");
  assert.equal(v.allocation, "$25.00");
  assert.equal(v.reserved, null);
  assert.equal(v.rate, null);
  assert.equal(v.timeLeft, null);
  assert.equal(v.storage, "0 B of 50.0 GB");
});

test("meterView: running, with the final-save reserve held back", () => {
  const v = meterView(meter({ reserved: 104_000, currentRatePerHour: { providerCost: 480_000, margin: 144_000, total: 624_000 } }));
  assert.equal(v.reserved, "$0.10");
  assert.equal(v.remaining, "$24.27");
  assert.equal(v.rate, "provider $0.48/h + service $0.14/h = $0.62/h");
  assert.equal(v.timeLeft, "about 1 d 14 h left at $0.62/h"); // 24.272 / 0.624 = 38.9 h
});

test("meterView: bands and the used bar", () => {
  const band = (total: number) => meterView(meter({ spent: { providerCost: total, margin: 0, total } }));
  assert.equal(band(25_000_000).band, "empty");
  assert.equal(band(25_000_000).usedPercent, 100);
  assert.equal(band(30_000_000).usedPercent, 100);
  assert.equal(band(24_000_000).band, "critical");
  assert.equal(band(20_000_001).band, "low");
  assert.equal(band(0).usedPercent, 0);
  assert.equal(band(5_150_000).usedPercent, 21); // 20.6% rounds to 21
  assert.equal(meterView(meter({ amount: 0, spent: { providerCost: 0, margin: 0, total: 0 } })).band, "empty");
});

test("ago", () => {
  const t = Date.parse("2027-02-01T10:00:00.000Z");
  assert.equal(ago("2027-02-01T10:00:00.000Z", t), "just now");
  assert.equal(ago("2027-02-01T09:59:01.000Z", t), "just now");
  assert.equal(ago("2027-02-01T09:59:00.000Z", t), "1 min ago");
  assert.equal(ago("2027-02-01T07:40:00.000Z", t), "2 h 20 min ago");
  assert.equal(ago("2027-02-01T10:05:00.000Z", t), "just now"); // a clock a little behind
});

test("meterView under byok: the rate without a service part", () => {
  const running = meter({ currentRatePerHour: { providerCost: 480_000, margin: 0, total: 480_000 } });
  assert.equal(meterView(running, "byok").rate, "$0.48/h");
  assert.equal(meterView(running).rate, "provider $0.48/h + service $0.00/h = $0.48/h"); // resold, the default
  assert.equal(meterView(meter(), "byok").rate, null);
});

test("a paused provider: the refusal and the refused start name it; the banner's reason only when asked to show it", () => {
  assert.equal(refusalText("credentialUnusable", COURSE, "vast"), "Launches on Vast.ai are paused: the organization's key for it isn't working.");
  assert.equal(refusalText("credentialUnusable", COURSE), "Launches are paused: the organization's provider key isn't working.");
  assert.equal(refusalText("noCapacity", COURSE, "vast"), refusalText("noCapacity", COURSE), "only credentialUnusable names a provider");
  assert.equal(pausedStartText("hyperstack", "api words"), "Launches on Hyperstack are paused for this organization until its key works again.");
  assert.equal(pausedStartText(undefined, "api words"), "api words");
  const now = Date.parse("2027-02-01T10:00:00.000Z");
  const pause = { provider: "runpod" as const, since: "2027-02-01T09:50:00.000Z", detail: { status: "rejected" as const, lastCheckedAt: "2027-02-01T09:57:00.000Z" } };
  const shown = pauseView(pause, true, now);
  assert.deepEqual(shown, {
    headline: "Launches on RunPod are paused for this organization. Machines already running keep running.",
    since: "Paused 10 min ago.",
    reason: "The organization's RunPod key was refused by the provider; last checked 3 min ago.",
  });
  // Not shown to this caller: no reason, even when the pause carries one.
  assert.deepEqual(pauseView(pause, false, now), { ...shown, reason: null });
  // Shown, but the server sent none: none.
  assert.equal(pauseView({ provider: "runpod", since: pause.since }, true, now).reason, null);
  assert.equal(pauseView({ ...pause, detail: { status: "revoked", lastCheckedAt: null } }, true, now).reason, "The organization's RunPod key was revoked at the provider; not checked since.");
  assert.equal(pauseView({ ...pause, detail: { status: "error", lastCheckedAt: pause.since } }, true, now).reason, "The organization's RunPod key couldn't be checked; last checked 10 min ago.");
});

test("storage levels: near from 90% of the quota, full at or over it (or with no quota); the meter's warnings", () => {
  const q = 50 * 1024 ** 3;
  assert.equal(STORAGE_NEAR_FRACTION, 0.9);
  assert.equal(storageLevel(0, q), "ok");
  assert.equal(storageLevel(0.9 * q - 1, q), "ok");
  assert.equal(storageLevel(0.9 * q, q), "near");
  assert.equal(storageLevel(q - 1, q), "near");
  assert.equal(storageLevel(q, q), "full");
  assert.equal(storageLevel(q + 1, q), "full");
  assert.equal(storageLevel(0, 0), "full", "a quota of 0 has no room");
  assert.equal(storageLevel(10, 100), "ok");
  assert.equal(storageLevel(90, 100), "near");
  assert.equal(storageWarning("ok", COURSE), null);
  assert.equal(storageWarning("near", COURSE), "Storage is nearly full. Delete files you don't need, or ask an instructor to raise the limit.");
  assert.equal(storageWarning("full", GENERIC_LABELS), "Storage is full: your workspace can't grow until you delete files or a manager raises the limit.");
});

test("a start that never came up: its own label, why in plain words, what it cost, and nothing to stop", () => {
  const spent = { providerCost: 8_000, margin: 2_400, total: 10_400 };
  const deadline = machine({ state: "failed", startFailure: "createDeadline", spent, startedAt: null });
  const exited = machine({ state: "failed", startFailure: "podExited", spent, startedAt: null });
  const lost = machine({ state: "failed", stopReason: "provider" });
  assert.equal(machineStateLabel(deadline), "Didn't start");
  assert.equal(machineStateLabel(exited), "Didn't start");
  assert.equal(machineStateLabel(lost), "Failed");
  assert.equal(startFailureText(deadline, "resold"), "The machine didn't start: the provider didn't have it ready in time. This machine was charged $0.01 while it was starting, and nothing after that. You can start a new one.");
  assert.equal(startFailureText(exited, "resold"), "The machine didn't start: it stopped on its own before it was ready. This machine was charged $0.01 while it was starting, and nothing after that. You can start a new one.");
  // byok: metered use only; the provider bills the organization
  assert.equal(
    startFailureText(exited, "byok"),
    "The machine didn't start: it stopped on its own before it was ready. Metered use while starting: $0.01. No further use is being metered for this machine. Your provider bills your organization separately. You can start a new one.",
  );
  assert.doesNotMatch(startFailureText(deadline, "byok")!, /charged/);
  for (const mode of ["resold", "byok"] as const) {
    assert.equal(startFailureText(lost, mode), null, mode);
    assert.equal(startFailureText(machine(), mode), null, mode);
  }
  assert.deepEqual(START_FAILURE_WORDS, {
    createDeadline: "the provider didn't have it ready in time",
    podExited: "it stopped on its own before it was ready",
    providerRefused: "the provider couldn't start this GPU",
    setupFailed: "its setup couldn't be completed",
  });
  // the two newer reasons read the same way, and the charge sentence covers the wait to start too
  const refused = machine({ state: "failed", startFailure: "providerRefused", spent, startedAt: null });
  const setup = machine({ state: "failed", startFailure: "setupFailed", spent, startedAt: null });
  assert.equal(startFailureText(refused, "resold"), "The machine didn't start: the provider couldn't start this GPU. This machine was charged $0.01 while it was starting, and nothing after that. You can start a new one.");
  assert.equal(startFailureText(setup, "resold"), "The machine didn't start: its setup couldn't be completed. This machine was charged $0.01 while it was starting, and nothing after that. You can start a new one.");
  // (setupFailed covers a machine control never saw running, so its words don't say it started)
  assert.equal(machineStateLabel(setup), "Didn't start");
  assert.equal(machineStateLabel(refused), "Didn't start");
  assert.deepEqual([machineActions(deadline).stop, machineActions(deadline).delete, machineActions(deadline).restart], [false, true, false]);
  assert.deepEqual([machineActions(lost).stop, machineActions(lost).delete], [true, true], "a machine that failed later may still need stopping");
});

test("a refused start in plain words, by its code alone", () => {
  assert.equal(startRefusalText("priceCap", COURSE), "The price is now higher than the one you saw, or above the course's limit. Check the price and try again.");
  assert.equal(startRefusalText("allocationTooLow", COURSE), "Your allocation doesn't have enough left for this GPU's shortest run. Try a cheaper one, or ask an instructor for more.");
  assert.equal(startRefusalText("budgetExhausted", COURSE), "Your allocation is used up. Ask an instructor for more.");
  assert.equal(startRefusalText("invalidState", COURSE), "It can't start right now, perhaps while a restore of your workspace finishes. Try again in a moment.");
  assert.equal(startRefusalText("conflict", COURSE), "Several starts happened at once. Try again.");
  for (const code of ["projectNotStarted", "projectEnded", "noCapacity", "policy", "concurrencyCap"] as const) assert.equal(startRefusalText(code, COURSE), refusalText(code, COURSE), code);
  for (const code of ["credentialUnusable", "badRequest", "notFound", "internal", "unauthenticated", "forbidden"] as const) assert.equal(startRefusalText(code, COURSE), null, code);
});

test("how long the allocation lasts at an all-in price: whole hours from 10, tenths below, and less than an hour", () => {
  assert.equal(hoursOnAllocation(25_000_000, 624_000, "resold"), "Your allocation buys about 40 h at this price.");
  assert.equal(hoursOnAllocation(25_334_400, 624_000, "resold"), "Your allocation buys about 40 h at this price.", "40.6 h: rounded down, never promised");
  assert.equal(hoursOnAllocation(6_240_000, 624_000, "resold"), "Your allocation buys about 10 h at this price.");
  assert.equal(hoursOnAllocation(6_239_999, 624_000, "resold"), "Your allocation buys about 9.9 h at this price.");
  assert.equal(hoursOnAllocation(3_000_000, 624_000, "resold"), "Your allocation buys about 4.8 h at this price.");
  assert.equal(hoursOnAllocation(624_000, 624_000, "resold"), "Your allocation buys about 1.0 h at this price.");
  assert.equal(hoursOnAllocation(623_999, 624_000, "resold"), "Your allocation buys less than an hour at this price.");
  assert.equal(hoursOnAllocation(3_000_000, 624_000, "byok"), "Your allocation covers about 4.8 h of metered use at this price.");
  for (const [r, p] of [[0, 624_000], [-1, 624_000], [1_000_000, 0], [1_000_000, -5], [Number.NaN, 1], [1, Number.NaN]] as const) {
    assert.equal(hoursOnAllocation(r, p, "resold"), null, `${r} at ${p}`);
  }
});

test("G13r: the start stage labels the card, and a machine isn't ready while its home restores or awaits the device", () => {
  const on = (m: Machine) => Object.entries(machineActions(m)).filter(([, v]) => v).map(([k]) => k);
  const starting = machine({ state: "starting", terminalAvailable: false, jupyterAvailable: false });
  assert.equal(machineStateLabel({ ...starting, startStage: "provisioning" }), "Finding a GPU…");
  assert.equal(machineStateLabel({ ...starting, startStage: "booting" }), "Starting up…");
  assert.equal(machineStateLabel({ ...starting, startStage: null }), "Starting");
  // (the restore runs after enroll, so the machine is usually running: the stage still says it isn't ready)
  const restoring = machine({ startStage: "restoring", restorePercent: 42, save: { ...machine().save, state: "restoring", progress: { bytesDone: 42, bytesTotal: 100 } } });
  const waiting = machine({ startStage: "awaiting_key", save: { ...machine().save, state: "awaiting_key" } });
  assert.equal(machineStateLabel(restoring), "Restoring your files…");
  assert.equal(machineStateLabel(waiting), "Waiting for your device");
  // no Save now (it would save a partial home over the last snapshot): Stop only
  assert.deepEqual(on(restoring), ["stop"]);
  assert.deepEqual(on(waiting), ["stop"]);
  // a restore's progress is never shown as a save's
  assert.equal(savePercent(restoring), null);
  assert.deepEqual(restoreView(restoring), { text: "Restoring your files… 42%", percent: 42, warn: false });
  assert.deepEqual(restoreView({ ...restoring, restorePercent: null }), { text: "Restoring your files…", percent: null, warn: false });
  assert.deepEqual(restoreView({ ...restoring, restorePercent: 140 }), { text: "Restoring your files… 100%", percent: 100, warn: false });
  assert.deepEqual(restoreView({ ...restoring, restorePercent: 7.9 }), { text: "Restoring your files… 7%", percent: 7, warn: false });
  assert.deepEqual(restoreView(waiting), { text: "Waiting for your device to unlock your files…", percent: null, warn: false });
  assert.equal(restoreView(machine()), null);
  assert.equal(restoreView(starting), null);
});

test("G13r: a failed restore says the files couldn't be restored and the machine isn't ready; Stop only", () => {
  const on = (m: Machine) => Object.entries(machineActions(m)).filter(([, v]) => v).map(([k]) => k);
  const failed = machine({ save: { ...machine().save, state: "failed", error: "restoring", progress: { bytesDone: 5, bytesTotal: 100 } } });
  assert.equal(machineStateLabel(failed), "Not ready");
  assert.deepEqual(on(failed), ["stop"]);
  assert.equal(savePercent(failed), null);
  const v = restoreView(failed);
  assert.equal(v?.warn, true);
  assert.match(v?.text ?? "", /couldn't be restored.*isn't ready/);
  // (another failed save is not a failed restore: Save now stays, to retry it)
  const other = machine({ save: { ...machine().save, state: "failed", error: "upload failed" } });
  assert.equal(restoreView(other), null);
  assert.deepEqual(on(other), ["save", "stop"]);
  assert.equal(machineStateLabel(other), "Running");
  // (once stopped, the card no longer claims a restore)
  assert.equal(restoreView({ ...failed, state: "stopped" }), null);
});

test("G13r (cx3 on #304): a new incarnation that is starting never shows the previous incarnation's restore failure", () => {
  const stale = { ...machine().save, state: "failed" as const, error: "restoring" };
  // (the server's response for incarnation 2: starting, finding a GPU, with the old save status still attached)
  const starting = machine({ state: "starting", startStage: "provisioning", incarnation: 2, terminalAvailable: false, jupyterAvailable: false, save: stale });
  assert.equal(restoreView(starting), null);
  assert.equal(machineStateLabel(starting), "Finding a GPU…");
  assert.equal(restoreView({ ...starting, startStage: null }), null);
  // (running and restoring again: the new restore shows, not the old failure)
  assert.equal(restoreView({ ...starting, state: "running", startStage: "restoring", restorePercent: 10 })?.warn, false);
});

test("pairingView: the host's code while it waits for the member's approval; nothing once paired", () => {
  const t = Date.parse("2027-02-01T09:02:00.000Z");
  const pairing = { code: "K7QX-2M4P", expiresAt: "2027-02-01T09:11:30.000Z", hostFingerprint: "qo3o-oxd5-6oho-e3ak-ocue", attestation: null };
  assert.equal(pairingView(machine(), t), null, "no code served");
  assert.equal(pairingView(machine({ pairing, paired: true }), t), null, "paired: the code is done");
  assert.deepEqual(pairingView(machine({ pairing }), t), { code: "K7QX-2M4P", fingerprint: "qo3o-oxd5-6oho-e3ak-ocue", expired: false, expires: "Expires in 9 min." });
  assert.equal(pairingView(machine({ pairing }), Date.parse("2027-02-01T09:11:00.000Z"))?.expires, "Expires in 30 s.");
  const late = pairingView(machine({ pairing }), Date.parse("2027-02-01T09:11:30.000Z"));
  assert.equal(late?.expired, true);
  assert.equal(late?.expires, PAIRING_EXPIRED_TEXT);
  // (Codex r1 on #856: not expired until its time is reached, to the millisecond)
  const close = pairingView(machine({ pairing }), Date.parse("2027-02-01T09:11:29.001Z"));
  assert.deepEqual([close?.expired, close?.expires], [false, "Expires in 1 s."]);
  // (Codex r1 on #856: control stops serving the code at its expiry; the card's last one is then shown expired)
  const gone = pairingView(machine(), t, pairing);
  assert.deepEqual([gone?.code, gone?.expired, gone?.expires], ["K7QX-2M4P", true, PAIRING_EXPIRED_TEXT], "served no more, unapproved: expired");
  assert.equal(pairingView(machine({ paired: true }), t, pairing), null, "approved meanwhile: nothing");
  for (const state of ["saving", "stopping", "stopped", "starting"] as const) assert.equal(pairingView(machine({ state }), t, pairing), null, state);
});

test("the Sagebrush links: the hosts page once paired and running; none without a configured origin", () => {
  const o = "https://dev.sagebrush.space";
  const hosts = { hosts: "https://dev.sagebrush.space/agents/fleet/#hosts" };
  assert.deepEqual(sagebrushLinks(machine({ paired: true }), o), hosts, "no host id: the list of hosts");
  // (the simulation's card: Open notebook and Terminal, straight to this host by its fingerprint, as the card shows it)
  for (const id of ["qo3o-oxd5-6oho-e3ak-ocue", "QO3O-OXD5-6OHO-E3AK-OCUE"])
    assert.deepEqual(sagebrushLinks(machine({ paired: true, hostId: id }), o), { notebook: `https://dev.sagebrush.space/?host=${id}`, terminal: `https://dev.sagebrush.space/agents/fleet/#terminal/${id}` }, id);
  // (the host's own text, passed through by control: only the 5x4 form is linked to, anything else is the list)
  for (const id of ["qo3o-oxd5#x", "qo3o-oxd5-6oho-e3ak-ocu", "qo3o-oxd5-6oho-e3ak", "qo3o-oxd5-6oho-e3ak-ocue-abcd", "qo3o-oxd1-6oho-e3ak-ocue", "a&b=c", "qo3o-oxd5/../x", "SHA256:abc", "", "qo3o-oxd5-6oho-e3ak-ocue-", " qo3o-oxd5-6oho-e3ak-ocue"])
    assert.deepEqual(sagebrushLinks(machine({ paired: true, hostId: id }), o), hosts, JSON.stringify(id));
  assert.equal(sagebrushLinks(machine({ paired: true, hostId: "qo3o-oxd5-6oho-e3ak-ocue", state: "saving" }), o), null, "not while it saves");
  // (Codex r1 on #885: the direct actions only once the home is ready; until then, the hosts list)
  for (const startStage of ["restoring", "installing", "awaiting_key"] as const)
    assert.deepEqual(sagebrushLinks(machine({ paired: true, hostId: "qo3o-oxd5-6oho-e3ak-ocue", startStage }), o), hosts, startStage);
  assert.equal(sagebrushLinks(machine({ paired: false }), o), null, "not paired yet");
  for (const state of ["starting", "saving", "stopping", "stopped", "failed"] as const) assert.equal(sagebrushLinks(machine({ paired: true, state }), o), null, state);
  assert.equal(sagebrushLinks(machine({ paired: true }), ""), null, "no Sagebrush origin configured");
  assert.equal(keysPairUrl("https://keys-dev.sagebrush.space"), "https://keys-dev.sagebrush.space/fleet/", "the code is typed on the keys page");
  assert.equal(keysPairUrl(""), null);
  // (the build's default in tests and the mock: a reserved name that never resolves)
  assert.equal(keysPairUrl(), "https://keys.invalid/fleet/");
});

test("the simulation's words (Dec 12): a host waiting for approval is the start's last stage, 'Waiting for you'; a save says its bytes", () => {
  const pairing = { code: "K7QX-2M4P", expiresAt: "2027-02-01T09:11:30.000Z", hostFingerprint: "qo3o-oxd5-6oho-e3ak-ocue", attestation: null };
  assert.equal(machineStateLabel(machine({ pairing })), "Waiting for you");
  assert.equal(machineStateLabel(machine({ pairing, paired: true })), "Running", "approved");
  assert.equal(machineStateLabel(machine()), "Running", "no code served (the default, or not the member's)");
  const saving = machine({ save: { ...machine().save, state: "saving", progress: { bytesDone: 1_500_000, bytesTotal: 3_000_000 } } });
  assert.equal(saveBytesText(saving), `${formatBytes(1_500_000)} of ${formatBytes(3_000_000)} uploaded (only what changed)`);
  // (the pinned agent reports bytes before it knows the total: Codex r1 on #885)
  assert.equal(saveBytesText({ ...saving, save: { ...saving.save, progress: { bytesDone: 5_242_880, bytesTotal: null } } }), `${formatBytes(5_242_880)} uploaded (only what changed)`, "no total yet: the bytes so far");
  assert.equal(saveBytesText({ ...saving, save: { ...saving.save, progress: null } }), null, "no progress yet");
  assert.equal(saveBytesText({ ...saving, save: { ...saving.save, progress: { bytesDone: 9_000_000, bytesTotal: 3_000_000 } } }), `${formatBytes(3_000_000)} of ${formatBytes(3_000_000)} uploaded (only what changed)`, "never past the total");
  assert.equal(saveBytesText(machine()), null, "not saving");
});
