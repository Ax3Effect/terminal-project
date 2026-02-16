from __future__ import annotations

from app.models import StrategyTemplate

STRATEGY_TEMPLATES: list[StrategyTemplate] = [
    StrategyTemplate(
        id="grid",
        title="Grid Strategy",
        subtitle="Range-Bound Market Making",
        venues=["Extended"],
        type="MARKET_MAKING",
        risk_level="MEDIUM",
        min_capital=50,
        est_yield="Spread Capture",
        description=(
            "Places layered buy/sell orders inside a defined price range to capture "
            "micro-spreads while markets chop."
        ),
        infra_req="Global",
    ),
    StrategyTemplate(
        id="avellaneda",
        title="Avellaneda MM",
        subtitle="Adaptive Market Making",
        venues=["Extended"],
        type="MARKET_MAKING",
        risk_level="MEDIUM",
        min_capital=50,
        est_yield="Spread Capture",
        description=(
            "Adaptive market-making. Dynamically adjusts quotes based on "
            "inventory risk and realized volatility."
        ),
        infra_req="Global",
    ),
    StrategyTemplate(
        id="strat-01",
        title="Cross-Venue Basis",
        subtitle="Perp-Perp Arbitrage",
        venues=["Extended", "Variational"],
        type="MARKET_MAKING",
        risk_level="LOW",
        min_capital=100,
        est_yield="Variance Capture",
        description=(
            "Captures basis spread between identical assets on different venues. "
            "Long Venue A / Short Venue B to neutralize delta while farming points."
        ),
        infra_req="Tokyo",
    ),
    StrategyTemplate(
        id="strat-02",
        title="Omni Market Maker",
        subtitle="Latency-Optimized Quoting",
        venues=["Extended", "Variational"],
        type="JIT",
        risk_level="LOW",
        min_capital=10,
        est_yield="Maker Rebates + Points",
        description=(
            "Deploys adaptive quotes across both exchanges to optimize activity "
            "points while staying delta-neutral."
        ),
        infra_req="Global",
    ),
]
