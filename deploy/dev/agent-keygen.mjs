// The agent-signing key for control, in one command (node, no dependencies):
//   node gpu-agent-keygen.mjs <secrets-file> [kid]
// It makes an Ed25519 pair, proves it by a signature, and writes the private JWK only to <secrets-file>,
// created new with mode 600 (it refuses an existing file), as {"AGENT_SIGNING_JWK": "<jwk text>"}: the first entry
// of the deploy's SECRETS_FILE. It prints only the public values for wrangler.json: AGENT_SIGNING_KID and
// AGENT_PUBLIC_KEYS. The private key is never printed.
import { generateKeyPairSync, sign, verify, createPublicKey } from "node:crypto";
import { openSync, writeSync, closeSync, fsyncSync, statSync } from "node:fs";

const [file, kidArg] = process.argv.slice(2);
if (!file) {
  console.error("usage: node gpu-agent-keygen.mjs <secrets-file> [kid]");
  process.exit(2);
}
const kid = kidArg ?? `agent-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}`;
// (control's KID_PATTERN)
if (!/^[A-Za-z0-9_-]{1,64}$/.test(kid)) {
  console.error("kid must be 1 to 64 of [A-Za-z0-9_-]");
  process.exit(2);
}

const { privateKey } = generateKeyPairSync("ed25519");
const j = privateKey.export({ format: "jwk" });
if (j.kty !== "OKP" || j.crv !== "Ed25519" || typeof j.d !== "string" || typeof j.x !== "string") throw new Error("unexpected key shape");
// (closed JWKs, as control's signer requires: exactly kty, crv, d, x; and the public one exactly kty, crv, x)
const priv = { kty: "OKP", crv: "Ed25519", d: j.d, x: j.x };
const pub = { kty: "OKP", crv: "Ed25519", x: j.x };
const msg = Buffer.from("sbgpu agent signer readiness v1");
if (!verify(null, msg, createPublicKey({ key: pub, format: "jwk" }), sign(null, msg, privateKey))) throw new Error("the pair does not verify");

// (O_EXCL: never overwrite; mode 600 from creation, so the key is never readable by others)
const fd = openSync(file, "wx", 0o600);
writeSync(fd, JSON.stringify({ AGENT_SIGNING_JWK: JSON.stringify(priv) }) + "\n");
fsyncSync(fd);
closeSync(fd);
if ((statSync(file).mode & 0o777) !== 0o600) throw new Error(`${file} is not mode 600`);

console.log(`private key written to ${file} (mode 600), as AGENT_SIGNING_JWK; add the other secrets to it there`);
console.log("for wrangler.json's DEV vars (public):");
console.log(`AGENT_SIGNING_KID=${kid}`);
console.log(`AGENT_PUBLIC_KEYS=${JSON.stringify({ [kid]: pub })}`);
