const DEFAULT_BASE_URL = "http://localhost:30141";

async function getBaseUrl() {
  const data = await chrome.storage.local.get({ baseUrl: DEFAULT_BASE_URL });
  return String(data.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
}

async function ensureInstanceId() {
  const data = await chrome.storage.local.get({ extensionInstanceId: null });
  if (data.extensionInstanceId) return data.extensionInstanceId;
  const extensionInstanceId = crypto.randomUUID();
  await chrome.storage.local.set({ extensionInstanceId });
  return extensionInstanceId;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) throw new Error("No active tab is available");
  return tab;
}

async function injectContent(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content/snapshot.js"] });
}

async function collectSnapshot(tab) {
  await injectContent(tab.id);
  const response = await chrome.tabs.sendMessage(tab.id, { type: "YPI_COLLECT_SNAPSHOT" });
  if (!response?.ok) throw new Error("Unable to collect page snapshot");
  return response.snapshot;
}

async function createShare(permissionMode) {
  const tab = await activeTab();
  const snapshot = await collectSnapshot(tab);
  const baseUrl = await getBaseUrl();
  const extensionInstanceId = await ensureInstanceId();
  const res = await fetch(`${baseUrl}/api/browser-share/shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      extensionInstanceId,
      permissionMode,
      tab: { url: tab.url, title: tab.title || snapshot.tab.title, favIconUrl: tab.favIconUrl, origin: snapshot.tab.origin },
      pagePreview: snapshot,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `YPI returned HTTP ${res.status}`);
  const share = { ...data, permissionMode, tabId: tab.id, tab: snapshot.tab, baseUrl };
  await chrome.storage.local.set({ activeShare: share });
  return share;
}

async function refreshSnapshot() {
  const { activeShare } = await chrome.storage.local.get({ activeShare: null });
  if (!activeShare?.shareId || !activeShare?.tabId) throw new Error("No active share");
  const tab = await chrome.tabs.get(activeShare.tabId);
  const snapshot = await collectSnapshot(tab);
  const baseUrl = activeShare.baseUrl || await getBaseUrl();
  const res = await fetch(`${baseUrl}/api/browser-share/shares/${encodeURIComponent(activeShare.shareId)}/snapshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(snapshot),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `YPI returned HTTP ${res.status}`);
  await chrome.storage.local.set({ activeShare: { ...activeShare, tab: snapshot.tab, lastSnapshotAt: snapshot.capturedAt } });
  await pollCommands(activeShare);
  return data;
}

async function executeCommand(activeShare, command) {
  const tab = await chrome.tabs.get(activeShare.tabId);
  await injectContent(tab.id);
  const response = await chrome.tabs.sendMessage(tab.id, { type: "YPI_EXECUTE_COMMAND", command });
  const result = response?.result || { ok: false, message: "Command execution failed" };
  const baseUrl = activeShare.baseUrl || await getBaseUrl();
  await fetch(`${baseUrl}/api/browser-share/commands/${encodeURIComponent(command.commandId)}/result`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(result),
  });
}

async function pollCommands(activeShareOverride) {
  const stored = activeShareOverride ? { activeShare: activeShareOverride } : await chrome.storage.local.get({ activeShare: null });
  const activeShare = stored.activeShare;
  if (!activeShare?.shareId || !activeShare?.tabId) return { commands: [] };
  const baseUrl = activeShare.baseUrl || await getBaseUrl();
  const res = await fetch(`${baseUrl}/api/browser-share/shares/${encodeURIComponent(activeShare.shareId)}/commands`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `YPI returned HTTP ${res.status}`);
  for (const command of data.commands || []) await executeCommand(activeShare, command);
  return data;
}

async function stopShare() {
  await chrome.storage.local.remove("activeShare");
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "YPI_CREATE_SHARE") return createShare(message.permissionMode === "interactive" ? "interactive" : "readonly");
    if (message?.type === "YPI_REFRESH_SNAPSHOT") return refreshSnapshot();
    if (message?.type === "YPI_POLL_COMMANDS") return pollCommands();
    if (message?.type === "YPI_STOP_SHARE") return stopShare();
    if (message?.type === "YPI_GET_STATE") return chrome.storage.local.get({ activeShare: null, baseUrl: DEFAULT_BASE_URL });
    throw new Error("Unknown message");
  })().then((result) => sendResponse({ ok: true, result })).catch((error) => sendResponse({ ok: false, error: String(error) }));
  return true;
});
