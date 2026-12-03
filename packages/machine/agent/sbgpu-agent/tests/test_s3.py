"""The agent's storage client (sbgpu_agent/s3.py) and the S3 stub (sbgpu_agent/s3stub.py): SigV4 pinned to AWS's
published examples, the credential's checks, every key closed to the prefix's own, the stub checking signatures and
scope, conditional PUTs, listings and their pages, and the fixed failure words."""

import hashlib
import os
import sys
import threading
import unittest
import unittest.mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import s3  # noqa: E402
from sbgpu_agent.s3stub import Stub  # noqa: E402

ID = "0123456789abcdefghjk"
PREFIX = "p/prj_%s/m/mbr_%s/mch_%s/" % (ID, ID, ID)
OTHER = "p/prj_%s/m/mbr_%s/mch_%s/" % (ID, "kjhgfedcba9876543210", ID)
NOW = 1_800_000_000
# (built at run time, never as one literal: a test's .pyc must hold no credential-shaped string)
AKID = "mock" + "k" * 16
SECRET = "s" * 20 + "/" + "t" * 19
SESSION = "session-" + "x" * 24
BLOB = "b/" + "ab" * 32
SNAP = "s/snp_%s.json" % ID


def answer(purpose="save", **over):
    a = {"accessKeyId": AKID, "secretAccessKey": SECRET, "sessionToken": SESSION, "endpoint": "https://r2.example.com",
         "bucket": "sbgpu-dev", "prefix": PREFIX, "purpose": purpose, "actions": list(s3.PURPOSE_ACTIONS[purpose]),
         "expiresAt": "2027-01-15T08:15:00.000Z"}
    a.update(over)
    return a


EXPIRES = 1_800_000_000 + 15 * 60  # (2027-01-15T08:15:00Z is NOW + 15 minutes)


class SigV4(unittest.TestCase):
    """AWS's S3 SigV4 header-signing examples (Signature Version 4, 'Examples: Signature calculations')."""

    S = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
    D = "20130524T000000Z"
    H = "examplebucket.s3.amazonaws.com"
    E = s3.EMPTY_SHA256

    def sig(self, method, path, params, headers, payload):
        return s3.signature(self.S, method, path, params, headers, payload, self.D, "us-east-1", "s3")

    def test_get_object(self):
        signed, sig = self.sig("GET", "/test.txt", {}, {"host": self.H, "range": "bytes=0-9",
                                                        "x-amz-content-sha256": self.E, "x-amz-date": self.D}, self.E)
        self.assertEqual(signed, "host;range;x-amz-content-sha256;x-amz-date")
        self.assertEqual(sig, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41")

    def test_put_object_with_an_encoded_key(self):
        body = b"Welcome to Amazon S3."
        p = hashlib.sha256(body).hexdigest()
        self.assertEqual(p, "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072")
        _, sig = self.sig("PUT", "/" + s3._quote("test$file.text", True), {}, {
            "date": "Fri, 24 May 2013 00:00:00 GMT", "host": self.H, "x-amz-content-sha256": p, "x-amz-date": self.D,
            "x-amz-storage-class": "REDUCED_REDUNDANCY"}, p)
        self.assertEqual(sig, "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd")

    def test_a_query_with_an_empty_value(self):
        _, sig = self.sig("GET", "/", {"lifecycle": ""}, {"host": self.H, "x-amz-content-sha256": self.E,
                                                          "x-amz-date": self.D}, self.E)
        self.assertEqual(sig, "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543")

    def test_a_sorted_query(self):
        _, sig = self.sig("GET", "/", {"prefix": "J", "max-keys": "2"}, {"host": self.H, "x-amz-content-sha256": self.E,
                                                                         "x-amz-date": self.D}, self.E)
        self.assertEqual(sig, "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7")

    def test_header_values_are_trimmed_and_their_spaces_folded(self):
        base = {"host": self.H, "x-amz-content-sha256": self.E, "x-amz-date": self.D}
        want = self.sig("GET", "/test.txt", {}, dict(base, range="bytes=0-9"), self.E)
        self.assertEqual(self.sig("GET", "/test.txt", {}, dict(base, range="  bytes=0-9 "), self.E), want)
        self.assertEqual(self.sig("GET", "/test.txt", {}, dict(base, **{"x-amz-meta-a": "a  b"}), self.E),
                         self.sig("GET", "/test.txt", {}, dict(base, **{"x-amz-meta-a": "a b"}), self.E))

    def test_the_authorization_header(self):
        h = s3.authorization("AKIAIOSFODNN7EXAMPLE", self.S, "GET", "/test.txt", {},
                             {"host": self.H, "range": "bytes=0-9", "x-amz-content-sha256": self.E,
                              "x-amz-date": self.D}, self.E, self.D, "us-east-1", "s3")
        self.assertEqual(h, "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, "
                            "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, "
                            "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41")


class CredentialChecks(unittest.TestCase):
    def refused(self, a, purpose="save", local=False):
        with self.assertRaises(s3.S3Error) as e:
            s3.credentials(a, purpose, now=NOW, local=local)
        self.assertEqual(e.exception.word, "credentials")

    def test_a_good_answer_is_taken_and_its_repr_hides_the_secrets(self):
        c = s3.credentials(answer(), "save", now=NOW)
        self.assertEqual((c.bucket, c.prefix, c.purpose, c.expires_at), ("sbgpu-dev", PREFIX, "save", EXPIRES))
        self.assertEqual((c.scheme, c.netloc), ("https", "r2.example.com"))
        self.assertEqual(repr(c), "Credentials(%s)" % AKID)  # (the access key id at most: no secret, token,
        self.assertEqual(str(c), repr(c))                     # prefix, purpose or expiry)
        self.assertFalse(hasattr(c, "__dict__"))

    def test_each_purpose_with_its_own_actions_only(self):
        # (control's table, @sbgpu/api storage.ts: a restore lists; a save and a final save also put and delete)
        self.assertEqual(s3.PURPOSE_ACTIONS, {"restore": ("get", "head", "list"), "save": ("get", "head", "list", "put"),
                                              "final": ("get", "head", "list", "put")})
        for purpose in ("restore", "save", "final"):
            self.assertEqual(s3.credentials(answer(purpose), purpose, now=NOW).actions, s3.PURPOSE_ACTIONS[purpose])
        self.refused(answer("save"), "restore")
        self.refused(answer("final"), "save")  # (the same actions: only the purpose tells them apart)
        self.refused(answer("save"), "final")
        self.refused(answer("restore", actions=["get", "head", "put"]), "restore")
        self.refused(answer("restore", actions=["head", "get", "list"]), "restore")
        self.refused(answer("save", actions=["get", "head", "list", "put", "delete"]))  # (a delete: never, since #239)
        self.refused(answer("final", actions=["get", "head", "list", "put", "delete"]), "final")
        self.refused(answer("save"), "delete")

    def test_exactly_the_fields(self):
        a = answer()
        del a["sessionToken"]
        self.refused(a)
        self.refused(dict(answer(), extra="x"))
        self.refused([answer()])

    def test_the_prefix_is_a_machines_exactly(self):
        for bad in (PREFIX[:-1], PREFIX + "b/", "p/prj_%s/m/" % ID, "/" + PREFIX, PREFIX.replace("prj_", "org_"),
                    "p/prj_%s/m/mbr_%s/mch_%s/" % (ID, "ABCDEFGHJK0123456789", ID), "p/prj_%s/m/mbr_%s/mch_%s/" % (ID, "i" * 20, ID),
                    "p/prj_%s/m/mbr_%s/" % (ID, ID), "p/prj_%s/m/mbr_%s/mbr_%s/" % (ID, ID, ID),
                    PREFIX.replace("/m/", "/../"), 7):
            self.refused(answer(prefix=bad))

    def test_the_endpoint(self):
        for bad in ("http://r2.example.com", "https://r2.example.com/bucket", "https://u:p@r2.example.com",
                    "https://r2.example.com?x=1", "https://r2.example.com#f", "ftp://r2.example.com", "https://",
                    "https://r2.example.com:99999", "https://r2.example.com%2f.evil", "file:///etc", "https://[::1",
                    "https://[zz]/"):  # (the last two: urlsplit itself refuses them, as a credentials word)
            self.refused(answer(endpoint=bad))
        self.assertEqual(s3.credentials(answer(endpoint="https://r2.example.com:8443/"), "save", now=NOW).netloc,
                         "r2.example.com:8443")

    def test_http_only_to_this_computer_and_only_in_local_mode(self):
        self.refused(answer(endpoint="http://127.0.0.1:9000"))
        for good in ("http://127.0.0.1:9000", "http://localhost:9000", "http://[::1]:9000"):
            self.assertEqual(s3.credentials(answer(endpoint=good), "save", now=NOW, local=True).scheme, "http")
        for bad in ("http://10.0.0.1:9000", "http://r2.example.com", "http://127.0.0.1.evil.com"):
            self.refused(answer(endpoint=bad), local=True)

    def test_the_expiry_within_the_purposes_lifetime(self):
        self.refused(answer(expiresAt="2027-01-15T08:00:00Z"))  # (NOW itself)
        self.refused(answer(expiresAt="2027-01-15T08:20:00Z"))  # (past 15 minutes and the slack)
        self.assertEqual(s3.credentials(answer(expiresAt="2027-01-15T08:16:59Z"), "save", now=NOW).expires_at,
                         NOW + 17 * 60 - 1)
        self.assertEqual(s3.credentials(answer("final", expiresAt="2027-01-15T09:00:00Z"), "final", now=NOW).expires_at,
                         NOW + 3600)
        self.refused(answer("final", expiresAt="2027-01-15T09:05:00Z"), "final")
        # (a restore's: an hour, @sagebrush's ruling Dec 3, so a long restore never outlives its credential)
        self.assertEqual(s3.credentials(answer("restore", expiresAt="2027-01-15T09:00:00Z"), "restore",
                                        now=NOW).expires_at, NOW + 3600)
        self.refused(answer("restore", expiresAt="2027-01-15T09:05:00Z"), "restore")
        # (strict calendar fields: each of these would normalize to a time inside the window)
        for bad in ("2027-01-15 08:15:00Z", "2027-01-15T08:15:00+00:00", "2027-02-30T08:15:00Z", 1800000900, "",
                    "2027-01-14T32:15:00Z", "2027-01-15T07:75:00Z", "2027-01-15T08:09:60Z", "2027-01-15T24:00:00Z",
                    "2027-01-00T08:10:00Z", "2027-13-01T08:10:00Z", "2027-01-32T08:10:00Z"):
            self.refused(answer(expiresAt=bad))

    def test_malformed_secrets_and_names(self):
        self.refused(answer(accessKeyId=""))
        self.refused(answer(accessKeyId="a b"))
        self.refused(answer(secretAccessKey="x\ny"))
        self.refused(answer(sessionToken="t" * 4097))
        self.refused(answer(bucket="Sbgpu"))
        self.refused(answer(bucket="a/b"))


class Recorder:
    """A transport that records each request and answers what a test says."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.calls = []

    def __call__(self, method, url, headers, body, timeout, limit):
        self.calls.append((method, url, headers, body, limit))
        a = self.answers.pop(0)
        if isinstance(a, Exception):
            raise a
        return a


class Client(unittest.TestCase):
    def client(self, *answers, purpose="save", now=NOW):
        rec = Recorder(*answers)
        return s3.S3(s3.credentials(answer(purpose), purpose, now=NOW), rec, now=lambda: now), rec

    def test_a_request_is_path_style_signed_and_carries_the_session_token(self):
        c, rec = self.client((200, {"etag": '"e1"'}, b"data"))
        self.assertEqual(c.get(BLOB), (b"data", '"e1"'))
        method, url, headers, body, limit = rec.calls[0]
        self.assertEqual((method, body, limit), ("GET", None, s3.CHUNK_MAX))
        self.assertEqual(url, "https://r2.example.com/sbgpu-dev/" + PREFIX + BLOB)
        self.assertEqual(headers["host"], "r2.example.com")
        self.assertEqual(headers["x-amz-security-token"], SESSION)
        self.assertEqual(headers["x-amz-date"], "20270115T080000Z")
        self.assertEqual(headers["x-amz-content-sha256"], s3.EMPTY_SHA256)
        self.assertTrue(headers["authorization"].startswith(
            "AWS4-HMAC-SHA256 Credential=%s/20270115/auto/s3/aws4_request, "
            "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=" % AKID))
        self.assertNotIn(SECRET, repr(headers))

    def test_only_the_prefixs_own_keys(self):
        c, rec = self.client()
        for bad in ("head", "HEAD/", "b/" + "AB" * 32, "b/" + "a" * 63, "s/snp_%s" % ID, "s/%s.json" % ID,
                    "../" + BLOB, "/" + BLOB, OTHER + BLOB, PREFIX + BLOB, "b/" + "ab" * 32 + "\n", None):
            with self.assertRaises(ValueError):
                c.get(bad)
            with self.assertRaises(ValueError):
                c.put(bad, b"x")
        with self.assertRaises(ValueError):
            c.list("")
        with self.assertRaises(ValueError):
            c.list(PREFIX)
        self.assertEqual(rec.calls, [])

    def test_no_delete_and_nothing_the_actions_dont_allow(self):
        # (this client never deletes, whatever a save's credential allows; a restore's can't put)
        self.assertFalse(hasattr(s3.S3, "delete"))
        c, rec = self.client(purpose="restore")
        with self.assertRaises(s3.S3Error) as e:
            c.put(BLOB, b"x")
        self.assertEqual(e.exception.word, "credentials")
        self.assertEqual(rec.calls, [])

    def test_an_expired_credential_is_not_used(self):
        c, rec = self.client(now=EXPIRES)
        with self.assertRaises(s3.S3Error) as e:
            c.head("HEAD")
        self.assertEqual(e.exception.word, "credentials")
        self.assertEqual(rec.calls, [])

    def test_the_failure_words(self):
        err = b"<Error><Code>AccessDenied</Code></Error>"
        for status, word in ((401, "credentials"), (403, "credentials"), (412, "conflict"), (500, "network"),
                             (501, "network"), (503, "network"), (599, "network"), (429, "network"),
                             (400, "unreadable"), (301, "unreadable")):
            c, _ = self.client((status, {}, err))
            with self.assertRaises(s3.S3Error) as e:
                c.get(BLOB)
            self.assertEqual((e.exception.word, e.exception.status), (word, status))
        c, _ = self.client(s3.S3Error("network", None, "OSError"))
        with self.assertRaises(s3.S3Error) as e:
            c.get(BLOB)
        self.assertEqual(e.exception.word, "network")

    def test_an_answer_past_its_bound_is_too_large(self):
        c, _ = self.client((200, {"etag": '"e"'}, b"x" * (s3.CHUNK_MAX + 1)))
        with self.assertRaises(s3.S3Error) as e:
            c.get(BLOB)
        self.assertEqual(e.exception.word, "too-large")
        c, _ = self.client((200, {"etag": '"e"'}, b"x" * 11))
        with self.assertRaises(s3.S3Error) as e:
            c.get(BLOB, limit=10)
        self.assertEqual(e.exception.word, "too-large")

    def test_a_gets_limit_only_lowers_the_ceiling(self):
        c, rec = self.client()
        for bad in (s3.CHUNK_MAX + 1, -1, 1.5, True, "10", None):
            with self.assertRaises(ValueError):
                c.get(BLOB, limit=bad)
        self.assertEqual(rec.calls, [])  # (refused before any request)
        c, rec = self.client((200, {"etag": '"e"'}, b"x"), (200, {"etag": '"e"'}, b""))
        c.get(BLOB, limit=s3.CHUNK_MAX)
        c.get(BLOB, limit=0)
        self.assertEqual([call[4] for call in rec.calls], [s3.CHUNK_MAX, 0])

    def test_unparseable_xml_is_a_word_not_an_exception(self):
        odd = b'<?xml version="1.0" encoding="x-no-such-encoding"?><Error><Code>X</Code></Error>'
        c, _ = self.client((403, {}, odd))
        with self.assertRaises(s3.S3Error) as e:
            c.get(BLOB)
        self.assertEqual(e.exception.word, "credentials")  # (by its status; the body's code just unread)
        c, _ = self.client((200, {}, odd.replace(b"Error", b"ListBucketResult")))
        with self.assertRaises(s3.S3Error) as e:
            c.list("b/")
        self.assertEqual(e.exception.word, "unreadable")

    def test_a_missing_object_is_none(self):
        missing = b'<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>'
        c, _ = self.client((404, {}, missing), (404, {}, b""))
        self.assertIsNone(c.get("HEAD"))
        self.assertIsNone(c.head("HEAD"))  # (a HEAD answer has no body to tell them apart)
        for other in (b"<Error><Code>NoSuchBucket</Code></Error>", b"", b"not xml"):  # (Codex #157 F3)
            c, _ = self.client((404, {}, other))
            with self.assertRaises(s3.S3Error) as e:
                c.get("HEAD")
            self.assertEqual((e.exception.word, e.exception.status), ("unreadable", 404))

    def test_head_needs_a_size_and_an_etag(self):
        for headers in ({"etag": '"e"'}, {"content-length": "x", "etag": '"e"'}, {"content-length": "3"},
                        {"content-length": "3", "etag": "e"}, {"content-length": "3", "etag": '"a"b"'},
                        {"content-length": "\u00b2", "etag": '"e"'}, {"content-length": "\u0663", "etag": '"e"'},
                        {"content-length": "1" * 16, "etag": '"e"'}):  # (Codex #157 F2: ASCII digits only)
            c, _ = self.client((200, headers, b""))
            with self.assertRaises(s3.S3Error) as e:
                c.head(BLOB)
            self.assertEqual(e.exception.word, "unreadable")

    def test_put_signs_the_payload_and_its_conditions(self):
        c, rec = self.client((200, {"etag": '"e2"'}, b""), (200, {"etag": '"e3"'}, b""))
        self.assertEqual(c.put("HEAD", b"snp", if_match='"e1"'), '"e2"')
        _, _, headers, body, _ = rec.calls[0]
        self.assertEqual(body, b"snp")
        self.assertEqual(headers["x-amz-content-sha256"], hashlib.sha256(b"snp").hexdigest())
        self.assertEqual(headers["if-match"], '"e1"')
        self.assertEqual(headers["content-length"], "3")
        self.assertIn("if-match;", headers["authorization"])
        self.assertEqual(c.put("HEAD", b"snp", if_none_match=True), '"e3"')
        self.assertEqual(rec.calls[1][2]["if-none-match"], "*")
        self.assertNotIn("if-match", rec.calls[1][2])

    def test_put_refusals(self):
        c, rec = self.client()
        with self.assertRaises(s3.S3Error) as e:
            c.put(BLOB, b"x" * (s3.CHUNK_MAX + 1))
        self.assertEqual(e.exception.word, "too-large")
        for kw in ({"if_match": '"e"', "if_none_match": True}, {"if_match": "e"}, {"if_match": '"e"\r\nx: y'}):
            with self.assertRaises(ValueError):
                c.put("HEAD", b"x", **kw)
        with self.assertRaises(s3.S3Error):
            c.put(BLOB, "text")
        self.assertEqual(rec.calls, [])

    def test_a_listing_refuses_keys_outside_the_prefix_and_bad_pages(self):
        def page(*keys, more=None):
            xml = '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>%s</IsTruncated>' % (
                "true" if more else "false")
            if more:
                xml += "<NextContinuationToken>%s</NextContinuationToken>" % more
            return (200, {}, (xml + "".join("<Contents><Key>%s</Key></Contents>" % k for k in keys)
                              + "</ListBucketResult>").encode())

        for bad in (page(OTHER + BLOB), page(PREFIX + SNAP), page(PREFIX + "b/x"), page(PREFIX + "b/../HEAD"),
                    (200, {}, b"<Error/>"), (200, {}, b"not xml"),
                    (200, {}, b"<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>"),
                    (200, {}, b"<ListBucketResult><IsTruncated>maybe</IsTruncated></ListBucketResult>"),
                    page(PREFIX + BLOB, more="t" * 1025),
                    # (Codex #157 F4: no truncation flag with a token, or none at all; a token with "false")
                    (200, {}, ("<ListBucketResult><Contents><Key>%s</Key></Contents><NextContinuationToken>t"
                               "</NextContinuationToken></ListBucketResult>" % (PREFIX + BLOB)).encode()),
                    (200, {}, b"<ListBucketResult></ListBucketResult>"),
                    (200, {}, b"<ListBucketResult><IsTruncated>false</IsTruncated><NextContinuationToken>t"
                              b"</NextContinuationToken></ListBucketResult>")):  # (a continuation token past its 1024-byte cap)
            c, _ = self.client(bad)
            with self.assertRaises(s3.S3Error) as e:
                c.list("b/")
            self.assertEqual(e.exception.word, "unreadable")
        c, rec = self.client(page(PREFIX + BLOB, more="t1"), page(PREFIX + "b/" + "cd" * 32))
        self.assertEqual(c.list("b/"), [BLOB, "b/" + "cd" * 32])
        self.assertEqual(rec.calls[0][1], "https://r2.example.com/sbgpu-dev?list-type=2&prefix=p%%2Fprj_%s%%2Fm%%2Fmbr_%s%%2Fmch_%s%%2Fb%%2F"
                         % (ID, ID, ID))
        self.assertIn("continuation-token=t1&", rec.calls[1][1])


class RealTransport(unittest.TestCase):
    """TESTS #157 T1: the real transport never follows a redirect, which would re-send the Authorization header and
    the session token to wherever the Location points."""

    def server(self, status, location=None):
        seen = []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                seen.append((self.path, dict(self.headers)))
                self.send_response(status)
                if location:
                    self.send_header("location", location)
                self.send_header("content-length", "0")
                self.end_headers()
        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return "http://127.0.0.1:%d" % srv.server_address[1], seen

    def test_a_garbled_status_line_is_a_network_failure(self):
        import socket
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        self.addCleanup(srv.close)

        def answer_garbage():
            conn, _ = srv.accept()
            with conn:
                conn.recv(65536)
                conn.sendall(b"NOT-HTTP garbage\r\n\r\n")
        threading.Thread(target=answer_garbage, daemon=True).start()
        a = answer(endpoint="http://127.0.0.1:%d" % srv.getsockname()[1], bucket="sbgpu-local")
        c = s3.S3(s3.credentials(a, "save", now=NOW, local=True), now=lambda: NOW)
        with self.assertRaises(s3.S3Error) as e:
            c.get(BLOB)
        self.assertEqual(e.exception.word, "network")

    def raw(self, reply):
        """An endpoint that answers one request with `reply` (bytes) and closes."""
        import socket
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        self.addCleanup(srv.close)

        def serve():
            conn, _ = srv.accept()
            with conn:
                conn.recv(65536)
                conn.sendall(reply)
        threading.Thread(target=serve, daemon=True).start()
        a = answer(endpoint="http://127.0.0.1:%d" % srv.getsockname()[1], bucket="sbgpu-local")
        return s3.S3(s3.credentials(a, "save", now=NOW, local=True), now=lambda: NOW)

    def test_a_body_cut_short_is_a_network_failure(self):
        # (Codex #157 F1: 9 bytes declared, 3 sent, then the connection closes)
        c = self.raw(b'HTTP/1.1 200 OK\r\nContent-Length: 9\r\nETag: "e1"\r\nConnection: close\r\n\r\nabc')
        with self.assertRaises(s3.S3Error) as e:
            c.get(BLOB)
        self.assertEqual(e.exception.word, "network")
        c = self.raw(b'HTTP/1.1 200 OK\r\nContent-Length: 3\r\nETag: "e1"\r\nConnection: close\r\n\r\nabc')
        self.assertEqual(c.get(BLOB), (b"abc", '"e1"'))

    def test_a_redirect_is_refused_and_nothing_reaches_its_target(self):
        target, target_seen = self.server(200)
        for code in (301, 302, 303, 307, 308):
            origin, origin_seen = self.server(code, target + "/sbgpu-local/" + PREFIX + BLOB)
            a = answer(endpoint=origin, bucket="sbgpu-local")
            c = s3.S3(s3.credentials(a, "save", now=NOW, local=True), now=lambda: NOW)
            with self.assertRaises(s3.S3Error) as e:
                c.get(BLOB)
            self.assertEqual((e.exception.word, e.exception.status), ("unreadable", code))
            self.assertEqual(len(origin_seen), 1)
            self.assertIn(SESSION, origin_seen[0][1].values())  # (the origin did get the signed request)
        self.assertEqual(target_seen, [])  # (and the redirect's target got nothing: no token, no signature)


class AgainstTheStub(unittest.TestCase):
    """The client against the stub, which checks every signature and the credential's scope."""

    def setUp(self):
        self.stub = Stub("sbgpu-local", verify=(AKID, SECRET), scope=(PREFIX, s3.PURPOSE_ACTIONS["save"]), page=3)
        self.stub.start()
        self.addCleanup(self.stub.stop)

    def client(self, purpose="save", prefix=PREFIX, secret=SECRET):
        a = answer(purpose, endpoint=self.stub.endpoint, bucket="sbgpu-local", prefix=prefix, secretAccessKey=secret)
        return s3.S3(s3.credentials(a, purpose, now=NOW, local=True), now=lambda: NOW)

    def test_put_get_head_and_the_conditional_head(self):
        c = self.client()
        self.assertIsNone(c.get("HEAD"))
        etag = c.put(BLOB, b"chunk")
        self.assertEqual(c.get(BLOB), (b"chunk", etag))
        self.assertEqual(c.head(BLOB), (5, etag))
        first = c.put("HEAD", b"snp_1", if_none_match=True)
        with self.assertRaises(s3.S3Error) as e:
            c.put("HEAD", b"snp_2", if_none_match=True)  # (another writer was first)
        self.assertEqual(e.exception.word, "conflict")
        second = c.put("HEAD", b"snp_2", if_match=first)
        with self.assertRaises(s3.S3Error) as e:
            c.put("HEAD", b"snp_3", if_match=first)  # (HEAD moved since it was read)
        self.assertEqual(e.exception.word, "conflict")
        self.assertEqual(c.get("HEAD"), (b"snp_2", second))

    def test_a_listing_over_pages(self):
        c = self.client()
        blobs = sorted("b/" + ("%02x" % i) * 32 for i in range(7))
        for b in blobs:
            c.put(b, b"x")
        c.put(SNAP, b"{}")
        self.assertEqual(c.list("b/"), blobs)
        self.assertEqual(c.list("s/"), [SNAP])
        self.assertEqual(sum(1 for m, k in self.stub.requests if m == "GET" and k is None), 3 + 1)

    def test_a_signature_for_another_service_or_region_is_refused(self):
        real = s3.authorization
        for over in ({"service": "sqs"}, {"region": "us-east-1"}):  # (Codex #157 F5)
            with unittest.mock.patch.object(s3, "authorization", lambda *a, **k: real(*a, **dict(k, **over))):
                with self.assertRaises(s3.S3Error) as e:
                    self.client().get(BLOB)
            self.assertEqual(e.exception.word, "credentials", over)
        self.assertIsNone(self.client().get(BLOB))  # (and the real scope is taken)

    def test_a_wrong_secret_is_refused(self):
        with self.assertRaises(s3.S3Error) as e:
            self.client(secret="w" * 40).get(BLOB)
        self.assertEqual(e.exception.word, "credentials")

    def test_the_stub_refuses_another_prefix_like_a_scoped_credential(self):
        with self.assertRaises(s3.S3Error) as e:
            self.client(prefix=OTHER).put(BLOB, b"x")
        self.assertEqual(e.exception.word, "credentials")
        self.assertEqual(self.stub.objects, {})

    def test_the_stub_refuses_a_tampered_payload_and_delete(self):
        import urllib.request
        c = self.client()
        real = s3.http_transport

        def tamper(method, url, headers, body, timeout, limit):
            return real(method, url, headers, b"evil" if body else body, timeout, limit)

        c.transport = tamper
        with self.assertRaises(s3.S3Error) as e:
            c.put(BLOB, b"good")
        self.assertEqual(e.exception.word, "credentials")
        self.assertEqual(self.stub.objects, {})
        req = urllib.request.Request(self.stub.endpoint + "/sbgpu-local/" + PREFIX + BLOB, method="DELETE")
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(req, timeout=5)
        e.exception.close()
        self.assertEqual(e.exception.code, 403)

    def test_local_mode_accepts_any_signed_request(self):
        stub = Stub("sbgpu-local").start()
        self.addCleanup(stub.stop)
        a = answer(endpoint=stub.endpoint, bucket="sbgpu-local", secretAccessKey="any" * 10)
        c = s3.S3(s3.credentials(a, "save", now=NOW, local=True), now=lambda: NOW)
        etag = c.put(BLOB, b"x")
        self.assertEqual(c.head(BLOB), (1, etag))


if __name__ == "__main__":
    unittest.main()
