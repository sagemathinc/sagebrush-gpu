// What the screens show and allow, as pure functions of API objects, so the decisions
// are tested without a DOM. Components only lay these out.

import type { BillingMode, ErrorCode, Machine, MachinePairing, Micros, ProjectLabels, ProviderId, ProviderPause, QuoteRefusal, SpendMeter, StartFailure, StopReason } from "@sbgpu/api";
import { withArticle } from "./labels.ts";
import { computeMeter, formatDuration, type MeterBand } from "./meter.ts";
import { formatPriceSplit, formatRate, formatUsd } from "./money.ts";
import { PROVIDER_NAMES } from "./providers.ts";
import { KEYS_ORIGIN, SAGEBRUSH_ORIGIN } from "./config.ts";

export function machineStateLabel(m: Machine): string {
  // (a start that isn't ready yet says where it is, whatever the machine state: the restore runs while it's running)
  if (m.state === "starting" || m.state === "running") {
    const stage = START_STAGE_LABELS[m.startStage ?? "none"];
    if (stage) return stage;
  }
  if (restoreFailed(m)) return "Not ready";
  switch (m.state) {
    case "starting":
      return "Starting";
    case "running":
      // (its host waits for the member to approve it in Sagebrush Keys: the start's last stage, as the simulation shows it)
      if (!m.paired && m.pairing != null) return "Waiting for you";
      return m.save.state === "saving" ? "Running, saving" : "Running";
    case "saving":
      return "Saving, then stopping";
    case "stopping":
      return "Stopping";
    case "stopped":
      return "Stopped";
    case "failed":
      return m.startFailure ? "Didn't start" : "Failed";
    case "deleted":
      return "Deleted";
  }
}

const START_STAGE_LABELS: { readonly [K in NonNullable<Machine["startStage"]> | "none"]: string | null } = {
  provisioning: "Finding a GPU…",
  booting: "Starting up…",
  // (the agent host installing at boot, alongside the restore: 0049, Codex 8 on #300)
  installing: "Installing…",
  awaiting_key: "Waiting for your device",
  restoring: "Restoring your files…",
  none: null,
};

/** The member's home is being brought back (or waits for their device to unlock it): the machine isn't ready. */
export function restoreInProgress(m: Machine): boolean {
  return m.startStage === "awaiting_key" || m.startStage === "restoring";
}

/** The restore at start failed (save.state failed, error "restoring"): the machine never became ready. */
export function restoreFailed(m: Machine): boolean {
  // (running only, and not while a start stage is set: the restore runs after enroll, so a starting machine, or a
  //  new incarnation still finding a GPU, can only be showing the previous incarnation's failure (cx3 on #304))
  return m.save.state === "failed" && m.save.error === "restoring" && m.state === "running" && m.startStage == null;
}

/**
 * The card's line about bringing the member's files back, or null when there's nothing to say: waiting for the
 * device, restoring (with a whole percent when the total is known), or the restore failed.
 */
export function restoreView(m: Machine): { text: string; percent: number | null; warn: boolean } | null {
  if (restoreFailed(m)) {
    return { text: "Your files couldn't be restored, so this machine isn't ready. Stop it and start again; your saved files are kept.", percent: null, warn: true };
  }
  if (m.startStage === "awaiting_key") return { text: "Waiting for your device to unlock your files…", percent: null, warn: false };
  if (m.startStage === "restoring") {
    const p = m.restorePercent;
    const percent = p == null || !Number.isFinite(p) ? null : Math.max(0, Math.min(100, Math.floor(p)));
    return { text: percent == null ? "Restoring your files…" : `Restoring your files… ${percent}%`, percent, warn: false };
  }
  return null;
}

/** Why a machine never started, in plain words. */
export const START_FAILURE_WORDS: { readonly [K in StartFailure]: string } = {
  createDeadline: "the provider didn't have it ready in time",
  podExited: "it stopped on its own before it was ready",
  providerRefused: "the provider couldn't start this GPU",
  setupFailed: "its setup couldn't be completed",
};

/**
 * What the card says about a start that never came up; null for any other machine. Resold: what
 * we charged for this machine. byok: its metered use only (the provider bills the organization).
 */
export function startFailureText(m: Machine, mode: BillingMode): string | null {
  if (m.startFailure == null) return null;
  const why = `The machine didn't start: ${START_FAILURE_WORDS[m.startFailure]}.`;
  const cost =
    mode === "byok"
      ? `Metered use while starting: ${formatUsd(m.spent.total)}. No further use is being metered for this machine. Your provider bills your organization separately.`
      : `This machine was charged ${formatUsd(m.spent.total)} while it was starting, and nothing after that.`;
  return `${why} ${cost} You can start a new one.`;
}

export function stopReasonText(reason: StopReason, labels: ProjectLabels): string {
  switch (reason) {
    case "user":
      return "You stopped it.";
    case "idle":
      return "Stopped after being idle.";
    case "maxSession":
      return "Stopped at the maximum session length.";
    case "budget":
      return "Stopped because the allocation was nearly used up.";
    case "watchdog":
      return "Stopped by the service's safety check.";
    case "provider":
      return "The provider stopped or lost the machine.";
    case "manager":
      return `Stopped by ${withArticle(labels.manager)}.`;
    case "projectEnded":
      return `Stopped because the ${labels.project} ended.`;
  }
}

/** Why a quote can't start; a "credentialUnusable" refusal names its provider when the quote does. */
export function refusalText(reason: QuoteRefusal, labels: ProjectLabels, provider?: ProviderId): string {
  switch (reason) {
    case "allocationTooLow":
      return "Not enough allocation left to start.";
    case "priceCap":
      return `Over the ${labels.project}'s price limit.`;
    case "credentialUnusable":
      return provider
        ? `Launches on ${PROVIDER_NAMES[provider]} are paused: the organization's key for it isn't working.`
        : "Launches are paused: the organization's provider key isn't working.";
    case "noCapacity":
      return "No capacity right now. Try another type or try again soon.";
    case "policy":
      return `Not allowed in this ${labels.project}.`;
    case "projectEnded":
      return `The ${labels.project} has ended.`;
    case "projectNotStarted":
      return `The ${labels.project} hasn't started yet.`;
    case "concurrencyCap":
      return "Too many machines running. Stop one first.";
  }
}

/**
 * A refused start in plain words, chosen by the error's code alone (the server's own words may
 * change): what happened and what the student can do. Null when the code has nothing better to say
 * than the server's message (and for credentialUnusable, which has its own words, pausedStartText).
 */
export function startRefusalText(code: ErrorCode, labels: ProjectLabels): string | null {
  switch (code) {
    case "priceCap":
      return `The price is now higher than the one you saw, or above the ${labels.project}'s limit. Check the price and try again.`;
    case "allocationTooLow":
      return `Your allocation doesn't have enough left for this GPU's shortest run. Try a cheaper one, or ask ${withArticle(labels.manager)} for more.`;
    case "budgetExhausted":
      return `Your allocation is used up. Ask ${withArticle(labels.manager)} for more.`;
    case "projectNotStarted":
    case "projectEnded":
    case "noCapacity":
    case "policy":
    case "concurrencyCap":
      return refusalText(code, labels);
    case "invalidState":
      return "It can't start right now, perhaps while a restore of your workspace finishes. Try again in a moment.";
    case "conflict":
      return "Several starts happened at once. Try again.";
    default:
      return null;
  }
}

/**
 * About how long the remaining allocation lasts at an offer's all-in price, for the row before
 * Start: whole hours from 10 up, tenths below, and "less than an hour" under one. Null when
 * there's nothing to say (no price, or nothing left).
 */
export function hoursOnAllocation(remaining: Micros, pricePerHour: Micros, mode: BillingMode): string | null {
  if (!(pricePerHour > 0) || !(remaining > 0)) return null;
  const hours = remaining / pricePerHour;
  const amount = hours < 1 ? "less than an hour" : hours < 10 ? `about ${(Math.floor(hours * 10) / 10).toFixed(1)} h` : `about ${Math.floor(hours)} h`;
  return mode === "byok" ? `Your allocation covers ${amount} of metered use at this price.` : `Your allocation buys ${amount} at this price.`;
}

/** A refused start or restart for a paused provider: its name, or the API's own words without one. */
export function pausedStartText(provider: ProviderId | undefined, apiMessage: string): string {
  return provider ? `Launches on ${PROVIDER_NAMES[provider]} are paused for this organization until its key works again.` : apiMessage;
}

const PAUSE_REASON_WORDS: Readonly<Record<NonNullable<ProviderPause["detail"]>["status"], string>> = Object.freeze({
  rejected: "was refused by the provider",
  revoked: "was revoked at the provider",
  error: "couldn't be checked",
});

/**
 * A paused provider's banner. Everyone sees that launches are paused, and since when; the
 * reason (the key's status and last check) only when `showReason` (manager and above) AND the
 * server sent it. The server already leaves it out for everyone else; the screen doesn't rely
 * on that.
 */
export function pauseView(pause: ProviderPause, showReason: boolean, nowMs: number): { headline: string; since: string; reason: string | null } {
  const name = PROVIDER_NAMES[pause.provider];
  const detail = showReason ? pause.detail : undefined;
  return {
    headline: `Launches on ${name} are paused for this organization. Machines already running keep running.`,
    since: `Paused ${ago(pause.since, nowMs)}.`,
    reason: detail
      ? `The organization's ${name} key ${PAUSE_REASON_WORDS[detail.status]}; ${detail.lastCheckedAt ? `last checked ${ago(detail.lastCheckedAt, nowMs)}` : "not checked since"}.`
      : null,
  };
}

export interface MachineActions {
  save: boolean;
  stop: boolean;
  restart: boolean;
  delete: boolean;
}

/** Which buttons a machine shows. The server still decides; these avoid offering what it would refuse. */
/** A running machine whose home is ready: not installing, restoring, awaiting the device, or after a failed restore. */
export function machineReady(m: Machine): boolean {
  return m.state === "running" && !restoreInProgress(m) && !restoreFailed(m) && m.startStage !== "installing";
}

export function machineActions(m: Machine): MachineActions {
  const running = m.state === "running";
  // (a final save held after it failed or ran past its deadline takes a retry: "Save now" while it's kept, whatever the last heartbeat
  // said of the save that failed (a repeat is answered, never queued twice))
  const held = m.state === "saving" && m.saveHeldUntil != null;
  // (not ready while the host installs, the home is restoring, awaits the device, or its restore failed: no Save now, which would
  // save a partial home over the member's last good snapshot)
  const ready = machineReady(m);
  return {
    save: (ready && m.save.state !== "saving") || held,
    // (a start that never came up has already been ended: nothing to stop)
    stop: m.state === "starting" || running || (m.state === "failed" && m.startFailure == null),
    restart: m.state === "stopped",
    delete: m.state === "stopped" || m.state === "failed",
  };
}

/** Whole percent of a save, 0..100; null when no save is in progress or its total isn't known yet. */
/** A save's bytes as the simulation says them: "1.2 GB of 3.4 GB uploaded (only what changed)"; null without totals. */
export function saveBytesText(m: Machine): string | null {
  const p = m.save.progress;
  if (m.save.state !== "saving" || p == null) return null;
  // (the agent reports the bytes uploaded before it knows the total: Codex r1 on #885)
  if (p.bytesTotal == null) return `${formatBytes(p.bytesDone)} uploaded (only what changed)`;
  return `${formatBytes(Math.min(p.bytesDone, p.bytesTotal))} of ${formatBytes(p.bytesTotal)} uploaded (only what changed)`;
}

export function savePercent(m: Machine): number | null {
  const p = m.save.progress;
  // (a restore's progress isn't a save's: Codex 5 on #252)
  if (m.save.state !== "saving" || p == null || p.bytesTotal == null) return null;
  if (p.bytesTotal <= 0) return 100;
  return Math.max(0, Math.min(100, Math.floor((p.bytesDone * 100) / p.bytesTotal)));
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

/** 1024-based, one decimal from KB up: "512 B", "1.5 GB". */
export function formatBytes(bytes: number): string {
  if (!(bytes >= 0)) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

export interface MeterView {
  band: MeterBand;
  /** Width of the used part of the bar, whole percent 0..100. */
  usedPercent: number;
  used: string;
  remaining: string;
  allocation: string;
  /** Held back for the final save of running machines, or null when nothing is held. */
  reserved: string | null;
  /** "provider $0.48/h + service $0.14/h = $0.62/h", or null when nothing is running. */
  rate: string | null;
  /** "about 3 h 20 min left at $0.62/h", or null when nothing is running. */
  timeLeft: string | null;
  storage: string;
  /** How full the storage is: "near" from 90% of the quota, "full" at or over it. */
  storageLevel: StorageLevel;
}

export type StorageLevel = "ok" | "near" | "full";

/** From this fraction of the quota, storage is "near" full. */
export const STORAGE_NEAR_FRACTION = 0.9;

/** At or over the quota is "full" (so is a quota of 0: there is no room); from 90% of it, "near". */
export function storageLevel(usedBytes: number, quotaBytes: number): StorageLevel {
  if (!(quotaBytes > 0) || usedBytes >= quotaBytes) return "full";
  return usedBytes >= STORAGE_NEAR_FRACTION * quotaBytes ? "near" : "ok";
}

/** What the member's meter says about it; null while there is room. */
export function storageWarning(level: StorageLevel, labels: ProjectLabels): string | null {
  if (level === "near") return `Storage is nearly full. Delete files you don't need, or ask ${withArticle(labels.manager)} to raise the limit.`;
  if (level === "full") return `Storage is full: your workspace can't grow until you delete files or ${withArticle(labels.manager)} raises the limit.`;
  return null;
}

export function meterView(meter: SpendMeter, mode: BillingMode = "resold"): MeterView {
  const m = computeMeter({
    allocation: meter.amount,
    spent: meter.spent.total,
    reserved: meter.reserved,
    ratePerHour: meter.currentRatePerHour.total,
  });
  const rate = meter.currentRatePerHour;
  const running = rate.total > 0;
  return {
    band: m.band,
    usedPercent: Math.round((1 - m.fractionLeft) * 100),
    used: formatUsd(meter.spent.total),
    remaining: formatUsd(m.remaining),
    allocation: formatUsd(meter.amount),
    reserved: meter.reserved > 0 ? formatUsd(meter.reserved) : null,
    rate: running ? formatPriceSplit(rate.providerCost, rate.margin, mode) : null,
    timeLeft: running && m.secondsLeft != null ? `about ${formatDuration(m.secondsLeft)} left at ${formatRate(rate.total)}` : null,
    storage: `${formatBytes(meter.storage.usedBytes)} of ${formatBytes(meter.storage.quotaBytes)}`,
    storageLevel: storageLevel(meter.storage.usedBytes, meter.storage.quotaBytes),
  };
}

/** "3 min ago", "just now", "2 h ago": for the meter's asOf and last-saved times. */
export function ago(iso: string, nowMs: number): string {
  const seconds = Math.floor((nowMs - Date.parse(iso)) / 1000);
  if (!(seconds >= 60)) return "just now";
  return `${formatDuration(seconds)} ago`;
}

// ---------------------------------------------------------------- the machine as a Sagebrush host

/**
 * The host's pairing code while it waits for the member to approve it in Sagebrush (the Dec 12 path: the member types
 * the code there). Null once paired, or when there's no code to speak of (another member's machine, or past the
 * incarnation). `last` is the code the card saw before for this run of the machine: control stops serving a code once
 * it expires, and the card then says it expired instead of dropping it unsaid.
 */
export function pairingView(m: Machine, nowMs: number, last: MachinePairing | null = null): { code: string; fingerprint: string; expires: string; expired: boolean } | null {
  if (m.paired) return null;
  const p = m.pairing ?? (m.state === "running" ? last : null);
  if (p == null) return null;
  const leftMs = Date.parse(p.expiresAt) - nowMs;
  // (expired only once its time is reached, or once control no longer serves it)
  const expired = m.pairing == null || !(leftMs > 0);
  const left = Math.ceil(leftMs / 1000);
  return {
    code: p.code,
    fingerprint: p.hostFingerprint,
    expired,
    expires: expired ? PAIRING_EXPIRED_TEXT : `Expires in ${left >= 60 ? formatDuration(left) : `${left} s`}.`,
  };
}

export const PAIRING_EXPIRED_TEXT = "This code has expired. If no new code appears here, stop the machine and start it again.";

/** A host id as Sagebrush's fleet pages name a host in a link: its key fingerprint, five groups of four base32
 *  characters joined by dashes. Control passes the host's own text through, so anything else isn't linked to. */
export const HOST_ID_PATTERN = /^[A-Za-z2-7]{4}(?:-[A-Za-z2-7]{4}){4}$/;

/**
 * Where the member opens this machine in Sagebrush, as the simulation's card does: once it's paired and running,
 * "Open notebook" (Sagebrush's notebook running on this host) and "Terminal" (a shell on it), each straight to this host
 * by its fingerprint. While control doesn't name the host (or names it in another form), the list of the member's hosts
 * instead. Null before that, or without a configured Sagebrush origin. The fingerprint is only a lookup hint there:
 * the site opens only a host whose verified certificate has it.
 */
export function sagebrushLinks(m: Machine, origin: string = SAGEBRUSH_ORIGIN): { notebook: string; terminal: string } | { hosts: string } | null {
  if (origin === "" || !m.paired || m.state !== "running") return null;
  // (the direct actions only once the home is ready: not while it installs or restores, Codex r1 on #885)
  if (m.hostId != null && HOST_ID_PATTERN.test(m.hostId) && machineReady(m)) {
    const fp = encodeURIComponent(m.hostId);
    return { notebook: `${origin}/?host=${fp}`, terminal: `${origin}/agents/fleet/#terminal/${fp}` };
  }
  return { hosts: `${origin}/agents/fleet/#hosts` };
}

/** The Sagebrush keys page, where the member types the pairing code and approves the machine (never with the code in
 *  the URL: an unattested prefilled code is refused there by design); null without a configured origin. */
export function keysPairUrl(origin: string = KEYS_ORIGIN): string | null {
  return origin === "" ? null : `${origin}/fleet/`;
}
