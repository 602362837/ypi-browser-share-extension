const DEFAULT_BASE_URL = "http://localhost:30141";

const statusEl = document.getElementById("status");
const connectionStatusEl = document.getElementById("connectionStatus");
const securityHintEl = document.getElementById("securityHint");
const errorEl = document.getElementById("error");
const codeBox = document.getElementById("codeBox");
const shareCodeEl = document.getElementById("shareCode");
const expiresEl = document.getElementById("expires");
const interactiveEl = document.getElementById("interactive");
const baseUrlEl = document.getElementById("baseUrl");
const saveBaseUrlEl = document.getElementById("saveBaseUrl");
const resetBaseUrlEl = document.getElementById("resetBaseUrl");
const activeShareBox = document.getElementById("activeShareBox");
const lifecyclePillEl = document.getElementById("lifecyclePill");
const activeShareTitleEl = document.getElementById("activeShareTitle");
const activeShareUrlEl = document.getElementById("activeShareUrl");
const operatorSummaryEl = document.getElementById("operatorSummary");
const operatorInfoEl = document.getElementById("operatorInfo");
const activeBaseUrlEl = document.getElementById("activeBaseUrl");
const permissionModeEl = document.getElementById("permissionMode");
const debuggerStatusEl = document.getElementById("debuggerStatus");
const lastHeartbeatEl = document.getElementById("lastHeartbeat");
const lastPollEl = document.getElementById("lastPoll");
const lastSnapshotEl = document.getElementById("lastSnapshot");
const transportStatusEl = document.getElementById("transportStatus");
const lastCommandEl = document.getElementById("lastCommand");
const fixedBaseUrlNoteEl = document.getElementById("fixedBaseUrlNote");

function send(message) {
  return chrome.runtime.sendMessage(message).then((response) => {
    if (!response?.ok) throw new Error(response?.error || "Extension request failed");
    return response.result;
  });
}

function normalizeBaseUrl(value) {
  const rawValue = String(value || "").trim() || DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(rawValue);
  } catch {
    throw new Error("服务地址不是有效 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("服务地址只支持 http:// 或 https://");
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

function apiUrl(baseUrl, path) {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const normalizedPath = String(path || "").startsWith("/") ? path : `/${path || ""}`;
  return `${normalizedBaseUrl}${normalizedPath}`;
}

function isLoopbackHost(hostname) {
  const value = String(hostname || "").toLowerCase();
  return value === "localhost" || value === "127.0.0.1" || value === "::1" || value === "[::1]";
}

function isDefaultBaseUrl(baseUrl) {
  return normalizeBaseUrl(baseUrl) === DEFAULT_BASE_URL;
}

function permissionOriginPattern(baseUrl) {
  const url = new URL(normalizeBaseUrl(baseUrl));
  return `${url.protocol}//${url.hostname}/*`;
}

function shouldWarnAboutBaseUrl(baseUrl) {
  const url = new URL(normalizeBaseUrl(baseUrl));
  return !isLoopbackHost(url.hostname);
}

function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString();
}

function truncate(value, maxLength = 80) {
  const text = String(value || "").trim();
  if (!text) return "—";
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function shortSessionId(value) {
  const text = String(value || "").trim();
  if (!text) return "—";
  return text.length <= 14 ? text : `${text.slice(0, 8)}…${text.slice(-4)}`;
}

function lifecycleLabel(status) {
  const labels = {
    pending_code: "待绑定",
    bound: "已绑定",
    stale: "心跳过期",
    offline: "服务离线",
    stopped: "已停止",
    unbound: "已解绑",
    replaced: "已替换",
    expired: "已过期",
    tab_closed: "tab 已关闭",
    not_found: "服务端缺失",
  };
  return labels[status] || status || "待绑定";
}

function debuggerLabel(debuggerState = {}) {
  const state = debuggerState.state || (debuggerState.attached ? "attached" : "unknown");
  const labels = {
    attached: "常驻 debugger 已连接",
    attaching: "正在连接 debugger",
    detached: "Chrome debugger 未连接",
    blocked: "Chrome debugger 被占用/阻止",
    failed: "Chrome debugger 连接失败",
    unsupported: "不支持 debugger",
    unknown: "debugger 状态未知",
  };
  const details = [
    labels[state] || state,
    debuggerState.persistent ? "persistent" : null,
    debuggerState.attachedAt ? `连接 ${formatTime(debuggerState.attachedAt)}` : null,
    debuggerState.detachedAt ? `断开 ${formatTime(debuggerState.detachedAt)}` : null,
    debuggerState.detachReason || debuggerState.lastError ? truncate(debuggerState.detachReason || debuggerState.lastError, 90) : null,
  ].filter(Boolean);
  return details.join(" · ");
}

function permissionLabel(mode) {
  return mode === "interactive"
    ? "interactive（click/scroll 可自动执行；type/navigate 仍需你在 ypi 中允许一次）"
    : "readonly（所有操作都需要你在 ypi 中允许一次）";
}

function allowedCommandsText(operator, permissionMode) {
  const autoAllowed = Array.isArray(operator?.autoAllowedCommands) ? operator.autoAllowedCommands : [];
  const approvalRequired = Array.isArray(operator?.approvalRequiredCommands) && operator.approvalRequiredCommands.length
    ? operator.approvalRequiredCommands
    : ["click", "type", "scroll", "navigate"];
  if (permissionMode === "interactive") {
    return `自动：${autoAllowed.length ? autoAllowed.join("/") : "click/scroll"}；需允许一次：${approvalRequired.join("/")}`;
  }
  return `需允许一次：${approvalRequired.join("/")}`;
}

async function getStoredSettings() {
  const data = await chrome.storage.local.get({ baseUrl: DEFAULT_BASE_URL, lastHealth: null });
  let baseUrl = DEFAULT_BASE_URL;
  try {
    baseUrl = normalizeBaseUrl(data.baseUrl);
  } catch {
    baseUrl = DEFAULT_BASE_URL;
    await chrome.storage.local.set({ baseUrl });
  }
  return { baseUrl, lastHealth: data.lastHealth || null };
}

async function requestHostPermission(baseUrl) {
  if (isDefaultBaseUrl(baseUrl)) return true;
  const origins = [permissionOriginPattern(baseUrl)];
  const hasPermission = await chrome.permissions.contains({ origins });
  if (hasPermission) return true;
  return chrome.permissions.request({ origins });
}

async function testHealth(baseUrl) {
  const checkedAt = new Date().toISOString();
  try {
    const res = await fetch(apiUrl(baseUrl, "/api/browser-share/health"), { cache: "no-store" });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return {
      ok: true,
      checkedAt,
      service: data?.service,
      version: data?.version,
      capabilities: data?.capabilities,
    };
  } catch (error) {
    return { ok: false, checkedAt, error: String(error) };
  }
}

function renderConnection(baseUrl, health, options = {}) {
  if (options.forceInput || document.activeElement !== baseUrlEl) baseUrlEl.value = baseUrl || DEFAULT_BASE_URL;
  securityHintEl.classList.toggle("hidden", !shouldWarnAboutBaseUrl(baseUrl));

  if (!health) {
    connectionStatusEl.textContent = "尚未测试连接。";
    return;
  }

  if (health.ok) {
    const details = [health.service, health.version ? `v${health.version}` : null].filter(Boolean).join(" ");
    connectionStatusEl.textContent = `连接成功${details ? `：${details}` : ""} · ${formatTime(health.checkedAt)}`;
    return;
  }

  connectionStatusEl.textContent = `连接失败：${truncate(health.error, 120)} · ${formatTime(health.checkedAt)}`;
}

function renderShareCode(share) {
  if (!share?.shareCode) {
    codeBox.classList.add("hidden");
    shareCodeEl.textContent = "";
    expiresEl.textContent = "";
    return;
  }
  codeBox.classList.remove("hidden");
  shareCodeEl.textContent = share.shareCode;
  expiresEl.textContent = share.expiresAt ? `有效期至 ${formatTime(share.expiresAt)}` : "分享码单次使用";
}

function renderLifecyclePill(share) {
  const lifecycleStatus = share.lifecycleStatus || (share.boundSessionId ? "bound" : "pending_code");
  const debuggerState = share.debugger || {};
  const transport = share.transport || {};
  lifecyclePillEl.className = "pill";
  if (debuggerState.state && debuggerState.state !== "attached") lifecyclePillEl.classList.add("error");
  else if (debuggerState.attached === false) lifecyclePillEl.classList.add("error");
  else if (transport.serviceOnline === false || transport.status === "offline" || transport.status === "error" || lifecycleStatus === "offline" || lifecycleStatus === "stale") lifecyclePillEl.classList.add("offline");
  else if (lifecycleStatus === "bound") lifecyclePillEl.classList.add("ok");
  else lifecyclePillEl.classList.add("pending");
  lifecyclePillEl.textContent = lifecycleLabel(lifecycleStatus);
}

function renderOperator(share, activeBaseUrl) {
  const operator = share.operator || {};
  const permissionMode = operator.permissionMode || share.permissionMode || "readonly";
  const boundSessionId = operator.boundSessionId || share.boundSessionId;
  const isBound = operator.bindingStatus === "bound" || Boolean(boundSessionId) || share.lifecycleStatus === "bound";
  if (isBound) {
    const session = operator.boundSessionLabel || shortSessionId(boundSessionId);
    operatorSummaryEl.textContent = `已绑定到 ypi session ${session}。Agent 可读取快照；${permissionMode === "interactive" ? "click/scroll 可自动执行，type/navigate 仍需允许一次。" : "所有操作都需要你在 ypi 中允许一次。"}`;
    operatorSummaryEl.className = "notice success";
    operatorInfoEl.textContent = `ypi ${truncate(operator.serviceBaseUrl || activeBaseUrl, 70)} · session ${session}`;
  } else {
    operatorSummaryEl.textContent = "常驻分享已开启。当前无人可操作；请把分享码绑定到目标 ypi chat/session。";
    operatorSummaryEl.className = "notice warning-bg";
    operatorInfoEl.textContent = "尚未绑定；无人可操作，仅分享码可绑定一次";
  }
  permissionModeEl.textContent = `${permissionLabel(permissionMode)} · ${allowedCommandsText(operator, permissionMode)}`;
}

function renderActiveShare(share, settingsBaseUrl = DEFAULT_BASE_URL) {
  if (!share?.shareId) {
    activeShareBox.classList.add("hidden");
    renderShareCode(null);
    return;
  }

  const transport = share.transport || {};
  const command = share.lastCommand || transport.lastCommand;
  const activeBaseUrl = share.baseUrl || settingsBaseUrl;
  activeShareBox.classList.remove("hidden");
  renderLifecyclePill(share);
  renderOperator(share, activeBaseUrl);
  activeShareTitleEl.textContent = truncate(share.tab?.title || "当前分享页", 70);
  activeShareUrlEl.textContent = truncate(share.tab?.url || share.tab?.origin, 95);
  activeBaseUrlEl.textContent = truncate(activeBaseUrl, 95);
  debuggerStatusEl.textContent = debuggerLabel(share.debugger || {});
  debuggerStatusEl.className = (share.debugger?.state && share.debugger.state !== "attached") || share.debugger?.attached === false ? "danger-text" : "";
  lastHeartbeatEl.textContent = formatTime(transport.lastHeartbeatAt || transport.updatedAt);
  lastPollEl.textContent = formatTime(transport.lastPollAt || transport.lastPollStartedAt);
  lastSnapshotEl.textContent = formatTime(share.lastSnapshotAt || transport.lastSnapshotAt);
  transportStatusEl.textContent = transport.lastError ? `${transport.status || "error"}: ${truncate(transport.lastError, 90)}` : (transport.status || "best-effort background polling");
  lastCommandEl.textContent = command
    ? `${command.type || "command"} ${command.ok ? "成功" : "失败"} · ${truncate(command.message, 70)} · ${formatTime(command.completedAt)}`
    : "—";
  fixedBaseUrlNoteEl.classList.toggle("hidden", normalizeBaseUrl(activeBaseUrl) === normalizeBaseUrl(settingsBaseUrl));
  renderShareCode(share);
}

async function saveBaseUrlFromInput(value) {
  const baseUrl = normalizeBaseUrl(value);
  renderConnection(baseUrl, null);
  securityHintEl.classList.toggle("hidden", !shouldWarnAboutBaseUrl(baseUrl));

  const granted = await requestHostPermission(baseUrl);
  if (!granted) throw new Error("未授予该服务地址的 Chrome host permission，已取消保存。");

  const health = await testHealth(baseUrl);
  if (!health.ok) {
    renderConnection(baseUrl, health, { forceInput: true });
    throw new Error(`连接测试失败，未保存新地址：${health.error}`);
  }

  await chrome.storage.local.set({ baseUrl, lastHealth: health });
  renderConnection(baseUrl, health, { forceInput: true });
  return { baseUrl, health };
}

async function load() {
  errorEl.textContent = "";
  try {
    const settings = await getStoredSettings();
    renderConnection(settings.baseUrl, settings.lastHealth);
    const state = await send({ type: "YPI_GET_STATE" });
    const stateBaseUrl = normalizeBaseUrl(state.settings?.baseUrl || state.baseUrl || settings.baseUrl);
    const activeShareBaseUrl = state.activeShare?.baseUrl ? normalizeBaseUrl(state.activeShare.baseUrl) : null;
    const health = await testHealth(stateBaseUrl);
    await chrome.storage.local.set({ lastHealth: health });
    renderConnection(stateBaseUrl, health);
    const activeAddressNote = activeShareBaseUrl && activeShareBaseUrl !== stateBaseUrl
      ? ` 当前分享继续连接创建时的服务地址：${activeShareBaseUrl}。`
      : "";
    statusEl.textContent = health.ok
      ? `已连接 ypi。后台会 best-effort 接收命令；popup 仅用于状态和手动控制。${activeAddressNote}`
      : `无法连接 ypi，请检查服务地址或 ypi web 状态。${activeAddressNote}`;
    renderActiveShare(state.activeShare, stateBaseUrl);
  } catch (error) {
    const settings = await getStoredSettings();
    renderConnection(settings.baseUrl, settings.lastHealth);
    statusEl.textContent = "请先启动 ypi web，或在上方配置正确的服务地址。";
    errorEl.textContent = String(error);
    renderActiveShare(null);
  }
}

saveBaseUrlEl.addEventListener("click", async () => {
  errorEl.textContent = "";
  saveBaseUrlEl.disabled = true;
  try {
    const { baseUrl } = await saveBaseUrlFromInput(baseUrlEl.value);
    statusEl.textContent = `已保存服务地址：${baseUrl}。如已有分享正在进行，它会继续使用创建时的服务地址。`;
    await load();
  } catch (error) {
    errorEl.textContent = String(error);
  } finally {
    saveBaseUrlEl.disabled = false;
  }
});

resetBaseUrlEl.addEventListener("click", async () => {
  errorEl.textContent = "";
  resetBaseUrlEl.disabled = true;
  try {
    baseUrlEl.value = DEFAULT_BASE_URL;
    const health = await testHealth(DEFAULT_BASE_URL);
    await chrome.storage.local.set({ baseUrl: DEFAULT_BASE_URL, lastHealth: health });
    renderConnection(DEFAULT_BASE_URL, health, { forceInput: true });
    statusEl.textContent = health.ok ? "已重置为本机默认服务地址。" : "已重置为本机默认服务地址，但当前无法连接。";
    await load();
  } catch (error) {
    errorEl.textContent = String(error);
  } finally {
    resetBaseUrlEl.disabled = false;
  }
});

baseUrlEl.addEventListener("input", () => {
  try {
    securityHintEl.classList.toggle("hidden", !shouldWarnAboutBaseUrl(baseUrlEl.value));
  } catch {
    securityHintEl.classList.add("hidden");
  }
});

document.getElementById("share").addEventListener("click", async () => {
  errorEl.textContent = "";
  statusEl.textContent = "正在为当前 tab 开启常驻 Browser Share / Chrome debugger…";
  try {
    const share = await send({ type: "YPI_CREATE_SHARE", permissionMode: interactiveEl.checked ? "interactive" : "readonly" });
    statusEl.textContent = "常驻分享已开启。当前无人可操作；请在目标 ypi chat/session 绑定分享码。";
    renderActiveShare(share, normalizeBaseUrl(baseUrlEl.value));
  } catch (error) {
    errorEl.textContent = String(error);
    statusEl.textContent = "分享失败。";
  }
});

document.getElementById("refresh").addEventListener("click", async () => {
  errorEl.textContent = "";
  try {
    await send({ type: "YPI_REFRESH_SNAPSHOT" });
    statusEl.textContent = "快照已刷新，Chrome debugger 会保持连接。";
    await load();
  } catch (error) {
    errorEl.textContent = String(error);
  }
});

document.getElementById("stop").addEventListener("click", async () => {
  errorEl.textContent = "";
  await send({ type: "YPI_STOP_SHARE" });
  statusEl.textContent = "已停止本地分享并释放 debugger。";
  renderActiveShare(null);
});

load();
window.setInterval(() => void load(), 3000);
