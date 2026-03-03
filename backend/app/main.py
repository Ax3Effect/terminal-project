import logging
import time

import sentry_sdk
from fastapi import FastAPI, Request, Response
from fastapi.routing import APIRoute
from prometheus_client import CONTENT_TYPE_LATEST
from sqlmodel import Session, select
from starlette.middleware.base import RequestResponseEndpoint
from starlette.middleware.cors import CORSMiddleware

from app.api.main import api_router
from app.bots.mm_client import MmBotError, start_run
from app.core.config import settings
from app.core.db import engine
from app.core.logging_setup import configure_logging, pop_request_id, push_request_id
from app.exchanges.catalog import SUPPORTED_EXCHANGES
from app.exchanges.service import close_cached_connectors
from app.models import BotRun, BotStatus, Exchange
from app.observability import (
    API_EXCEPTIONS_TOTAL,
    API_INFLIGHT_REQUESTS,
    API_REQUEST_DURATION_SECONDS,
    API_REQUESTS_TOTAL,
    render_prometheus_metrics,
    resolve_route_template,
)
from app.streaming.terminal_trading import terminal_trading_stream

logger = logging.getLogger(__name__)
configure_logging(service_name="backend")


def custom_generate_unique_id(route: APIRoute) -> str:
    return f"{route.tags[0]}-{route.name}"


if settings.SENTRY_DSN and settings.ENVIRONMENT != "local":
    sentry_sdk.init(dsn=str(settings.SENTRY_DSN), enable_tracing=True)

app = FastAPI(
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    generate_unique_id_function=custom_generate_unique_id,
)


@app.middleware("http")
async def observe_http_requests(
    request: Request, call_next: RequestResponseEndpoint
) -> Response:
    if request.url.path.startswith("/metrics"):
        return await call_next(request)

    started_at = time.perf_counter()
    route = request.url.path
    method = request.method.upper()
    status_code = 500
    outcome = "error"
    error_type: str | None = None
    request_id, request_id_token = push_request_id(request.headers.get("x-request-id"))
    API_INFLIGHT_REQUESTS.inc()
    try:
        response = await call_next(request)
        status_code = response.status_code
        response.headers["x-request-id"] = request_id
        if status_code >= 500:
            outcome = "error"
        elif status_code >= 400:
            outcome = "client_error"
        else:
            outcome = "success"
        return response
    except Exception as exc:
        route = resolve_route_template(request.scope, route)
        error_type = exc.__class__.__name__.lower()
        API_EXCEPTIONS_TOTAL.labels(
            method=method,
            route=route,
            error_type=error_type,
        ).inc()
        raise
    finally:
        route = resolve_route_template(request.scope, route)
        duration_seconds = time.perf_counter() - started_at
        duration_ms = round(duration_seconds * 1000, 3)
        API_REQUESTS_TOTAL.labels(
            method=method,
            route=route,
            status=str(status_code),
        ).inc()
        API_REQUEST_DURATION_SECONDS.labels(
            method=method,
            route=route,
        ).observe(duration_seconds)
        API_INFLIGHT_REQUESTS.dec()
        wide_event: dict[str, object] = {
            "event_name": "http_request",
            "request_id": request_id,
            "method": method,
            "path": request.url.path,
            "route": route,
            "status_code": status_code,
            "outcome": outcome,
            "duration_ms": duration_ms,
            "client_ip": request.client.host if request.client else None,
            "http_version": request.scope.get("http_version"),
            "user_agent": request.headers.get("user-agent"),
        }
        if error_type:
            wide_event["error_type"] = error_type
        logger.log(
            logging.ERROR if outcome == "error" else logging.INFO,
            "http.request",
            extra=wide_event,
        )
        pop_request_id(request_id_token)

# Set all CORS enabled origins
if settings.all_cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.all_cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

app.include_router(api_router, prefix=settings.API_V1_STR)


@app.get("/metrics", include_in_schema=False, tags=["observability"])
def metrics() -> Response:
    return Response(
        content=render_prometheus_metrics(),
        media_type=CONTENT_TYPE_LATEST,
    )


@app.on_event("startup")
async def startup_event() -> None:
    with Session(engine) as session:
        for seed in SUPPORTED_EXCHANGES:
            exchange = session.exec(
                select(Exchange).where(Exchange.slug == seed["slug"])
            ).first()
            if exchange is None:
                session.add(
                    Exchange(
                        slug=seed["slug"],
                        name=seed["name"],
                        status=seed["status"],
                        base_url=seed["base_url"],
                    )
                )
        session.commit()
        running_bots = session.exec(
            select(BotRun).where(BotRun.status == BotStatus.RUNNING)
        ).all()
    for bot in running_bots:
        try:
            await start_run(str(bot.id))
        except MmBotError as exc:
            logger.warning("MM bot unavailable during startup: %s", exc)


@app.on_event("shutdown")
async def shutdown_event() -> None:
    await terminal_trading_stream.stop()
    await close_cached_connectors()
