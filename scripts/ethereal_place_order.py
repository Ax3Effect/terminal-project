#!/usr/bin/env python3
"""Place a simple Ethereal order using the ethereal SDK.
"""

import asyncio
import json
from uuid import UUID

from ethereal import AsyncRESTClient
from eth_account import Account


async def main() -> None:
    network = "mainnet"
    rpc_url = "https://rpc.ethereal.trade/"

    # From wallet-data in local storage
    signer_key = ""
    sender = ""
    subaccount_id: UUID | None = None

    # From browser order example
    onchain_id = 1
    order_type = "MARKET"
    side = 0
    quantity = "0.00008"
    price = None
    time_in_force = None
    post_only = False
    reduce_only = False

    client = await AsyncRESTClient.create(
        {
            "network": network,
            "verbose": True,
            "chain_config": {
                "rpc_url": rpc_url,
                "private_key": signer_key,
            },
        }
    )

    try:
        print(f"Base URL: {client.base_url}")
        if client.rpc_config:
            print(
                "RPC domain:",
                json.dumps(client.rpc_config.domain.model_dump(by_alias=True), indent=2),
            )
        signer_address = Account.from_key(signer_key).address
        print(f"Signer address (from key): {signer_address}")

        subaccounts = await client.list_subaccounts(sender=sender)
        print(f"Subaccounts: {[str(sa.id) for sa in subaccounts]}")
        match = (
            next((sa for sa in subaccounts if sa.id == subaccount_id), None)
            if subaccount_id
            else (subaccounts[0] if subaccounts else None)
        )
        if not match:
            raise SystemExit(
                f"No subaccounts found for sender {sender}. Available: {[str(sa.id) for sa in subaccounts]}"
            )
        subaccount_name_hex = match.name
        print(f"Resolved subaccount name (bytes32): {subaccount_name_hex}")

        try:
            signers = await client.list_signers(subaccount_id=subaccount_id)
            print(
                "Linked signers:",
                json.dumps(
                    [s.model_dump(mode="json", by_alias=True) for s in signers],
                    indent=2,
                ),
            )
        except Exception as exc:
            print("List signers failed:", repr(exc))

        order = await client.prepare_order(
            sender=sender,
            subaccount=subaccount_name_hex,
            onchain_id=onchain_id,
            order_type=order_type,
            side=side,
            quantity=quantity,
            price=price,
            time_in_force=time_in_force,
            post_only=post_only,
            reduce_only=reduce_only,
        )
        print(
            "Prepared order:",
            json.dumps(order.model_dump(mode="json", by_alias=True), indent=2),
        )

        order = await client.sign_order(order)
        print("Signed order signature:", order.signature)
        try:
            result = await client.submit_order(order)
            print("Submit response:", result.model_dump())
        except Exception as exc:
            print("Submit failed:", repr(exc))
            if getattr(exc, "response", None) is not None:
                response = exc.response
                print("HTTP status:", response.status_code)
                try:
                    print("Response body:", response.text)
                except Exception:
                    pass
            raise
    finally:
        await client.close()


if __name__ == "__main__":
    asyncio.run(main())
