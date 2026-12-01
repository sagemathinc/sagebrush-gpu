"""LOCAL DEVELOPMENT AND TESTS ONLY: an S3 stub for the agent's storage client (sbgpu_agent/s3.py), in memory, on a
loopback port.  It speaks the part of S3 the agent uses: path-style GET, HEAD and PUT of one object (with If-Match
and If-None-Match: *), and ListObjectsV2.  Anything else (DELETE included: no credential can delete) is refused.

Two ways to run it:
  - tests give it `verify=(access key id, secret)`: every request's SigV4 signature is checked, the payload's
    sha256 too, and a request outside `scope=(prefix, actions)` is refused, as a scoped R2 credential would be.
    (The signer it checks with is s3.py's own, which known-answer rows pin to AWS's published examples.)
  - local mode (control's mockStorage mints random credentials it can't know): any signed request is accepted.
        python3 -I -S packages/machine/agent/sbgpu-agent/sbgpu_agent/s3stub.py [--port 9000] [--bucket sbgpu-local]
Never deploy it."""

import argparse
import hashlib
import os
import re
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.sax.saxutils import escape

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sbgpu_agent import s3  # noqa: E402

AUTH_RE = re.compile(r"\AAWS4-HMAC-SHA256 Credential=([^/]+)/(\d{8})/([^/]+)/([^/]+)/aws4_request, "
                     r"SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})\Z")
PAGE = 1000


class Stub:
    def __init__(self, bucket="sbgpu-local", verify=None, scope=None, page=PAGE):
        self.bucket = bucket
        self.verify = verify
        self.scope = scope
        self.page = page
        self.objects = {}  # key -> (bytes, etag)
        self.requests = []  # (method, key or None), in order
        self.lock = threading.Lock()
        self.server = None

    def start(self, port=0):
        stub = self

        class Handler(_Handler):
            pass

        Handler.stub = stub
        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.port = self.server.server_address[1]
        self.endpoint = "http://127.0.0.1:%d" % self.port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()


class _Handler(BaseHTTPRequestHandler):
    stub = None
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, status, body=b"", headers=None):
        self.send_response(status)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _error(self, status, code):
        self._send(status, ("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>%s</Code></Error>" % code)
                   .encode(), {"content-type": "application/xml"})

    def _target(self):
        """(key or None, query params), or None for a path outside the bucket."""
        u = urllib.parse.urlsplit(self.path)
        parts = u.path.split("/", 2)
        if len(parts) < 2 or parts[0] != "" or urllib.parse.unquote(parts[1]) != self.stub.bucket:
            return None
        key = urllib.parse.unquote(parts[2]) if len(parts) == 3 and parts[2] else None
        return key, dict(urllib.parse.parse_qsl(u.query, keep_blank_values=True))

    def _authorized(self, key, params, body, action):
        stub = self.stub
        auth = AUTH_RE.match(self.headers.get("authorization", ""))
        if not auth:
            return False
        if stub.verify is None:
            return True
        akid, date, region, service, signed, sig = auth.groups()
        if akid != stub.verify[0] or self.headers.get("x-amz-date", "")[:8] != date or service != s3.SERVICE or \
                region != s3.REGION:
            return False
        payload = self.headers.get("x-amz-content-sha256", "")
        if payload != hashlib.sha256(body).hexdigest():
            return False
        names = signed.split(";")
        if not {"host", "x-amz-content-sha256", "x-amz-date"} <= set(names):
            return False
        headers = {}
        for n in names:
            v = self.headers.get(n)
            if v is None:
                return False
            headers[n] = v
        path = urllib.parse.urlsplit(self.path).path
        _, want = s3.signature(stub.verify[1], self.command, path, params, headers, payload,
                               self.headers["x-amz-date"], region, service)
        if want != sig:
            return False
        if stub.scope is not None:
            prefix, actions = stub.scope
            named = params.get("prefix", "") if key is None else key
            if action not in actions or not named.startswith(prefix):
                return False
        return True

    def _handle(self, body=b""):
        target = self._target()
        if target is None:
            return self._error(404, "NoSuchBucket")
        key, params = target
        action = {"GET": "get" if key is not None else "list", "HEAD": "head", "PUT": "put"}.get(self.command)
        if action is None or (action == "put" and key is None):
            return self._error(403, "AccessDenied")
        if not self._authorized(key, params, body, action):
            return self._error(403, "AccessDenied")
        stub = self.stub
        with stub.lock:
            stub.requests.append((self.command, key))
            if action == "list":
                return self._list(params)
            have = stub.objects.get(key)
            if action in ("get", "head"):
                if have is None:
                    return self._error(404, "NoSuchKey")
                return self._send(200, have[0], {"etag": have[1], "content-type": "application/octet-stream"})
            match, none_match = self.headers.get("if-match"), self.headers.get("if-none-match")
            if (match is not None and (have is None or have[1] != match)) or (none_match == "*" and have is not None):
                return self._error(412, "PreconditionFailed")
            etag = '"%s"' % hashlib.md5(body).hexdigest()
            stub.objects[key] = (body, etag)
            return self._send(200, b"", {"etag": etag})

    def _list(self, params):
        stub = self.stub
        if params.get("list-type") != "2":
            return self._error(400, "InvalidArgument")
        prefix = params.get("prefix", "")
        keys = sorted(k for k in stub.objects if k.startswith(prefix))
        start = int(params["continuation-token"]) if params.get("continuation-token", "").isdigit() else 0
        page = keys[start:start + stub.page]
        more = start + stub.page < len(keys)
        xml = ['<?xml version="1.0" encoding="UTF-8"?>',
               '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
               "<Name>%s</Name><Prefix>%s</Prefix><KeyCount>%d</KeyCount><IsTruncated>%s</IsTruncated>"
               % (escape(stub.bucket), escape(prefix), len(page), "true" if more else "false")]
        if more:
            xml.append("<NextContinuationToken>%d</NextContinuationToken>" % (start + stub.page))
        for k in page:
            xml.append("<Contents><Key>%s</Key><Size>%d</Size><ETag>%s</ETag></Contents>"
                       % (escape(k), len(stub.objects[k][0]), escape(stub.objects[k][1])))
        xml.append("</ListBucketResult>")
        return self._send(200, "".join(xml).encode(), {"content-type": "application/xml"})

    def do_GET(self):
        self._handle()

    def do_HEAD(self):
        self._handle()

    def do_PUT(self):
        n = self.headers.get("content-length", "")
        if not n.isdigit() or int(n) > s3.CHUNK_MAX:
            self.close_connection = True
            return self._error(400, "EntityTooLarge" if n.isdigit() else "MissingContentLength")
        self._handle(self.rfile.read(int(n)))

    def do_DELETE(self):
        self._error(403, "AccessDenied")

    do_POST = do_DELETE


def cli(argv=None):
    p = argparse.ArgumentParser(description="the agent's local S3 stub (local mode: any signed request)")
    p.add_argument("--port", type=int, default=9000)
    p.add_argument("--bucket", default="sbgpu-local")
    a = p.parse_args(argv)
    stub = Stub(a.bucket).start(a.port)
    sys.stderr.write("s3 stub on %s, bucket %s\n" % (stub.endpoint, a.bucket))
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        stub.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(cli())
