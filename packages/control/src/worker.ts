// The control Worker: one fetch handler for the app's origin (the API, the machine relay's
// routes and the UI's static assets) and one scheduled handler (a fixed list of jobs).
// This file has no Worker-only imports, so Node's tests load it too; entry.ts adds the
// relay's Durable Object class for the deployed Worker.
//
// Every response it makes carries the security headers: the API's own, and
// withSecurityHeaders on the relay's refusals and on every static asset (the deploy config
// runs this Worker before the assets, so none is served around it). A WebSocket upgrade
// (101) is passed on as is. Nothing here logs a URL (a sign-in callback's carries a
// one-time code).

import { recordingAlert } from "./staff-alerts.ts";
import { BOOT_TOKEN_ENV, renderBootCommand } from "@sbgpu/machine";
import { relayRoute, type RelayRouteEnv } from "@sbgpu/machine/relay/routes";
import { RUNPOD_CONTAINER_PORTS, RunPodAdapter } from "@sbgpu/providers";
import type { PlacementDeps } from "./placement.ts";
import { configFromEnv, createApp, withSecurityHeaders, type AppConfig, type ContainerLaunchConfig } from "./app.ts";
import { credentialSecretsOf, runContainerWatchdog, type ContainerDeps, type ContainerExpect, type ContainerProvider } from "./container.ts";
import { r2Config, r2Storage } from "./r2.ts";
import { HARNESS_PATH, harnessSignIn } from "./harness.ts";
import { runContainerSweep } from "./sweep.ts";
import { providerCredentialCheck } from "./provider-check.ts";
import { d1Db, type D1Like, type Db } from "./db.ts";
import { json } from "./http.ts";
import { AFTER_CLEANUP_JOBS, SCHEDULED_JOBS, type ScheduledJob } from "./jobs.ts";
import { loadAgentPublicKeys, loadAgentSigner, parsePins, type AgentSigner, type PairSigner } from "./signer.ts";
import { AlertThrottle, STRIPE_WEBHOOK_PATH, handleStripeWebhook, stripeFromEnv, type StripeEnv } from "./stripe-route.ts";
import { reconcilePendingTopups } from "./stripe-reconcile.ts";
import { errorBody, isServiceOrigin, type ErrorCode } from "@sbgpu/api";

export interface WorkerEnv extends RelayRouteEnv, StripeEnv {
  /** The DEV rehearsal harness (harness.ts): on only with DEV's origin and installation, and its secret (a Worker secret). */
  SBGPU_HARNESS?: unknown;
  HARNESS_SECRET?: unknown;
  DB: D1Like;
  /** The UI's static assets (the deploy config's assets binding). */
  ASSETS: { fetch(req: Request): Promise<Response> };
  APP_ORIGIN?: unknown;
  MACHINE_DOMAIN?: unknown;
  /** The agent-token signer: an Ed25519 private JWK (a secret), its kid, and the pinned public keys by kid. */
  AGENT_SIGNING_JWK?: unknown;
  AGENT_SIGNING_KID?: unknown;
  AGENT_PUBLIC_KEYS?: unknown;
  /** The relay's pinned public keys (the agent signing key's, kept while tokens it signed may still be live). */
  RELAY_TOKEN_KEYS?: unknown;
  /** The pair-attestation key (P1'): its private JWK, its kid, and its public pins, as the agent signer's three. */
  PAIR_ATTESTATION_JWK?: unknown;
  PAIR_ATTESTATION_KID?: unknown;
  PAIR_ATTESTATION_PUBLIC_KEYS?: unknown;
  /** The verifier the attestations are for (their `aud`): the fleet service's exact https origin for this tier, a var. */
  PAIR_ATTESTATION_AUD?: unknown;
  /** Container launches: "on" or "off" (the default), and the release they pin (see configFromEnv). */
  SBGPU_CONTAINER_LAUNCH?: unknown;
  SBGPU_INSTALLATION?: unknown;
  /** Our RunPod API key (a secret): only ever given to the RunPod adapter, never logged, returned or put in a pod. */
  RUNPOD_API_KEY?: unknown;
  /** The storage data plane's R2: the account, the bucket, and a bucket-scoped parent token (r2.ts; the secret is a Worker secret). */
  R2_ACCOUNT_ID?: unknown;
  R2_BUCKET?: unknown;
  R2_PARENT_ACCESS_KEY_ID?: unknown;
  R2_PARENT_SECRET_ACCESS_KEY?: unknown;
}

/**
 * Container mode's dependencies, or why there are none: off (the flag), or on but unusable
 * (no installation slug, or no RunPod key; launches then aren't started). The adapter holds our
 * key and is built per request or run; the pods must show the release's image and the launcher
 * rendered for this origin.
 */
/**
 * The container watchdog's dependencies for cleanup, whatever the flag says: launches made while
 * container launch was on must still end, and their accruals close, after it is switched off.
 * It needs this deployment's installation slug (name recovery) and our key; the pods' expected
 * release is the configured one when there is one (the watchdog itself never checks it).
 */
export function cleanupDeps(config: AppConfig, apiKey: unknown, f: typeof fetch): { deps: ContainerDeps } | { unusable: string } {
  return cleanupDepsFrom(config, runpodProvider(apiKey, f));
}

/** cleanupDeps over any provider source (the deployed Worker's is RunPod with our key; see WorkerOptions.provider). */
export function cleanupDepsFrom(config: AppConfig, provider: ProviderSource, expect: ExpectSource = releaseExpect, orgProvider?: OrgProviderSource): { deps: ContainerDeps } | { unusable: string } {
  if (config.installation === null) return { unusable: "SBGPU_INSTALLATION is unset" };
  // (the source is asked once: the launch deps, when usable, are built on this same provider)
  const p = provider();
  if ("unusable" in p) return p;
  const on = launchDeps(config, p.provider, expect, orgProvider);
  if (on !== null && "deps" in on) return on;
  return { deps: { provider: p.provider, expect: { image: "", launcher: [], bootEnv: BOOT_TOKEN_ENV }, ...(orgProvider ? { orgProvider } : {}) } };
}

/** A container launch the container watchdog still has to act on: due, so not final (the due index). */
export const CONTAINER_PENDING_SELECT = `SELECT 1 AS one FROM launches WHERE next_ms IS NOT NULL AND mode = 'container' LIMIT 1`;

export function containerDeps(config: AppConfig, apiKey: unknown, f: typeof fetch): { deps: ContainerDeps } | { off: true } | { unusable: string } {
  return containerDepsFrom(config, runpodProvider(apiKey, f));
}

/** Where container mode's provider comes from: a provider, or why there is none. */
export type ProviderSource = () => { provider: ContainerProvider } | { unusable: string };
/** What a container launch's pod must show, for this config (the deployed Worker's renders the release's boot command for its origin). */
export type ExpectSource = (config: AppConfig, c: ContainerLaunchConfig) => ContainerExpect | { unusable: string };

/** The deployed Worker's provider: RunPod, with our key. */
export function runpodProvider(apiKey: unknown, f: typeof fetch): ProviderSource {
  return () => {
    if (typeof apiKey !== "string" || apiKey === "") return { unusable: "RUNPOD_API_KEY is unset" };
    return { provider: new RunPodAdapter({ apiKey, fetch: (input, init) => f(input, init) }) };
  };
}

/** The deployed Worker's expectation: the release's image, and its boot command rendered for the app's origin. */
export const releaseExpect: ExpectSource = (config, c) => {
  const boot = renderBootCommand({ agentUrl: c.agentUrl, agentSha256: c.agentSha256, controlUrl: config.appOrigin, mode: "container" });
  if (!("argv" in boot)) return { unusable: "the launcher has no argv" };
  return { image: c.image, launcher: boot.argv, bootEnv: BOOT_TOKEN_ENV, ports: RUNPOD_CONTAINER_PORTS };
};

/** containerDeps over any provider and expectation source. */
export function containerDepsFrom(config: AppConfig, provider: ProviderSource, expect: ExpectSource = releaseExpect, orgProvider?: OrgProviderSource): { deps: ContainerDeps } | { off: true } | { unusable: string } {
  if (config.containerLaunch === null) return { off: true };
  if (config.installation === null) return { unusable: "SBGPU_INSTALLATION is unset" };
  const p = provider();
  if ("unusable" in p) return p;
  return launchDeps(config, p.provider, expect, orgProvider) ?? { off: true };
}

/** Placement lists the providers with a launch path: RunPod, in container mode, only when that's on and usable (its lister is the launch's own provider). */
export function placementOf(container: ContainerDeps | null, clock: () => number): PlacementDeps | null {
  return container !== null && container.provider instanceof RunPodAdapter ? { listers: { runpod: container.provider }, clock } : null;
}

/** placementOf for a config and our RunPod key. */
export function placementDeps(config: AppConfig, apiKey: unknown, f: typeof fetch, clock: () => number): PlacementDeps | null {
  const d = containerDeps(config, apiKey, f);
  return placementOf("deps" in d ? d.deps : null, clock);
}

/** The provider over an organization's own key (BYO), built per call from the opened key. */
export type OrgProviderSource = (key: string) => ContainerProvider;

/** The deployed Worker's: RunPod with the organization's key (the key goes into the adapter and nowhere else). */
export function runpodOrgProvider(f: typeof fetch): OrgProviderSource {
  return (key) => new RunPodAdapter({ apiKey: key, fetch: (input, init) => f(input, init) });
}

/** The launch deps on a provider already resolved: null when container launch is off. */
function launchDeps(config: AppConfig, provider: ContainerProvider, expect: ExpectSource, orgProvider?: OrgProviderSource): { deps: ContainerDeps } | { unusable: string } | null {
  const c = config.containerLaunch;
  if (c === null) return null;
  const e = expect(config, c);
  if ("unusable" in e) return e;
  return { deps: { provider, expect: e, ...(orgProvider ? { orgProvider } : {}) } };
}

/** Where the API's container mode comes from: its provider, what its pods must show, and the organizations' own keys' provider. */
export interface ContainerSources {
  provider: ProviderSource;
  expect: ExpectSource;
  orgProvider: OrgProviderSource;
}

/** The public half of a private Ed25519 JWK as configured, or null. */
function jwkX(jwk: unknown): string | null {
  try {
    const x = (JSON.parse(String(jwk)) as { x?: unknown }).x;
    return typeof x === "string" ? x : null;
  } catch {
    return null;
  }
}

/**
 * The pair-attestation key (P1'), never the agent signer's (SEC's nit on #532): a pair key whose kid or public key is the
 * agent key's is refused, so a copy-paste at deploy can't make one key sign both, and there are no attestations. Nor are
 * there any without the verifier they're for: PAIR_ATTESTATION_AUD, a bare https origin (SEC, P1').
 */
export async function loadPairSigner(env: WorkerEnv): Promise<PairSigner | null> {
  const aud = env.PAIR_ATTESTATION_AUD;
  if (!isServiceOrigin(aud)) return null;
  const s = await loadAgentSigner(env.PAIR_ATTESTATION_JWK, env.PAIR_ATTESTATION_KID, env.PAIR_ATTESTATION_PUBLIC_KEYS);
  if (!s) return null;
  if (s.kid === env.AGENT_SIGNING_KID) return null;
  const x = jwkX(env.PAIR_ATTESTATION_JWK);
  if (x === null || x === jwkX(env.AGENT_SIGNING_JWK)) return null;
  // (nor any key the agents' or the relay's pins hold, a retiring one included, under its own kid or another: an
  // attestation must never verify as an agent token, nor as a token the relay trusts. Pins that don't parse: no signer,
  // rather than an unchecked one)
  for (const pins of [env.AGENT_PUBLIC_KEYS === undefined ? new Map<string, { x: string }>() : parsePins(env.AGENT_PUBLIC_KEYS), relayPins(env.RELAY_TOKEN_KEYS)]) {
    if (!pins || pins.has(s.kid) || [...pins.values()].some((p) => p.x === x)) return null;
  }
  return { ...s, aud };
}

/**
 * The relay's pinned keys as the relay itself reads them (machine relay.ts): kid to an Ed25519 public JWK, its other
 * members (`ext`, `key_ops`, `alg`, as an exported JWK carries) ignored. Null for anything the relay would refuse too.
 */
function relayPins(text: unknown): Map<string, { x: string }> | null {
  if (text === undefined) return new Map();
  let o: unknown;
  try {
    o = JSON.parse(String(text));
  } catch {
    return null;
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return null;
  const m = new Map<string, { x: string }>();
  for (const [kid, k] of Object.entries(o as Record<string, unknown>)) {
    const j = k as Record<string, unknown> | null;
    if (typeof j !== "object" || j === null || j.kty !== "OKP" || j.crv !== "Ed25519" || typeof j.x !== "string") return null;
    m.set(kid, { x: j.x });
  }
  return m;
}

/** The API's dependencies in this Worker, from its environment and config (by default RunPod with our key, the release's pods). */
export function apiDeps(
  env: WorkerEnv,
  config: AppConfig,
  now: () => number,
  waitUntil: (work: Promise<unknown>) => void,
  log: (line: string) => void,
  sources: ContainerSources = { provider: runpodProvider(env.RUNPOD_API_KEY, fetch), expect: releaseExpect, orgProvider: runpodOrgProvider(fetch) },
): Parameters<typeof createApp>[0] {
  const container = (() => {
    const d = containerDepsFrom(config, sources.provider, sources.expect, sources.orgProvider);
    return "deps" in d ? d.deps : null;
  })();
  return {
    db: d1Db(env.DB),
    now,
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    config,
    fetch: (input, init) => fetch(input, init),
    vm: null,
    container,
    // (placement lists the providers with a launch path: RunPod, in container mode, when it's on)
    placement: placementOf(container, now),
    // (keys are checked with RunPod at set time; admission still refuses byok until the per-launch provider lands)
    credentialCheck: providerCredentialCheck(fetch),
    // (the storage data plane's mint: R2's temporary credentials, only with the whole R2 config, set
    // after its proof rows against real R2; else none, and the route answers unavailable)
    storage: (() => {
      const r2 = r2Config(env);
      return r2 ? r2Storage(r2, now) : null;
    })(),
    waitUntil,
    agentSigner: () => loadAgentSigner(env.AGENT_SIGNING_JWK, env.AGENT_SIGNING_KID, env.AGENT_PUBLIC_KEYS),
    pairSigner: () => loadPairSigner(env),
    agentPublicKeys: () => loadAgentPublicKeys(env.AGENT_PUBLIC_KEYS),
    // (each alert logged, and recorded for staff as ids only: staff-alerts.ts)
    alert: recordingAlert(log, d1Db(env.DB), now, waitUntil),
  };
}

export interface WorkerContext {
  waitUntil(work: Promise<unknown>): void;
}

/** What a failure in background work logs: its kind only, never its message (which may hold an address or a token). */
export function backgroundFailureLine(e: unknown): string {
  return `control: background work failed (${e instanceof Error ? e.name : typeof e})`;
}

/** The app's waitUntil: the Worker's, with any failure caught and logged as backgroundFailureLine. */
export function guardedWaitUntil(ctx: WorkerContext, log: (line: string) => void): (work: Promise<unknown>) => void {
  return (work) => ctx.waitUntil(work.catch((e: unknown) => log(backgroundFailureLine(e))));
}

export interface WorkerOptions {
  now?: () => number;
  log?: (line: string) => void;
  jobs?: readonly ScheduledJob[];
  /** The jobs run after the cleanup (default AFTER_CLEANUP_JOBS; none when `jobs` is given: a caller choosing its jobs chooses them all). */
  lateJobs?: readonly ScheduledJob[];
  /**
   * Code-level seams for another entry module (the local full stack's, src/dev/entry-local.ts),
   * never set by the deployed entry and never switched by an env binding: the config (default
   * configFromEnv, https only), container mode's provider (default RunPod with RUNPOD_API_KEY)
   * and what its pods must show (default the release's boot command for the app's origin).
   */
  configure?: (env: Record<string, unknown>) => AppConfig;
  provider?: (env: WorkerEnv) => ProviderSource;
  expect?: ExpectSource;
  /** The provider over an organization's own key (default: RunPod with that key). */
  orgProvider?: OrgProviderSource;
}

const fail = (status: number, code: ErrorCode, message: string) => json(status, errorBody(code, message));

export function createWorker(o: WorkerOptions = {}) {
  const now = o.now ?? (() => Date.now());
  const log = o.log ?? ((line: string) => console.error(line));
  const jobs = o.jobs ?? SCHEDULED_JOBS;
  const lateJobs = o.lateJobs ?? (o.jobs !== undefined ? [] : AFTER_CLEANUP_JOBS);
  const configure = o.configure ?? configFromEnv;
  const providerOf = o.provider ?? ((env: WorkerEnv) => runpodProvider(env.RUNPOD_API_KEY, fetch));
  const expect = o.expect ?? releaseExpect;
  const orgProviderOf = o.orgProvider ?? runpodOrgProvider(fetch);
  // (one per isolate: the Stripe route's repeated alerts go out once an hour per kind)
  const stripeThrottle = new AlertThrottle();

  async function route(req: Request, env: WorkerEnv, ctx: WorkerContext, config: AppConfig): Promise<Response> {
    const url = new URL(req.url);
    // Only the app's origin. The machines' hosts (m-<id>.<machine domain>) will be answered
    // by the Jupyter proxy; until then they, and any other host, get nothing.
    if (url.origin !== config.appOrigin) return fail(404, "notFound", "no such host");
    // Stripe's deliveries: signed, not a browser's, so not through the app's origin and session checks.
    if (url.pathname === STRIPE_WEBHOOK_PATH) {
      // (recorded for staff too, as every alert: staff-alerts.ts; Codex 5 on #285)
      const alert = recordingAlert(log, d1Db(env.DB), now, guardedWaitUntil(ctx, log));
      return handleStripeWebhook(req, {
        db: d1Db(env.DB),
        now,
        alert,
        throttle: stripeThrottle,
        ...stripeFromEnv(env, { now, alert, throttle: stripeThrottle, fetch: (input, init) => fetch(input, init) }),
      });
    }
    // (the DEV rehearsal harness's sign-in: only where the config has it, which is DEV with SBGPU_HARNESS=on (harness.ts);
    // never part of the app or its contract, so anywhere else this path is the app's ordinary 404)
    if (url.pathname === HARNESS_PATH && config.harness) {
      return withSecurityHeaders(await harnessSignIn(apiDeps(env, config, now, guardedWaitUntil(ctx, log), log, { provider: providerOf(env), expect, orgProvider: orgProviderOf }), req, config.harness));
    }
    if (url.pathname === "/v1" || url.pathname.startsWith("/v1/")) {
      return createApp(apiDeps(env, config, now, guardedWaitUntil(ctx, log), log, { provider: providerOf(env), expect, orgProvider: orgProviderOf })).fetch(req);
    }
    const relay = await relayRoute(req, env);
    if (relay) return relay.status === 101 ? relay : withSecurityHeaders(relay);
    if (url.pathname.startsWith("/api/")) return fail(404, "notFound", "no such endpoint");
    if (req.method !== "GET" && req.method !== "HEAD") return fail(404, "notFound", "no such endpoint");
    return withSecurityHeaders(await env.ASSETS.fetch(req));
  }

  return {
    async fetch(req: Request, env: WorkerEnv, ctx: WorkerContext): Promise<Response> {
      let config: AppConfig;
      try {
        config = configure(env as unknown as Record<string, unknown>);
      } catch (e) {
        log(`control: the deploy config is invalid: ${e instanceof Error ? e.message : "?"}`);
        return fail(500, "internal", "the service is misconfigured");
      }
      try {
        return await route(req, env, ctx, config);
      } catch (e) {
        log(`control: request failed (${e instanceof Error ? e.name : typeof e})`);
        return fail(500, "internal", "internal error");
      }
    },

    /**
     * Each job runs whatever the others do, in order; if any failed, the run fails after
     * all of them (so the platform records it) with the failed jobs' names.
     */
    async scheduled(_controller: { scheduledTime: number; cron: string }, env: WorkerEnv, _ctx: WorkerContext): Promise<void> {
      const db: Db = d1Db(env.DB);
      const t = now();
      const began = Date.now();
      // (the deploy config, read once for the jobs and the container watchdog below)
      let config: AppConfig | null = null;
      try {
        config = configure(env as unknown as Record<string, unknown>);
      } catch {
        // (the fetch path logs a bad config per request; here only when container launch was asked for)
        if (env.SBGPU_CONTAINER_LAUNCH === "on") log("control: the deploy config is invalid; no container watchdog");
      }
      // (no VM provider is wired yet: VM mode stays unreachable until its adapter and gate land; the key re-check
      // runs only with a usable config, which carries the credential store's secrets)
      // (each alert logged and recorded for staff (staff-alerts.ts); the recordings are awaited before the run ends)
      const recordings: Promise<unknown>[] = [];
      const alert = recordingAlert(log, db, now, (work) => void recordings.push(work));
      const jobEnv = {
        db, now: t, vm: null, elapsedMs: () => Date.now() - began, alert,
        ...(config !== null ? { credentialCheck: providerCredentialCheck(fetch), credentialSecrets: credentialSecretsOf(config) } : {}),
      };
      const failed: string[] = [];
      for (const job of jobs) {
        try {
          const n = await job.run(jobEnv);
          if (n > 0) log(`control: ${job.name}: ${n}`);
        } catch (e) {
          failed.push(job.name);
          log(`control: scheduled job ${job.name} failed (${e instanceof Error ? e.name : typeof e})`);
        }
      }
      // Container mode's watchdog: whenever container launches are on and usable, and also while
      // any container launch is still due after they're switched off (off stops new launches, not
      // cleanup). On but unusable: one alert line a run (why nothing launches); due launches that
      // the watchdog can't reach (no installation or key): one alert line a run (why they can't end).
      if (config !== null) {
        const d = containerDepsFrom(config, providerOf(env), expect, orgProviderOf);
        if ("unusable" in d) alert(`container launch is on but ${d.unusable}: launches not started`);
        let deps: ContainerDeps | null = "deps" in d ? d.deps : null;
        if (deps === null) {
          let pending = true;
          try {
            pending = (await db.all(CONTAINER_PENDING_SELECT)).length > 0;
          } catch {
            // (unread: as if there were some, so the watchdog runs or the alert says why it can't)
          }
          if (pending) {
            const c = cleanupDepsFrom(config, providerOf(env), expect, orgProviderOf);
            if ("deps" in c) deps = c.deps;
            else alert(`container launches are due but ${c.unusable}: they can't be ended`);
          }
        }
        if (deps !== null) {
          const live = deps;
          try {
            const n = await runContainerWatchdog({
              db,
              installation: config.installation,
              clock: now,
              provider: live.provider,
              expect: live.expect,
              randomBytes: (k) => crypto.getRandomValues(new Uint8Array(k)),
              elapsedMs: () => Date.now() - began,
              orgProvider: live.orgProvider,
              credentialSecrets: credentialSecretsOf(config),
              alert,
            });
            if (n > 0) log(`control: container watchdog: ${n}`);
          } catch (e) {
            failed.push("container watchdog");
            log(`control: scheduled job container watchdog failed (${e instanceof Error ? e.name : typeof e})`);
          }
        }
        // The orphan sweep: with the watchdog's adapter, or, when there is none (off, nothing due),
        // the cleanup adapter if this deployment has an installation and a key (pods it once
        // launched may outlive the flag). With neither, there is nothing it could end.
        const sweepDeps = deps ?? (() => {
          const c = cleanupDepsFrom(config, providerOf(env), expect, orgProviderOf);
          return "deps" in c ? c.deps : null;
        })();
        if (sweepDeps !== null) {
          try {
            const n = await runContainerSweep({
              db,
              installation: config.installation,
              clock: now,
              provider: sweepDeps.provider,
              expect: sweepDeps.expect,
              randomBytes: (k) => crypto.getRandomValues(new Uint8Array(k)),
              elapsedMs: () => Date.now() - began,
              alert,
              // (each organization's own account too, with its key: #204)
              orgProvider: sweepDeps.orgProvider,
              credentialSecrets: credentialSecretsOf(config),
            });
            if (n > 0) log(`control: container sweep: ${n}`);
          } catch (e) {
            failed.push("container sweep");
            log(`control: scheduled job container sweep failed (${e instanceof Error ? e.name : typeof e})`);
          }
        }
      }
      // Pending top-ups (Codex audit G01 P2): re-fetched until Stripe knows the fee, then credited once.
      // Only where the Stripe key is set; its alerts are throttled like the webhook's.
      const stripe = stripeFromEnv(env, { now, alert, throttle: stripeThrottle, fetch: (input, init) => fetch(input, init) }).stripe;
      if (!("unusable" in stripe)) {
        try {
          const n = await reconcilePendingTopups({
            db,
            nowMs: t,
            stripe,
            alert: (key, line) => {
              if (stripeThrottle.allow(key, now())) alert(line);
            },
          });
          if (n > 0) log(`control: pending top-ups credited: ${n}`);
        } catch (e) {
          failed.push("pending top-ups");
          log(`control: scheduled job pending top-ups failed (${e instanceof Error ? e.name : typeof e})`);
        }
      }
      // Last, the jobs whose provider calls may be slow (the key re-check): after every cleanup above.
      for (const job of lateJobs) {
        try {
          const n = await job.run(jobEnv);
          if (n > 0) log(`control: ${job.name}: ${n}`);
        } catch (e) {
          failed.push(job.name);
          log(`control: scheduled job ${job.name} failed (${e instanceof Error ? e.name : typeof e})`);
        }
      }
      await Promise.allSettled(recordings);
      if (failed.length) throw new Error(`scheduled jobs failed: ${failed.join(", ")}`);
    },
  };
}

export default createWorker();
