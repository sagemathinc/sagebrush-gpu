// Trusted deployment configuration, fixed at build time: build.mjs injects it with esbuild
// `define` from the deploy config. Tests and the mock build use the defaults below.

declare const SBGPU_MACHINE_DOMAIN: string | undefined;
declare const SBGPU_SAGEBRUSH_ORIGIN: string | undefined;
declare const SBGPU_KEYS_ORIGIN: string | undefined;

/** The test and mock default: a reserved name (RFC 6761) that never resolves. */
export const TEST_MACHINE_DOMAIN = "machines.invalid";

/**
 * The build's MACHINE_DOMAIN. Nothing in the UI uses it since the Jupyter link left (the GPU machine is an ordinary
 * Sagebrush host, opened from the hosts frontend); it stays until the deploy config stops passing it.
 */
export const MACHINE_DOMAIN: string = typeof SBGPU_MACHINE_DOMAIN === "string" ? SBGPU_MACHINE_DOMAIN : TEST_MACHINE_DOMAIN;

/** The test and mock default for Sagebrush's origin: a reserved name that never resolves. */
export const TEST_SAGEBRUSH_ORIGIN = "https://sagebrush.invalid";

/**
 * Sagebrush's own origin (the build's SAGEBRUSH_ORIGIN): where a GPU machine is approved and opened, as an ordinary agent
 * host in Sagebrush's hosts page. Empty when the build wasn't given one: the card then names the place in words only.
 */
export const SAGEBRUSH_ORIGIN: string = typeof SBGPU_SAGEBRUSH_ORIGIN === "string" ? SBGPU_SAGEBRUSH_ORIGIN : TEST_SAGEBRUSH_ORIGIN;

/** The test and mock default for the Sagebrush keys page's origin: a reserved name that never resolves. */
export const TEST_KEYS_ORIGIN = "https://keys.invalid";

/**
 * The Sagebrush keys page's origin (the build's SAGEBRUSH_KEYS_ORIGIN): the one page that holds the member's device key,
 * where a machine's pairing code is typed and approved (/fleet/). Empty when the build wasn't given one: the card then
 * names the page in words only.
 */
export const KEYS_ORIGIN: string = typeof SBGPU_KEYS_ORIGIN === "string" ? SBGPU_KEYS_ORIGIN : TEST_KEYS_ORIGIN;
