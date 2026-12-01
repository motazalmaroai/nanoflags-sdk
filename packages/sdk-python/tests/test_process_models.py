"""Process-model matrix (docs/reliability/sdk-matrix.md): pre-fork servers (gunicorn / uwsgi with the client created in the
parent), multiprocessing fork and spawn, threads, asyncio, repeated close(), several clients."""

from __future__ import annotations

import asyncio
import json
import multiprocessing
import os
import pickle
import signal
import sys
import threading
import time
from typing import Any, Callable, Dict, List

import pytest
from conftest import FakeEdge, make_bundle, wait_for

from nanoflags import NanoFlags, NanoFlagsError, VerifyOptions
from nanoflags.aio import AsyncNanoFlags

fork_only = pytest.mark.skipif(not hasattr(os, "fork"), reason="needs os.fork")


def client(edge: FakeEdge, **kw: Any) -> NanoFlags:
    opts: Dict[str, Any] = dict(base_url=edge.base_url, live_url=edge.live_url, verify=VerifyOptions(public_keys=[edge.jwk], require=True), events=False, poll_interval=0.3)
    opts.update(kw)
    return NanoFlags("nf_srv_test", **opts)


def in_forked_child(fn: Callable[[], Dict[str, Any]], timeout: float = 20.0) -> Dict[str, Any]:
    """Run ``fn`` in a child created with a plain ``os.fork()`` (what gunicorn's preload does). Returns its JSON result."""
    r, w = os.pipe()
    pid = os.fork()
    if pid == 0:  # child
        code = 0
        try:
            os.close(r)
            signal.alarm(int(timeout))  # a deadlocked child must not hang the test run
            out = fn()
            os.write(w, json.dumps(out).encode())
        except BaseException as e:  # noqa: BLE001
            os.write(w, json.dumps({"crashed": repr(e)}).encode())
            code = 1
        finally:
            os._exit(code)
    os.close(w)
    chunks = []
    deadline = time.time() + timeout + 2
    with os.fdopen(r, "rb") as f:
        while time.time() < deadline:
            data = f.read()
            chunks.append(data)
            break
    _, status = os.waitpid(pid, 0)
    raw = b"".join(chunks)
    if not raw:
        return {"crashed": f"no result; wait status {status}"}
    return json.loads(raw)


def wait_revision(c: NanoFlags, revision: int, timeout: float) -> bool:
    return wait_for(lambda: c.revision == revision, timeout)


# ------------------------------------------------------------------ pre-fork servers


@fork_only
@pytest.mark.parametrize("streaming", [False, True], ids=["polling", "live-socket"])
def test_client_created_in_parent_keeps_updating_in_forked_child(edge: FakeEdge, streaming: bool) -> None:
    """gunicorn --preload / uwsgi --lazy-apps=false: the client is created before the fork, requests are served by the child."""
    with client(edge, streaming=streaming) as c:
        assert c.wait_until_ready(5) and c.revision == 1

        def child() -> Dict[str, Any]:
            before = c.string_variation("accent", "x")
            # The parent publishes revision 2 after the fork; this process has to learn about it by itself.
            got = wait_revision(c, 2, 8.0)
            return {"before": before, "got_update": got, "revision": c.revision, "status": c.status, "accent": c.string_variation("accent", "x")}

        # Publish from a helper thread shortly after the fork, in the parent.
        threading.Timer(0.6, lambda: edge.push(make_bundle(2, flags={"accent": {"type": "string", "enabled": True, "default": "green", "off": "grey", "rules": []}}))).start()
        result = in_forked_child(child)
        assert result.get("crashed") is None, result
        assert result["before"] == "blue"
        assert result["got_update"] is True, f"the forked child never received revision 2 (stuck on {result['revision']}, status {result['status']})"
        assert result["accent"] == "green"
        # The parent is unaffected.
        assert wait_revision(c, 2, 5)


@fork_only
def test_forked_child_reports_instead_of_staying_silently_ready_when_it_cannot_update(edge: FakeEdge) -> None:
    """If the edge is gone for the child, its status must say so (stale) rather than claim `ready` forever."""
    with client(edge, streaming=False) as c:
        assert c.wait_until_ready(5)
        edge.status_override = 503

        def child() -> Dict[str, Any]:
            wait_for(lambda: c.status == "stale", 6.0)
            return {"status": c.status, "value": c.string_variation("accent", "x")}

        result = in_forked_child(child)
        assert result.get("crashed") is None, result
        assert result["status"] == "stale"
        assert result["value"] == "blue"  # evaluation keeps working on the last bundle
        edge.status_override = None


@fork_only
def test_fork_while_another_thread_holds_an_internal_lock_does_not_deadlock_the_child(edge: FakeEdge) -> None:
    with client(edge, streaming=False, events=None) as c:
        assert c.wait_until_ready(5)
        held = threading.Event()
        release = threading.Event()

        def hold() -> None:
            with c._queue_lock, c._lock:
                held.set()
                release.wait(15)

        t = threading.Thread(target=hold, daemon=True)
        t.start()
        assert held.wait(5)
        try:

            def child() -> Dict[str, Any]:
                # Evaluations record telemetry (queue lock) and statuses (client lock): both were held by a thread that does not exist here.
                v = c.string_variation("accent", "x", {"key": "u"})
                c.refresh()
                return {"value": v, "status": c.status}

            result = in_forked_child(child, timeout=8)
        finally:
            release.set()
            t.join(5)
        assert result.get("crashed") is None, result
        assert result["value"] == "blue"


@fork_only
def test_child_closing_its_client_does_not_disturb_the_parent(edge: FakeEdge) -> None:
    with client(edge, streaming=True) as c:
        assert c.wait_until_ready(5)
        assert wait_for(lambda: c.transport == "live", 5)

        def child() -> Dict[str, Any]:
            c.close()
            c.close()
            return {"closed": True}

        assert in_forked_child(child) == {"closed": True}
        edge.push(make_bundle(3))
        assert wait_revision(c, 3, 5), "the parent's live connection was affected by the child"
        assert c.transport == "live"


@fork_only
def test_fork_of_a_closed_client_starts_nothing(edge: FakeEdge) -> None:
    c = client(edge, streaming=False)
    assert c.wait_until_ready(5)
    c.close()

    def child() -> Dict[str, Any]:
        time.sleep(0.8)
        return {"threads": sorted(t.name for t in threading.enumerate() if t.name.startswith("nanoflags")), "value": c.string_variation("accent", "x")}

    result = in_forked_child(child)
    assert result == {"threads": [], "value": "blue"}


@fork_only
def test_multiprocessing_fork_context(edge: FakeEdge) -> None:
    with client(edge, streaming=False) as c:
        assert c.wait_until_ready(5)
        ctx = multiprocessing.get_context("fork")
        q: Any = ctx.Queue()

        def work(q: Any) -> None:
            q.put(wait_revision(c, 2, 8.0))

        p = ctx.Process(target=work, args=(q,))
        threading.Timer(0.5, lambda: edge.push(make_bundle(2))).start()
        p.start()
        got = q.get(timeout=15)
        p.join(5)
        assert got is True, "multiprocessing (fork) worker never received revision 2"


def _spawn_target(base_url: str, jwk: Dict[str, Any], q: Any) -> None:
    from nanoflags import NanoFlags as NF
    from nanoflags import VerifyOptions as VO

    with NF("nf_srv_test", base_url=base_url, streaming=False, events=False, verify=VO(public_keys=[jwk], require=True)) as c:
        ok = c.wait_until_ready(10)
        q.put({"ready": ok, "revision": c.revision})


def test_multiprocessing_spawn_child_creates_its_own_client(edge: FakeEdge) -> None:
    ctx = multiprocessing.get_context("spawn")
    q: Any = ctx.Queue()
    p = ctx.Process(target=_spawn_target, args=(edge.base_url, edge.jwk, q))
    p.start()
    out = q.get(timeout=60)
    p.join(10)
    assert out == {"ready": True, "revision": 1}


def test_sending_a_client_to_another_process_fails_loudly(edge: FakeEdge) -> None:
    with client(edge, streaming=False) as c:
        c.wait_until_ready(5)
        with pytest.raises(TypeError):
            pickle.dumps(c)


# ------------------------------------------------------------------ threads, close, several clients


def test_many_threads_evaluate_while_bundles_change(edge: FakeEdge) -> None:
    with client(edge, streaming=False, poll_interval=0.25) as c:
        assert c.wait_until_ready(5)
        stop = threading.Event()
        errors: List[BaseException] = []
        seen: List[int] = []

        def reader() -> None:
            last = 0
            try:
                while not stop.is_set():
                    d = c.string_variation_detail("accent", "x", {"key": "u"})
                    assert d.value in ("blue", "green", "red") and d.revision >= last
                    last = d.revision
                    c.all_flags({"key": "u"})
                seen.append(last)
            except BaseException as e:  # noqa: BLE001
                errors.append(e)

        threads = [threading.Thread(target=reader) for _ in range(16)]
        for t in threads:
            t.start()
        for rev, accent in ((2, "green"), (3, "red"), (4, "blue")):
            edge.set_bundle(make_bundle(rev, flags={"accent": {"type": "string", "enabled": True, "default": accent, "off": "grey", "rules": []}}))
            c.refresh()
            time.sleep(0.1)
        stop.set()
        for t in threads:
            t.join(10)
        assert not errors, errors
        assert c.revision == 4 and max(seen) == 4


def test_close_twice_and_use_after_close(edge: FakeEdge) -> None:
    c = client(edge)
    assert c.wait_until_ready(5)
    c.close()
    c.close()
    with c:  # context manager on a closed client: exit closes a third time
        pass
    assert c.string_variation("accent", "x") == "blue"
    c.refresh()  # a no-op, never raises
    assert c.wait_until_ready(0.1) is True
    assert [t for t in threading.enumerate() if t.name.startswith("nanoflags") and t.is_alive()] == []


def test_close_from_several_threads_at_once(edge: FakeEdge) -> None:
    c = client(edge)
    assert c.wait_until_ready(5)
    ts = [threading.Thread(target=c.close) for _ in range(8)]
    [t.start() for t in ts]
    [t.join(10) for t in ts]
    assert not any(t.is_alive() for t in ts)


def test_creating_two_clients_for_the_same_key_and_cache_file(edge: FakeEdge, tmp_path: Any) -> None:
    path = str(tmp_path / "cache.json")
    a = client(edge, cache_path=path)
    b = client(edge, cache_path=path)
    try:
        assert a.wait_until_ready(5) and b.wait_until_ready(5)
        edge.set_bundle(make_bundle(2))
        a.refresh()
        b.refresh()
        assert a.revision == b.revision == 2
        a.close()
        assert b.string_variation("accent", "x") == "blue"  # closing one does not affect the other
        edge.status_override = 503  # the edge is down for the third client
        c3 = client(edge, cache_path=path, streaming=False)
        try:
            assert c3.wait_until_ready(5) and c3.status == "stale" and c3.revision == 2  # restored from the shared file
        finally:
            c3.close()
    finally:
        a.close()
        b.close()


def test_start_false_then_start_twice(edge: FakeEdge) -> None:
    c = client(edge, start=False, streaming=False)
    assert c.status == "not-ready" and c.string_variation("accent", "fb") == "fb"
    c.start()
    c.start()
    assert c.wait_until_ready(5)
    assert len([t for t in threading.enumerate() if t.name == "nanoflags-sync" and t.is_alive()]) >= 1
    c.close()


def test_variation_before_ready_and_with_the_edge_down() -> None:
    c = NanoFlags("nf_srv_test", base_url="http://127.0.0.1:1", streaming=False, events=False, poll_interval=0, verify=False)
    try:
        assert c.string_variation("accent", "fb") == "fb"
        assert c.wait_until_ready(10) is False  # finished without a bundle: returns, never raises
        assert c.status == "not-ready" and c.revision is None
        assert c.bool_variation("x", True) is True and c.all_flags() == {}
        assert c.evaluate("x", 1).reason == "flag_not_found" or c.evaluate("x", 1).error is not None
    finally:
        c.close()


def test_failure_then_recovery_and_error_callback(edge: FakeEdge) -> None:
    errors: List[NanoFlagsError] = []
    edge.status_override = 503
    with client(edge, streaming=False, poll_interval=0.5, on_error=errors.append) as c:
        assert c.wait_until_ready(10) is False
        assert errors and errors[0].code == "http"
        edge.status_override = None
        assert wait_revision(c, 1, 8), "no recovery after the edge came back"
        assert c.status == "ready"


def test_evaluation_never_raises_for_hostile_context(edge: FakeEdge) -> None:
    class Boom:
        def __str__(self) -> str:
            raise RuntimeError("str")

        def __repr__(self) -> str:
            raise RuntimeError("repr")

    cyc: Dict[str, Any] = {"key": "u"}
    cyc["self"] = cyc
    with client(edge, streaming=False) as c:
        assert c.wait_until_ready(5)
        for ctx in (None, 5, "u", [1], {"key": Boom()}, cyc, {"key": float("nan")}, {1: 2}, {"key": b"bytes"}, {"key": object()}):
            assert isinstance(c.bool_variation("new-checkout", True, ctx), bool)  # type: ignore[arg-type]
            assert c.string_variation("accent", "x", ctx) in ("blue", "x")  # type: ignore[arg-type]
            c.all_flags(ctx)  # type: ignore[arg-type]
        for key in (None, 5, "", "__proto__", "x" * 100_000):
            assert c.bool_variation(key, True) is True  # type: ignore[arg-type]


# ------------------------------------------------------------------ asyncio


def test_asyncio_ready_does_not_block_the_loop_and_cancellation_is_safe(edge: FakeEdge) -> None:
    async def main() -> None:
        edge.bundle_gate = threading.Event()  # the first answer is held back
        ticks = 0

        async def ticker() -> None:
            nonlocal ticks
            while True:
                await asyncio.sleep(0.02)
                ticks += 1

        tk = asyncio.create_task(ticker())
        flags = AsyncNanoFlags("nf_srv_test", base_url=edge.base_url, live_url=edge.live_url, streaming=False, events=False, verify=VerifyOptions(public_keys=[edge.jwk]))
        waiter = asyncio.create_task(flags.wait_until_ready(10))
        await asyncio.sleep(0.5)
        assert ticks >= 10, "the event loop was blocked while waiting for readiness"
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        edge.bundle_gate.set()
        assert await flags.wait_until_ready(5)
        assert flags.string_variation("accent", "x") == "blue"
        await flags.close()
        await flags.close()
        tk.cancel()

    asyncio.run(main())


def test_asyncio_client_created_outside_a_running_loop_and_used_inside(edge: FakeEdge) -> None:
    flags = AsyncNanoFlags("nf_srv_test", base_url=edge.base_url, live_url=edge.live_url, streaming=False, events=False, verify=VerifyOptions(public_keys=[edge.jwk]))

    async def main() -> None:
        assert await flags.wait_until_ready(5)
        assert flags.bool_variation("new-checkout", False, {"plan": "beta"}) is True
        await flags.close()

    asyncio.run(main())
    asyncio.run(asyncio.sleep(0))  # a second loop in the same process is fine


def test_asyncio_on_change_coroutine_after_loop_closed_is_dropped_not_raised(edge: FakeEdge) -> None:
    seen: List[int] = []

    async def go() -> AsyncNanoFlags:
        async def on_change(e: Any) -> None:
            seen.append(e.revision)

        f = AsyncNanoFlags("nf_srv_test", base_url=edge.base_url, live_url=edge.live_url, streaming=False, events=False, verify=VerifyOptions(public_keys=[edge.jwk]), on_change=on_change, poll_interval=0.2)
        await f.wait_until_ready(5)
        return f

    flags = asyncio.run(go())  # the loop is closed now, the client keeps running
    try:
        edge.set_bundle(make_bundle(2))
        assert wait_revision(flags.client, 2, 5)  # polling continues; the callback for the dead loop is skipped
    finally:
        flags.client.close()
    assert sys.version_info >= (3, 9)


# ------------------------------------------------------------------ a real pre-fork server


APP = '''
import json, os, time
from nanoflags import NanoFlags, VerifyOptions

flags = NanoFlags("nf_srv_test", base_url=os.environ["NF_EDGE"], live_url=os.environ["NF_LIVE"],
                  verify=VerifyOptions(public_keys=[json.loads(os.environ["NF_JWK"])], require=True), events=False, poll_interval=0.3)
flags.wait_until_ready(5)

def app(environ, start_response):
    time.sleep(0.15)  # keeps a worker busy so that parallel requests reach both workers
    body = json.dumps({"pid": os.getpid(), "revision": flags.revision, "status": flags.status, "transport": flags.transport}).encode()
    start_response("200 OK", [("Content-Type", "application/json"), ("Content-Length", str(len(body)))])
    return [body]
'''


@fork_only
@pytest.mark.parametrize("streaming", ["0", "1"], ids=["polling", "live-socket"])
def test_gunicorn_preload_workers_receive_updates(edge: FakeEdge, tmp_path: Any, streaming: str) -> None:
    """The documented failure of pre-fork servers: gunicorn --preload -w 2 with the client created at import time in the master."""
    pytest.importorskip("gunicorn")
    import socket
    import subprocess
    import urllib.request

    (tmp_path / "flagapp.py").write_text(APP.replace("poll_interval=0.3", f"poll_interval=0.3, streaming={streaming == '1'}"))
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    env = {**os.environ, "PYTHONPATH": os.path.join(os.path.dirname(__file__), "..", "src"), "NF_EDGE": edge.base_url, "NF_LIVE": edge.live_url, "NF_JWK": json.dumps(edge.jwk)}
    proc = subprocess.Popen([sys.executable, "-m", "gunicorn", "--preload", "-w", "2", "-b", f"127.0.0.1:{port}", "--log-level", "warning", "flagapp:app"], cwd=str(tmp_path), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def get() -> Dict[str, Any]:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5) as r:
            return json.loads(r.read())

    def get_many(n: int = 8) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        ts = [threading.Thread(target=lambda: out.append(get())) for _ in range(n)]
        [t.start() for t in ts]
        [t.join(10) for t in ts]
        return out

    try:
        assert wait_for(lambda: _try(get) is not None, 20), "gunicorn did not start"
        first: set = set()
        assert wait_for(lambda: first.update(r["pid"] for r in get_many()) or len(first) == 2, 15), f"expected two workers, saw {first}"
        edge.push(make_bundle(2))
        seen: Dict[int, int] = {}

        def all_updated() -> bool:
            for r in get_many():
                seen[r["pid"]] = r["revision"]
            return len(seen) == 2 and all(v == 2 for v in seen.values())

        assert wait_for(all_updated, 15), f"workers stayed on old revisions: {seen}"
    finally:
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()


def _try(fn: Callable[[], Any]) -> Any:
    try:
        return fn()
    except Exception:  # noqa: BLE001
        return None
