"""Other websites must not read or change what the sync server stores."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import main

FOREIGN = [
    "https://evil.example",
    "http://evil.example:5173",
    "https://localhost.evil.example",
    "http://127.0.0.1.evil.example",
    "http://192.168.1.50.evil.example:5173",
    "https://other.github.io",
    "https://tmimer.github.io.evil.example",
    "http://tmimer.github.io",
    "http://localhost@evil.example",
    "http://8.8.8.8",
    "http://[2001:4860:4860::8888]",
    "null",
    "file://",
    "chrome-extension://abcdefgh",
    "http://[bad",
    "",
]
OWN = [
    "http://localhost:5173",
    "http://127.0.0.1:4173",
    "http://[::1]:5173",
    "http://192.168.1.50:5173",
    "http://10.0.0.7:5173",
    "http://100.101.102.103:5173",  # Tailscale
    "http://desktop-pc:5173",
    "http://desktop-pc.local:5173",
    "https://tmimer.github.io",
]


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("VENOMREP_DB", str(tmp_path / "test.db"))
    monkeypatch.setenv("LICHESS_API_TOKEN", "lip_secret")
    monkeypatch.delenv("VENOMREP_ALLOWED_ORIGINS", raising=False)
    return TestClient(main.app)


@pytest.mark.parametrize("origin", FOREIGN)
def test_foreign_pages_get_neither_the_token_nor_permission(client, origin):
    headers = {"Origin": origin}
    preflight = {**headers, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"}
    answers = [
        client.get("/api/sync", headers=headers),
        client.post("/api/sync", json={"repertoires": []}, headers=headers),
        client.options("/api/sync", headers=preflight),
        client.get("/api/lichess/study/j43moXo6", headers=headers),
    ]
    for answer in answers:
        assert answer.status_code == 403
        assert "lip_secret" not in answer.text
        assert "access-control-allow-origin" not in answer.headers


@pytest.mark.parametrize("content_type", ["text/plain", "application/json"])
def test_foreign_pages_cannot_write_blindly(client, content_type):
    """A "simple" POST is sent without asking first, even though the page can't read the answer."""
    rep = {"id": "evil", "name": "x", "color": "w", "rootFen": "f", "nodes": {}, "updatedAt": 1}
    client.post(
        "/api/sync",
        json={"repertoires": [rep], "deletedRepertoires": {"mine": 9e15}, "lichessToken": "lip_evil"},
        headers={"Origin": "https://evil.example", "Content-Type": content_type},
    )
    state = client.get("/api/sync").json()
    assert state["repertoires"] == []
    assert state["lichessToken"] == "lip_secret"
    assert "deletedRepertoires" not in state


@pytest.mark.parametrize("origin", OWN)
def test_the_app_still_syncs(client, origin):
    headers = {"Origin": origin}
    answer = client.post("/api/sync", json={"repertoires": []}, headers=headers)
    assert answer.status_code == 200
    assert answer.json()["lichessToken"] == "lip_secret"
    # Only for this page, and never from a cache shared with another one.
    assert answer.headers["access-control-allow-origin"] == origin
    assert "origin" in answer.headers["vary"].lower()


def test_more_origins_can_be_allowed(client, monkeypatch):
    monkeypatch.setenv("VENOMREP_ALLOWED_ORIGINS", "https://chess.example/, https://Tunnel.example:8443")
    for origin in ("https://chess.example", "https://tunnel.example:8443"):
        assert client.get("/api/sync", headers={"Origin": origin}).status_code == 200
    assert client.get("/api/sync", headers={"Origin": "http://chess.example"}).status_code == 403
    assert client.get("/api/sync", headers={"Host": "chess.example"}).status_code == 200


@pytest.mark.parametrize(
    ("host", "status"),
    [
        ("localhost:8000", 200),
        ("127.0.0.1:8000", 200),
        ("[::1]:8000", 200),
        ("192.168.1.20:8000", 200),
        ("desktop-pc:8000", 200),
        ("evil.example:8000", 403),  # a website that points its name at 127.0.0.1
        ("127.0.0.1.evil.example", 403),
        ("localhost.evil.example", 403),
        ("[bad", 403),
    ],
)
def test_public_names_for_this_server_are_refused(client, host, status):
    assert client.get("/api/sync", headers={"Host": host}).status_code == status
