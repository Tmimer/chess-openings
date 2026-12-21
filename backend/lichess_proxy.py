"""Lichess proxy routes (CONTRACTS.md Section 4).

  * ``GET /api/lichess/study/{study_id}``     -> study PGN (also accepts ``?url=<study URL>``)
  * ``GET /api/lichess/explorer/{endpoint}``  -> opening explorer (``lichess`` or ``masters``)

All outbound requests share one :class:`LichessGate`:
  * one request at a time, with a minimum pause between requests;
  * HTTP 429 starts a cooldown (60 s, or longer if Lichess says so). During it no request goes
    out; callers get HTTP 429 with ``Retry-After`` straight away instead of hanging.

Token: ``LICHESS_API_TOKEN`` (environment or ``.env``) wins; otherwise the client's
``Authorization: Bearer`` or ``X-Lichess-Token`` header is passed on.
"""

from __future__ import annotations

import asyncio
import math
import os
import re
import sqlite3
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request

STUDY_URL = "https://lichess.org/api/study/{study_id}.pgn"
STUDY_PARAMS = {"comments": "true", "variations": "true", "clocks": "false", "orientation": "true"}
EXPLORER_URL = "https://explorer.lichess.ovh/{endpoint}"

COOLDOWN_S = 60.0
MAX_COOLDOWN_S = 600.0
MIN_INTERVAL_S = 1.0
EXPLORER_INTERVAL_S = 0.2  # small answers; the app asks for dozens of positions in a row
STUDY_TTL_S = 15 * 60.0
MAX_CACHED_STUDIES = 64
USER_AGENT = "chess-opening-trainer-proxy/1.0"

# Query parameters passed on to the explorer; anything else is dropped.
_COMMON_PARAMS = {"fen", "play", "since", "until", "moves", "topGames"}
EXPLORER_PARAMS: dict[str, set[str]] = {
    "lichess": _COMMON_PARAMS | {"variant", "speeds", "ratings", "recentGames", "history"},
    "masters": _COMMON_PARAMS,
}


def get_env_lichess_token() -> str | None:
    """Resolve `LICHESS_API_TOKEN` from environment or backend/.env / root .env."""
    direct = os.environ.get("LICHESS_API_TOKEN", "").strip()
    if direct:
        return direct
    for candidate in (Path(__file__).parent / ".env", Path(__file__).parent.parent / ".env"):
        if not candidate.is_file():
            continue
        try:
            # Windows tools like to save with a BOM or as UTF-16 (`echo ... > .env` in PowerShell).
            raw = candidate.read_bytes()
            encoding = "utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig"
            for raw_line in raw.decode(encoding).splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() == "LICHESS_API_TOKEN":
                    cleaned = v.strip().strip('"').strip("'").strip()
                    if cleaned:
                        return cleaned
        except (OSError, UnicodeDecodeError):
            continue
    return None


def get_stored_lichess_token() -> str | None:
    """Fallback to the synced Lichess token persisted in SQLite `app_settings`, if present."""
    path = Path(os.environ.get("VENOMREP_DB", str(Path(__file__).parent / "venomrep.db")))
    if not path.is_file():
        return None
    try:
        conn = sqlite3.connect(str(path), timeout=5)
        try:
            row = conn.execute(
                "SELECT value FROM app_settings WHERE key = 'lichess_token'"
            ).fetchone()
        finally:
            conn.close()
        if row and isinstance(row[0], str) and row[0].strip():
            return row[0].strip()
    except sqlite3.Error:
        return None
    return None


# --------------------------------------------------------------------------- #
# Study ids
# --------------------------------------------------------------------------- #

_STUDY_ID = re.compile(r"[A-Za-z0-9]{8}")
_STUDY_PATH = re.compile(r"/(?:api/)?study/(?:embed/)?([A-Za-z0-9]{8})(?:\.pgn)?(?:/.*)?")


def extract_study_id(raw: str) -> str | None:
    """The 8-character study id from a bare id or a lichess.org study URL, else ``None``."""
    text = raw.strip()
    if _STUDY_ID.fullmatch(text):
        return text
    if "://" not in text:
        text = f"https://{text}"
    try:
        parts = urlsplit(text)
        host = (parts.hostname or "").lower()
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or host not in ("lichess.org", "www.lichess.org"):
        return None
    match = _STUDY_PATH.fullmatch(parts.path)
    return match.group(1) if match else None


# --------------------------------------------------------------------------- #
# Single-concurrency gate
# --------------------------------------------------------------------------- #


class CooldownActive(Exception):
    """Lichess rate-limited us; no request may go out for ``retry_after`` seconds."""

    def __init__(self, retry_after: float) -> None:
        super().__init__(f"Lichess rate limit: retry in {retry_after:.0f}s")
        self.retry_after = retry_after


class LichessGate:
    """One outbound Lichess request at a time, spaced out, with a cooldown after HTTP 429."""

    def __init__(
        self,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        cooldown_s: float = COOLDOWN_S,
        min_interval_s: float = MIN_INTERVAL_S,
        timeout_s: float = 30.0,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._transport = transport
        self._cooldown_s = cooldown_s
        self._min_interval_s = min_interval_s
        self._timeout_s = timeout_s
        self._clock = clock
        self._sleep = sleep
        self._lock = asyncio.Lock()
        self._cooldown_until = -math.inf
        self._next_allowed_at = -math.inf

    @property
    def cooldown_remaining(self) -> float:
        return max(0.0, self._cooldown_until - self._clock())

    def _check_cooldown(self) -> None:
        remaining = self.cooldown_remaining
        if remaining > 0:
            raise CooldownActive(remaining)

    def _start_cooldown(self, response: httpx.Response) -> None:
        try:
            asked = float(response.headers.get("Retry-After", ""))
        except ValueError:
            asked = 0.0
        if not math.isfinite(asked):
            asked = 0.0
        seconds = min(max(self._cooldown_s, asked), max(self._cooldown_s, MAX_COOLDOWN_S))
        self._cooldown_until = self._clock() + seconds

    async def get(
        self,
        url: str,
        *,
        params: dict[str, str],
        headers: dict[str, str],
        recheck: Callable[[], Any] | None = None,
        min_interval_s: float | None = None,
    ) -> Any:
        """GET ``url``, then keep the line quiet for ``min_interval_s``. ``recheck`` runs once the request's turn comes: if it returns something
        (another request filled the cache meanwhile), that is returned and nothing is sent.

        Raises :class:`CooldownActive` while rate-limited, also for the request that hit the 429.
        """
        self._check_cooldown()
        async with self._lock:
            if recheck is not None and (ready := recheck()) is not None:
                return ready
            self._check_cooldown()  # a 429 may have arrived while we waited for our turn
            wait = self._next_allowed_at - self._clock()
            if wait > 0:
                await self._sleep(wait)
            try:
                async with httpx.AsyncClient(
                    transport=self._transport, timeout=self._timeout_s, follow_redirects=False
                ) as client:
                    response = await client.get(
                        url, params=params, headers={"User-Agent": USER_AGENT, **headers}
                    )
            finally:
                pause = self._min_interval_s if min_interval_s is None else min_interval_s
                self._next_allowed_at = self._clock() + pause
            if response.status_code == 429:
                self._start_cooldown(response)
                self._check_cooldown()
            return response


# --------------------------------------------------------------------------- #
# Proxy service
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class _CachedStudy:
    pgn: str
    fetched_at: str
    expires_at: float
    # The client token it was fetched with, if any: a private study must not be served to others.
    client_token: str | None


class LichessProxy:
    def __init__(
        self,
        gate: LichessGate | None = None,
        *,
        study_ttl_s: float = STUDY_TTL_S,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.gate = gate or LichessGate()
        self._ttl = study_ttl_s
        self._clock = clock
        self._studies: OrderedDict[str, _CachedStudy] = OrderedDict()

    def _cached(self, study_id: str, client_token: str | None) -> _CachedStudy | None:
        entry = self._studies.get(study_id)
        if entry is None:
            return None
        if entry.expires_at <= self._clock():
            del self._studies[study_id]
            return None
        if entry.client_token is not None and entry.client_token != client_token:
            return None
        return entry

    async def study(self, study_id: str, client_token: str | None) -> dict[str, Any]:
        def lookup() -> _CachedStudy | None:
            return self._cached(study_id, client_token)

        entry = lookup()
        if entry is None:
            server_token = get_env_lichess_token() or get_stored_lichess_token()
            result = await self._request(
                STUDY_URL.format(study_id=study_id),
                params=STUDY_PARAMS,
                accept="application/x-chess-pgn",
                token=server_token or client_token,
                what=f"Study {study_id}",
                recheck=lookup,
            )
            if isinstance(result, _CachedStudy):
                entry = result
            else:
                fresh = _CachedStudy(
                    # Lichess sends UTF-8 but doesn't always say so in the Content-Type header.
                    pgn=result.content.decode("utf-8", errors="replace"),
                    fetched_at=datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                    expires_at=self._clock() + self._ttl,
                    client_token=None if server_token else client_token,
                )
                self._studies[study_id] = fresh
                self._studies.move_to_end(study_id)
                while len(self._studies) > MAX_CACHED_STUDIES:
                    self._studies.popitem(last=False)
                return _study_body(study_id, fresh, cached=False)
        return _study_body(study_id, entry, cached=True)

    async def explorer(self, endpoint: str, params: dict[str, str], client_token: str | None) -> Any:
        response = await self._request(
            EXPLORER_URL.format(endpoint=endpoint),
            params={k: v for k, v in params.items() if k in EXPLORER_PARAMS[endpoint]},
            accept="application/json",
            token=get_env_lichess_token() or get_stored_lichess_token() or client_token,
            what="Opening explorer",
            min_interval_s=EXPLORER_INTERVAL_S,
        )
        try:
            return response.json()
        except ValueError as err:
            raise HTTPException(502, "Lichess returned an unreadable answer") from err

    async def _request(
        self,
        url: str,
        *,
        params: dict[str, str],
        accept: str,
        token: str | None,
        what: str,
        recheck: Callable[[], Any] | None = None,
        min_interval_s: float | None = None,
    ) -> Any:
        headers = {"Accept": accept}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            response = await self.gate.get(
                url, params=params, headers=headers, recheck=recheck, min_interval_s=min_interval_s
            )
        except CooldownActive as err:
            retry_after = str(math.ceil(err.retry_after))
            raise HTTPException(
                429,
                f"Lichess rate limit reached. Try again in {retry_after} s.",
                headers={"Retry-After": retry_after},
            ) from err
        except httpx.TimeoutException as err:
            raise HTTPException(504, "Lichess did not answer in time") from err
        except httpx.HTTPError as err:
            raise HTTPException(502, "Could not reach Lichess") from err

        if not isinstance(response, httpx.Response) or response.status_code == 200:
            return response
        status = response.status_code
        if status == 401:
            raise HTTPException(401, "Lichess rejected the API token, or one is required")
        if status == 403:
            raise HTTPException(403, f"{what} is private or may not be exported")
        if status == 404:
            raise HTTPException(404, f"{what} was not found on Lichess")
        if status == 400:
            raise HTTPException(400, "Lichess rejected the request as invalid")
        raise HTTPException(502, f"Lichess answered with HTTP {status}")


def _study_body(study_id: str, entry: _CachedStudy, *, cached: bool) -> dict[str, Any]:
    return {"studyId": study_id, "pgn": entry.pgn, "fetchedAt": entry.fetched_at, "cached": cached}


# --------------------------------------------------------------------------- #
# Routes
# --------------------------------------------------------------------------- #

_proxy = LichessProxy()


def get_proxy() -> LichessProxy:
    """The app-wide proxy (tests replace it through ``app.dependency_overrides``)."""
    return _proxy


_TOKEN = re.compile(r"[A-Za-z0-9_\-.]{1,200}")


def get_client_token(request: Request) -> str | None:
    """Token sent by the client, if it is well-formed."""
    scheme, _, value = request.headers.get("Authorization", "").partition(" ")
    candidates = [value if scheme.lower() == "bearer" else "", request.headers.get("X-Lichess-Token", "")]
    for candidate in candidates:
        if _TOKEN.fullmatch(candidate.strip()):
            return candidate.strip()
    return None


router = APIRouter(prefix="/api/lichess")


@router.get("/study")
@router.get("/study/{study_id:path}")
async def get_study(
    study_id: str = "",
    url: str | None = None,
    client_token: str | None = Depends(get_client_token),
    proxy: LichessProxy = Depends(get_proxy),
) -> dict[str, Any]:
    resolved = extract_study_id(study_id or url or "")
    if resolved is None:
        raise HTTPException(400, "Expected an 8-character Lichess study id or a lichess.org study URL")
    return await proxy.study(resolved, client_token)


@router.get("/explorer/{endpoint}")
async def get_explorer(
    endpoint: str,
    request: Request,
    client_token: str | None = Depends(get_client_token),
    proxy: LichessProxy = Depends(get_proxy),
) -> Any:
    if endpoint not in EXPLORER_PARAMS:
        raise HTTPException(404, "Unknown explorer endpoint: use 'lichess' or 'masters'")
    return await proxy.explorer(endpoint, dict(request.query_params), client_token)
