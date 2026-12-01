<p align="center">
  <img src="extension/assets/roxol-128.png" alt="Roxol icon" width="96" height="96">
</p>

<h1 align="center">Roxol</h1>

Roxol helps you research Roblox Limiteds and compare trades. The Chrome and Edge extension adds market data to Roblox. The Roxol MCP connector brings that data into ChatGPT, and the Roxol Trade Analysis skill uses it to assess offers and completed trades.

[Install the extension](#install-the-extension) · [Marketplace](#marketplace) · [Trades](#trades) · [Connect Roxol MCP](#connect-roxol-mcp) · [Trade Analysis skill](#roxol-trade-analysis-skill)

## Install the extension

1. Download or clone this repository. If you download the ZIP from GitHub, extract it first.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge and turn on **Developer mode**.
3. Select **Load unpacked** and choose the repository's `extension` folder, the one containing `manifest.json`.
4. Open or refresh a Roblox Marketplace listing. Sign in to Roblox for **Trades**, or open Roxol from the browser toolbar and select **Open Trades**.

The toolbar popup lets you toggle item stats, sales history, trade comparisons, and other enhancements. Settings are saved in your browser profile and apply to open Roblox tabs as you change them.

The browser toolbar and popup display Roxol's circular logo. If you update an existing unpacked installation, select **Reload** on the browser's Extensions page to pick up the new icon.

![Roxol extension popup with Open Trades and feature switches](docs/screenshots/extension-popup.png)

### Roblox account access

Roxol is read-only with respect to your Roblox account. You use Roblox’s own controls to buy items, change account settings, or send, accept, decline, and cancel trades.

Your browser attaches your Roblox session cookie when Roxol asks Roblox for the account ID to tell which side of a trade is yours, reads trade details, or checks whether you can trade with another user. Roxol has no permission to access cookies through the extension API and never reads, copies, stores, or forwards the cookie itself. Public market lookups omit cookies. [Account and trade reads](extension/background/background.js) · [Trade eligibility check](extension/background/market.js) · [Public market requests](extension/background/public-market.js)

Roblox makes its own enforcement decisions. Roxol’s read-only design cannot guarantee how Roblox will treat extension use.

## Marketplace

Open a Limited in Roblox Marketplace to check its price, recent sales, and observed trades.

- **Item metrics.** Supported Marketplace cards and item or bundle pages show **RAP** (Recent Average Price), Rolimon's assigned **Value** or a labeled fallback, and demand or average daily sales where available. Look for trend, rare, and projected indicators. **Might raise** and **Might drop** are Roxol estimates based on current RAP thresholds. On the listing, compare Roblox's **Best Price** with RAP and assigned Value when available. Marketplace listings label the first value **Rolimon Value**. Limited asset listings show **RoUtility Value** immediately below it when the live feed returns a positive value, with the official RoUtility icon. Use **RoUtility on item listings** in the popup to hide or show that line while **Item value** is enabled.
- **Sales history.** Hover over or focus **Sales history** for a preview, or select it to open the full viewer. Inspect tracked sale dates, estimated sale prices, and RAP before and after each sale. The viewer compares medians for the last 10 and 30 tracked sales with Value and Best Price, and shows Roblox daily resale prices and volume where available.

![Silver King of the Night Marketplace listing with Best Price comparisons, Value, demand, and the recent sales preview](docs/screenshots/marketplace-sales-preview.png)

- **View trades.** On supported Limited asset listings, select **View trades** to browse RoUtility's observed exchanges. Compare both sides at current Rolimon's Value, with RAP as a fallback. Expand **Valuation details** for the values, quantities, serials, and observation times RoUtility recorded where available. **Export viewed trades** saves the pages you've opened as JSON.

> **Screenshot placeholder — Observed trades.** Show the **View trades** dialog with two item baskets and expanded **Valuation details**.

- **Trade overpay.** Enter a Discord credential with access to Rolimon’s `value-requests` channel in **Roxol → Item pages → Discord proof token**, then refresh the Limited’s listing. Use the same credential as `ROXOL_DISCORD_TOKEN` if you already configured MCP. The extension saves the credential locally in your browser profile and sends it only to Discord search. **Median OP** and **Mean OP** summarize the same positive, fee-adjusted overpays from downgrade proofs. Expand **Qualifying proofs** to see the trades behind both figures. Select a date to view the screenshot or open the original Discord post. [Calculation details](tools/overpay/README.md#historical-overpay-statistics)

The Black Iron Antlers listing shows the median and mean overpay from five qualifying trades.

![Black Iron Antlers Marketplace listing with a median overpay of 1,400 and a mean overpay of 1,624.2](docs/screenshots/marketplace-trade-overpay.png)

Expand **Qualifying proofs** to see each trade’s date, items given and received, and overpay amount.

![Expanded Qualifying proofs list for Black Iron Antlers showing all five trades](docs/screenshots/marketplace-qualifying-proofs.png)

The demand badge in the top-left corner of a Limited item card displays its rating in white on a black background at every demand level.

Supported Roblox profiles and inventories also show RAP and Value totals for loaded copies, a paginated item breakdown, serials where available, and RoliBadges.

![Roblox profile Collections with Roxol Value, demand badges, and sales history buttons on Limited cards](docs/screenshots/profile-collections.png)

## Trades

Sign in and open Roblox **Trades**. Roxol adds comparisons to the trade lists, the selected trade, and the send and counter forms.

- **Scan the trade list.** In **Inbound**, **Outbound**, **Completed**, and **Closed** or **Inactive**, each trade preview puts what you give on top and what you receive below. The Robux icon marks RAP and the Rolimon's icon marks Value. Green and red indicators show gains and losses. Hover over either pair to read its totals.
- **Cached trade previews.** Trade tabs load previews as their rows appear. Roxol shares recent trade details across verified tabs for the same Roblox account and reuses them for up to one minute. If Roblox rate-limits a signed-in read, Roxol pauses signed-in requests across tabs for the `Retry-After` interval, or one minute if Roblox gives no usable interval. Cached previews can still display. Trade previews still on screen resume loading after the cooldown.
- **Compare both offers.** Open a trade or build an offer to see separate rows for Total Value (RAP), Rolimon's Value, RoUtility Value, and average Demand across rated copies. Each row follows Roblox's trade layout with the label on the left and the figure on the right. The badges between the offers show the signed RAP, Rolimon's Value, and RoUtility Value differences. RoUtility totals use its published values and fall back to Roblox RAP for items without a RoUtility value when the feed is available. Roxol counts outgoing Robux in full and incoming Robux after the trade fee. Use **RoUtility offer comparisons** in the popup to control the RoUtility totals and comparison badge.
- **Inspect individual items.** Trade and inventory-picker cards show RAP, Value or a labeled fallback, demand or average daily sales, and projected warnings where available. Selected trade cards expand to fit both values, including when an item name wraps. Open an item's sales history or follow the arrow beside either value to open the provider's listing. Tracked items without an assigned RoUtility value show a labeled Roblox RAP fallback when available. Use **RoUtility item cards** in the popup to control the RoUtility line independently of the offer totals.

![Completed Roblox trade showing both offers, Robux after fees, demand, and gains in RAP, Rolimon’s Value, and RoUtility Value](docs/screenshots/roblox-trades.png)

## Connect Roxol MCP

Roxol's Model Context Protocol (MCP) server gives ChatGPT live market lookups from Roblox, Rolimon's, and RoUtility. It also searches the `value-requests` channel in Rolimon's official Discord directly for proofed trades. It runs separately from the browser extension. For trade comparisons, give it both offers and any Robux on each side. A private Roblox trade ID alone is insufficient.

Whole-trade context includes reseller depth for every distinct item. It shows up to 20 cheapest active asking prices, counts of all listings and those below assigned Rolimon's Value or RAP, and how far the lowest observed ask is above or below each benchmark. You can also request reseller depth for a single item. [Item stats and reseller depth](tools/mcp/README.md#item-stats-and-reseller-depth)

Use `search_trade_ads` to search Rolimon's and RoUtility together by offered or requested item, upgrade or downgrade tag, basket Value, and ad age. Results include the advertiser's username and a direct Roblox trade-page link where available. Ask ChatGPT to compare promising matches with Roxol's item statistics and completed-trade proofs. [Trade ad search](tools/mcp/README.md#search-trade-ads)

| What you can ask for | What Roxol can retrieve |
| --- | --- |
| “Look up Black Iron Antlers.” | Find a Limited by name, acronym, or ID and look up RAP, Value, demand, supply, and Best Price where available. |
| “Show the 10 most liquid Limiteds at 100k–250k Value with High or Amazing demand.” | Rank Limiteds by sales volume, price, Value or RAP change, or discount to Value. Compare each item's ranking metric with recent sales and the current lowest resale ask. |
| “Show recent resale activity for this item.” | Rolimon's tracked sales and Value changes, plus Roblox daily resale prices and volume. |
| “Compare these two offers.” | A trade summary with fee-adjusted RAP and Value differences, recent market activity, and related proof posts where available. |
| “Show me up to 30 trade proofs for BIA.” | Proofed trades from the `value-requests` channel in Rolimon's official Discord, with links that open the proof screenshots directly when available. Roxol also returns captions and can optionally transcribe and index screenshots with server-side vision configured. |
| “Check this copy's ownership history.” | RoUtility's tracked ownership changes for a UAID or collectible instance UUID. RoUtility also provides item-level transfer observations. |

### Get started on Windows

1. Install **Node.js 22 or later**. From the repository folder, run `npm.cmd ci --prefix tools/mcp`.
2. Set up Cloudflare Quick Tunnel or ngrok and double-click **start-roxol.bat**. Leave the launcher running and copy the HTTPS URL ending in `/mcp`. Closing the launcher stops both Roxol and the tunnel. A Cloudflare Quick Tunnel gets a new URL when restarted. [Windows launcher guide](tools/mcp/WINDOWS-LAUNCHER.md)
3. In a ChatGPT workspace with custom MCP support, add a custom MCP server named **Roxol**, use the printed URL, and choose **No authentication**. [Connection settings](tools/mcp/README.md#4-connect-in-chatgpt)
4. Select **@Roxol** in a chat and ask for the current stats for **Black Iron Antlers**. To retrieve live trade proofs, set `ROXOL_DISCORD_TOKEN` in the server's local `tools/mcp/.env` and restart Roxol. [MCP setup and tool reference](tools/mcp/README.md) · [Trade proof setup](tools/mcp/README.md#trade-proofs)

![Roxol in ChatGPT showing the Silver King of the Night market snapshot](docs/screenshots/mcp-item-snapshot.png)

![The same Roxol lookup showing tracked sales, Rolimon's Value changes, and source links](docs/screenshots/mcp-market-history.png)

In this example, `search_limiteds` found nine Limiteds under 50,000 Rolimon's Value that gained Value over seven days. All nine carried Rolimon's **Stable** trend tag at the time. ChatGPT ranked them by percentage gain and displayed demand, the lowest resale ask, and 30-day sales volume for comparison.

Ranked Value searches use Rolimon's shared asset and bundle changelog to compare all eligible items when it covers the requested window. Roxol reports any remaining history gaps and when to retry rate-limited requests. [Ranked search coverage and pagination](tools/mcp/README.md#search-and-rank-limiteds)

![Roxol in ChatGPT ranking nine Limiteds under 50,000 Value by seven-day percentage gain](docs/screenshots/mcp-search-limiteds.png)

## Roxol Trade Analysis skill

The bundled **Roxol Trade Analysis** skill assesses a trade screenshot or written offer from your perspective. It opens with a **Win**, **Fair**, or **Loss** verdict, its confidence, and the fee-adjusted overpay you pay or receive. It benchmarks that amount against recent same-direction trade proofs, with a linked table of the strongest comparisons and a count of independent deals. The analysis uses demand, recorded sale prices and frequency, Value changes, and projection flags to explain how each basket affects the call. When your screenshot shows both baskets, the analysis skips the item recap.

1. Download the [Roxol Trade Analysis skill ZIP](skills/roxol-trade-analysis.zip).
2. In a ChatGPT workspace with skill uploads enabled, open **Plugins → Skills → Add → Upload from your computer** and upload the ZIP.
3. Make **@Roxol** available in the chat. Attach a trade screenshot or describe what you give, what you receive, and how much Robux is on each side. Include the date for a completed trade if you know it.
4. Ask, “Was this trade a win, fair, or a loss?” [Skill source](skills/roxol-trade-analysis/SKILL.md)

![Roxol Trade Analysis example showing a Slight L verdict for a JJ-to-Fall Peri trade and a table of comparable deals](docs/screenshots/trade-analysis-verdict.png)

![Continuation of the same trade analysis, comparing sale frequency, RAP, and Value history for JJ and Fall Peri](docs/screenshots/trade-analysis-market-context.png)

## Planned features

- Expanded trade search, inventory checks, and alerts. [Trade feature plans](TRADE_UI_PLAN.md)

## Project links

- [MCP server setup and tools](tools/mcp/README.md)
- [Headless Edge verification for contributors](AGENTS.md#browser-verification-and-screenshots)

## Credits

Developed by **xolo** ([@x9o on GitHub](https://github.com/x9o), **@xo1o** on Discord, and **@r8rar** on Roblox).

## Open-source policy

Roxol is free and open source. Anyone can use Roxol and reuse its original code for free. The vendored Nevos helpers have their own license. [Nevos license](extension/vendor/nevos/LICENSE)
