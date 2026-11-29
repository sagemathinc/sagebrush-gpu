// The local smoke server for the deploy tests: GET / (200, with CSP) and GET /v1/me (401 unauthenticated), as
// control answers. Marker files in the directory given break them: smoke-bad (everything 500), smoke-root-bad
// (GET / 500), smoke-me-bad (GET /v1/me 200), smoke-nocsp (no CSP header on GET /), smoke-trailer-only / smoke-trailer-extra (a chunked GET / with a trailer).
import { createServer } from "node:http";
import { existsSync, renameSync, writeFileSync } from "node:fs";
const [dir] = process.argv.slice(2), has = (f) => existsSync(`${dir}/${f}`);
createServer((req, res) => {
  if (has("smoke-bad")) { res.writeHead(500); return res.end("down"); }
  const h = has("smoke-nocsp") && req.url === "/" ? {} : { "content-security-policy": "default-src 'self'" };
  if (req.url === "/" && (has("smoke-trailer-only") || has("smoke-trailer-extra"))) {
    // (chunked, with a trailer: smoke-trailer-only puts the CSP only in the trailer; smoke-trailer-extra sends it as a
    // header and adds an unrelated trailer)
    const only = has("smoke-trailer-only");
    res.writeHead(200, { ...(only ? {} : h), "content-type": "text/html", "transfer-encoding": "chunked", trailer: only ? "content-security-policy" : "x-checksum" });
    res.write("<html></html>");
    res.addTrailers(only ? { "content-security-policy": "default-src 'self'" } : { "x-checksum": "abc" });
    return res.end();
  }
  if (req.url === "/") { res.writeHead(has("smoke-root-bad") ? 500 : 200, { ...h, "content-type": "text/html" }); return res.end("<html></html>"); }
  if (req.url === "/v1/me") {
    if (has("smoke-me-bad")) { res.writeHead(200, { ...h, "content-type": "application/json" }); return res.end("{}\n"); }
    res.writeHead(401, { ...h, "content-type": "application/json" }); return res.end('{"error":{"code":"unauthenticated"}}\n');
  }
  res.writeHead(404); res.end();
}).listen(0, "127.0.0.1", function () {
  // (port 0: the system picks a free one, so concurrent runs never share a server; the test reads it from the file)
  writeFileSync(`${dir}/smoke-port.tmp`, String(this.address().port));
  renameSync(`${dir}/smoke-port.tmp`, `${dir}/smoke-port`);
});
