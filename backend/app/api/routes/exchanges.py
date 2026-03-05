import asyncio
import time

from fastapi import APIRouter, HTTPException
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.mm_client import MmBotError, get_account_snapshot
from app.core.encryption import decrypt_secret
from app.exchanges.catalog import SUPPORTED_EXCHANGES, get_exchange_seed
from app.exchanges.config_models import (
    ExchangeCollateralGroupPublic,
    ExchangeConfigPublic,
    ExchangeCredentialFieldPublic,
    ExchangeCredentialFormPublic,
    ExchangeDataProfilePublic,
    ExchangeRoutingPublic,
    ExchangeTradePublic,
)
from app.exchanges.exceptions import ExchangeError
from app.exchanges.service import ExchangeService
from app.exchanges.types import ExchangeCapabilities
from app.models import (
    Exchange,
    ExchangeAccountPublic,
    ExchangeCredential,
    ExchangePublic,
)
from app.observability import record_exchange_request, set_exchange_health

router = APIRouter(prefix="/exchanges", tags=["exchanges"])
service = ExchangeService()
LINKED_SNAPSHOT_TIMEOUT_SECONDS = 6.0

MOCK_EXCHANGE_STATS: dict[str, dict[str, object]] = {
    "extended": {
        "equity": 54200.5,
        "u_pnl": 1850.25,
        "r_pnl": 3200.0,
        "points_value": "1,450",
        "balance": "$54,200.50",
        "bias": {"side": "SHORT", "percentage": 42},
    },
    "variational-omni": {
        "equity": 31850.75,
        "u_pnl": 640.1,
        "r_pnl": 980.0,
        "points_value": "820",
        "balance": "$31,850.75",
        "bias": {"side": "LONG", "percentage": 58},
    },
}


def _ensure_exchange(session: SessionDep, slug: str) -> Exchange:
    exchange = session.exec(select(Exchange).where(Exchange.slug == slug)).first()
    if exchange:
        return exchange
    seed = get_exchange_seed(slug)
    if seed is None:
        raise HTTPException(status_code=404, detail="Unknown exchange")
    exchange = Exchange(
        slug=seed["slug"],
        name=seed["name"],
        status=seed["status"],
        base_url=seed["base_url"],
    )
    session.add(exchange)
    session.commit()
    session.refresh(exchange)
    return exchange


def _mask_secret(value: str | None) -> str | None:
    if not value:
        return None
    if len(value) <= 8:
        return "*" * len(value)
    return f"{value[:4]}...{value[-4:]}"


def _to_float(value: object) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


def _format_money(value: float) -> str:
    return f"${value:,.2f}"


def _compute_snapshot_unrealized(snapshot: dict[str, object]) -> float:
    positions = snapshot.get("positions")
    if not isinstance(positions, list):
        return 0.0

    total = 0.0
    for item in positions:
        if not isinstance(item, dict):
            continue

        unrealized = item.get("unrealized_pnl")
        if unrealized is None:
            unrealized = item.get("unrealizedPnl")

        if unrealized is None:
            entry = _to_float(item.get("entry_price") or item.get("entryPrice"))
            mark = _to_float(item.get("mark_price") or item.get("markPrice"))
            size = _to_float(item.get("size"))
            if size and entry and mark:
                side = str(item.get("side", "")).lower()
                if "short" in side or "sell" in side:
                    direction = -1.0
                elif "long" in side or "buy" in side:
                    direction = 1.0
                else:
                    direction = -1.0 if size < 0 else 1.0
                unrealized = (mark - entry) * abs(size) * direction

        total += _to_float(unrealized)

    return total


@router.get("", response_model=list[ExchangePublic])
async def list_exchanges(session: SessionDep) -> list[ExchangePublic]:
    exchanges: list[ExchangePublic] = []
    for seed in SUPPORTED_EXCHANGES:
        exchange = _ensure_exchange(session, seed["slug"])
        exchanges.append(ExchangePublic.model_validate(exchange))
    return exchanges


@router.get("/linked", response_model=list[ExchangeAccountPublic])
async def list_linked_exchanges(
    session: SessionDep, current_user: CurrentPrivyUser
) -> list[ExchangeAccountPublic]:
    async def _load_snapshot(credential_id: str) -> dict[str, object] | None:
        try:
            return await asyncio.wait_for(
                get_account_snapshot(credential_id),
                timeout=LINKED_SNAPSHOT_TIMEOUT_SECONDS,
            )
        except (MmBotError, asyncio.TimeoutError):
            return None

    linked_items: list[dict[str, object]] = []
    snapshot_tasks: dict[str, asyncio.Task[dict[str, object] | None]] = {}

    for seed in SUPPORTED_EXCHANGES:
        exchange = _ensure_exchange(session, seed["slug"])
        credential = session.exec(
            select(ExchangeCredential)
            .where(ExchangeCredential.user_id == current_user.id)
            .where(ExchangeCredential.exchange_id == exchange.id)
        ).first()
        is_validated = False
        if credential:
            if credential.validation_status == "valid":
                is_validated = True
            elif credential.validation_status is None and credential.last_validated_at:
                is_validated = True
        connected = bool(is_validated)
        api_key_hint = None
        credential_id = str(credential.id) if credential else None
        if credential:
            api_key_hint = _mask_secret(decrypt_secret(credential.api_key_encrypted))
            if connected and credential_id:
                snapshot_tasks[credential_id] = asyncio.create_task(
                    _load_snapshot(credential_id),
                    name=f"linked-snapshot-{credential_id[:8]}",
                )
        mock = MOCK_EXCHANGE_STATS.get(
            seed["slug"],
            {
                "equity": 0.0,
                "u_pnl": 0.0,
                "r_pnl": 0.0,
                "points_value": "0",
                "balance": "$0.00",
                "bias": None,
            },
        )
        linked_items.append(
            {
                "seed": seed,
                "connected": connected,
                "api_key_hint": api_key_hint,
                "credential_id": credential_id,
                "mock": mock,
            }
        )

    snapshot_results: dict[str, dict[str, object] | None] = {}
    for credential_id, task in snapshot_tasks.items():
        try:
            snapshot_results[credential_id] = await task
        except Exception:
            snapshot_results[credential_id] = None

    response: list[ExchangeAccountPublic] = []
    for item in linked_items:
        seed = item["seed"]
        connected = bool(item["connected"])
        api_key_hint = item["api_key_hint"]
        credential_id = item["credential_id"]
        mock = item["mock"]
        equity = float(mock["equity"])
        u_pnl = float(mock["u_pnl"])
        r_pnl = float(mock["r_pnl"])
        balance_display = str(mock["balance"])
        if connected and credential_id:
            snapshot = snapshot_results.get(credential_id)
            if snapshot and snapshot.get("ok"):
                balances = snapshot.get("balances", [])
                total_balance = sum(
                    _to_float(item.get("total")) for item in balances if isinstance(item, dict)
                )
                equity = total_balance
                u_pnl = _compute_snapshot_unrealized(snapshot)
                r_pnl = 0.0
                balance_display = _format_money(total_balance)
        response.append(
            ExchangeAccountPublic(
                id=seed["slug"],
                name=seed["name"],
                status="connected" if connected else "disconnected",
                equity=equity,
                u_pnl=u_pnl,
                r_pnl=r_pnl,
                points_label=seed["points_label"],
                points_value=str(mock["points_value"]),
                color=seed["color"],
                balance=balance_display,
                api_key=api_key_hint,
                bias=mock["bias"],
                logo_file=seed["logo_file"],
            )
        )
    return response


@router.get("/config", response_model=list[ExchangeConfigPublic])
async def list_exchange_configs(session: SessionDep) -> list[ExchangeConfigPublic]:
    response: list[ExchangeConfigPublic] = []
    for seed in SUPPORTED_EXCHANGES:
        exchange = _ensure_exchange(session, seed["slug"])
        response.append(
            ExchangeConfigPublic(
                slug=exchange.slug,
                name=exchange.name,
                status=exchange.status.value,
                base_url=exchange.base_url,
                logo_file=seed["logo_file"],
                points_label=seed["points_label"],
                color=seed["color"],
                aliases=seed["aliases"],
                capabilities=ExchangeCapabilities(**seed["capabilities"]),
                routing=ExchangeRoutingPublic(**seed["routing"]),
                data_profile=ExchangeDataProfilePublic(**seed["data_profile"]),
                trade=ExchangeTradePublic(**seed["trade"]),
                credential_form=ExchangeCredentialFormPublic(
                    fields=[
                        ExchangeCredentialFieldPublic(**item)
                        for item in seed["credential_form"]["fields"]
                    ],
                    docs_url=seed["credential_form"]["docs_url"],
                    flow=seed["credential_form"]["flow"],
                ),
                collateral_groups=[
                    ExchangeCollateralGroupPublic(**group)
                    for group in seed.get("collateral_groups", [])
                ],
                strategy_types=seed["strategy_types"],
            )
        )
    return response


@router.get("/{exchange}/health")
async def exchange_health(exchange: str) -> dict[str, bool]:
    started_at = time.perf_counter()
    try:
        async with service.connector(exchange) as connector:
            ok = await connector.healthcheck()
        set_exchange_health(exchange=exchange, ok=ok)
        record_exchange_request(
            exchange=exchange,
            operation="healthcheck",
            duration_seconds=time.perf_counter() - started_at,
            ok=ok,
        )
        return {"ok": ok}
    except (ValueError, ExchangeError) as exc:
        set_exchange_health(exchange=exchange, ok=False)
        record_exchange_request(
            exchange=exchange,
            operation="healthcheck",
            duration_seconds=time.perf_counter() - started_at,
            ok=False,
            error_type=exc.__class__.__name__,
        )
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{exchange}/markets")
async def exchange_markets(exchange: str) -> dict[str, object]:
    started_at = time.perf_counter()
    try:
        async with service.connector(exchange) as connector:
            markets = await connector.list_markets()
        record_exchange_request(
            exchange=exchange,
            operation="list_markets",
            duration_seconds=time.perf_counter() - started_at,
            ok=True,
        )
        return {
            "items": [market.model_dump(exclude={"raw"}) for market in markets],
        }
    except (ValueError, ExchangeError) as exc:
        record_exchange_request(
            exchange=exchange,
            operation="list_markets",
            duration_seconds=time.perf_counter() - started_at,
            ok=False,
            error_type=exc.__class__.__name__,
        )
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{exchange}/markets/{market}/orderbook")
async def exchange_orderbook(
    exchange: str, market: str, depth: int = 20
) -> dict[str, object]:
    started_at = time.perf_counter()
    try:
        async with service.connector(exchange) as connector:
            orderbook = await connector.get_orderbook(market, depth=depth)
        record_exchange_request(
            exchange=exchange,
            operation="get_orderbook",
            duration_seconds=time.perf_counter() - started_at,
            ok=True,
        )
        return {
            "market": orderbook.market,
            "bids": [level.model_dump() for level in orderbook.bids],
            "asks": [level.model_dump() for level in orderbook.asks],
            "timestamp": orderbook.timestamp,
        }
    except (ValueError, ExchangeError, NotImplementedError) as exc:
        record_exchange_request(
            exchange=exchange,
            operation="get_orderbook",
            duration_seconds=time.perf_counter() - started_at,
            ok=False,
            error_type=exc.__class__.__name__,
        )
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{exchange}/markets/{market}/trades")
async def exchange_trades(
    exchange: str, market: str, limit: int = 20
) -> dict[str, object]:
    started_at = time.perf_counter()
    try:
        async with service.connector(exchange) as connector:
            trades = await connector.get_recent_trades(market, limit=limit)
        record_exchange_request(
            exchange=exchange,
            operation="get_recent_trades",
            duration_seconds=time.perf_counter() - started_at,
            ok=True,
        )
        return {"market": market, "items": [trade.model_dump() for trade in trades]}
    except (ValueError, ExchangeError, NotImplementedError) as exc:
        record_exchange_request(
            exchange=exchange,
            operation="get_recent_trades",
            duration_seconds=time.perf_counter() - started_at,
            ok=False,
            error_type=exc.__class__.__name__,
        )
        raise HTTPException(status_code=400, detail=str(exc)) from exc
