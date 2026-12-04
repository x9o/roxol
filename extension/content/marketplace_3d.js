(() => {
  const { routeOf, keyOf } = RoxolTargets;
  const cardSelector = ".item-card-container, .catalog-item-container, [data-testid='item-card'], .item-card";
  const thumbSelector = ".item-card-thumb-container, .item-card-thumb, .thumbnail-2d-container";
  const detailSelector = ".thumbnail-holder, [data-testid='item-thumbnail']";
  const buttonSelector = ".thumbnail-button-container";
  const icons = {
    open: "M440-181 240-296q-19-11-29.5-29T200-365v-230q0-22 10.5-40t29.5-29l200-115q19-11 40-11t40 11l200 115q19 11 29.5 29t10.5 40v230q0 22-10.5 40T720-296L520-181q-19 11-40 11t-40-11Zm0-92v-184l-160-93v185l160 92Zm80 0 160-92v-185l-160 93v184ZM80-680v-120q0-33 23.5-56.5T160-880h120v80H160v120H80ZM280-80H160q-33 0-56.5-23.5T80-160v-120h80v120h120v80Zm400 0v-80h120v-120h80v120q0 33-23.5 56.5T800-80H680Zm120-600v-120H680v-80h120q33 0 56.5 23.5T880-800v120h-80ZM480-526l158-93-158-91-158 91 158 93Z",
    close: "m256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z",
  };
  let app;
  let loadingApp;
  let preferences;
  let active;
  let hover;
  let hoverTimer;
  let detailButton;
  let detailKey;
  let scheduled;

  function button(label) {
    const control = document.createElement("button");
    control.type = "button";
    control.className = "roxol-3d-button roxol-button";
    control.textContent = label;
    return control;
  }

  function setDetailToggle(open) {
    const label = open ? "Close 3D preview" : "Try on in 3D";
    detailButton.setAttribute("aria-pressed", String(open));
    detailButton.setAttribute("aria-label", label);
    detailButton.title = label;
    detailButton.querySelector("path").setAttribute("d", open ? icons.close : icons.open);
  }

  function clearPreview() {
    if (!active) return;
    active.abort.abort();
    app?.stop();
    active.overlay.remove();
    active.thumbnail.classList.remove("roxol-3d-parent");
    setDetailToggle(false);
    active = undefined;
  }

  function loadApp() {
    loadingApp ??= import(chrome.runtime.getURL("content/marketplace_3d_renderer.mjs"))
      .then((module) => { app = module; return module; })
      .catch((error) => { loadingApp = undefined; throw error; });
    return loadingApp;
  }

  function clearHover() {
    clearTimeout(hoverTimer);
    hover = undefined;
    app?.hoverPreview.stop();
  }

  async function preview(target, thumbnail) {
    if (!preferences?.enabled || !preferences.marketplace3D) return;
    if (active?.thumbnail === thumbnail && active.key === keyOf(target)) return;
    clearHover();
    clearPreview();
    const abort = new AbortController();
    const overlay = document.createElement("div");
    overlay.className = "roxol-3d-overlay roxol-3d-detail";
    const status = document.createElement("span");
    status.className = "roxol-3d-status";
    status.setAttribute("role", "status");
    status.textContent = "Loading 3D…";
    const viewport = document.createElement("div");
    viewport.className = "roxol-3d-viewport";
    overlay.append(viewport, status);
    thumbnail.classList.add("roxol-3d-parent");
    thumbnail.append(overlay);
    active = { abort, overlay, thumbnail, key: keyOf(target) };
    setDetailToggle(true);
    try {
      const renderer = await loadApp();
      if (abort.signal.aborted) return;
      const rotate = await renderer.show(target, viewport, { signal: abort.signal });
      if (abort.signal.aborted) return;
      status.remove();
      overlay.classList.add("roxol-3d-ready");
      const left = button("↶");
      const right = button("↷");
      left.setAttribute("aria-label", "Rotate avatar left");
      right.setAttribute("aria-label", "Rotate avatar right");
      left.addEventListener("click", () => rotate(-Math.PI / 8));
      right.addEventListener("click", () => rotate(Math.PI / 8));
      const controls = document.createElement("div");
      controls.className = "roxol-3d-controls";
      controls.append(left, right);
      overlay.append(controls);
    } catch (error) {
      if (abort.signal.aborted) return;
      console.warn("Roxol 3D preview failed", error);
      status.textContent = "3D preview unavailable";
    }
  }

  function cardPreview(event) {
    if (!["catalog", "detail"].includes(routeOf(location.href)?.page) ||
        !preferences?.enabled || !preferences.marketplace3D || !preferences.marketplace3DHover ||
        active || event.pointerType === "touch") return;
    const thumbnail = event.target.closest?.(".item-card-thumb-container") || event.target.closest?.(thumbSelector);
    if (!thumbnail || thumbnail === hover?.thumbnail || thumbnail.contains(event.relatedTarget)) return;
    const card = thumbnail.closest(cardSelector);
    const anchor = thumbnail.closest("a[href]") || card?.closest("a[href]") ||
      card?.querySelector("a[href*='/catalog/'], a[href*='/bundles/']");
    const route = anchor?.origin === location.origin && routeOf(anchor.href);
    if (route?.page !== "detail") return;
    clearHover();
    const candidate = { thumbnail, pathname: location.pathname };
    const href = anchor.href;
    hover = candidate;
    const isCurrent = () => hover === candidate && thumbnail.isConnected &&
      candidate.pathname === location.pathname && anchor.href === href &&
      preferences.enabled && preferences.marketplace3D && preferences.marketplace3DHover;
    // Let the pointer pass over a thumbnail without loading its avatar or assets.
    hoverTimer = setTimeout(async () => {
      try {
        if (isCurrent()) {
          const renderer = await loadApp();
          if (isCurrent()) {
            await renderer.hoverPreview.enter(thumbnail, href, route);
            return;
          }
        }
      } catch {
        // Keep the native thumbnail when loading a preview fails.
      }
      if (hover === candidate) clearHover();
    }, 250);
  }

  function refresh() {
    scheduled = undefined;
    const route = routeOf(location.href);
    const allowed = preferences?.enabled && preferences.marketplace3D &&
      (route?.page === "catalog" || route?.page === "detail");
    const key = allowed && route.page === "detail" ? keyOf(route) : undefined;
    if (active && (!allowed || !active.thumbnail.isConnected || active.key !== key)) clearPreview();
    if (hover && (!allowed || !preferences.marketplace3DHover || !hover.thumbnail.isConnected ||
        hover.pathname !== location.pathname)) clearHover();
    const thumbnail = key && document.querySelector(detailSelector);
    const container = key && document.querySelector(buttonSelector);
    if (detailKey === key && detailButton?.isConnected && detailButton.parentElement === container) return;
    if (active) clearPreview();
    detailButton?.remove();
    detailButton = undefined;
    detailKey = key;
    if (!thumbnail || !container) return;
    const toggle = button("");
    toggle.className = "enable-three-dee btn-control button-placement btn-control-md btn--width roxol-3d-toggle";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 -960 960 960");
    svg.setAttribute("aria-hidden", "true");
    svg.append(document.createElementNS(svg.namespaceURI, "path"));
    toggle.append(svg);
    toggle.addEventListener("click", (event) => {
      event.preventDefault();
      if (active) clearPreview();
      else void preview(route, thumbnail);
    });
    detailButton = toggle;
    setDetailToggle(false);
    container.append(toggle);
  }

  function scheduleRefresh() {
    scheduled ??= requestAnimationFrame(refresh);
  }

  document.addEventListener("pointerover", cardPreview);
  document.addEventListener("pointerout", (event) => {
    const thumbnail = hover?.thumbnail;
    if (thumbnail?.contains(event.target) && !thumbnail.contains(event.relatedTarget) &&
        !app?.hoverPreview.isRotateButton(event.relatedTarget)) {
      clearHover();
    }
  });
  window.addEventListener("popstate", scheduleRefresh);
  window.navigation?.addEventListener("currententrychange", scheduleRefresh);
  const observer = new MutationObserver(scheduleRefresh);
  observer.observe(document.body, { subtree: true, childList: true });
  RoxolPreferences.watch((next) => {
    preferences = next;
    scheduleRefresh();
  });
})();
