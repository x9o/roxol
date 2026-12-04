"use strict";

const byId = (id) => document.getElementById(id);
const editor = byId("editor");
const form = byId("edit-form");
let watchlist;
let watcherStatus;
let editIndex = null;
let pendingAction = false;
let pendingSave = false;
let statusRequest = 0;

async function request(path, data) {
  const options = data === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "The dashboard request failed.");
  return result;
}

function renderWatchlist() {
  const query = byId("search").value.trim().toLowerCase();
  const rows = byId("items");
  rows.replaceChildren();
  watchlist.items.forEach((item, index) => {
    if (![item.name, item.label, item.asset_id].some((value) => value.toLowerCase().includes(query))) return;
    const row = rows.insertRow();
    const identity = row.insertCell();
    identity.textContent = item.name;
    const details = document.createElement("small");
    details.textContent = item.label + " · " + item.asset_id;
    identity.append(details);
    row.insertCell().textContent = item.min_discount_percent === undefined
      ? watchlist.defaultDiscount + "% (default)" : item.min_discount_percent + "%";
    const edit = document.createElement("button");
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", "Edit " + item.name);
    edit.addEventListener("click", () => openEditor(index));
    row.insertCell().append(edit);
  });
  byId("count").textContent = query
    ? rows.rows.length + " of " + watchlist.items.length + " items"
    : watchlist.items.length + " items";
  if (!rows.rows.length) {
    const empty = rows.insertRow().insertCell();
    empty.colSpan = 3;
    empty.textContent = "No items match your search.";
  }
  byId("add").disabled = false;
  renderWatcher();
}

function openEditor(index) {
  editIndex = index;
  form.reset();
  const item = watchlist.items[index] || {};
  for (const input of form.querySelectorAll("input")) input.value = item[input.name] ?? "";
  byId("editor-title").textContent = index === null ? "Add item" : "Edit item";
  byId("discount-help").textContent = "Leave blank to use the default (" + watchlist.defaultDiscount + "%).";
  byId("delete-item").hidden = index === null;
  byId("delete-item").disabled = watchlist.items.length <= 1;
  byId("edit-error").textContent = "";
  editor.showModal();
}

async function saveItems(items) {
  if (pendingSave) return;
  pendingSave = true;
  byId("save").disabled = true;
  byId("delete-item").disabled = true;
  byId("edit-error").textContent = "";
  try {
    watchlist = await request("/api/watchlist", { items, revision: watchlist.revision });
    editor.close();
    renderWatchlist();
  } catch (error) {
    byId("edit-error").textContent = error.message;
  } finally {
    pendingSave = false;
    byId("save").disabled = false;
    byId("delete-item").disabled = watchlist.items.length <= 1;
  }
}

function renderWatcher() {
  if (!watcherStatus) return;
  const { running, stopping, code, mode, logs, revision } = watcherStatus;
  byId("status").textContent = stopping ? "Stopping…" : running
    ? "Running · " + (mode === "discord" ? "Discord alerts" : "Preview")
    : code ? "Watcher exited with code " + code + ". Check the log." : "Stopped";
  byId("start").disabled = running || pendingAction;
  byId("stop").disabled = !running || stopping || pendingAction;
  byId("mode").disabled = running || pendingAction;
  if (running) byId("mode").value = mode;
  byId("restart").textContent = running && watchlist && revision !== watchlist.revision
    ? "Watchlist saved. Stop and start the watcher to apply your changes." : "";
  const output = byId("logs");
  const message = logs.join("\n") || "No output yet.";
  if (output.textContent !== message) {
    const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 32;
    output.textContent = message;
    if (atEnd) output.scrollTop = output.scrollHeight;
  }
}

async function refreshStatus() {
  if (pendingAction) return;
  const ticket = ++statusRequest;
  try {
    const result = await request("/api/watcher");
    if (ticket !== statusRequest) return;
    watcherStatus = result;
    renderWatcher();
  } catch {
    if (ticket !== statusRequest) return;
    watcherStatus = null;
    byId("status").textContent = "Dashboard connection lost";
    byId("start").disabled = true;
    byId("stop").disabled = true;
  }
}

async function control(action) {
  statusRequest++;
  pendingAction = true;
  byId("watcher-error").textContent = "";
  renderWatcher();
  try {
    watcherStatus = await request("/api/watcher/" + action, { mode: byId("mode").value });
  } catch (error) {
    byId("watcher-error").textContent = error.message;
  } finally {
    pendingAction = false;
    renderWatcher();
  }
}

byId("search").addEventListener("input", () => { if (watchlist) renderWatchlist(); });
byId("add").addEventListener("click", () => openEditor(null));
byId("cancel").addEventListener("click", () => { if (!pendingSave) editor.close(); });
editor.addEventListener("cancel", (event) => { if (pendingSave) event.preventDefault(); });
byId("start").addEventListener("click", () => control("start"));
byId("stop").addEventListener("click", () => control("stop"));
const discordIds = byId("discord-user-ids");
const saveMentions = byId("save-mentions");

byId("mention-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  discordIds.disabled = saveMentions.disabled = true;
  byId("mention-status").textContent = "";
  byId("mention-error").textContent = "";
  try {
    const result = await request("/api/discord-mentions", { userIds: discordIds.value });
    discordIds.value = result.userIds.join("\n");
    byId("mention-status").textContent = "Saved for the next Discord alert.";
  } catch (error) {
    byId("mention-error").textContent = error.message;
  } finally {
    discordIds.disabled = saveMentions.disabled = false;
  }
});
discordIds.addEventListener("input", () => { byId("mention-status").textContent = ""; });
request("/api/discord-mentions").then((result) => {
  discordIds.value = result.userIds.join("\n");
}).catch((error) => {
  byId("mention-error").textContent = error.message;
}).finally(() => {
  discordIds.disabled = saveMentions.disabled = false;
});

byId("delete-item").addEventListener("click", () => {
  if (confirm("Remove " + watchlist.items[editIndex].name + " from the watchlist?")) {
    saveItems(watchlist.items.filter((_, index) => index !== editIndex));
  }
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const item = Object.fromEntries(new FormData(form));
  const items = [...watchlist.items];
  if (editIndex === null) items.push(item);
  else items[editIndex] = item;
  saveItems(items);
});

request("/api/watchlist").then((result) => {
  watchlist = result;
  renderWatchlist();
}).catch((error) => {
  byId("count").textContent = "Watchlist unavailable";
  byId("list-error").textContent = error.message;
});
refreshStatus();
setInterval(refreshStatus, 2000);
