// R2's temporary credentials for the storage data plane (storage.ts's StorageDeps), signed locally
// (Cloudflare's local signing of R2 temporary credentials): an HS256 JWT over the parent token's secret
// names the bucket, the exact actions and the paths of the backup engine's layout under the machine's prefix
// (storageLayout: data/, index/, snapshots/, keys/ and config), and expires with the credential. No network
// call per mint. Delete is only ever a forget's, which control doesn't mint yet (the G3b ruling).
//
// - The access key id is the parent's, reused; the secret is the JWT's SHA-256 (lowercase hex); the
//   session token is base64("jwt/" + JWT). R2 checks the signature, the bucket, the actions, the prefix
//   and the expiry on every request.
// - A credential never outlives its record: it expires at the last whole second at or before now + ttl, and
//   storage.ts records now (after the mint) + ttl.
// - The parent is a bucket-scoped R2 token held as Worker secrets; a credential can't exceed it.

import { SignJWT } from "jose";
import { storageLayout, type StorageAction } from "@sbgpu/api";
import type { MintRequest, MintedCredential, StorageDeps } from "./storage.ts";

/** R2's action name for each of the contract's actions (S3 operation names). */
export const R2_ACTIONS: Readonly<Record<StorageAction, string>> = Object.freeze({
  get: "GetObject",
  head: "HeadObject",
  list: "ListObjectsV2",
  put: "PutObject",
  delete: "DeleteObject",
});

export interface R2Config {
  /** The Cloudflare account id (32 lowercase hex). */
  accountId: string;
  bucket: string;
  /** The parent token's S3 access key id and secret (bucket-scoped). */
  parentAccessKeyId: string;
  parentSecretAccessKey: string;
}

const ACCOUNT = /^[0-9a-f]{32}$/;
// (R2's bucket names: 3 to 63 lowercase letters, digits and hyphens, not starting or ending with a hyphen)
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
// (the parent's key id and secret: printable ASCII, no space or control character)
// (the agent's own check on the key id it's answered: letters, digits, _ and -)
const KEY = /^[A-Za-z0-9_-]{1,128}$/;
const SECRET = /^[\x21-\x7e]{1,256}$/;

/** The config if every field is well formed, else null (no storage is wired: the route answers unavailable). */
export function r2Config(env: { R2_ACCOUNT_ID?: unknown; R2_BUCKET?: unknown; R2_PARENT_ACCESS_KEY_ID?: unknown; R2_PARENT_SECRET_ACCESS_KEY?: unknown }): R2Config | null {
  const { R2_ACCOUNT_ID: a, R2_BUCKET: b, R2_PARENT_ACCESS_KEY_ID: k, R2_PARENT_SECRET_ACCESS_KEY: s } = env;
  if (typeof a !== "string" || !ACCOUNT.test(a)) return null;
  if (typeof b !== "string" || !BUCKET.test(b)) return null;
  if (typeof k !== "string" || !KEY.test(k)) return null;
  if (typeof s !== "string" || !SECRET.test(s)) return null;
  return { accountId: a, bucket: b, parentAccessKeyId: k, parentSecretAccessKey: s };
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");

/** R2 storage: temporary credentials signed locally, for one prefix and exactly the asked actions. */
export function r2Storage(c: R2Config, now: () => number): StorageDeps {
  const endpoint = `https://${c.accountId}.r2.cloudflarestorage.com`;
  const key = new TextEncoder().encode(c.parentSecretAccessKey);
  return {
    bucket: c.bucket,
    endpoint,
    async mint(r: MintRequest): Promise<MintedCredential> {
      // (never a whole-bucket credential: the prefix is the machine's, non-empty and ending in "/")
      if (typeof r.prefix !== "string" || !r.prefix.endsWith("/") || r.prefix.startsWith("/")) throw new RangeError("an R2 credential needs a member prefix");
      if (r.actions.length === 0) throw new RangeError("an R2 credential needs at least one action");
      if (!(r.ttlMs >= 1000)) throw new RangeError("an R2 credential lives at least a second");
      const at = now();
      const iat = Math.floor(at / 1000);
      // (the last whole second within now + ttl, and within notAfterMs if given (a final save's deadline, however
      // late this runs): never past the record, and never a second short of it)
      const exp = Math.floor(Math.min(at + r.ttlMs, r.notAfterMs ?? Infinity) / 1000);
      const jwt = await new SignJWT({ bucket: c.bucket, actions: r.actions.map((a) => R2_ACTIONS[a]), paths: storageLayout(r.prefix) })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(c.accountId)
        .setIssuer(c.parentAccessKeyId)
        .setAudience(new URL(endpoint).host)
        .setIssuedAt(iat)
        .setExpirationTime(exp)
        .sign(key);
      return {
        expiresMs: exp * 1000,
        accessKeyId: c.parentAccessKeyId,
        secretAccessKey: hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(jwt))),
        sessionToken: btoa(`jwt/${jwt}`),
      };
    },
  };
}
