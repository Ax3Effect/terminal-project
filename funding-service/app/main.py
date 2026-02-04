import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes import exchanges, rates, symbols
from app.config import settings

logging.basicConfig(
    level=getattr(logging, settings.LOG_LEVEL),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)


@asynccontextmanager
async def lifespan(app: FastAPI):
    logging.getLogger(__name__).info("Funding Rate API starting")
    yield
    logging.getLogger(__name__).info("Funding Rate API shutting down")


app = FastAPI(
    title="Funding Rate Collector",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(rates.router, prefix="/api/v1")
app.include_router(exchanges.router, prefix="/api/v1")
app.include_router(symbols.router, prefix="/api/v1")


@app.get("/health")
async def health():
    return {"status": "ok"}
