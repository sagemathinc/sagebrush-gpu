// The provider checks for an organization's own key (BYO), used by the credential routes at set time.
import { RunPodAdapter } from "@sbgpu/providers";
import type { CredentialCheck } from "./credential-routes.ts";

/**
 * The provider check for an organization's own key (BYO), at set time: RunPod's key check (it reads and
 * probes delete on an id no pod has; it never creates anything). The key goes to RunPod only, as the
 * bearer of those two requests.
 */
export function providerCredentialCheck(f: typeof fetch): CredentialCheck {
  return {
    providers: ["runpod"],
    check: async (provider, key) => (provider === "runpod" ? new RunPodAdapter({ apiKey: key, fetch: (input, init) => f(input, init) }).checkKey() : "error"),
  };
}
