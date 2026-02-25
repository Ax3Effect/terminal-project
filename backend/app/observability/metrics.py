from __future__ import annotations

import time
from typing import Any

from prometheus_client import (
    Counter,
    Gauge,
    Histogram,
    generate_latest,
)

API_REQUESTS_TOTAL = Counter(
    "cent_api_requests_total",
    "Total API requests handled by the backend.",
    ["method", "route", "status"],
)
API_REQUEST_DURATION_SECONDS = Histogram(
    "cent_api_request_duration_seconds",
    "API request latency in seconds.",
    ["method", "route"],
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0),
)
API_INFLIGHT_REQUESTS = Gauge(
    "cent_api_inflight_requests",
    "Number of API requests currently being processed.",
)
API_EXCEPTIONS_TOTAL = Counter(
    "cent_api_exceptions_total",
    "Unhandled API exceptions.",
    ["method", "route", "error_type"],
)

EXCHANGE_REQUESTS_TOTAL = Counter(
    "cent_exchange_requests_total",
    "Exchange operations requested by the backend.",
    ["exchange", "operation", "result"],
)
EXCHANGE_REQUEST_DURATION_SECONDS = Histogram(
    "cent_exchange_request_duration_seconds",
    "Latency of exchange operations in seconds.",
    ["exchange", "operation"],
    buckets=(0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0),
)
EXCHANGE_ERRORS_TOTAL = Counter(
    "cent_exchange_errors_total",
    "Exchange operation errors.",
    ["exchange", "operation", "error_type"],
)
EXCHANGE_HEALTH = Gauge(
    "cent_exchange_health",
    "Latest exchange healthcheck status (1=healthy, 0=unhealthy).",
    ["exchange"],
)

ORDER_OPERATIONS_TOTAL = Counter(
    "cent_order_operations_total",
    "Order operation outcomes.",
    ["exchange", "operation", "result", "reason"],
)
ORDER_OPERATION_DURATION_SECONDS = Histogram(
    "cent_order_operation_duration_seconds",
    "Latency of order operations in seconds.",
    ["exchange", "operation", "result"],
    buckets=(0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0),
)
STRATEGY_START_VALIDATION_TOTAL = Counter(
    "cent_strategy_start_validation_total",
    "Strategy start-time validation failures.",
    ["strategy_type", "reason"],
)
MM_RUN_STATUS_TOTAL = Counter(
    "cent_mm_run_status_total",
    "MM run lifecycle status updates.",
    ["strategy_type", "status", "reason"],
)
HEDGED_MM_WS_FILLS_TOTAL = Counter(
    "cent_hedged_mm_ws_fills_total",
    "Hedged MM websocket fill listener events.",
    ["event"],
)
HEDGED_MM_FILL_WAIT_SECONDS = Histogram(
    "cent_hedged_mm_fill_wait_seconds",
    "Hedged MM fill wait latency in seconds.",
    ["mode", "result"],
    buckets=(0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0),
)

MARKET_DATA_ACTIVE_TOPICS = Gauge(
    "cent_market_data_active_topics",
    "Active market-data topics per exchange/channel.",
    ["exchange", "channel"],
)
MARKET_DATA_ACTIVE_SUBSCRIBERS = Gauge(
    "cent_market_data_active_subscribers",
    "Active market-data websocket subscribers.",
)
MARKET_DATA_MESSAGES_TOTAL = Counter(
    "cent_market_data_messages_total",
    "Market-data payloads broadcasted to subscribers.",
    ["exchange", "channel"],
)
MARKET_DATA_ERRORS_TOTAL = Counter(
    "cent_market_data_errors_total",
    "Market-data stream errors.",
    ["exchange", "channel", "stage"],
)
MARKET_DATA_RECONNECTS_TOTAL = Counter(
    "cent_market_data_reconnects_total",
    "Market-data stream reconnect attempts.",
    ["exchange", "channel"],
)
MARKET_DATA_WS_CONNECTED = Gauge(
    "cent_market_data_ws_connected",
    "Live exchange websocket sessions used by market-data broker.",
    ["exchange", "channel"],
)
MARKET_DATA_STALENESS_SECONDS = Gauge(
    "cent_market_data_staleness_seconds",
    "Age in seconds between exchange market timestamp and server time.",
    ["exchange", "channel"],
)


def _normalize_label(value: str | None, *, fallback: str = "unknown") -> str:
    if not value:
        return fallback
    normalized = value.strip().lower()
    return normalized or fallback


def resolve_route_template(scope: dict[str, Any], fallback: str) -> str:
    route = scope.get("route")
    if route is None:
        return fallback
    path = getattr(route, "path_format", None) or getattr(route, "path", None)
    if isinstance(path, str) and path:
        return path
    return fallback


def render_prometheus_metrics() -> bytes:
    return generate_latest()


def record_exchange_request(
    *,
    exchange: str | None,
    operation: str,
    duration_seconds: float,
    ok: bool,
    error_type: str | None = None,
) -> None:
    exchange_label = _normalize_label(exchange)
    operation_label = _normalize_label(operation, fallback="unspecified")
    result = "ok" if ok else "error"

    EXCHANGE_REQUESTS_TOTAL.labels(
        exchange=exchange_label,
        operation=operation_label,
        result=result,
    ).inc()
    EXCHANGE_REQUEST_DURATION_SECONDS.labels(
        exchange=exchange_label,
        operation=operation_label,
    ).observe(duration_seconds)
    if error_type:
        EXCHANGE_ERRORS_TOTAL.labels(
            exchange=exchange_label,
            operation=operation_label,
            error_type=_normalize_label(error_type),
        ).inc()


def set_exchange_health(*, exchange: str, ok: bool) -> None:
    EXCHANGE_HEALTH.labels(exchange=_normalize_label(exchange)).set(1 if ok else 0)


def record_strategy_start_validation(*, strategy_type: str, reason: str) -> None:
    STRATEGY_START_VALIDATION_TOTAL.labels(
        strategy_type=_normalize_label(strategy_type, fallback="unknown_strategy"),
        reason=_normalize_label(reason, fallback="unknown_reason"),
    ).inc()


def record_mm_run_status(*, strategy_type: str, status: str, reason: str) -> None:
    MM_RUN_STATUS_TOTAL.labels(
        strategy_type=_normalize_label(strategy_type, fallback="unknown_strategy"),
        status=_normalize_label(status, fallback="unknown_status"),
        reason=_normalize_label(reason, fallback="unknown_reason"),
    ).inc()


def record_hedged_mm_ws_fill_event(*, event: str) -> None:
    HEDGED_MM_WS_FILLS_TOTAL.labels(
        event=_normalize_label(event, fallback="unknown_event")
    ).inc()


def observe_hedged_mm_fill_wait(
    *, mode: str, result: str, duration_seconds: float
) -> None:
    HEDGED_MM_FILL_WAIT_SECONDS.labels(
        mode=_normalize_label(mode, fallback="unknown_mode"),
        result=_normalize_label(result, fallback="unknown_result"),
    ).observe(max(0.0, duration_seconds))


def record_order_operation(
    *,
    exchange: str | None,
    operation: str,
    duration_seconds: float,
    ok: bool,
    reason: str | None = None,
) -> None:
    exchange_label = _normalize_label(exchange)
    operation_label = _normalize_label(operation, fallback="unspecified")
    result = "ok" if ok else "error"
    reason_label = _normalize_label(
        reason,
        fallback="ok" if ok else "unknown",
    )
    ORDER_OPERATIONS_TOTAL.labels(
        exchange=exchange_label,
        operation=operation_label,
        result=result,
        reason=reason_label,
    ).inc()
    ORDER_OPERATION_DURATION_SECONDS.labels(
        exchange=exchange_label,
        operation=operation_label,
        result=result,
    ).observe(duration_seconds)


def set_market_active_topics(*, exchange: str, channel: str, count: int) -> None:
    MARKET_DATA_ACTIVE_TOPICS.labels(
        exchange=_normalize_label(exchange),
        channel=_normalize_label(channel),
    ).set(max(0, count))


def set_market_active_subscribers(count: int) -> None:
    MARKET_DATA_ACTIVE_SUBSCRIBERS.set(max(0, count))


def record_market_message(*, exchange: str, channel: str) -> None:
    MARKET_DATA_MESSAGES_TOTAL.labels(
        exchange=_normalize_label(exchange),
        channel=_normalize_label(channel),
    ).inc()


def record_market_error(*, exchange: str, channel: str, stage: str) -> None:
    MARKET_DATA_ERRORS_TOTAL.labels(
        exchange=_normalize_label(exchange),
        channel=_normalize_label(channel),
        stage=_normalize_label(stage, fallback="unspecified"),
    ).inc()


def record_market_reconnect(*, exchange: str, channel: str) -> None:
    MARKET_DATA_RECONNECTS_TOTAL.labels(
        exchange=_normalize_label(exchange),
        channel=_normalize_label(channel),
    ).inc()


def inc_market_ws_connected(*, exchange: str, channel: str) -> None:
    MARKET_DATA_WS_CONNECTED.labels(
        exchange=_normalize_label(exchange),
        channel=_normalize_label(channel),
    ).inc()


def dec_market_ws_connected(*, exchange: str, channel: str) -> None:
    MARKET_DATA_WS_CONNECTED.labels(
        exchange=_normalize_label(exchange),
        channel=_normalize_label(channel),
    ).dec()


def observe_market_staleness(
    *,
    exchange: str,
    channel: str,
    market_timestamp: float | None,
) -> None:
    if market_timestamp is None:
        return
    staleness_seconds = max(0.0, time.time() - market_timestamp)
    MARKET_DATA_STALENESS_SECONDS.labels(
        exchange=_normalize_label(exchange),
        channel=_normalize_label(channel),
    ).set(staleness_seconds)
