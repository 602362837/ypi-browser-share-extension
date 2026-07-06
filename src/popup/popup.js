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
const activeShareTitleEl = document.getElementById("activeShareTitle");
const activeShareUrlEl = document.getElementById("activeShareUrl");
const activeBaseUrlEl = document.getElementById("activeBaseUrl");
const permissionModeEl = document.getElementById("permissionMode");
const lastPollEl = document.getElementById("lastPoll");
const lastSnapshotEl = document.getElementById("lastSnapshot");
const transportStatusEl = document.getElementById("transportStatus");
const lastCommandEl = document.getElementById("lastCommand");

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
  // Chrome match patterns do not include ports. Request scheme + host so custom ports and reverse-proxy paths work.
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
  activeShareTitleEl.textContent = truncate(share.tab?.title || "当前分享页", 70);
  activeShareUrlEl.textContent = truncate(share.tab?.url || share.tab?.origin, 95);
  activeBaseUrlEl.textContent = truncate(activeBaseUrl, 95);
  permissionModeEl.textContent = share.permissionMode === "interactive" ? "interactive（click/scroll 可自动执行；type/navigate 仍需 ypi 确认）" : "readonly（所有操作需 ypi 确认）";
  lastPollEl.textContent = formatTime(transport.lastPollAt || transport.lastPollStartedAt);
  lastSnapshotEl.textContent = formatTime(share.lastSnapshotAt || transport.lastSnapshotAt);
  transportStatusEl.textContent = transport.lastError ? `${transport.status || "error"}: ${truncate(transport.lastError, 70)}` : (transport.status || "best-effort background polling");
  lastCommandEl.textContent = command
    ? `${command.type || "command"} ${command.ok ? "成功" : "失败"} · ${truncate(command.message, 60)} · ${formatTime(command.completedAt)}`
    : "—";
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
  statusEl.textContent = "正在采集当前页安全快照…";
  try {
    const share = await send({ type: "YPI_CREATE_SHARE", permissionMode: interactiveEl.checked ? "interactive" : "readonly" });
    statusEl.textContent = "分享码已生成。请在目标 ypi chat/session 绑定；后台轮询已启动。";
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
    statusEl.textContent = "快照已刷新。";
    await load();
  } catch (error) {
    errorEl.textContent = String(error);
  }
});

document.getElementById("stop").addEventListener("click", async () => {
  errorEl.textContent = "";
  await send({ type: "YPI_STOP_SHARE" });
  statusEl.textContent = "已停止本地分享。";
  renderActiveShare(null);
});

load();
window.setInterval(() => void load(), 3000);
