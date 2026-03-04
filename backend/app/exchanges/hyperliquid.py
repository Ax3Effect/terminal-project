"""Hyperliquid perpetual-futures connector (including HIP-3 DEX markets).

Direct ``httpx`` + ``websockets`` implementation — no Hummingbot framework.
Authentication uses EIP-712 typed-data signing (phantom-agent scheme).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import struct
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import ROUND_DOWN, ROUND_UP, Decimal
from typing import Any, AsyncIterator, Iterable

import httpx
import websockets
import websockets.asyncio.client

from app.core.config import settings
from app.exchanges.base import ExchangeConnector
from app.exchanges.exceptions import (
    AuthenticationError,
    ExchangeError,
    NetworkError,
    OrderRejected,
    RateLimitError,
)
from app.exchanges.types import (
    AccountStreamUpdate,
    Balance,
    ExchangeCapabilities,
    FeeSchedule,
    HyperliquidExchangeCredentials,
    Market,
    Order,
    OrderAmend,
    OrderBook,
    OrderBookLevel,
    OrderFill,
    OrderRequest,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
    RateLimit,
    Ticker,
    TimeInForce,
    Trade,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

_MAINNET_REST = "https://api.hyperliquid.xyz"
_TESTNET_REST = "https://api.hyperliquid-testnet.xyz"
_MAINNET_WS = "wss://api-ui.hyperliquid.xyz/ws"
_TESTNET_WS = "wss://api-ui.hyperliquid-testnet.xyz/ws"

_RATE_LIMIT_PER_MINUTE = 1200
_INFO_CONCURRENCY_LIMIT = 4
_BALANCE_CACHE_TTL_SECONDS = 2.0

# Default fee schedule (bps).  Actual may differ by tier.
_DEFAULT_MAKER_FEE_BPS = Decimal("0")
_DEFAULT_TAKER_FEE_BPS = Decimal("2.5")

_MARKET_IOC_SLIPPAGE = Decimal("0.05")  # 5 %

_ORDER_STATUS_MAP: dict[str, OrderStatus] = {
    "open": OrderStatus.OPEN,
    "resting": OrderStatus.OPEN,
    "filled": OrderStatus.FILLED,
    "canceled": OrderStatus.CANCELED,
    "rejected": OrderStatus.REJECTED,
    "badAloPxRejected": OrderStatus.REJECTED,
    "triggered": OrderStatus.OPEN,
    "marginCanceled": OrderStatus.CANCELED,
    "reduceOnlyCanceled": OrderStatus.CANCELED,
    "selfTradeCanceled": OrderStatus.CANCELED,
    "siblingFilledCanceled": OrderStatus.CANCELED,
    "delistedCanceled": OrderStatus.CANCELED,
    "liquidatedCanceled": OrderStatus.CANCELED,
}

# EIP-712 phantom-agent domain / types
_EIP712_DOMAIN = {
    "name": "Exchange",
    "version": "1",
    "chainId": 1337,
    "verifyingContract": "0x0000000000000000000000000000000000000000",
}
_PHANTOM_AGENT_TYPES = {
    "EIP712Domain": [
        {"name": "name", "type": "string"},
        {"name": "version", "type": "string"},
        {"name": "chainId", "type": "uint256"},
        {"name": "verifyingContract", "type": "address"},
    ],
    "Agent": [
        {"name": "source", "type": "string"},
        {"name": "connectionId", "type": "bytes32"},
    ],
}

_MARKET_CACHE_TTL = timedelta(minutes=60)

# Normalize spot token names to display-friendly collateral names
_COLLATERAL_DISPLAY_NAME: dict[str, str] = {
    "USDT0": "USDT",
    "USDE": "USDe",
    "USDH": "USDH",
    "USDC": "USDC",
}

# ---------------------------------------------------------------------------
# Shared market cache — one per REST endpoint (mainnet / testnet).
# All connector instances for the same network share this data so
# _load_markets_impl() is called at most once per TTL, regardless of how
# many credentials or requests are in flight.
# ---------------------------------------------------------------------------


@dataclass
class _SharedMarketData:
    loaded_at: datetime
    markets: list[Market]
    market_by_symbol: dict[str, Market]
    coin_to_asset: dict[str, int]
    asset_to_coin: dict[int, str]
    coin_to_dex: dict[str, str]
    dex_names: list[str]
    coin_sz_decimals: dict[str, int]
    dex_to_collateral: dict[str, str]
    coin_to_collateral: dict[str, str]
    spot_token_idx_to_name: dict[int, str]
    alias_to_market: dict[str, Market]


# Key: REST base URL (i.e. _MAINNET_REST or _TESTNET_REST)
_SHARED_MARKET_CACHE: dict[str, _SharedMarketData] = {}
# Per-network lock to prevent thundering herd on first load
_SHARED_MARKET_LOCKS: dict[str, asyncio.Lock] = {}
# Per-network semaphore to cap concurrent /info requests
_SHARED_INFO_SEMAPHORES: dict[str, asyncio.Semaphore] = {}


@dataclass
class _SharedBalanceData:
    cached_at: float
    balances: list[Balance]


# Shared short-lived balances cache: key=(rest_url, user_address_lower)
_SHARED_BALANCE_CACHE: dict[tuple[str, str], _SharedBalanceData] = {}
_SHARED_BALANCE_LOCKS: dict[tuple[str, str], asyncio.Lock] = {}


# ---------------------------------------------------------------------------
# EIP-712 Signer
# ---------------------------------------------------------------------------


class _HyperliquidSigner:
    """Handles EIP-712 phantom-agent signing for Hyperliquid ``/exchange``."""

    def __init__(self, private_key: str) -> None:
        self._private_key = private_key

    @staticmethod
    def _action_hash(action: dict, nonce: int, vault_address: str | None) -> bytes:
        import msgpack

        action_bytes = msgpack.packb(action)
        nonce_bytes = struct.pack(">Q", nonce)
        vault_flag = b"\x01" if vault_address is not None else b"\x00"
        vault_bytes = bytes.fromhex(vault_address[2:]) if vault_address else b""
        data = action_bytes + nonce_bytes + vault_flag + vault_bytes

        from eth_utils import keccak

        return keccak(data)

    def sign_action(
        self,
        action: dict,
        nonce: int,
        is_mainnet: bool,
        vault_address: str | None = None,
    ) -> dict:
        from eth_account import Account
        from eth_account.messages import encode_typed_data
        from eth_utils import to_hex

        connection_id = self._action_hash(action, nonce, vault_address)
        source = "a" if is_mainnet else "b"
        phantom_agent = {"source": source, "connectionId": connection_id}

        typed_data = {
            "types": _PHANTOM_AGENT_TYPES,
            "primaryType": "Agent",
            "domain": _EIP712_DOMAIN,
            "message": phantom_agent,
        }
        signable = encode_typed_data(full_message=typed_data)
        signed = Account.sign_message(signable, private_key=self._private_key)

        payload: dict[str, Any] = {
            "action": action,
            "nonce": nonce,
            "signature": {
                "r": to_hex(signed["r"]),
                "s": to_hex(signed["s"]),
                "v": signed["v"],
            },
        }
        if vault_address is not None:
            payload["vaultAddress"] = vault_address
        return payload


# ---------------------------------------------------------------------------
# Monotonic nonce manager
# ---------------------------------------------------------------------------


class _NonceManager:
    """Thread-safe monotonic nonce generator (millisecond timestamp)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._last_nonce = 0

    def get_nonce(self) -> int:
        with self._lock:
            nonce = int(time.time() * 1000)
            if nonce <= self._last_nonce:
                nonce = self._last_nonce + 1
            self._last_nonce = nonce
            return nonce


_nonce_manager = _NonceManager()


# ---------------------------------------------------------------------------
# Wire-format helpers
# ---------------------------------------------------------------------------


def _float_to_wire(x: float) -> str:
    """Format a float the way the Hyperliquid API expects."""
    rounded = f"{x:.8f}"
    if abs(float(rounded) - x) >= 1e-12:
        raise ValueError("float_to_wire causes rounding", x)
    if rounded == "-0":
        rounded = "0"
    normalized = Decimal(rounded).normalize()
    return f"{normalized:f}"


def _quantize_price(price: Decimal) -> Decimal:
    """Quantize price to 5 significant figures (Hyperliquid convention)."""
    return Decimal(round(float(f"{price:.5g}"), 6))


def _order_spec_to_order_wire(spec: dict) -> dict:
    """Convert an order specification dict to the wire format."""
    order_wire: dict[str, Any] = {
        "a": spec["asset"],
        "b": spec["isBuy"],
        "p": _float_to_wire(spec["limitPx"]),
        "s": _float_to_wire(spec["sz"]),
        "r": spec.get("reduceOnly", False),
        "t": spec["orderType"],
    }
    if spec.get("cloid"):
        order_wire["c"] = spec["cloid"]
    return order_wire


def _cloid_from_client_id(client_order_id: str) -> str:
    """Derive a 16-byte hex cloid from an arbitrary client order id."""
    digest = hashlib.md5(client_order_id.encode(), usedforsecurity=False).hexdigest()
    return f"0x{digest}"


# ---------------------------------------------------------------------------
# Main connector
# ---------------------------------------------------------------------------


class HyperliquidExchangeConnector(ExchangeConnector):
    """Connector for Hyperliquid perpetual futures (base + HIP-3 DEX)."""

    def __init__(
        self,
        credentials: HyperliquidExchangeCredentials,
        *,
        environment: str = "mainnet",
    ) -> None:
        super().__init__(name="hyperliquid", credentials=credentials)
        self._creds = credentials
        self._is_mainnet = environment == "mainnet"
        self._rest_url = _MAINNET_REST if self._is_mainnet else _TESTNET_REST
        self._ws_url = _MAINNET_WS if self._is_mainnet else _TESTNET_WS
        self._wallet = credentials.wallet_address
        self._vault_address: str | None = (
            credentials.wallet_address if credentials.use_vault else None
        )
        self._signer = _HyperliquidSigner(credentials.private_key)
        self._http: httpx.AsyncClient | None = None

        # Market caches
        self._markets_lock = asyncio.Lock()
        self._markets_cache: list[Market] | None = None
        self._markets_cache_at: datetime | None = None
        self._market_by_symbol: dict[str, Market] = {}
        # coin -> asset_id  (e.g. "BTC" -> 0, "xyz:AAPL" -> 110001)
        self._coin_to_asset: dict[str, int] = {}
        # asset_id -> coin
        self._asset_to_coin: dict[int, str] = {}
        # coin -> dex_name (for HIP-3 coins only)
        self._coin_to_dex: dict[str, str] = {}
        # set of known dex names
        self._dex_names: list[str] = []
        # coin -> sz_decimals (for wire formatting)
        self._coin_sz_decimals: dict[str, int] = {}
        # dex_name -> collateral token name (e.g. "cash" -> "USDT")
        self._dex_to_collateral: dict[str, str] = {}
        # coin -> collateral token name (e.g. "cash:USA500" -> "USDT")
        self._coin_to_collateral: dict[str, str] = {}
        # spot token index -> token name (from spotMeta)
        self._spot_token_idx_to_name: dict[int, str] = {}
        # alias -> Market (backward-compat lookup, e.g. "cash:USA500-USD" -> Market)
        self._alias_to_market: dict[str, Market] = {}

    # ------------------------------------------------------------------
    # Factory
    # ------------------------------------------------------------------

    @classmethod
    def from_settings(cls) -> "HyperliquidExchangeConnector":
        credentials = HyperliquidExchangeCredentials(
            api_key=settings.HYPERLIQUID_WALLET_ADDRESS or "",
            wallet_address=settings.HYPERLIQUID_WALLET_ADDRESS or "",
            private_key=settings.HYPERLIQUID_PRIVATE_KEY or "",
            use_vault=settings.HYPERLIQUID_USE_VAULT,
            network=settings.HYPERLIQUID_NETWORK or "mainnet",
        )
        environment = credentials.network or "mainnet"
        return cls(credentials=credentials, environment=environment)

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def connect(self) -> None:
        self._http = httpx.AsyncClient(
            base_url=self._rest_url,
            timeout=httpx.Timeout(30.0),
            headers={"Content-Type": "application/json"},
        )
        # Pre-load markets
        await self._load_markets()

    async def close(self) -> None:
        if self._http is not None:
            await self._http.aclose()
            self._http = None

    async def healthcheck(self) -> bool:
        if self._http is None:
            return False
        try:
            data = await self._post_info({"type": "meta"})
            return isinstance(data, dict) and "universe" in data
        except Exception:
            return False

    def get_capabilities(self) -> ExchangeCapabilities:
        return ExchangeCapabilities(
            supports_batch=True,
            supports_amend=True,
            supports_ws=True,
            supports_ws_orders=True,
            supports_ws_trades=True,
            supports_ws_account=True,
            supports_subaccounts=False,
            supports_activity_points=False,
        )

    # ------------------------------------------------------------------
    # REST helpers
    # ------------------------------------------------------------------

    async def _post_info(self, payload: dict, *, _max_retries: int = 3) -> Any:
        if self._http is None:
            raise RuntimeError("Connector not connected.")
        semaphore = _SHARED_INFO_SEMAPHORES.setdefault(
            self._rest_url,
            asyncio.Semaphore(_INFO_CONCURRENCY_LIMIT),
        )
        payload_type = str(payload.get("type", "unknown"))
        payload_dex = str(payload.get("dex", "base"))
        last_exc: Exception | None = None
        for attempt in range(_max_retries):
            try:
                async with semaphore:
                    resp = await self._http.post("/info", json=payload)
                resp.raise_for_status()
                return resp.json()
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code == 429 and attempt < _max_retries - 1:
                    wait = 2 ** attempt  # 1s, 2s, 4s
                    logger.warning(
                        "Rate limited on /info (type=%s dex=%s attempt %d/%d), retrying in %ds",
                        payload_type,
                        payload_dex,
                        attempt + 1,
                        _max_retries,
                        wait,
                    )
                    await asyncio.sleep(wait)
                    last_exc = exc
                    continue
                self._raise_for_status(exc)
            except httpx.RequestError as exc:
                if attempt < _max_retries - 1:
                    wait = 2 ** attempt
                    logger.warning(
                        "Network error on /info (type=%s dex=%s attempt %d/%d), retrying in %ds: %s",
                        payload_type,
                        payload_dex,
                        attempt + 1,
                        _max_retries,
                        wait,
                        exc,
                    )
                    await asyncio.sleep(wait)
                    last_exc = exc
                    continue
                raise NetworkError(f"Network error: {exc}") from exc
        raise NetworkError(f"Failed after {_max_retries} retries") from last_exc

    async def _post_exchange(self, action: dict, *, _max_retries: int = 3) -> Any:
        if self._http is None:
            raise RuntimeError("Connector not connected.")
        last_exc: Exception | None = None
        for attempt in range(_max_retries):
            nonce = _nonce_manager.get_nonce()  # fresh nonce each attempt
            signed = self._signer.sign_action(
                action, nonce, self._is_mainnet, self._vault_address
            )
            try:
                resp = await self._http.post("/exchange", json=signed)
                resp.raise_for_status()
                return resp.json()
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code == 429 and attempt < _max_retries - 1:
                    wait = 2 ** attempt
                    logger.warning(
                        "Rate limited on /exchange (attempt %d/%d), retrying in %ds",
                        attempt + 1, _max_retries, wait,
                    )
                    await asyncio.sleep(wait)
                    last_exc = exc
                    continue
                self._raise_for_status(exc)
            except httpx.RequestError as exc:
                if attempt < _max_retries - 1:
                    wait = 2 ** attempt
                    logger.warning(
                        "Network error on /exchange (attempt %d/%d), retrying in %ds: %s",
                        attempt + 1, _max_retries, wait, exc,
                    )
                    await asyncio.sleep(wait)
                    last_exc = exc
                    continue
                raise NetworkError(f"Network error: {exc}") from exc
        raise NetworkError(f"Failed after {_max_retries} retries") from last_exc

    @staticmethod
    def _raise_for_status(exc: httpx.HTTPStatusError) -> None:
        code = exc.response.status_code
        text = exc.response.text
        if code == 401 or code == 403:
            raise AuthenticationError(f"Auth error ({code}): {text}") from exc
        if code == 429:
            raise RateLimitError(f"Rate limited: {text}") from exc
        raise ExchangeError(f"HTTP {code}: {text}") from exc

    # ------------------------------------------------------------------
    # Market loading (base perps + HIP-3 DEX)
    # ------------------------------------------------------------------

    async def _load_markets(self) -> list[Market]:
        if self._http is None:
            raise RuntimeError("Connector not connected.")

        cache_key = self._rest_url
        now = datetime.now(timezone.utc)

        # Fast path: shared cache hit — no lock, no REST
        cached = _SHARED_MARKET_CACHE.get(cache_key)
        if cached is not None and now - cached.loaded_at < _MARKET_CACHE_TTL:
            self._apply_shared_market_data(cached)
            return cached.markets

        # Slow path: load with per-network lock (prevents thundering herd)
        if cache_key not in _SHARED_MARKET_LOCKS:
            _SHARED_MARKET_LOCKS[cache_key] = asyncio.Lock()
        async with _SHARED_MARKET_LOCKS[cache_key]:
            # Double-check after acquiring lock
            cached = _SHARED_MARKET_CACHE.get(cache_key)
            if cached is not None and datetime.now(timezone.utc) - cached.loaded_at < _MARKET_CACHE_TTL:
                self._apply_shared_market_data(cached)
                return cached.markets
            return await self._load_markets_impl()

    def _apply_shared_market_data(self, data: _SharedMarketData) -> None:
        """Copy shared market data into instance variables."""
        self._markets_cache = data.markets
        self._markets_cache_at = data.loaded_at
        self._market_by_symbol = data.market_by_symbol
        self._coin_to_asset = data.coin_to_asset
        self._asset_to_coin = data.asset_to_coin
        self._coin_to_dex = data.coin_to_dex
        self._dex_names = data.dex_names
        self._coin_sz_decimals = data.coin_sz_decimals
        self._dex_to_collateral = data.dex_to_collateral
        self._coin_to_collateral = data.coin_to_collateral
        self._spot_token_idx_to_name = data.spot_token_idx_to_name
        self._alias_to_market = data.alias_to_market

    async def _load_markets_impl(self) -> list[Market]:
        now = datetime.now(timezone.utc)
        markets: list[Market] = []
        coin_to_asset: dict[str, int] = {}
        asset_to_coin: dict[int, str] = {}
        coin_to_dex: dict[str, str] = {}
        coin_sz_decimals: dict[str, int] = {}
        dex_to_collateral: dict[str, str] = {}
        coin_to_collateral: dict[str, str] = {}

        # --- Spot token metadata (for collateral resolution) ---
        spot_token_idx_to_name: dict[int, str] = {}
        try:
            spot_meta = await self._post_info({"type": "spotMeta"})
            if isinstance(spot_meta, dict):
                for tok in spot_meta.get("tokens", []):
                    idx = tok.get("index")
                    name = tok.get("name", "")
                    if idx is not None and name:
                        spot_token_idx_to_name[idx] = name
        except Exception:
            logger.debug("Failed to load spotMeta for collateral resolution.")

        # --- Base perps ---
        meta_and_ctx = await self._post_info({"type": "metaAndAssetCtxs"})
        meta = meta_and_ctx[0] if isinstance(meta_and_ctx, list) else meta_and_ctx
        asset_ctxs = meta_and_ctx[1] if isinstance(meta_and_ctx, list) and len(meta_and_ctx) > 1 else []
        universe = meta.get("universe", [])
        for idx, asset_info in enumerate(universe):
            coin = asset_info["name"]
            sz_decimals = asset_info.get("szDecimals", 0)
            coin_to_asset[coin] = idx
            asset_to_coin[idx] = coin
            coin_sz_decimals[coin] = sz_decimals
            symbol = f"{coin}-USD"
            tick_size = self._tick_size_from_sz_decimals(sz_decimals)
            lot_size = Decimal(10) ** (-sz_decimals) if sz_decimals > 0 else Decimal(1)
            ctx = asset_ctxs[idx] if idx < len(asset_ctxs) else {}
            markets.append(
                Market(
                    symbol=symbol,
                    base_asset=coin,
                    quote_asset="USD",
                    tick_size=tick_size,
                    lot_size=lot_size,
                    min_notional=Decimal("10"),
                    exchange_market_id=coin,
                    display_symbol=symbol,
                    aliases=[symbol, coin],
                    min_order_size=lot_size,
                    order_size_step=lot_size,
                    max_leverage=Decimal(str(asset_info.get("maxLeverage", 50))),
                    last_price=self._as_decimal(ctx.get("midPx")),
                    volume_24h=self._as_decimal(ctx.get("dayNtlVlm")),
                    # Hyperliquid reports openInterest in base-asset units.
                    # Convert to USD notional so UI metrics are comparable across exchanges.
                    open_interest=self._open_interest_notional(ctx),
                    funding_rate=self._as_decimal(ctx.get("funding")),
                    prev_day_price=self._as_decimal(ctx.get("prevDayPx")),
                    raw=asset_info,
                )
            )

        # --- HIP-3 DEX markets ---
        dex_entries: list[dict] = []
        for attempt in range(3):
            try:
                if attempt > 0:
                    await asyncio.sleep(0.5 * attempt)
                dex_list = await self._post_info({"type": "perpDexs"})
                if isinstance(dex_list, list):
                    dex_entries = [d for d in dex_list[1:] if isinstance(d, dict) and d.get("name")]
                break
            except Exception as exc:
                if attempt < 2:
                    logger.debug("Retry %d/3 for perpDexs: %s", attempt + 1, exc)
                else:
                    logger.warning("Failed to load perpDexs after 3 attempts: %s", exc)

        # Fetch all DEX metas in parallel (retry is handled by _post_info)
        async def _fetch_dex_meta(name: str) -> tuple[str, Any]:
            try:
                result = await self._post_info({"type": "metaAndAssetCtxs", "dex": name})
                return (name, result)
            except Exception as exc:
                logger.warning("Failed to load HIP-3 DEX '%s': %s", name, exc)
                return (name, None)

        dex_results = await asyncio.gather(
            *[_fetch_dex_meta(entry["name"]) for entry in dex_entries]
        )

        for dex_idx, (dex_name, dex_meta_ctx) in enumerate(dex_results):
            if dex_meta_ctx is None:
                continue

            dex_meta = (
                dex_meta_ctx[0]
                if isinstance(dex_meta_ctx, list)
                else dex_meta_ctx
            )
            dex_asset_ctxs = (
                dex_meta_ctx[1]
                if isinstance(dex_meta_ctx, list) and len(dex_meta_ctx) > 1
                else []
            )

            # collateralToken lives in dex_meta (metaAndAssetCtxs response)
            ct_idx = dex_meta.get("collateralToken")
            if ct_idx is not None and ct_idx in spot_token_idx_to_name:
                raw_name = spot_token_idx_to_name[ct_idx]
                dex_collateral = _COLLATERAL_DISPLAY_NAME.get(raw_name, raw_name)
            else:
                dex_collateral = "USD"
                logger.warning(
                    "DEX '%s': collateralToken %s not resolved, defaulting to USD.",
                    dex_name, ct_idx,
                )
            dex_to_collateral[dex_name] = dex_collateral

            dex_universe = dex_meta.get("universe", [])
            for asset_idx, asset_info in enumerate(dex_universe):
                coin_name = asset_info["name"]  # already "cash:USA500" from API
                asset_id = 110000 + dex_idx * 10000 + asset_idx
                sz_decimals = asset_info.get("szDecimals", 0)
                coin_to_asset[coin_name] = asset_id
                asset_to_coin[asset_id] = coin_name
                coin_to_dex[coin_name] = dex_name
                coin_sz_decimals[coin_name] = sz_decimals
                collateral = dex_to_collateral.get(dex_name, "USD")
                coin_to_collateral[coin_name] = collateral
                symbol = f"{coin_name}-{collateral}"
                tick_size = self._tick_size_from_sz_decimals(sz_decimals)
                lot_size = (
                    Decimal(10) ** (-sz_decimals)
                    if sz_decimals > 0
                    else Decimal(1)
                )
                dex_ctx = dex_asset_ctxs[asset_idx] if asset_idx < len(dex_asset_ctxs) else {}
                markets.append(
                    Market(
                        symbol=symbol,
                        base_asset=coin_name,
                        quote_asset=collateral,
                        tick_size=tick_size,
                        lot_size=lot_size,
                        min_notional=Decimal("10"),
                        exchange_market_id=coin_name,
                        display_symbol=symbol,
                        aliases=[symbol, coin_name, f"{coin_name}-USD"],
                        min_order_size=lot_size,
                        order_size_step=lot_size,
                        max_leverage=Decimal(
                            str(asset_info.get("maxLeverage", 20))
                        ),
                        last_price=self._as_decimal(dex_ctx.get("midPx")),
                        volume_24h=self._as_decimal(dex_ctx.get("dayNtlVlm")),
                        # Hyperliquid reports openInterest in base-asset units.
                        # Convert to quote-collateral notional.
                        open_interest=self._open_interest_notional(dex_ctx),
                        funding_rate=self._as_decimal(dex_ctx.get("funding")),
                        prev_day_price=self._as_decimal(dex_ctx.get("prevDayPx")),
                        raw=asset_info,
                    )
                )

        # Build derived lookups
        market_by_symbol = {m.symbol: m for m in markets}
        dex_names = [d["name"] for d in dex_entries]
        alias_to_market: dict[str, Market] = {}
        for m in markets:
            for alias in m.aliases:
                key = self._normalize_market_key(alias)
                if key not in market_by_symbol:
                    alias_to_market[key] = m

        # Persist to shared module-level cache so all future connector
        # instances skip _load_markets_impl() until TTL expires.
        shared = _SharedMarketData(
            loaded_at=now,
            markets=markets,
            market_by_symbol=market_by_symbol,
            coin_to_asset=coin_to_asset,
            asset_to_coin=asset_to_coin,
            coin_to_dex=coin_to_dex,
            dex_names=dex_names,
            coin_sz_decimals=coin_sz_decimals,
            dex_to_collateral=dex_to_collateral,
            coin_to_collateral=coin_to_collateral,
            spot_token_idx_to_name=spot_token_idx_to_name,
            alias_to_market=alias_to_market,
        )
        _SHARED_MARKET_CACHE[self._rest_url] = shared
        self._apply_shared_market_data(shared)
        return markets

    _COLLATERAL_SUFFIXES = frozenset(("USD", "USDC", "USDT", "USDe", "USDE", "USDH", "USDT0"))

    def _resolve_coin(self, market_symbol: str) -> str:
        """Convert ``'BTC-USD'`` → ``'BTC'``, ``'cash:USA500-USDT'`` → ``'cash:USA500'``."""
        coin = market_symbol
        if "-" in coin:
            base, suffix = coin.rsplit("-", 1)
            if suffix in self._COLLATERAL_SUFFIXES:
                coin = base
        if ":" in coin:
            prefix, rest = coin.split(":", 1)
            return prefix.lower() + ":" + rest
        return coin

    def _collateral_for_coin(self, coin: str) -> str:
        """Return collateral name for a coin (``'USD'`` for base perps)."""
        return self._coin_to_collateral.get(coin, "USD")

    def _symbol_for_coin(self, coin: str) -> str:
        """Build full market symbol: ``'BTC-USD'`` or ``'cash:USA500-USDT'``."""
        return f"{coin}-{self._collateral_for_coin(coin)}"

    @staticmethod
    def _normalize_market_key(market: str) -> str:
        """Normalize market key: lowercase DEX prefix for consistent lookup."""
        if ":" in market:
            prefix, rest = market.split(":", 1)
            return prefix.lower() + ":" + rest
        return market

    @staticmethod
    def _tick_size_from_sz_decimals(sz_decimals: int) -> Decimal:
        # Hyperliquid allows up to 5 significant figures and at most
        # (6 - szDecimals) decimal places for perp prices.
        # Equivalent minimum increment: 10 ** (szDecimals - 6).
        return Decimal(10) ** (int(sz_decimals) - 6)

    # ------------------------------------------------------------------
    # Market data
    # ------------------------------------------------------------------

    async def list_markets(self) -> list[Market]:
        return await self._load_markets()

    async def get_ticker(self, market: str) -> Ticker:
        coin = self._resolve_coin(market)
        dex = self._coin_to_dex.get(coin)
        payload: dict[str, Any] = {"type": "l2Book", "coin": coin}
        if dex:
            payload["dex"] = dex
        data = await self._post_info(payload)
        levels = data.get("levels", [[], []])
        bids = levels[0] if len(levels) > 0 else []
        asks = levels[1] if len(levels) > 1 else []
        best_bid = Decimal(str(bids[0]["px"])) if bids else None
        best_ask = Decimal(str(asks[0]["px"])) if asks else None
        mid = None
        if best_bid is not None and best_ask is not None:
            mid = (best_bid + best_ask) / 2
        elif best_bid is not None:
            mid = best_bid
        elif best_ask is not None:
            mid = best_ask
        return Ticker(
            market=market,
            last_price=mid or Decimal(0),
            bid=best_bid,
            ask=best_ask,
            timestamp=datetime.now(timezone.utc),
            raw=data,
        )

    async def get_orderbook(self, market: str, depth: int = 20) -> OrderBook:
        coin = self._resolve_coin(market)
        dex = self._coin_to_dex.get(coin)
        payload: dict[str, Any] = {"type": "l2Book", "coin": coin}
        if dex:
            payload["dex"] = dex
        data = await self._post_info(payload)
        levels = data.get("levels", [[], []])
        raw_bids = levels[0] if len(levels) > 0 else []
        raw_asks = levels[1] if len(levels) > 1 else []
        bids = [
            OrderBookLevel(
                price=Decimal(str(b["px"])), size=Decimal(str(b["sz"]))
            )
            for b in raw_bids[:depth]
        ]
        asks = [
            OrderBookLevel(
                price=Decimal(str(a["px"])), size=Decimal(str(a["sz"]))
            )
            for a in raw_asks[:depth]
        ]
        return OrderBook(
            market=market,
            bids=bids,
            asks=asks,
            timestamp=datetime.now(timezone.utc),
            raw=data,
        )

    async def get_recent_trades(self, market: str, limit: int = 20) -> list[Trade]:
        coin = self._resolve_coin(market)
        data = await self._post_info(
            {"type": "recentTrades", "coin": coin, "limit": limit}
        )
        trades: list[Trade] = []
        for t in data if isinstance(data, list) else []:
            trades.append(
                Trade(
                    id=str(t.get("tid", "")),
                    market=market,
                    price=Decimal(str(t["px"])),
                    size=Decimal(str(t["sz"])),
                    side=OrderSide.BUY if t.get("side") == "B" else OrderSide.SELL,
                    timestamp=self._parse_ws_timestamp(t.get("time")),
                    raw=t,
                )
            )
        return trades

    # ------------------------------------------------------------------
    # Account data
    # ------------------------------------------------------------------

    async def get_balances(self) -> list[Balance]:
        user = self._vault_address or self._wallet
        cache_key = (self._rest_url, user.lower())
        now = time.monotonic()
        cached = _SHARED_BALANCE_CACHE.get(cache_key)
        if cached is not None and now - cached.cached_at < _BALANCE_CACHE_TTL_SECONDS:
            return [balance.model_copy(deep=True) for balance in cached.balances]

        lock = _SHARED_BALANCE_LOCKS.setdefault(cache_key, asyncio.Lock())
        async with lock:
            cached = _SHARED_BALANCE_CACHE.get(cache_key)
            now = time.monotonic()
            if cached is not None and now - cached.cached_at < _BALANCE_CACHE_TTL_SECONDS:
                return [balance.model_copy(deep=True) for balance in cached.balances]

            balances = await self._fetch_balances_uncached(user)
            _SHARED_BALANCE_CACHE[cache_key] = _SharedBalanceData(
                cached_at=now,
                balances=[balance.model_copy(deep=True) for balance in balances],
            )
            return balances

    async def _fetch_balances_uncached(self, user: str) -> list[Balance]:
        # Build query list: (dex_param, collateral_label)
        queries: list[tuple[str, str]] = [("", "USD")]  # base perps
        for dex_name in self._dex_names:
            queries.append((dex_name, self._dex_to_collateral.get(dex_name, "USD")))

        # Fire all perp clearinghouse + spot queries in parallel
        perp_coros = [
            self._post_info({"type": "clearinghouseState", "user": user, "dex": dex})
            for dex, _ in queries
        ]
        spot_coro = self._post_info({"type": "spotClearinghouseState", "user": user})
        results = await asyncio.gather(*perp_coros, spot_coro, return_exceptions=True)

        perp_balances: list[Balance] = []

        # Per-DEX perp margin balances
        for i, (dex_name, collateral) in enumerate(queries):
            perp_data = results[i]
            if isinstance(perp_data, dict):
                margin = perp_data.get("marginSummary") or {}
                total_val = Decimal(str(margin.get("accountValue", "0")))
                withdrawable = Decimal(str(perp_data.get("withdrawable", "0")))
                if total_val:
                    perp_balances.append(
                        Balance(
                            asset=collateral,
                            total=total_val,
                            available=max(withdrawable, Decimal(0)),
                            raw={**margin, "_dex": dex_name or "base"},
                        )
                    )

        # Spot balances (unified account)
        spot_balances: list[Balance] = []
        spot_data = results[-1]
        if isinstance(spot_data, dict):
            for item in spot_data.get("balances") or []:
                coin = item.get("coin", "")
                display_coin = _COLLATERAL_DISPLAY_NAME.get(coin, coin)
                total = Decimal(str(item.get("total", "0")))
                hold = Decimal(str(item.get("hold", "0")))
                if total:
                    spot_balances.append(
                        Balance(
                            asset=display_coin,
                            total=total,
                            available=max(total - hold, Decimal(0)),
                            raw=item,
                        )
                    )

        if not spot_balances:
            return perp_balances

        # Avoid double-counting for unified-account users:
        # `clearinghouseState.marginSummary.accountValue` (often "USD") can overlap
        # with spot collateral balances (USDC/USDT/...). Prefer spot balances and only
        # keep perp balances when they are clearly non-overlapping assets.
        spot_assets = {balance.asset.upper() for balance in spot_balances}
        has_spot_stables = bool(spot_assets & {"USDC", "USDT", "USDE", "USDH", "USDT0"})
        merged = list(spot_balances)
        for balance in perp_balances:
            perp_asset = balance.asset.upper()
            if perp_asset in spot_assets:
                continue
            if perp_asset == "USD" and has_spot_stables:
                continue
            merged.append(balance)

        return merged

    async def get_positions(self) -> list[Position]:
        user = self._vault_address or self._wallet

        async def _fetch_state(dex: str) -> tuple[str, Any]:
            try:
                data = await self._post_info(
                    {"type": "clearinghouseState", "user": user, "dex": dex}
                )
                return dex, data
            except Exception:
                logger.debug("Failed to fetch positions for DEX '%s'.", dex)
                return dex, None

        # Fetch base perps ("") + all HIP-3 DEX states in parallel
        all_dex_names = ["", *self._dex_names]
        results = await asyncio.gather(*[_fetch_state(dex) for dex in all_dex_names])

        positions: list[Position] = []
        for dex, data in results:
            if data is None:
                continue
            for p in (data or {}).get("assetPositions", []):
                pos = p.get("position", p)
                positions.append(
                    self._parse_position(pos, dex_prefix=dex if dex else None)
                )
        return positions

    def _parse_position(
        self, pos: dict, *, dex_prefix: str | None = None
    ) -> Position:
        coin = pos.get("coin", "")
        if dex_prefix and ":" not in coin:
            coin = f"{dex_prefix}:{coin}"
        szi = Decimal(str(pos.get("szi", "0")))
        side = OrderSide.BUY if szi >= 0 else OrderSide.SELL
        return Position(
            market=self._symbol_for_coin(coin),
            side=side,
            size=abs(szi),
            entry_price=self._as_decimal(pos.get("entryPx")),
            mark_price=self._as_decimal(pos.get("markPx")),
            liquidation_price=self._as_decimal(pos.get("liquidationPx")),
            unrealized_pnl=self._as_decimal(pos.get("unrealizedPnl")),
            raw=pos,
        )

    async def get_open_orders(self, market: str | None = None) -> list[Order]:
        user = self._vault_address or self._wallet
        # Determine which dex(es) to query
        dex_param = ""
        if market is not None:
            coin = self._resolve_coin(market)
            dex_param = self._coin_to_dex.get(coin, "")
        payload: dict[str, Any] = {"type": "openOrders", "user": user}
        if dex_param:
            payload["dex"] = dex_param

        data = await self._post_info(payload)
        orders: list[Order] = []
        for o in data if isinstance(data, list) else []:
            order = self._parse_order(o, dex_prefix=dex_param)
            if market is None or order.market == market:
                orders.append(order)

        # For market=None, also fetch from all known DEXes
        if market is None and self._dex_names:
            for dex_name in self._dex_names:
                dex_data = await self._post_info(
                    {"type": "openOrders", "user": user, "dex": dex_name}
                )
                for o in dex_data if isinstance(dex_data, list) else []:
                    order = self._parse_order(o, dex_prefix=dex_name)
                    orders.append(order)

        return orders

    async def get_order_history(
        self, market: str | None = None, status: str | None = None
    ) -> list[Order]:
        user = self._vault_address or self._wallet
        dex_param = ""
        if market is not None:
            coin = self._resolve_coin(market)
            dex_param = self._coin_to_dex.get(coin, "")

        wanted_status = (status or "").strip().lower()
        if wanted_status == "all":
            wanted_status = ""

        def _parse_historical_entry(
            entry: dict[str, Any], *, dex_scope: str | None
        ) -> Order | None:
            if not isinstance(entry, dict):
                return None
            payload = entry
            if isinstance(entry.get("order"), dict):
                payload = {**entry["order"]}
                if "status" not in payload and entry.get("status") is not None:
                    payload["status"] = entry.get("status")
                if "orderStatus" not in payload and entry.get("status") is not None:
                    payload["orderStatus"] = entry.get("status")
                if "timestamp" not in payload and entry.get("statusTimestamp") is not None:
                    payload["timestamp"] = entry.get("statusTimestamp")
            order = self._parse_order(payload, dex_prefix=dex_scope)
            if wanted_status and order.status.value != wanted_status:
                return None
            return order

        payload: dict[str, Any] = {"type": "historicalOrders", "user": user}
        if dex_param:
            payload["dex"] = dex_param
        data = await self._post_info(payload)
        orders: list[Order] = []
        for entry in data if isinstance(data, list) else []:
            order = _parse_historical_entry(entry, dex_scope=dex_param or None)
            if order is None:
                continue
            if market is None or order.market == market:
                orders.append(order)

        if market is None and self._dex_names:
            for dex_name in self._dex_names:
                dex_data = await self._post_info(
                    {"type": "historicalOrders", "user": user, "dex": dex_name}
                )
                for entry in dex_data if isinstance(dex_data, list) else []:
                    order = _parse_historical_entry(entry, dex_scope=dex_name)
                    if order is None:
                        continue
                    orders.append(order)

        deduped: dict[tuple[str, str, str], Order] = {}
        for order in orders:
            key = (
                order.id,
                order.market,
                order.status.value,
            )
            existing = deduped.get(key)
            if existing is None or (
                order.created_at is not None
                and (
                    existing.created_at is None
                    or order.created_at > existing.created_at
                )
            ):
                deduped[key] = order
        return list(deduped.values())

    async def get_fills(
        self, market: str | None = None, since: str | None = None
    ) -> list[OrderFill]:
        user = self._vault_address or self._wallet

        if since is not None:
            try:
                from datetime import datetime, timezone
                dt = datetime.fromisoformat(since.replace("Z", "+00:00"))
                start_ms = int(dt.timestamp() * 1000)
            except (ValueError, AttributeError):
                start_ms = None

            if start_ms is not None:
                payload: dict[str, Any] = {
                    "type": "userFillsByTime",
                    "user": user,
                    "startTime": start_ms,
                }
            else:
                payload = {"type": "userFills", "user": user}
        else:
            payload = {"type": "userFills", "user": user}

        data = await self._post_info(payload)
        fills: list[OrderFill] = []
        for f in data if isinstance(data, list) else []:
            fill = self._parse_fill(f)
            if market is not None and fill.market != market:
                continue
            fills.append(fill)
        return fills

    def _coin_with_scope_hint(self, coin: str, *, dex_scope: str | None) -> str:
        """Best-effort normalization when WS/REST payload omits HIP-3 dex prefix."""
        if not coin:
            return ""
        if ":" in coin:
            return self._normalize_market_key(coin)
        scope = str(dex_scope or "").strip().lower()
        if scope in {"", "base"}:
            return coin
        return f"{scope}:{coin}"

    def _parse_order(self, o: dict, *, dex_prefix: str | None = None) -> Order:
        coin = self._coin_with_scope_hint(o.get("coin", ""), dex_scope=dex_prefix)
        status_str = o.get("orderStatus", o.get("status", "open"))
        side_str = o.get("side", "B")
        return Order(
            id=str(o.get("oid", "")),
            client_order_id=o.get("cloid"),
            market=self._symbol_for_coin(coin),
            side=OrderSide.BUY if side_str in ("B", "buy", "Buy") else OrderSide.SELL,
            order_type=OrderType.LIMIT,
            status=_ORDER_STATUS_MAP.get(status_str, OrderStatus.OPEN),
            price=self._as_decimal(o.get("limitPx")),
            size=self._as_decimal(o.get("sz")),
            filled_size=self._as_decimal(o.get("filledSz", "0")),
            time_in_force=None,
            created_at=self._parse_ws_timestamp(o.get("timestamp")),
            raw=o,
        )

    def _parse_fill(self, f: dict) -> OrderFill:
        coin = f.get("coin", "")
        side_str = f.get("side", "B")
        return OrderFill(
            id=str(f.get("tid", "")),
            order_id=str(f.get("oid", "")),
            market=self._symbol_for_coin(coin),
            side=OrderSide.BUY if side_str in ("B", "buy", "Buy") else OrderSide.SELL,
            price=Decimal(str(f.get("px", "0"))),
            size=Decimal(str(f.get("sz", "0"))),
            fee_paid=self._as_decimal(f.get("fee")),
            fee_asset=f.get("feeToken") or self._collateral_for_coin(coin),
            timestamp=self._parse_ws_timestamp(f.get("time")),
            raw=f,
        )

    # ------------------------------------------------------------------
    # Order management
    # ------------------------------------------------------------------

    async def place_order(self, order: OrderRequest) -> Order:
        coin = self._resolve_coin(order.market)
        asset_id = self._coin_to_asset.get(coin)
        if asset_id is None:
            # Refresh market cache and retry
            await self._load_markets()
            asset_id = self._coin_to_asset.get(coin)
            if asset_id is None:
                raise ExchangeError(f"Unknown market: {order.market}")

        normalized_market = self._normalize_market_key(order.market)
        market_info = (
            self._market_by_symbol.get(normalized_market)
            or self._alias_to_market.get(normalized_market)
        )
        is_buy = order.side == OrderSide.BUY
        reduce_only = order.reduce_only

        # Determine TIF
        if order.order_type == OrderType.POST_ONLY:
            tif_obj: dict = {"limit": {"tif": "Alo"}}
        elif order.order_type == OrderType.MARKET:
            tif_obj = {"limit": {"tif": "Ioc"}}
        elif order.time_in_force == TimeInForce.IOC:
            tif_obj = {"limit": {"tif": "Ioc"}}
        elif order.time_in_force == TimeInForce.FOK:
            tif_obj = {"limit": {"tif": "FrontendMarket"}}
        else:
            tif_obj = {"limit": {"tif": "Gtc"}}

        # Determine price
        if order.order_type == OrderType.MARKET:
            # Use mid-price with slippage for market orders
            ticker = await self.get_ticker(order.market)
            mid = ticker.last_price
            if mid <= 0:
                raise OrderRejected("Cannot place market order: no price data.")
            if is_buy:
                price = float(mid * (1 + _MARKET_IOC_SLIPPAGE))
            else:
                price = float(mid * (1 - _MARKET_IOC_SLIPPAGE))
        else:
            if order.price is None:
                raise OrderRejected("Price is required for limit orders.")
            price = float(order.price)

        # Apply size/price rules
        size = order.size
        if size is None:
            raise OrderRejected("Size is required.")
        if market_info is not None:
            size = self._apply_size_rules(
                size=size,
                min_size=market_info.min_order_size,
                step=market_info.order_size_step,
                precision=market_info.asset_precision,
            )
            if order.order_type != OrderType.MARKET:
                adj_price = self._apply_price_rules(
                    price=Decimal(str(price)),
                    tick_size=market_info.tick_size,
                    side=order.side,
                )
                price = float(adj_price)

        # Quantize price to 5 significant figures
        price = float(_quantize_price(Decimal(str(price))))

        # Build cloid
        cloid = None
        if order.client_order_id:
            cloid = _cloid_from_client_id(order.client_order_id)

        order_spec = {
            "asset": asset_id,
            "isBuy": is_buy,
            "limitPx": price,
            "sz": float(size),
            "reduceOnly": reduce_only,
            "orderType": tif_obj,
        }
        if cloid:
            order_spec["cloid"] = cloid

        action = {
            "type": "order",
            "orders": [_order_spec_to_order_wire(order_spec)],
            "grouping": "na",
        }

        result = await self._post_exchange(action)
        return self._parse_order_response(result, order, coin)

    def _parse_order_response(
        self, result: Any, req: OrderRequest, coin: str
    ) -> Order:
        """Parse the response from an order placement."""
        status = OrderStatus.SUBMITTED
        order_id = ""
        if isinstance(result, dict):
            resp_status = result.get("status", "")
            if resp_status == "ok":
                statuses = result.get("response", {}).get("data", {}).get("statuses", [])
                if statuses:
                    s = statuses[0]
                    if "resting" in s:
                        status = OrderStatus.OPEN
                        order_id = str(s["resting"].get("oid", ""))
                    elif "filled" in s:
                        status = OrderStatus.FILLED
                        order_id = str(s["filled"].get("oid", ""))
                    elif "error" in s:
                        raise OrderRejected(s["error"])
            elif resp_status == "err":
                raise OrderRejected(result.get("response", str(result)))
        return Order(
            id=order_id,
            client_order_id=req.client_order_id,
            market=self._symbol_for_coin(coin),
            side=req.side,
            order_type=req.order_type,
            status=status,
            price=req.price,
            size=req.size,
            filled_size=Decimal(0),
            time_in_force=req.time_in_force,
            created_at=datetime.now(timezone.utc),
            raw=result if isinstance(result, dict) else {"raw": result},
        )

    async def cancel_order(self, order_id: str, *, market: str | None = None) -> None:
        if market is not None:
            coin = self._resolve_coin(market)
            asset_id = self._coin_to_asset.get(coin, 0)
        else:
            # Fallback: locate market from open orders (1 extra REST call)
            orders = await self.get_open_orders()
            asset_id = 0
            for o in orders:
                if o.id == order_id:
                    coin = self._resolve_coin(o.market)
                    asset_id = self._coin_to_asset.get(coin, 0)
                    break
        action: dict[str, Any] = {
            "type": "cancel",
            "cancels": [{"a": asset_id, "o": int(order_id)}],
        }
        result = await self._post_exchange(action)
        logger.warning("cancel_order(%s) response: %s", order_id, result)

    async def cancel_all(self, market: str | None = None) -> None:
        orders = await self.get_open_orders(market)
        if not orders:
            return
        cancels: list[dict] = []
        for o in orders:
            coin = self._resolve_coin(o.market)
            asset_id = self._coin_to_asset.get(coin, 0)
            cancels.append({"a": asset_id, "o": int(o.id)})
        action: dict[str, Any] = {"type": "cancel", "cancels": cancels}
        result = await self._post_exchange(action)
        logger.warning("cancel_all(%s) %d orders, response: %s", market, len(cancels), result)

    async def amend_order(self, order_id: str, changes: OrderAmend) -> Order:
        # Find original order to get coin and current values
        orders = await self.get_open_orders()
        target = None
        for o in orders:
            if o.id == order_id:
                target = o
                break
        if target is None:
            raise ExchangeError(f"Order {order_id} not found for amendment.")

        coin = self._resolve_coin(target.market)
        asset_id = self._coin_to_asset.get(coin, 0)
        new_price = float(changes.price) if changes.price is not None else float(target.price or 0)
        new_size = float(changes.size) if changes.size is not None else float(target.size or 0)
        is_buy = target.side == OrderSide.BUY

        order_spec = {
            "asset": asset_id,
            "isBuy": is_buy,
            "limitPx": new_price,
            "sz": new_size,
            "reduceOnly": False,
            "orderType": {"limit": {"tif": "Gtc"}},
        }
        modify_wire = {
            "oid": int(order_id),
            "order": _order_spec_to_order_wire(order_spec),
        }
        action: dict[str, Any] = {
            "type": "batchModify",
            "modifies": [modify_wire],
        }
        result = await self._post_exchange(action)

        return Order(
            id=order_id,
            client_order_id=target.client_order_id,
            market=target.market,
            side=target.side,
            order_type=target.order_type,
            status=OrderStatus.OPEN,
            price=changes.price or target.price,
            size=changes.size or target.size,
            filled_size=target.filled_size,
            time_in_force=target.time_in_force,
            created_at=target.created_at,
            updated_at=datetime.now(timezone.utc),
            raw=result if isinstance(result, dict) else {"raw": result},
        )

    async def batch_place(self, orders: list[OrderRequest]) -> list[Order]:
        if not orders:
            return []
        # Build all order wires
        order_wires = []
        coins = []
        for req in orders:
            coin = self._resolve_coin(req.market)
            coins.append(coin)
            asset_id = self._coin_to_asset.get(coin)
            if asset_id is None:
                await self._load_markets()
                asset_id = self._coin_to_asset.get(coin)
                if asset_id is None:
                    raise ExchangeError(f"Unknown market: {req.market}")

            normalized_market = self._normalize_market_key(req.market)
            market_info = (
                self._market_by_symbol.get(normalized_market)
                or self._alias_to_market.get(normalized_market)
            )
            is_buy = req.side == OrderSide.BUY

            if req.order_type == OrderType.POST_ONLY:
                tif_obj: dict = {"limit": {"tif": "Alo"}}
            elif req.order_type == OrderType.MARKET:
                tif_obj = {"limit": {"tif": "Ioc"}}
            elif req.time_in_force == TimeInForce.IOC:
                tif_obj = {"limit": {"tif": "Ioc"}}
            elif req.time_in_force == TimeInForce.FOK:
                tif_obj = {"limit": {"tif": "FrontendMarket"}}
            else:
                tif_obj = {"limit": {"tif": "Gtc"}}

            if req.order_type == OrderType.MARKET:
                ticker = await self.get_ticker(req.market)
                mid = ticker.last_price
                if mid <= 0:
                    raise OrderRejected("Cannot place market order: no price data.")
                if is_buy:
                    price = float(mid * (1 + _MARKET_IOC_SLIPPAGE))
                else:
                    price = float(mid * (1 - _MARKET_IOC_SLIPPAGE))
            else:
                if req.price is None:
                    raise OrderRejected("Price is required for limit orders.")
                price = float(req.price)

            size = req.size
            if size is None:
                raise OrderRejected("Size is required.")
            if market_info is not None:
                size = self._apply_size_rules(
                    size=size,
                    min_size=market_info.min_order_size,
                    step=market_info.order_size_step,
                    precision=market_info.asset_precision,
                )
                if req.order_type != OrderType.MARKET:
                    adj_price = self._apply_price_rules(
                        price=Decimal(str(price)),
                        tick_size=market_info.tick_size,
                        side=req.side,
                    )
                    price = float(adj_price)

            # Quantize price to 5 significant figures
            price = float(_quantize_price(Decimal(str(price))))

            size = float(size)
            cloid = None
            if req.client_order_id:
                cloid = _cloid_from_client_id(req.client_order_id)

            spec = {
                "asset": asset_id,
                "isBuy": is_buy,
                "limitPx": price,
                "sz": size,
                "reduceOnly": req.reduce_only,
                "orderType": tif_obj,
            }
            if cloid:
                spec["cloid"] = cloid
            order_wires.append(_order_spec_to_order_wire(spec))

        action: dict[str, Any] = {
            "type": "order",
            "orders": order_wires,
            "grouping": "na",
        }
        result = await self._post_exchange(action)

        placed: list[Order] = []
        statuses = []
        if isinstance(result, dict) and result.get("status") == "ok":
            statuses = (
                result.get("response", {}).get("data", {}).get("statuses", [])
            )
        for i, req in enumerate(orders):
            status = OrderStatus.SUBMITTED
            oid = ""
            if i < len(statuses):
                s = statuses[i]
                if "resting" in s:
                    status = OrderStatus.OPEN
                    oid = str(s["resting"].get("oid", ""))
                elif "filled" in s:
                    status = OrderStatus.FILLED
                    oid = str(s["filled"].get("oid", ""))
                elif "error" in s:
                    status = OrderStatus.REJECTED
            placed.append(
                Order(
                    id=oid,
                    client_order_id=req.client_order_id,
                    market=req.market,
                    side=req.side,
                    order_type=req.order_type,
                    status=status,
                    price=req.price,
                    size=req.size,
                    filled_size=Decimal(0),
                    time_in_force=req.time_in_force,
                    created_at=datetime.now(timezone.utc),
                    raw=statuses[i] if i < len(statuses) else None,
                )
            )
        return placed

    async def batch_cancel(self, order_ids: list[str]) -> None:
        if not order_ids:
            return
        orders = await self.get_open_orders()
        oid_set = set(order_ids)
        cancels: list[dict] = []
        for o in orders:
            if o.id in oid_set:
                coin = self._resolve_coin(o.market)
                asset_id = self._coin_to_asset.get(coin, 0)
                cancels.append({"a": asset_id, "o": int(o.id)})
        if not cancels:
            return
        action: dict[str, Any] = {"type": "cancel", "cancels": cancels}
        result = await self._post_exchange(action)
        logger.warning("batch_cancel(%s) %d orders, response: %s", order_ids, len(cancels), result)

    # ------------------------------------------------------------------
    # Fees & rate limits
    # ------------------------------------------------------------------

    async def get_fees(self, market: str) -> FeeSchedule:
        return FeeSchedule(
            maker_fee_bps=_DEFAULT_MAKER_FEE_BPS,
            taker_fee_bps=_DEFAULT_TAKER_FEE_BPS,
        )

    async def get_rate_limits(self) -> list[RateLimit]:
        return [RateLimit(limit=_RATE_LIMIT_PER_MINUTE, remaining=None)]

    async def estimate_activity_points(self, order_or_fill: Order | OrderFill) -> int:
        return 0

    # ------------------------------------------------------------------
    # WebSocket subscriptions
    # ------------------------------------------------------------------

    async def subscribe_orderbook(
        self, market: str, depth: int = 20
    ) -> AsyncIterator[OrderBook]:
        coin = self._resolve_coin(market)
        while True:
            try:
                async with websockets.asyncio.client.connect(self._ws_url) as ws:
                    sub_msg = json.dumps({
                        "method": "subscribe",
                        "subscription": {"type": "l2Book", "coin": coin},
                    })
                    await ws.send(sub_msg)

                    bids: dict[float, float] = {}
                    asks: dict[float, float] = {}
                    update_event = asyncio.Event()
                    reader_error: BaseException | None = None

                    async def _reader() -> None:
                        nonlocal reader_error
                        try:
                            async for raw in ws:
                                msg = json.loads(raw)
                                channel = msg.get("channel")
                                data = msg.get("data")
                                if channel != "l2Book" or data is None:
                                    continue
                                levels = data.get("levels", [[], []])
                                raw_bids = levels[0] if len(levels) > 0 else []
                                raw_asks = levels[1] if len(levels) > 1 else []
                                bids.clear()
                                asks.clear()
                                for b in raw_bids:
                                    px = float(b["px"])
                                    sz = float(b["sz"])
                                    if sz > 0:
                                        bids[px] = sz
                                for a in raw_asks:
                                    px = float(a["px"])
                                    sz = float(a["sz"])
                                    if sz > 0:
                                        asks[px] = sz
                                update_event.set()
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:
                            reader_error = exc
                            update_event.set()

                    reader_task = asyncio.create_task(_reader())
                    ping_task = asyncio.create_task(self._ws_keepalive(ws))
                    try:
                        while True:
                            await update_event.wait()
                            update_event.clear()
                            if reader_error is not None:
                                raise reader_error
                            sorted_bids = sorted(
                                bids.items(), key=lambda x: x[0], reverse=True
                            )[:depth]
                            sorted_asks = sorted(
                                asks.items(), key=lambda x: x[0]
                            )[:depth]
                            yield OrderBook(
                                market=market,
                                bids=[
                                    OrderBookLevel(
                                        price=Decimal(str(px)),
                                        size=Decimal(str(sz)),
                                    )
                                    for px, sz in sorted_bids
                                ],
                                asks=[
                                    OrderBookLevel(
                                        price=Decimal(str(px)),
                                        size=Decimal(str(sz)),
                                    )
                                    for px, sz in sorted_asks
                                ],
                                timestamp=datetime.now(timezone.utc),
                            )
                    finally:
                        ping_task.cancel()
                        reader_task.cancel()
                        for t in (ping_task, reader_task):
                            try:
                                await t
                            except asyncio.CancelledError:
                                pass
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning(
                    "Orderbook WS disconnected for %s, reconnecting...", market
                )
                await asyncio.sleep(1)

    async def subscribe_tickers(
        self, markets: Iterable[str]
    ) -> AsyncIterator[Ticker]:
        market_list = list(markets)
        if not market_list:
            return
        async for book in self.subscribe_orderbook(market_list[0]):
            best_bid = book.bids[0] if book.bids else None
            best_ask = book.asks[0] if book.asks else None
            if best_bid is None and best_ask is None:
                continue
            yield Ticker(
                market=book.market,
                last_price=(best_bid.price if best_bid else best_ask.price),  # type: ignore[union-attr]
                bid=best_bid.price if best_bid else None,
                ask=best_ask.price if best_ask else None,
                timestamp=book.timestamp,
            )

    async def subscribe_trades(self, market: str) -> AsyncIterator[Trade]:
        coin = self._resolve_coin(market)
        while True:
            try:
                async with websockets.asyncio.client.connect(self._ws_url) as ws:
                    sub_msg = json.dumps({
                        "method": "subscribe",
                        "subscription": {"type": "trades", "coin": coin},
                    })
                    await ws.send(sub_msg)
                    ping_task = asyncio.create_task(self._ws_keepalive(ws))
                    try:
                        async for raw in ws:
                            msg = json.loads(raw)
                            channel = msg.get("channel")
                            data = msg.get("data")
                            if channel != "trades" or data is None:
                                continue
                            trades_list = data if isinstance(data, list) else [data]
                            for t in trades_list:
                                yield Trade(
                                    id=str(t.get("tid", "")),
                                    market=market,
                                    price=Decimal(str(t["px"])),
                                    size=Decimal(str(t["sz"])),
                                    side=(
                                        OrderSide.BUY
                                        if t.get("side") == "B"
                                        else OrderSide.SELL
                                    ),
                                    timestamp=self._parse_ws_timestamp(t.get("time")),
                                    raw=t,
                                )
                    finally:
                        ping_task.cancel()
                        try:
                            await ping_task
                        except asyncio.CancelledError:
                            pass
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning(
                    "Trades WS disconnected for %s, reconnecting...", market
                )
                await asyncio.sleep(1)

    async def subscribe_orders(
        self, market: str | None = None
    ) -> AsyncIterator[Order]:
        user = self._vault_address or self._wallet
        while True:
            try:
                async with websockets.asyncio.client.connect(self._ws_url) as ws:
                    sub_msg = json.dumps({
                        "method": "subscribe",
                        "subscription": {
                            "type": "orderUpdates",
                            "user": user,
                        },
                    })
                    await ws.send(sub_msg)
                    ping_task = asyncio.create_task(self._ws_keepalive(ws))
                    try:
                        async for raw in ws:
                            msg = json.loads(raw)
                            channel = msg.get("channel")
                            data = msg.get("data")
                            if channel != "orderUpdates" or data is None:
                                continue
                            updates = data if isinstance(data, list) else [data]
                            for upd in updates:
                                order = self._parse_ws_order(upd)
                                if market is not None and order.market != market:
                                    continue
                                yield order
                    finally:
                        ping_task.cancel()
                        try:
                            await ping_task
                        except asyncio.CancelledError:
                            pass
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("Order updates WS disconnected, reconnecting...")
                await asyncio.sleep(1)

    async def subscribe_account(
        self, market: str | None = None
    ) -> AsyncIterator[AccountStreamUpdate]:
        user = self._vault_address or self._wallet
        # Ensure DEX names are loaded (shared cache — 0 REST calls if already cached)
        await self._load_markets()

        while True:
            try:
                async with websockets.asyncio.client.connect(self._ws_url) as ws:
                    subs = [
                        {"type": "userFills",         "user": user},
                        {"type": "orderUpdates",       "user": user},
                        {"type": "clearinghouseState", "user": user, "dex": ""},
                        {"type": "openOrders",         "user": user, "dex": ""},
                    ]
                    for dex_name in self._dex_names:
                        subs.append({"type": "clearinghouseState", "user": user, "dex": dex_name})
                        subs.append({"type": "openOrders",         "user": user, "dex": dex_name})

                    for sub in subs:
                        await ws.send(json.dumps({"method": "subscribe", "subscription": sub}))

                    keepalive = asyncio.create_task(self._ws_keepalive(ws))
                    try:
                        async for raw in ws:
                            msg = json.loads(raw)
                            channel = msg.get("channel")
                            if channel in ("pong", "subscriptionResponse"):
                                continue
                            data = msg.get("data")
                            if data is None:
                                continue
                            update = self._parse_account_ws_msg(
                                channel,
                                data,
                                market,
                                subscription=msg.get("subscription"),
                            )
                            if update is not None:
                                yield update
                    finally:
                        keepalive.cancel()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("subscribe_account error: %s — reconnecting in 5s", exc)
                await asyncio.sleep(5)

    def _parse_account_ws_msg(
        self,
        channel: str,
        data: Any,
        market_filter: str | None,
        *,
        subscription: Any | None = None,
    ) -> AccountStreamUpdate | None:
        """Parse a WS account message into AccountStreamUpdate."""

        if channel == "userFills":
            # WsUserFills: { isSnapshot, user, fills: WsFill[] }
            is_snap = bool(data.get("isSnapshot", False))
            raw_fills = data.get("fills", [])
            fills = [self._parse_fill(f) for f in raw_fills]
            if market_filter:
                fills = [f for f in fills if f.market == market_filter]
            if not fills:
                return None
            return AccountStreamUpdate(
                fills=fills,
                is_snapshot=is_snap,
                snapshot_kind="fills" if is_snap else None,
            )

        if channel == "orderUpdates":
            # WsOrder[]: [{order: WsBasicOrder, status, statusTimestamp}]
            raw_list = data if isinstance(data, list) else [data]
            orders = [self._parse_ws_order(u) for u in raw_list]
            if market_filter:
                orders = [o for o in orders if o.market == market_filter]
            if not orders:
                return None
            return AccountStreamUpdate(orders=orders)

        if channel == "openOrders":
            # OpenOrders: { dex, user, orders: Order[] }
            snapshot_scope = None
            if isinstance(data, dict) and "dex" in data:
                dex_val = data.get("dex")
                if isinstance(dex_val, str):
                    snapshot_scope = dex_val
                elif dex_val is None:
                    snapshot_scope = ""
                else:
                    snapshot_scope = str(dex_val)
            elif isinstance(subscription, dict) and "dex" in subscription:
                dex_val = subscription.get("dex")
                if isinstance(dex_val, str):
                    snapshot_scope = dex_val
                elif dex_val is None:
                    snapshot_scope = ""
                else:
                    snapshot_scope = str(dex_val)

            raw_orders = data.get("orders", [])
            orders = [
                self._parse_order(o, dex_prefix=snapshot_scope) for o in raw_orders
            ]
            if market_filter:
                orders = [o for o in orders if o.market == market_filter]
            # openOrders is always a full snapshot of current open orders
            return AccountStreamUpdate(
                orders=orders,
                is_snapshot=True,
                snapshot_kind="orders",
                snapshot_scope=snapshot_scope,
            )

        if channel == "clearinghouseState":
            # ClearinghouseState: { assetPositions, marginSummary, ... }
            # The HL WS interface has no "dex" field in the response body — the
            # dex context lives only in the subscription message.  When HIP-3
            # DEXes are active we therefore cannot tell from the data alone which
            # DEX a clearinghouseState update belongs to.  HIP-3 coins may
            # already carry their full "dexname:COIN" name inside the response
            # (same as the REST API); if not, positions from HIP-3 DEXes will
            # have wrong symbols and need a follow-up fix once tested.
            # dex_prefix=None means _parse_position uses the raw coin name as-is.
            dex_scope: str | None = None
            if isinstance(data, dict) and "dex" in data:
                dex_val = data.get("dex")
                if isinstance(dex_val, str):
                    dex_scope = dex_val
                elif dex_val is None:
                    dex_scope = ""
                else:
                    dex_scope = str(dex_val)
            elif isinstance(subscription, dict) and "dex" in subscription:
                dex_val = subscription.get("dex")
                if isinstance(dex_val, str):
                    dex_scope = dex_val
                elif dex_val is None:
                    dex_scope = ""
                else:
                    dex_scope = str(dex_val)

            raw_positions = data.get("assetPositions", [])
            if not raw_positions:
                return None
            if self._dex_names:
                logger.debug(
                    "clearinghouseState received: keys=%s coins=%s",
                    list(data.keys()),
                    [p.get("position", p).get("coin") for p in raw_positions[:5]],
                )
            positions = []
            for p in raw_positions:
                pos = p.get("position", p)
                positions.append(
                    self._parse_position(
                        pos,
                        dex_prefix=(
                            None
                            if dex_scope is None
                            or str(dex_scope).strip().lower() in {"", "base"}
                            else str(dex_scope).strip().lower()
                        ),
                    )
                )
            if market_filter:
                positions = [p for p in positions if p.market == market_filter]
            if not positions:
                return None
            return AccountStreamUpdate(
                positions=positions,
                is_snapshot=True,
                snapshot_kind="positions",
                snapshot_scope=dex_scope,
            )

        return None

    def _parse_ws_order(self, raw: dict, *, dex_prefix: str | None = None) -> Order:
        """Parse orderUpdates WsOrder format: {order: WsBasicOrder, status, statusTimestamp}."""
        basic = raw.get("order", raw)
        coin = self._coin_with_scope_hint(basic.get("coin", ""), dex_scope=dex_prefix)
        side_str = basic.get("side", "B")
        status_str = raw.get("status", "open")
        return Order(
            id=str(basic.get("oid", "")),
            client_order_id=basic.get("cloid"),
            market=self._symbol_for_coin(coin),
            side=OrderSide.BUY if side_str in ("B", "buy", "Buy") else OrderSide.SELL,
            order_type=OrderType.LIMIT,
            status=_ORDER_STATUS_MAP.get(status_str, OrderStatus.OPEN),
            price=self._as_decimal(basic.get("limitPx")),
            size=self._as_decimal(basic.get("sz")),
            filled_size=Decimal(0),
            created_at=self._parse_ws_timestamp(basic.get("timestamp")),
            updated_at=self._parse_ws_timestamp(raw.get("statusTimestamp")),
            raw=raw,
        )

    # ------------------------------------------------------------------
    # Static helpers (reused patterns from extended.py)
    # ------------------------------------------------------------------

    @staticmethod
    async def _ws_keepalive(ws: websockets.asyncio.client.ClientConnection) -> None:
        """Send periodic ping messages to keep the WebSocket alive."""
        try:
            while True:
                await asyncio.sleep(30)
                await ws.send(json.dumps({"method": "ping"}))
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    @staticmethod
    def _as_decimal(value: Any) -> Decimal | None:
        if value is None:
            return None
        try:
            return Decimal(str(value))
        except Exception:
            return None

    @classmethod
    def _open_interest_notional(cls, ctx: dict[str, Any]) -> Decimal | None:
        open_interest = cls._as_decimal(ctx.get("openInterest"))
        if open_interest is None:
            return None
        # Prefer current tradable price fields; fall back to previous day price.
        price = (
            cls._as_decimal(ctx.get("midPx"))
            or cls._as_decimal(ctx.get("markPx"))
            or cls._as_decimal(ctx.get("oraclePx"))
            or cls._as_decimal(ctx.get("prevDayPx"))
        )
        if price is None or price <= 0:
            return open_interest
        return open_interest * price

    @staticmethod
    def _round_down(value: Decimal, step: Decimal | None) -> Decimal:
        if step is None or step == 0:
            return value
        return (value / step).to_integral_value(rounding=ROUND_DOWN) * step

    @staticmethod
    def _round_by_side(
        value: Decimal,
        step: Decimal | None,
        *,
        side: OrderSide,
    ) -> Decimal:
        if step is None or step <= 0:
            return value
        rounding = ROUND_UP if side == OrderSide.BUY else ROUND_DOWN
        return (value / step).to_integral_value(rounding=rounding) * step

    @classmethod
    def _apply_size_rules(
        cls,
        *,
        size: Decimal,
        min_size: Decimal | None,
        step: Decimal | None,
        precision: int | None,
    ) -> Decimal:
        adjusted = cls._round_down(size, step)
        if precision is not None:
            quant = Decimal(1) / (Decimal(10) ** precision)
            adjusted = adjusted.quantize(quant, rounding=ROUND_DOWN)
        if min_size is not None and adjusted < min_size:
            raise ValueError("Order size below market minimum")
        if adjusted <= 0:
            raise ValueError("Order size is too small")
        return adjusted

    @classmethod
    def _apply_price_rules(
        cls,
        *,
        price: Decimal,
        tick_size: Decimal | None,
        side: OrderSide,
    ) -> Decimal:
        adjusted = cls._round_by_side(price, tick_size, side=side)
        if adjusted <= 0:
            raise ValueError("Order price is too small")
        return adjusted

    @staticmethod
    def _parse_ws_timestamp(ts: Any) -> datetime | None:
        if ts is None:
            return None
        try:
            if isinstance(ts, (int, float)):
                return datetime.fromtimestamp(ts / 1000, tz=timezone.utc)
            return datetime.fromtimestamp(float(ts) / 1000, tz=timezone.utc)
        except Exception:
            return None
