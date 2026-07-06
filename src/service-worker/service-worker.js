const DEFAULT_BASE_URL = "http://localhost:30141";
const COMMAND_WAIT_MS = 25000;
const POLL_ALARM_NAME = "ypi-browser-share-command-poll";
const ALARM_PERIOD_MINUTES = 1;
const MIN_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 15000;

let pollInFlight = false;
let pollTimer = null;
let retryDelayMs = MIN_RETRY_DELAY_MS;

function nowIso() {
  return new Date().toISOString();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  if (!tab?.id) throw new Error("No accessible tab is available");
  await injectContent(tab.id);
  const response = await chrome.tabs.sendMessage(tab.id, { type: "YPI_COLLECT_SNAPSHOT" });
  if (!response?.ok) throw new Error("Unable to collect page snapshot");
  return response.snapshot;
}

async function collectSnapshotIfPossible(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return await collectSnapshot(tab);
  } catch {
    return undefined;
  }
}

function waitForTabLoad(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, message: "Timed out waiting for navigation to finish" }), timeoutMs);
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") finish({ ok: true });
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function getActiveShare() {
  const { activeShare } = await chrome.storage.local.get({ activeShare: null });
  return activeShare;
}

async function setActiveSharePatch(patch, expectedShareId = null) {
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId) return null;
  if (expectedShareId && activeShare.shareId !== expectedShareId) return null;
  const nextShare = { ...activeShare, ...patch };
  await chrome.storage.local.set({ activeShare: nextShare });
  return nextShare;
}

async function updateTransportState(patch, expectedShareId = null) {
  const activeShare = await getActiveShare();
  await setActiveSharePatch({
    transport: {
      ...(activeShare?.transport || {}),
      ...patch,
      updatedAt: nowIso(),
    },
  }, expectedShareId);
}

async function ensureCommandAlarm() {
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId) {
    await chrome.alarms.clear(POLL_ALARM_NAME);
    return;
  }
  await chrome.alarms.create(POLL_ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MINUTES });
}

function clearPollTimer() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

function schedulePoll(delayMs = 0) {
  clearPollTimer();
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void pollCommandLoopOnce();
  }, delayMs);
}

async function startCommandLoop(_reason = "manual") {
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId || !activeShare?.tabId) return { started: false };
  await ensureCommandAlarm();
  schedulePoll(0);
  return { started: true };
}

async function stopCommandLoop() {
  clearPollTimer();
  await chrome.alarms.clear(POLL_ALARM_NAME);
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
  const share = {
    ...data,
    permissionMode,
    tabId: tab.id,
    tab: snapshot.tab,
    baseUrl,
    lastSnapshotAt: snapshot.capturedAt,
    transport: { status: "starting", lastSnapshotAt: snapshot.capturedAt, updatedAt: nowIso() },
  };
  await chrome.storage.local.set({ activeShare: share });
  await startCommandLoop("create-share");
  return share;
}

async function refreshSnapshot() {
  const activeShare = await getActiveShare();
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
  await setActiveSharePatch({
    tab: snapshot.tab,
    lastSnapshotAt: snapshot.capturedAt,
    transport: {
      ...(activeShare.transport || {}),
      lastSnapshotAt: snapshot.capturedAt,
      updatedAt: nowIso(),
    },
  });
  await startCommandLoop("refresh-snapshot");
  return data;
}

async function postCommandResult(activeShare, command, result) {
  const baseUrl = activeShare.baseUrl || await getBaseUrl();
  const res = await fetch(`${baseUrl}/api/browser-share/commands/${encodeURIComponent(command.commandId)}/result`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(result),
  });
  if (!res.ok) {
    let message = `YPI returned HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.error) message = data.error;
    } catch {
      // Keep the HTTP status message when the response body is not JSON.
    }
    throw new Error(message);
  }
}

async function executeCommand(activeShare, command) {
  let result;
  try {
    const tab = await chrome.tabs.get(activeShare.tabId);
    if (command.type === "navigate") {
      await chrome.tabs.update(tab.id, { url: command.url });
      const loadResult = await waitForTabLoad(tab.id);
      await delay(500);
      const snapshot = await collectSnapshotIfPossible(tab.id);
      result = {
        ok: Boolean(loadResult.ok),
        message: loadResult.ok ? "Navigation completed" : loadResult.message,
        snapshot,
      };
    } else {
      await injectContent(tab.id);
      const response = await chrome.tabs.sendMessage(tab.id, { type: "YPI_EXECUTE_COMMAND", command });
      result = response?.result || { ok: false, message: "Command execution failed", snapshot: await collectSnapshotIfPossible(tab.id) };
    }
  } catch (error) {
    result = { ok: false, message: String(error), snapshot: await collectSnapshotIfPossible(activeShare.tabId) };
  }

  await postCommandResult(activeShare, command, result);

  const patch = {
    lastCommand: {
      commandId: command.commandId,
      type: command.type,
      ok: Boolean(result?.ok),
      message: result?.message,
      completedAt: nowIso(),
    },
    transport: {
      ...(activeShare.transport || {}),
      lastCommand: {
        commandId: command.commandId,
        type: command.type,
        ok: Boolean(result?.ok),
        message: result?.message,
        completedAt: nowIso(),
      },
      updatedAt: nowIso(),
    },
  };
  if (result?.snapshot?.tab) patch.tab = result.snapshot.tab;
  if (result?.snapshot?.capturedAt) {
    patch.lastSnapshotAt = result.snapshot.capturedAt;
    patch.transport.lastSnapshotAt = result.snapshot.capturedAt;
  }
  await setActiveSharePatch(patch, activeShare.shareId);
}

async function fetchCommands(activeShare) {
  const baseUrl = activeShare.baseUrl || await getBaseUrl();
  const url = `${baseUrl}/api/browser-share/shares/${encodeURIComponent(activeShare.shareId)}/commands?waitMs=${COMMAND_WAIT_MS}`;
  const res = await fetch(url, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `YPI returned HTTP ${res.status}`);
  return Array.isArray(data.commands) ? data.commands : [];
}

async function pollCommandLoopOnce() {
  if (pollInFlight) return { commands: [] };
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId || !activeShare?.tabId) {
    await stopCommandLoop();
    return { commands: [] };
  }

  pollInFlight = true;
  await updateTransportState({ status: "polling", lastPollStartedAt: nowIso(), lastError: null }, activeShare.shareId);
  try {
    const commands = await fetchCommands(activeShare);
    retryDelayMs = MIN_RETRY_DELAY_MS;
    await updateTransportState({ status: "active", lastPollAt: nowIso(), lastError: null }, activeShare.shareId);
    const latestShare = await getActiveShare();
    if (latestShare?.shareId !== activeShare.shareId) {
      schedulePoll(0);
      return { commands: [] };
    }
    for (const command of commands) await executeCommand(activeShare, command);
    schedulePoll(0);
    return { commands };
  } catch (error) {
    const message = String(error);
    await updateTransportState({ status: "error", lastPollAt: nowIso(), lastError: message }, activeShare.shareId);
    const delay = retryDelayMs;
    retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2);
    schedulePoll(delay);
    return { commands: [], error: message };
  } finally {
    pollInFlight = false;
  }
}

async function pollCommands() {
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId || !activeShare?.tabId) return { commands: [] };
  await startCommandLoop("popup-poll");
  if (pollInFlight) return { commands: [], inFlight: true };
  return pollCommandLoopOnce();
}

async function stopShare() {
  await stopCommandLoop();
  await chrome.storage.local.remove("activeShare");
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "YPI_CREATE_SHARE") return createShare(message.permissionMode === "interactive" ? "interactive" : "readonly");
    if (message?.type === "YPI_REFRESH_SNAPSHOT") return refreshSnapshot();
    if (message?.type === "YPI_POLL_COMMANDS") return pollCommands();
    if (message?.type === "YPI_START_COMMAND_LOOP") return startCommandLoop("popup-start");
    if (message?.type === "YPI_STOP_SHARE") return stopShare();
    if (message?.type === "YPI_GET_STATE") {
      await startCommandLoop("get-state");
      return chrome.storage.local.get({ activeShare: null, baseUrl: DEFAULT_BASE_URL });
    }
    throw new Error("Unknown message");
  })().then((result) => sendResponse({ ok: true, result })).catch((error) => sendResponse({ ok: false, error: String(error) }));
  return true;
});

chrome.runtime.onStartup.addListener(() => {
  void startCommandLoop("startup");
});

chrome.runtime.onInstalled.addListener(() => {
  void startCommandLoop("installed");
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM_NAME) void startCommandLoop("alarm");
});

void startCommandLoop("service-worker-load");
