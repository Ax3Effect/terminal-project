from datetime import datetime

from pydantic import BaseModel


class ExchangeOut(BaseModel):
    slug: str
    display_name: str
    funding_interval_h: int
    active: bool

    model_config = {"from_attributes": True}


class SymbolOut(BaseModel):
    name: str
    base_asset: str
    canonical: str
    multiplier: float

    model_config = {"from_attributes": True}


class RatePoint(BaseModel):
    timestamp: datetime
    rate: float


class LatestRate(BaseModel):
    exchange: str
    exchange_display: str
    symbol: str
    canonical: str
    rate: float
    rate_1h: float | None = None
    rate_8h: float | None = None
    rate_1d: float | None = None
    rate_annual: float | None = None
    max_leverage: float | None = None
    timestamp: datetime


class LatestRatesResponse(BaseModel):
    data: list[LatestRate]


class HistoryResponse(BaseModel):
    exchange: str
    symbol: str
    data: list[RatePoint]


class SpreadEntry(BaseModel):
    exchange: str
    exchange_display: str
    rate: float
    timestamp: datetime


class SpreadResponse(BaseModel):
    symbol: str
    spreads: list[SpreadEntry]
    max_spread: float | None = None


class AvgAprEntry(BaseModel):
    exchange: str
    exchange_display: str
    symbol: str
    canonical: str
    apr_1d: float | None = None
    apr_7d: float | None = None
    apr_30d: float | None = None
    max_leverage: float | None = None


class AvgAprResponse(BaseModel):
    data: list[AvgAprEntry]
