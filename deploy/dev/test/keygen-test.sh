#!/bin/bash
# The keygen: mode 600, never overwrites, prints no private part, and control's own signer loader accepts it.
#   test/keygen-test.sh <sagebrush-gpu checkout at the pinned commit, with pnpm install done>
set -euo pipefail
T=$(cd "$(dirname "$0")" && pwd); R=$(cd "${1:?usage: keygen-test.sh <checkout>}" && pwd); W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
node "$T/../agent-keygen.mjs" "$W/sec.json" agent-test > "$W/out.txt"
[ "$(stat -c %a "$W/sec.json")" = 600 ] || { echo "FAIL mode"; exit 1; }
! grep -q '"d"' "$W/out.txt" || { echo "FAIL private part printed"; exit 1; }
! node "$T/../agent-keygen.mjs" "$W/sec.json" 2>/dev/null || { echo "FAIL overwrote"; exit 1; }
! node "$T/../agent-keygen.mjs" "$W/x.json" 'bad kid' 2>/dev/null || { echo "FAIL bad kid accepted"; exit 1; }
cat > "$W/check.mts" <<TS
import { readFileSync } from "node:fs";
import { loadAgentSigner } from "$R/packages/control/src/signer.ts";
const jwk = JSON.parse(readFileSync("$W/sec.json", "utf8")).AGENT_SIGNING_JWK, out = readFileSync("$W/out.txt", "utf8");
const kid = /^AGENT_SIGNING_KID=(.*)\$/m.exec(out)![1], pub = /^AGENT_PUBLIC_KEYS=(.*)\$/m.exec(out)![1];
if ((await loadAgentSigner(jwk, kid, pub))?.kid !== kid) throw new Error("signer not ready");
const o = JSON.parse(pub); o[kid].x = (o[kid].x[0] === "A" ? "B" : "A") + o[kid].x.slice(1);
if ((await loadAgentSigner(jwk, kid, JSON.stringify(o))) !== null) throw new Error("a mismatched pin was accepted");
TS
(cd "$R" && node "$W/check.mts")
echo "keygen: ok (mode 600, no overwrite, no private part printed, kid checked, control's loader ready, mismatch refused)"
