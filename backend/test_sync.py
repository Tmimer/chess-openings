"""Tests for the VenomRep sync merge + API.  Run: ``python -m pytest -v`` in backend/."""

from __future__ import annotations

import copy
import itertools

import pytest
from fastapi.testclient import TestClient

import main
from main import canon, merge_cards, merge_edges, merge_payloads

FEN_A = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -"
FEN_B = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -"
FEN_C = "rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq -"


def edge(uci: str, **kw) -> dict:
    e = {
        "uci": uci,
        "san": kw.pop("san", uci),
        "nextFen": kw.pop("nextFen", FEN_B),
        "nags": [],
        "annotations": {"arrows": [], "circles": []},
    }
    e.update(kw)
    return e


def card(fen: str, last: float, **kw) -> dict:
    c = {
        "nodeFen": fen,
        "repertoireId": "r1",
        "lastReviewMs": last,
        "lapses": 0,
        "consecutiveColdHits": 0,
        "due": "2026-01-01T00:00:00.000Z",
        "stability": 1.0,
    }
    c.update(kw)
    return c


def node(fen: str, edges=None, c=None, turn="w") -> dict:
    n = {"fen": fen, "turn": turn, "edges": edges or []}
    if c is not None:
        n["card"] = c
    return n


def rep(rid="r1", nodes=None, updated=1000, name="Rep", color="w") -> dict:
    return {
        "id": rid,
        "name": name,
        "color": color,
        "rootFen": FEN_A,
        "nodes": nodes or {},
        "updatedAt": updated,
    }


def payload(*reps) -> dict:
    return {"repertoires": list(reps)}


# ------------------------------ merge logic ------------------------------ #


def test_union_of_disjoint_repertoires():
    m = merge_payloads(payload(rep("b")), payload(rep("a")))
    assert [r["id"] for r in m["repertoires"]] == ["a", "b"]


def test_nodes_merge_by_fen_across_transpositions():
    a = payload(rep(nodes={FEN_A: node(FEN_A, [edge("e7e5")])}))
    b = payload(rep(nodes={FEN_A: node(FEN_A, [edge("c7c5")]), FEN_C: node(FEN_C, turn="b")}))
    m = merge_payloads(a, b)["repertoires"][0]["nodes"]
    assert sorted(m) == sorted([FEN_A, FEN_C])
    assert [e["uci"] for e in m[FEN_A]["edges"]] == ["c7c5", "e7e5"]


def test_edges_merge_by_uci_union_and_conflicting_stats():
    ea = edge("e7e5", nags=[1], gameCount=100, winRate=0.55, comment="a",
              annotations={"arrows": [{"orig": "e7", "dest": "e5", "brush": "green"}], "circles": []})
    eb = edge("e7e5", nags=[3, 1], gameCount=500, winRate=0.60, drawRate=0.2,
              annotations={"arrows": [{"orig": "e7", "dest": "e5", "brush": "green"}],
                           "circles": [{"square": "e5", "brush": "blue"}]})
    m = merge_edges(ea, eb)
    assert m["nags"] == [1, 3]
    assert m["gameCount"] == 500 and m["winRate"] == 0.60 and m["drawRate"] == 0.2
    assert m["comment"] == "a"  # non-null beats missing
    assert len(m["annotations"]["arrows"]) == 1  # deduped
    assert m["annotations"]["circles"] == [{"square": "e5", "brush": "blue"}]
    assert merge_edges(eb, ea) == m


def test_stats_move_together_as_a_unit():
    ea = edge("x", gameCount=10, winRate=0.9)
    eb = edge("x", gameCount=5, winRate=0.1, evalCp=30)
    m = merge_edges(ea, eb)
    assert m["gameCount"] == 10 and m["winRate"] == 0.9 and "evalCp" not in m


def test_card_newer_last_review_wins_both_orders():
    old, new = card(FEN_A, 100, stability=1.0), card(FEN_A, 200, stability=9.0)
    assert merge_cards(old, new) == new
    assert merge_cards(new, old) == new
    assert merge_cards(None, old) == old and merge_cards(old, None) == old


def test_card_conflict_through_payload_merge():
    a = payload(rep(nodes={FEN_A: node(FEN_A, c=card(FEN_A, 100, lapses=1))}))
    b = payload(rep(nodes={FEN_A: node(FEN_A, c=card(FEN_A, 300, lapses=4))}))
    for x, y in ((a, b), (b, a)):
        merged = merge_payloads(x, y)["repertoires"][0]["nodes"][FEN_A]["card"]
        assert merged["lastReviewMs"] == 300 and merged["lapses"] == 4


def test_card_tie_is_deterministic():
    a, b = card(FEN_A, 100, stability=1.0), card(FEN_A, 100, stability=2.0)
    assert merge_cards(a, b) == merge_cards(b, a)


def test_repertoire_metadata_from_newer_updated_at():
    m = merge_payloads(payload(rep(name="old", updated=1)), payload(rep(name="new", updated=2)))
    r = m["repertoires"][0]
    assert r["name"] == "new" and r["updatedAt"] == 2


def _samples():
    p1 = payload(rep(nodes={FEN_A: node(FEN_A, [edge("e7e5", gameCount=1, nags=[1])], card(FEN_A, 10))}, updated=1, name="p1"))
    p2 = payload(rep(nodes={FEN_A: node(FEN_A, [edge("e7e5", gameCount=9, comment="c"), edge("c7c5")], card(FEN_A, 20)),
                            FEN_C: node(FEN_C, turn="b")}, updated=2, name="p2"), rep("z"))
    p3 = payload(rep(nodes={FEN_A: node(FEN_A, [edge("e7e5", gameCount=9, winRate=0.4, comment="b")], card(FEN_A, 20, stability=5.0))}, updated=2, name="p3"))
    return p1, p2, p3


def test_commutative_idempotent_associative():
    p1, p2, p3 = _samples()
    for a, b in itertools.permutations([p1, p2, p3], 2):
        assert merge_payloads(a, b) == merge_payloads(b, a)
    for a in (p1, p2, p3):
        assert merge_payloads(a, a) == merge_payloads(a, {"repertoires": []})
        assert merge_payloads(merge_payloads(a, a), a) == merge_payloads(a, a)
    for a, b, c in itertools.permutations([p1, p2, p3], 3):
        left = merge_payloads(merge_payloads(a, b), c)
        right = merge_payloads(a, merge_payloads(b, c))
        assert left == right
        assert canon(left) == canon(right)  # byte-deterministic


def test_merge_does_not_mutate_inputs():
    p1, p2, _ = _samples()
    s1, s2 = copy.deepcopy(p1), copy.deepcopy(p2)
    merge_payloads(p1, p2)
    assert p1 == s1 and p2 == s2


# -------------------------------- API ---------------------------------- #


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("VENOMREP_DB", str(tmp_path / "test.db"))
    return TestClient(main.app)


def test_get_empty_db(client):
    r = client.get("/api/sync")
    assert r.status_code == 200
    body = r.json()
    assert body["repertoires"] == [] and body["syncedAt"] > 0


def test_post_then_get_round_trip_preserves_extra_fields(client):
    p = payload(rep(nodes={FEN_A: node(FEN_A, [edge("e7e5", gameCount=3)], card(FEN_A, 50, difficulty=4.2))}))
    p["syncedAt"] = 1
    r = client.post("/api/sync", json=p)
    assert r.status_code == 200
    got = client.get("/api/sync").json()
    n = got["repertoires"][0]["nodes"][FEN_A]
    assert n["card"]["difficulty"] == 4.2 and n["card"]["due"] == "2026-01-01T00:00:00.000Z"
    assert n["edges"][0]["gameCount"] == 3
    assert got["repertoires"] == r.json()["repertoires"]


def test_two_clients_merge(client):
    c1 = payload(rep(nodes={FEN_A: node(FEN_A, [edge("e7e5")])}), rep("only1"))
    c2 = payload(rep(nodes={FEN_A: node(FEN_A, [edge("c7c5")])}), rep("only2"))
    client.post("/api/sync", json={**c1, "syncedAt": 1})
    merged = client.post("/api/sync", json={**c2, "syncedAt": 2}).json()
    assert [r["id"] for r in merged["repertoires"]] == ["only1", "only2", "r1"]
    r1 = next(r for r in merged["repertoires"] if r["id"] == "r1")
    assert [e["uci"] for e in r1["nodes"][FEN_A]["edges"]] == ["c7c5", "e7e5"]
    # re-posting is idempotent
    again = client.post("/api/sync", json={**c2, "syncedAt": 3}).json()
    assert again["repertoires"] == merged["repertoires"]


def test_cors_preflight_allows_lan_origin(client):
    r = client.options(
        "/api/sync",
        headers={
            "Origin": "http://192.168.1.50:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert r.status_code == 200
    assert r.headers["access-control-allow-origin"] == "*"


def test_malformed_payload_422(client):
    assert client.post("/api/sync", json={"repertoires": [{"id": "x"}]}).status_code == 422
    assert client.post("/api/sync", json={"repertoires": "nope"}).status_code == 422
