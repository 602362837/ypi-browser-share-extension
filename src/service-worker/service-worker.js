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

function debuggerSummary(patch = {}) {
  return {
    enabled: true,
    persistent: true,
    desired: true,
    protocolVersion: DEBUGGER_PROTOCOL_VERSION,
    ...patch,
  };
}

function debuggerUnavailableMessage(debuggerState) {
  const state = debuggerState?.state || "detached";
  const detail = debuggerState?.lastError || debuggerState?.detachReason;
  return `Chrome debugger is ${state}; action commands are disabled until the shared tab is reattached${detail ? ` (${detail})` : ""}.`;
}

async function syncDebuggerState(patch, expectedShareId = null) {
  const activeShare = await getActiveShare();
  const nextDebugger = debuggerSummary({ ...(activeShare?.debugger || {}), ...patch });
  if (!activeShare?.shareId) return nextDebugger;
  await setActiveSharePatch({ debugger: nextDebugger }, expectedShareId || activeShare.shareId);
  return nextDebugger;
}

async function ensureDebuggerAttached(tabId, expectedShareId = null) {
  if (!tabId) throw new Error("No accessible tab is available");
  await syncDebuggerState({ attached: false, state: "attaching", lastError: null }, expectedShareId);
  try {
    await chrome.debugger.attach(debuggerTarget(tabId), DEBUGGER_PROTOCOL_VERSION);
  } catch (error) {
    const message = String(error?.message || error);
    if (!/already attached/i.test(message)) {
      const state = /Another debugger|Cannot attach|not allowed|prohibited/i.test(message) ? "blocked" : "failed";
      await syncDebuggerState({ attached: false, state, lastError: message, detachedAt: nowIso() }, expectedShareId);
      throw new Error(`Chrome debugger attach failed: ${message}`);
    }
  }
  try {
    await debuggerSend(tabId, "Page.enable");
  } catch {
    // Page domain may already be enabled or unavailable; Runtime below proves attachment ownership.
  }
  try {
    await debuggerSend(tabId, "Runtime.enable");
  } catch (error) {
    const message = String(error?.message || error);
    const state = /not attached|Another debugger|Cannot access/i.test(message) ? "blocked" : "failed";
    await syncDebuggerState({ attached: false, state, lastError: message, detachedAt: nowIso() }, expectedShareId);
    throw new Error(`Chrome debugger is unavailable: ${message}`);
  }
  return syncDebuggerState({ attached: true, state: "attached", attachedAt: nowIso(), detachedAt: null, detachReason: null, lastError: null }, expectedShareId);
}

async function releaseDebugger(tabId, reason = "released", expectedShareId = null) {
  if (tabId) {
    try {
      await chrome.debugger.detach(debuggerTarget(tabId));
    } catch {
      // Ignore detach failures; Chrome may have already detached on navigation/tab close.
    }
  }
  return syncDebuggerState({ attached: false, state: "detached", desired: false, detachedAt: nowIso(), detachReason: reason }, expectedShareId);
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
  const debuggerState = await ensureDebuggerAttached(tab.id);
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
      debugger: { ...(snapshot.debugger || {}), ...debuggerSummary(debuggerState), attached: true, state: "attached", screenshotAvailable: Boolean(screenshot?.data) },
      screenshot,
      warnings: Array.from(new Set([...(snapshot.warnings || []), "Chrome debugger/CDP mode is active for this shared tab."])),
    };
  } catch (error) {
    if (fallbackSnapshot) {
      return {
        ...fallbackSnapshot,
        captureMode: "debugger_fallback",
        debugger: debuggerSummary({ attached: false, state: "failed", lastError: String(error?.message || error) }),
        warnings: Array.from(new Set([...(fallbackSnapshot.warnings || []), "Debugger capture failed; used DOM fallback snapshot."])),
      };
    }
    throw error;
  }
}

function findSnapshotElement(snapshot, elementId) {
  if (!snapshot?.elements || !elementId) return null;
  return snapshot.elements.find((element) => element.elementId === elementId) || null;
}

async function executeDebuggerCommand(activeShare, command, tab) {
  const debuggerState = await ensureDebuggerAttached(tab.id, activeShare.shareId);
  if (debuggerState.state !== "attached" || debuggerState.attached === false) {
    return { ok: false, message: debuggerUnavailableMessage(debuggerState), debugger: debuggerState };
  }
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

function shortSessionId(sessionId) {
  const value = String(sessionId || "").trim();
  if (!value) return "未绑定";
  return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`;
}

function badgeStateForShare(share) {
  if (!share?.shareId) return null;
  const debuggerState = share.debugger || {};
  const transport = share.transport || {};
  const operator = share.operator || {};
  if (debuggerState.state && debuggerState.state !== "attached") return { text: "ERR", color: "#dc2626" };
  if (debuggerState.attached === false) return { text: "ERR", color: "#dc2626" };
  if (transport.serviceOnline === false || transport.status === "offline" || transport.status === "error") return { text: "OFF", color: "#6b7280" };
  if (operator.bindingStatus === "bound" || share.boundSessionId || share.lifecycleStatus === "bound") return { text: "YPI", color: "#16a34a" };
  return { text: "CODE", color: "#d97706" };
}

function actionTitleForShare(share) {
  if (!share?.shareId) return "YPI Browser Share";
  const debuggerState = share.debugger || {};
  const operator = share.operator || {};
  const parts = [
    share.tab?.title || "Shared tab",
    `状态：${share.lifecycleStatus || "pending_code"}`,
    `服务：${share.baseUrl || operator.serviceBaseUrl || DEFAULT_BASE_URL}`,
    `可操作对象：${operator.bindingStatus === "bound" || share.boundSessionId ? `session ${shortSessionId(operator.boundSessionId || share.boundSessionId)}` : "尚未绑定"}`,
    `权限：${operator.permissionMode || share.permissionMode || "readonly"}`,
    `Debugger：${debuggerState.state || (debuggerState.attached ? "attached" : "unknown")}`,
  ];
  if (debuggerState.lastError || debuggerState.detachReason) parts.push(`错误：${debuggerState.lastError || debuggerState.detachReason}`);
  return parts.join("\n");
}

async function updateActionBadge(share) {
  if (!share?.tabId) return;
  const state = badgeStateForShare(share);
  if (!state) {
    await chrome.action.setBadgeText({ tabId: share.tabId, text: "" });
    await chrome.action.setTitle({ tabId: share.tabId, title: "YPI Browser Share" });
    return;
  }
  await chrome.action.setBadgeText({ tabId: share.tabId, text: state.text });
  await chrome.action.setBadgeBackgroundColor({ tabId: share.tabId, color: state.color });
  await chrome.action.setTitle({ tabId: share.tabId, title: actionTitleForShare(share) });
}

async function clearActionBadge(tabId) {
  if (!tabId) return;
  try {
    await chrome.action.setBadgeText({ tabId, text: "" });
    await chrome.action.setTitle({ tabId, title: "YPI Browser Share" });
  } catch {
    // The tab may already be gone.
  }
}

async function setActiveSharePatch(patch, expectedShareId = null) {
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId) return null;
  if (expectedShareId && activeShare.shareId !== expectedShareId) return null;
  const nextShare = { ...activeShare, ...patch };
  await chrome.storage.local.set({ activeShare: nextShare });
  await updateActionBadge(nextShare);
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

async function startCommandLoop(reason = "manual") {
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId || !activeShare?.tabId) return { started: false };
  let debuggerState = null;
  try {
    debuggerState = await ensureDebuggerAttached(activeShare.tabId, activeShare.shareId);
  } catch (error) {
    await syncDebuggerState({ attached: false, state: "failed", lastError: String(error?.message || error), detachedAt: nowIso() }, activeShare.shareId);
    await updateTransportState({ status: "debugger_unavailable", lastError: String(error?.message || error), resumeReason: reason }, activeShare.shareId);
  }
  try {
    const latestShare = await getActiveShare();
    if (latestShare?.shareId === activeShare.shareId) {
      await sendShareHeartbeat(latestShare, { debugger: debuggerState || latestShare.debugger, transport: { serviceOnline: true, lastHeartbeatAt: nowIso() } });
    }
  } catch (error) {
    await updateTransportState({ status: "offline", serviceOnline: false, lastError: String(error?.message || error), resumeReason: reason }, activeShare.shareId);
  }
  await ensureCommandAlarm();
  schedulePoll(0);
  return { started: true };
}

async function stopCommandLoop() {
  clearPollTimer();
  await chrome.alarms.clear(POLL_ALARM_NAME);
}

async function requirePersistentDebuggerHealth(baseUrl) {
  const res = await fetch(apiUrl("/api/browser-share/health", baseUrl), { cache: "no-store" });
  const data = await res.json();
  if (!res.ok || !data?.ok) throw new Error(data?.error || `YPI health returned HTTP ${res.status}`);
  if (!data.capabilities?.persistentDebugger) {
    throw new Error("This YPI service does not advertise persistent Browser Share debugger support. Please update ypi web.");
  }
  await chrome.storage.local.set({ lastHealth: { ok: true, checkedAt: nowIso(), data } });
  return data;
}

async function applyControlProjection(shareProjection, expectedShareId = null) {
  if (!shareProjection?.shareId) return null;
  if (shareProjection.detachRequested) {
    await handleDetachRequested(shareProjection, expectedShareId || shareProjection.shareId);
    return shareProjection;
  }
  const patch = {
    lifecycleStatus: shareProjection.lifecycleStatus,
    operator: shareProjection.operator,
    boundSessionId: shareProjection.boundSessionId,
    permissionMode: shareProjection.permissionMode,
    expiresAt: shareProjection.expiresAt,
  };
  if (shareProjection.debugger) patch.debugger = debuggerSummary(shareProjection.debugger);
  await setActiveSharePatch(patch, expectedShareId || shareProjection.shareId);
  return shareProjection;
}

async function handleDetachRequested(shareProjection, expectedShareId = null) {
  const activeShare = await getActiveShare();
  if (!activeShare?.shareId) return;
  if (expectedShareId && activeShare.shareId !== expectedShareId) return;
  const reason = shareProjection?.detachReason || shareProjection?.lifecycleStatus || "YPI requested debugger release";
  await releaseDebugger(activeShare.tabId, reason, activeShare.shareId);
  await stopCommandLoop();
  await clearActionBadge(activeShare.tabId);
  await chrome.storage.local.remove("activeShare");
}

async function sendShareHeartbeat(activeShare, runtimePatch = {}) {
  if (!activeShare?.shareId) return null;
  const baseUrl = await getShareBaseUrl(activeShare);
  const body = {
    tab: activeShare.tab,
    lifecycleStatus: activeShare.boundSessionId ? "bound" : "pending_code",
    debugger: debuggerSummary(activeShare.debugger || { attached: true, state: "attached" }),
    captureMode: activeShare.captureMode || "debugger",
    screenshot: activeShare.screenshot,
    source: { baseUrl, origin: (() => { try { return new URL(baseUrl).origin; } catch { return undefined; } })() },
    capabilities: { debugger: true, screenshot: true, captureModes: ["debugger", "debugger_fallback"], persistentDebugger: true },
    transport: { serviceOnline: true, lastHeartbeatAt: nowIso() },
    ...runtimePatch,
  };
  const res = await fetch(apiUrl(`/api/browser-share/shares/${encodeURIComponent(activeShare.shareId)}/heartbeat`, baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  await updateTransportState({ status: res.ok ? "active" : "detach_requested", serviceOnline: res.ok, lastHeartbeatAt: nowIso(), lastError: res.ok ? null : data?.error || data?.share?.detachReason || `YPI returned HTTP ${res.status}` }, activeShare.shareId);
  if (data?.share) await applyControlProjection(data.share, activeShare.shareId);
  if (!res.ok && res.status !== 410) throw new Error(data?.error || `YPI returned HTTP ${res.status}`);
  return data?.share || null;
}

async function notifyShareStopped(activeShare, reason) {
  if (!activeShare?.shareId) return null;
  const baseUrl = await getShareBaseUrl(activeShare);
  try {
    const res = await fetch(apiUrl(`/api/browser-share/shares/${encodeURIComponent(activeShare.shareId)}`, baseUrl), {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json();
    return data?.share || null;
  } catch {
    return null;
  }
}

async function createShare(permissionMode) {
  const previousShare = await getActiveShare();
  if (previousShare?.shareId) {
    await notifyShareStopped(previousShare, "Browser share was replaced by a new active tab share");
    await releaseDebugger(previousShare.tabId, "replaced", previousShare.shareId);
    await stopCommandLoop();
    await clearActionBadge(previousShare.tabId);
    await chrome.storage.local.remove("activeShare");
  }
  const tab = await activeTab();
  const baseUrl = await getBaseUrl();
  await requirePersistentDebuggerHealth(baseUrl);
  await ensureDebuggerAttached(tab.id);
  let snapshot;
  try {
    snapshot = await collectSnapshot(tab);
  } catch (error) {
    await releaseDebugger(tab.id, `share creation failed: ${String(error?.message || error)}`);
    throw error;
  }
  const extensionInstanceId = await ensureInstanceId();
  let res;
  try {
    res = await fetch(apiUrl("/api/browser-share/shares", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      extensionInstanceId,
      permissionMode,
      extensionVersion: chrome.runtime.getManifest().version,
      baseUrl,
      capabilities: { debugger: true, screenshot: true, persistentDebugger: true, shareHeartbeat: true, captureModes: ["debugger", "debugger_fallback"] },
      captureMode: snapshot.captureMode,
      debugger: snapshot.debugger,
      screenshot: snapshot.screenshot ? { mimeType: snapshot.screenshot.mimeType, byteLength: snapshot.screenshot.byteLength, capturedAt: snapshot.screenshot.capturedAt, truncated: snapshot.screenshot.truncated } : undefined,
      tab: { url: tab.url, title: tab.title || snapshot.tab.title, favIconUrl: tab.favIconUrl, origin: snapshot.tab.origin },
      pagePreview: snapshot,
    }),
  });
  } catch (error) {
    await releaseDebugger(tab.id, `share creation failed: ${String(error?.message || error)}`);
    throw error;
  }
  const data = await res.json();
  if (!res.ok) {
    await releaseDebugger(tab.id, `share creation failed: ${data.error || `YPI returned HTTP ${res.status}`}`);
    throw new Error(data.error || `YPI returned HTTP ${res.status}`);
  }
  const share = {
    ...data,
    permissionMode,
    tabId: tab.id,
    tab: snapshot.tab,
    baseUrl,
    captureMode: snapshot.captureMode,
    debugger: debuggerSummary(snapshot.debugger || { attached: true, state: "attached" }),
    screenshot: snapshot.screenshot ? { mimeType: snapshot.screenshot.mimeType, byteLength: snapshot.screenshot.byteLength, capturedAt: snapshot.screenshot.capturedAt, truncated: snapshot.screenshot.truncated, available: Boolean(snapshot.screenshot.data) } : undefined,
    lifecycleStatus: "pending_code",
    operator: { bindingStatus: "pending_code", serviceBaseUrl: baseUrl, permissionMode, canRead: false, canOperate: false, autoAllowedCommands: [], approvalRequiredCommands: ["click", "type", "scroll", "navigate"] },
    lastSnapshotAt: snapshot.capturedAt,
    transport: { status: "starting", serviceOnline: true, lastSnapshotAt: snapshot.capturedAt, updatedAt: nowIso() },
  };
  await chrome.storage.local.set({ activeShare: share });
  await updateActionBadge(share);
  await sendShareHeartbeat(share);
  await startCommandLoop("create-share");
  return await getActiveShare() || share;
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
    captureMode: snapshot.captureMode,
    debugger: debuggerSummary(snapshot.debugger || activeShare.debugger),
    screenshot: snapshot.screenshot ? { mimeType: snapshot.screenshot.mimeType, byteLength: snapshot.screenshot.byteLength, capturedAt: snapshot.screenshot.capturedAt, truncated: snapshot.screenshot.truncated, available: Boolean(snapshot.screenshot.data) } : activeShare.screenshot,
    lastSnapshotAt: snapshot.capturedAt,
    transport: {
      ...(activeShare.transport || {}),
      lastSnapshotAt: snapshot.capturedAt,
      updatedAt: nowIso(),
    },
  });
  await sendShareHeartbeat(await getActiveShare());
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
    result = await executeDebuggerCommand(activeShare, command, tab);
  } catch (error) {
    const latestShare = await getActiveShare();
    const debuggerState = latestShare?.debugger || debuggerSummary({ attached: false, state: "failed", lastError: String(error?.message || error) });
    result = { ok: false, message: debuggerUnavailableMessage(debuggerState), debugger: debuggerState, snapshot: await collectSnapshotIfPossible(activeShare.tabId) };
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
  if (result?.debugger) patch.debugger = debuggerSummary(result.debugger);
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
  if (data?.share) await applyControlProjection(data.share, activeShare.shareId);
  if (res.status === 410 || data?.share?.detachRequested) {
    return { commands: [], share: data?.share, detachRequested: true };
  }
  if (!res.ok) throw new Error(data.error || `YPI returned HTTP ${res.status}`);
  return { commands: Array.isArray(data.commands) ? data.commands : [], share: data?.share || null };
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
    const commandResponse = await fetchCommands(activeShare);
    const commands = commandResponse.commands || [];
    if (commandResponse.detachRequested) {
      return { commands: [], detached: true };
    }
    retryDelayMs = MIN_RETRY_DELAY_MS;
    await updateTransportState({ status: "active", lastPollAt: nowIso(), lastError: null }, activeShare.shareId);
    const latestShare = await getActiveShare();
    if (latestShare?.shareId !== activeShare.shareId) {
      schedulePoll(0);
      return { commands: [] };
    }
    for (const command of commands) await executeCommand(latestShare, command);
    const afterCommandsShare = await getActiveShare();
    if (afterCommandsShare?.shareId === activeShare.shareId) await sendShareHeartbeat(afterCommandsShare);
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

async function stopShare(reason = "Browser share was stopped by the user") {
  const activeShare = await getActiveShare();
  if (activeShare?.shareId) await notifyShareStopped(activeShare, reason);
  if (activeShare?.tabId) await releaseDebugger(activeShare.tabId, reason, activeShare.shareId);
  await stopCommandLoop();
  await clearActionBadge(activeShare?.tabId);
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

chrome.debugger.onDetach.addListener((source, reason) => {
  void (async () => {
    const activeShare = await getActiveShare();
    if (!activeShare?.shareId || activeShare.tabId !== source.tabId) return;
    const detachReason = reason || "Chrome debugger detached";
    await syncDebuggerState({ attached: false, state: "detached", detachedAt: nowIso(), detachReason, lastError: detachReason }, activeShare.shareId);
    await updateTransportState({ status: "debugger_unavailable", lastError: detachReason }, activeShare.shareId);
    const latestShare = await getActiveShare();
    if (latestShare?.shareId === activeShare.shareId) {
      try {
        await sendShareHeartbeat(latestShare, { debugger: latestShare.debugger, transport: { serviceOnline: true, lastHeartbeatAt: nowIso(), lastError: detachReason } });
      } catch {
        // Keep local debugger state visible even when ypi is offline.
      }
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const activeShare = await getActiveShare();
    if (!activeShare?.shareId || activeShare.tabId !== tabId) return;
    await notifyShareStopped(activeShare, "Shared tab was closed");
    await releaseDebugger(tabId, "tab_closed", activeShare.shareId);
    await stopCommandLoop();
    await chrome.storage.local.remove("activeShare");
  })();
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
