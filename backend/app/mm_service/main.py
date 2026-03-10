from __future__ import annotations

import asyncio
import logging
import time
import uuid
from decimal import Decimal

from fastapi import Depends, FastAPI, Request, Response
from prometheus_client import CONTENT_TYPE_LATEST
from starlette.middleware.base import RequestResponseEndpoint

from pydantic import BaseModel

from app.core.logging_setup import configure_logging, pop_request_id, push_request_id
from app.exchanges.service import close_cached_connectors
from app.exchanges.types import OrderRequest
from app.observability import (
    API_EXCEPTIONS_TOTAL,
    API_INFLIGHT_REQUESTS,
    API_REQUEST_DURATION_SECONDS,
    API_REQUESTS_TOTAL,
    render_prometheus_metrics,
    resolve_route_template,
)
from app.mm_service.accounts import get_account_snapshot
from app.mm_service.orders import (
    cancel_all_orders,
    cancel_order,
    get_order_history,
    get_open_orders,
    get_trade_history,
    close_position,
    place_order,
)
from app.mm_service.runner import (
    mark_process_started,
    prepare_for_shutdown,
    recover_runs,
    start_run,
    stop_run,
)
from app.mm_service.security import require_mm_token
from app.mm_service.trading_polling import trading_snapshot_poller
from app.mm_service.trading_stream import trading_stream_client
from app.mm_service.trading_streaming import TradingAccountStreamer
from app.mm_service.validation import validate_credential

trading_account_streamer = TradingAccountStreamer()
trading_snapshot_poller._streamer = trading_account_streamer

logger = logging.getLogger(__name__)
configure_logging(service_name="mm-bot")

app = FastAPI(title="terminal MM Bot")
_recovery_task: asyncio.Task[None] | None = None


async def _recovery_loop(interval_seconds: float = 10.0) -> None:
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await recover_runs()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # pragma: no cover - runtime guard
            logger.warning("run recovery loop failed: %s", exc)


@app.middleware("http")
async def observe_mm_http_requests(
    request: Request, call_next: RequestResponseEndpoint
) -> Response:
    if request.url.path.startswith("/metrics"):
        return await call_next(request)

    started_at = time.perf_counter()
    route = request.url.path
    method = request.method.upper()
    status_code = 500
    outcome = "error"
    error_type: str | None = None
    request_id, request_id_token = push_request_id(request.headers.get("x-request-id"))
    API_INFLIGHT_REQUESTS.inc()
    try:
        response = await call_next(request)
        status_code = response.status_code
        response.headers["x-request-id"] = request_id
        if status_code >= 500:
            outcome = "error"
        elif status_code >= 400:
            outcome = "client_error"
        else:
            outcome = "success"
        return response
    except Exception as exc:
        route = resolve_route_template(request.scope, route)
        error_type = exc.__class__.__name__.lower()
        API_EXCEPTIONS_TOTAL.labels(
            method=method,
            route=route,
            error_type=error_type,
        ).inc()
        raise
    finally:
        route = resolve_route_template(request.scope, route)
        duration_seconds = time.perf_counter() - started_at
        duration_ms = round(duration_seconds * 1000, 3)
        API_REQUESTS_TOTAL.labels(
            method=method,
            route=route,
            status=str(status_code),
        ).inc()
        API_REQUEST_DURATION_SECONDS.labels(
            method=method,
            route=route,
        ).observe(duration_seconds)
        API_INFLIGHT_REQUESTS.dec()
        wide_event: dict[str, object] = {
            "event_name": "http_request",
            "request_id": request_id,
            "method": method,
            "path": request.url.path,
            "route": route,
            "status_code": status_code,
            "outcome": outcome,
            "duration_ms": duration_ms,
            "client_ip": request.client.host if request.client else None,
            "http_version": request.scope.get("http_version"),
            "user_agent": request.headers.get("user-agent"),
        }
        if error_type:
            wide_event["error_type"] = error_type
        logger.log(
            logging.ERROR if outcome == "error" else logging.INFO,
            "http.request",
            extra=wide_event,
        )
        pop_request_id(request_id_token)


@app.on_event("startup")
async def _recover_runs_on_startup() -> None:
    global _recovery_task
    mark_process_started()
    await recover_runs()
    _recovery_task = asyncio.create_task(_recovery_loop(), name="mm-bot-recovery-loop")
    await trading_stream_client.start()
    await trading_snapshot_poller.start()


@app.on_event("shutdown")
async def _shutdown_streaming() -> None:
    global _recovery_task
    if _recovery_task is not None and not _recovery_task.done():
        _recovery_task.cancel()
        try:
            await _recovery_task
        except asyncio.CancelledError:
            pass
    _recovery_task = None
    await prepare_for_shutdown()
    await trading_snapshot_poller.stop()
    await trading_account_streamer.stop()
    await trading_stream_client.stop()
    await close_cached_connectors()


class CancelOrderPayload(BaseModel):
    order_id: str


class CancelAllOrdersPayload(BaseModel):
    market: str | None = None


class ClosePositionPayload(BaseModel):
    market: str
    side: str | None = None
    size: Decimal | None = None
    order_type: str | None = None
    price: Decimal | None = None


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/metrics", include_in_schema=False, tags=["observability"])
def metrics() -> Response:
    return Response(
        content=render_prometheus_metrics(),
        media_type=CONTENT_TYPE_LATEST,
    )


@app.post("/runs/{bot_run_id}/start")
async def start_strategy(bot_run_id: uuid.UUID, _: None = Depends(require_mm_token)) -> dict[str, str]:
    await start_run(bot_run_id)
    return {"status": "started"}


@app.post("/runs/{bot_run_id}/stop")
async def stop_strategy(bot_run_id: uuid.UUID, _: None = Depends(require_mm_token)) -> dict[str, str]:
    await stop_run(bot_run_id)
    return {"status": "stopped"}


@app.post("/credentials/{credential_id}/validate")
async def validate_exchange_credential(
    credential_id: uuid.UUID,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await validate_credential(credential_id)


@app.get("/credentials/{credential_id}/account")
async def get_exchange_account_snapshot(
    credential_id: uuid.UUID,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await get_account_snapshot(credential_id)


@app.get("/credentials/{credential_id}/orders/open")
async def get_exchange_open_orders(
    credential_id: uuid.UUID,
    market: str | None = None,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await get_open_orders(credential_id, market=market)


@app.get("/credentials/{credential_id}/trades")
async def get_exchange_trade_history(
    credential_id: uuid.UUID,
    market: str | None = None,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await get_trade_history(credential_id, market=market)


@app.get("/credentials/{credential_id}/orders/history")
async def get_exchange_order_history(
    credential_id: uuid.UUID,
    market: str | None = None,
    status: str = "filled",
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await get_order_history(credential_id, market=market, status=status)


@app.post("/credentials/{credential_id}/orders")
async def place_exchange_order(
    credential_id: uuid.UUID,
    order: OrderRequest,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await place_order(credential_id, order)


@app.post("/credentials/{credential_id}/orders/cancel")
async def cancel_exchange_order(
    credential_id: uuid.UUID,
    payload: CancelOrderPayload,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await cancel_order(credential_id, payload.order_id)


@app.post("/credentials/{credential_id}/orders/cancel-all")
async def cancel_exchange_orders(
    credential_id: uuid.UUID,
    payload: CancelAllOrdersPayload,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await cancel_all_orders(credential_id, market=payload.market)


@app.post("/credentials/{credential_id}/positions/close")
async def close_exchange_position(
    credential_id: uuid.UUID,
    payload: ClosePositionPayload,
    _: None = Depends(require_mm_token),
) -> dict[str, object]:
    return await close_position(
        credential_id,
        payload.market,
        payload.side,
        size=payload.size,
        order_type=payload.order_type,
        price=payload.price,
    )
