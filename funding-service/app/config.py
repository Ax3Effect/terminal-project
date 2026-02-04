from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    DATABASE_URL: str = "postgresql+asyncpg://funding:changeme@funding-db:5432/funding"
    LIVE_INTERVAL_SECONDS: int = 10
    HISTORY_INTERVAL_MINUTES: int = 60
    BACKFILL_DAYS: int = 30
    LOG_LEVEL: str = "INFO"

    model_config = {"env_file": ".env", "extra": "ignore"}


settings = Settings()
