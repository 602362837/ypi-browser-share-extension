const statusEl = document.getElementById("status");
const errorEl = document.getElementById("error");
const codeBox = document.getElementById("codeBox");
const shareCodeEl = document.getElementById("shareCode");
const expiresEl = document.getElementById("expires");
const interactiveEl = document.getElementById("interactive");
const activeShareBox = document.getElementById("activeShareBox");
const activeShareTitleEl = document.getElementById("activeShareTitle");
const activeShareUrlEl = document.getElementById("activeShareUrl");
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

function renderActiveShare(share) {
  if (!share?.shareId) {
    activeShareBox.classList.add("hidden");
    renderShareCode(null);
    return;
  }

  const transport = share.transport || {};
  const command = share.lastCommand || transport.lastCommand;
  activeShareBox.classList.remove("hidden");
  activeShareTitleEl.textContent = truncate(share.tab?.title || "当前分享页", 70);
  activeShareUrlEl.textContent = truncate(share.tab?.url || share.tab?.origin, 95);
  permissionModeEl.textContent = share.permissionMode === "interactive" ? "interactive（click/scroll 可自动执行；type/navigate 仍需 ypi 确认）" : "readonly（所有操作需 ypi 确认）";
  lastPollEl.textContent = formatTime(transport.lastPollAt || transport.lastPollStartedAt);
  lastSnapshotEl.textContent = formatTime(share.lastSnapshotAt || transport.lastSnapshotAt);
  transportStatusEl.textContent = transport.lastError ? `${transport.status || "error"}: ${truncate(transport.lastError, 70)}` : (transport.status || "best-effort background polling");
  lastCommandEl.textContent = command
    ? `${command.type || "command"} ${command.ok ? "成功" : "失败"} · ${truncate(command.message, 60)} · ${formatTime(command.completedAt)}`
    : "—";
  renderShareCode(share);
}

async function load() {
  errorEl.textContent = "";
  try {
    const state = await send({ type: "YPI_GET_STATE" });
    const baseUrl = (state.baseUrl || "http://localhost:30141").replace(/\/$/, "");
    const res = await fetch(`${baseUrl}/api/browser-share/health`, { cache: "no-store" });
    statusEl.textContent = res.ok
      ? "已连接本地 ypi。后台会 best-effort 接收命令；popup 仅用于状态和手动控制。"
      : "无法连接本地 ypi。";
    renderActiveShare(state.activeShare);
  } catch (error) {
    statusEl.textContent = "请先启动 ypi web（默认 http://localhost:30141）。";
    errorEl.textContent = String(error);
    renderActiveShare(null);
  }
}

document.getElementById("share").addEventListener("click", async () => {
  errorEl.textContent = "";
  statusEl.textContent = "正在采集当前页安全快照…";
  try {
    const share = await send({ type: "YPI_CREATE_SHARE", permissionMode: interactiveEl.checked ? "interactive" : "readonly" });
    statusEl.textContent = "分享码已生成。请在目标 ypi chat/session 绑定；后台轮询已启动。";
    renderActiveShare(share);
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
