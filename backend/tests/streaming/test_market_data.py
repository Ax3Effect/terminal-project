from __future__ import annotations

import pytest

from app.api.routes.market_data import _build_topics_from_message
from app.streaming.market_data import (
    DEFAULT_DEPTH,
    MAX_DEPTH,
    MIN_DEPTH,
    build_market_topic,
)


def test_build_market_topic_normalizes_exchange_and_symbol() -> None:
    topic = build_market_topic(
        exchange="Extended",
        symbol="extended:eth/usd_perp",
        channel="ticker",
        depth=42,
    )
    assert topic.exchange == "extended"
    assert topic.symbol == "ETH-USD"
    assert topic.channel == "ticker"
    assert topic.depth == DEFAULT_DEPTH


def test_build_market_topic_clamps_depth_for_top_of_book() -> None:
    low_depth = build_market_topic(
        exchange="ethereal",
        symbol="ETH-USD",
        channel="top_of_book",
        depth=-10,
    )
    high_depth = build_market_topic(
        exchange="ethereal",
        symbol="ETH-USD",
        channel="top_of_book",
        depth=1000,
    )
    assert low_depth.depth == MIN_DEPTH
    assert high_depth.depth == MAX_DEPTH


def test_build_market_topic_rejects_unsupported_channel() -> None:
    with pytest.raises(ValueError, match="Unsupported channel"):
        build_market_topic(
            exchange="extended",
            symbol="ETH-USD",
            channel="trades",
        )


def test_build_market_topic_accepts_orderbook_channel() -> None:
    topic = build_market_topic(
        exchange="extended",
        symbol="BTC-USD",
        channel="orderbook",
        depth=30,
    )
    assert topic.channel == "orderbook"
    assert topic.depth == 30


def test_route_topic_parser_defaults_to_ticker_and_top_of_book() -> None:
    topics = _build_topics_from_message(
        {"type": "subscribe", "exchange": "ethereal", "symbol": "ETH-USD"},
        require_target=True,
    )
    assert len(topics) == 2
    assert {topic.channel for topic in topics} == {"ticker", "top_of_book"}


def test_route_topic_parser_deduplicates_topics() -> None:
    topics = _build_topics_from_message(
        {
            "type": "subscribe",
            "topics": [
                {"exchange": "extended", "symbol": "ETH-USD", "channel": "ticker"},
                {"exchange": "extended", "symbol": "ETH-USD", "channel": "ticker"},
            ],
        },
        require_target=True,
    )
    assert len(topics) == 1
