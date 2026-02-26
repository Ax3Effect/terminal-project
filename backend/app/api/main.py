from fastapi import APIRouter

from app.api.routes import (
    accounts,
    auth,
    bots,
    dashboard,
    extended_market_data,
    exchanges,
    funding,
    items,
    keys,
    login,
    market_data,
    orders,
    positions,
    private,
    public_stats,
    referrals,
    risk,
    strategies,
    strategy_legs,
    strategy_templates,
    trades,
    trading_stream,
    users,
    utils,
)
from app.core.config import settings

api_router = APIRouter()
api_router.include_router(login.router)
api_router.include_router(auth.router)
api_router.include_router(users.router)
api_router.include_router(utils.router)
api_router.include_router(items.router)
api_router.include_router(exchanges.router)
api_router.include_router(keys.router)
api_router.include_router(strategies.router)
api_router.include_router(strategy_legs.router)
api_router.include_router(bots.router)
api_router.include_router(dashboard.router)
api_router.include_router(positions.router)
api_router.include_router(orders.router)
api_router.include_router(trades.router)
api_router.include_router(extended_market_data.router)
api_router.include_router(accounts.router)
api_router.include_router(strategy_templates.router)
api_router.include_router(funding.router)
api_router.include_router(referrals.router)
api_router.include_router(public_stats.router)
api_router.include_router(risk.router)
api_router.include_router(market_data.router)
api_router.include_router(trading_stream.router)
api_router.include_router(trading_stream.internal_router)


if settings.ENVIRONMENT == "local":
    api_router.include_router(private.router)
