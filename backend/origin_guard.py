"""Only the app's own pages may talk to this server.

There is no login: the server hands out the synced repertoires and the Lichess token, and accepts
changes to them. Without a check, any website open in a browser on this computer could ask
``http://localhost:8000`` for both. Every request is therefore checked for

* ``Origin``, the page that sent it. Allowed are pages served from this computer or the home network,
  the published app, and whatever ``VENOMREP_ALLOWED_ORIGINS`` adds (comma-separated, e.g.
  ``https://my-app.example``). Browsers always send it for cross-origin requests and pages can't
  forge it. Programs such as curl don't send it and are let through.
* ``Host``, the name the server was addressed by. It must not be a public domain name: a website can
  point its own name at 127.0.0.1 and would then count as "same origin" (DNS rebinding).

Other devices on the network can still reach a server started with ``--host 0.0.0.0``; that is what
syncing with a phone needs.
"""

from __future__ import annotations

import ipaddress
import logging
import os
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

logger = logging.getLogger("uvicorn.error")

# The GitHub Pages deployment (.github/workflows/deploy-pages.yml).
PUBLISHED_APP_ORIGINS = ("https://tmimer.github.io",)

# Names that only resolve inside a home network.
_LOCAL_SUFFIXES = (".localhost", ".local", ".lan", ".internal", ".home.arpa")


def _extra_origins() -> set[str]:
    raw = os.environ.get("VENOMREP_ALLOWED_ORIGINS", "")
    return {o.strip().rstrip("/").lower() for o in raw.split(",") if o.strip()}


def _hostname(url: str) -> str | None:
    try:
        return urlsplit(url).hostname
    except ValueError:
        return None


def _ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def _is_local_name(host: str) -> bool:
    """``localhost``, a computer name such as ``desktop-pc``, or a home network name."""
    return bool(host) and ("." not in host or host.endswith(_LOCAL_SUFFIXES))


def is_allowed_origin(origin: str) -> bool:
    """Whether a page with this ``Origin`` may use the API (``null``, e.g. a sandboxed frame, may not)."""
    if origin.lower() in _extra_origins() or origin.lower() in PUBLISHED_APP_ORIGINS:
        return True
    host = _hostname(origin)
    if host is None or not origin.lower().startswith(("http://", "https://")):
        return False
    address = _ip(host)
    return not address.is_global if address else _is_local_name(host)


def is_allowed_host(host_header: str) -> bool:
    """Whether the server may be addressed as ``host_header`` (``name[:port]``)."""
    host = _hostname(f"//{host_header}")
    if host is None:
        return False
    # An address can't be rebound, only a name can.
    return bool(_ip(host)) or _is_local_name(host) or host in {_hostname(o) for o in _extra_origins()}


class OriginGuard:
    """ASGI middleware answering 403 before anything else sees a foreign request."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            headers = Headers(scope=scope)
            origin, host = headers.get("origin"), headers.get("host")
            refused = None
            if origin is not None and not is_allowed_origin(origin):
                refused = f"origin {origin!r}"
            elif host is not None and not is_allowed_host(host):
                refused = f"host {host!r}"
            if refused:
                logger.warning("Refused a request from %s (see VENOMREP_ALLOWED_ORIGINS)", refused)
                await JSONResponse({"detail": "This page may not use the sync server"}, 403)(scope, receive, send)
                return
        await self.app(scope, receive, send)
