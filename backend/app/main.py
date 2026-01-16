import logging

import sentry_sdk
from fastapi import FastAPI
from fastapi.routing import APIRoute
from starlette.middleware.cors import CORSMiddleware

from app.api.main import api_router
from app.bots.mm_client import MmBotError, start_run
from app.core.config import settings
from app.core.db import engine
from app.exchanges.catalog import SUPPORTED_EXCHANGES
from app.models import BotRun, BotStatus, Exchange
from sqlmodel import Session, select

logger = logging.getLogger(__name__)


def custom_generate_unique_id(route: APIRoute) -> str:
    return f"{route.tags[0]}-{route.name}"


if settings.SENTRY_DSN and settings.ENVIRONMENT != "local":
    sentry_sdk.init(dsn=str(settings.SENTRY_DSN), enable_tracing=True)

app = FastAPI(
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    generate_unique_id_function=custom_generate_unique_id,
)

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
