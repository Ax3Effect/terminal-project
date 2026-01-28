from __future__ import annotations

import argparse
import asyncio
import json
import time
import uuid

import websockets


def _build_public_url(api_base: str, token: str) -> str:
    base = api_base.rstrip("/")
    if base.startswith("http"):
        base = base.replace("http", "ws", 1)
    return f"{base}/api/v1/ws/trading?token={token}"


def _build_internal_url(api_base: str) -> str:
    base = api_base.rstrip("/")
    if base.startswith("http"):
        base = base.replace("http", "ws", 1)
    return f"{base}/api/v1/internal/trading-stream"


async def _send_events(
    internal_url: str,
    credential_id: str,
    *,
    count: int,
    gap_at: int | None,
    send_seq: bool,
    delay: float,
) -> None:
    async with websockets.connect(internal_url) as ws:
        snapshot = {
            "type": "snapshot",
            "credential_id": credential_id,
            "orders": [],
            "positions": [],
        }
        if send_seq:
            snapshot["seq"] = 1
        await ws.send(json.dumps(snapshot))
        next_seq = 2
        for idx in range(count):
            seq = next_seq
            if gap_at is not None and idx == gap_at:
                seq += 1
                next_seq = seq + 1
            else:
                next_seq += 1
            event = {
                "type": "order.upsert",
                "credential_id": credential_id,
                "order": {
                    "id": f"order-{idx}",
                    "market": "BTC-USD",
                    "side": "buy",
                    "price": 100 + idx,
                    "size": 0.1,
                },
            }
            if send_seq:
                event["seq"] = seq
            await ws.send(json.dumps(event))
            await asyncio.sleep(delay)


async def _listen_public(public_url: str, credential_id: str) -> None:
    last_seq: int | None = None
    async with websockets.connect(public_url) as ws:
        await ws.send(
            json.dumps({"type": "subscribe", "credential_id": credential_id})
        )
        async for message in ws:
            payload = json.loads(message)
            seq = payload.get("seq")
            if isinstance(seq, int):
                if last_seq is not None and seq != last_seq + 1:
                    print(
                        f"[gap] expected {last_seq + 1}, got {seq} ({payload.get('type')})"
                    )
                last_seq = seq
            print(json.dumps(payload))


async def main() -> None:
    parser = argparse.ArgumentParser(description="Trading stream simulator")
    parser.add_argument("--api-base", default="http://localhost:8000")
    parser.add_argument("--credential-id", default=str(uuid.uuid4()))
    parser.add_argument("--count", type=int, default=5)
    parser.add_argument("--gap-at", type=int, default=None)
    parser.add_argument("--delay", type=float, default=0.5)
    parser.add_argument("--send-seq", action="store_true")
    parser.add_argument("--token", default=None, help="Token for public ws listener")
    args = parser.parse_args()

    internal_url = _build_internal_url(args.api_base)
    public_url = _build_public_url(args.api_base, args.token) if args.token else None

    print(f"credential_id={args.credential_id}")
    print(f"internal_url={internal_url}")
    if public_url:
        print(f"public_url={public_url}")

    tasks = [
        _send_events(
            internal_url,
            args.credential_id,
            count=args.count,
            gap_at=args.gap_at,
            send_seq=args.send_seq,
            delay=args.delay,
        )
    ]
    if public_url:
        tasks.append(_listen_public(public_url, args.credential_id))

    await asyncio.gather(*tasks)


if __name__ == "__main__":
    asyncio.run(main())
