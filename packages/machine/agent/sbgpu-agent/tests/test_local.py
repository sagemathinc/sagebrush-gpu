"""The local-development machine (sbgpu_agent/local.py): loopback control only, the passed report, the real enroll."""

import http.server
import io
import json
import os
import sys
import tempfile
import threading
import unittest
import unittest.mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import eradication, local  # noqa: E402
from sbgpu_agent.control import ControlError  # noqa: E402

TOKEN = "A" * 20 + "b-_" + "9" * 20
SHA = "a" * 64


class Recorder:
    def __init__(self, answers):
        self.answers, self.calls = answers, []

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append((url, json.loads(body)))
        status, payload = self.answers.get(url.split("/v1/", 1)[1], (500, {}))
        return status, json.dumps(payload).encode()


class LocalTest(unittest.TestCase):
    def test_loopback_only(self):
        for ok in ("http://127.0.0.1:8787", "http://localhost:8787/x", "http://[::1]:9", "https://127.0.0.2"):
            self.assertTrue(local.loopback(ok), ok)
        for bad in ("http://10.0.0.1", "http://example.com", "https://api.sagebrush.space", "http://user@127.0.0.1",
                    "ftp://127.0.0.1", "http://127.0.0.1.evil.com", "", "127.0.0.1",
                    "http://[::1", "http://[nope]/", None):
            self.assertFalse(local.loopback(bad), bad)

    def test_the_transport_refuses_before_connecting(self):
        with self.assertRaises(ControlError):
            local.loopback_transport("POST", "http://example.com/v1/agent/enroll", {}, b"{}", 1)

    def server(self, hits):
        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                hits.append(self.path)
                self.rfile.read(int(self.headers.get("content-length", 0)))
                self.send_response(int(self.path.rsplit("/", 1)[1]) if self.path.startswith("/v1/redirect/") else 200)
                self.send_header("location", "/elsewhere")
                self.send_header("content-length", "0")
                self.end_headers()

            def log_message(self, *a):
                pass

            do_GET = do_POST  # (a proxy is sent the whole URL)

        server = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:%d" % server.server_address[1]

    def test_a_redirect_is_not_followed(self):
        hits = []
        base = self.server(hits)
        for code in (301, 302, 303, 307, 308):  # (urllib itself would follow a POST's 301, 302 and 303, as a GET)
            self.assertEqual(local.loopback_transport("POST", base + "/v1/redirect/%d" % code, {}, b"{}", 5)[0], code)
        self.assertEqual(hits, ["/v1/redirect/%d" % c for c in (301, 302, 303, 307, 308)])  # (never "/elsewhere")

    def test_no_proxy_from_the_environment(self):
        hits, proxied = [], []
        url = self.server(hits) + "/v1/agent/heartbeat"
        proxy = self.server(proxied)
        with unittest.mock.patch.dict(os.environ, {"http_proxy": proxy, "HTTP_PROXY": proxy, "no_proxy": "", "NO_PROXY": ""}):
            self.assertEqual(local.loopback_transport("POST", url, {}, b"{}", 5)[0], 200)
        self.assertEqual((hits, proxied), (["/v1/agent/heartbeat"], []))

    def test_a_non_loopback_control_is_a_usage_error(self):
        rec = Recorder({})
        self.assertEqual(local.run("https://api.example.com", "pod-1", SHA, TOKEN, transport=rec), local.EXIT_USAGE)
        self.assertEqual(rec.calls, [])

    def test_the_report_names_every_check_passed(self):
        self.assertEqual(local.passed_report(), {"ok": True, "checks": [{"name": n, "ok": True} for n, _ in eradication.CHECKS]})

    def test_enroll_as_a_container_and_refusals(self):
        rec = Recorder({"agent/enroll": (403, {"error": {"code": "forbidden"}})})
        self.assertEqual(local.run("http://127.0.0.1:8787", "pod-1", SHA, TOKEN, transport=rec), 3)
        url, body = rec.calls[0]
        self.assertEqual(url, "http://127.0.0.1:8787/v1/agent/enroll")
        self.assertEqual(body["bootToken"], TOKEN)
        self.assertEqual((body["mode"], body["providerMachineId"], body["agentSha256"]), ("container", "pod-1", SHA))
        self.assertEqual(body["eradication"], local.passed_report())
        rec = Recorder({"agent/enroll": (200, {"agentToken": "t", "incarnation": 1})})  # (no relayUrl)
        self.assertEqual(local.run("http://127.0.0.1:8787", "pod-1", SHA, TOKEN, transport=rec), 3)
        for relay in ("wss://relay.example.com/api/relay/v1/peer", "http://127.0.0.1:9/peer", "ws://user@127.0.0.1:9/"):
            rec = Recorder({"agent/enroll": (200, {"agentToken": "t", "incarnation": 1, "relayUrl": relay})})
            self.assertEqual(local.run("http://127.0.0.1:8787", "pod-1", SHA, TOKEN, transport=rec), 3, relay)
        self.assertTrue(local.loopback("ws://127.0.0.1:9/peer", ("ws", "wss")))

    def test_cli(self):
        self.assertEqual(local.cli(["http://127.0.0.1:1"], io.StringIO(TOKEN + "\n")), local.EXIT_USAGE)
        self.assertEqual(local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO("\n")), local.EXIT_USAGE)
        self.assertEqual(local.cli(["http://127.0.0.1:1", "p", SHA], io.StringIO("x" * 600 + "\n")), local.EXIT_USAGE)


if __name__ == "__main__":
    unittest.main()
