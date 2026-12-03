"""The agent's relay leg (sbgpu_agent/relayclient.py) against a fake relay (a minimal WebSocket server here), and the
machine's stop on every path (main.serve; SEC ruling, Nov 24): a stop command, a revoke command, a refused heartbeat,
the relay's revoked, a relay close 4403, SIGTERM and an error all stop the terminals and, in container mode, call
stop_everything once; in VM mode, never.
"""

import asyncio
import base64
import hashlib
import inspect
import json
import os
import signal
import struct
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sbgpu_agent import main, relayclient as R  # noqa: E402
from sbgpu_agent.control import Control  # noqa: E402

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MBR = "mbr_" + "a" * 20


class FakeRelay:
    """Accepts WebSocket upgrades on /api/relay/v1/peer; records each leg's messages; sends what a test says."""

    def __init__(self, status=101, auto_pong=True):
        self.status = status
        self.auto_pong = auto_pong
        self.legs = []
        self.connected = asyncio.Event()

    async def start(self):
        self.server = await asyncio.start_server(self.handle, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        self.url = "ws://127.0.0.1:%d/api/relay/v1/peer?machine=mch_1" % self.port
        return self

    async def stop(self):
        for leg in self.legs:
            leg.writer.close()
        self.server.close()
        await self.server.wait_closed()

    async def handle(self, reader, writer):
        head = await reader.readuntil(b"\r\n\r\n")
        key = [l.split(":", 1)[1].strip() for l in head.decode().split("\r\n") if l.lower().startswith("sec-websocket-key:")][0]
        if self.status != 101:
            writer.write(b"HTTP/1.1 %d No\r\ncontent-length: 0\r\n\r\n" % self.status)
            await writer.drain()
            writer.close()
            return
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
        writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      "Sec-WebSocket-Accept: %s\r\n\r\n" % accept).encode())
        leg = FakeLeg(reader, writer, self)
        self.legs.append(leg)
        self.connected.set()
        await leg.read_loop()


class FakeLeg:
    def __init__(self, reader, writer, relay=None):
        self.reader, self.writer, self.relay = reader, writer, relay
        self.msgs = []
        self.closed = None
        self.reason = None
        self.got = asyncio.Event()

    async def read_loop(self):
        try:
            while True:
                b0, b1 = await self.reader.readexactly(2)
                n = b1 & 0x7F
                if n == 126:
                    n = struct.unpack(">H", await self.reader.readexactly(2))[0]
                elif n == 127:
                    n = struct.unpack(">Q", await self.reader.readexactly(8))[0]
                key = await self.reader.readexactly(4)
                data = bytearray(await self.reader.readexactly(n))
                for i in range(n):
                    data[i] ^= key[i % 4]
                op = b0 & 0x0F
                if op == 0x8:
                    self.closed = struct.unpack(">H", bytes(data[:2]))[0] if n >= 2 else 1005
                    self.reason = bytes(data[2:]).decode()
                    self.got.set()
                    return
                if op == 0x1:
                    text = data.decode()
                    self.msgs.append(text)
                    if text == '{"relay":"ping"}' and self.relay is not None and self.relay.auto_pong:
                        self.send('{"relay":"pong"}')
                    self.got.set()
        except (asyncio.IncompleteReadError, ConnectionError):
            if self.closed is None:
                self.closed = 1006
            self.got.set()

    def send(self, text):
        data = text.encode()
        n = len(data)
        head = bytes([0x81, n]) if n < 126 else bytes([0x81, 126]) + struct.pack(">H", n) if n < 65536 else bytes([0x81, 127]) + struct.pack(">Q", n)
        self.writer.write(head + data)

    def close(self, code, reason=""):
        payload = struct.pack(">H", code) + reason.encode()
        self.writer.write(bytes([0x88, len(payload)]) + payload)

    def json(self):
        return [json.loads(m) for m in self.msgs if m.startswith("{")]

    async def until(self, f, timeout=5):
        end = asyncio.get_running_loop().time() + timeout
        while not f():
            if asyncio.get_running_loop().time() > end:
                return False
            await asyncio.sleep(0.01)
        return True


def aio(fn):
    def run(self):
        return asyncio.run(fn(self))
    run.__name__ = fn.__name__
    return run


class Host:
    """A Terminals stand-in: records page messages and departures."""

    def __init__(self, client):
        self.client = client
        self.messages = []
        self.gone = []

    def page_message(self, p, msg):
        self.messages.append((p.gen, msg))
        if msg.get("t") == "echo":
            p.send({"t": "echoed", "x": msg.get("x")})

    def page_gone(self, p):
        self.gone.append(p.gen)

    def stop_all(self):
        pass


async def no_sleep(s):
    await asyncio.sleep(0.005)


def client_for(relay, tokens=None):
    tokens = tokens if tokens is not None else ["tok-1"]
    issued = []

    def token():
        t = tokens[min(len(issued), len(tokens) - 1)]
        issued.append(t)
        return t
    c = R.RelayClient(relay.url, token, Host, main.proctree.LoopTimers(), sleep=no_sleep, rnd=lambda: 0.0)
    c.issued = issued
    return c


class ParseTest(unittest.TestCase):
    def test_controls_strict(self):
        self.assertEqual(R.parse_control('{"relay":"ready","inc":2}'), {"relay": "ready", "inc": 2})
        self.assertEqual(R.parse_control('{"relay":"page-open","conn":"c1","chan":"terminal","gen":3,"mbr":"%s"}' % MBR)["gen"], 3)
        for bad in ('{"relay":"ready"}', '{"relay":"ready","inc":2,"x":1}', '{"relay":"ready","inc":2.0}', '{"relay": "pong"}',
                    '{"relay":"page-open","conn":"c1","chan":"kernel","gen":3,"mbr":"%s"}' % MBR,
                    '{"relay":"page-open","conn":"c1","chan":"terminal","gen":0,"mbr":"%s"}' % MBR,
                    '{"relay":"page-open","conn":"c1","chan":"terminal","gen":3,"mbr":"x"}',
                    '{"relay":"nope"}', '{"relay":"pong","relay":"pong"}', '{"relay":"receipt","r":"short","upto":1}',
                    '{"relay":"pong" }', '{"relay":"ready", "inc":2}', '{"relay":"ready","inc":02}', '{"relay":"ready","inc":2}\n'):
            with self.assertRaises(R.ControlError, msg=bad):
                R.parse_control(bad)

    def test_prefix_and_urls(self):
        self.assertEqual(R.split_prefix('7\n{"t":"x"}'), (7, '{"t":"x"}'))
        for bad in ("0\n{}", "07\n{}", "{}", "7{}"):
            with self.assertRaises(R.ControlError):
                R.split_prefix(bad)
        self.assertEqual(R.check_relay_url("wss://api.example.com/api/relay/v1/peer?machine=mch_1")[3], True)
        for bad in ("ws://api.example.com/api/relay/v1/peer", "https://api.example.com/api/relay/v1/peer",
                    "wss://api.example.com/other", "wss://u:p@api.example.com/api/relay/v1/peer", "wss:///api/relay/v1/peer"):
            with self.assertRaises(ValueError, msg=bad):
                R.check_relay_url(bad)
        self.assertEqual(R.check_relay_url("ws://127.0.0.1:9/api/relay/v1/peer")[3], False)

    def test_backoff(self):
        self.assertEqual([R.backoff_ms(a, lambda: 0.5) for a in (0, 1, 2, 6, 30)], [1000, 2000, 4000, 60000, 60000])


class ClientTest(unittest.TestCase):
    @aio
    async def test_hello_first_then_ready_pages_receipts_and_pings(self):
        relay = await FakeRelay().start()
        c = client_for(relay)
        stop = asyncio.Event()
        run = asyncio.ensure_future(c.run(stop))
        try:
            await asyncio.wait_for(relay.connected.wait(), 5)
            leg = relay.legs[0]
            self.assertTrue(await leg.until(lambda: leg.msgs))
            self.assertEqual(leg.msgs[0], '{"t":"hello","token":"tok-1"}')
            leg.send('{"relay":"ready","inc":4}')
            self.assertTrue(await leg.until(lambda: c.incarnation == 4))
            leg.send('{"relay":"page-open","conn":"c1","chan":"terminal","gen":1,"mbr":"%s"}' % MBR)
            leg.send('1\n{"t":"echo","x":5}')
            self.assertTrue(await leg.until(lambda: '1\n{"t":"echoed","x":5}' in leg.msgs))
            leg.send('{"relay":"receipt","r":"%s","upto":99}' % ("R" * 22))
            self.assertTrue(await leg.until(lambda: {"relay": "ack", "r": "R" * 22} in leg.json()))
            # (a message for a page over the terminal's cap, within the leg's: that page is closed, the leg goes on)
            frame = '{"t":"x","pad":"%s"}'
            body = frame % ("y" * (R.TERMINAL_FRAME + 4 - len(frame % "")))
            self.assertEqual(len(body), R.TERMINAL_FRAME + 4)
            leg.send("1\n" + body)
            self.assertTrue(await leg.until(lambda: {"relay": "close", "gen": 1} in leg.json()))
            self.assertIsNone(leg.closed)
            # (pings, answered: the leg stays up)
            self.assertTrue(await leg.until(lambda: leg.json().count({"relay": "ping"}) >= 5, 10))
            self.assertEqual((len(relay.legs), leg.closed), (1, None))
            # (unanswered twice: the leg is dropped and dialled again, with a fresh token)
            relay.auto_pong = False
            self.assertTrue(await leg.until(lambda: len(relay.legs) >= 2, 10))
            self.assertGreaterEqual(len(c.issued), 2)
        finally:
            stop.set()
            await asyncio.wait_for(run, 5)
            await relay.stop()

    @aio
    async def test_a_message_over_the_legs_cap_closes_it_1009_before_decoding(self):
        relay = await FakeRelay().start()
        c = client_for(relay)
        stop = asyncio.Event()
        run = asyncio.ensure_future(c.run(stop))
        try:
            await asyncio.wait_for(relay.connected.wait(), 5)
            leg = relay.legs[0]
            await leg.until(lambda: leg.msgs)
            leg.send('{"relay":"ready","inc":1}')
            await leg.until(lambda: c.incarnation == 1)
            leg.send("1\n" + "z" * R.RELAY_LIMITS["inbound"])
            self.assertTrue(await leg.until(lambda: leg.closed is not None))
            self.assertEqual(leg.closed, 1009)
        finally:
            stop.set()
            await asyncio.wait_for(run, 5)
            await relay.stop()

    @aio
    async def test_the_inbound_cap_is_checked_on_frame_headers_before_any_payload(self):
        # (a header claiming cap+1 bytes, with no payload at all; then a fragmented message whose continuation header
        # takes the total to cap+1, again with no payload behind it: both close 1009 at once, nothing read or decoded)
        cap = R.RELAY_LIMITS["inbound"]
        first = b"a" * 60_000
        for frames in ([bytes([0x81, 127]) + struct.pack(">Q", cap + 1)],
                       [bytes([0x01, 126]) + struct.pack(">H", len(first)) + first,
                        bytes([0x80, 126]) + struct.pack(">H", cap + 1 - len(first))]):
            relay = await FakeRelay().start()
            c = client_for(relay)
            stop = asyncio.Event()
            run = asyncio.ensure_future(c.run(stop))
            try:
                await asyncio.wait_for(relay.connected.wait(), 5)
                leg = relay.legs[0]
                await leg.until(lambda: leg.msgs)
                leg.send('{"relay":"ready","inc":1}')
                await leg.until(lambda: c.incarnation == 1)
                for f in frames:
                    leg.writer.write(f)
                self.assertTrue(await leg.until(lambda: leg.closed is not None, 3), len(frames))
                self.assertEqual(leg.closed, 1009)
                self.assertEqual(leg.reason, "message too big")
            finally:
                stop.set()
                await asyncio.wait_for(run, 5)
                await relay.stop()

    @aio
    async def test_violations_close_the_leg_1008(self):
        # (each case: what the relay sends, and the reason the agent gives as it closes; a case that only some other
        # rule would also refuse is told apart by its reason)
        cases = [
            ('1\n{"t":"x"}', "a page's message before ready"),
            ('{"relay":"pong"}', "a control before ready"),
            (None, '{"relay":"ready","inc":1}|{"relay":"ready","inc":1}'),
            (None, '{"relay":"ready","inc":1}|9\n{"t":"x"}'),
            (None, '{"relay":"ready","inc":1}|{"relay":"page-close","conn":"c9","gen":9}'),
            (None, '{"relay":"ready","inc":1}|{"relay":"page-open","conn":"c1","chan":"terminal","gen":2,"mbr":"%s"}|{"relay":"page-open","conn":"c2","chan":"terminal","gen":2,"mbr":"%s"}' % (MBR, MBR)),
            (None, '{"relay":"ready","inc":1}|{ "relay":"pong"}'),
            # (a page-close naming a page this agent holds, but another connection's: refused)
            (None, '{"relay":"ready","inc":1}|{"relay":"page-open","conn":"c1","chan":"terminal","gen":3,"mbr":"%s"}|{"relay":"page-close","conn":"c2","gen":3}' % MBR),
            # (a control in another serialization than the relay's one)
            (None, '{"relay":"ready","inc":1}|{"relay":"pong" }'),
        ]
        reasons = {
            0: "a page's message before ready",
            7: "a page-close for no page this agent holds",
            8: "a malformed relay control (not the one serialization)",
        }
        for i, (first, seq) in enumerate(cases):
            relay = await FakeRelay().start()
            c = client_for(relay)
            stop = asyncio.Event()
            run = asyncio.ensure_future(c.run(stop))
            try:
                await asyncio.wait_for(relay.connected.wait(), 5)
                leg = relay.legs[0]
                await leg.until(lambda: leg.msgs)
                for m in ([first] if first else seq.split("|")):
                    leg.send(m)
                self.assertTrue(await leg.until(lambda: leg.closed is not None), seq)
                self.assertEqual(leg.closed, 1008, (first, seq))
                if i in reasons:
                    self.assertEqual(leg.reason, reasons[i], seq)
            finally:
                stop.set()
                await asyncio.wait_for(run, 5)
                await relay.stop()

    @aio
    async def test_revoked_and_4403_are_fatal_4009_redials(self):
        for how in ("revoked", "4403"):
            relay = await FakeRelay().start()
            c = client_for(relay)
            stop = asyncio.Event()
            try:
                run = asyncio.ensure_future(c.run(stop))
                await asyncio.wait_for(relay.connected.wait(), 5)
                leg = relay.legs[0]
                await leg.until(lambda: leg.msgs)
                leg.send('{"relay":"ready","inc":1}')
                await leg.until(lambda: c.incarnation == 1)
                if how == "revoked":
                    leg.send('{"relay":"revoked"}')
                else:
                    leg.close(4403, "refused")
                with self.assertRaises(R.Fatal):
                    await asyncio.wait_for(run, 5)
                self.assertEqual(len(relay.legs), 1)
            finally:
                await relay.stop()
        relay = await FakeRelay().start()
        c = client_for(relay, ["tok-1", "tok-2"])
        stop = asyncio.Event()
        run = asyncio.ensure_future(c.run(stop))
        try:
            await asyncio.wait_for(relay.connected.wait(), 5)
            leg = relay.legs[0]
            await leg.until(lambda: leg.msgs)
            leg.send('{"relay":"ready","inc":1}')
            await leg.until(lambda: c.incarnation == 1)
            leg.close(4009, "replaced")
            self.assertTrue(await leg.until(lambda: len(relay.legs) == 2 and relay.legs[1].msgs))
            self.assertEqual(relay.legs[1].msgs[0], '{"t":"hello","token":"tok-2"}')
        finally:
            stop.set()
            await asyncio.wait_for(run, 5)
            await relay.stop()

    @aio
    async def test_429_at_the_upgrade_backs_off_longer(self):
        relay = await FakeRelay(status=429).start()
        c = client_for(relay)
        stop = asyncio.Event()
        run = asyncio.ensure_future(c.run(stop))
        try:
            self.assertTrue(await FakeLeg(None, None, None).until(lambda: len(c.delays) >= 1, 5))
            self.assertGreaterEqual(c.delays[0], R.RELAY_LIMITS["rateBackoffMs"])
        finally:
            stop.set()
            await asyncio.wait_for(run, 5)
            await relay.stop()


ENROLLED = {"machineId": "mch_1", "agentToken": "agent-tok-1", "agentTokenExpiresAt": "2026-11-25T00:00:00Z",
            "incarnation": 1, "heartbeatSeconds": 30, "idle": {"minutes": 30, "gpuUtilThresholdPct": 5},
            "maxSessionEndsAt": "2026-11-25T08:00:00Z", "setupScript": None, "workspace": {"restore": True}}


class Heartbeats:
    """A control-plane transport: heartbeats answer from a list (its last answer repeats)."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def __call__(self, method, url, headers, body, timeout):
        path = url.split("https://control.example.com", 1)[1]
        self.calls.append(path)
        if path == "/v1/agent/heartbeat":
            status, payload = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
            return status, json.dumps(payload).encode()
        return 200, b"{}"


class ScriptedClient(R.RelayClient):
    """The real run loop over scripted legs, on a logical clock: each leg is (how, seconds up, end code); "unready" never
    gets its ready.  The last leg sets stop, so the run ends after its delay is chosen."""

    def __init__(self, legs, stop):
        super().__init__("wss://api.example.com/api/relay/v1/peer?machine=mch_1", lambda: "tok", Host,
                         main.proctree.LoopTimers(), rnd=lambda: 0.5)
        self.legs, self.stop_ev, self.now = list(legs), stop, 1000.0
        self.clock = lambda: self.now

    async def serve_once(self):
        how, seconds, code = self.legs.pop(0)
        if not self.legs:
            self.stop_ev.set()
        if how == "unready":
            raise R.Retry("the relay didn't answer the hello")
        self.up_at = self.now
        self.now += seconds
        self.end_code = code

    async def pause(self, stop, seconds):
        pass


class BackoffRunTest(unittest.TestCase):
    """The backoff as the run loop applies it: a leg ready for stableMs starts it again from 1 s; a short leg or one
    that never got ready doesn't; 4429 waits at least rateBackoffMs."""

    async def delays(self, legs):
        stop = asyncio.Event()
        c = ScriptedClient(legs, stop)
        await asyncio.wait_for(c.run(stop), 5)
        return list(c.delays)

    @aio
    async def test_stable_legs_reset_the_backoff_short_ones_dont(self):
        b = [R.backoff_ms(a, lambda: 0.5) for a in range(8)]
        stable = R.RELAY_LIMITS["stableMs"] / 1000
        self.assertEqual(await self.delays([("up", 61, 1006), ("up", 61, 1006), ("unready", 0, None), ("up", 5, 1006),
                                            ("up", 61, 1006)]), [b[0], b[0], b[1], b[2], b[0]])
        # (the rollback control: with only short and unready legs, the backoff just grows)
        self.assertEqual(await self.delays([("up", 5, 1006), ("unready", 0, None), ("up", 5, 1006), ("up", 5, 1006)]),
                         [b[0], b[1], b[2], b[3]])
        # (the boundary: exactly stableMs is stable; just under isn't)
        self.assertEqual(await self.delays([("up", 5, 1006), ("up", 5, 1006), ("up", stable, 1006)]), [b[0], b[1], b[0]])
        self.assertEqual(await self.delays([("up", 5, 1006), ("up", 5, 1006), ("up", stable - 0.001, 1006)]),
                         [b[0], b[1], b[2]])

    @aio
    async def test_4429_waits_the_rate_backoff_even_after_a_stable_leg(self):
        b = [R.backoff_ms(a, lambda: 0.5) for a in range(8)]
        self.assertEqual(await self.delays([("up", 61, 1006), ("up", 61, 4429), ("up", 5, 1006), ("up", 5, 1006)]),
                         [b[0], R.RELAY_LIMITS["rateBackoffMs"], b[1], b[2]])

    @aio
    async def test_the_delay_history_is_bounded(self):
        got = await self.delays([("unready", 0, None)] * 40)
        self.assertEqual(len(got), 16)
        self.assertEqual(got[-1], R.RELAY_LIMITS["backoffMs"][1])


class StopPathsTest(unittest.TestCase):
    """Every way serve() ends calls stop_everything once in container mode, after the terminals; never in VM mode."""

    async def serve(self, beats, container=True, on_leg=None, beat_gap=0.05, agent_run=None, lifecycle=None, events=None):
        relay = await FakeRelay().start()
        control = Control("https://control.example.com", Heartbeats(beats))
        control.token = "agent-tok-1"
        wake = threading.Event()
        agent = main.Agent(control, ENROLLED, sleep=lambda s: wake.wait(beat_gap))
        if agent_run is not None:
            agent.run = agent_run
        stops = []
        tmp = tempfile.mkdtemp()

        async def drive():
            await asyncio.wait_for(relay.connected.wait(), 5)
            leg = relay.legs[0]
            await leg.until(lambda: leg.msgs)
            leg.send('{"relay":"ready","inc":1}')
            if on_leg is not None:
                await on_leg(leg)
        driver = asyncio.ensure_future(drive())
        try:
            try:
                def stop_everything():
                    stops.append(1)
                    if events is not None:
                        events.append("stop-everything")
                    return []
                code = await asyncio.wait_for(main.serve(agent, relay.url, container, stop_everything=stop_everything,
                                                         cwd=tmp, relay_sleep=no_sleep, heartbeat_wake=wake,
                                                         lifecycle=lifecycle), 20)
            except BaseException as e:  # (a cleanup failure or cancellation escaping serve: returned, to be asserted)
                code = e
        finally:
            driver.cancel()
            await relay.stop()
        return code, stops

    @aio
    async def test_a_failure_or_cancellation_in_the_terminal_cleanup_still_stops_everything(self):
        # (at each seam before the container-wide stop: an error, and a cancellation, escaping it; the stop is called
        # once in container mode, never in VM mode, and the error still goes on)
        async def fail(*a, **k):
            raise RuntimeError("injected cleanup failure")

        async def cancelled(*a, **k):
            raise asyncio.CancelledError()

        def fail_sync(*a, **k):
            raise RuntimeError("injected cleanup failure")

        class Life:
            def start(self):
                pass

            def stop(self, drained=True):
                events.append(("lifecycle-stop", drained))
        for container in (True, False):
            for name, target, attr, fn in (("stop_all", main.Terminals, "stop_all", fail_sync),
                                           ("drain_sessions failing", main, "drain_sessions", fail),
                                           ("drain_sessions cancelled", main, "drain_sessions", cancelled),
                                           ("drain_groups failing", main.proctree, "drain_groups", fail),
                                           ("drain_groups cancelled", main.proctree, "drain_groups", cancelled)):
                events = []
                with mock.patch.object(target, attr, fn):
                    out, stops = await self.serve([(200, {"commands": [{"id": "c1", "op": "stop"}]})], container=container,
                                                  lifecycle=Life(), events=events)
                self.assertIsInstance(out, BaseException, (name, container))
                self.assertEqual(stops, [1] if container else [], (name, container))
                # (the member's stop and final save still run, before the container-wide stop: Codex auto-review at
                # bf1fcec, 1)
                # (a drain that didn't end means no save: Codex auto-review at ad81b30, 2)
                self.assertEqual(events, [("lifecycle-stop", False)] + (["stop-everything"] if container else []),
                                 (name, container))

    @aio
    async def test_the_gate_is_closed_before_the_relay_is_awaited(self):
        # (Codex round 4 on #221 at 6552433, 1: the gate stayed open while serve() waited for the relay to end)
        from sbgpu_agent import provision as prov
        seen = []

        class Life:
            gate = prov.MemberGate()

            def start(self):
                pass

            def stop(self, drained=True):
                pass
        life = Life()

        async def run(client, stop):
            await stop.wait()
            seen.append(life.gate.closing)  # (the moment the relay leg learns of the stop)
        with mock.patch.object(main.RelayClient, "run", run):
            await self.serve([(200, {"commands": [{"id": "c1", "op": "stop"}]})], lifecycle=life)
        self.assertEqual(seen, [True])

    @aio
    async def test_pairings_are_quiesced_before_the_container_wide_stop(self):
        # (Codex round 4, 2: the container-wide stop reaps a pairing's child; its timer must signal nothing after)
        events = []

        class Life:
            def start(self):
                pass

            def stop(self, drained=True):
                pass
        with mock.patch.object(main.host, "quiesce_pairings", lambda: events.append("quiesce")):
            for container in (True, False):
                events.clear()
                await self.serve([(200, {"commands": [{"id": "c1", "op": "stop"}]})], container=container,
                                 lifecycle=Life(), events=events)
                self.assertEqual(events, ["quiesce", "stop-everything"] if container else [], container)

    @aio
    async def test_the_gate_closes_before_the_drain(self):
        # (Codex round 3 on #221 at 5f9254a, 1: a start still pairing during the drain must see the stop and run no host)
        from sbgpu_agent import provision as prov
        seen = []

        class Life:
            gate = prov.MemberGate()

            def start(self):
                pass

            def stop(self, drained=True):
                pass
        life = Life()
        real = main.drain_sessions

        async def drain(*a, **k):
            seen.append(life.gate.closing)
            return await real(*a, **k)
        with mock.patch.object(main, "drain_sessions", drain):
            await self.serve([(200, {"commands": [{"id": "c1", "op": "stop"}]})], lifecycle=life)
        self.assertEqual(seen, [True])

    @aio
    async def test_the_member_is_set_up_beside_the_heartbeats_and_stopped_before_everything_else(self):
        # (container mode: lifecycle.start runs in a thread while heartbeats go on; at the stop, lifecycle.stop runs
        # after the terminals' drain and before the container-wide stop, exactly once)
        order = []

        class Life:
            def start(self):
                order.append("start")

            def stop(self, drained=True):
                order.append("lifecycle-stop" if drained else "lifecycle-stop-undrained")

        def recorded(target, attr, name):
            real = getattr(target, attr)
            if inspect.iscoroutinefunction(real):
                async def fn(*a, **k):
                    order.append(name)
                    return await real(*a, **k)
            else:
                def fn(*a, **k):
                    order.append(name)
                    return real(*a, **k)
            return mock.patch.object(target, attr, fn)
        # (the exact order: the member's stop after the terminals' stop and both drains, so moving it ahead fails;
        # Codex auto-review at ad81b30, 2)
        with recorded(main.Terminals, "stop_all", "stop-all"), recorded(main, "drain_sessions", "drain-sessions"), \
                recorded(main.proctree, "drain_groups", "drain-groups"):
            code, stops = await self.serve([(200, {"commands": []}), (200, {"commands": []}),
                                            (200, {"commands": [{"id": "c1", "op": "stop"}]})], lifecycle=Life(), events=order)
        self.assertEqual((code, stops), (0, [1]))
        self.assertEqual(order, ["start", "stop-all", "drain-sessions", "drain-groups", "lifecycle-stop", "stop-everything"])

    @aio
    async def test_a_terminal_process_left_by_the_drain_means_no_final_save(self):
        # (Codex auto-review at ad81b30, 2: a session or group the drain reports still there, even if killed at its
        # deadline, may have been writing the home; the member's stop runs without saving, then everything)
        async def left(*a, **k):
            return [4242]
        for name, target, attr in (("drain_sessions", main, "drain_sessions"),
                                   ("drain_groups", main.proctree, "drain_groups")):
            events = []

            class Life:
                def start(self):
                    pass

                def stop(self, drained=True):
                    events.append(("lifecycle-stop", drained))
            with mock.patch.object(target, attr, left):
                code, stops = await self.serve([(200, {"commands": [{"id": "c1", "op": "stop"}]})], lifecycle=Life(),
                                               events=events)
            self.assertEqual((code, stops), (0, [1]), name)
            self.assertEqual(events, [("lifecycle-stop", False), "stop-everything"], name)

    @aio
    async def test_a_cancellation_during_the_final_save_waits_for_it_before_the_container_wide_stop(self):
        # (Codex auto-review at bf1fcec, 2: serve() cancelled while lifecycle.stop is saving; the container-wide stop
        # comes only after the save has ended, and the cancellation then goes on)
        order, saving, release = [], threading.Event(), threading.Event()

        class Life:
            def start(self):
                order.append("start")

            def stop(self, drained=True):
                order.append("save-start")
                saving.set()
                release.wait(10)
                order.append("save-end")
        task = asyncio.ensure_future(self.serve([(200, {"commands": []}), (200, {"commands": [{"id": "c1", "op": "stop"}]})],
                                                lifecycle=Life(), events=order))
        self.assertTrue(await asyncio.to_thread(saving.wait, 10))
        task.cancel()
        await asyncio.sleep(0.3)
        self.assertEqual(order, ["start", "save-start"])  # (still saving: nothing container-wide yet)
        release.set()
        code, stops = await task
        self.assertIsInstance(code, asyncio.CancelledError)
        self.assertEqual((order, stops), (["start", "save-start", "save-end", "stop-everything"], [1]))

    @aio
    async def test_a_failed_setup_stops_the_machine(self):
        # (a failed restore or provisioning: exit 3, and the stop still runs, lifecycle.stop then everything)
        order = []

        class Life:
            def start(self):
                raise RuntimeError("restore failed")

            def stop(self, drained=True):
                order.append("lifecycle-stop")
        code, stops = await self.serve([(200, {"commands": []})] * 50, lifecycle=Life(), events=order)
        self.assertEqual((code, stops), (3, [1]))
        self.assertEqual(order, ["lifecycle-stop", "stop-everything"])

    @aio
    async def test_a_stop_command(self):
        code, stops = await self.serve([(200, {"commands": []}), (200, {"commands": [{"id": "c1", "op": "stop"}]})])
        self.assertEqual((code, stops), (0, [1]))

    @aio
    async def test_a_revoke_command(self):
        code, stops = await self.serve([(200, {"commands": [{"id": "c1", "op": "revoke"}]})])
        self.assertEqual((code, stops), (3, [1]))

    @aio
    async def test_a_refused_heartbeat(self):
        code, stops = await self.serve([(403, {"error": {"code": "forbidden"}})])
        self.assertEqual((code, stops), (3, [1]))

    @aio
    async def test_the_relay_revokes(self):
        async def revoke(leg):
            await asyncio.sleep(0.1)
            leg.send('{"relay":"revoked"}')
        code, stops = await self.serve([(200, {"commands": []})], on_leg=revoke)
        self.assertEqual((code, stops), (3, [1]))

    @aio
    async def test_the_relay_refuses_4403(self):
        async def refuse(leg):
            await asyncio.sleep(0.1)
            leg.close(4403, "refused")
        code, stops = await self.serve([(200, {"commands": []})], on_leg=refuse)
        self.assertEqual((code, stops), (3, [1]))

    @aio
    async def test_sigterm(self):
        async def term(leg):
            await asyncio.sleep(0.2)
            os.kill(os.getpid(), signal.SIGTERM)
        code, stops = await self.serve([(200, {"commands": []})], on_leg=term)
        self.assertEqual((code, stops), (0, [1]))

    @aio
    async def test_an_error_ends_the_machine_too(self):
        def boom():
            raise RuntimeError("an unexpected error in the heartbeats")
        code, stops = await self.serve([(200, {"commands": []})], agent_run=boom)
        self.assertEqual((code, stops), (3, [1]))

    @aio
    async def test_vm_mode_never_calls_it(self):
        code, stops = await self.serve([(200, {"commands": [{"id": "c1", "op": "stop"}]})], container=False)
        self.assertEqual((code, stops), (0, []))

    @aio
    async def test_terminals_stop_before_everything_else(self):
        order = []
        relay = await FakeRelay().start()
        control = Control("https://control.example.com", Heartbeats([(200, {"commands": [{"id": "c1", "op": "stop"}]})]))
        control.token = "agent-tok-1"
        agent = main.Agent(control, ENROLLED, sleep=lambda s: None)
        real = main.Terminals.stop_all
        main.Terminals.stop_all = lambda self: order.append("terminals") or real(self)
        try:
            code = await asyncio.wait_for(main.serve(agent, relay.url, True, stop_everything=lambda: order.append("everything") or [],
                                                     cwd=tempfile.mkdtemp(), relay_sleep=no_sleep), 20)
        finally:
            main.Terminals.stop_all = real
            await relay.stop()
        self.assertEqual((code, order), (0, ["terminals", "everything"]))


if __name__ == "__main__":
    unittest.main()
