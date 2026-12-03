"""The agent's S3 client for its member's storage prefix (the storage data plane, design r2, SEC DESIGN CLEAR S1-S6):
SigV4 signed with hashlib and hmac, path-style requests to the endpoint control names, https only (http only to a
loopback host, in local mode), bounded responses, explicit timeouts.  The transport is injectable so tests run
without a network.

What it can reach is closed, as control's own key builders (@sbgpu/api storage.ts) are:
  - keys are only HEAD, b/<64 hex> and s/<snapshot id>.json under the credential's prefix (S3), and a listing is
    only of b/ or s/;
  - it has no delete, and asks for nothing a credential's actions don't allow;
  - credentials (POST /v1/agent/storage-credentials) are checked before use and held in memory only: never on disk,
    never in the member's environment, never logged (the access key id at most).
A failure is an S3Error carrying one of save-status's fixed words: credentials, network, conflict, too-large, or
unreadable (an answer that isn't what S3 sends)."""

import calendar
import datetime
import hashlib
import hmac
import http.client
import ipaddress
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

REGION = "auto"  # (R2's; any S3 endpoint takes the region it is given in local mode)
SERVICE = "s3"
TIMEOUT_S = 60
CHUNK_MAX = 32 * 1024 * 1024  # bytes: a blob is one chunk of a file, one PUT
LIST_MAX = 1024 * 1024  # bytes of one ListObjectsV2 page
SMALL_MAX = 64 * 1024  # bytes of an error body, a HEAD's or a PUT's answer
LIST_PAGES_MAX = 10_000  # (1000 keys a page: past the design's file-count cap, with room)

# The credential's checks (@sbgpu/api storage.ts and ids.ts)
PURPOSE_ACTIONS = {"restore": ("get", "head", "list"), "save": ("get", "head", "list", "put"),
                   "final": ("get", "head", "list", "put")}  # (no delete: @sbgpu/api #239, a pod can't destroy its saves)
# (a restore's is an hour, as a final save's: @sagebrush's ruling Dec 3, a restore outliving a 15-minute credential
#  fails partway; it stays read-only and scoped to the one repository.  @sbgpu/api STORAGE_RESTORE_TTL_MS, with
#  control's mint, follows this agent)
TTL_MAX_S = {"restore": 60 * 60, "save": 15 * 60, "final": 60 * 60}
CLOCK_SLACK_S = 120
_ID = "[0-9abcdefghjkmnpqrstvwxyz]{20}"
PREFIX_RE = re.compile(r"\Ap/prj_%s/m/mbr_%s/mch_%s/\Z" % (_ID, _ID, _ID))
KEY_RE = re.compile(r"\A(?:HEAD|b/[0-9a-f]{64}|s/snp_%s\.json)\Z" % _ID)
ACCESS_KEY_RE = re.compile(r"\A[A-Za-z0-9_-]{1,128}\Z")
SECRET_RE = re.compile(r"\A[A-Za-z0-9_+/=-]{1,256}\Z")
SESSION_RE = re.compile(r"\A[A-Za-z0-9_+/=.-]{1,4096}\Z")
BUCKET_RE = re.compile(r"\A[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\Z")
ETAG_RE = re.compile(r'\A"[!#-~]{1,128}"\Z')  # (a quoted entity tag, printable ASCII without '"')
LENGTH_RE = re.compile(r"\A[0-9]{1,15}\Z")
ISO_RE = re.compile(r"\A(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z\Z")
EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()


class S3Error(Exception):
    """A refused or failed storage call.  `word` is save-status's fixed word; `status` the HTTP status or None."""

    def __init__(self, word, status, message):
        Exception.__init__(self, "%s: %s" % (word, message))
        self.word = word
        self.status = status


def loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _iso_seconds(s):
    """Seconds since the epoch of an ISO time, or None.  Strict: every field must be in its calendar range (no hour
    32 or minute 75 normalized into another time), so only what control could have written is taken."""
    m = ISO_RE.match(s) if isinstance(s, str) else None
    if not m:
        return None
    try:
        t = datetime.datetime(int(m[1]), int(m[2]), int(m[3]), int(m[4]), int(m[5]), int(m[6]),
                              tzinfo=datetime.timezone.utc)
    except (ValueError, OverflowError):
        return None
    return calendar.timegm(t.utctimetuple())


class Credentials:
    """One checked credential.  Its repr shows the access key id only (the most a log may hold)."""

    __slots__ = ("access_key_id", "_secret", "_session", "scheme", "netloc", "bucket", "prefix", "purpose",
                 "actions", "expires_at")

    def __repr__(self):
        return "Credentials(%s)" % self.access_key_id


def credentials(answer, purpose, now=None, local=False):
    """The route's answer checked for `purpose`, or S3Error('credentials').  `local` admits an http endpoint on this
    computer (local mode); otherwise the endpoint must be https."""
    now = time.time() if now is None else now

    def bad(why):
        return S3Error("credentials", None, why)

    want = ("accessKeyId", "secretAccessKey", "sessionToken", "endpoint", "bucket", "prefix", "purpose", "actions",
            "expiresAt")
    if not isinstance(answer, dict) or sorted(answer) != sorted(want):
        raise bad("not exactly a storage credential")
    if purpose not in PURPOSE_ACTIONS or answer["purpose"] != purpose:
        raise bad("not for the purpose asked")
    if not isinstance(answer["actions"], list) or tuple(answer["actions"]) != PURPOSE_ACTIONS[purpose]:
        raise bad("not the purpose's actions")
    for field, pattern in (("accessKeyId", ACCESS_KEY_RE), ("secretAccessKey", SECRET_RE),
                           ("sessionToken", SESSION_RE), ("bucket", BUCKET_RE), ("prefix", PREFIX_RE)):
        if not isinstance(answer[field], str) or not pattern.match(answer[field]):
            raise bad("a malformed %s" % field)
    endpoint = answer["endpoint"]
    try:
        u = urllib.parse.urlsplit(endpoint) if isinstance(endpoint, str) and len(endpoint) <= 512 else None
    except ValueError:  # (a malformed authority, such as an unclosed "[")
        u = None
    try:
        port_ok = u is not None and (u.port is None or 0 < u.port < 65536)
    except ValueError:
        port_ok = False
    if (u is None or not port_ok or not u.hostname or u.username or u.password or u.path not in ("", "/")
            or u.query or u.fragment or "%" in endpoint or "\\" in endpoint):
        raise bad("a malformed endpoint")
    if not (u.scheme == "https" or (local and u.scheme == "http" and loopback(u.hostname))):
        raise bad("the endpoint must be https")
    expires = _iso_seconds(answer["expiresAt"])
    if expires is None or expires <= now or expires > now + TTL_MAX_S[purpose] + CLOCK_SLACK_S:
        raise bad("an expiry outside the purpose's lifetime")
    c = Credentials()
    c.access_key_id, c._secret, c._session = answer["accessKeyId"], answer["secretAccessKey"], answer["sessionToken"]
    c.scheme, c.netloc = u.scheme, u.netloc.lower()
    c.bucket, c.prefix, c.purpose = answer["bucket"], answer["prefix"], purpose
    c.actions, c.expires_at = PURPOSE_ACTIONS[purpose], expires
    return c


# ---------------------------------------------------------------- SigV4

def _quote(s, slash_ok):
    """S3's URI encoding: everything but RFC 3986's unreserved characters (and "/" in a path)."""
    return urllib.parse.quote(s, safe="-_.~" + ("/" if slash_ok else ""))


def canonical_query(params):
    return "&".join("%s=%s" % (_quote(k, False), _quote(v, False)) for k, v in sorted(params.items()))


def _hmac(key, msg):
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def signing_key(secret, date, region=REGION, service=SERVICE):
    k = _hmac(("AWS4" + secret).encode("utf-8"), date)
    for part in (region, service, "aws4_request"):
        k = _hmac(k, part)
    return k


def signature(secret, method, path, params, headers, payload_sha256, amz_date, region=REGION, service=SERVICE):
    """(signed header names, the hex signature) of one request.  `headers` are the signed ones, by name; `path` is
    already URI-encoded."""
    names = sorted(h.lower() for h in headers)
    lowered = {h.lower(): " ".join(str(v).strip().split()) for h, v in headers.items()}
    signed = ";".join(names)
    canonical = "\n".join([method, path, canonical_query(params),
                           "".join("%s:%s\n" % (n, lowered[n]) for n in names), signed, payload_sha256])
    scope = "%s/%s/%s/aws4_request" % (amz_date[:8], region, service)
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical.encode("utf-8")).hexdigest()])
    return signed, hmac.new(signing_key(secret, amz_date[:8], region, service), to_sign.encode("utf-8"),
                            hashlib.sha256).hexdigest()


def authorization(access_key_id, secret, method, path, params, headers, payload_sha256, amz_date, region=REGION,
                  service=SERVICE):
    signed, sig = signature(secret, method, path, params, headers, payload_sha256, amz_date, region, service)
    return "AWS4-HMAC-SHA256 Credential=%s/%s/%s/%s/aws4_request, SignedHeaders=%s, Signature=%s" % (
        access_key_id, amz_date[:8], region, service, signed, sig)


# ---------------------------------------------------------------- the transport

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(newurl, code, "storage doesn't redirect", headers, fp)


def http_transport(method, url, headers, body, timeout, limit):
    """(status, {lowercased header: value}, body bytes up to limit + 1) of one request; no redirects followed.  The
    client has already checked the URL's scheme and host against its credential."""
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        r = urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        r = e
    except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException) as e:
        raise S3Error("network", None, type(e).__name__)  # (BadStatusLine and the like included)
    try:
        data = r.read(limit + 1) if r.fp else b""
        headers = {k.lower(): v for k, v in r.headers.items()}
        declared = headers.get("content-length")
        if method != "HEAD" and declared is not None and len(data) <= limit and \
                (not LENGTH_RE.match(declared) or int(declared) != len(data)):
            raise S3Error("network", None, "an answer cut short")  # (or a length that isn't one)
        return r.status if hasattr(r, "status") else r.code, headers, data
    except (OSError, http.client.HTTPException) as e:
        raise S3Error("network", None, type(e).__name__)
    finally:
        r.close()


# ---------------------------------------------------------------- the client

def _error_code(data):
    try:
        root = ET.fromstring(data)
    except (ET.ParseError, LookupError, ValueError):  # (an unknown encoding is a LookupError)
        return ""
    code = root.findtext("Code") if root.tag == "Error" else None
    return code if isinstance(code, str) and len(code) <= 64 else ""


class S3:
    """The member's prefix, through one credential.  `now` is the wall clock for signatures (seconds)."""

    def __init__(self, creds, transport=http_transport, now=time.time, timeout=TIMEOUT_S):
        if not isinstance(creds, Credentials):
            raise TypeError("checked Credentials only")
        self.creds = creds
        self.transport = transport
        self.now = now
        self.timeout = timeout

    def _key(self, key):
        if not isinstance(key, str) or not KEY_RE.match(key):
            raise ValueError("not a storage key: HEAD, b/<sha256> or s/<snapshot id>.json")
        return self.creds.prefix + key

    def _request(self, action, method, key, params=None, body=b"", extra=None, limit=SMALL_MAX):
        c = self.creds
        if action not in c.actions:
            raise S3Error("credentials", None, "this credential can't %s" % action)
        now = self.now()
        if now >= c.expires_at:
            raise S3Error("credentials", None, "the credential has expired")
        path = "/" + _quote(c.bucket, False) + ("/" + _quote(key, True) if key is not None else "")
        params = params or {}
        amz_date = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now))
        payload = hashlib.sha256(body).hexdigest() if body else EMPTY_SHA256
        signed = {"host": c.netloc, "x-amz-content-sha256": payload, "x-amz-date": amz_date,
                  "x-amz-security-token": c._session}
        signed.update(extra or {})
        headers = dict(signed)
        headers["authorization"] = authorization(c.access_key_id, c._secret, method, path, params, signed, payload,
                                                 amz_date)
        if method == "PUT":
            headers["content-length"] = str(len(body))
        url = "%s://%s%s%s" % (c.scheme, c.netloc, path, "?" + canonical_query(params) if params else "")
        status, rheaders, data = self.transport(method, url, headers, body if method == "PUT" else None,
                                                self.timeout, limit)
        if len(data) > limit:
            raise S3Error("too-large", status, "the answer is over %d bytes" % limit)
        return status, rheaders, data

    def _fail(self, status, data):
        code = _error_code(data)
        if status in (401, 403):
            return S3Error("credentials", status, code or "refused")
        if status == 412:
            return S3Error("conflict", status, code or "precondition failed")
        if 500 <= status <= 599 or status == 429:
            return S3Error("network", status, code or "storage unavailable")
        return S3Error("unreadable", status, code or "unexpected answer")

    def get(self, key, limit=CHUNK_MAX):
        """(bytes, etag) of the object, or None if there is none.  `limit` may only lower the 32 MiB ceiling."""
        if type(limit) is not int or not 0 <= limit <= CHUNK_MAX:
            raise ValueError("a GET's limit is a whole number of bytes, at most CHUNK_MAX")
        status, headers, data = self._request("get", "GET", self._key(key), limit=limit)
        if status == 404 and _error_code(data) == "NoSuchKey":
            return None  # (only a missing object: NoSuchBucket and the rest are failures)
        if status != 200:
            raise self._fail(status, data)
        return data, self._etag(headers)

    def head(self, key):
        """(size, etag) of the object, or None if there is none."""
        status, headers, data = self._request("head", "HEAD", self._key(key))
        if status == 404:
            return None
        if status != 200:
            raise self._fail(status, data)
        size = headers.get("content-length", "")
        if not LENGTH_RE.match(size):  # (ASCII digits only: str.isdigit takes "²")
            raise S3Error("unreadable", status, "no size")
        return int(size), self._etag(headers)

    def put(self, key, body, if_match=None, if_none_match=False):
        """The new object's etag.  `if_match` (an etag) or `if_none_match` (no object yet) makes it conditional: a
        precondition that fails is S3Error('conflict'), and nothing is written."""
        if not isinstance(body, bytes) or len(body) > CHUNK_MAX:
            raise S3Error("too-large", None, "a PUT is one chunk of at most %d bytes" % CHUNK_MAX)
        if if_match is not None and if_none_match:
            raise ValueError("one precondition at most")
        extra = {}
        if if_match is not None:
            if not isinstance(if_match, str) or not ETAG_RE.match(if_match):
                raise ValueError("not an etag")
            extra["if-match"] = if_match
        elif if_none_match:
            extra["if-none-match"] = "*"
        status, headers, data = self._request("put", "PUT", self._key(key), body=body, extra=extra)
        if status != 200:
            raise self._fail(status, data)
        return self._etag(headers)

    def list(self, sub):
        """Every key under the prefix's b/ or s/, relative to the prefix, in S3's order."""
        if sub not in ("b/", "s/"):
            raise ValueError("a listing is of b/ or s/ only")
        want = self.creds.prefix + sub
        keys, token = [], None
        for _ in range(LIST_PAGES_MAX):
            params = {"list-type": "2", "prefix": want}
            if token is not None:
                params["continuation-token"] = token
            status, _, data = self._request("list", "GET", None, params=params, limit=LIST_MAX)
            if status != 200:
                raise self._fail(status, data)
            page, token = self._page(data, want)
            keys.extend(page)
            if token is None:
                return keys
        raise S3Error("too-large", None, "more than %d pages" % LIST_PAGES_MAX)

    def _page(self, data, want):
        try:
            root = ET.fromstring(data)
        except (ET.ParseError, LookupError, ValueError):
            raise S3Error("unreadable", 200, "a listing that isn't XML")
        ns = root.tag[: root.tag.index("}") + 1] if root.tag.startswith("{") else ""
        if root.tag != ns + "ListBucketResult":
            raise S3Error("unreadable", 200, "not a listing")
        keys = []
        for item in root.findall(ns + "Contents"):
            full = item.findtext(ns + "Key")
            rel = full[len(self.creds.prefix):] if isinstance(full, str) and full.startswith(want) else None
            if rel is None or not KEY_RE.match(rel):
                raise S3Error("unreadable", 200, "a listed key outside the prefix's own")
            keys.append(rel)
        truncated = root.findtext(ns + "IsTruncated")
        token = root.find(ns + "NextContinuationToken")
        if truncated == "false" and token is None:
            return keys, None
        if truncated == "true":
            token = root.findtext(ns + "NextContinuationToken")
            if not isinstance(token, str) or not token or len(token) > 1024:
                raise S3Error("unreadable", 200, "a truncated listing with no token")
            return keys, token
        raise S3Error("unreadable", 200, "a listing without a truncation flag, or a token it doesn't call for")

    @staticmethod
    def _etag(headers):
        etag = headers.get("etag", "")
        if not ETAG_RE.match(etag):
            raise S3Error("unreadable", None, "no etag")
        return etag
