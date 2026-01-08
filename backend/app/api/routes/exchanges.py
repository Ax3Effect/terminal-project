from fastapi import APIRouter, HTTPException

from app.exchanges.exceptions import ExchangeError
from app.exchanges.service import ExchangeService

router = APIRouter(prefix="/exchanges", tags=["exchanges"])
service = ExchangeService()


@router.get("")
async def list_exchanges() -> list[str]:
    return service.list_exchanges()


@router.get("/{exchange}/health")
async def exchange_health(exchange: str) -> dict[str, bool]:
    try:
        async with service.connector(exchange) as connector:
            ok = await connector.healthcheck()
        return {"ok": ok}
    except (ValueError, ExchangeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{exchange}/markets")
async def exchange_markets(exchange: str) -> dict[str, object]:
    try:
        async with service.connector(exchange) as connector:
            markets = await connector.list_markets()
        return {"items": markets}
    except (ValueError, ExchangeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
