"""One-time catalog observations using the legacy watcher's public API requests."""

import asyncio
import json
import time

import httpx

from alerting import LOG, STARTUP_ROLIMONS, STARTUP_UTILITY, Quote, SourceError, positive_integer


ROBLOX_BATCH = "https://catalog.roblox.com/v1/catalog/items/details"
ROLIMONS_ITEMS = "https://api.rolimons.com/items/v2/itemdetails"
ROUTILITY_ITEMS = "https://routility.io/api/public/items"


def parse_price(payload, item):
    rows = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        raise SourceError("Roblox response is missing the catalog results.")
    for row in rows:
        if not isinstance(row, dict) or row.get("id") != item.asset_id or row.get("itemType") != "Asset":
            continue
        if row.get("priceStatus") == "NoResellers":
            return None
        price = row.get("lowestPrice")
        if positive_integer(price):
            return price
        raise SourceError(f"Roblox did not provide a lowest resale price for {item.asset_id}.")
    raise SourceError(f"Roblox search did not return asset {item.asset_id}.")


async def fetch_batch(client, items):
    body = {"items": [{"itemType": "Asset", "id": item.asset_id} for item in items]}
    for attempt in range(2):
        async with client.stream("POST", ROBLOX_BATCH, json=body) as response:
            token = response.headers.get("x-csrf-token")
            content = bytearray()
            async for chunk in response.aiter_bytes():
                if len(content) + len(chunk) > 128_000:
                    raise SourceError("Batch response exceeded 128 kB.")
                content.extend(chunk)
            if response.status_code == 403 and token and attempt == 0:
                client.headers["x-csrf-token"] = token
                continue
            response.raise_for_status()
            payload = json.loads(content)
            prices = {}
            for item in items:
                try:
                    prices[item.asset_id] = parse_price(payload, item)
                except SourceError as error:
                    LOG.warning("%s", error)
            if not prices:
                raise SourceError("Batch returned no usable resale observations.")
            return prices


def parse_values(payload, items):
    rows = payload.get("items") if isinstance(payload, dict) and payload.get("success", True) is True else None
    if not isinstance(rows, dict) or not rows:
        raise SourceError("Rolimon’s response is missing the item catalog.")
    values = {}
    for item in items:
        row = rows.get(str(item.asset_id))
        if row is None:
            values[item.asset_id] = None
            continue
        if not isinstance(row, list) or len(row) < 4 or type(row[3]) is not int:
            LOG.warning("Rolimon’s Value unavailable for %s (malformed entry).", item.label)
            continue
        # ItemDetails stores [name, acronym, RAP, Value, ...].
        values[item.asset_id] = row[3] if row[3] > 0 else None
    return values


async def fetch_values(client, items):
    response = await client.get(ROLIMONS_ITEMS)
    response.raise_for_status()
    return parse_values(response.json(), items)


async def fetch_utility_values(client, items):
    response = await client.get(ROUTILITY_ITEMS)
    response.raise_for_status()
    payload = response.json()
    rows = payload.get("items") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        raise SourceError("RoUtility response is missing items.")
    item_ids = {str(item.asset_id): item.asset_id for item in items}
    values = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        asset_id = item_ids.get(str(row.get("id")))
        value = row.get("value")
        if asset_id is not None and positive_integer(value):
            values[asset_id] = value
    return values


async def fetch_once(fetch, client, items, label):
    try:
        async with asyncio.timeout(12):
            return await fetch(client, items)
    except httpx.HTTPStatusError as error:
        LOG.warning("Startup check | %s returned HTTP %d", label, error.response.status_code)
    except (httpx.RequestError, TimeoutError, ValueError, SourceError) as error:
        LOG.warning("Startup check | %s unavailable (%s)", label, error)
    return {}


async def check_startup(watcher):
    items = watcher.config.items
    # Keep Roblox's CSRF header on a separate client from the Value feeds.
    async with httpx.AsyncClient(timeout=8) as roblox, httpx.AsyncClient(timeout=8) as public:
        prices, rolimons, utility = await asyncio.gather(
            fetch_once(fetch_batch, roblox, items, "Roblox"),
            fetch_once(fetch_values, public, items, "Rolimon’s"),
            fetch_once(fetch_utility_values, public, items, "RoUtility"),
        )
    observed_at = time.time()
    compared = 0
    for asset_id, price in prices.items():
        if price is None:
            continue
        rolimons_value = rolimons.get(asset_id)
        utility_value = utility.get(asset_id)
        if utility_value is not None and (rolimons_value is None or utility_value < rolimons_value):
            value, source = utility_value, STARTUP_UTILITY
        elif rolimons_value is not None:
            value, source = rolimons_value, STARTUP_ROLIMONS
        else:
            continue
        watcher.values[asset_id] = Quote(value, observed_at, source)
        watcher.observe_price(watcher.items[asset_id], price, observed_at=observed_at, source=source)
        compared += 1
    LOG.info("Startup check complete | %d/%d Roblox price results | %d compared against Value",
             len(prices), len(items), compared)
