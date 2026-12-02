// LOCAL DEVELOPMENT ONLY: the local full stack's app origin, plain http on loopback. Used only by
// dev/entry-local.ts (and the bridge client), never by the deployed entry: configFromEnv stays https
// only, and local-stack.test.ts (its L1 rows) checks that LOCAL_ORIGIN_MARKER isn't in the production bundle.

import { configFromEnv, type AppConfig } from "../app.ts";

export const LOCAL_ORIGIN_MARKER = "sbgpu-dev-local-origin";

/**
 * The origin when s is exactly a loopback IP origin: http, host 127.0.0.1 or [::1] (never a name,
 * localhost included), an explicit port 1-65535, and nothing else (no userinfo, path, query or
 * fragment, not even a trailing slash). Null otherwise.
 */
export function parseLoopbackOrigin(s: string): string | null {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" || (u.hostname !== "127.0.0.1" && u.hostname !== "[::1]")) return null;
  // (URL drops a port equal to the scheme's default, so an explicit port is one URL kept)
  if (u.port === "" || u.port === "0" || u.username !== "" || u.password !== "") return null;
  return u.origin === s ? s : null;
}

/** A placeholder https origin, only so configFromEnv validates the rest of the env; replaced at once. */
const PLACEHOLDER = "https://local.invalid";

/**
 * The local full stack's config: everything as configFromEnv reads it, except the app origin, which
 * must be a loopback IP origin (parseLoopbackOrigin). Every URL control derives (the relay's ws://,
 * the machines' control URL) comes from this one configured origin, never from a request.
 */
export function localConfig(env: Record<string, unknown>): AppConfig {
  const appOrigin = typeof env.APP_ORIGIN === "string" ? parseLoopbackOrigin(env.APP_ORIGIN) : null;
  if (appOrigin === null) throw new Error(`${LOCAL_ORIGIN_MARKER}: APP_ORIGIN must be http://127.0.0.1:<port> or http://[::1]:<port>`);
  return { ...configFromEnv({ ...env, APP_ORIGIN: PLACEHOLDER }), appOrigin };
}
