(() => {
  if (!/^\/(?:[^/]+\/)?my\/avatar\/?$/i.test(location.pathname)) return;

  const listSelector = "ul.item-cards-stackable";
  const filteredClass = "roxol-avatar-filtered";
  const search = document.createElement("div");
  search.className = "roxol-avatar-search";
  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "Search avatar items";
  input.setAttribute("aria-label", input.placeholder);
  const status = document.createElement("div");
  status.className = "roxol-avatar-search-status";
  status.setAttribute("role", "status");
  search.append(input, status);

  let pane;
  let list;
  let category;
  let frame;

  function cardName(card) {
    const name = card.querySelector("[data-item-name], .item-card-name");
    const link = card.querySelector(".item-card-thumb-container, a[href*='/catalog/']");
    return name?.dataset.itemName || name?.title || name?.textContent.trim() ||
      link?.title || link?.getAttribute("aria-label") || link?.textContent.trim() ||
      card.querySelector("img[alt]")?.alt || "";
  }

  function filterCards() {
    const term = input.value.trim().toLowerCase();
    let matches = 0;
    for (const card of list?.children || []) {
      if (!card.matches("li.list-item, li.item-card")) continue;
      const name = cardName(card);
      const visible = !term || !name || name.toLowerCase().includes(term);
      card.classList.toggle(filteredClass, !visible);
      if (visible) matches++;
    }
    const message = term && !matches ? "No matching items on this page." : "";
    if (status.textContent !== message) status.textContent = message;
  }

  function refresh() {
    frame = undefined;
    const root = document.getElementById("avatar-react-container");
    const activeList = Array.from(root?.querySelectorAll(listSelector) || [])
      .find((candidate) => candidate.getClientRects().length > 0);
    const activePane = activeList?.closest(".tab-pane, [role='tabpanel']") ||
      activeList?.parentElement;
    const activeCategory = location.hash || root?.querySelector(".breadcrumb-container")?.textContent.trim();

    if (activeList !== list) {
      list?.querySelectorAll(`.${filteredClass}`).forEach((card) => card.classList.remove(filteredClass));
      list = activeList;
    }
    if (activePane !== pane || activeCategory !== category) {
      input.value = "";
      pane = activePane;
      category = activeCategory;
    }
    if (pane) {
      if (search.parentElement !== pane) pane.prepend(search);
      filterCards();
    } else {
      search.remove();
    }
  }

  function scheduleRefresh() {
    frame ??= requestAnimationFrame(refresh);
  }

  input.addEventListener("input", filterCards);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") event.preventDefault();
    if (event.key === "Escape" && input.value) {
      input.value = "";
      filterCards();
    }
  });
  window.addEventListener("hashchange", scheduleRefresh);
  const observer = new MutationObserver((changes) => {
    if (changes.some(({ target, type }) => {
      if (search.contains(target)) return false;
      if (type !== "attributes") return true;
      return target.matches("ul.item-cards-stackable, .tab-pane, [role='tabpanel']") ||
        Boolean(target.closest(listSelector) && !target.matches("li.list-item, li.item-card"));
    })) scheduleRefresh();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "hidden", "style", "data-item-name", "title", "alt", "aria-label"]
  });
  refresh();
})();
