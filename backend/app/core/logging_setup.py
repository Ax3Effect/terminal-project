from __future__ import annotations

import contextvars
import json
import logging
import os
import re
import socket
import uuid
from datetime import date, datetime, time, timezone
from decimal import Decimal
from enum import Enum
from typing import Any, Mapping

from app.core.config import settings

_REQUEST_ID_CONTEXT: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "request_id", default=None
)
_RESERVED_LOGRECORD_ATTRS = frozenset(logging.makeLogRecord({}).__dict__.keys())
_SENSITIVE_FIELD_HINTS = (
    "password",
    "secret",
    "token",
    "api_key",
    "apikey",
    "private_key",
    "authorization",
    "cookie",
)
_QUERY_TOKEN_RE = re.compile(r"([?&][^=\s]*token=)[^&\s]+", re.IGNORECASE)
_BEARER_TOKEN_RE = re.compile(r"(bearer\s+)\S+", re.IGNORECASE)


def push_request_id(
    request_id: str | None = None,
) -> tuple[str, contextvars.Token[str | None]]:
    resolved = (request_id or "").strip() or str(uuid.uuid4())
    return resolved, _REQUEST_ID_CONTEXT.set(resolved)


def pop_request_id(token: contextvars.Token[str | None]) -> None:
    _REQUEST_ID_CONTEXT.reset(token)


def get_request_id() -> str | None:
    return _REQUEST_ID_CONTEXT.get()


def _json_default(value: Any) -> Any:
    if isinstance(value, datetime | date | time):
        return value.isoformat()
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, Enum):
        return value.value
    return str(value)


def _is_sensitive_key(key: str) -> bool:
    lowered = key.lower()
    return any(hint in lowered for hint in _SENSITIVE_FIELD_HINTS)


def _sanitize_string(value: str) -> str:
    sanitized = _BEARER_TOKEN_RE.sub(r"\1[redacted]", value)
    return _QUERY_TOKEN_RE.sub(r"\1[redacted]", sanitized)


def _sanitize(value: Any, *, key: str | None = None) -> Any:
    if key and _is_sensitive_key(key):
        return "[redacted]"

    if isinstance(value, Mapping):
        sanitized: dict[str, Any] = {}
        for map_key, map_value in value.items():
            safe_key = str(map_key)
            sanitized[safe_key] = _sanitize(map_value, key=safe_key)
        return sanitized
    if isinstance(value, list):
        return [_sanitize(item) for item in value]
    if isinstance(value, tuple):
        return tuple(_sanitize(item) for item in value)
    if isinstance(value, set):
        return [_sanitize(item) for item in value]
    if isinstance(value, str):
        lowered = value.lower()
        if lowered.startswith("bearer "):
            return "Bearer [redacted]"
        return _sanitize_string(value)
    return value


class _ContextFilter(logging.Filter):
    def __init__(
        self,
        *,
        service_name: str,
        environment: str,
        version: str | None,
        commit_hash: str | None,
        region: str | None,
        instance_id: str,
    ) -> None:
        super().__init__()
        self._service_name = service_name
        self._environment = environment
        self._version = version
        self._commit_hash = commit_hash
        self._region = region
        self._instance_id = instance_id

    def filter(self, record: logging.LogRecord) -> bool:
        record.service = self._service_name
        record.env = self._environment
        record.instance_id = self._instance_id
        if self._version:
            record.version = self._version
        if self._commit_hash:
            record.commit_hash = self._commit_hash
        if self._region:
            record.region = self._region
        request_id = get_request_id()
        if request_id:
            record.request_id = request_id
        return True


class _UvicornNoiseFilter(logging.Filter):
    _DROP_MESSAGES = frozenset({"connection open", "connection closed"})

    def filter(self, record: logging.LogRecord) -> bool:
        if record.name not in {"uvicorn.error", "uvicorn.access"}:
            return True

        message = record.getMessage()
        if message in self._DROP_MESSAGES:
            return False
        if '"WebSocket ' in message and ' [accepted]' in message:
            return False
        return True


class _JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "timestamp": datetime.fromtimestamp(record.created, tz=timezone.utc).isoformat(),
            "level": record.levelname.lower(),
            "logger": record.name,
            "message": _sanitize(record.getMessage(), key="message"),
        }

        for key in (
            "service",
            "env",
            "version",
            "commit_hash",
            "region",
            "instance_id",
            "request_id",
        ):
            value = getattr(record, key, None)
            if value is not None:
                payload[key] = _sanitize(value, key=key)

        if record.exc_info:
            exc_type = record.exc_info[0]
            payload["error_type"] = (
                exc_type.__name__.lower() if exc_type is not None else "unknown_error"
            )
            payload["stacktrace"] = self.formatException(record.exc_info)
        elif record.stack_info:
            payload["stacktrace"] = self.formatStack(record.stack_info)

        for key, value in record.__dict__.items():
            if key in _RESERVED_LOGRECORD_ATTRS or key.startswith("_"):
                continue
            payload[key] = _sanitize(value, key=key)

        return json.dumps(payload, ensure_ascii=True, default=_json_default)


def _resolve_log_level() -> int:
    raw_level = os.getenv("LOG_LEVEL", "INFO").upper()
    return getattr(logging, raw_level, logging.INFO)


def configure_logging(*, service_name: str) -> None:
    root_logger = logging.getLogger()
    root_logger.setLevel(_resolve_log_level())

    formatter = _JsonFormatter()
    context_filter = _ContextFilter(
        service_name=service_name,
        environment=settings.ENVIRONMENT,
        version=os.getenv("SERVICE_VERSION"),
        commit_hash=os.getenv("COMMIT_HASH") or os.getenv("GIT_COMMIT"),
        region=os.getenv("AWS_REGION") or os.getenv("REGION"),
        instance_id=os.getenv("HOSTNAME") or socket.gethostname(),
    )
    uvicorn_noise_filter = _UvicornNoiseFilter()

    if not root_logger.handlers:
        root_logger.addHandler(logging.StreamHandler())

    for handler in root_logger.handlers:
        handler.setFormatter(formatter)
        handler.filters = [
            existing
            for existing in handler.filters
            if not isinstance(existing, (_ContextFilter, _UvicornNoiseFilter))
        ]
        handler.addFilter(context_filter)
        handler.addFilter(uvicorn_noise_filter)

    # Uvicorn defaults to its own handlers; route all logs through root so we keep
    # one schema and one formatter.
    for logger_name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        uvicorn_logger = logging.getLogger(logger_name)
        uvicorn_logger.handlers = []
        uvicorn_logger.propagate = True
