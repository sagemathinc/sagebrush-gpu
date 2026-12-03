// LOCAL DEVELOPMENT ONLY: container mode's provider for the local full stack, over the runner's bridge
// to its mock providers (bridge-server.ts). Built only by dev/entry-local.ts, never by the deployed
// entry; local-stack.test.ts (its L1 rows) checks that BRIDGE_CLIENT_MARKER isn't in the production bundle.

import type { LaunchSpec } from "@sbgpu/providers";
import type { ProviderMachineStatus } from "@sbgpu/api";
import type { ContainerProvider } from "../container.ts";
import { BRIDGE_TOKEN, decodeBridgeError, type BridgeError, type BridgeOp } from "./bridge-protocol.ts";
import { parseLoopbackOrigin } from "./local-origin.ts";

export const BRIDGE_CLIENT_MARKER = "sbgpu-dev-bridge-client";

type Reply = { ok: true; result: unknown } | { ok: false; error: BridgeError };

export class BridgeProvider implements ContainerProvider {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  /** url: the bridge's origin (a loopback IP literal with its port, as the runner printed it); token: the run's. */
  constructor(o: { url: string; token: string; fetch: typeof fetch }) {
    const origin = parseLoopbackOrigin(o.url);
    if (origin === null) throw new Error(`${BRIDGE_CLIENT_MARKER}: the bridge must be a loopback IP origin with a port`);
    if (!BRIDGE_TOKEN.test(o.token)) throw new Error(`${BRIDGE_CLIENT_MARKER}: the bridge token must be 64 lowercase hex`);
    this.#url = `${origin}/bridge`;
    this.#token = o.token;
    this.#fetch = o.fetch;
  }

  async #call(op: BridgeOp, args: Record<string, unknown>): Promise<unknown> {
    const res = await this.#fetch(this.#url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.#token}` },
      body: JSON.stringify({ op, args }),
      // (workerd has no "error" mode: a redirect comes back as itself, a 3xx, and is refused below with any non-200)
      redirect: "manual",
    });
    if (res.status !== 200) throw new Error(`the bridge refused ${op} (${res.status})`);
    const reply = (await res.json()) as Reply;
    if (reply.ok) return reply.result;
    throw decodeBridgeError(reply.error);
  }

  async launch(spec: LaunchSpec): Promise<{ providerMachineId: string }> {
    return (await this.#call("launch", { spec })) as { providerMachineId: string };
  }

  async status(providerMachineId: string): Promise<ProviderMachineStatus> {
    return (await this.#call("status", { providerMachineId })) as ProviderMachineStatus;
  }

  async terminate(providerMachineId: string): Promise<void> {
    await this.#call("terminate", { providerMachineId });
  }

  async listMachines(): Promise<ProviderMachineStatus[]> {
    return (await this.#call("listMachines", {})) as ProviderMachineStatus[];
  }
}
