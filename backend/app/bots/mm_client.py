from __future__ import annotations

import httpx

from app.core.config import settings


class MmBotError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        detail: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.detail = detail


def _auth_headers() -> dict[str, str]:
    token = settings.MM_BOT_TOKEN
    if not token:
        return {}
    return {"Authorization": f"Bearer {token}"}


async def _request(method: str, path: str, *, json: dict | None = None) -> dict:
    base_url = settings.MM_BOT_URL
    timeout_seconds = 15.0
    if path.endswith("/account"):
        timeout_seconds = 30.0
    elif "/orders" in path or "/trades" in path:
        timeout_seconds = 20.0
    try:
        async with httpx.AsyncClient(base_url=base_url, timeout=timeout_seconds) as client:
            response = await client.request(method, path, headers=_auth_headers(), json=json)
            response.raise_for_status()
    except httpx.TimeoutException as exc:
        raise MmBotError("MM bot timeout") from exc
    except httpx.HTTPStatusError as exc:
        detail = None
        try:
            detail = exc.response.text
        except Exception:
            detail = None
        raise MmBotError(
            f"MM bot error ({exc.response.status_code})",
            status_code=exc.response.status_code,
            detail=detail,
        ) from exc
    except httpx.RequestError as exc:
        raise MmBotError("MM bot unavailable") from exc

    if not response.content:
        return {}
    return response.json()


async def start_run(bot_run_id: str) -> dict:
    return await _request("POST", f"/runs/{bot_run_id}/start")


async def stop_run(bot_run_id: str) -> dict:
    return await _request("POST", f"/runs/{bot_run_id}/stop")


async def validate_credential(credential_id: str) -> dict:
    return await _request("POST", f"/credentials/{credential_id}/validate")


async def get_account_snapshot(credential_id: str) -> dict:
    return await _request("GET", f"/credentials/{credential_id}/account")


async def get_open_orders(credential_id: str, *, market: str | None = None) -> dict:
    path = f"/credentials/{credential_id}/orders/open"
    if market:
        path = f"{path}?market={market}"
    return await _request("GET", path)


async def get_trade_history(credential_id: str, *, market: str | None = None) -> dict:
    path = f"/credentials/{credential_id}/trades"
    if market:
        path = f"{path}?market={market}"
    return await _request("GET", path)


async def get_order_history(
    credential_id: str, *, market: str | None = None, status: str = "filled"
) -> dict:
    path = f"/credentials/{credential_id}/orders/history?status={status}"
    if market:
        path = f"{path}&market={market}"
    return await _request("GET", path)


async def place_order(credential_id: str, payload: dict) -> dict:
    return await _request("POST", f"/credentials/{credential_id}/orders", json=payload)


async def cancel_order(credential_id: str, order_id: str) -> dict:
    return await _request(
        "POST", f"/credentials/{credential_id}/orders/cancel", json={"order_id": order_id}
    )


async def cancel_all_orders(credential_id: str, *, market: str | None = None) -> dict:
    payload: dict[str, str] = {}
    if market:
        payload["market"] = market
    return await _request(
        "POST", f"/credentials/{credential_id}/orders/cancel-all", json=payload
    )


async def close_position(credential_id: str, payload: dict) -> dict:
    return await _request(
        "POST", f"/credentials/{credential_id}/positions/close", json=payload
    )
