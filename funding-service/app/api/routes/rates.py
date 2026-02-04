from datetime import datetime

from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import text

from app.database import async_session
from app.schemas import (
    AvgAprEntry,
    AvgAprResponse,
    HistoryResponse,
    LatestRate,
    LatestRatesResponse,
    RatePoint,
    SpreadEntry,
    SpreadResponse,
)

router = APIRouter(prefix="/rates", tags=["rates"])


@router.get("/latest", response_model=LatestRatesResponse)
async def get_latest_rates():
    query = text("""
        SELECT
            e.slug AS exchange,
            e.display_name AS exchange_display,
            s.name AS symbol,
            s.canonical AS canonical,
            lr.rate,
            lr.updated_at AS timestamp,
            e.funding_interval_h,
            es.max_leverage
        FROM live_rates lr
        JOIN exchanges e ON e.id = lr.exchange_id
        JOIN symbols s ON s.id = lr.symbol_id
        LEFT JOIN exchange_symbols es
            ON es.exchange_id = lr.exchange_id AND es.symbol_id = lr.symbol_id
        WHERE e.active = true
    """)
    async with async_session() as session:
        result = await session.execute(query)
        rows = result.fetchall()

    data = []
    for row in rows:
        rate = row.rate
        interval_h = row.funding_interval_h or 8
        # Normalize to hourly rate, then compute others
        rate_1h = rate / interval_h if interval_h != 1 else rate
        rate_8h = rate_1h * 8
        rate_1d = rate_1h * 24
        rate_annual = rate_1d * 365

        data.append(
            LatestRate(
                exchange=row.exchange,
                exchange_display=row.exchange_display,
                symbol=row.symbol,
                canonical=row.canonical,
                rate=rate,
                rate_1h=round(rate_1h, 10),
                rate_8h=round(rate_8h, 10),
                rate_1d=round(rate_1d, 10),
                rate_annual=round(rate_annual, 6),
                max_leverage=row.max_leverage,
                timestamp=row.timestamp,
            )
        )
    return LatestRatesResponse(data=data)


@router.get("/history", response_model=HistoryResponse)
async def get_history(
    exchange: str = Query(..., description="Exchange slug"),
    symbol: str = Query(..., description="Symbol name, e.g. BTC-USD"),
    from_: datetime = Query(..., alias="from", description="Start datetime (ISO)"),
    to: datetime = Query(..., description="End datetime (ISO)"),
):
    query = text("""
        SELECT fr.timestamp, fr.rate
        FROM funding_rates fr
        JOIN exchanges e ON e.id = fr.exchange_id
        JOIN symbols s ON s.id = fr.symbol_id
        WHERE e.slug = :exchange
          AND s.name = :symbol
          AND fr.timestamp >= :from_ts
          AND fr.timestamp <= :to_ts
        ORDER BY fr.timestamp ASC
    """)
    async with async_session() as session:
        result = await session.execute(
            query,
            {"exchange": exchange, "symbol": symbol, "from_ts": from_, "to_ts": to},
        )
        rows = result.fetchall()

    if not rows:
        raise HTTPException(status_code=404, detail="No data found for the given parameters")

    return HistoryResponse(
        exchange=exchange,
        symbol=symbol,
        data=[RatePoint(timestamp=r.timestamp, rate=r.rate) for r in rows],
    )


@router.get("/spread", response_model=SpreadResponse)
async def get_spread(
    symbol: str = Query(..., description="Canonical symbol name, e.g. BTC"),
):
    query = text("""
        SELECT
            e.slug AS exchange,
            e.display_name AS exchange_display,
            lr.rate,
            lr.updated_at AS timestamp
        FROM live_rates lr
        JOIN exchanges e ON e.id = lr.exchange_id
        JOIN symbols s ON s.id = lr.symbol_id
        WHERE s.canonical = :symbol AND e.active = true
    """)
    async with async_session() as session:
        result = await session.execute(query, {"symbol": symbol})
        rows = result.fetchall()

    if not rows:
        raise HTTPException(status_code=404, detail="No data found for this symbol")

    spreads = [
        SpreadEntry(
            exchange=r.exchange,
            exchange_display=r.exchange_display,
            rate=r.rate,
            timestamp=r.timestamp,
        )
        for r in rows
    ]
    rates = [s.rate for s in spreads]
    max_spread = max(rates) - min(rates) if len(rates) > 1 else None

    return SpreadResponse(symbol=symbol, spreads=spreads, max_spread=max_spread)


@router.get("/avg-apr", response_model=AvgAprResponse)
async def get_avg_apr():
    query = text("""
        SELECT
            e.slug AS exchange,
            e.display_name AS exchange_display,
            s.name AS symbol,
            s.canonical AS canonical,
            e.funding_interval_h,
            es.max_leverage,
            AVG(CASE WHEN fr.timestamp >= NOW() - INTERVAL '1 day' THEN fr.rate END) AS avg_rate_1d,
            AVG(CASE WHEN fr.timestamp >= NOW() - INTERVAL '7 days' THEN fr.rate END) AS avg_rate_7d,
            AVG(fr.rate) AS avg_rate_30d
        FROM funding_rates fr
        JOIN exchanges e ON e.id = fr.exchange_id
        JOIN symbols s ON s.id = fr.symbol_id
        LEFT JOIN exchange_symbols es
            ON es.exchange_id = fr.exchange_id AND es.symbol_id = fr.symbol_id
        WHERE e.active = true
          AND fr.timestamp >= NOW() - INTERVAL '30 days'
        GROUP BY e.id, e.slug, e.display_name, e.funding_interval_h,
                 s.id, s.name, s.canonical, es.max_leverage
    """)
    async with async_session() as session:
        result = await session.execute(query)
        rows = result.fetchall()

    data = []
    for row in rows:
        multiplier = 365 * 24 / (row.funding_interval_h or 1)
        data.append(
            AvgAprEntry(
                exchange=row.exchange,
                exchange_display=row.exchange_display,
                symbol=row.symbol,
                canonical=row.canonical,
                apr_1d=round(row.avg_rate_1d * multiplier, 6) if row.avg_rate_1d else None,
                apr_7d=round(row.avg_rate_7d * multiplier, 6) if row.avg_rate_7d else None,
                apr_30d=round(row.avg_rate_30d * multiplier, 6) if row.avg_rate_30d else None,
                max_leverage=row.max_leverage,
            )
        )
    return AvgAprResponse(data=data)
