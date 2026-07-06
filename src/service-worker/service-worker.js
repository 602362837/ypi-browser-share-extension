const DEFAULT_BASE_URL = "http://localhost:30141";
const COMMAND_WAIT_MS = 25000;
const POLL_ALARM_NAME = "ypi-browser-share-command-poll";
const ALARM_PERIOD_MINUTES = 1;
const MIN_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 15000;
const DEBUGGER_PROTOCOL_VERSION = "1.3";
const SCREENSHOT_MAX_DATA_CHARS = 1_500_000;

let pollInFlight = false;
let pollTimer = null;
let retryDelayMs = MIN_RETRY_DELAY_MS;

function nowIso() {
  return new Date().toISOString();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBaseUrl(value) {
  const rawValue = String(value || "").trim() || DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(rawValue);
  } catch {
    url = new URL(DEFAULT_BASE_URL);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") url = new URL(DEFAULT_BASE_URL);
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

function apiUrl(path, baseUrl = DEFAULT_BASE_URL) {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const normalizedPath = String(path || "").startsWith("/") ? path : `/${path || ""}`;
  return `${normalizedBaseUrl}${normalizedPath}`;
}

async function getSettings() {
  const data = await chrome.storage.local.get({ baseUrl: DEFAULT_BASE_URL, lastHealth: null });
  const baseUrl = normalizeBaseUrl(data.baseUrl);
  if (data.baseUrl !== baseUrl) await chrome.storage.local.set({ baseUrl });
  return { baseUrl, lastHealth: data.lastHealth || null };
}

async function getBaseUrl() {
  const settings = await getSettings();
  return settings.baseUrl;
}

async function getShareBaseUrl(activeShare) {
  return normalizeBaseUrl(activeShare?.baseUrl || await getBaseUrl());
}


function debuggerTarget(tabId) {
  return { tabId };
}

async function debuggerSend(tabId, method, params = {}) {
  return chrome.debugger.sendCommand(debuggerTarget(tabId), method, params);
}

async function attachDebugger(tabId) {
  try {
    await chrome.debugger.attach(debuggerTarget(tabId), DEBUGGER_PROTOCOL_VERSION);
  } catch (error) {
    const message = String(error?.message || error);
    if (!/Another debugger|already attached|attached/i.test(message)) throw error;
  }
  try {
    await debuggerSend(tabId, "Page.enable");
  } catch {
    // Page domain may already be enabled or unavailable; keep snapshot fallback alive.
  }
  try {
    await debuggerSend(tabId, "Runtime.enable");
  } catch {
    // Runtime failures are reported by the specific command that needs it.
  }
}

async function detachDebugger(tabId) {
  try {
    await chrome.debugger.detach(debuggerTarget(tabId));
  } catch {
    // Ignore detach failures; Chrome may have already detached on navigation/tab close.
  }
}

const DEBUGGER_SNAPSHOT_EXPRESSION = `(() => {
  const TEXT_LIMIT = 12000;
  const ELEMENT_LIMIT = 100;
  const textOf = (element, limit = 300) => (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const isVisible = (element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && rect.width > 0 && rect.height > 0;
  };
  const labelFor = (element) => {
    const aria = element.getAttribute("aria-label");
    if (aria) return aria.slice(0, 300);
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const label = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ").replace(/\s+/g, " ").trim();
      if (label) return label.slice(0, 300);
    }
    if (element.id) {
      const label = document.querySelector('label[for="' + CSS.escape(element.id) + '"]');
      if (label?.textContent) return label.textContent.replace(/\s+/g, " ").trim().slice(0, 300);
    }
    return element.getAttribute("title")?.slice(0, 300) || element.getAttribute("placeholder")?.slice(0, 300) || undefined;
  };
  const isSensitive = (element) => {
    const inputType = (element.getAttribute("type") || "").toLowerCase();
    const sensitiveText = [element.getAttribute("name"), element.id, element.getAttribute("autocomplete"), element.getAttribute("aria-label"), element.getAttribute("placeholder"), element.getAttribute("data-testid")].filter(Boolean).join(" ").toLowerCase();
    return element.hidden || inputType === "hidden" || inputType === "password" || /password|passwd|passcode|credit|card|cc-|cc_|cvv|cvc|token|secret|otp|2fa|mfa|auth|verification/.test(sensitiveText);
  };
  const elementIdFor = (element, index) => element.id ? 'id:' + element.id : element.tagName.toLowerCase() + ':' + index + ':' + (labelFor(element) || textOf(element, 80)).slice(0, 50);
  const selectorFor = (element) => {
    if (element.id) return '#' + CSS.escape(element.id);
    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 4) {
      const tag = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      const siblings = Array.from(parent.children).filter((item) => item.tagName === current.tagName);
      const index = siblings.indexOf(current) + 1;
      parts.unshift(siblings.length > 1 ? tag + ':nth-of-type(' + index + ')' : tag);
      current = parent;
    }
    return parts.join(' > ').slice(0, 500);
  };
  const boundsFor = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  };
  const selector = "a,button,input,textarea,select,[role='button'],[role='link'],[contenteditable='true']";
  const elements = Array.from(document.querySelectorAll(selector)).filter(isVisible).slice(0, ELEMENT_LIMIT).map((element, index) => {
    const tagName = element.tagName.toLowerCase();
    const sensitive = isSensitive(element);
    return {
      elementId: elementIdFor(element, index), tagName,
      role: element.getAttribute("role") || undefined,
      label: labelFor(element), text: sensitive ? undefined : textOf(element),
      inputType: element.getAttribute("type") || undefined,
      href: tagName === "a" ? element.href : undefined,
      isSensitive: sensitive,
      bounds: boundsFor(element), selector: selectorFor(element),
      axRole: element.getAttribute("role") || undefined,
      axName: labelFor(element) || (sensitive ? undefined : textOf(element, 80)),
      debuggerRef: elementIdFor(element, index)
    };
  });
  return {
    tab: { url: location.href, title: document.title, origin: location.origin },
    capturedAt: new Date().toISOString(),
    visibleText: (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT),
    selection: getSelection()?.toString().slice(0, 4000) || undefined,
    focusedElementId: document.activeElement ? elementIdFor(document.activeElement, 0) : undefined,
    elements,
    viewport: { width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio || 1, scrollX: scrollX || 0, scrollY: scrollY || 0 },
    captureMode: "debugger",
    debugger: { enabled: true, attached: true },
    warnings: ["Debugger snapshot excludes password/payment/token-like field values and hidden fields."]
  };
})()`;

async function collectDebuggerSnapshot(tab, fallbackSnapshot = null) {
  if (!tab?.id) throw new Error("No accessible tab is available");
  await attachDebugger(tab.id);
  try {
    const evaluated = await debuggerSend(tab.id, "Runtime.evaluate", {
      expression: DEBUGGER_SNAPSHOT_EXPRESSION,
      returnByValue: true,
      awaitPromise: true,
    });
    const snapshot = evaluated?.result?.value || fallbackSnapshot || {
      tab: { url: tab.url, title: tab.title || "", origin: tab.url ? new URL(tab.url).origin : "" },
      capturedAt: nowIso(),
      elements: [],
      warnings: [],
    };
    let screenshot;
    try {
      const screenshotResult = await debuggerSend(tab.id, "Page.captureScreenshot", { format: "jpeg", quality: 55, fromSurface: true });
      if (screenshotResult?.data && screenshotResult.data.length <= SCREENSHOT_MAX_DATA_CHARS) {
        screenshot = {
          mimeType: "image/jpeg",
          data: screenshotResult.data,
          byteLength: Math.ceil(screenshotResult.data.length * 3 / 4),
          capturedAt: nowIso(),
        };
      } else if (screenshotResult?.data) {
        screenshot = { mimeType: "image/jpeg", byteLength: Math.ceil(screenshotResult.data.length * 3 / 4), truncated: true, capturedAt: nowIso() };
      }
    } catch (error) {
      screenshot = { error: String(error?.message || error), capturedAt: nowIso() };
    }
    return {
      ...snapshot,
      captureMode: "debugger",
      debugger: { ...(snapshot.debugger || {}), enabled: true, attached: true, screenshotAvailable: Boolean(screenshot?.data), protocolVersion: DEBUGGER_PROTOCOL_VERSION },
      screenshot,
      warnings: Array.from(new Set([...(snapshot.warnings || []), "Chrome debugger/CDP mode is active for this shared tab."])),
    };
  } catch (error) {
    if (fallbackSnapshot) {
      return {
        ...fallbackSnapshot,
        captureMode: "debugger_fallback",
        debugger: { enabled: true, attached: false, lastError: String(error?.message || error), protocolVersion: DEBUGGER_PROTOCOL_VERSION },
        warnings: Array.from(new Set([...(fallbackSnapshot.warnings || []), "Debugger capture failed; used DOM fallback snapshot."])),
      };
    }
    throw error;
  } finally {
    await detachDebugger(tab.id);
  }
}

function findSnapshotElement(snapshot, elementId) {
  if (!snapshot?.elements || !elementId) return null;
  return snapshot.elements.find((element) => element.elementId === elementId) || null;
}

async function executeDebuggerCommand(activeShare, command, tab) {
  await attachDebugger(tab.id);
  try {
    if (command.type === "navigate") {
      await debuggerSend(tab.id, "Page.navigate", { url: command.url });
      await delay(900);
      return { ok: true, message: "Navigation started via debugger", snapshot: await collectSnapshotIfPossible(tab.id) };
    }
    if (command.type === "scroll") {
      await debuggerSend(tab.id, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 20,
        y: 20,
        deltaX: command.deltaX || 0,
        deltaY: command.deltaY || 600,
      });
      await delay(350);
      return { ok: true, message: "Scrolled via debugger", snapshot: await collectSnapshotIfPossible(tab.id) };
    }

    const snapshot = await collectSnapshotIfPossible(tab.id);
    const element = findSnapshotElement(snapshot, command.elementId);
    if (!element) return { ok: false, message: "Element not found", snapshot };
    if (element.isSensitive) return { ok: false, message: "Refused to operate on sensitive field", snapshot };
    const bounds = element.bounds;
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return { ok: false, message: "Element has no debugger bounds", snapshot };
    const x = Math.round(bounds.x + bounds.width / 2);
    const y = Math.round(bounds.y + bounds.height / 2);
    if (command.type === "click" || command.type === "type") {
      await debuggerSend(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await debuggerSend(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      if (command.type === "click") {
        await delay(350);
        return { ok: true, message: "Clicked via debugger", snapshot: await collectSnapshotIfPossible(tab.id) };
      }
      await debuggerSend(tab.id, "Input.insertText", { text: command.text || "" });
      await delay(350);
      return { ok: true, message: "Typed via debugger", snapshot: await collectSnapshotIfPossible(tab.id) };
    }
    return { ok: false, message: "Unsupported command", snapshot };
  } finally {
    await detachDebugger(tab.id);
  }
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
  let fallbackSnapshot = null;
  try {
    await injectContent(tab.id);
    const response = await chrome.tabs.sendMessage(tab.id, { type: "YPI_COLLECT_SNAPSHOT" });
    if (response?.ok) fallbackSnapshot = response.snapshot;
  } catch {
    // Debugger mode remains the primary capture path; DOM collection is only a fallback.
  }
  return collectDebuggerSnapshot(tab, fallbackSnapshot);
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
  const res = await fetch(apiUrl("/api/browser-share/shares", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      extensionInstanceId,
      permissionMode,
      extensionVersion: chrome.runtime.getManifest().version,
      baseUrl,
      capabilities: { debugger: true, screenshot: true, captureModes: ["debugger", "debugger_fallback"] },
      captureMode: snapshot.captureMode,
      debugger: snapshot.debugger,
      screenshot: snapshot.screenshot ? { mimeType: snapshot.screenshot.mimeType, byteLength: snapshot.screenshot.byteLength, capturedAt: snapshot.screenshot.capturedAt, truncated: snapshot.screenshot.truncated } : undefined,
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
  const baseUrl = await getShareBaseUrl(activeShare);
  const res = await fetch(apiUrl(`/api/browser-share/shares/${encodeURIComponent(activeShare.shareId)}/snapshot`, baseUrl), {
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
  const baseUrl = await getShareBaseUrl(activeShare);
  const res = await fetch(apiUrl(`/api/browser-share/commands/${encodeURIComponent(command.commandId)}/result`, baseUrl), {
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
    try {
      result = await executeDebuggerCommand(activeShare, command, tab);
    } catch (debuggerError) {
      if (command.type === "navigate") {
        await chrome.tabs.update(tab.id, { url: command.url });
        const loadResult = await waitForTabLoad(tab.id);
        await delay(500);
        const snapshot = await collectSnapshotIfPossible(tab.id);
        result = {
          ok: Boolean(loadResult.ok),
          message: `${loadResult.ok ? "Navigation completed" : loadResult.message} (debugger fallback: ${String(debuggerError?.message || debuggerError)})`,
          captureMode: snapshot?.captureMode,
          debugger: snapshot?.debugger,
          snapshot,
        };
      } else {
        await injectContent(tab.id);
        const response = await chrome.tabs.sendMessage(tab.id, { type: "YPI_EXECUTE_COMMAND", command });
        result = response?.result || { ok: false, message: "Command execution failed", snapshot: await collectSnapshotIfPossible(tab.id) };
        result.message = `${result.message || "Command completed"} (debugger fallback: ${String(debuggerError?.message || debuggerError)})`;
      }
    }
  } catch (error) {
    result = { ok: false, message: String(error), snapshot: await collectSnapshotIfPossible(activeShare.tabId) };
  }
  if (result?.snapshot) {
    result.captureMode = result.snapshot.captureMode;
    result.debugger = result.snapshot.debugger;
    result.screenshot = result.snapshot.screenshot ? {
      mimeType: result.snapshot.screenshot.mimeType,
      byteLength: result.snapshot.screenshot.byteLength,
      capturedAt: result.snapshot.screenshot.capturedAt,
      truncated: result.snapshot.screenshot.truncated,
      available: Boolean(result.snapshot.screenshot.data),
    } : undefined;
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
  const baseUrl = await getShareBaseUrl(activeShare);
  const url = apiUrl(`/api/browser-share/shares/${encodeURIComponent(activeShare.shareId)}/commands?waitMs=${COMMAND_WAIT_MS}`, baseUrl);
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
  const activeShare = await getActiveShare();
  if (activeShare?.tabId) await detachDebugger(activeShare.tabId);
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
      const settings = await getSettings();
      const activeShare = await getActiveShare();
      return {
        settings,
        activeShare,
        baseUrl: settings.baseUrl,
        activeShareBaseUrl: activeShare?.baseUrl ? normalizeBaseUrl(activeShare.baseUrl) : null,
      };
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
