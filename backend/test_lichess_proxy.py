"""Tests for the Lichess proxy. Nothing here touches the network (``httpx.MockTransport``)."""

from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

import lichess_proxy
import main
from lichess_proxy import CooldownActive, LichessGate, LichessProxy, extract_study_id, get_proxy

PGN = '[Event "Śtudy: Chapter 1"]\n[Orientation "white"]\n\n1. e4 { best 🔥 [%cal Ge2e4] } e5 *\n'


class FakeClock:
    """Manual clock; ``sleep`` just moves it forward."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: list[float] = []

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


class Upstream:
    """Scripted Lichess: pops one answer per request (the last one repeats)."""

    def __init__(self, *answers: httpx.Response | Exception) -> None:
        self.answers = list(answers)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return httpx.Response(answer.status_code, headers=answer.headers, content=answer.content)


def ok_pgn() -> httpx.Response:
    return httpx.Response(200, content=PGN.encode())


@pytest.fixture()
def setup(monkeypatch, tmp_path):
    """``setup(upstream)`` -> (TestClient, FakeClock) with a fresh proxy and no server token."""
    monkeypatch.delenv("LICHESS_API_TOKEN", raising=False)
    monkeypatch.setattr(lichess_proxy, "__file__", str(tmp_path / "backend" / "lichess_proxy.py"))

    def make(upstream: Upstream) -> tuple[TestClient, FakeClock]:
        clock = FakeClock()
        gate = LichessGate(transport=httpx.MockTransport(upstream), clock=clock, sleep=clock.sleep)
        proxy = LichessProxy(gate, clock=clock)
        main.app.dependency_overrides[get_proxy] = lambda: proxy
        return TestClient(main.app), clock

    yield make
    main.app.dependency_overrides.clear()


# ------------------------------- study ids -------------------------------- #


@pytest.mark.parametrize(
    "raw",
    [
        "j43moXo6",
        "  j43moXo6 ",
        "https://lichess.org/study/j43moXo6",
        "https://lichess.org/study/j43moXo6/AbCd1234#12",
        "http://www.lichess.org/study/j43moXo6?x=1",
        "lichess.org/study/j43moXo6",
        "https://lichess.org/study/embed/j43moXo6/AbCd1234",
        "https://lichess.org/api/study/j43moXo6.pgn",
    ],
)
def test_extract_study_id_accepts_ids_and_urls(raw):
    assert extract_study_id(raw) == "j43moXo6"


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "short",
        "j43moXo6x",
        "j43moXo!",
        "j43moXo6\n../x",
        "https://evil.example/study/j43moXo6",
        "https://lichess.org.evil.example/study/j43moXo6",
        "https://lichess.org@evil.example/study/j43moXo6",
        "https://lichess.org/study/by/someone",
        "https://lichess.org/j43moXo6",
        "ftp://lichess.org/study/j43moXo6",
        "http://[bad",
    ],
)
def test_extract_study_id_rejects_everything_else(raw):
    assert extract_study_id(raw) is None


@pytest.mark.parametrize("path", ["/study/nope", "/study/j43moXo6x", "/study", "/study?url=https://evil.example/study/j43moXo6"])
def test_invalid_study_id_is_400_without_a_request(setup, path):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    assert client.get(f"/api/lichess{path}").status_code == 400
    assert upstream.requests == []


# --------------------------------- study ---------------------------------- #


def test_study_success_shape_and_upstream_request(setup):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    res = client.get("/api/lichess/study/j43moXo6")
    assert res.status_code == 200
    body = res.json()
    assert set(body) == {"studyId", "pgn", "fetchedAt", "cached"}
    assert body["studyId"] == "j43moXo6" and body["cached"] is False
    assert body["pgn"] == PGN  # UTF-8 intact although the answer named no charset
    assert body["fetchedAt"].endswith("Z")

    [req] = upstream.requests
    assert str(req.url.copy_with(query=None)) == "https://lichess.org/api/study/j43moXo6.pgn"
    assert dict(req.url.params) == {
        "comments": "true", "variations": "true", "clocks": "false", "orientation": "true",
    }
    assert "Authorization" not in req.headers


def test_full_url_works_in_path_and_query(setup):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    a = client.get("/api/lichess/study", params={"url": "https://lichess.org/study/j43moXo6/AbCd1234"})
    b = client.get("/api/lichess/study/https%3A%2F%2Flichess.org%2Fstudy%2Fj43moXo6")
    assert a.json()["studyId"] == b.json()["studyId"] == "j43moXo6"


def test_server_token_is_attached_and_wins_over_the_client(setup, monkeypatch):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    monkeypatch.setenv("LICHESS_API_TOKEN", "lip_server")
    client.get("/api/lichess/study/j43moXo6", headers={"Authorization": "Bearer lip_client"})
    assert upstream.requests[0].headers["Authorization"] == "Bearer lip_server"


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig", "utf-16"])
def test_server_token_from_dotenv(setup, tmp_path, encoding):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    (tmp_path / ".env").write_text('LICHESS_API_TOKEN="lip_file"\n# comment\n', encoding=encoding)
    client.get("/api/lichess/study/j43moXo6")
    assert upstream.requests[0].headers["Authorization"] == "Bearer lip_file"


def test_unreadable_dotenv_is_ignored(setup, tmp_path):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    (tmp_path / ".env").write_bytes(b"LICHESS_API_TOKEN=\xe9\xff\n")
    assert client.get("/api/lichess/study/j43moXo6").status_code == 200
    assert "Authorization" not in upstream.requests[0].headers


@pytest.mark.parametrize("headers", [{"Authorization": "Bearer lip_client"}, {"X-Lichess-Token": "lip_client"}])
def test_client_token_is_used_when_the_server_has_none(setup, headers):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    client.get("/api/lichess/study/j43moXo6", headers=headers)
    assert upstream.requests[0].headers["Authorization"] == "Bearer lip_client"


def test_malformed_client_token_is_ignored(setup):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    client.get("/api/lichess/study/j43moXo6", headers={"X-Lichess-Token": "not a token"})
    assert "Authorization" not in upstream.requests[0].headers


def test_study_cache_hit_then_expiry_after_15_minutes(setup):
    upstream = Upstream(ok_pgn())
    client, clock = setup(upstream)
    first = client.get("/api/lichess/study/j43moXo6").json()
    clock.now += 15 * 60 - 1
    second = client.get("/api/lichess/study/j43moXo6").json()
    assert len(upstream.requests) == 1
    assert second == {**first, "cached": True}
    clock.now += 1
    assert client.get("/api/lichess/study/j43moXo6").json()["cached"] is False
    assert len(upstream.requests) == 2


def test_private_study_is_not_served_to_another_token(setup):
    upstream = Upstream(ok_pgn(), httpx.Response(403))
    client, _ = setup(upstream)
    mine = {"X-Lichess-Token": "lip_me"}
    assert client.get("/api/lichess/study/j43moXo6", headers=mine).status_code == 200
    assert client.get("/api/lichess/study/j43moXo6", headers=mine).json()["cached"] is True
    assert client.get("/api/lichess/study/j43moXo6").status_code == 403


def test_study_cache_is_bounded(setup, monkeypatch):
    monkeypatch.setattr(lichess_proxy, "MAX_CACHED_STUDIES", 2)
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    for sid in ("aaaaaaa1", "aaaaaaa2", "aaaaaaa3"):
        client.get(f"/api/lichess/study/{sid}")
    assert client.get("/api/lichess/study/aaaaaaa3").json()["cached"] is True
    assert client.get("/api/lichess/study/aaaaaaa1").json()["cached"] is False


# ------------------------------ 429 cooldown ------------------------------ #


def test_429_starts_a_60s_cooldown_for_every_route(setup):
    upstream = Upstream(httpx.Response(429), ok_pgn())
    client, clock = setup(upstream)
    res = client.get("/api/lichess/study/j43moXo6")
    assert res.status_code == 429 and res.headers["Retry-After"] == "60"

    clock.now += 59.5
    blocked = client.get("/api/lichess/explorer/lichess", params={"fen": "x"})
    assert blocked.status_code == 429 and blocked.headers["Retry-After"] == "1"
    assert client.get("/api/lichess/study/eiZ1Cmyl").status_code == 429
    assert len(upstream.requests) == 1  # nothing went out during the cooldown

    clock.now += 0.5
    assert client.get("/api/lichess/study/j43moXo6").status_code == 200
    assert len(upstream.requests) == 2


def test_cached_study_is_served_during_the_cooldown(setup):
    upstream = Upstream(ok_pgn(), httpx.Response(429))
    client, _ = setup(upstream)
    client.get("/api/lichess/study/j43moXo6")
    assert client.get("/api/lichess/study/eiZ1Cmyl").status_code == 429
    assert client.get("/api/lichess/study/j43moXo6").json()["cached"] is True


@pytest.mark.parametrize(("header", "expected"), [("120", "120"), ("5", "60"), ("99999", "600"), ("soon", "60"), ("nan", "60")])
def test_retry_after_from_lichess_can_only_lengthen_the_cooldown(setup, header, expected):
    client, _ = setup(Upstream(httpx.Response(429, headers={"Retry-After": header})))
    assert client.get("/api/lichess/study/j43moXo6").headers["Retry-After"] == expected


# -------------------------------- errors ---------------------------------- #


@pytest.mark.parametrize(
    ("answer", "status"),
    [
        (httpx.Response(404), 404),
        (httpx.Response(401), 401),
        (httpx.Response(403), 403),
        (httpx.Response(500), 502),
        (httpx.Response(302, headers={"Location": "https://evil.example/"}), 502),
        (httpx.ConnectError("down"), 502),
        (httpx.ReadTimeout("slow"), 504),
    ],
)
def test_upstream_errors_are_mapped_and_not_cached(setup, answer, status):
    upstream = Upstream(answer, ok_pgn())
    client, _ = setup(upstream)
    assert client.get("/api/lichess/study/j43moXo6").status_code == status
    assert client.get("/api/lichess/study/j43moXo6").json()["cached"] is False


# ------------------------------- explorer --------------------------------- #


def test_explorer_passes_known_params_and_returns_the_json(setup, monkeypatch):
    data = {"white": 1, "draws": 2, "black": 3, "moves": []}
    upstream = Upstream(httpx.Response(200, json=data))
    client, _ = setup(upstream)
    monkeypatch.setenv("LICHESS_API_TOKEN", "lip_server")
    fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
    res = client.get("/api/lichess/explorer/lichess", params={"fen": fen, "ratings": "1800,2000", "evil": "1"})
    assert res.status_code == 200 and res.json() == data
    [req] = upstream.requests
    assert req.url.host == "explorer.lichess.ovh" and req.url.path == "/lichess"
    assert dict(req.url.params) == {"fen": fen, "ratings": "1800,2000"}
    assert req.headers["Authorization"] == "Bearer lip_server"


def test_masters_drops_lichess_only_params(setup):
    upstream = Upstream(httpx.Response(200, json={}))
    client, _ = setup(upstream)
    client.get("/api/lichess/explorer/masters", params={"fen": "x", "ratings": "1800", "speeds": "blitz"})
    assert upstream.requests[0].url.path == "/masters"
    assert dict(upstream.requests[0].url.params) == {"fen": "x"}


def test_unknown_explorer_endpoint_is_404_without_a_request(setup):
    upstream = Upstream(httpx.Response(200, json={}))
    client, _ = setup(upstream)
    assert client.get("/api/lichess/explorer/player").status_code == 404
    assert upstream.requests == []


def test_explorer_non_json_answer_is_502(setup):
    client, _ = setup(Upstream(httpx.Response(200, text="<html>")))
    assert client.get("/api/lichess/explorer/lichess").status_code == 502


# --------------------------------- gate ----------------------------------- #


def test_gate_sends_one_request_at_a_time_and_spaces_them():
    clock = FakeClock()
    in_flight = peak = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal in_flight, peak
        in_flight += 1
        peak = max(peak, in_flight)
        await asyncio.sleep(0.002)
        in_flight -= 1
        return httpx.Response(200)

    async def run() -> None:
        gate = LichessGate(transport=httpx.MockTransport(handler), clock=clock, sleep=clock.sleep)
        await asyncio.gather(*(gate.get("https://lichess.org/x", params={}, headers={}) for _ in range(4)))

    asyncio.run(run())
    assert peak == 1
    assert clock.sleeps == [1.0, 1.0, 1.0]


def test_requests_already_waiting_are_not_sent_after_a_429():
    clock = FakeClock()
    upstream = Upstream(httpx.Response(429))

    async def run() -> list:
        gate = LichessGate(transport=httpx.MockTransport(upstream), clock=clock, sleep=clock.sleep)
        calls = (gate.get("https://lichess.org/x", params={}, headers={}) for _ in range(3))
        return await asyncio.gather(*calls, return_exceptions=True)

    results = asyncio.run(run())
    assert all(isinstance(r, CooldownActive) for r in results)
    assert len(upstream.requests) == 1


def test_simultaneous_requests_for_one_study_fetch_it_once(monkeypatch):
    monkeypatch.setenv("LICHESS_API_TOKEN", "lip_server")
    clock = FakeClock()
    upstream = Upstream(ok_pgn())

    async def run() -> list:
        gate = LichessGate(transport=httpx.MockTransport(upstream), clock=clock, sleep=clock.sleep)
        proxy = LichessProxy(gate, clock=clock)
        return await asyncio.gather(*(proxy.study("j43moXo6", None) for _ in range(3)))

    bodies = asyncio.run(run())
    assert len(upstream.requests) == 1
    assert [b["cached"] for b in bodies] == [False, True, True]


def test_proxy_falls_back_to_sqlite_synced_lichess_token(setup):
    upstream = Upstream(ok_pgn())
    client, _ = setup(upstream)
    # Persist a synced token via /api/sync into the isolated test SQLite DB.
    sync_res = client.post("/api/sync", json={"repertoires": [], "lichessToken": "lip_from_sqlite", "syncedAt": 1})
    assert sync_res.status_code == 200
    # Proxy request without env token or client header should authenticate with the synced SQLite token.
    res = client.get("/api/lichess/study/j43moXo6")
    assert res.status_code == 200
    assert upstream.requests[0].headers["Authorization"] == "Bearer lip_from_sqlite"
