from __future__ import annotations

import uuid
from decimal import Decimal

from fastapi import Depends, FastAPI, Response
from prometheus_client import CONTENT_TYPE_LATEST

from pydantic import BaseModel

from app.exchanges.types import OrderRequest
from app.observability import render_prometheus_metrics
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
from app.mm_service.runner import recover_runs, start_run, stop_run
from app.mm_service.security import require_mm_token
from app.mm_service.trading_polling import trading_snapshot_poller
from app.mm_service.trading_stream import trading_stream_client
from app.mm_service.trading_streaming import TradingAccountStreamer
from app.mm_service.validation import validate_credential

trading_account_streamer = TradingAccountStreamer()
trading_snapshot_poller._streamer = trading_account_streamer

app = FastAPI(title="terminal MM Bot")


@app.on_event("startup")
async def _recover_runs_on_startup() -> None:
    await recover_runs()
    await trading_stream_client.start()
    await trading_snapshot_poller.start()


@app.on_event("shutdown")
async def _shutdown_streaming() -> None:
    await trading_snapshot_poller.stop()
    await trading_account_streamer.stop()
    await trading_stream_client.stop()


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
