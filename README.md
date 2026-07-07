# YPI Browser Share Extension

Chrome MV3 extension for sharing the current Chrome tab with a specific YPI chat/session through a local `ypi` web bridge.

This project is intentionally separate from `@alan-zhao/yolk-pi-web` so it is not included in the ypi web npm package or Next.js build output.

## What it does

- Lets the user click **分享当前页** in Chrome and generate a short one-time share code.
- Lets the user paste that share code into the target YPI chat/session to bind the page explicitly.
- Attaches Chrome debugger to the selected tab for the lifetime of an active share, so Chrome's debugger infobar remains a visible sharing signal.
- Sends sanitized page snapshots to local ypi:
  - URL/title/origin
  - visible text summary
  - current selection
  - safe interactive element summaries
  - bounded debugger/screenshot metadata when available
- Supports controlled commands (`click`, `type`, `scroll`, `navigate`) through YPI Browser Share tools using the persistent debugger.
- Receives approved commands through background best-effort long-polling with a Chrome alarms wakeup fallback, so the popup is not required to stay open.
- Shows who can operate the tab: no one before binding, then the bound ypi service/session and permission mode after binding.
- Keeps risky actions behind ypi-side confirmation.

## Requirements

- Chrome or a Chromium-based browser with extension developer mode.
- ypi web running locally or at a trusted custom address:

```bash
ypi
# or from yolk-pi-web source:
npm run dev
```

Default bridge URL: `http://localhost:30141`. The popup can save and test another `http://` or `https://` base URL, including a custom port, LAN IP, HTTPS reverse proxy, or reverse-proxy path prefix such as `https://example.com/ypi`.

## Install in Chrome

1. Open Chrome Extensions:
   - `chrome://extensions/`
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this directory:

```text
~/gitProjects/ypi-browser-share-extension
```

5. Pin **YPI Browser Share** if desired.

## How to use

### 1. Start ypi web

Start ypi locally and open the target chat/session.

```bash
ypi
```

or in the ypi web source repo:

```bash
npm run dev
```

If ypi web is not on `http://localhost:30141`, open the extension popup, enter the ypi web base URL under **蛋黄派服务地址**, then click **保存并测试**. The extension normalizes the URL, preserves any path prefix, requests Chrome host permission for non-default origins, and tests `/api/browser-share/health` before saving.

### 2. Generate a share code in Chrome

1. Navigate to the page you want to share.
2. Click the **YPI Browser Share** extension icon.
3. Keep the default read-only mode, or enable **允许操作** if you want to allow controlled actions.
4. Click **分享当前页**. Chrome should keep showing its debugger infobar while the share is active.
5. The popup and tab badge show `CODE`/pending state until a ypi chat binds the code. Copy the displayed short code, for example:

```text
ABC-123
```

### 3. Bind the code in the correct YPI chat/session

1. Go to the exact YPI chat/session that should receive the page.
2. Click **绑定浏览器分享** in the chat input toolbar.
3. Paste the share code.
4. Click **绑定**.

The share is bound only to that current session. This is the main safety mechanism to avoid sharing the page to the wrong chat when multiple sessions are open. After binding, the popup and ypi Browser Share panel display the service base URL, the bound session short id, the permission mode, and whether the persistent debugger is attached.

You can also bind from a brand-new YPI chat before sending the first message. YPI web will lazily create a real empty chat/session, bind the share to it, and reuse that same session for the first prompt so first-turn Browser Share tools can inspect the page. After the first prompt, the chat title is seeded from that first user message rather than staying untitled.

### 4. Use with the agent

Once bound, the agent can use Browser Share tools in that session:

- `browser_share_status`
- `browser_share_snapshot`
- `browser_share_get_selection`
- `browser_share_click`
- `browser_share_type`
- `browser_share_scroll`
- `browser_share_navigate`

Read-only tools can inspect the shared page snapshot. Action tools create commands for the extension and ypi waits for a terminal result (`succeeded`, `failed`, `rejected`, or `timeout`, default 90 seconds) instead of returning only a queued command. In read-only mode every action requires one-time confirmation; in interactive mode `type` and `navigate` still require confirmation while `click` and `scroll` can run directly. If the persistent debugger is detached, blocked, or failed, action commands fail with a clear message instead of silently falling back to a less-visible path.

## Security and privacy

The extension is designed for explicit sharing with a trusted ypi web service:

- It has default host permissions only for:
  - `http://localhost:30141/*`
  - `http://127.0.0.1:30141/*`
- Custom service addresses use Chrome runtime optional host permission (`http://*/*` / `https://*/*`) and are requested only when the user saves that address.
- It does not request `<all_urls>` default host access.
- The main extension manifest includes Chrome `debugger` permission and uses CDP as the primary capture/action path for the active shared tab.
- Debugger attach is persistent for the active share. It is released only when the user stops sharing, ypi unbinds/replaces/expires the share, the tab closes, ypi reports a tombstone/not-found share, or Chrome/another debugger takes over.
- The Chrome debugger infobar, tab-scoped badge, popup card, and ypi Browser Share panel are the intended visible signals that the tab is shared and who can operate it.
- Screenshot data can be captured through CDP with size bounds and is sent through the existing Browser Share bridge with the rest of the sanitized snapshot.
- It injects the content script only after the user clicks share, as a fallback/supplement for readable snapshots; action commands do not silently fall back when persistent debugger is unavailable.
- Share codes are short-lived and single-use on the ypi side.
- Agent tools are scoped to the current ypi session binding and do not accept arbitrary `shareId` input.
- The snapshot collector refuses to include sensitive field values such as:
  - password fields
  - card/CVV/payment-like fields
  - token/secret/OTP-like fields
  - hidden field values
- It does not read cookies or localStorage.

## Current limitations

- This is an unpacked-extension MVP, not a Chrome Web Store package.
- Command transport is best-effort background long-polling with a Chrome alarms fallback; the popup is status/manual-control UI and is not required to stay open for action execution.
- MV3 service workers can still be suspended by Chrome, so command execution may pause until the next poll/alarm wakeup. The popup shows last poll, last snapshot, transport status, and the most recent command when available.
- Future transport options include an offscreen document, WebSocket, or SSE if MV3 best-effort polling is not reliable enough.
- Chrome shows a debugger infobar while CDP is attached. DevTools or another debugger can conflict with attach attempts; in that state the popup and ypi UI show a debugger error and action commands fail until the user closes the conflict and retries/re-shares.
- New shares use the saved service address. If an active share was created before changing settings, stop and recreate the share to move it to the new ypi service. Existing active shares continue to use the base URL captured at creation time.
- ypi web keeps Browser Share state in memory. If ypi restarts, the extension may receive `not_found`/detach control and ask you to share the tab again.

## Development

Validate the extension project:

```bash
npm run build
```

The build script currently validates the manifest and required source files.

Project structure:

```text
manifest.json
src/popup/                 # popup UI
src/service-worker/         # bridge calls and command polling
src/content/                # page snapshot and command execution
scripts/validate.mjs        # lightweight validation
```

## Troubleshooting

### The popup says ypi is unavailable

- Make sure ypi web is running at the popup's configured service address.
- Open `<configured-base-url>/api/browser-share/health` in the browser; it should return JSON with `ok: true`.
- If you use a LAN IP, custom domain, or reverse proxy, click **保存并测试** again and accept the Chrome host permission prompt.

### The share code does not bind

- Share codes expire and are single-use.
- Generate a new code from the extension popup.
- Make sure you paste the code into the intended YPI chat/session.

### The agent cannot see the page

- Confirm the Browser Share pill in the YPI chat input shows a bound Chrome page.
- Click **刷新快照** in the extension popup.
- Ask the agent to call `browser_share_status` first.

### An action command does not execute

- Check the Browser Share panel in ypi for pending approval.
- Click **允许一次** for the command.
- Open the popup to inspect lifecycle, operator, debugger, last poll, transport status, and last command metadata.
- If debugger shows detached/blocked/failed, close DevTools or other debugger users, then retry or stop and share the tab again. Browser Share intentionally does not execute action commands without the persistent debugger.
- Background long-polling should pick up approved commands without keeping the popup open; click **刷新快照** as a manual fallback if Chrome has suspended the service worker.

### The debugger infobar disappeared or ypi says detach requested

- If you clicked **停止分享并释放 debugger**, unbound in ypi, closed the tab, or let an unbound code expire, this is expected.
- If ypi web restarted, the in-memory share may be gone; stop the stale share and generate a new code.
- If Chrome reports another debugger took over, close DevTools/other extensions that use debugger and share again.
