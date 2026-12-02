// LOCAL DEVELOPMENT ONLY: the local full stack's Worker entry, bundled by scripts/dev-local.ts for
// Miniflare: the local Worker (local-worker.ts), and the machine relay's Durable Object class, bound as
// MACHINE_RELAY, as in the deployed entry (src/entry.ts), which never imports this one.
export { MachineRelay } from "@sbgpu/machine/relay/object";
import { createLocalWorker } from "./local-worker.ts";
export default createLocalWorker();
