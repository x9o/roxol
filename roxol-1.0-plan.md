# Roxol development plan

Automate trade research, evaluation, and discovery while keeping trade execution manual. Perform calculations deterministically and use the LLM for qualitative judgments.

## 1. Update existing MCP tools

### `get_trade_context`

- [x] Return standardized market statistics for each distinct item, including RAP, Value and its basis, demand, trend, and recent market activity.
- [x] Include the shared reseller-depth snapshot per item with up to 20 cheapest asks, total listings, counts below assigned Value and RAP, lowest-ask percentages against both benchmarks, retrieval time, and coverage.
- [x] Retrieve independent market and proof data concurrently.
- [x] Return optional tracked ownership and identify copy mismatches or duplicate copies.
- [x] Return comparable overpay (OP) statistics from recent reviewed and indexed proofs on a common current pricing basis.
- [x] Resolve the Ice Valk alias, suggest matches for partial names, and preserve priced subtotals when trade entries are unresolved.
- [x] Report comparable-proof candidate and exclusion counts and verify matching for a Classic Fedora downgrade.
- [x] Include wider same-main-item basket matches when close proofs are sparse. Guide both skills to inspect promising unparsed screenshots and use the wider proofs as market context.
- [x] Include relevant community discussions in trade context on local MCP and the configured ChatGPT endpoint.
- [x] Flag exact UAID matches in Rotility's stolen-item registry and distinguish active from disputed reports. Include RoUtility observation dates and coverage to help corroborate reports.

### `get_market_history`

- [x] Return dated Value changes, tracked sales with RAP context, and Roblox daily resale prices and volume.
- [x] Calculate 7- and 30-day Value and RAP changes in this tool. `search_limiteds` already calculates changes over configurable windows.
- [x] Calculate sales frequency and green sales percentage.
- [ ] Calculate volatility and changes in selling performance.

### `get_trade_proofs`

- [x] Return original proof screenshots for direct basket and Robux review in Codex or ChatGPT. Load existing indexed evidence and retain its fee-adjusted differences.
- [x] Merge overlapping live, indexed, and reviewed evidence by Discord post ID in live results.
- [x] Return structured upgrade or downgrade direction for comparable proofs.
- [x] Deduplicate the same trade across separate posts and screenshots before aggregating comparables.
- [x] Return median OP, OP range, and lowball frequency in MCP proof results.
- [x] Persist Discord proof search results, refresh recently used items hourly, and retain the last usable snapshot on refresh failure.
- [x] Reuse and save reviewed proof terms on the existing MCP endpoint. Recalculate OP from proof baskets with the applicable pricing basis.
- [x] Fetch only the new Discord search window on hourly refresh, merge new posts with cached evidence, and keep the checkpoint on incomplete refreshes.
- [x] Use the full eligible 30-day proof sample in trade context.
- [x] Check cached proof transcripts before opening images. Save what the assistant reads, including reference-only proofs, and keep only text in the proof cache. Migrate old cached screenshots to their existing text records.
- [x] Advertise the transcript-saving tool with fixed-length array inputs for ChatGPT registration.
- [ ] Confirm ChatGPT accepts the updated transcript-saving tool after the running Roxol server is updated.

### `get_copy_history`

- [x] Retrieve tracked ownership by UAID or collectible instance ID and expose available coverage and lookup status.
- [x] Summarize visible owner changes and coverage gaps in standalone copy history using the same recent observation window as trade context.
- [ ] Add copy identity mismatch checks to standalone history lookup. Trade-context validation already checks resolved copies against the supplied item and copy IDs.
- [x] Match exact UAIDs against Rotility stolen-item reports, distinguish active and disputed matches, and expose report coverage.

### `search_trade_ads`

- [x] Filter by offered and requested items, upgrade or downgrade intent, and basket Value.
- [x] Filter by compatibility with a supplied inventory. Require enough copies for every explicitly requested item, exclude reported holds and repeated UAIDs, and flag matches that depend on unknown holds.

### `search_limiteds`

- [x] Filter by minimum 7- or 30-day resale volume and measured Value or RAP change. Return tracked sale prices and a median as supporting evidence.
- [ ] Add filters for further liquidity and selling-performance metrics where coverage supports them.
- [ ] Add historical stability filters based on volatility and past drops.

## 2. Add new MCP capabilities

- [x] Search Discord by item name, acronym, and alias. Return timestamped, deduplicated excerpts grouped by item with message links and per-channel coverage.
  - [x] Add Rolimon's `value-contributions` and enable only it and `value-discussion`. Keep the other channel definitions disabled.
- [x] Enable searches on the configured ChatGPT tunnel endpoint.
- [x] Pace community searches by Discord server, respect cooldowns, and reuse recent or in-flight searches.
- [x] Rotate two Discord credentials for live proof lookups and community searches so one account's 429 can fail over to the other.
- [x] Verify live searches in Rolimon's `value-discussion` and `value-contributions`.
- [x] Expose `get_item_community_discussion` for single-item questions in ChatGPT, with item lookup, alias, date, community, channel, and conversation-limit filters.
- [x] Add an exact Discord keyword or phrase search with optional item filtering and preserve conversation context.
  - [x] Add historical searches with upstream UTC date bounds and split date windows that exceed Discord's pagination range.
  - [x] Scan historical results in resumable batches that honor Discord's cooldowns, and report completed windows and gaps.
  - [x] Rank and deduplicate matches before loading context for the conversations returned in each batch.
- [x] Document how Roxol answers should use community messages and give a direct verdict.
- [x] Apply the community response rule to both Roxol skills and their installable packages.
- [x] Lead community sentiment answers with the most common view and report each faction’s share of distinct traders in the reviewed sample. Refresh both installable skill packages.
- [x] Add native X searches when available to the Roxol community sentiment workflow, with original-post links and platform-specific sample counts. Refresh both installable skill packages.
- [x] Make inbound verdicts and outbound offers direct and easy to scan with plain trading language, short bullets, and concrete next steps when supported. Refresh both installable skill packages.
- [x] Give inbound break-even thresholds and supported counters, resolve conflicting evidence by trading goal, and rank outbound offers with specific checks and supported OP limits. Make direct screenshot reading the primary proof method and use unreadable-proof captions only as attributed trader reports. Refresh both installable skill packages.
- [x] Evaluate inbound trades on the terms shown or stated, treat omitted Robux as zero, and remove the missing-Robux threshold workflow. Refresh both installable skill packages.
- [x] Reuse bundled trade and community evidence, choose follow-up tools by the question that could change the decision, and stop when the verdict or offer is stable. Refresh both installable skill packages.
- [x] Quote Rolimon’s demand ratings verbatim in inbound verdicts and use direct wording for attributed community demand. Refresh the inbound skill ZIP.
- [x] Apply the approved output changes to the inbound and outbound skills. Require direct, linked reasons and targeted tool use, reserve FAIR for genuinely balanced trades, move copy history to a final warning without changing the verdict, and add verdict emojis and optional OP charts in ChatGPT web. Refresh both skill ZIPs.
- [x] Show the closest verified trades and explain why they change the inbound verdict when it differs from the listed Value comparison. Refresh the inbound skill ZIP.
- [x] Support up to 40 conversations per standalone discussion search while keeping the default at 10.
  - [x] Resolve `Classic Fedora` to asset `1029025` and search its nickname, official name, and acronym.
  - [x] Search multiple Discord pages, group matches by exchange, and prefer conversations about offers, time spent moving an item, and declined deals.
  - [x] Include the replied-to and nearby messages, with distinct author counts, match date ranges, and context availability.
  - [x] In the tool description, weigh recent firsthand reports from both channels, count each trader once, and distinguish confidence in sentiment from confidence in a price move.
- [x] Retrieve public Limited inventories from Rolimon's with item quantities, UAIDs, and per-copy reported trade holds. Account trade eligibility remains unknown unless the account is terminated.
- [x] Look up public Limited inventories by Roblox user ID or exact username, including usernames read from trade screenshots.
- [x] Retrieve publicly available owners of specified Limited assets and mapped face bundles with paginated RoUtility copy records and visibility counts.
- [x] Compare inventories and calculate item combinations within supported Roblox trade constraints for manual review.
  - [x] Build item-only candidates from two supplied inventories and one consistent price basis, with one requested copy and up to four offered copies. Exclude reported holds and flag unknown holds, inconsistent UAIDs, missing prices, and truncated searches.
  - [x] Support exact requested baskets of up to four copies and fixed gross Robux on either side. Apply the fee to incoming Robux and estimate the cap from RAP on each paying side.
- [x] Expose the first shared item profile as an MCP tool for both skills.

## 3. Build the shared item-assessment system

### Deterministic analytics

- [x] Expose the first shared item profile through `get_item_profile` and `get_trade_context`. Reuse market-history calculations and include separate provider valuations, common RAP, and source, timestamp, and coverage metadata.
- [x] Retrieve current Value, RAP, provider-specific valuations, demand ratings, recent market activity, and projection flags.
- [x] Retrieve reseller depth and calculate 7- and 30-day resale volumes and historical Value and RAP changes in existing tools.
- [x] Calculate historical OP distributions and sample counts in the standalone overpay analysis.
- [x] Compare assigned provider Values in the shared item profile. Report RoUtility minus Rolimon's in Robux and as a percentage of Rolimon's Value when both are assigned.
- [x] Report observed 7- and 30-day comparable trade frequency and historical fee-adjusted OP distributions in trade context. Use dated Rolimon's assigned Values and report proof and pricing coverage.
- [x] Include 7- and 30-day sales frequency, green sales percentages, Rolimon's Value and RAP changes, and reseller depth in the shared profile.
- [x] Return a 0–100 trade demand rating in both shared profile entry points, based on distinct 30-day RoUtility swap observations per 1,000 tracked copies compared with similarly priced Limiteds. Expose the 30-day observation feed in `get_trade_observations`.
- [ ] Include total, circulating, and available supply where supported.
  - [x] Include Rolimon's total, available, and premium copy counts and RoUtility's reported copy counts with source and coverage.
  - [ ] Add circulating copies when a source can identify actively traded copies with known coverage. Report circulation as unsupported in the meantime.
- [x] Calculate Value and RAP momentum, compare selling performance with the preceding periods, and report tracked sale-price volatility and historical drawdowns with coverage.
- [x] Match active or disputed stolen-item reports by exact UAID in `get_trade_context`. Show ownership observations as context for corroborating reports.
- [x] Keep the existing exact-UAID risk signals on individual copies in trade context and copy history.

### Shared skill instructions

- [x] Write one [assessment guide](skills/roxol-trade-analysis/references/item-assessment.md) for both skills.
  - [x] Explain how to select genuinely comparable proofs and judge whether OP compensates for differences between items.
  - [x] Explain how to interpret community sentiment, trading slang, emerging demand, and advertised preferences.
  - [x] Explain how to resolve conflicting indicators and assess relative item quality and risk of a rise or drop.

Use qualitative judgment without an arbitrary weighted score. The shared system runs inside Roxol without a separate AI server.

## 4. Update the inbound skill

The inbound skill uses the [shared item profile](#3-build-the-shared-item-assessment-system) for current market assessments and dated evidence for historical verdicts.

### Implemented

- [x] Start with one trade-context call for both baskets and request ownership history when copy identifiers are available.
- [x] Lead with W, L, or Fair. Reserve Fair for genuinely balanced trades and report net fee-adjusted OP or lowball, decisive reasoning, and supporting proofs.
- [x] Rank inbound evidence and prioritize trade demand and net Value when comparable completed trades are sparse, stale, or biased. Update the installable ZIP.
- [x] Default inbound verdicts to profit-maximizing trading, adjust evidence weights for stated Robux, keep, or upgrade goals, and give one conditional line when an unstated goal would change a borderline verdict. Update the installable ZIP.
- [x] Add swap-velocity ratings and coverage checks to the evidence ranking, label projected or unreliable RAP fallbacks in the math, and update the installable ZIP.
- [x] Default to a decisive verdict on routine trades, limit follow-ups to verdict-changing gaps, scale proof review to the trade, and update the installable ZIP.
- [x] Use the profile’s swap-velocity rating in the shared item assessment and inbound verdict workflow, and update the installable ZIP.
- [x] Compare liquidity and downside, review tracked copy history, and warn about material ownership concerns and coverage gaps.
  - [x] Evaluate RAP-only downgrades using trade-side evidence for swap demand and Marketplace sales for resale liquidity and RAP reliability. Keep nominal premiums distinct from evidence that the terms compensate for a downgrade.
- [x] Limit follow-up calls to material uncertainties and disclose gaps that could affect the verdict.
- [x] Apply the shared assessment guide and incorporate reseller depth, comparable overpay, community discussion, market history summaries, and exact-UAID screening. Include the guide in the installable ZIP.
- [x] Require direct proof-image review in both trading skills before a proof supports a verdict, ranking, or overpay benchmark. Refresh both installable ZIPs.
- [x] Compare Rolimon's and RoUtility totals on separate bases. Let current or trade-date evidence guide the verdict when the totals disagree, and keep proof comparisons on a matching basis.
  - [x] Require a common historical price basis for numeric proof comparisons and use qualitative comparisons when comparable prices cannot be recovered.
- [x] Require historical verdicts to use sales established as preceding completion and liquidity counts from eligible completed days.
- [x] Remove confidence ratings from the output.
- [x] Lead with a plain W, L, or FAIR and a few short reasons. Keep the full calculations and evidence checks, and surface only limitations that could change the decision.
- [x] Use the shared profile for provider valuations, RAP, liquidity, and price changes. Use trade context for basket-level overpay and proofs, and check risk on each identified copy. Update the installable ZIP.
- [x] Verify the first profile integration on the historical, provider-disagreement, and copy-risk cases.

### Market analytics integration

- [x] Integrate the remaining shared analytics and verify their effects on the inbound workflow.
  - [x] Integrate provider supply counts into the inbound assessment and verify the packaged guidance for missing counts, unknown circulation, and historical trades.
  - [x] Integrate momentum, selling performance changes, volatility, and historical drops. Rebuild and validate the installable ZIP. Replay an inbound nominal overpay with deteriorating sales, its reverse for a quick exit, and a completed trade with a historical cutoff.

## 5. Create the outbound skill

1. Generate candidate offers.
   - [x] Add `build_outbound_candidates` for item-only offers with one requested copy, an optional target asset, and a bounded overpay range.
   - [x] Support requested baskets with adds and fixed Robux terms. Update the installable outbound skill and verify both features with MCP fixtures.
2. Find counterparties and inventory matches.
   - [x] Add `find_outbound_partners` for exact partner lookup and target-first discovery using public owner lists, inventories, and recent ads from both trade-ad providers.
   - [x] Prioritize observed copies and explicit ad requests covered by the user's inventory. Expose lookup limits, inventory status, and source coverage.
3. Rank and present candidates.
   - [x] Evaluate shortlisted offers using the same item profile and assessment guide as the inbound skill. Check exact-copy availability, advertised preferences against the proposed basket, item quality, and UAID risk.
   - [x] Present ranked partner-and-offer pairs for manual review. Keep trade submission and Roblox session cookies outside the skill.
4. Package and verify the outbound skill.
   - [x] Package the outbound skill with the shared assessment references.
   - [x] Replay packaged ranking with mock named-partner and target-first shortlists.
   - [x] Replay both workflows from partner discovery through ranking with the configured connector.
     - On 2026-12-02, ran the installed skill against the configured Roxol endpoint using public ads and inventories for Perfectly Legitimate Business Hat. Ranked the named partner's shortlist by market terms and ad fit, and ranked independently discovered partners with a reported-hold exclusion and conditional ownership checks.
     - Also passed a target-first basket with Fall Fairy and 1,500 gross Robux through the builder and trade context. Both agreed on 1,050 net incoming Robux and a 950 Rolimon's Value premium. No priced comparable proofs were returned, and some RoUtility ownership requests were rate-limited.

5. Improve inventory-first outbound trading.
   - [x] Review the Grokbot trial against the existing MCP tools and document the implementation plan and replay criteria in the [outbound improvement tracker](roxol-outbound-improvement-plan.md).
   - [x] Document the inventory-first fallback in the outbound skill, refresh the ZIP, and measure the Morteamori fixture with cold and warm caches.
   - [x] Route the outbound skill and ZIP through the native inventory-first MCP mode when available.
   - [ ] Replay the native MCP mode with the packaged skill.
   - [x] Add enriched inventory scans with stable pagination, discovery by known demand tier, and demand checks for exact receive baskets.
   - [x] Add inventory-first partner discovery, trader-side demand and direction filters, automatic receive baskets, and advertised basket fit checks.
   - [x] Update the outbound skill and ZIP to screen indexed proofs first and open images for cited, decision-changing, or conflicting proofs.
   - [x] Default the outbound skill to a profit-first search and replay a positive listed-Value candidate separately from demand upgrades.
   - [x] Teach the downgrade-to-upgrade profit cycle, OP and lowballing, and other outbound strategies in the skill and ZIP.
   - [ ] Refresh relevant ads, improve partial-result handling, and reduce proof review work.
   - [ ] Replay the Morteamori scenario and verify existing outbound modes with the packaged skill.

## 6. Test and optimize

- [x] Cover fee math, basket quantities, and OP direction with calculation fixtures.
- [x] Test historical pricing against dated evidence in the standalone overpay analysis.
- [x] Test the inbound historical verdict with a mock trade that separates contemporaneous evidence from later proof posts, current prices, and current registry status.
- [x] Test the inbound provider comparison with mock trades that cover opposing W/L results, shared RAP fallbacks, and missing historical provider prices.
- [x] Test inbound UAID interpretation with active and disputed matches, an asset mismatch, and gaps in ownership coverage.
- [x] Test discussion retrieval, alias matching, item grouping, deduplication, and channel access failures with MCP fixtures.
- [x] Test standalone discussion lookup, filters, and configured ChatGPT endpoint access with MCP fixtures.
- [x] Test deeper discussion pagination, conversation grouping and ranking, reply and neighbor context, coverage counts, and unavailable history.
- [x] Test inbound interpretation of community sentiment, trading terminology, and item references with mock conversations and partial channel coverage.
- [x] Test profile calculations and coverage with MCP fixtures. Rerun the historical, provider-disagreement, and exact-UAID scenarios with the packaged inbound skill.
- [x] Verify both skills use the shared item profile and apply the same assessment guide.
- [x] Batch item metadata and share cached market and reseller requests while retrieving independent trade data concurrently.
- [x] Use an optional local MCP proxy pool for Rolimon's and RoUtility. Keep the credentialed list in the ignored `tools/mcp/proxies.txt`. Reuse the working route and honor provider cooldowns when failing over.
- [x] Let RoUtility trade-ad scans use the per-request timeout for each page and preserve completed pages when a request times out.
- [ ] Measure end-to-end latency again as new data sources and analytics are added.

## Extension trade picker

- [x] Show Rolimon’s and RoUtility values on selected items, with native RAP and Roxol indicators on the inventory tiles.
- [x] Align provider values, demand, trend, and sales controls inside selected offer slots. Verify desktop and narrow layouts and control previews with an Edge fixture.

## Extension trade notifications

- [x] Port Nevos's opt-in desktop alerts for inbound, declined outbound, and completed trades. Add a test notification in Roxol settings.
- [x] Seed trade lists on first use, persist deduplication across worker restarts, and suppress alerts for cancellations made in the same browser.
- [x] Open the corresponding Roblox Trades tab from an alert and select the trade when its row is loaded.
- [x] Verify notification delivery with fixtures and check the settings at desktop and narrow widths in Edge.
- [x] Skip the duplicate account lookup on idle notification polls while retaining the 30-second cadence and rechecking new trade IDs and queued alerts.
- [x] Send an inbound trade embed to a Discord webhook saved in the popup when the notifier detects a new inbound trade. Show Rolimon’s, RoUtility, and RAP gain or loss.
- [x] Send a sample inbound embed from the test notification button when a webhook URL is entered.
- [x] Let users save a Grok Bot routine URL and key, grant access to its host, and send new inbound trade baskets to the routine with independent delivery retries.
- [x] Open Grok Bot setup in Roxol's settings tab so the browser permission prompt cannot interrupt the toolbar popup's save, and show saved status in both views.
- [ ] Verify alert delivery from actual trade activity in a signed-in Roblox session.

## Deal watcher

- [x] Import the existing Roblox Limited deal watcher with its Edge monitoring, dashboard, Discord alerts, and Windows launchers.

## Extension Avatar Editor

- [x] Port RoValra's item search to the Roblox Avatar Editor.
- [x] Port RoValra's multi-equip so regular item clicks can stack accessories and layered clothing.
- [x] Verify search and multi-equip with an Avatar Editor fixture in Edge at desktop and narrow widths.
- [ ] Verify search placement and outfit saving in a signed-in Roblox session.

## Extension Marketplace 3D previews

- [x] Port RoValra's 3D item-page renderer and hover try-on with popup switches.
- [x] Use RoValra's 3D and close icons in Roblox's thumbnail controls.
- [x] Carry over RoValra's hover timing, item-specific camera, animation cycling, and hold-to-rotate button.
- [x] Use RoValra's catalog lookup, signed-in asset delivery, and original loading condition for hover.
- [x] Wait for a deliberate Marketplace hover before loading 3D assets, share matching in-flight asset requests, and honor Roblox rate-limit cooldowns.
- [x] Verify item rendering, rotation, and popup switches in Edge.
- [ ] Verify outfit rendering with a signed-in Roblox account and protected avatar meshes.

## Development order

1. Update existing MCP tools and deterministic analytics.
2. Implement UAID risk screening.
3. Implement community discussion retrieval.
4. Create shared item-assessment instructions.
5. Update and test the inbound skill using the existing MCP tools.
6. Build the shared analytics module and item profile, then integrate and verify them in the inbound skill.
7. Implement inventory and owner lookup.
8. Create and test the outbound skill using the shared item profile.
9. Optimize performance.
