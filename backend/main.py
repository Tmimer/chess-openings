"""VenomRep sync server — 1-click JSON merge (GET/POST /api/sync).

Run (LAN-accessible, so a phone can reach it):
    cd backend
    python -m venv .venv && .venv\\Scripts\\pip install -r requirements.txt
    .venv\\Scripts\\uvicorn main:app --host 0.0.0.0 --port 8000

Access: only the app's own pages (this computer, the home network, the published site). Allow more
with env ``VENOMREP_ALLOWED_ORIGINS``; see ``origin_guard.py``.

Storage: SQLite (stdlib ``sqlite3``). DB path from env ``VENOMREP_DB``
(default: ``backend/venomrep.db``, git-ignored).

Merge semantics (CRDT-style union; commutative, associative, idempotent):
  * Repertoires  - union by ``id``; metadata (name/color/rootFen) from the side
                   with the larger ``updatedAt``; ``updatedAt`` = max.
  * Nodes        - union by NormalizedFen key.
  * Edges        - union by ``uci``; same-uci edges merged field-wise. Order is kept (the first
                   move is the main line): it comes from the copy whose node has the larger
                   ``edgeOrderAt`` (last "make main line"), moves only the other copy has follow.
  * Comments     - the last edit wins (``commentAt``); without edit times, the longer one.
  * Cards        - ``FSRSCardState`` conflict: newer ``lastReviewMs`` wins.
  * Personal books - one whole copy wins (most games, then latest sync), including its
                   ``sealedArchiveMonths``: a month sealed only in the losing copy was never
                   counted in the winning one, so it must be fetched again.
  Every tie is broken by canonical JSON comparison, so the result never depends
  on argument order. Output is sorted (repertoires by id, node keys); edges keep their order.

Deletions (so a union merge doesn't bring deleted things back):
  * ``deletedRepertoires`` (payload, id -> deletedAt ms) - latest time per id is kept.
    A repertoire is dropped unless it changed after the deletion (``updatedAt > deletedAt``).
  * ``deletedEdges`` (repertoire, "parentFen|uci" -> deletedAt ms) - latest time per key.
    A move is dropped unless it was added again after the deletion (edge ``addedAt > deletedAt``).
    Positions only reachable through dropped moves are removed too, and a position left
    without moves loses its card.
  Deletion records are kept forever (they are small).
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict

from lichess_proxy import get_env_lichess_token
from lichess_proxy import router as lichess_router
from origin_guard import OriginGuard

JSON = dict[str, Any]

# --------------------------------------------------------------------------- #
# Pydantic models (mirror src/core/types.ts; extra fields are preserved so that
# ts-fsrs Card fields such as due/stability/difficulty round-trip untouched).
# --------------------------------------------------------------------------- #


class _Open(BaseModel):
    model_config = ConfigDict(extra="allow")


class Arrow(_Open):
    orig: str
    dest: str
    brush: str


class Circle(_Open):
    square: str
    brush: str


class BoardAnnotation(_Open):
    arrows: list[Arrow] = []
    circles: list[Circle] = []


class RepertoireEdge(_Open):
    uci: str
    san: str
    nextFen: str
    nags: list[int] = []
    comment: str | None = None
    annotations: BoardAnnotation = BoardAnnotation()
    gameCount: float | None = None
    winRate: float | None = None
    drawRate: float | None = None
    venomScore: float | None = None
    evalCp: float | None = None


class FSRSCardState(_Open):
    nodeFen: str
    repertoireId: str
    lastReviewMs: float
    lapses: int
    consecutiveColdHits: int


class RepertoireNode(_Open):
    fen: str
    turn: str
    edges: list[RepertoireEdge] = []
    card: FSRSCardState | None = None


class Repertoire(_Open):
    id: str
    name: str
    color: str
    rootFen: str
    nodes: dict[str, RepertoireNode] = {}
    updatedAt: float


class PersonalMoveStat(_Open):
    uci: str
    san: str
    nextFen: str
    games: int = 0
    wins: int = 0
    draws: int = 0
    losses: int = 0
    lastPlayedMs: float = 0
    avgOpponentRating: float = 0


class PersonalNode(_Open):
    fen: str
    turn: str
    totalGames: int = 0
    wins: int = 0
    draws: int = 0
    losses: int = 0
    playerMoves: dict[str, PersonalMoveStat] = {}
    opponentMoves: dict[str, PersonalMoveStat] = {}


class PersonalBook(_Open):
    id: str
    username: str
    platform: str
    color: str
    totalGamesIndexed: int = 0
    sealedArchiveMonths: list[str] = []
    lastSyncedTimestampMs: float = 0
    nodes: dict[str, PersonalNode] = {}


class SyncPayload(_Open):
    repertoires: list[Repertoire] = []
    personalBooks: list[PersonalBook] = []
    syncedAt: float = 0
    lichessToken: str | None = None
    deletedRepertoires: dict[str, float] = {}


# --------------------------------------------------------------------------- #
# Pure merge functions (operate on plain JSON dicts)
# --------------------------------------------------------------------------- #


def canon(obj: Any) -> str:
    """Canonical JSON used for deterministic tie-breaking."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _pick(a: Any, b: Any) -> Any:
    """Order-independent choice between two values (larger canonical JSON)."""
    return a if canon(a) >= canon(b) else b


def merge_cards(a: JSON | None, b: JSON | None) -> JSON | None:
    """Newer ``lastReviewMs`` wins; tie -> larger canonical JSON."""
    if a is None:
        return b
    if b is None:
        return a
    ta, tb = a.get("lastReviewMs", 0), b.get("lastReviewMs", 0)
    if ta != tb:
        return a if ta > tb else b
    return _pick(a, b)


def _merge_shapes(xs: list[JSON], ys: list[JSON]) -> list[JSON]:
    """Deduped union of arrows/circles, sorted canonically."""
    seen = {canon(x): x for x in [*xs, *ys]}
    return [seen[k] for k in sorted(seen)]


def merge_annotations(a: JSON | None, b: JSON | None) -> JSON:
    a, b = a or {}, b or {}
    return {
        "arrows": _merge_shapes(a.get("arrows", []), b.get("arrows", [])),
        "circles": _merge_shapes(a.get("circles", []), b.get("circles", [])),
    }


_STATS = ("gameCount", "winRate", "drawRate", "venomScore", "evalCp")
_SET_FIELDS = ("nags", "annotations", "addedAt", "comment", "commentAt")


def _merge_comment(a: JSON, b: JSON) -> JSON:
    """``comment`` + ``commentAt`` of the edge whose comment was edited last (possibly: deleted).

    Without edit times the longer comment wins, so ``"A | B"`` beats the ``"A"`` it grew from.
    """

    def rank(e: JSON) -> tuple[float, int, str]:
        text = e.get("comment") or ""
        return (e.get("commentAt") or 0, len(text), text)

    winner = a if rank(a) >= rank(b) else b
    return {k: winner[k] for k in ("comment", "commentAt") if winner.get(k) is not None}


def merge_edges(a: JSON, b: JSON) -> JSON:
    """Merge two edges sharing the same ``uci`` (associative, commutative, idempotent).

    * ``nags``         - sorted set union.
    * ``annotations``  - deduped union of arrows / circles.
    * stats fields     - taken together, as one unit, from the edge with the larger
                         ``gameCount`` (missing = lowest); tie -> larger canonical JSON.
    * ``comment``      - see :func:`_merge_comment`.
    * everything else  - per field: a non-null value beats null; if both are non-null,
                         the larger canonical JSON wins.
    """

    def stats(e: JSON) -> JSON:
        return {k: e[k] for k in _STATS if e.get(k) is not None}

    def rank(e: JSON) -> tuple[float, str]:
        gc = e.get("gameCount")
        return (-1.0 if gc is None else float(gc), canon(stats(e)))

    merged: JSON = {}
    for key in (set(a) | set(b)) - set(_STATS) - set(_SET_FIELDS):
        va, vb = a.get(key), b.get(key)
        if va is None:
            merged[key] = vb
        elif vb is None:
            merged[key] = va
        else:
            merged[key] = _pick(va, vb)
        if merged[key] is None:
            del merged[key]
    merged.update(stats(a if rank(a) >= rank(b) else b))
    merged.update(_merge_comment(a, b))
    merged["nags"] = sorted(set(a.get("nags", [])) | set(b.get("nags", [])))
    merged["annotations"] = merge_annotations(a.get("annotations"), b.get("annotations"))
    added = [t for t in (a.get("addedAt"), b.get("addedAt")) if t is not None]
    if added:
        merged["addedAt"] = max(added)
    return merged


def _order_key(order_at: float, edges: list[JSON]) -> tuple[float, str]:
    # Latest explicit reorder wins. On a tie, the smaller canonical uci list wins: when one list
    # extends the other, that is the longer one, which knows the order of more moves.
    ucis = [e["uci"] for e in edges]
    return (-order_at, canon(ucis))


def merge_edge_lists(
    xs: list[JSON], ys: list[JSON], x_order_at: float = 0, y_order_at: float = 0
) -> list[JSON]:
    """Union by ``uci``, keeping move order (the first move is the main line).

    The order comes from the copy reordered last (``edgeOrderAt``); moves only the other copy
    has follow, in that copy's order.
    """
    by_uci: dict[str, JSON] = {}
    for e in [*xs, *ys]:
        uci = e["uci"]
        by_uci[uci] = merge_edges(by_uci[uci], e) if uci in by_uci else e
    first, second = (
        (xs, ys) if _order_key(x_order_at, xs) <= _order_key(y_order_at, ys) else (ys, xs)
    )
    order: list[str] = []
    for e in [*first, *second]:
        if e["uci"] not in order:
            order.append(e["uci"])
    return [by_uci[k] for k in order]


def merge_nodes(a: JSON, b: JSON) -> JSON:
    merged = {**b, **a} if canon(a) >= canon(b) else {**a, **b}
    at_a, at_b = a.get("edgeOrderAt") or 0, b.get("edgeOrderAt") or 0
    merged["edges"] = merge_edge_lists(a.get("edges", []), b.get("edges", []), at_a, at_b)
    if at_a or at_b:
        merged["edgeOrderAt"] = max(at_a, at_b)
    else:
        merged.pop("edgeOrderAt", None)
    card = merge_cards(a.get("card"), b.get("card"))
    if card is None:
        merged.pop("card", None)
    else:
        merged["card"] = card
    return merged


def merge_node_maps(a: dict[str, JSON], b: dict[str, JSON]) -> dict[str, JSON]:
    out: dict[str, JSON] = {}
    for fen in sorted(set(a) | set(b)):
        if fen in a and fen in b:
            out[fen] = merge_nodes(a[fen], b[fen])
        else:
            out[fen] = a.get(fen) or b[fen]
    return out


def merge_deletions(a: dict[str, float] | None, b: dict[str, float] | None) -> dict[str, float]:
    """Union of two ``key -> deletedAt`` maps, keeping the latest time per key (sorted keys)."""
    out: dict[str, float] = {}
    for m in (a or {}, b or {}):
        for k, t in m.items():
            out[k] = max(out.get(k, t), t)
    return {k: out[k] for k in sorted(out)}


def _reachable(nodes: dict[str, JSON], root: str) -> set[str]:
    seen, stack = {root}, [root]
    while stack:
        for e in nodes.get(stack.pop(), {}).get("edges", []):
            nxt = e.get("nextFen")
            if nxt is not None and nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return seen


def apply_edge_deletions(rep: JSON) -> JSON:
    """Drop moves deleted after they were (last) added, then the positions only they led to."""
    deleted = rep.get("deletedEdges") or {}
    if not deleted:
        return rep
    nodes: dict[str, JSON] = rep.get("nodes", {})
    root = rep.get("rootFen", "")
    out_nodes: dict[str, JSON] = {}
    for fen, n in nodes.items():
        edges = n.get("edges", [])
        kept = [
            e
            for e in edges
            if f"{fen}|{e['uci']}" not in deleted
            or (e.get("addedAt") or 0) > deleted[f"{fen}|{e['uci']}"]
        ]
        if len(kept) == len(edges):
            out_nodes[fen] = n
            continue
        nn = {**n, "edges": kept}
        if not kept:
            nn.pop("card", None)  # no move left to train here
        out_nodes[fen] = nn
    # Remove positions that only the dropped moves reached. Positions that were already
    # unreachable (e.g. extra start positions from a multi-game PGN) are left alone.
    lost = _reachable(nodes, root) - _reachable(out_nodes, root)
    for fen in lost:
        del out_nodes[fen]
    return {**rep, "nodes": {k: out_nodes[k] for k in sorted(out_nodes)}}


def merge_repertoires(a: JSON, b: JSON) -> JSON:
    # Metadata from the side with the larger updatedAt (tie -> canon of metadata).
    def meta(r: JSON) -> JSON:
        return {k: v for k, v in r.items() if k not in ("nodes", "deletedEdges")}

    ma, mb = meta(a), meta(b)
    ua, ub = ma.get("updatedAt", 0), mb.get("updatedAt", 0)
    winner = ma if ua > ub else mb if ub > ua else _pick(ma, mb)
    merged = {**ma, **mb, **winner}
    merged["updatedAt"] = max(ua, ub)
    merged["nodes"] = merge_node_maps(a.get("nodes", {}), b.get("nodes", {}))
    deleted = merge_deletions(a.get("deletedEdges"), b.get("deletedEdges"))
    if deleted:
        merged["deletedEdges"] = deleted
    return apply_edge_deletions(merged)


def merge_personal_books(a: JSON, b: JSON) -> JSON:
    """Merge two PersonalBook dicts sharing the same ``id``.

    Takes the whole copy with the higher ``(totalGamesIndexed, lastSyncedTimestampMs)`` (tie:
    canonical JSON). The other copy's sealed months are *not* added: their games are not in the
    winning copy, and a sealed month is never fetched again.
    """

    def normalize_book(pb: JSON) -> JSON:
        raw_nodes = pb.get("nodes", {}) or {}
        sorted_nodes = {k: raw_nodes[k] for k in sorted(raw_nodes)}
        return {
            **pb,
            "sealedArchiveMonths": sorted(set(pb.get("sealedArchiveMonths", []))),
            "nodes": sorted_nodes,
        }

    na, nb = normalize_book(a), normalize_book(b)

    def rank(pb: JSON) -> tuple[int, float, str]:
        return (
            int(pb.get("totalGamesIndexed", 0)),
            float(pb.get("lastSyncedTimestampMs", 0)),
            canon(pb),
        )

    return na if rank(na) >= rank(nb) else nb


def merge_payloads(a: JSON, b: JSON) -> JSON:
    """Merge two SyncPayload dicts. ``syncedAt`` is left to the caller."""
    by_id: dict[str, JSON] = {}
    for r in [*a.get("repertoires", []), *b.get("repertoires", [])]:
        rid = r["id"]
        by_id[rid] = merge_repertoires(by_id[rid], r) if rid in by_id else merge_repertoires(r, r)

    pb_by_id: dict[str, JSON] = {}
    for pb in [*a.get("personalBooks", []), *b.get("personalBooks", [])]:
        pbid = pb["id"]
        pb_by_id[pbid] = (
            merge_personal_books(pb_by_id[pbid], pb)
            if pbid in pb_by_id
            else merge_personal_books(pb, pb)
        )

    deleted = merge_deletions(a.get("deletedRepertoires"), b.get("deletedRepertoires"))
    kept = [
        by_id[k]
        for k in sorted(by_id)
        if k not in deleted or by_id[k].get("updatedAt", 0) > deleted[k]
    ]

    out: JSON = {
        "repertoires": kept,
        "personalBooks": [pb_by_id[k] for k in sorted(pb_by_id)],
    }
    if deleted:
        out["deletedRepertoires"] = deleted
    tok_a = a.get("lichessToken").strip() if isinstance(a.get("lichessToken"), str) else ""
    tok_b = b.get("lichessToken").strip() if isinstance(b.get("lichessToken"), str) else ""
    if tok_a or tok_b:
        out["lichessToken"] = tok_a if tok_a >= tok_b else tok_b
    return out


# --------------------------------------------------------------------------- #
# SQLite persistence
# --------------------------------------------------------------------------- #


def db_path() -> str:
    return os.environ.get("VENOMREP_DB", str(Path(__file__).parent / "venomrep.db"))


_DB_INIT_LOCK = threading.Lock()


def _connect() -> sqlite3.Connection:
    path = db_path()
    conn = sqlite3.connect(path, timeout=30)
    conn.execute("PRAGMA busy_timeout=30000")
    with _DB_INIT_LOCK:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS repertoires ("
            "id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at REAL NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS personal_books ("
            "id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at REAL NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS app_settings ("
            "key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS deleted_repertoires ("
            "id TEXT PRIMARY KEY, deleted_at REAL NOT NULL)"
        )
    return conn


def _load_deleted(conn: sqlite3.Connection) -> dict[str, float]:
    rows = conn.execute("SELECT id, deleted_at FROM deleted_repertoires ORDER BY id").fetchall()
    return {r[0]: r[1] for r in rows}


def load_state() -> JSON:
    with closing(_connect()) as conn:
        # One read transaction: a concurrent POST can't slip in between the SELECTs.
        conn.isolation_level = None
        conn.execute("BEGIN")
        rows = conn.execute("SELECT body FROM repertoires ORDER BY id").fetchall()
        pb_rows = conn.execute("SELECT body FROM personal_books ORDER BY id").fetchall()
        tok_row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'lichess_token'"
        ).fetchone()
        deleted = _load_deleted(conn)
        conn.execute("COMMIT")
    state: JSON = {
        "repertoires": [json.loads(r[0]) for r in rows],
        "personalBooks": [json.loads(r[0]) for r in pb_rows],
    }
    if deleted:
        state["deletedRepertoires"] = deleted
    stored_token = tok_row[0].strip() if tok_row and isinstance(tok_row[0], str) else ""
    effective_token = stored_token or get_env_lichess_token()
    if effective_token:
        state["lichessToken"] = effective_token
    return state


def merge_into_db(incoming: JSON) -> JSON:
    """Atomically merge ``incoming`` with stored state and persist the result."""
    with closing(_connect()) as conn:
        conn.isolation_level = None  # manual transaction control
        conn.execute("BEGIN IMMEDIATE")
        try:
            rows = conn.execute("SELECT body FROM repertoires").fetchall()
            pb_rows = conn.execute("SELECT body FROM personal_books").fetchall()
            tok_row = conn.execute(
                "SELECT value FROM app_settings WHERE key = 'lichess_token'"
            ).fetchone()
            stored_token = tok_row[0].strip() if tok_row and isinstance(tok_row[0], str) else ""
            stored: JSON = {
                "repertoires": [json.loads(r[0]) for r in rows],
                "personalBooks": [json.loads(r[0]) for r in pb_rows],
            }
            if stored_token:
                stored["lichessToken"] = stored_token
            stored_deleted = _load_deleted(conn)
            if stored_deleted:
                stored["deletedRepertoires"] = stored_deleted
            merged = merge_payloads(stored, incoming)
            has_token_field = "lichessToken" in incoming and isinstance(incoming.get("lichessToken"), str)
            incoming_token = incoming["lichessToken"].strip() if has_token_field else ""
            token_cleared = has_token_field and incoming_token == ""
            effective_token = (
                (get_env_lichess_token() or "")
                if token_cleared
                else (incoming_token or stored_token or (get_env_lichess_token() or ""))
            )
            conn.execute("DELETE FROM repertoires")
            conn.executemany(
                "INSERT INTO repertoires (id, body, updated_at) VALUES (?, ?, ?)",
                [(r["id"], canon(r), r.get("updatedAt", 0)) for r in merged["repertoires"]],
            )
            conn.execute("DELETE FROM personal_books")
            conn.executemany(
                "INSERT INTO personal_books (id, body, updated_at) VALUES (?, ?, ?)",
                [
                    (pb["id"], canon(pb), pb.get("lastSyncedTimestampMs", 0))
                    for pb in merged.get("personalBooks", [])
                ],
            )
            conn.execute("DELETE FROM deleted_repertoires")
            conn.executemany(
                "INSERT INTO deleted_repertoires (id, deleted_at) VALUES (?, ?)",
                list(merged.get("deletedRepertoires", {}).items()),
            )
            if token_cleared:
                conn.execute("DELETE FROM app_settings WHERE key = 'lichess_token'")
            elif incoming_token:
                conn.execute(
                    "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('lichess_token', ?)",
                    (incoming_token,),
                )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    if effective_token:
        merged["lichessToken"] = effective_token
    else:
        merged.pop("lichessToken", None)
    return merged


# --------------------------------------------------------------------------- #
# FastAPI app
# --------------------------------------------------------------------------- #

app = FastAPI(title="VenomRep Sync", version="0.1.0")

# `OriginGuard` (added last, so it runs first) has already refused every page that isn't ours; the
# CORS answer names the page instead of `*`, so a cached copy is of no use to anybody else.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=".*",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Retry-After"],
)
app.add_middleware(OriginGuard)
app.include_router(lichess_router)


def _now_ms() -> int:
    return int(time.time() * 1000)


@app.get("/api/health")
def health() -> JSON:
    return {"status": "ok"}


@app.get("/api/sync")
def get_sync() -> JSON:
    state = load_state()
    return {**state, "syncedAt": _now_ms()}


@app.post("/api/sync")
def post_sync(payload: SyncPayload = Body(...)) -> JSON:
    incoming = payload.model_dump(mode="json", exclude={"syncedAt"}, exclude_none=True)
    merged = merge_into_db(incoming)
    return {**merged, "syncedAt": _now_ms()}
