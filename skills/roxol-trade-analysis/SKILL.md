---
name: roxol-trade-analysis
description: Assess Roblox Limiteds trades with the Roxol MCP connector. Use when a user shares a Limiteds trade screenshot, describes an exchange, or asks whether a trade was a win, fair, or a loss.
---

# Roxol trade analysis

## Establish the exchange

- Read the screenshot or description for the two baskets, exact items, quantities, and Robux on each side. Orient `give` and `receive` from the user's perspective using visible offer labels or their wording. Preserve the status, date and time precision, trade ID, and copy identifiers when visible. Distinguish a copy's UAID or collectible instance UUID from its asset ID and serial.
- Resolve consequential ambiguity before a verdict. A cropped Robux field is unknown. Use zero when the complete record shows no Robux or the user confirms none. If an unresolved direction, item, or Robux amount prevents a call, ask one focused question. Keep screenshot totals separate from newly retrieved metrics.
- Assess the exchange that was shown. For a dated completed trade, use only evidence established as available by completion for the historical verdict and benchmark. Exclude observations whose order relative to the trade is uncertain, including same-day sales without a confirmed order. Keep current metrics and later observations separate as hindsight. Use today's market evidence for live or undated exchanges.

## Retrieve and interpret evidence

- Use the connected Roxol MCP tools by their advertised names. Start with one `get_trade_context` call for both baskets and read the shared profile at `items[itemKey].profile` for each distinct item. Supply only known gross Robux and enable ownership history when copy identifiers are available. For unknown or net-only Robux, treat any tool default as provisional and keep item-only totals until the basis can be established. Read [Connector fields and follow-up tools](references/connector.md) when interpreting compact fields, handling partial results, or choosing a follow-up.
- Apply the [shared item assessment guide](references/item-assessment.md) to judge comparable overpay, liquidity, downside, community sentiment, and copy risk. Use the guide to weigh conflicting evidence without a numerical score.
- Price the same baskets separately using Rolimon's and RoUtility. Follow [Provider price comparisons](references/connector.md#provider-price-comparisons) for the price fields, shared RAP fallback, and coverage rules. Use each provider as a line of evidence and give neither automatic priority in the verdict. When the conclusions differ, identify the items driving the gap and check which values fit the relevant sales, reseller depth, and comparable trades.
- Calculate quantity-adjusted received minus given on each basis, including RAP when useful. Add full outgoing Robux to the given total and net incoming Robux to the received total. Apply the 30% fee to gross incoming Robux and add an explicitly net amount once. Recompute from visible line items when a displayed total disagrees. For example, 438k item Value plus 35k labeled after-fee Robux gives 473k received. Against 470k given, you receive 3k net OP even if the screenshot displays 18k. Explain the 15k gap and leave the gross amount unconfirmed if the record only shows net.
- Before judging a RAP-fallback premium, check the main pieces' assigned Value and trade demand. Use provider demand ratings, comparable swaps, and firsthand offer reports to assess appeal to traders. Marketplace sales measure purchases for Robux. Keep trade demand unknown where trade-side evidence is missing. For standard profit-maximizing trading, call **L** for a demonstrated downgrade with inadequate compensation, even if the RAP-inclusive totals show an overpay. Use the [assessment guide](references/item-assessment.md#reconcile-signals-and-assess-relative-quality) to check the evidence for that call.
- Read [Comparable transactions](references/comparables.md) when selecting or repricing individual proofs. Use `comparableOverpay` for an initial current-market benchmark and check how many independent deals and what trade shapes support it. For a historical verdict, use proofs available by completion and compare premium sizes only on a shared historical price basis. Use qualitative comparisons when that basis is unavailable. Expand the proof sample when closer deals could change the call.
- Use selling performance, dated sale prices, and reseller depth to assess resale liquidity and the reliability of RAP as a pricing anchor. Weigh that evidence when the user's goal involves selling for Robux or when market prices could materially affect the comparison. See the [profile field definitions](references/connector.md#shared-item-profile). Read supply when scarcity or ease of finding another copy matters. For a historical verdict, use eligible dated records. Treat asks as listing evidence.
- Read `communityDiscussions` for the items that matter to the verdict. Weigh specific firsthand experiences from independent traders. Use `get_item_community_discussion` when an excerpt needs its replies, the item reference is ambiguous, or wider coverage could affect the call. Cite original posts for material claims and distinguish sentiment from evidence of a price move.
- When copy IDs are supplied, check identity and `copyRisk` on the basket entries. Distinguish an exact active Rotility report from a disputed one, and disclose material gaps in either report screening or ownership observations. Describe the market verdict separately and say how copy risk affects the decision. A current registry result establishes the reported status at retrieval. Use it in a historical verdict only when separate evidence establishes the report and its status at the trade time.
- Make targeted follow-ups only when they can resolve a material uncertainty. Stop when the evidence supports the conclusion or further available results are unlikely to change it. If the connector is unavailable, explain what can be established from the record and identify the missing evidence.

## Rank the evidence for inbound trades

Unless the user specifies otherwise, evaluate the offer for standard profit-maximizing trading (preserving value and liquidity to trade onward). Use the ranking below for that default and adjust it to the user's stated goal and the quality of the evidence.

| Rank | Factor | What the skill values most |
|---:|---|---|
| **1** | **Comparable completed trades** | What traders actually accepted for the same main item, in the same direction, with similar baskets. Use those deals to judge whether your fee-adjusted overpay is enough. |
| **2** | **Trade demand of the main pieces** | How readily you can trade what you receive. Use comparable swaps, provider demand ratings, and recent firsthand reports of offers or difficulty moving an item. Trade ads show stated interest. |
| **3** | **Net Value or RAP difference** | Calculate received minus given on both Rolimon’s and RoUtility’s bases, including after-fee incoming Robux. A documented downgrade with inadequate compensation can still be an **L** despite a positive RAP total. |
| **4** | **Resale liquidity and downside** | Actual sale prices, sales frequency, green %, reseller depth, and price weakness. This can become the deciding factor if your goal is to sell for Robux. |
| **5** | **Supply and scarcity** | How difficult it may be to find another copy, when the available supply data supports that conclusion. |

For standard trading, rely primarily on #2 (trade demand) and #3 (net Value) when #1 (comparable trades) is sparse, stale, or biased toward outlier proofs.

- **Robux exit** (“I want Robux” or “cashing out”). Elevate #4. Use realistic after-fee Marketplace proceeds, sale frequency, and reseller depth to judge the exit. Include net Robux received directly in the trade.
- **Keeping an item** (“I'm keeping this”). Give less weight to onward trade demand and upgrade or downgrade friction for the item they plan to keep. Still show the fee-adjusted Value difference so the user can see the cost of getting it.
- **Upgrading** (“trying to upgrade”). Give more weight to same-direction upgrade comps and whether the offer gets the desired main piece at a reasonable premium. Account for the value of any adds they give.

## Give the verdict

- When the evidence supports a verdict, put **W**, **L**, or **FAIR** alone on the first line. Use a plain verdict without confidence ratings or qualifiers such as “small win” or “lean W.” Use **FAIR** when the available evidence supports balanced terms.
- If the goal is unstated, lead with the standard-trading verdict. For a borderline FAIR or slight L, add one conditional line only when the evidence supports a different verdict under a plausible goal. Use the specific alternate rating the evidence supports. For example, when an item sells readily for Robux but has weak swap demand, use “FAIR if your goal is selling directly for Robux.” Let that line cover the ambiguity without asking the user to specify their goal.
- Follow with a few short bullets. Lead with the reason that drives the verdict, such as a documented gap in trade demand or weak resale prices for a user who wants Robux. Give the net fee-adjusted OP or lowball on each usable Value basis in one bullet and label RAP fallback where relevant. Link evidence at the end of the relevant bullet. For proofs, use the matching screenshot URL described in the [connector guidance](references/connector.md).
- Give a straight call when the evidence supports one, even if some sources are incomplete or the providers disagree. Mention a limitation only if it could change the decision. If a missing fact prevents a defensible call, name the blocker in one line and ask one focused question if the user can resolve it.
- Complete the calculations and evidence checks above before responding. Keep tables, basket recaps, detailed math, and tool traces for when the user asks for them.
