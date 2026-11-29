const RoxolOverpay = (() => {
  const ui = RoxolMarketUI;
  const { element, tradingFigure: figure, tradingStat: stat } = ui;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
  const summaryNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

  async function showProof(trade, label) {
    const body = ui.showDialog(`Trade proof · ${label}`);
    const images = element("div", "roxol-proof-images");
    const status = element("p", "roxol-overpay-note", "Loading attachments…");
    status.setAttribute("role", "status");
    body.append(images, status, ui.link("Open original Discord post", trade.discordUrl, true));
    let unavailable = 0;
    for (const [index, url] of trade.attachments.entries()) {
      const result = await ui.request("proof-image", { url });
      if (!body.isConnected) return;
      if (result?.status !== "ok") {
        unavailable++;
        continue;
      }
      const image = element("img");
      image.src = result.src;
      image.alt = `Trade proof attachment ${index + 1} of ${trade.attachments.length}`;
      try {
        await image.decode();
        images.append(image);
      } catch {
        unavailable++;
      }
      if (!body.isConnected) return;
    }
    status.textContent = unavailable === trade.attachments.length ? "Proof attachments couldn’t be loaded."
      : unavailable ? "Some proof attachments couldn’t be loaded." : "";
    status.hidden = !unavailable;
  }

  function proofRow(trade) {
    const row = element("li", "roxol-overpay-trade");
    const details = element("div");
    const given = element("div", "roxol-overpay-basket");
    given.append(element("span", "", "Give "), trade.given);
    const received = element("div", "roxol-overpay-basket");
    received.append(element("span", "", "Receive "), trade.opposite);
    const label = Number.isFinite(Date.parse(trade.date)) ? date.format(new Date(trade.date)) : "View proof";
    const proof = trade.attachments.length
      ? element("button", "roxol-link roxol-proof-trigger", label)
      : ui.link(label, trade.discordUrl, true);
    if (trade.attachments.length) {
      proof.type = "button";
      proof.setAttribute("aria-label", `Open proof attachments for ${label}`);
      proof.addEventListener("click", () => void showProof(trade, label));
    }
    proof.classList.add("roxol-overpay-date");
    details.append(proof, given, received);
    const value = element("div", "roxol-overpay-trade-values");
    value.append(figure(trade.net));
    row.append(details, value);
    return row;
  }

  function render(content, data) {
    const rate = element("dl", "roxol-overpay-rate");
    rate.append(
      stat("Median OP", summaryNumber.format(data.median)),
      stat("Mean OP", summaryNumber.format(data.mean)),
    );
    const history = element("details", "roxol-overpay-history");
    const list = element("ul", "roxol-overpay-trades");
    history.append(element("summary", "", `Qualifying proofs (${ui.format(data.qualifyingProofCount)})`), list);
    history.addEventListener("toggle", () => {
      if (history.open && !list.childElementCount) {
        list.append(...data.trades.filter(({ net }) => net > 0).map(proofRow));
      }
    });
    content.append(rate, history);
  }

  function mount(assetId, listingName) {
    const panel = element("section", "roxol-market roxol-overpay clearfix item-info-row-container");
    const heading = element("h2", "roxol-overpay-label font-header-1 text-subheader text-label row-label", "Trade overpay");
    const content = element("div", "roxol-overpay-content row-content");
    const status = element("p", "roxol-overpay-note", "Loading trade proofs…");
    status.setAttribute("role", "status");
    content.append(status);
    panel.append(heading, content);

    async function refresh() {
      const data = await ui.request("overpay", { assetId, listingName });
      if (data?.status !== "ok") {
        const messages = {
          no_discord_token: "Add your Discord proof token in the Roxol toolbar popup, then refresh.",
          rate_limited: "Trade proofs are temporarily unavailable. Try again shortly.",
        };
        status.textContent = [401, 403].includes(data?.httpStatus)
          ? "Check your Discord proof token and access to Rolimon’s proof channel."
          : messages[data?.reason] ?? "Trade proofs are unavailable.";
        return;
      }
      if (data.median === null) {
        status.textContent = "No qualifying proofs.";
        return;
      }
      status.remove();
      render(content, data);
    }

    void refresh();
    return panel;
  }

  return { mount };
})();
