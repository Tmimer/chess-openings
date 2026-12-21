"""Pytest isolation for VenomRep backend tests.

Ensures no test ever reads or mutates a local ``backend/venomrep.db`` or picks up a
live ``LICHESS_API_TOKEN`` from the developer's environment or ``.env`` files.
"""

from __future__ import annotations

import pytest

import lichess_proxy


@pytest.fixture(autouse=True)
def _isolate_backend_env(tmp_path, monkeypatch):
    monkeypatch.setenv("VENOMREP_DB", str(tmp_path / "venomrep-test.db"))
    monkeypatch.delenv("LICHESS_API_TOKEN", raising=False)
    monkeypatch.setattr(lichess_proxy, "__file__", str(tmp_path / "backend" / "lichess_proxy.py"))
