// The provider-facing data shapes that the control plane, the watchdog and the UI all
// read. The ProviderAdapter interface itself, launch specs and the per-provider
// mappings live in @sbgpu/providers. Offers carry the provider's cost only: our
// margin is applied by the control plane in a Quote.

import type { Micros } from "./money.ts";
import type { MachineId } from "./ids.ts";
import type { IsoTime } from "./time.ts";

export const PROVIDER_IDS = ["runpod", "shadeform", "hyperstack", "nebius", "vast"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export function isProviderId(x: unknown): x is ProviderId {
  return typeof x === "string" && (PROVIDER_IDS as readonly string[]).includes(x);
}

/** Our canonical GPU type id, e.g. "L4", "A6000", "A100-80GB"; mapped per provider. */
export type GpuTypeId = string;

const GPU_TYPE_ID = /^[A-Z0-9][A-Za-z0-9-]{0,31}$/;
export function isGpuTypeId(x: unknown): x is GpuTypeId {
  return typeof x === "string" && GPU_TYPE_ID.test(x);
}

/** ISO 3166-1 alpha-2, e.g. "SE". Locality presets are sets of countries. */
export type CountryCode = string;

/**
 * Who hosts a machine (Vast's hosting_type): a provider-verified datacenter, or a verified individual host
 * ("community"), whose operator can read the container. Datacenter is the default everywhere; community is
 * opt-in (William, Dec 8 2026).
 */
export const HOST_TIERS = ["datacenter", "community"] as const;
export type HostTier = (typeof HOST_TIERS)[number];
export function isHostTier(x: unknown): x is HostTier {
  return typeof x === "string" && (HOST_TIERS as readonly string[]).includes(x);
}

export const STOCK_LEVELS = ["high", "medium", "low", "none", "unknown"] as const;
/** A hint from the provider; placement never trusts it. */
export type StockLevel = (typeof STOCK_LEVELS)[number];

export interface Offer {
  provider: ProviderId;
  gpuType: GpuTypeId;
  gpuCount: number;
  /** The provider's data center id, e.g. "EU-SE-1". */
  dataCenter: string;
  country: CountryCode;
  providerCostPerHour: Micros;
  stock: StockLevel;
  observedAt: IsoTime;
  /** Where the provider reports it (Vast): who hosts the offer. Absent: the provider's only kind (RunPod Secure Cloud). */
  hostTier?: HostTier;
  /** Where the provider bills container traffic (Vast), per GB, in micros: download and upload. */
  bandwidthCostPerGb?: { down: Micros; up: Micros };
}

export const PROVIDER_MACHINE_STATES = [
  "provisioning",
  "running",
  "stopping",
  "terminated",
  "failed",
  "unknown",
] as const;
export type ProviderMachineState = (typeof PROVIDER_MACHINE_STATES)[number];

/**
 * A machine's provider-side name, parsed (`sbg-<installation>-<machine>-<incarnation>`, the
 * orphan/credential-pause contract's section 1a): whose deployment, which machine, which launch.
 */
export interface ParsedMachineName {
  installation: string;
  machineId: MachineId;
  incarnation: number;
}

/** What a provider says about one of its machines: the watchdog's input. */
export interface ProviderMachineStatus {
  provider: ProviderId;
  providerMachineId: string;
  /** Parsed from our name tag; null when the machine isn't ours or the tag is unparseable. */
  machineId: MachineId | null;
  /** The whole parsed name (machineId is its machine); null exactly when machineId is. */
  parsedName: ParsedMachineName | null;
  state: ProviderMachineState;
  /** The provider's own status string, for logs. */
  rawStatus: string;
  gpuType: GpuTypeId | null;
  gpuCount: number;
  dataCenter: string | null;
  image: string;
  diskGb: number;
  volumeGb: number;
  /** As the provider lists them, e.g. "8888/http". */
  exposedPorts: string[];
  /** The start command as the provider reports it. */
  command: string[];
  /** Environment variable names only, never values. */
  envNames: string[];
  /**
   * Provider settings outside our launch shape, as "name:value" (e.g. "ssh:proxy",
   * "cloud:COMMUNITY"); expected empty. Unreadable values are listed too.
   */
  unexpectedSettings: string[];
  providerCostPerHour: Micros | null;
  observedAt: IsoTime;
  /**
   * Where the machine's own sshd is reachable from outside (the provider's published mapping of
   * 22/tcp), for the student's ssh line; null or absent while none is published or the adapter
   * doesn't report one. Never a provider's proxy route.
   */
  sshEndpoint?: SshEndpoint | null;
  /**
   * Facts outside the launch shape that never drift: for staff alerts only, never a reason to end the machine
   * (e.g. "memory:below" while the provider's field is unconfirmed live). Absent or empty: none.
   */
  advisories?: string[];
}

/** A host and TCP port, as published by a provider for a machine's sshd. */
export interface SshEndpoint {
  host: string;
  port: number;
}
