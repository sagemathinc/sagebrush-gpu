// Trusted deployment configuration, fixed at build time: build.mjs injects it with esbuild
// `define` from the deploy config. Tests and the mock build use the defaults below.

declare const SBGPU_MACHINE_DOMAIN: string | undefined;

/** The test and mock default: a reserved name (RFC 6761) that never resolves. */
export const TEST_MACHINE_DOMAIN = "machines.invalid";

/**
 * The build's MACHINE_DOMAIN. Nothing in the UI uses it since the Jupyter link left (the GPU machine is an ordinary
 * Sagebrush host, opened from the hosts frontend); it stays until the deploy config stops passing it.
 */
export const MACHINE_DOMAIN: string = typeof SBGPU_MACHINE_DOMAIN === "string" ? SBGPU_MACHINE_DOMAIN : TEST_MACHINE_DOMAIN;
