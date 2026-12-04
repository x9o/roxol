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
  const notes = [];
  try {
    try {
      if (await chrome.notifications.getPermissionLevel() !== "granted") notes.push(notificationsBlocked);
      else {
        await chrome.notifications.create("roxol-trade-test", {
          type: "basic",
          iconUrl: chrome.runtime.getURL("assets/roxol-128.png"),
          title: "Roxol trade notifications",
          message: "Your test notification is ready.",
        });
        notes.push("Test notification sent.");
      }
    } catch {
      notes.push("Roxol couldn't send a test notification.");
    }
    const typed = inboundWebhook.value.trim();
    const endpoint = RoxolInboundWebhook.url(typed);
    if (!typed) notes.push("Add an inbound webhook to send a test embed.");
    else if (!endpoint) notes.push("Enter a Discord webhook URL to send a test embed.");
    else if (await RoxolInboundWebhook.post(endpoint, RoxolInboundWebhook.sample())) notes.push("Test embed sent.");
    else notes.push("Roxol couldn't send the test embed.");
    showNotificationStatus(notes.join(" "));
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

const inboundWebhook = document.querySelector("#inbound-webhook");
const webhookStatus = document.querySelector("#webhook-status");
const webhookKey = "inboundWebhookUrl";

function showWebhookStatus(message) {
  webhookStatus.hidden = !message;
  webhookStatus.textContent = message;
}

void chrome.storage.local.get(webhookKey).then((settings) => {
  inboundWebhook.value = settings[webhookKey] ?? "";
  inboundWebhook.disabled = false;
}).catch(() => showSettingsError("Roxol couldn't load the inbound webhook."));

inboundWebhook.addEventListener("change", async () => {
  const value = inboundWebhook.value.trim();
  inboundWebhook.value = value;
  if (!value) {
    try {
      await chrome.storage.local.remove(webhookKey);
      showWebhookStatus("");
      showSettingsError("");
    } catch {
      showSettingsError("Roxol couldn't save the inbound webhook.");
    }
    return;
  }
  const normalized = RoxolInboundWebhook.url(value);
  if (!normalized) {
    showWebhookStatus("Enter a Discord webhook URL, or clear this field.");
    return;
  }
  try {
    await chrome.storage.local.set({ [webhookKey]: normalized });
    inboundWebhook.value = normalized;
    showWebhookStatus("");
    showSettingsError("");
  } catch {
    showSettingsError("Roxol couldn't save the inbound webhook.");
  }
});

const grokBotUrl = document.querySelector("#grok-bot-url");
const grokBotToken = document.querySelector("#grok-bot-key");
const saveGrokBot = document.querySelector("#save-grok-bot");
const removeGrokBot = document.querySelector("#remove-grok-bot");
const grokBotStatus = document.querySelector("#grok-bot-status");
const grokBotKey = RoxolGrokBotWebhook.key;
const inToolbarPopup = chrome.extension.getViews({ type: "popup" }).includes(window);

document.querySelector("#grok-bot-setup").hidden = !inToolbarPopup;
document.querySelector("#grok-bot-fields").hidden = inToolbarPopup;
document.querySelector("#open-grok-bot-settings").addEventListener("click", () => {
  void chrome.runtime.openOptionsPage().catch(() => showGrokBotStatus("Roxol couldn't open its settings tab."));
});

function showGrokBotStatus(message) {
  grokBotStatus.hidden = !message;
  grokBotStatus.textContent = message;
}

function renderGrokBot(destination) {
  grokBotUrl.value = destination?.url ?? "";
  grokBotToken.value = destination?.token ?? "";
  removeGrokBot.disabled = !destination;
}

void chrome.storage.local.get(grokBotKey).then(async (saved) => {
  const destination = RoxolGrokBotWebhook.settings(saved[grokBotKey]);
  if (destination) {
    const allowed = await chrome.permissions.contains({ origins: [destination.origin] });
    showGrokBotStatus(allowed ? "Grok Bot webhook saved." : "Grok Bot webhook saved. Allow host access in settings.");
  } else {
    showGrokBotStatus("Grok Bot webhook is not configured.");
  }
  if (!inToolbarPopup) {
    renderGrokBot(destination);
    grokBotUrl.disabled = grokBotToken.disabled = saveGrokBot.disabled = false;
  }
}).catch(() => showGrokBotStatus("Roxol couldn't load the Grok Bot webhook."));

saveGrokBot.addEventListener("click", async () => {
  const destination = RoxolGrokBotWebhook.settings({ url: grokBotUrl.value, token: grokBotToken.value });
  if (!destination) {
    showGrokBotStatus("Enter the HTTPS POST URL and the key from your Grok Bot routine.");
    return;
  }
  const { origin, url, token } = destination;
  const canRemove = !removeGrokBot.disabled;
  saveGrokBot.disabled = removeGrokBot.disabled = true;
  try {
    if (!await chrome.permissions.request({ origins: [origin] })) {
      showGrokBotStatus("Allow access to the webhook host to save it.");
      return;
    }
    await chrome.storage.local.set({ [grokBotKey]: { url, token } });
    renderGrokBot(destination);
    showGrokBotStatus("Grok Bot webhook saved.");
  } catch {
    showGrokBotStatus("Roxol couldn't save the Grok Bot webhook.");
  } finally {
    saveGrokBot.disabled = false;
    if (canRemove) removeGrokBot.disabled = false;
  }
});

removeGrokBot.addEventListener("click", async () => {
  saveGrokBot.disabled = removeGrokBot.disabled = true;
  try {
    await chrome.storage.local.remove(grokBotKey);
    renderGrokBot(null);
    showGrokBotStatus("Grok Bot webhook removed.");
  } catch {
    removeGrokBot.disabled = false;
    showGrokBotStatus("Roxol couldn't remove the Grok Bot webhook.");
  } finally {
    saveGrokBot.disabled = false;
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
