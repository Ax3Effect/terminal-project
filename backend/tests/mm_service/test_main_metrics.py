from __future__ import annotations

from fastapi.routing import APIRoute

from app.mm_service.main import app


def test_mm_bot_metrics_route_registered() -> None:
    metrics_route = next(
        (
            route
            for route in app.routes
            if isinstance(route, APIRoute) and route.path == "/metrics"
        ),
        None,
    )
    assert metrics_route is not None
    assert metrics_route.include_in_schema is False
