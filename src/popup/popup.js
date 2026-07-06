const statusEl = document.getElementById("status");
const errorEl = document.getElementById("error");
const codeBox = document.getElementById("codeBox");
const shareCodeEl = document.getElementById("shareCode");
const expiresEl = document.getElementById("expires");
const interactiveEl = document.getElementById("interactive");

function send(message) {
  return chrome.runtime.sendMessage(message).then((response) => {
    if (!response?.ok) throw new Error(response?.error || "Extension request failed");
    return response.result;
  });
}

function renderShare(share) {
  if (!share?.shareCode) {
    codeBox.classList.add("hidden");
    return;
  }
  codeBox.classList.remove("hidden");
  shareCodeEl.textContent = share.shareCode;
  expiresEl.textContent = share.expiresAt ? `有效期至 ${new Date(share.expiresAt).toLocaleTimeString()}` : "分享码单次使用";
}

async function load() {
  errorEl.textContent = "";
  try {
    const state = await send({ type: "YPI_GET_STATE" });
    const baseUrl = (state.baseUrl || "http://localhost:30141").replace(/\/$/, "");
    const res = await fetch(`${baseUrl}/api/browser-share/health`);
    statusEl.textContent = res.ok ? "已连接本地 ypi。点击分享后复制短码到目标 chat。" : "无法连接本地 ypi。";
    renderShare(state.activeShare);
  } catch (error) {
    statusEl.textContent = "请先启动 ypi web（默认 http://localhost:30141）。";
    errorEl.textContent = String(error);
  }
}

async function pollCommandsQuietly() {
  try {
    const state = await send({ type: "YPI_GET_STATE" });
    if (state.activeShare?.shareId) await send({ type: "YPI_POLL_COMMANDS" });
  } catch {
    // Popup polling is best-effort; explicit Refresh shows errors.
  }
}

document.getElementById("share").addEventListener("click", async () => {
  errorEl.textContent = "";
  statusEl.textContent = "正在采集当前页安全快照…";
  try {
    const share = await send({ type: "YPI_CREATE_SHARE", permissionMode: interactiveEl.checked ? "interactive" : "readonly" });
    statusEl.textContent = "分享码已生成。请在目标 ypi chat/session 绑定。";
    renderShare(share);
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
  } catch (error) {
    errorEl.textContent = String(error);
  }
});

document.getElementById("stop").addEventListener("click", async () => {
  errorEl.textContent = "";
  await send({ type: "YPI_STOP_SHARE" });
  statusEl.textContent = "已停止本地分享。";
  renderShare(null);
});

load();
window.setInterval(() => void pollCommandsQuietly(), 2000);
