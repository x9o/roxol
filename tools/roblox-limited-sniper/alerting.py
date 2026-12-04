"""Watchlist validation, alert deduplication, and Discord delivery for Edge."""

import asyncio
import logging
import math
import os
import sqlite3
import sys
import tempfile
import time
import tomllib
import warnings
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from functools import cache
from getpass import GetPassWarning, getpass
from pathlib import Path
from urllib.parse import urlsplit

import httpx


DEAL_SOURCE = "Rolimon’s Deals"
UTILITY_SOURCE = "RoUtility"
STARTUP_ROLIMONS = "Startup check · Roblox / Rolimon’s"
STARTUP_UTILITY = "Startup check · Roblox / RoUtility"
DEAL_MAX_AGE_SECONDS = 10
UTILITY_QUOTE_MAX_AGE_SECONDS = 30
SOURCE_MAX_AGE = {
    DEAL_SOURCE: DEAL_MAX_AGE_SECONDS,
    UTILITY_SOURCE: UTILITY_QUOTE_MAX_AGE_SECONDS,
    STARTUP_ROLIMONS: 30,
    STARTUP_UTILITY: 30,
}
LOG = logging.getLogger("limited-watcher")
WEBHOOK_FILE = Path(__file__).resolve().with_name(".discord-webhook")

OUTBOX_SCHEMA = """
    CREATE TABLE IF NOT EXISTS outbox (
        alert_id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_id INTEGER NOT NULL,
        price INTEGER NOT NULL,
        reason TEXT NOT NULL,
        detected_at REAL NOT NULL,
        observed_at REAL,
        value INTEGER
    )
"""


@dataclass(frozen=True)
class Item:
    asset_id: int
    name: str
    label: str
    max_price: int | None = None
    min_discount_percent: int | None = None
    creator_user_id: int | None = None


@dataclass(frozen=True)
class Config:
    items: tuple[Item, ...]
    price_poll_seconds: int
    value_max_age_seconds: int
    min_discount_percent: int
    deal_activity_enabled: bool


@dataclass(frozen=True)
class Quote:
    amount: int | None
    observed_at: float
    source: str = "Roblox"

    def is_fresh(self, now, max_price_age):
        return now - self.observed_at < SOURCE_MAX_AGE.get(self.source, max_price_age)


class SourceError(Exception):
    pass


def positive_integer(value):
    return type(value) is int and value > 0


def load_config(path):
    with path.open("rb") as source:
        raw = tomllib.load(source)
    items = tuple(Item(**entry) for entry in raw.get("items", []))
    if not items or len({item.asset_id for item in items}) != len(items):
        raise ValueError("Provide a nonempty watchlist with unique asset IDs.")
    for item in items:
        if not positive_integer(item.asset_id) or any(
            not isinstance(text, str) or not text.strip() for text in (item.name, item.label)
        ):
            raise ValueError("Each item needs a valid asset ID, name, and label.")
        if item.max_price is not None and not positive_integer(item.max_price):
            raise ValueError("max_price must be a positive integer.")
        if item.creator_user_id is not None and not positive_integer(item.creator_user_id):
            raise ValueError("creator_user_id must be a positive integer.")
        if item.min_discount_percent is not None and (
            type(item.min_discount_percent) is not int or not 0 <= item.min_discount_percent < 100
        ):
            raise ValueError("min_discount_percent must be an integer from 0 through 99.")
    price_poll = raw.get("price_poll_seconds", 61)
    value_poll = raw.get("value_poll_seconds", 60)
    value_age = raw.get("value_max_age_seconds", 600)
    min_discount = raw.get("min_discount_percent", 0)
    deal_activity_enabled = raw.get("deal_activity_enabled", False)
    if not all(positive_integer(n) for n in (price_poll, value_poll, value_age)):
        raise ValueError("Polling and freshness settings must be positive whole seconds.")
    if value_age <= value_poll:
        raise ValueError("value_max_age_seconds must exceed value_poll_seconds.")
    if type(min_discount) is not int or not 0 <= min_discount < 100:
        raise ValueError("Watchlist min_discount_percent must be an integer from 0 through 99.")
    if type(deal_activity_enabled) is not bool:
        raise ValueError("deal_activity_enabled must be true or false.")
    return Config(items, price_poll, value_age, min_discount, deal_activity_enabled)


def retry_after(response, default):
    candidates = [default]
    header = response.headers.get("Retry-After")
    if header:
        try:
            candidates.append(float(header))
        except ValueError:
            try:
                candidates.append(parsedate_to_datetime(header).timestamp() - time.time())
            except (ValueError, TypeError, OverflowError):
                pass
    if response.status_code == 429:
        try:
            payload = response.json()
            candidates.append(float(payload["retry_after"]))
        except (ValueError, KeyError, TypeError, OverflowError, httpx.ResponseNotRead):
            pass
    return max(delay for delay in candidates if math.isfinite(delay))


@cache
def terminal_supports_color():
    if not sys.stderr.isatty():
        return False
    if os.name != "nt":
        return True

    import ctypes
    import msvcrt

    handle = ctypes.c_void_p(msvcrt.get_osfhandle(sys.stderr.fileno()))
    mode = ctypes.c_ulong()
    console = ctypes.windll.kernel32
    enable_virtual_terminal_processing = 0x0004
    return bool(console.GetConsoleMode(handle, ctypes.byref(mode)) and
                console.SetConsoleMode(handle, mode.value | enable_virtual_terminal_processing))


def terminal_label(label, code, color=None):
    if color is None:
        color = terminal_supports_color()
    return f"\x1b[{code}m{label}\x1b[0m" if color else label


class AlertWatcher:
    def __init__(self, config, db):
        self.config = config
        self.db = db
        self.db.row_factory = sqlite3.Row
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in self.db.execute("PRAGMA table_info(outbox)")}
            if columns and "alert_id" not in columns:
                self.db.execute("ALTER TABLE outbox RENAME TO old_outbox")
                self.db.execute(OUTBOX_SCHEMA)
                self.db.execute("""
                    INSERT INTO outbox (asset_id, price, reason, detected_at)
                    SELECT asset_id, price, reason, detected_at FROM old_outbox
                """)
                self.db.execute("DROP TABLE old_outbox")
            else:
                self.db.execute(OUTBOX_SCHEMA)
            episode_columns = {row["name"] for row in self.db.execute("PRAGMA table_info(episodes)")}
            self.db.execute("""
                CREATE TABLE IF NOT EXISTS episodes (
                    asset_id INTEGER PRIMARY KEY,
                    alert_price INTEGER NOT NULL,
                    pending_alert_id INTEGER
                )
            """)
            # Reconcile the legacy episode prices with outbox rows queued before deduplication.
            if episode_columns and "pending_alert_id" not in episode_columns:
                self.db.execute("ALTER TABLE episodes ADD COLUMN pending_alert_id INTEGER")
            if "pending_alert_id" not in episode_columns:
                self.migrate_pending_alerts()
            self.db.execute("""
                CREATE TABLE IF NOT EXISTS episode_prices (
                    asset_id INTEGER NOT NULL,
                    price INTEGER NOT NULL,
                    PRIMARY KEY (asset_id, price)
                )
            """)
            self.db.execute("""
                INSERT OR IGNORE INTO episode_prices SELECT asset_id, alert_price FROM episodes
            """)
            self.db.execute("""
                INSERT OR IGNORE INTO episode_prices SELECT asset_id, price FROM outbox
            """)
        self.items = {item.asset_id: item for item in config.items}
        self.prices = {}
        self.feed_prices = {source: {} for source in SOURCE_MAX_AGE}
        self.values = {}
        self.ready = asyncio.Event()
        self.max_price_age = config.price_poll_seconds * 2

    def episode(self, asset_id):
        return self.db.execute(
            "SELECT alert_price, pending_alert_id FROM episodes WHERE asset_id = ?", (asset_id,),
        ).fetchone()

    def record_pending_alert(self, asset_id, price, alert_id):
        self.db.execute("""
            INSERT INTO episodes (asset_id, alert_price, pending_alert_id) VALUES (?, ?, ?)
            ON CONFLICT (asset_id) DO UPDATE SET
                alert_price = excluded.alert_price, pending_alert_id = excluded.pending_alert_id
        """, (asset_id, price, alert_id))

    def migrate_pending_alerts(self):
        for row in self.db.execute("SELECT * FROM outbox ORDER BY alert_id").fetchall():
            episode = self.episode(row["asset_id"])
            if episode and episode["alert_price"] == row["price"]:
                previous_id = episode["pending_alert_id"]
                if previous_id is None:
                    self.db.execute("DELETE FROM outbox WHERE alert_id = ?", (row["alert_id"],))
                    continue
                # Keep the newest duplicate so an older observation cannot expire it.
                self.db.execute("DELETE FROM outbox WHERE alert_id = ?", (previous_id,))
            self.record_pending_alert(row["asset_id"], row["price"], row["alert_id"])

    def observe_price(self, item, price, *, observed_at=None, source="Roblox"):
        now = time.time()
        prices = self.prices if source == "Roblox" else self.feed_prices[source]
        previous = prices.get(item.asset_id)
        quote = Quote(price, now if observed_at is None else observed_at, source)
        if previous is not None and quote.observed_at < previous.observed_at:
            return
        prices[item.asset_id] = quote
        value = self.values.get(item.asset_id)
        reset_episode = (source == "Roblox" and previous is not None and previous.amount != price
                         and value is not None and value.amount is not None
                         and self.qualifies(item, previous.amount, value.amount))
        outcome = self.evaluate(item, now, "First observed" if previous is None else "Price check",
                                reset_episode=reset_episode)
        self.ready.set()
        if previous is None or previous.amount != price:
            self.log_observation(item, now, outcome, quote)

    def log_observation(self, item, now, outcome, price=None):
        if price is None:
            price = self.best_price(item.asset_id, now)
        if price is None or not price.is_fresh(now, self.max_price_age):
            return
        value = self.values.get(item.asset_id)
        value_text = "unavailable"
        if value and value.amount is not None and now - value.observed_at <= self.config.value_max_age_seconds:
            value_text = f"{value.amount:,} Robux"
        price_text = f"{price.amount:,} Robux" if price.amount is not None else "no resellers"
        if outcome == "Alert queued":
            outcome = terminal_label(outcome, 32)
        elif outcome == "Waiting for fresh price and Value":
            outcome = terminal_label(outcome, 33)
        LOG.info("%s | %s %s | %s %s | %s | observed_at=%.3f seen_at=%.3f",
                 item.label, price.source, price_text, self.value_label(price.source),
                 value_text, outcome, price.observed_at, now)

    def value_label(self, source):
        return "RoUtility Value" if source in (UTILITY_SOURCE, STARTUP_UTILITY) else "Rolimon’s Value"

    def best_price(self, asset_id, now):
        quotes = [prices.get(asset_id) for prices in (self.prices, *self.feed_prices.values())]
        return min((q for q in quotes if q is not None and q.amount is not None
                    and q.is_fresh(now, self.max_price_age)), key=lambda q: q.amount, default=None)

    def current(self, asset_id, now):
        price = self.best_price(asset_id, now)
        value = self.values.get(asset_id)
        if price is None:
            return None
        if value is None or value.amount is None or now - value.observed_at > self.config.value_max_age_seconds:
            return None
        return price, value.amount

    def qualifies(self, item, price, value):
        if price is None or price >= value or (item.max_price is not None and price > item.max_price):
            return False
        if item.min_discount_percent is None:
            return price * 100 < value * (100 - self.config.min_discount_percent)
        return price * 100 <= value * (100 - item.min_discount_percent)

    def evaluate(self, item, now, reason, *, reset_episode=False):
        asset_id = item.asset_id
        if self.best_price(asset_id, now) is None and asset_id in self.prices and self.prices[asset_id].amount is None:
            return "No active resale offer"
        current = self.current(asset_id, now)
        if current is None:
            return "Waiting for fresh price and Value"
        quote, value = current
        if not self.qualifies(item, quote.amount, value):
            if reset_episode:
                with self.db:
                    episode = self.episode(asset_id)
                    if episode and episode["alert_price"] != quote.amount:
                        self.db.execute("DELETE FROM episodes WHERE asset_id = ?", (asset_id,))
                        self.db.execute("DELETE FROM episode_prices WHERE asset_id = ?", (asset_id,))
            if quote.amount >= value:
                return "Price at or above Value"
            return "Outside configured price or discount limits"
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            recorded = self.db.execute("INSERT OR IGNORE INTO episode_prices VALUES (?, ?)",
                                       (asset_id, quote.amount))
            if not recorded.rowcount:
                return "Price already triggered an alert"
            queued = self.db.execute("""
                INSERT INTO outbox (asset_id, price, reason, detected_at, observed_at, value)
                VALUES (?, ?, ?, ?, ?, ?)
            """, (asset_id, quote.amount, reason if quote.source == "Roblox" else quote.source,
                  now, quote.observed_at, value))
            self.record_pending_alert(asset_id, quote.amount, queued.lastrowid)
        return "Alert queued"

    def next_delivery(self):
        now = time.time()
        for row in self.db.execute("SELECT * FROM outbox ORDER BY alert_id").fetchall():
            item = self.items.get(row["asset_id"])
            if item is None or now - row["detected_at"] > self.max_price_age:
                self.remove(row)
                continue
            if row["observed_at"] is not None:
                max_age = SOURCE_MAX_AGE.get(row["reason"], self.max_price_age)
                if now - row["observed_at"] > max_age or not self.qualifies(item, row["price"], row["value"]):
                    self.remove(row)
                    continue
                source = row["reason"] if row["reason"] in SOURCE_MAX_AGE else "Roblox"
                return row, item, Quote(row["price"], row["observed_at"], source), row["value"]
            # Older databases stored no observation timestamp or Value.
            current = self.current(item.asset_id, now)
            if current is None:
                continue
            quote, value = current
            if quote.amount != row["price"] or not self.qualifies(item, quote.amount, value):
                self.remove(row)
                continue
            return row, item, quote, value
        return None

    def remove(self, row, *, keep_episode=False):
        with self.db:
            self.db.execute("DELETE FROM outbox WHERE alert_id = ?", (row["alert_id"],))
            if keep_episode:
                self.db.execute(
                    "UPDATE episodes SET pending_alert_id = NULL WHERE pending_alert_id = ?",
                    (row["alert_id"],),
                )
            else:
                self.db.execute("DELETE FROM episodes WHERE pending_alert_id = ?", (row["alert_id"],))
                self.db.execute("DELETE FROM episode_prices WHERE asset_id = ? AND price = ?",
                                (row["asset_id"], row["price"]))

    async def deliver(self, client, webhook):
        delay = 1
        while True:
            self.ready.clear()
            delivery = self.next_delivery()
            if delivery is None:
                await self.ready.wait()
                continue
            row, item, quote, value = delivery
            payload = alert_payload(item, quote, value, row["reason"], value_label=self.value_label(quote.source))
            started = time.time()
            try:
                response = await self.post_alert(client, webhook, item, payload)
            except asyncio.CancelledError:
                self.remove(row, keep_episode=True)
                raise
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                LOG.warning("Discord connection unavailable. Retrying while the alert is fresh.")
            except httpx.RequestError:
                self.remove(row, keep_episode=True)
                LOG.warning("Discord delivery status unknown for %s. Check the channel.", item.label)
                continue
            else:
                if response.is_success:
                    self.remove(row, keep_episode=True)
                    LOG.info("%s %s at %s Robux | source=%s observed_at=%.3f sent_at=%.3f | "
                             "detection to request %.0f ms | confirmation %.0f ms",
                             terminal_label("Sent", 32), item.label, quote.amount, quote.source, quote.observed_at, time.time(),
                             (started - row["detected_at"]) * 1000,
                             (time.time() - row["detected_at"]) * 1000)
                    delay = 1
                    continue
                if response.status_code in (401, 403, 404):
                    raise SourceError(f"Discord rejected the webhook (HTTP {response.status_code}).")
                if response.status_code in (400, 413, 422):
                    LOG.error("Discord rejected the alert for %s (HTTP %s). Skipping that message.",
                              item.label, response.status_code)
                    self.remove(row)
                    delay = 1
                    continue
                if response.status_code != 429 and response.status_code < 500:
                    raise SourceError(f"Discord declined the alert (HTTP {response.status_code}).")
                LOG.warning("Discord returned HTTP %s. Retrying while the alert is fresh.", response.status_code)
                await asyncio.sleep(retry_after(response, delay))
                delay = min(delay * 2, 30)
                continue
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)


async def post_webhook(client, webhook, payload):
    return await client.post(webhook, params={"wait": "true"}, json=payload)


def alert_payload(item, quote, value, reason, *, value_label="Rolimon’s Value"):
    discount = (value - quote.amount) / value * 100
    discount_text = f"{discount:.2f}%" if discount >= 0.005 else "<0.01%"
    observed = int(quote.observed_at)
    return {
        "allowed_mentions": {"parse": []},
        "embeds": [{
            "title": f"{discount_text} below Value",
            "description": (
                f"**{item.name}**\n"
                f"[Roblox listing](https://www.roblox.com/catalog/{item.asset_id}) · "
                f"[Rolimon’s item page](https://www.rolimons.com/item/{item.asset_id})"
            ),
            "fields": [
                {"name": "Lowest resale price", "value": f"{quote.amount:,} Robux", "inline": True},
                {"name": value_label, "value": f"{value:,} Robux", "inline": True},
                {"name": reason, "value": f"<t:{observed}:R>", "inline": False},
            ],
        }],
    }


def validate_webhook(value):
    webhook = value.strip()
    error_message = "Enter a webhook URL in the form https://discord.com/api/webhooks/ID/TOKEN."
    try:
        url = urlsplit(webhook)
    except ValueError:
        raise ValueError(error_message) from None
    components = url.path.strip("/").split("/")
    if (url.scheme != "https" or url.netloc != "discord.com" or url.query or url.fragment
            or len(components) != 4 or components[:2] != ["api", "webhooks"]
            or not components[2].isascii() or not components[2].isdigit() or not components[3]):
        raise ValueError(error_message)
    return webhook


def save_webhook():
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            webhook = validate_webhook(getpass("Discord webhook URL (hidden): "))
    except (EOFError, GetPassWarning):
        raise ValueError("Run python edge_watcher.py --set-webhook in an interactive terminal.") from None
    temporary = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=WEBHOOK_FILE.parent, prefix=".discord-webhook-", delete=False
    )
    pending = Path(temporary.name)
    try:
        with temporary:
            temporary.write(webhook + "\n")
        pending.replace(WEBHOOK_FILE)
    finally:
        pending.unlink(missing_ok=True)
    LOG.info("Discord webhook saved.")


def load_webhook():
    override = os.environ.get("DISCORD_WEBHOOK_URL", "").strip()
    if override:
        return validate_webhook(override)
    try:
        return validate_webhook(WEBHOOK_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ValueError("Discord webhook is missing. Run python edge_watcher.py --set-webhook once.") from None
