// LOCAL DEVELOPMENT ONLY: the local full stack's Worker (dev/entry-local.ts is its entry; scripts/dev-local.ts
// runs it under Miniflare on loopback). The same Worker as the deployed entry (src/entry.ts), with three code-level
// seams set: the config allows the app origin to be http on loopback (local-origin.ts), container mode's
// provider is the runner's bridge to its mock providers (bridge-client.ts), and a pod is expected to
// show the fixed local launcher. No env binding switches any of this on in the deployed Worker: the
// deployed entry never imports this module, and local-stack.test.ts (its L1 rows) checks that none of it is bundled.

import { BOOT_TOKEN_ENV } from "@sbgpu/machine";
import { RUNPOD_CONTAINER_PORTS } from "@sbgpu/providers";
import { createWorker, type ExpectSource, type ProviderSource, type WorkerEnv } from "../worker.ts";
import { BridgeProvider } from "./bridge-client.ts";
import { localConfig } from "./local-origin.ts";

/**
 * The launcher a local pod is expected to show, for the release's agent pin. The mock providers report a
 * pod's command as launched, and the runner's local machines never run it: they start the fixed local
 * agent (local.py), with the control URL from the runner's own config. Its one use is the pin, which they
 * read from it (local-machine.ts launchPin) and which the agent presents at enroll, as a real launcher's.
 */
export function localLauncher(agentSha256: string): readonly string[] {
  return ["sbgpu-local-agent", `SBGPU_AGENT_SHA256='${agentSha256}'`];
}

// (the mock RunPod pods expose the deployed launch's ports exactly, so first running holds them the same way)
export const localExpect: ExpectSource = (_config, c) => ({ image: c.image, launcher: localLauncher(c.agentSha256), bootEnv: BOOT_TOKEN_ENV, ports: RUNPOD_CONTAINER_PORTS });

/** The runner passes the bridge's origin and this run's token as bindings; only this entry reads them. */
function bridgeProvider(env: WorkerEnv): ProviderSource {
  const e = env as unknown as Record<string, unknown>;
  return () => {
    const url = e.DEV_BRIDGE_URL;
    const token = e.DEV_BRIDGE_TOKEN;
    if (typeof url !== "string" || typeof token !== "string") return { unusable: "the local bridge is not configured" };
    return { provider: new BridgeProvider({ url, token, fetch: (input, init) => fetch(input, init) }) };
  };
}

/** The local full stack's Worker (entry-local.ts exports it, with the relay's Durable Object class). */
export function createLocalWorker(): ReturnType<typeof createWorker> {
  return createWorker({ configure: localConfig, provider: bridgeProvider, expect: localExpect });
}
