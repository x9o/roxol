# Roxol outbound trading improvement plan

## Outcome

A request to upgrade or downgrade an inventory into High or Amazing demand can start with a Roblox username or user ID. Roxol scans public inventory, checks ad terms, and ranks proposals for manual review using item quality, OP, and comparable trades. Exact-copy checks come last and can add a brief footnote about executing a ranked offer. Preserve target-first, named-partner, and supplied-shortlist workflows. Run a bounded scan on demand or through a separately requested schedule. Keep session-backed eligibility and hold checks for a later project.

## Current behavior

- `get_player_inventory` resolves exact usernames and returns paged copies, UAIDs, reported holds, and source status. Its optional market view joins prices and demand from the shared Rolimon’s feed.
- `find_outbound_partners` requires a named partner or target asset. It already reports unchecked accounts and source coverage. Target-first partner snapshots are filtered to the target.
- `search_limiteds` supports Rolimon’s demand tiers. `search_trade_ads` supports item, value, age, direction-tag, and inventory filters. Its tags describe the advertiser’s request.
- `build_outbound_candidates` defaults to one receive copy and supports exact multi-item requests today. `get_trade_context` already reports exact, same-shape, and nearby proof coverage and identifies unparsed results.
- The Grokbot trial reported inventory 403s, proof search 429s, demand scan timeouts, and too many chained lookups. These are replay inputs from that report.

## Implementation checklist

### 1. Document the fallback and baseline the trial

- [x] Review the supplied Grokbot run against the repository and record the gaps and acceptance criteria.
- [x] Update the outbound skill to route no-target requests through inventory-first discovery. Until MCP support ships, document how to resolve the account, seed eligible items with `search_limiteds` and recent ads, check both inventories, and pass complete `receiveAssetIds` for splits. Use available tools and disclose any coverage gap that changes the result.
- [x] Capture a replay fixture from the reported scenario and record the baseline number of MCP calls, upstream requests by provider, proof images opened, elapsed time, and checked versus discovered accounts. Use repeatable fixtures for before-and-after comparisons and record cold and warm runs separately.

#### Baseline

Run `node tools/mcp/outbound-replay.test.mjs` from the workspace root. It exercises the current MCP server with mocked providers and manually seeded baskets from the report. The standalone run recorded:

| Measure | Cold cache | Warm cache |
| --- | ---: | ---: |
| MCP tool calls | 24 | 24 |
| Mocked upstream requests | 78 | 1 |
| Elapsed time | 139 ms | 58 ms |
| Proof images retrieved | 1 | 1 |
| Inventory leads checked / discovered | 4 / 8 | 4 / 8 |

Cold requests by provider were Rolimon’s 28 (8 API, 20 web), Roblox 20 (1 Catalog, 19 Economy), RoUtility 24, Rotility 1, and Discord 5 (4 search, 1 CDN). The warm pass made one Discord CDN request. Lead counts are summed across target searches plus the ad-only lookup, so accounts can appear under multiple targets. The warm cache was reused in the same process.

The fixture reproduced Value OP of 0, 0, and 2,000 across the three observed baskets. It also exercised xevokr’s 403, Discord search 429, and a separate post-cache refresh that returned 403 for owfang. The proof image was a synthetic attachment for counting retrievals. The elapsed times measure local replay, and the transcript contains no complete Grokbot call trace for a direct comparison. The replay leaves the demand timeout and proof parsing checks for the later reliability work.

### 2. Enrich the inventory snapshot

- [x] Extend `get_player_inventory` with an opt-in market view joined against shared item data. Return asset ID, item name, observed quantity, exact copy IDs, hold status, assigned Value, RAP, Rolimon’s demand tier, pricing basis, and source timestamps. Resolve identity once and reuse the same snapshot across pages. Keep private, partial, unavailable, and empty inventories distinguishable.
- [x] Use known demand tiers for discovery. Keep the separate observed trading-demand score and its coverage status available for finalists. Missing or timed-out scores can leave the known tier as the available evidence. Unknown tiers fail an explicit High/Amazing filter, and RAP-only adds require an explicit allowance when they would otherwise fail the filter.

Set `includeMarket` when calling `get_player_inventory`. For later pages, pass the returned `snapshotId` and `page` within five minutes. For demand discovery, pass `demand` and set `includeMarketEvidence` to `false` in `search_limiteds`. `get_item_profile` reports the published tier and the observed trade rating with their respective coverage. Pass `receiveDemand` to `build_outbound_candidates` to check each receive item. For exact baskets, `allowRapOnlyAdds` permits secondary RAP-only items outside the requested tiers, using `targetAssetId` or the first receive item as the primary item.

### 3. Discover partners and build baskets

- [x] Add an explicit inventory-first mode to `find_outbound_partners` with username or user ID, optional receive demand tiers, direction, and OP budget. Start with ads whose exact wants the trader can cover, then consider compatible tag-only ads and a bounded set of eligible owner leads when more coverage is useful. Deduplicate counterparties and reuse snapshots. Return source, age, checked and unchecked counts, and the limit or continuation responsible for any truncation.
- [x] Add consistent receive-side demand and direction handling to discovery, ad search, and the builder. Define the receive side as the trader’s side across the outbound workflow and translate advertiser tags at the ad boundary. Classify more copies received as a downgrade and fewer as an upgrade. For equal copy counts, expose any supported demand improvement separately from consolidation, including a High-to-Amazing 1-for-1.
- [x] Let `build_outbound_candidates` opt in to automatic baskets of up to four copies per side, keeping existing one-copy defaults and exact-basket semantics. Seed from advertised baskets and enumerate viable combinations within the price window under a deterministic work limit. Apply demand per receive item, use distinct UAIDs, exclude reported holds, and retain existing Robux fee, cap, and OP math. Show whether limits cut off viable search space.
- [x] Evaluate advertised wants against the proposed give basket. Preserve explicit wants, repeated quantities, advertised adds, and Robux terms. Keep broad preference matches and exact matches distinguishable. Surface ad-only leads as conditional when inventory evidence is unavailable.

Call `find_outbound_partners` with `mode: "inventory_first"` and either `myUsername` or `myUserId`. Set `receiveDemand`, `tradeDirection`, and `maxOverpay` as needed. The OP window defaults to zero on Rolimon's assigned Value with RAP for unvalued items. The ad scan checks up to 50 eligible ads across the two providers and can supplement them with owner pages for up to eight eligible assets. Coverage includes the ad snapshot, provider statuses, account counts, and owner scan limits. Review `conditionalBaskets` for ads whose offered items lack inventory evidence.

Use `automaticBaskets: true` and supply partner `ads` to seed the builder. Check `searchWork` for the per-stage work cap and `resultTruncated` when the response omits qualifying results. Use `tradeDirection` for the trader's perspective in all three tools. Ad search also supports its existing advertiser-side `direction` filter. An equal-count basket improves demand when all tiers are known and sorted receive tiers are at least as high as the respective give tiers, with at least one higher.

### 4. Refresh ad evidence and handle provider failures

- [ ] Refresh relevant ads in batches when their status or terms could change the offer. Distinguish an active ad, a removed ad, and a provider failure. Record when the ad was observed.
- [ ] On inventory 403s, preserve the last good observation with its age and validate the account identity of any public fallback. Keep stale observations conditional and honor explicit private inventory results.
- [ ] Reuse existing Discord cooldown handling where applicable. Respect `Retry-After` within a bounded request budget, share cooldown and cached results across matching lookups, and return usable partial results when a provider remains unavailable. Test failures separately from a successful search that finds zero matches.

### 5. Improve proof coverage and rank offers

- [ ] Classify unparsed mid-tier proof failures before changing the parser. Improve structured indexing for supported exact baskets, including repeated copies, direction, completion, and gross and fee-adjusted Robux. Keep exact and nearby comparisons distinct. Use indexed evidence to prioritize images and retain direct screenshot review for any proof used as a verified benchmark.
- [ ] Fetch detailed trade context for distinct shortlisted baskets, share item evidence across offers, and open only proof images that can change ranking or OP. Present a supported opening and a separately supported maximum when available within the trader’s cap.

### 6. Check exact copies last and package the skill

- [ ] Finalize the market verdict, ranking, and OP before checking exact UAIDs. Check copy history and refresh intended copies only for offers being presented. Batch refreshes by account and distinguish observed copies, copies missing from a complete fresh snapshot, and copies unconfirmed after a partial or failed refresh. Require matching account and copy IDs for any fallback. Keep the verdict, ranking, and OP fixed across UAID outcomes. If a finding affects execution, mention it in one brief footnote after the offer.
- [ ] Update the repo skill and installable ZIP. Verify the package resolves its shared references and test inventory-first, target-first, named-partner, and supplied-shortlist requests. Offers remain proposals for manual review.

## Acceptance and verification

- [x] Replay the reported Morteamori inventory using historical fixture data. Discover the 8k + 6k and 10k + 4k Amazing splits at zero Value OP and the 12k Amazing 1-for-1 at 2k Value OP without a target or exact receive basket. Verify the leading offers give BIA by itself, and strict receive demand excludes the ad with an unknown-demand add. Verify the exact-basket RAP-only add exception and that an unavailable inventory yields an ad-only basket without receive UAIDs.
- [ ] Replay the same ranked offers with confirmed, missing, flagged, and unavailable UAID evidence. Verify that the verdict, ranking, and OP stay fixed and that any copy-specific execution note appears at the end.
- [ ] Replay the reported inventory failures. A successful owfang observation followed by 403 retains dated, conditional evidence. A xevokr lookup that never succeeds supplies no verified copies. Cover missing copies after a successful fresh refresh, duplicate UAIDs, holds, repeated quantities, stale ads, proof 429, demand timeout, and bounded continuation or truncation.
- [ ] Verify regressions with `node tools/mcp/server.test.mjs`. Run `node tools/mcp/search-limiteds.test.mjs` for search changes and `npm.cmd test --prefix tools/mcp` for shared MCP changes. Use a focused public smoke check for newly used upstream behavior. The live market can return different partners than the replay fixture.
- [ ] Compare with the recorded baseline. Verify that inventory-first needs no manual target seeding or per-add inventory calls, proof images are limited to the shortlist, and saved calls do not hide viable fixtures or source gaps. Log the timings and call counts from both runs.

## Progress log

| Date | Completed | Evidence |
| --- | --- | --- |
| 2026-12-05 | Reviewed current outbound tools and skill, created the phased tracker, and linked it from the Roxol 1.0 checklist. | Repository review and supplied Grokbot transcript. Implementation and replay remain open. |
| 2026-12-05 | Completed step 1. Documented and packaged the fallback, and measured the current workflow. | `node tools/mcp/outbound-replay.test.mjs`, all existing MCP fixture files, and ZIP link checks passed. |
| 2026-12-05 | Completed step 2 in `Enrich outbound inventory snapshots and demand filters`. | The MCP suite verified snapshot continuation, separate inventory and market outages, feed-only discovery, missing observed trade ratings, and explicit RAP-only add exceptions. |

Check off each task after its verification passes. Add the date, commit, and fixture or live-check result to this log, and update the corresponding entry in [the Roxol 1.0 plan](roxol-1.0-plan.md) in the same commit.
