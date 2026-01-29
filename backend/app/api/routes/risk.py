import asyncio
import uuid
from datetime import datetime, timezone
from decimal import Decimal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlmodel import select

from app.api.deps import CurrentPrivyUser, SessionDep
from app.bots.mm_client import (
    MmBotError,
    cancel_all_orders,
    close_position,
    get_account_snapshot,
    stop_run,
)
from app.models import (
    BotRun,
    BotStatus,
    ExchangeCredential,
    RiskState,
    Strategy,
    StrategyStatus,
)

router = APIRouter(prefix="/risk", tags=["risk"])


class KillSwitchRequest(BaseModel):
    enabled: bool
    reason: str | None = None


class KillSwitchStatus(BaseModel):
    enabled: bool
    reason: str | None
    updated_at: datetime
    stopped_runs: int | None = None
    errors: list[str] | None = None


def _get_risk_state(session: SessionDep) -> RiskState:
    state = session.exec(select(RiskState)).first()
    if state:
        return state
    state = RiskState(kill_switch=False)
    session.add(state)
    session.commit()
    session.refresh(state)
    return state


def _resolve_strategy_credential(
    session: SessionDep, strategy: Strategy, user_id: uuid.UUID
) -> ExchangeCredential:
    credential: ExchangeCredential | None = None
    if strategy.credential_id:
        credential = session.get(ExchangeCredential, strategy.credential_id)
    if credential is None:
        credential = session.exec(
            select(ExchangeCredential)
            .where(ExchangeCredential.user_id == user_id)
            .where(ExchangeCredential.exchange_id == strategy.exchange_id)
        ).first()
    if not credential or credential.user_id != user_id:
        raise HTTPException(status_code=400, detail="Missing exchange credentials")
    return credential


def _to_decimal(value: object | None) -> Decimal | None:
    if value is None:
        return None
    try:
        return Decimal(str(value))
    except Exception:
        return None


def _normalize_side(value: object | None) -> str:
    if value is None:
        return "buy"
    text = str(value).lower()
    if text in {"sell", "short"}:
        return "sell"
    return "buy"


def _limit_price_for_side(price: Decimal, side: str) -> Decimal:
    if side == "buy":
        return price * Decimal("1.001")
    return price * Decimal("0.999")


async def _twap_close_task(
    credential_id: uuid.UUID,
    positions: list[dict[str, object]],
    *,
    slices: int = 5,
    duration_seconds: int = 30,
) -> list[str]:
    errors: list[str] = []
    if slices <= 1:
        slices = 1
    interval = duration_seconds / slices if slices else 0
    for idx in range(slices):
        for pos in positions:
            market = str(pos.get("market") or "")
            if not market:
                continue
            side = _normalize_side(pos.get("side"))
            size = _to_decimal(pos.get("size")) or Decimal("0")
            size = abs(size)
            if size == 0:
                continue
            if slices > 1:
                if idx == slices - 1:
                    slice_size = size - (size / slices) * (slices - 1)
                else:
                    slice_size = size / slices
            else:
                slice_size = size
            payload = {
                "market": market,
                "side": side,
                "order_type": "market",
                "size": float(slice_size),
            }
            try:
                response = await close_position(str(credential_id), payload)
            except MmBotError:
                errors.append(f"close_position:{market}")
                continue
            if not response.get("ok"):
                errors.append(f"close_position:{market}")
        if interval and idx < slices - 1:
            await asyncio.sleep(interval)
    return errors


async def _stop_active_bot(session: SessionDep, strategy: Strategy) -> None:
    bot = (
        session.exec(
            select(BotRun)
            .where(BotRun.strategy_id == strategy.id)
            .where(BotRun.status == BotStatus.RUNNING)
            .order_by(BotRun.created_at.desc())
        )
        .first()
    )
    if bot:
        bot.status = BotStatus.STOPPED
        bot.stopped_at = datetime.now(timezone.utc)
        session.add(bot)
        try:
            await stop_run(str(bot.id))
        except MmBotError as exc:
            raise HTTPException(status_code=502, detail="MM bot unavailable") from exc


@router.get("/kill-switch", response_model=KillSwitchStatus)
def get_kill_switch(
    session: SessionDep, current_user: CurrentPrivyUser
) -> KillSwitchStatus:
    state = _get_risk_state(session)
    return KillSwitchStatus(
        enabled=state.kill_switch,
        reason=state.reason,
        updated_at=state.updated_at,
    )


@router.post("/kill-switch", response_model=KillSwitchStatus)
async def set_kill_switch(
    session: SessionDep,
    current_user: CurrentPrivyUser,
    payload: KillSwitchRequest,
) -> KillSwitchStatus:
    state = _get_risk_state(session)
    state.kill_switch = payload.enabled
    state.reason = payload.reason
    state.updated_at = datetime.now(timezone.utc)
    session.add(state)
    session.commit()
    session.refresh(state)

    stopped_runs = 0
    errors: list[str] = []
    if payload.enabled:
        running = list(
            session.exec(select(BotRun).where(BotRun.status == BotStatus.RUNNING))
        )
        strategy_map = {
            strategy.id: strategy
            for strategy in session.exec(select(Strategy)).all()
        }
        now = datetime.now(timezone.utc)
        for bot in running:
            bot.status = BotStatus.STOPPED
            bot.stopped_at = now
            session.add(bot)
            strategy = strategy_map.get(bot.strategy_id)
            if strategy:
                strategy.status = StrategyStatus.PAUSED
                strategy.updated_at = now
                session.add(strategy)
        session.commit()

        for bot in running:
            try:
                await stop_run(str(bot.id))
            except MmBotError:
                errors.append(f"stop_run:{bot.id}")
        for bot in running:
            strategy = strategy_map.get(bot.strategy_id)
            if not strategy or not strategy.credential_id:
                continue
            try:
                await cancel_all_orders(str(strategy.credential_id))
            except MmBotError:
                errors.append(f"cancel_all:{strategy.credential_id}")
        stopped_runs = len(running)

    return KillSwitchStatus(
        enabled=state.kill_switch,
        reason=state.reason,
        updated_at=state.updated_at,
        stopped_runs=stopped_runs if payload.enabled else None,
        errors=errors if errors else None,
    )


@router.post("/{strategy_id}/grace-close")
async def grace_close(
    session: SessionDep, current_user: CurrentPrivyUser, strategy_id: uuid.UUID
) -> dict[str, object]:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    await _stop_active_bot(session, strategy)
    credential = _resolve_strategy_credential(session, strategy, current_user.id)
    errors: list[str] = []
    try:
        await cancel_all_orders(str(credential.id))
    except MmBotError:
        errors.append(f"cancel_all:{credential.id}")
    try:
        snapshot = await get_account_snapshot(str(credential.id))
    except MmBotError:
        snapshot = {"ok": False}
    positions = snapshot.get("positions", []) if snapshot.get("ok") else []
    for pos in positions:
        market = str(pos.get("market") or "")
        if not market:
            continue
        side = _normalize_side(pos.get("side"))
        size = _to_decimal(pos.get("size")) or Decimal("0")
        size = abs(size)
        if size == 0:
            continue
        price = _to_decimal(pos.get("mark_price") or pos.get("entry_price"))
        if price is None:
            order_type = "market"
            payload_price = None
        else:
            order_type = "limit"
            payload_price = float(_limit_price_for_side(price, side))
        payload = {
            "market": market,
            "side": side,
            "order_type": order_type,
            "size": float(size),
        }
        if payload_price is not None:
            payload["price"] = payload_price
        try:
            response = await close_position(str(credential.id), payload)
            if not response.get("ok"):
                errors.append(f"close_position:{market}")
        except MmBotError:
            errors.append(f"close_position:{market}")
    strategy.status = StrategyStatus.PAUSED
    session.add(strategy)
    session.commit()
    return {"status": "queued" if not errors else "partial", "errors": errors}


@router.post("/{strategy_id}/twap-close")
async def twap_close(
    session: SessionDep, current_user: CurrentPrivyUser, strategy_id: uuid.UUID
) -> dict[str, object]:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    await _stop_active_bot(session, strategy)
    credential = _resolve_strategy_credential(session, strategy, current_user.id)
    errors: list[str] = []
    try:
        await cancel_all_orders(str(credential.id))
    except MmBotError:
        errors.append(f"cancel_all:{credential.id}")
    try:
        snapshot = await get_account_snapshot(str(credential.id))
    except MmBotError:
        snapshot = {"ok": False}
    positions = snapshot.get("positions", []) if snapshot.get("ok") else []
    if positions:
        asyncio.create_task(
            _twap_close_task(credential.id, positions, slices=5, duration_seconds=30)
        )
    strategy.status = StrategyStatus.PAUSED
    session.add(strategy)
    session.commit()
    return {"status": "queued" if not errors else "partial", "errors": errors}


@router.post("/{strategy_id}/panic-close")
async def panic_close(
    session: SessionDep, current_user: CurrentPrivyUser, strategy_id: uuid.UUID
) -> dict[str, object]:
    strategy = session.get(Strategy, strategy_id)
    if not strategy or strategy.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Strategy not found")
    await _stop_active_bot(session, strategy)
    credential = _resolve_strategy_credential(session, strategy, current_user.id)
    errors: list[str] = []
    try:
        await cancel_all_orders(str(credential.id))
    except MmBotError:
        errors.append(f"cancel_all:{credential.id}")
    try:
        snapshot = await get_account_snapshot(str(credential.id))
    except MmBotError:
        snapshot = {"ok": False}
    positions = snapshot.get("positions", []) if snapshot.get("ok") else []
    for pos in positions:
        market = str(pos.get("market") or "")
        if not market:
            continue
        side = _normalize_side(pos.get("side"))
        size = _to_decimal(pos.get("size")) or Decimal("0")
        size = abs(size)
        if size == 0:
            continue
        payload = {
            "market": market,
            "side": side,
            "order_type": "market",
            "size": float(size),
        }
        try:
            response = await close_position(str(credential.id), payload)
            if not response.get("ok"):
                errors.append(f"close_position:{market}")
        except MmBotError:
            errors.append(f"close_position:{market}")
    strategy.status = StrategyStatus.PAUSED
    session.add(strategy)
    session.commit()
    return {"status": "queued" if not errors else "partial", "errors": errors}
