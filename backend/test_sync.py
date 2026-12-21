"""Tests for the VenomRep sync merge + API.  Run: ``python -m pytest -v`` in backend/."""

from __future__ import annotations

import copy
import itertools
import threading

import pytest
from fastapi.testclient import TestClient

import main
from main import canon, merge_cards, merge_edges, merge_payloads, merge_personal_books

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


def payload(*reps, personal_books=None) -> dict:
    out = {"repertoires": list(reps)}
    if personal_books is not None:
        out["personalBooks"] = list(personal_books)
    return out


def pbook(
    pbid="chesscom:hikaru:w",
    username="Hikaru",
    platform="chesscom",
    color="w",
    total_games=100,
    sealed=None,
    last_synced=1_000,
    nodes=None,
) -> dict:
    return {
        "id": pbid,
        "username": username,
        "platform": platform,
        "color": color,
        "totalGamesIndexed": total_games,
        "sealedArchiveMonths": list(sealed or []),
        "lastSyncedTimestampMs": last_synced,
        "nodes": nodes or {},
    }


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


def test_comment_that_grew_beats_the_old_one():
    old, grown = edge("x", comment="Plan"), edge("x", comment="Plan | Study: attack f7")
    assert merge_edges(old, grown) == merge_edges(grown, old)
    assert merge_edges(old, grown)["comment"] == "Plan | Study: attack f7"


def test_last_comment_edit_wins_even_if_shorter_or_deleted():
    old = edge("x", comment="a long old comment", commentAt=100)
    short = edge("x", comment="new", commentAt=200)
    deleted = edge("x", commentAt=300)
    for a, b in ((old, short), (short, old)):
        assert merge_edges(a, b)["comment"] == "new" and merge_edges(a, b)["commentAt"] == 200
    for a, b in ((short, deleted), (deleted, short)):
        assert "comment" not in merge_edges(a, b)


def test_comment_merge_is_associative():
    edges = [edge("x", comment="b"), edge("x", comment="aa"), edge("x", comment="z", commentAt=5), edge("x"),
             edge("x", commentAt=5)]
    for a, b, c in itertools.permutations(edges, 3):
        assert merge_edges(merge_edges(a, b), c) == merge_edges(a, merge_edges(b, c))


def ucis(r: dict, fen: str = FEN_A) -> list[str]:
    return [e["uci"] for e in r["nodes"][fen]["edges"]]


def order_node(ucis_, at=None) -> dict:
    n = node(FEN_A, [edge(u) for u in ucis_], turn="b")
    if at is not None:
        n["edgeOrderAt"] = at
    return n


def test_move_order_is_kept_not_alphabetical():
    r = rep(nodes={FEN_A: order_node(["e7e5", "c7c5", "a7a6"])})
    m = merge_payloads(payload(r), payload(copy.deepcopy(r)))["repertoires"][0]
    assert ucis(m) == ["e7e5", "c7c5", "a7a6"]


def test_latest_main_line_choice_wins_over_a_stale_copy():
    stale = rep(nodes={FEN_A: order_node(["e7e5", "c7c5"])})
    promoted = rep(nodes={FEN_A: order_node(["c7c5", "e7e5"], at=5000)})
    for a, b in ((stale, promoted), (promoted, stale)):
        m = merge_payloads(payload(a), payload(b))["repertoires"][0]
        assert ucis(m) == ["c7c5", "e7e5"]
        assert m["nodes"][FEN_A]["edgeOrderAt"] == 5000
    newer = rep(nodes={FEN_A: order_node(["e7e5", "c7c5"], at=6000)})
    m = merge_payloads(payload(promoted), payload(newer))["repertoires"][0]
    assert ucis(m) == ["e7e5", "c7c5"]


def test_moves_added_elsewhere_follow_the_chosen_order():
    promoted = rep(nodes={FEN_A: order_node(["c7c5", "e7e5"], at=5000)})
    other = rep(nodes={FEN_A: order_node(["e7e5", "c7c5", "g7g6"])})  # added 1...g6, never reordered
    for a, b in ((promoted, other), (other, promoted)):
        assert ucis(merge_payloads(payload(a), payload(b))["repertoires"][0]) == ["c7c5", "e7e5", "g7g6"]


def test_added_sideline_keeps_existing_order_without_any_reordering():
    old = rep(nodes={FEN_A: order_node(["e7e5", "c7c5"])})
    extended = rep(nodes={FEN_A: order_node(["e7e5", "c7c5", "a7a6"])})
    for a, b in ((old, extended), (extended, old)):
        assert ucis(merge_payloads(payload(a), payload(b))["repertoires"][0]) == ["e7e5", "c7c5", "a7a6"]


def test_move_order_merge_commutative_idempotent_associative():
    p1 = payload(rep(nodes={FEN_A: order_node(["e7e5", "c7c5"])}))
    p2 = payload(rep(nodes={FEN_A: order_node(["c7c5", "e7e5"], at=5000)}))
    p3 = payload(rep(nodes={FEN_A: order_node(["e7e5", "c7c5", "g7g6"])}))
    for a, b in itertools.permutations([p1, p2, p3], 2):
        assert merge_payloads(a, b) == merge_payloads(b, a)
    for a in (p1, p2, p3):
        assert merge_payloads(merge_payloads(a, a), a) == merge_payloads(a, a)
    for a, b, c in itertools.permutations([p1, p2, p3], 3):
        assert canon(merge_payloads(merge_payloads(a, b), c)) == canon(merge_payloads(a, merge_payloads(b, c)))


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
    p1 = payload(
        rep(nodes={FEN_A: node(FEN_A, [edge("e7e5", gameCount=1, nags=[1])], card(FEN_A, 10))}, updated=1, name="p1"),
        personal_books=[pbook(total_games=40, sealed=["2025/01"], last_synced=100)],
    )
    p2 = payload(
        rep(nodes={FEN_A: node(FEN_A, [edge("e7e5", gameCount=9, comment="c"), edge("c7c5")], card(FEN_A, 20)),
                   FEN_C: node(FEN_C, turn="b")}, updated=2, name="p2"),
        rep("z"),
        personal_books=[
            pbook(total_games=120, sealed=["2025/02", "2025/03"], last_synced=300),
            pbook("lichess:drnykterstein:b", username="DrNykterstein", platform="lichess", color="b", total_games=55),
        ],
    )
    p3 = payload(
        rep(nodes={FEN_A: node(FEN_A, [edge("e7e5", gameCount=9, winRate=0.4, comment="b")], card(FEN_A, 20, stability=5.0))}, updated=2, name="p3"),
        personal_books=[pbook(total_games=120, sealed=["2025/01", "2025/04"], last_synced=250)],
    )
    return p1, p2, p3


def test_personal_books_pick_higher_games_and_only_its_own_sealed_months():
    pc = pbook(
        total_games=320,
        sealed=["2025/01", "2025/02"],
        last_synced=1_000,
        nodes={FEN_A: {"fen": FEN_A, "turn": "w", "totalGames": 320, "wins": 200, "draws": 50, "losses": 70, "playerMoves": {}, "opponentMoves": {}}},
    )
    phone = pbook(
        total_games=180,
        sealed=["2025/02", "2025/03"],
        last_synced=2_000,
        nodes={FEN_A: {"fen": FEN_A, "turn": "w", "totalGames": 180, "wins": 100, "draws": 30, "losses": 50, "playerMoves": {}, "opponentMoves": {}}},
    )
    for x, y in ((pc, phone), (phone, pc)):
        merged = merge_personal_books(x, y)
        assert merged["totalGamesIndexed"] == 320
        # 2025/03 was only counted in the losing copy: it must stay open to be fetched again
        assert merged["sealedArchiveMonths"] == ["2025/01", "2025/02"]
        assert merged["nodes"][FEN_A]["totalGames"] == 320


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


# ------------------------------ deletions ------------------------------ #

# root FEN_A --e7e5--> FEN_B --g1f3--> P_NF3 --b8c6--> P_NC6
#        \---c7c5--> P_C5 --g1f3--> P_NF3   (transposition: P_NF3 is also reached via c5)
# FEN_B --d2d4--> P_D4 --e5d4--> P_X (only reachable through d4)
P_C5, P_NF3, P_NC6, P_D4, P_X = "c5", "nf3", "nc6", "d4", "x"


def tree_rep(updated=1000, deleted_edges=None, **edge_kw) -> dict:
    nodes = {
        FEN_A: node(FEN_A, [edge("e7e5", nextFen=FEN_B), edge("c7c5", nextFen=P_C5)], turn="b"),
        FEN_B: node(
            FEN_B,
            [edge("g1f3", nextFen=P_NF3), edge("d2d4", nextFen=P_D4, **edge_kw)],
            card(FEN_B, 10),
        ),
        P_C5: node(P_C5, [edge("g1f3", nextFen=P_NF3)], card(P_C5, 10)),
        P_NF3: node(P_NF3, [edge("b8c6", nextFen=P_NC6)], turn="b"),
        P_NC6: node(P_NC6),
        P_D4: node(P_D4, [edge("e5d4", nextFen=P_X)], turn="b"),
        P_X: node(P_X),
    }
    r = rep(nodes=nodes, updated=updated)
    if deleted_edges is not None:
        r["deletedEdges"] = deleted_edges
    return r


def test_deleted_repertoire_is_not_resurrected_by_a_stale_copy():
    stale = payload(rep("gone", updated=1000), rep("kept", updated=1000))
    deletion = {"repertoires": [], "deletedRepertoires": {"gone": 2000}}
    for a, b in ((stale, deletion), (deletion, stale)):
        m = merge_payloads(a, b)
        assert [r["id"] for r in m["repertoires"]] == ["kept"]
        assert m["deletedRepertoires"] == {"gone": 2000}


def test_repertoire_changed_after_deletion_survives():
    m = merge_payloads(payload(rep("r1", updated=3000)), {"repertoires": [], "deletedRepertoires": {"r1": 2000}})
    assert [r["id"] for r in m["repertoires"]] == ["r1"]
    assert m["deletedRepertoires"] == {"r1": 2000}


def test_deletion_maps_keep_latest_time():
    a = {"repertoires": [], "deletedRepertoires": {"x": 5, "y": 1}}
    b = {"repertoires": [], "deletedRepertoires": {"x": 3, "z": 2}}
    assert merge_payloads(a, b)["deletedRepertoires"] == {"x": 5, "y": 1, "z": 2}


def test_deleted_move_is_not_resurrected_by_a_stale_copy():
    stale = tree_rep(updated=1000)
    edited = tree_rep(updated=2000, deleted_edges={f"{FEN_B}|d2d4": 2000})
    for a, b in ((stale, edited), (edited, stale)):
        m = merge_payloads(payload(a), payload(b))["repertoires"][0]
        assert [e["uci"] for e in m["nodes"][FEN_B]["edges"]] == ["g1f3"]
        # positions only reachable through the deleted move are gone
        assert P_D4 not in m["nodes"] and P_X not in m["nodes"]
        assert m["deletedEdges"] == {f"{FEN_B}|d2d4": 2000}


def test_deleting_a_move_keeps_positions_reached_by_transposition():
    edited = tree_rep(deleted_edges={f"{FEN_B}|g1f3": 2000})
    m = merge_payloads(payload(tree_rep()), payload(edited))["repertoires"][0]
    assert [e["uci"] for e in m["nodes"][FEN_B]["edges"]] == ["d2d4"]
    assert P_NF3 in m["nodes"] and P_NC6 in m["nodes"]  # still reached via 1...c5 2.Nf3


def test_position_left_without_moves_loses_its_card():
    edited = tree_rep(deleted_edges={f"{FEN_B}|g1f3": 2000, f"{FEN_B}|d2d4": 2000})
    m = merge_payloads(payload(tree_rep()), payload(edited))["repertoires"][0]
    assert m["nodes"][FEN_B]["edges"] == []
    assert "card" not in m["nodes"][FEN_B]


def test_move_added_again_after_deletion_survives():
    readded = tree_rep(updated=3000, addedAt=3000)
    deleted = tree_rep(updated=2000, deleted_edges={f"{FEN_B}|d2d4": 2000})
    for a, b in ((readded, deleted), (deleted, readded)):
        m = merge_payloads(payload(a), payload(b))["repertoires"][0]
        assert [e["uci"] for e in m["nodes"][FEN_B]["edges"]] == ["g1f3", "d2d4"]
        assert P_X in m["nodes"]


def test_already_unreachable_positions_are_left_alone():
    r = tree_rep(deleted_edges={f"{FEN_B}|d2d4": 2000})
    r["nodes"]["other-root"] = node("other-root", [edge("a2a3", nextFen="other-next")])
    r["nodes"]["other-next"] = node("other-next")
    m = merge_payloads(payload(r), payload(tree_rep()))["repertoires"][0]
    assert "other-root" in m["nodes"] and "other-next" in m["nodes"]


def test_deletions_merge_commutative_idempotent_associative():
    p1 = payload(tree_rep(updated=1000), rep("solo", updated=1000))
    p2 = {
        "repertoires": [tree_rep(updated=2000, deleted_edges={f"{FEN_B}|d2d4": 2000})],
        "deletedRepertoires": {"solo": 1500},
    }
    p3 = payload(tree_rep(updated=2500, deleted_edges={f"{FEN_B}|g1f3": 2500}))
    for a, b in itertools.permutations([p1, p2, p3], 2):
        assert merge_payloads(a, b) == merge_payloads(b, a)
    for a in (p1, p2, p3):
        assert merge_payloads(merge_payloads(a, a), a) == merge_payloads(a, a)
    for a, b, c in itertools.permutations([p1, p2, p3], 3):
        assert canon(merge_payloads(merge_payloads(a, b), c)) == canon(merge_payloads(a, merge_payloads(b, c)))


# -------------------------------- API ---------------------------------- #


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("VENOMREP_DB", str(tmp_path / "test.db"))
    return TestClient(main.app)


def test_get_empty_db(client):
    r = client.get("/api/sync")
    assert r.status_code == 200
    body = r.json()
    assert body["repertoires"] == [] and body["personalBooks"] == [] and body["syncedAt"] > 0


def test_personal_books_api_sync_round_trip(client):
    pc_payload = {
        "repertoires": [rep("r1")],
        "personalBooks": [
            pbook(
                pbid="chesscom:hikaru:w",
                total_games=450,
                sealed=["2025/01", "2025/02"],
                last_synced=1_500,
            )
        ],
        "syncedAt": 1,
    }
    phone_payload = {
        "repertoires": [rep("r1")],
        "personalBooks": [
            pbook(
                pbid="chesscom:hikaru:w",
                total_games=210,
                sealed=["2025/02", "2025/03"],
                last_synced=2_000,
            )
        ],
        "syncedAt": 2,
    }
    client.post("/api/sync", json=pc_payload)
    merged = client.post("/api/sync", json=phone_payload).json()
    assert len(merged["personalBooks"]) == 1
    pb = merged["personalBooks"][0]
    assert pb["id"] == "chesscom:hikaru:w"
    assert pb["totalGamesIndexed"] == 450
    assert pb["sealedArchiveMonths"] == ["2025/01", "2025/02"]
    got = client.get("/api/sync").json()
    assert got["personalBooks"] == merged["personalBooks"]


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


def test_study_annotations_round_trip(client):
    study_edge = edge(
        "e7e5",
        nags=[1, 5, 146],
        comment='Najdorf – "best" 🔥 {f7}',
        commentAt=1234,
        annotations={
            "arrows": [{"orig": "b1", "dest": "c3", "brush": "blue"}, {"orig": "e2", "dest": "e4", "brush": "green"}],
            "circles": [{"square": "f7", "brush": "red"}],
        },
    )
    n = node(FEN_A, [study_edge], card(FEN_A, 50, difficulty=4.2, reps=7))
    client.post("/api/sync", json={**payload(rep(nodes={FEN_A: n})), "syncedAt": 1})
    client.post("/api/sync", json={**payload(rep(nodes={FEN_A: n})), "syncedAt": 2})
    got = client.get("/api/sync").json()["repertoires"][0]["nodes"][FEN_A]
    assert got["edges"] == [study_edge]
    assert got["card"] == n["card"]


def test_concurrent_posts_lose_nothing(client):
    errors = []

    def push(i: int) -> None:
        try:
            body = {**payload(rep(nodes={f"fen{i}": node(f"fen{i}")}), rep(f"own{i}")), "syncedAt": i}
            assert client.post("/api/sync", json=body).status_code == 200
        except Exception as err:  # surfaced below: an exception in a thread would go unnoticed
            errors.append(err)

    threads = [threading.Thread(target=push, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    reps = {r["id"]: r for r in client.get("/api/sync").json()["repertoires"]}
    assert set(reps) == {"r1", *(f"own{i}" for i in range(8))}
    assert set(reps["r1"]["nodes"]) == {f"fen{i}" for i in range(8)}


def test_failed_merge_leaves_the_stored_state_untouched(client, monkeypatch):
    client.post("/api/sync", json={**payload(rep("keep")), "syncedAt": 1})
    real = main.canon

    def broken(obj):
        if isinstance(obj, dict) and obj.get("id") == "new":
            raise RuntimeError("disk full")
        return real(obj)

    monkeypatch.setattr(main, "canon", broken)
    with pytest.raises(RuntimeError):
        client.post("/api/sync", json={**payload(rep("new")), "syncedAt": 2})
    monkeypatch.setattr(main, "canon", real)
    assert [r["id"] for r in client.get("/api/sync").json()["repertoires"]] == ["keep"]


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


def test_deletions_survive_a_stale_device_sync(client):
    # Phone and desktop both have r1 (with 1.e4 e5 2.d4) and r2.
    client.post("/api/sync", json={**payload(tree_rep(updated=1000), rep("r2")), "syncedAt": 1})
    # Desktop deletes r2 and the move 2.d4, then syncs.
    desktop = {
        "repertoires": [tree_rep(updated=2000, deleted_edges={f"{FEN_B}|d2d4": 2000})],
        "deletedRepertoires": {"r2": 2000},
        "syncedAt": 2,
    }
    client.post("/api/sync", json=desktop)
    # Phone syncs its old copies: nothing comes back.
    phone = client.post("/api/sync", json={**payload(tree_rep(updated=1000), rep("r2")), "syncedAt": 3}).json()
    assert [r["id"] for r in phone["repertoires"]] == ["r1"]
    assert phone["deletedRepertoires"] == {"r2": 2000}
    r1 = phone["repertoires"][0]
    assert [e["uci"] for e in r1["nodes"][FEN_B]["edges"]] == ["g1f3"]
    got = client.get("/api/sync").json()
    assert got["repertoires"] == phone["repertoires"]
    assert got["deletedRepertoires"] == {"r2": 2000}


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
    assert r.headers["access-control-allow-origin"] == "http://192.168.1.50:5173"


def test_malformed_payload_422(client):
    assert client.post("/api/sync", json={"repertoires": [{"id": "x"}]}).status_code == 422
    assert client.post("/api/sync", json={"repertoires": "nope"}).status_code == 422


def test_lichess_token_sync_and_env_fallback(client, monkeypatch):
    monkeypatch.setenv("LICHESS_API_TOKEN", "lip_env_default")
    initial = client.get("/api/sync").json()
    assert initial["lichessToken"] == "lip_env_default"

    res = client.post(
        "/api/sync",
        json={"repertoires": [], "lichessToken": "lip_user_override", "syncedAt": 5},
    ).json()
    assert res["lichessToken"] == "lip_user_override"

    after = client.get("/api/sync").json()
    assert after["lichessToken"] == "lip_user_override"

    # Explicit empty string clears the stored token (falls back to env if present, else omitted).
    monkeypatch.delenv("LICHESS_API_TOKEN", raising=False)
    cleared = client.post(
        "/api/sync",
        json={"repertoires": [], "lichessToken": "", "syncedAt": 6},
    ).json()
    assert "lichessToken" not in cleared
    assert "lichessToken" not in client.get("/api/sync").json()
