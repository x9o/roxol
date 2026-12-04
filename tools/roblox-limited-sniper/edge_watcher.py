"""Watch rendered Value deals in an isolated Microsoft Edge session."""

import argparse
import asyncio
import contextlib
import json
import logging
import math
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, replace
from pathlib import Path

import httpx
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

import alerting
from startup_prices import check_startup


PAGES = {
    alerting.DEAL_SOURCE: "https://www.rolimons.com/deals",
    alerting.UTILITY_SOURCE: "https://routility.io/deals",
}
LOG = alerting.LOG
OBSERVER_WORLD = "edgeDealsObserver"
FEEDS = {
    alerting.DEAL_SOURCE: "https://api.rolimons.com/market/v2/dealactivity",
    alerting.UTILITY_SOURCE: "https://routility.io/web/deals",
}
HEALTH_CHECK_INTERVAL = 1
HEARTBEAT_TIMEOUT = 15
FEED_TIMEOUT = 15
PAGE_STARTUP_GRACE = 30
RELOAD_COOLDOWN = 60
DISCORD_MENTIONS_FILE = ".discord-mentions.json"


def validate_discord_user_ids(user_ids):
    if not isinstance(user_ids, list) or any(
        not isinstance(user_id, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", user_id)
        or int(user_id) >= 2**64 for user_id in user_ids
    ):
        raise ValueError("Enter numeric Discord user IDs separated by commas or whitespace.")
    user_ids = list(dict.fromkeys(user_ids))
    if len(user_ids) > 100 or sum(len(user_id) + 4 for user_id in user_ids) > 2001:
        raise ValueError("The user mentions would exceed Discord's message limit. Remove some IDs.")
    return user_ids


def load_discord_user_ids(path):
    try:
        return validate_discord_user_ids(json.loads(path.read_text(encoding="utf-8")))
    except FileNotFoundError:
        return []


def add_discord_mentions(payload, path):
    try:
        user_ids = load_discord_user_ids(path)
    except (OSError, ValueError) as error:
        LOG.warning("Could not load Discord user IDs: %s", error)
        return
    if user_ids:
        payload["content"] = " ".join(f"<@{user_id}>" for user_id in user_ids)
        payload["allowed_mentions"] = {"users": user_ids}


def edge_executable():
    for location in ("PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"):
        directory = os.environ.get(location)
        if directory:
            path = Path(directory) / "Microsoft/Edge/Application/msedge.exe"
            if path.is_file():
                return path
    raise alerting.SourceError("Microsoft Edge was not found in its standard Windows install paths.")


@contextlib.asynccontextmanager
async def launch_edge():
    # The debugging endpoint belongs to an empty, temporary profile on loopback.
    with tempfile.TemporaryDirectory(prefix="edge-deals-", ignore_cleanup_errors=True) as profile:
        process = subprocess.Popen(
            [str(edge_executable()), f"--user-data-dir={profile}",
             "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
             "--no-first-run", "--no-default-browser-check", "--disable-background-timer-throttling",
             "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "about:blank"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            port_file = Path(profile) / "DevToolsActivePort"
            for _ in range(150):
                if process.poll() is not None:
                    raise alerting.SourceError("Edge closed while starting the watcher.")
                if port_file.is_file():
                    lines = port_file.read_text(encoding="utf-8").splitlines()
                    if len(lines) >= 2 and lines[0].isdigit() and lines[1].startswith("/devtools/browser/"):
                        yield f"ws://127.0.0.1:{lines[0]}{lines[1]}"
                        return
                await asyncio.sleep(0.1)
            raise alerting.SourceError("Edge did not start its local DevTools connection.")
        finally:
            if process.poll() is None:
                process.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired):
                await asyncio.to_thread(process.wait, 5)


class DevTools:
    def __init__(self, socket):
        self.socket = socket
        self.calls = {}
        self.events = asyncio.Queue()
        self.next_id = 0

    async def read(self):
        try:
            async for message in self.socket:
                packet = json.loads(message)
                if "id" not in packet:
                    method = packet.get("method")
                    if method == "Network.responseReceived":
                        response = packet["params"]["response"]
                        if response["url"].partition("?")[0] not in FEEDS.values():
                            continue
                    elif method not in {"Runtime.bindingCalled", "Target.targetDestroyed"}:
                        continue
                    if method:
                        self.events.put_nowait((time.time(), packet))
                    continue
                reply = self.calls.get(packet["id"])
                if reply is not None and not reply.done():
                    reply.set_result(packet)
        finally:
            for reply in self.calls.values():
                if not reply.done():
                    reply.set_exception(alerting.SourceError("Edge disconnected."))
            self.events.put_nowait((time.time(), None))

    async def call(self, method, params=None, session=None):
        self.next_id += 1
        key = self.next_id
        future = self.calls[key] = asyncio.get_running_loop().create_future()
        packet = {"id": key, "method": method, "params": params or {}}
        if session:
            packet["sessionId"] = session
        try:
            await self.socket.send(json.dumps(packet))
            reply = await asyncio.wait_for(future, timeout=10)
        finally:
            del self.calls[key]
        if "error" in reply:
            raise alerting.SourceError(f"Edge could not complete {method} ({reply['error']['code']}).")
        return reply["result"]


class PageWatcher(alerting.AlertWatcher):
    def __init__(self, config, db, mentions_path=None):
        super().__init__(config, db)
        self.item_image_urls = {}
        self.mentions_path = mentions_path

    async def post_alert(self, client, webhook, item, payload):
        if self.mentions_path is not None:
            add_discord_mentions(payload, self.mentions_path)
        payload["username"] = item.name[:80]
        embed = payload["embeds"][0]
        embed["footer"] = {"text": "Watcher created by xolo"}
        image_url = self.item_image_urls.get(item.asset_id)
        if image_url:
            payload["avatar_url"] = image_url
            embed["thumbnail"] = {"url": image_url}
        return await alerting.post_webhook(client, webhook, payload)

    def observe_cards(self, source, cards, received):
        best = {}
        for card in cards:
            if not isinstance(card, list) or len(card) != 4:
                continue
            asset_id, price, value, image_url = card
            if not isinstance(asset_id, str) or not asset_id.isascii() or not asset_id.isdecimal():
                continue
            if type(price) is not int or type(value) is not int or min(price, value) <= 0:
                continue
            item_id = int(asset_id)
            if item_id not in self.items:
                continue
            if isinstance(image_url, str) and image_url.startswith("https://"):
                self.item_image_urls[item_id] = image_url
            previous = best.get(item_id)
            if previous is None or price < previous[0]:
                best[item_id] = (price, value)

        quotes = self.feed_prices[source]
        for item_id in quotes.keys() - best.keys():
            if quotes[item_id].amount is not None:
                self.values.pop(item_id, None)
                self.observe_price(self.items[item_id], None, observed_at=received, source=source)
        for item_id, (price, value) in best.items():
            # Store both amounts from this card before evaluating it.
            self.values[item_id] = alerting.Quote(value, received, source)
            self.observe_price(self.items[item_id], price, observed_at=received, source=source)


async def open_pages(dev, states, minimum_discount):
    initial = (await dev.call("Target.getTargets"))["targetInfos"]
    await dev.call("Target.setDiscoverTargets", {"discover": True})
    sessions = {}
    targets = set()
    for source, state in states.items():
        page = PAGES[source]
        target = (await dev.call("Target.createTarget", {"url": "about:blank", "newWindow": True}))["targetId"]
        session = (await dev.call("Target.attachToTarget", {"targetId": target, "flatten": True}))["sessionId"]
        sessions[session] = source
        targets.add(target)
        await dev.call("Page.enable", session=session)
        await dev.call("Runtime.enable", session=session)
        await dev.call("Network.enable", session=session)
        await dev.call("Runtime.addBinding", {"name": "edgeDealsRecord",
                                              "executionContextName": OBSERVER_WORLD}, session)
        await dev.call("Page.addScriptToEvaluateOnNewDocument",
                       {"source": observer_script(page, state.items, minimum_discount),
                        "worldName": OBSERVER_WORLD}, session)
        await dev.call("Emulation.setFocusEmulationEnabled", {"enabled": True}, session=session)
        result = await dev.call("Page.navigate", {"url": page}, session=session)
        if result.get("errorText"):
            raise alerting.SourceError(f"Edge could not open {page}: {result['errorText']}.")
    for target in initial:
        if target["type"] == "page" and target["url"] == "about:blank":
            await dev.call("Target.closeTarget", {"targetId": target["targetId"]})
    return sessions, targets


def observer_script(page, item_ids, minimum_discount):
    script = Path(__file__).with_name("edge_deals.js").read_text(encoding="utf-8")
    return f"""(() => {{
        if (window !== window.top || location.origin + location.pathname !== {json.dumps(page)}) return;
        const install = {script};
        let attempts = 0;
        function start() {{
            try {{
                if (install({json.dumps(list(item_ids))}, {minimum_discount})) return;
                if (++attempts < 80) {{
                    setTimeout(start, 250);
                    return;
                }}
            }} catch (error) {{
                console.error(error);
            }}
            edgeDealsRecord(JSON.stringify({{error: "The Value or discount control could not be configured."}}));
        }}
        if (document.readyState === "loading") {{
            document.addEventListener("DOMContentLoaded", () => setTimeout(start, 0), {{once: true}});
        }} else {{
            start();
        }}
    }})()"""


@dataclass
class PageHealth:
    started: float
    context: int | None = None
    old_context: int | None = None
    heartbeat_at: float | None = None
    feed_at: float | None = None
    last_reload: float = -math.inf
    refresh_prompt: bool = False
    warned: bool = False

    def stall_reason(self, now):
        if self.refresh_prompt:
            return "Refresh prompt appeared"
        if self.heartbeat_at is None:
            if now - self.started >= PAGE_STARTUP_GRACE:
                return "Deal observer did not start"
        elif now - self.heartbeat_at >= HEARTBEAT_TIMEOUT:
            return "No deal observer heartbeat for 15 seconds"
        if self.feed_at is None:
            if now - self.started >= PAGE_STARTUP_GRACE:
                return "No successful deal feed response since the page opened"
        elif now - self.feed_at >= FEED_TIMEOUT:
            return "No successful deal feed response for 15 seconds"
        return None


async def check_health(dev, sessions, states, health, paused, now):
    for session, source in sessions.items():
        page = health[session]
        reason = page.stall_reason(now)
        if reason is None:
            continue
        if source not in paused:
            states[source].observe_cards(source, [], time.time())
            paused.add(source)
        if now - page.last_reload < RELOAD_COOLDOWN:
            if not page.warned:
                LOG.warning("%s | %s. Waiting for recovery or the next reload.", source, reason)
                page.warned = True
            continue
        health[session] = PageHealth(
            started=now, old_context=page.context or page.old_context, last_reload=now,
        )
        LOG.info("%s | %s. Reloading the deals tab.", source, reason)
        try:
            await dev.call("Page.reload", session=session)
        except (alerting.SourceError, asyncio.TimeoutError) as error:
            LOG.warning("%s | Could not reload the deals tab (%s).", source, error)
            page.last_reload = now
            page.warned = True
            health[session] = page


async def listen(dev, sessions, targets, states, minimum_discount):
    paused = set()
    started = time.monotonic()
    health = {session: PageHealth(started) for session in sessions}
    next_check = started + HEALTH_CHECK_INTERVAL
    while True:
        now = time.monotonic()
        if now >= next_check:
            await check_health(dev, sessions, states, health, paused, now)
            next_check = time.monotonic() + HEALTH_CHECK_INTERVAL
        try:
            received, packet = await asyncio.wait_for(dev.events.get(), next_check - time.monotonic())
        except asyncio.TimeoutError:
            continue
        if packet is None:
            raise alerting.SourceError("Edge disconnected. Restart the watcher to reopen the deals pages.")
        method, params = packet["method"], packet.get("params", {})
        if method == "Target.targetDestroyed" and params.get("targetId") in targets:
            raise alerting.SourceError("A watched Edge page was closed.")
        session = packet.get("sessionId")
        source = sessions.get(session)
        if source is None:
            continue
        page = health[session]
        now = time.monotonic()
        if method == "Network.responseReceived":
            response = params["response"]
            if response["url"].partition("?")[0] == FEEDS[source] and response["status"] in (200, 304):
                page.feed_at = now
            continue
        if method != "Runtime.bindingCalled" or params.get("name") != "edgeDealsRecord":
            continue
        context = params["executionContextId"]
        if page.old_context == context:
            continue
        snapshot = json.loads(params["payload"])
        if snapshot.get("error"):
            states[source].observe_cards(source, [], received)
            paused.add(source)
            LOG.warning("%s | %s The health check will retry.", source, snapshot["error"])
            continue
        page.heartbeat_at = now
        if snapshot.get("heartbeat"):
            continue
        page.refresh_prompt = bool(snapshot.get("reload"))
        first_snapshot = page.context != context
        page.context = context
        if page.refresh_prompt:
            await check_health(dev, sessions, states, health, paused, now)
            continue
        if not snapshot["ready"]:
            states[source].observe_cards(source, [], received)
            if source not in paused:
                LOG.warning("%s | Alerts paused. Set the page to Value with a %d%% custom filter.",
                            source, minimum_discount)
            paused.add(source)
            continue
        if first_snapshot or source in paused:
            LOG.info("%s | Watching deal cards in Value mode | page discount filter %d%%",
                     source, minimum_discount)
        paused.discard(source)
        states[source].observe_cards(source, snapshot["rows"], received)

async def watch_in_edge(states):
    config = next(iter(states.values())).config
    minimum_discount = min(config.min_discount_percent if item.min_discount_percent is None
                           else item.min_discount_percent for item in config.items)
    async with launch_edge() as endpoint, connect(endpoint, proxy=None, max_size=10_000_000) as socket:
        dev = DevTools(socket)
        reader = asyncio.create_task(dev.read())
        try:
            sessions, targets = await open_pages(dev, states, minimum_discount)
            await listen(dev, sessions, targets, states, minimum_discount)
        finally:
            with contextlib.suppress(alerting.SourceError, WebSocketException, OSError, asyncio.TimeoutError):
                await dev.call("Browser.close")
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)


async def watch_with_startup(startup, states):
    await check_startup(startup)
    await watch_in_edge(states)


async def run(args):
    config = alerting.load_config(args.config)
    if any(item.max_price is not None for item in config.items):
        config = replace(config, items=tuple(replace(item, max_price=None) for item in config.items))
    sources = list(PAGES) if config.deal_activity_enabled else [alerting.UTILITY_SOURCE]
    webhook = alerting.load_webhook() if args.send_discord else None
    database = args.config.parent / "alerts.sqlite3.edge-pages" if webhook else ":memory:"
    mentions_path = args.config.parent / DISCORD_MENTIONS_FILE
    LOG.info("Edge deal cards | Discord %s", "enabled" if webhook else "off")
    with contextlib.closing(sqlite3.connect(database)) as db:
        # Each site's prices use the Values from its own cards. Both sites share alert history.
        states = {source: PageWatcher(config, db, mentions_path) for source in sources}
        delivery = states[sources[0]]
        startup = PageWatcher(config, db, mentions_path)
        startup.ready = delivery.ready
        for state in states.values():
            state.ready = delivery.ready
            state.item_image_urls = delivery.item_image_urls

        async with contextlib.AsyncExitStack() as resources:
            jobs = [watch_with_startup(startup, states)]
            if webhook:
                discord = await resources.enter_async_context(httpx.AsyncClient(timeout=8))
                jobs.append(delivery.deliver(discord, webhook))
            tasks = [asyncio.create_task(job) for job in jobs]
            try:
                if args.duration is None:
                    done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    for task in done:
                        task.result()
                    raise alerting.SourceError("An Edge watcher task stopped unexpectedly.")
                else:
                    done, _ = await asyncio.wait(tasks, timeout=args.duration,
                                                 return_when=asyncio.FIRST_EXCEPTION)
                    for task in done:
                        task.result()
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)


async def run_until_input_closes(args):
    loop = asyncio.get_running_loop()
    stopped = asyncio.Event()

    def wait_for_input():
        os.read(sys.stdin.fileno(), 1)
        with contextlib.suppress(RuntimeError):
            loop.call_soon_threadsafe(stopped.set)

    threading.Thread(target=wait_for_input, daemon=True).start()
    tasks = [asyncio.create_task(run(args)), asyncio.create_task(stopped.wait())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def post_stop_alert(args, description, *, critical=False):
    payload = {
        "username": "Roxol Deal Watcher",
        "allowed_mentions": {"parse": []},
        "embeds": [{
            "title": "Edge watcher stopped",
            "description": description,
            "color": 0xC0392B if critical else 0x64748B,
        }],
    }
    add_discord_mentions(payload, args.config.parent / DISCORD_MENTIONS_FILE)
    try:
        webhook = alerting.load_webhook()
        async with asyncio.timeout(8), httpx.AsyncClient(timeout=8) as client:
            response = await alerting.post_webhook(client, webhook, payload)
        if not response.is_success:
            LOG.warning("Discord rejected the watcher stop alert (HTTP %s).", response.status_code)
    except (OSError, ValueError, httpx.HTTPError, TimeoutError) as send_error:
        LOG.warning("Could not send the watcher stop alert to Discord (%s).", type(send_error).__name__)


async def run_with_stop_reporting(args):
    description = "Deal monitoring has stopped."
    try:
        await (run_until_input_closes(args) if args.stop_on_input_close else run(args))
        if args.duration is not None:
            description = "The scheduled run ended. Deal monitoring has stopped."
    except asyncio.CancelledError:
        # asyncio.run cancels the main task on the first Ctrl+C.
        description = "Deal monitoring was interrupted and has stopped."
    except Exception as error:
        if isinstance(error, (httpx.HTTPError, WebSocketException, asyncio.TimeoutError)):
            LOG.error("Edge watcher connection failed (%s).", type(error).__name__)
        elif isinstance(error, (OSError, ValueError, sqlite3.Error, alerting.SourceError)):
            LOG.error("%s", error)
        else:
            LOG.exception("Unexpected Edge watcher error.")
        if args.send_discord:
            await post_stop_alert(
                args,
                f"A critical error ({type(error).__name__}) stopped deal monitoring. "
                "Check the watcher log for details before restarting it.",
                critical=True,
            )
        return 1
    LOG.info("%s", description)
    if args.send_discord:
        await post_stop_alert(args, description)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=Path("watchlist.toml"))
    parser.add_argument("--duration", type=float, help="Stop after this many seconds, including browser startup.")
    parser.add_argument("--deals-only", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--set-webhook", action="store_true", help="Save the Discord webhook using a hidden prompt.")
    parser.add_argument("--send-discord", action="store_true", help="Enable delivery with the existing webhook.")
    parser.add_argument("--stop-on-input-close", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.duration is not None and (not math.isfinite(args.duration) or args.duration <= 0):
        parser.error("--duration must be a finite positive number.")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    if args.set_webhook:
        try:
            alerting.save_webhook()
        except (OSError, ValueError) as error:
            LOG.error("%s", error)
            return 1
        return 0
    try:
        return asyncio.run(run_with_stop_reporting(args))
    except KeyboardInterrupt:
        LOG.info("Edge watcher stopped.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
