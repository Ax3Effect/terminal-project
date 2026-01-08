# terminal Agent Notes

## Project overview
- terminal is a multi-exchange crypto terminal.
- It runs market-maker bots and automated buy/sell strategies to farm future activity points.
- Current target exchanges: Extended Exchange, Variational Omni Exchange.

## Local dev
- Start stack: `docker compose up -d`
- Stop stack: `docker compose down`
- Logs: `docker compose logs -f --tail=200`
- Backend shell: `docker compose exec backend bash`
- Frontend shell: `docker compose exec frontend sh`

## Exchange connectors
- Connector abstraction lives in `backend/app/exchanges/` with `ExchangeConnector` base.
- Extended Exchange SDK dependency: `x10-python-trading-starknet==0.0.17`.
- Settings-backed connector factory: `ExchangeService` / `get_connector_from_settings`.
- Market-maker loop scaffold: `backend/app/exchanges/market_maker.py`.
- API routes: `/api/v1/exchanges`, `/api/v1/exchanges/{exchange}/health`, `/api/v1/exchanges/{exchange}/markets`.

## Extended Exchange env vars
- `EXTENDED_EXCHANGE_ENV` (testnet/mainnet)
- `EXTENDED_EXCHANGE_API_KEY`
- `EXTENDED_EXCHANGE_PUBLIC_KEY`
- `EXTENDED_EXCHANGE_PRIVATE_KEY`
- `EXTENDED_EXCHANGE_VAULT`

## Conventions
- Keep configuration in `.env`; `PROJECT_NAME` and `STACK_NAME` are source of truth.
- Prefer small, focused PRs and update docs when changing user-facing behavior.
- Keep API surface consistent with automated frontend client expectations.
