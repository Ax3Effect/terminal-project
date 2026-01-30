from __future__ import annotations

from typing import TypedDict

from app.models import ExchangeStatus


class ExchangeSeed(TypedDict):
    slug: str
    name: str
    status: ExchangeStatus
    base_url: str | None
    logo_file: str | None
    points_label: str
    color: str


SUPPORTED_EXCHANGES: list[ExchangeSeed] = [
    {
        "slug": "extended",
        "name": "Extended",
        "status": ExchangeStatus.ACTIVE,
        "base_url": "https://api.starknet.extended.exchange",
        "logo_file": "/exchanges/ExtendedTerminalLogoMini.png",
        "points_label": "Extended Points",
        "color": "text-emerald-400",
    },
    {
        "slug": "variational-omni",
        "name": "Variational",
        "status": ExchangeStatus.ACTIVE,
        "base_url": None,
        "logo_file": "/exchanges/VariationalTerminalLogoMini.png",
        "points_label": "Omni Points",
        "color": "text-sky-400",
    },
    {
        "slug": "ethereal",
        "name": "Ethereal",
        "status": ExchangeStatus.ACTIVE,
        "base_url": "https://tradingview.ethereal.trade",
        "logo_file": "/exchanges/etherealTerminalLogoMini.jpg",
        "points_label": "Ethereal Points",
        "color": "text-purple-400",
    },
]


def get_exchange_seed(slug: str) -> ExchangeSeed | None:
    for exchange in SUPPORTED_EXCHANGES:
        if exchange["slug"] == slug:
            return exchange
    return None
