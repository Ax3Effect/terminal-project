# terminal

terminal is a multi-exchange crypto terminal that runs market-maker bots and
automated buy/sell strategies to farm future activity points on supported
exchanges. Initial exchange targets: Extended and Variational Omni
Exchange.

## What this repo includes
- FastAPI backend with JWT auth and a PostgreSQL database.
- React + TypeScript frontend (Vite).
- Docker Compose stack for local development.
- Mailcatcher for local email testing.
- Traefik proxy for local routing.

## Local development

### Prerequisites
- Docker + Docker Compose

### Start the stack
```bash
docker compose up -d
```

### Stop the stack
```bash
docker compose down
```

### Logs
```bash
docker compose logs -f --tail=200
```

## Service endpoints
- Frontend: http://localhost:5173
- Backend API: http://localhost:8000
- Backend docs: http://localhost:8000/docs
- Funding API (proxied through backend): http://localhost:8000/api/v1/funding
- Adminer: http://localhost:8080
- Mailcatcher UI: http://localhost:1080
- Traefik dashboard: http://localhost:8090

## Configuration
Project-level settings live in `.env`.

Key fields:
- `PROJECT_NAME` (used for API title and emails)
- `STACK_NAME` (Docker Compose labels)
- `SECRET_KEY` (JWT signing)
- `FIRST_SUPERUSER` and `FIRST_SUPERUSER_PASSWORD`
- Postgres settings (`POSTGRES_*`)

## Domain model (high level)
- Exchanges: Extended, Variational
- Strategies: per-exchange market maker settings (pairs, spreads, limits)
- Bots: execute strategies and emit order intents
- Orders: tracked asynchronously with exchange IDs
- Activity points: ledger of estimated points by exchange

## Repo layout
- `backend/` FastAPI app and database models
- `frontend/` React app
- `docker-compose.yml` local stack
- `development.md` and `deployment.md` ops notes

## License
MIT
