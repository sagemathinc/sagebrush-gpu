// LOCAL DEVELOPMENT ONLY: the wire between the local full stack's Worker (dev/entry-local.ts, through
// bridge-client.ts) and its runner's mock providers (bridge-server.ts). Never imported by the deployed
// entry (src/entry.ts): only the bridge client and server import it, and local-stack.test.ts (its L1 rows)
// checks that the bridge client isn't in the production bundle.
//
// One POST per call, a JSON body {op, args}, answered {ok: true, result} or {ok: false, error}. The
// request schema is closed (exact keys, bounded sizes): the server refuses anything else before a mock
// provider sees it. A provider's failure crosses as its fields, so control handles a bridged
// ProviderError exactly as the adapter's own.

import { ProviderError, type ProviderErrorKind } from "@sbgpu/providers";
import type { ProviderId } from "@sbgpu/api";

/** The longest request body the server reads (a launch spec is well under 4 KiB). */
export const MAX_BRIDGE_BODY = 16 * 1024;
/** The per-run bearer token: 32 random bytes, as 64 lowercase hex. */
export const BRIDGE_TOKEN = /^[0-9a-f]{64}$/;

export const BRIDGE_OPS = ["launch", "status", "terminate", "listMachines"] as const;
export type BridgeOp = (typeof BRIDGE_OPS)[number];
export type BridgeRequest =
  | { op: "launch"; args: { spec: BridgeLaunchSpec } }
  | { op: "status"; args: { providerMachineId: string } }
  | { op: "terminate"; args: { providerMachineId: string } }
  | { op: "listMachines"; args: Record<string, never> };

export interface BridgeLaunchSpec {
  machineId: string;
  incarnation: number;
  name: string;
  gpuType: string;
  gpuCount: number;
  dataCenter: string;
  image: string;
  diskGb: number;
  bootToken: string;
  launcher: string[];
  maxProviderCostPerHour: number;
}

const SPEC_KEYS = ["machineId", "incarnation", "name", "gpuType", "gpuCount", "dataCenter", "image", "diskGb", "bootToken", "launcher", "maxProviderCostPerHour"] as const;
const SHORT = 256;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]) => {
  const k = Object.keys(o);
  return k.length === keys.length && keys.every((x) => Object.hasOwn(o, x));
};
const shortString = (x: unknown) => typeof x === "string" && x.length > 0 && x.length <= SHORT;
const safeInt = (x: unknown, min: number) => typeof x === "number" && Number.isSafeInteger(x) && x >= min;

function parseSpec(x: unknown): BridgeLaunchSpec | null {
  if (!isObject(x) || !exactKeys(x, SPEC_KEYS)) return null;
  const { launcher } = x;
  if (!Array.isArray(launcher) || launcher.length === 0 || launcher.length > 64 || !launcher.every((a) => typeof a === "string" && a.length <= 4096)) return null;
  for (const k of ["machineId", "name", "gpuType", "dataCenter", "image", "bootToken"] as const) if (!shortString(x[k])) return null;
  if (!safeInt(x.incarnation, 1) || !safeInt(x.gpuCount, 1) || !safeInt(x.diskGb, 1) || !safeInt(x.maxProviderCostPerHour, 0)) return null;
  return x as unknown as BridgeLaunchSpec;
}

/** A request body, parsed against the closed schema; null for anything else. */
export function parseBridgeRequest(body: unknown): BridgeRequest | null {
  if (!isObject(body) || !exactKeys(body, ["op", "args"]) || !isObject(body.args)) return null;
  const { op, args } = body;
  switch (op) {
    case "launch": {
      if (!exactKeys(args, ["spec"])) return null;
      const spec = parseSpec(args.spec);
      return spec === null ? null : { op, args: { spec } };
    }
    case "status":
    case "terminate":
      return exactKeys(args, ["providerMachineId"]) && shortString(args.providerMachineId) ? { op, args: { providerMachineId: args.providerMachineId as string } } : null;
    case "listMachines":
      return exactKeys(args, []) ? { op, args: {} } : null;
    default:
      return null;
  }
}

/** A ProviderError as its fields (the message included: the mock's are fixed words, never a secret). */
export interface BridgeError {
  provider: ProviderId;
  kind: ProviderErrorKind;
  message: string;
  httpStatus: number | null;
  retryAfterSeconds: number | null;
  machinesLeft: string[];
  drift: string[] | null;
  commandShape: ProviderError["commandShape"];
}

export function encodeBridgeError(e: ProviderError): BridgeError {
  return {
    provider: e.provider,
    kind: e.kind,
    message: e.message,
    httpStatus: e.httpStatus,
    retryAfterSeconds: e.retryAfterSeconds,
    machinesLeft: [...e.machinesLeft],
    drift: e.drift === null ? null : [...e.drift],
    commandShape: e.commandShape,
  };
}

export function decodeBridgeError(e: BridgeError): ProviderError {
  const [first = null, ...rest] = e.machinesLeft;
  return new ProviderError(e.provider, e.kind, e.message, e.httpStatus, e.retryAfterSeconds, first, e.drift, e.commandShape, rest);
}
