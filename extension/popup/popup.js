const form = document.querySelector("form");
const controls = [...form.querySelectorAll("select, input[type=checkbox]")];
const groups = form.querySelectorAll("[data-feature]");
const settingsStatus = document.querySelector("#settings-status");
const pageStatus = document.querySelector("#page-status");
const notificationStatus = document.querySelector("#notification-status");
const testNotification = document.querySelector("#test-notification");
let preferences;
let onTrades = false;

function showSettingsError(message) {
  settingsStatus.hidden = !message;
  settingsStatus.textContent = message;
}

function renderControl(control) {
  if (control.type === "checkbox") control.checked = preferences[control.name];
  else control.value = preferences[control.name];
}

function renderPageStatus() {
  pageStatus.hidden = !onTrades || preferences?.enabled !== true;
}

let loaded = true;
RoxolPreferences.watch((next) => {
  preferences = next;
  for (const control of controls) {
    renderControl(control);
    control.disabled = !loaded || (control.name === "marketplace3DHover" && !next.marketplace3D);
  }
  for (const group of groups) group.disabled = !next.enabled;
  testNotification.disabled = !loaded;
  renderPageStatus();
}, () => {
  loaded = false;
  showSettingsError("Roxol couldn't load your preferences.");
});

function showNotificationStatus(message) {
  notificationStatus.hidden = !message;
  notificationStatus.textContent = message;
}

const notificationsBlocked = "Desktop notifications are blocked in this browser.";
void chrome.notifications.getPermissionLevel().then((permission) => {
  if (permission !== "granted") showNotificationStatus(notificationsBlocked);
}).catch(() => {});

testNotification.addEventListener("click", async () => {
  testNotification.disabled = true;
  try {
    if (await chrome.notifications.getPermissionLevel() !== "granted") {
      showNotificationStatus(notificationsBlocked);
      return;
    }
    await chrome.notifications.create("roxol-trade-test", {
      type: "basic",
      iconUrl: chrome.runtime.getURL("assets/roxol-128.png"),
      title: "Roxol trade notifications",
      message: "Your test notification is ready.",
    });
    showNotificationStatus("Test notification sent.");
  } catch {
    showNotificationStatus("Roxol couldn't send a test notification.");
  } finally {
    testNotification.disabled = !loaded;
  }
});

form.addEventListener("change", async ({ target: control }) => {
  if (!controls.includes(control)) return;
  const value = control.type === "checkbox" ? control.checked : control.value;
  try {
    await chrome.storage.local.set({ [control.name]: value });
    showSettingsError("");
  } catch {
    renderControl(control);
    showSettingsError("Roxol couldn't save this preference.");
  }
});

const proofToken = document.querySelector("#discord-proof-token");
const proofTokenKey = "discordProofToken";
void chrome.storage.local.get(proofTokenKey).then((settings) => {
  proofToken.value = settings[proofTokenKey] ?? "";
  proofToken.disabled = false;
}).catch(() => showSettingsError("Roxol couldn't load the proof token."));
proofToken.addEventListener("change", async () => {
  try {
    const value = proofToken.value.trim();
    if (value) await chrome.storage.local.set({ [proofTokenKey]: value });
    else await chrome.storage.local.remove(proofTokenKey);
    showSettingsError("");
  } catch {
    showSettingsError("Roxol couldn't save the proof token.");
  }
});

async function showTradeTabStatus() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) return;

  const reply = await chrome.tabs.sendMessage(tab.id, { type: "roxol:trade-page-status" });
  onTrades = reply?.ready === true;
  renderPageStatus();
}

document.querySelector("#open-trades").href = ROBLOX_TRADES_URL;
// Most tabs do not have a Roxol content script.
void showTradeTabStatus().catch(() => {});
