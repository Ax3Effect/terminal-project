# terminal Plan

## Findings
- Project template is FastAPI + React with Docker Compose; main config lives in `.env`.
- `PROJECT_NAME` and `STACK_NAME` are the primary branding/stack identifiers.
- Frontend titles and footer text are currently the main user-visible branding touchpoints.
- Backend uses `settings.PROJECT_NAME` for API title and email templates.

## Immediate setup decisions
- Slug: `terminal` (used for `STACK_NAME`).
- README remains template-provided (per request).

## Suggested model structure (backend)
- Exchange
  - id (uuid)
  - name (string, unique) — "Extended Exchange", "Variational Omni Exchange"
  - status (enum: active, disabled, maintenance)
  - base_url (string, optional)
  - created_at, updated_at
- ExchangeCredential
  - id (uuid)
  - exchange_id (fk)
  - user_id (fk)
  - api_key (string, encrypted-at-rest)
  - api_secret (string, encrypted-at-rest)
  - passphrase (string, encrypted-at-rest, optional)
  - permissions (json)
  - created_at, updated_at
- Strategy
  - id (uuid)
  - user_id (fk)
  - name (string)
  - exchange_id (fk)
  - status (enum: draft, active, paused, archived)
  - target_pairs (json array: "BTC/USDT", etc.)
  - notional_limits (json: min, max, per_order_max)
  - spread_bps (int)
  - inventory_targets (json: asset -> target size)
  - rebalance_rules (json)
  - created_at, updated_at
- Bot
  - id (uuid)
  - strategy_id (fk)
  - exchange_id (fk)
  - status (enum: running, stopped, error)
  - last_heartbeat_at (datetime)
  - created_at, updated_at
- OrderIntent
  - id (uuid)
  - strategy_id (fk)
  - exchange_id (fk)
  - pair (string)
  - side (enum: buy, sell)
  - price (decimal)
  - size (decimal)
  - status (enum: queued, submitted, filled, canceled, rejected)
  - external_order_id (string, optional)
  - created_at, updated_at
- PositionSnapshot
  - id (uuid)
  - strategy_id (fk)
  - exchange_id (fk)
  - asset (string)
  - quantity (decimal)
  - available (decimal)
  - created_at
- ActivityPointLedger
  - id (uuid)
  - user_id (fk)
  - exchange_id (fk)
  - strategy_id (fk, optional)
  - event_type (string)
  - points_estimate (decimal)
  - metadata (json)
  - created_at

## Suggested model structure (frontend)
- ExchangeOption
  - id, name, status
- StrategyDraft
  - name
  - exchange_id
  - target_pairs
  - spread_bps
  - notional_limits
  - inventory_targets
- BotStatus
  - strategy_id
  - status
  - last_heartbeat_at
- ActivityPointEstimate
  - exchange_id
  - strategy_id
  - points_estimate
  - period

## Suggested API endpoints
- Exchanges: list, get
- Credentials: create, update, list per exchange
- Strategies: create, update, list, activate/pause
- Bots: start/stop, status
- Orders: list, submit, cancel
- Activity points: list summary, list ledger entries

## Data flow notes
- Credentials should be encrypted and never returned in full.
- Strategy activation should validate credential presence and exchange readiness.
- Order placement should be async with a persistent `OrderIntent` log.

## Exchange connector abstraction plan
- Goal: a single, typed interface to normalize exchange APIs for market making, signal-based trading, and activity-point tracking.
- Core contract (`ExchangeConnector`, ABC or Protocol):
  - Lifecycle: `connect()`, `close()`, `healthcheck()`, `get_capabilities()`.
  - Market data: `list_markets()`, `get_ticker(market)`, `get_orderbook(market, depth)`, `subscribe_tickers()`, `subscribe_orderbook()`, `subscribe_trades()`.
  - Account: `get_balances()`, `get_positions()`, `get_open_orders(market=None)`, `get_fills(market=None, since=None)`.
  - Orders: `place_order(order)`, `cancel_order(order_id)`, `cancel_all(market=None)`, `amend_order(order_id, changes)`, `batch_place(orders)`, `batch_cancel(order_ids)`.
  - Fees/limits: `get_fees(market)`, `get_rate_limits()`, `get_min_order(market)`, `get_precision(market)`.
  - Activity points: `estimate_activity_points(order_or_fill)` plus optional `fetch_activity_points(since=None)`.
- Capability flags:
  - `supports_batch`, `supports_amend`, `supports_ws`, `supports_subaccounts`, `supports_activity_points`.
  - Used by the strategy engine to select fast paths or fallbacks.
- Unified data models (Pydantic or dataclasses):
  - `Market`, `Ticker`, `OrderBook`, `Balance`, `Position`, `Order`, `OrderFill`, `Trade`, `FeeSchedule`, `RateLimit`.
  - Include canonical fields plus `raw` for exchange-specific payloads.
- Strategy integration hooks:
  - `MarketMakerInputs` (spread_bps, inventory_targets, max_notional, quote_count, refresh_ms).
  - `Signal` model: source, market, side, confidence, price_target, ttl.
  - `run_market_maker(config)` and `handle_signal(signal)` as optional mixins or services above connector.
- Error handling:
  - Raise typed exceptions (`AuthenticationError`, `RateLimitError`, `OrderRejected`, `NetworkError`) for consistent retries.
  - Standardize `client_order_id` generation to ensure idempotency across retries.
- Extended Exchange SDK integration:
  - Wrap `x10` client in an `ExtendedExchangeConnector` implementing the contract.
  - Map SDK objects to unified models and fill `raw` with SDK payloads.
