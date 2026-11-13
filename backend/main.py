"""VenomRep sync server — 1-click JSON merge (GET/POST /api/sync).

Run (LAN-accessible, so a phone can reach it):
    cd backend
    python -m venv .venv && .venv\\Scripts\\pip install -r requirements.txt
    .venv\\Scripts\\uvicorn main:app --host 0.0.0.0 --port 8000

Storage: SQLite (stdlib ``sqlite3``). DB path from env ``VENOMREP_DB``
(default: ``backend/venomrep.db``, git-ignored).

Merge semantics (CRDT-style union; commutative, associative, idempotent):
  * Repertoires  - union by ``id``; metadata (name/color/rootFen) from the side
                   with the larger ``updatedAt``; ``updatedAt`` = max.
  * Nodes        - union by NormalizedFen key.
  * Edges        - union by ``uci``; same-uci edges merged field-wise.
  * Cards        - ``FSRSCardState`` conflict: newer ``lastReviewMs`` wins.
  Every tie is broken by canonical JSON comparison, so the result never depends
  on argument order. Output is sorted (repertoires by id, node keys, edges by uci).
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict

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
_SET_FIELDS = ("nags", "annotations")


def merge_edges(a: JSON, b: JSON) -> JSON:
    """Merge two edges sharing the same ``uci`` (associative, commutative, idempotent).

    * ``nags``         - sorted set union.
    * ``annotations``  - deduped union of arrows / circles.
    * stats fields     - taken together, as one unit, from the edge with the larger
                         ``gameCount`` (missing = lowest); tie -> larger canonical JSON.
    * everything else  - per field: a non-null value beats null; if both are non-null,
                         the larger canonical JSON wins (e.g. ``comment``).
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
    merged["nags"] = sorted(set(a.get("nags", [])) | set(b.get("nags", [])))
    merged["annotations"] = merge_annotations(a.get("annotations"), b.get("annotations"))
    return merged

def merge_edge_lists(xs: list[JSON], ys: list[JSON]) -> list[JSON]:
    by_uci: dict[str, JSON] = {}
    for e in [*xs, *ys]:
        uci = e["uci"]
        by_uci[uci] = merge_edges(by_uci[uci], e) if uci in by_uci else e
    return [by_uci[k] for k in sorted(by_uci)]


def merge_nodes(a: JSON, b: JSON) -> JSON:
    merged = {**b, **a} if canon(a) >= canon(b) else {**a, **b}
    merged["edges"] = merge_edge_lists(a.get("edges", []), b.get("edges", []))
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


def merge_repertoires(a: JSON, b: JSON) -> JSON:
    # Metadata from the side with the larger updatedAt (tie -> canon of metadata).
    def meta(r: JSON) -> JSON:
        return {k: v for k, v in r.items() if k != "nodes"}

    ma, mb = meta(a), meta(b)
    ua, ub = ma.get("updatedAt", 0), mb.get("updatedAt", 0)
    winner = ma if ua > ub else mb if ub > ua else _pick(ma, mb)
    merged = {**ma, **mb, **winner}
    merged["updatedAt"] = max(ua, ub)
    merged["nodes"] = merge_node_maps(a.get("nodes", {}), b.get("nodes", {}))
    return merged


def merge_personal_books(a: JSON, b: JSON) -> JSON:
    """Merge two PersonalBook dicts sharing the same ``id``.

    * Unions ``sealedArchiveMonths`` (sorted, deduped).
    * Takes the copy with the higher ``(totalGamesIndexed, lastSyncedTimestampMs)``
      (tie broken by canonical JSON of the book with normalized ``sealedArchiveMonths``).
    """
    sealed = sorted(set(a.get("sealedArchiveMonths", [])) | set(b.get("sealedArchiveMonths", [])))

    def normalize_book(pb: JSON) -> JSON:
        raw_nodes = pb.get("nodes", {}) or {}
        sorted_nodes = {k: raw_nodes[k] for k in sorted(raw_nodes)}
        return {
            **pb,
            "sealedArchiveMonths": sealed,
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

    out: JSON = {
        "repertoires": [by_id[k] for k in sorted(by_id)],
        "personalBooks": [pb_by_id[k] for k in sorted(pb_by_id)],
    }
    tok_a = a.get("lichessToken").strip() if isinstance(a.get("lichessToken"), str) else ""
    tok_b = b.get("lichessToken").strip() if isinstance(b.get("lichessToken"), str) else ""
    if tok_a or tok_b:
        out["lichessToken"] = tok_a if tok_a >= tok_b else tok_b
    return out


def get_env_lichess_token() -> str | None:
    """Resolve `LICHESS_API_TOKEN` from environment or backend/.env / root .env."""
    direct = os.environ.get("LICHESS_API_TOKEN", "").strip()
    if direct:
        return direct
    for candidate in (Path(__file__).parent / ".env", Path(__file__).parent.parent / ".env"):
        if not candidate.is_file():
            continue
        try:
            for raw_line in candidate.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() == "LICHESS_API_TOKEN":
                    cleaned = v.strip().strip('"').strip("'").strip()
                    if cleaned:
                        return cleaned
        except OSError:
            continue
    return None


# --------------------------------------------------------------------------- #
# SQLite persistence
# --------------------------------------------------------------------------- #


def db_path() -> str:
    return os.environ.get("VENOMREP_DB", str(Path(__file__).parent / "venomrep.db"))


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(db_path())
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
    return conn


def load_state() -> JSON:
    with closing(_connect()) as conn:
        rows = conn.execute("SELECT body FROM repertoires ORDER BY id").fetchall()
        pb_rows = conn.execute("SELECT body FROM personal_books ORDER BY id").fetchall()
        tok_row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'lichess_token'"
        ).fetchone()
    state: JSON = {
        "repertoires": [json.loads(r[0]) for r in rows],
        "personalBooks": [json.loads(r[0]) for r in pb_rows],
    }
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
            merged = merge_payloads(stored, incoming)
            incoming_token = (
                incoming.get("lichessToken").strip()
                if isinstance(incoming.get("lichessToken"), str)
                else ""
            )
            effective_token = incoming_token or stored_token or get_env_lichess_token()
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
            if incoming_token:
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
    return merged


# --------------------------------------------------------------------------- #
# FastAPI app
# --------------------------------------------------------------------------- #

app = FastAPI(title="VenomRep Sync", version="0.1.0")

# Wildcard origins, no credentials: valid per CORS spec and allows localhost + LAN phones.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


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
