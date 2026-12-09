// Provider-facing types.
//
// The data shapes (Offer, ProviderMachineStatus, ...) come from the contract, @sbgpu/api. The
// ProviderAdapter interface and LaunchSpec belong to this package: only the control plane
// calls launch.

import type { GpuTypeId, HostTier, Micros, Offer, ProviderId, ProviderMachineStatus } from "@sbgpu/api";

export type {
  CountryCode,
  GpuTypeId,
  Micros,
  Offer,
  ProviderId,
  ProviderMachineState as MachineState,
  ProviderMachineStatus,
  SshEndpoint,
  StockLevel,
} from "@sbgpu/api";

/** Everything the control plane asks a provider to launch. There is no free-form environment. */
export interface LaunchSpec {
  machineId: string;
  /** The launch's incarnation: the name carries it. */
  incarnation: number;
  /**
   * The machine's provider-side name, built by control at the launch intent (machineName, with
   * this deployment's installation). An adapter uses it as given, once it parses as exactly this
   * machine and incarnation (specNameMatches), and refuses the spec otherwise.
   */
  name: string;
  gpuType: GpuTypeId;
  gpuCount: number;
  /** One data center, chosen by placement. */
  dataCenter: string;
  /** A provider stock image, from that provider's allowlist. */
  image: string;
  diskGb: number;
  /**
   * The one-time boot token: the only value placed in the machine's provider-side environment,
   * which is provider metadata readable through the provider's API.
   */
  bootToken: string;
  /** The launcher argv from @sbgpu/machine; it becomes the container entrypoint (PID 1). */
  launcher: readonly string[];
  /** The launch is undone (terminated) if the provider bills more than this. */
  maxProviderCostPerHour: Micros;
  /** Host rules the chosen offer must still meet at launch (Vast); absent: DEFAULT_HOST_FILTERS. */
  hostFilters?: HostFilters;
}

/**
 * A machine's command as reported by a provider that can't show it (a VM's user_data isn't
 * echoed), and as expected of such a machine. It means "unobservable", never "matched": a VM's
 * command integrity is bound by the boot-script hash its launcher announces instead.
 */
export const COMMAND_UNOBSERVABLE = "<unobservable>";

/** What a VM launch sent, hashed locally before the create request. */
export interface LaunchIntegrity {
  /** SHA-256 (lowercase hex) of the boot script's UTF-8 bytes exactly as sent in user_data. */
  bootScriptSha256: string;
  /** SHA-256 (lowercase hex) of the exact create request body bytes. */
  requestSha256: string;
  /** The provider doesn't echo user_data, so it can't be compared. */
  echo: "unobservable";
}

export interface LaunchResult {
  providerMachineId: string;
  status: ProviderMachineStatus;
  /** VM launches only. */
  integrity?: LaunchIntegrity;
}

/** How a machine learns its own provider id (a cross-check at enrollment, not a secret). */
export type SelfIdentity = { env: string } | { metadataUrl: string } | null;

/**
 * How a machine gets its boot token, a closed choice per adapter.
 * - env: a container's provider-side environment carries LaunchSpec.bootToken in this variable.
 * - announce: a VM gets no provider-side environment at all; its launcher announces itself with
 *   public values and receives the token in the reply (VM mode). LaunchSpec.bootToken is "".
 */
export type BootDelivery = { readonly kind: "env"; readonly name: string } | { readonly kind: "announce" };

export interface AdapterInfo {
  provider: ProviderId;
  selfIdentity: SelfIdentity;
  bootDelivery: BootDelivery;
  /** The ports its machines expose, as "port/protocol", exactly (none when absent). */
  exposedPorts?: readonly string[];
}

/** The environment names a machine launched by this adapter must show: the token's variable, or none. */
export function bootEnvNames(delivery: BootDelivery): string[] {
  return delivery.kind === "env" ? [delivery.name] : [];
}

export interface LaunchOptions {
  /**
   * Checked before every provider request the launch makes, including any recovery after a
   * lost response. Once it returns true, the launch stops: before the create request it fails
   * with kind "unknown" (nothing was created); after it, with "outcome_unknown".
   */
  shouldStop?: () => boolean;
}

export interface OfferQuery {
  gpuCount: number;
  /** Host rules for a provider that has host tiers (Vast); absent: DEFAULT_HOST_FILTERS. */
  hostFilters?: HostFilters;
}

/**
 * Host rules an offer must meet, checked in the provider's reply itself (never only asked for in a search):
 * the allowed tiers (verified hosts only, in every tier), the least advertised network speed, the least
 * reliability score, and the most a host may bill per TB downloaded (null: no cap).
 */
export interface HostFilters {
  tiers: readonly HostTier[];
  minInetDownMbps: number;
  minInetUpMbps: number;
  minReliability: number;
  /** The most a host may bill per TB downloaded / uploaded (null: only the adapter's own ceiling). */
  maxDownloadUsdPerTb: number | null;
  maxUploadUsdPerTb: number | null;
}

/** Datacenter hosts only, at least 0.98 reliable, no speed floor, bandwidth only under the adapter's ceiling: what a launch gets unless told otherwise. */
export const DEFAULT_HOST_FILTERS: Readonly<HostFilters> = Object.freeze({
  tiers: Object.freeze(["datacenter"] as HostTier[]),
  minInetDownMbps: 0,
  minInetUpMbps: 0,
  minReliability: 0.98,
  maxDownloadUsdPerTb: null,
  maxUploadUsdPerTb: null,
});

export interface ProviderAdapter {
  readonly info: AdapterInfo;
  /** Current offers: GPU types we map, per data center, with the provider's list price. */
  listOffers(query: OfferQuery): Promise<Offer[]>;
  /**
   * Launch one machine. Throws ProviderError: kind "outcome_unknown" means a machine may exist;
   * an error with providerMachineId set means a machine exists that was rejected (it doesn't
   * match the spec), and the caller must revoke its boot token and terminate it.
   */
  launch(spec: LaunchSpec, opts?: LaunchOptions): Promise<LaunchResult>;
  /** A machine the provider no longer knows reports state "terminated". */
  status(providerMachineId: string): Promise<ProviderMachineStatus>;
  /** Idempotent: terminating a machine that is already gone succeeds. */
  terminate(providerMachineId: string): Promise<void>;
  /** Every machine of ours (by name) the provider knows, in any state. */
  listMachines(): Promise<ProviderMachineStatus[]>;
}
