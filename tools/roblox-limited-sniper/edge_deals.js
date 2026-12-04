((assetIds, minimumDiscount) => {
    const rolimons = location.hostname === "www.rolimons.com";
    const routility = location.hostname === "routility.io";
    if (location.pathname !== "/deals" || (!rolimons && !routility) || !document.body) {
        return null;
    }

    const valueControl = rolimons
        ? document.querySelector("#deal-calculation-option-value")
        : [...document.querySelectorAll('.fd-by button[role="tab"]')]
            .find(button => button.textContent.trim() === "Value");
    if (!valueControl) return null;

    const valueSelected = () => rolimons
        ? valueControl.checked && valueControl.parentElement.classList.contains("active")
        : valueControl.getAttribute("aria-selected") === "true";
    if (!valueSelected()) {
        (rolimons ? valueControl.closest("label") : valueControl).click();
        if (!valueSelected()) return null;
    }

    const custom = rolimons
        ? document.querySelector("#deal-custom-percentage")
        : document.querySelector('input[aria-label="Hide deals below this percent"]');
    if (!custom) return null;
    if (rolimons && document.querySelector("#filter-category-dropdown-text")?.textContent.trim() !== "Custom %") {
        document.querySelector('[data-category="filter_below_custom_percent"]')?.click();
    }

    // The page admits the lowest configured threshold. Python applies each item's exact rule.
    const filterValue = String(minimumDiscount);
    const filterReady = () => custom.value === filterValue && (!rolimons
        || document.querySelector("#filter-category-dropdown-text")?.textContent.trim() === "Custom %");
    if (!filterReady()) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(custom, filterValue);
        custom.dispatchEvent(new Event("input", { bubbles: true }));
        custom.dispatchEvent(new Event("change", { bubbles: true }));
        if (!filterReady()) return null;
    }

    const watchlist = new Set(assetIds.map(String));
    const selector = rolimons ? '.mix_item a[href*="/catalog/"]' : 'a.fd-t[href*="/catalog/"]';
    const number = text => {
        const digits = text?.trim().replaceAll(",", "");
        return /^\d+$/.test(digits ?? "") ? Number(digits) : null;
    };
    function readCard(card, assetId) {
        if (!card.getClientRects().length || getComputedStyle(card).visibility !== "visible") return null;
        if (routility && !/\bunder value\b/i.test(card.querySelector(".pc")?.getAttribute("aria-label") ?? "")) {
            return null;
        }
        const stats = new Map();
        const labels = card.querySelectorAll(rolimons ? ".stat-header" : ".kv > div > span");
        for (const label of labels) {
            stats.set(label.textContent.trim(), label.nextElementSibling?.textContent);
        }
        const price = number(stats.get(rolimons ? "Price" : "Best Price"));
        const value = number(stats.get("Value"));
        const artwork = card.querySelector(rolimons ? "img.deal-image" : "img");
        const imageSource = artwork?.dataset.src || artwork?.currentSrc || artwork?.src;
        const imageUrl = imageSource && URL.canParse(imageSource, document.baseURI)
            ? new URL(imageSource, document.baseURI)
            : null;
        return price > 0 && value > 0
            ? [assetId, price, value, imageUrl?.protocol === "https:" ? imageUrl.href : null]
            : null;
    }

    function scan() {
        const rows = [];
        for (const card of document.querySelectorAll(selector)) {
            const assetId = card.getAttribute("href").match(/\/catalog\/(\d+)(?:[/?#]|$)/)?.[1];
            if (!watchlist.has(assetId)) continue;
            const row = readCard(card, assetId);
            if (row) rows.push(row);
        }
        return rows;
    }

    let previous;
    function publish() {
        const reload = rolimons && !!document.querySelector("#timeout_dialog.show");
        const ready = !reload && valueSelected() && filterReady();
        const rows = ready ? scan().sort() : [];
        const serialized = JSON.stringify({ ready, rows, reload });
        if (serialized !== previous) {
            previous = serialized;
            edgeDealsRecord(serialized);
        }
    }

    const observer = new MutationObserver(publish);
    observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class", "style", "href", "src", "srcset", "data-src", "hidden", "aria-label", "aria-selected", "value"],
    });
    document.addEventListener("input", publish);
    document.addEventListener("change", publish);
    document.addEventListener("load", publish, true);
    setInterval(() => edgeDealsRecord(JSON.stringify({ heartbeat: true })), 5000);
    publish();
    return { basis: "Value", threshold: custom.value };
})
