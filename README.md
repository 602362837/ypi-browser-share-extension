# YPI Browser Share Extension

YPI Browser Share 是一个 Chrome Manifest V3 扩展，用于把当前 Chrome 标签页安全、明确地分享给指定的 YPI 聊天/会话。扩展会通过本地或可信的 `ypi` Web 桥接服务生成一次性分享码，并在用户完成绑定后向对应会话提供页面快照和受控浏览器操作能力。

本项目有意独立于 `@alan-zhao/yolk-pi-web`，不会被打包进 ypi web 的 npm 包或 Next.js 构建产物中。

## 功能概览

- 在 Chrome 中点击 **分享当前页**，生成短时有效的一次性分享码。
- 在目标 YPI 聊天/会话中粘贴分享码，明确绑定当前页面。
- 分享期间持续附加 Chrome debugger，让 Chrome 顶部 debugger 提示条成为可见的分享状态信号。
- 向本地 ypi 发送经过脱敏的页面快照，包括：
  - URL、标题、来源域名；
  - 可见文本摘要；
  - 当前选中文本；
  - 安全的交互元素摘要；
  - 可用时的受限 debugger/截图元数据。
- 支持通过 YPI Browser Share 工具执行受控命令：`click`、`type`、`scroll`、`navigate`。
- 通过后台长轮询和 Chrome alarms 兜底接收已批准命令，弹窗无需一直打开。
- 在未绑定、已绑定、只读/允许操作等状态下清晰展示谁可以查看或操作当前标签页。
- 风险操作始终由 ypi 侧确认流程保护。

## 快速安装

这是一个未上架 Chrome Web Store 的开发版扩展，需要以“加载已解压的扩展程序”的方式安装。

1. 确保本机已经能运行 ypi web：

   ```bash
   ypi
   ```

   默认服务地址为 `http://localhost:30141`。

2. 打开 Chrome 扩展管理页：

   ```text
   chrome://extensions/
   ```

3. 开启右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**。
5. 选择本项目目录，也就是包含 `manifest.json` 的目录。
6. 建议把 **YPI Browser Share** 固定到 Chrome 工具栏，方便分享页面。

更详细的安装、升级、卸载和常见问题说明见：[INSTALL.md](./INSTALL.md)。

## 使用方法

### 1. 启动 ypi web

先启动 ypi，并打开要绑定页面的目标聊天/会话。

```bash
ypi
```

如果你从 `yolk-pi-web` 源码仓库启动，也可以使用：

```bash
npm run dev
```

如果 ypi web 不在默认地址 `http://localhost:30141`，请打开扩展弹窗，在 **蛋黄派服务地址** 中输入实际服务地址，然后点击 **保存并测试**。扩展会规范化 URL、保留路径前缀、在非默认来源上请求 Chrome host permission，并通过 `/api/browser-share/health` 做连通性检查。

支持的地址可以是自定义端口、局域网 IP、HTTPS 反向代理或带路径前缀的代理地址，例如：

```text
https://example.com/ypi
```

### 2. 在 Chrome 中生成分享码

1. 打开要分享给 YPI 的网页。
2. 点击工具栏中的 **YPI Browser Share** 扩展图标。
3. 默认保持只读模式；如果希望允许 agent 执行受控操作，可以开启 **允许操作**。
4. 点击 **分享当前页**。
5. Chrome 应显示 debugger 提示条，扩展弹窗和标签页徽标会显示 `CODE`/等待绑定状态。
6. 复制弹窗中的短分享码，例如：

   ```text
   ABC-123
   ```

### 3. 在正确的 YPI 会话中绑定分享码

1. 回到应接收该页面的 YPI 聊天/会话。
2. 点击聊天输入区工具栏中的 **绑定浏览器分享**。
3. 粘贴分享码。
4. 点击 **绑定**。

分享只会绑定到当前 YPI 会话。这是避免多个会话同时打开时误分享给错误聊天的主要安全机制。绑定后，扩展弹窗和 YPI Browser Share 面板会显示服务地址、会话短 ID、权限模式以及 persistent debugger 是否已附加。

也可以在全新的 YPI 聊天中先绑定分享码再发送第一条消息。YPI web 会延迟创建真实空会话，将分享绑定到该会话，并让第一轮 Browser Share 工具能够检查页面。

### 4. 与 agent 配合使用

绑定完成后，当前会话中的 agent 可以使用以下 Browser Share 工具：

- `browser_share_status`
- `browser_share_snapshot`
- `browser_share_get_selection`
- `browser_share_click`
- `browser_share_type`
- `browser_share_scroll`
- `browser_share_navigate`

只读工具可以检查共享页面快照。操作工具会向扩展发送命令，并等待终态结果（`succeeded`、`failed`、`rejected` 或 `timeout`，默认 90 秒），而不是只返回“已排队”。

在只读模式下，所有操作都需要一次性确认；在允许操作模式下，`type` 和 `navigate` 仍需要确认，`click` 和 `scroll` 可以直接执行。如果 persistent debugger 已分离、被阻塞或失败，操作命令会明确失败，不会静默降级到不明显的执行路径。

## 安全与隐私

该扩展面向“用户明确分享给可信 ypi web 服务”的场景设计：

- 默认 host permissions 仅包含：
  - `http://localhost:30141/*`
  - `http://127.0.0.1:30141/*`
- 自定义服务地址使用 Chrome runtime optional host permission（`http://*/*` / `https://*/*`），只在用户保存该地址时请求。
- 不默认请求 `<all_urls>` 站点访问权限。
- manifest 包含 Chrome `debugger` 权限，并使用 CDP 作为当前共享标签页的主要采集和操作路径。
- 分享期间 debugger 会持续附加；只有在用户停止分享、ypi 解绑/替换/过期分享、标签页关闭、ypi 返回分享不存在或 Chrome/其他 debugger 接管时才会释放。
- Chrome debugger 提示条、标签页徽标、扩展弹窗和 YPI Browser Share 面板共同作为页面被分享以及操作者身份的可见信号。
- 截图数据通过 CDP 受限采集，并随脱敏快照通过现有 Browser Share 桥接发送。
- 内容脚本只会在用户点击分享后注入，作为可读快照的补充/兜底；当 persistent debugger 不可用时，操作命令不会静默兜底执行。
- 分享码在 ypi 侧短时有效且只能使用一次。
- Agent 工具只作用于当前 YPI 会话绑定，不接受任意 `shareId` 输入。
- 快照采集会拒绝包含敏感字段值，例如：
  - 密码字段；
  - 银行卡、CVV、支付相关字段；
  - token、secret、OTP 等字段；
  - 隐藏字段值。
- 不读取 cookies 或 localStorage。

## 当前限制

- 当前是未打包发布的开发版扩展，不是 Chrome Web Store 安装包。
- 命令传输使用后台长轮询和 Chrome alarms 兜底；弹窗只是状态和手动控制界面，不要求一直打开。
- Manifest V3 service worker 仍可能被 Chrome 挂起，因此命令执行可能暂停到下一次 poll/alarm 唤醒。弹窗会展示最近轮询、最近快照、传输状态和最近命令信息。
- 如果后续需要更可靠的传输，可以考虑 offscreen document、WebSocket 或 SSE。
- CDP 附加期间 Chrome 会显示 debugger 提示条。DevTools 或其他使用 debugger 的扩展可能与附加冲突；此时弹窗和 YPI UI 会显示 debugger 错误，直到用户关闭冲突来源并重试/重新分享。
- 新分享会使用当前保存的服务地址。修改设置前创建的活跃分享仍使用创建时的 base URL，需要停止并重新分享才能切换到新服务地址。
- ypi web 当前在内存中保存 Browser Share 状态。如果 ypi 重启，扩展可能收到 `not_found`/detach 控制，并要求重新分享标签页。

## 开发与校验

校验扩展项目：

```bash
npm run build
```

当前 build 脚本会校验 manifest 和必需源码文件。

项目结构：

```text
manifest.json
src/popup/                 # 弹窗 UI
src/service-worker/        # 桥接调用与命令轮询
src/content/               # 页面快照与命令执行
scripts/validate.mjs       # 轻量校验脚本
```

## 故障排查

### 扩展弹窗提示 ypi 不可用

- 确认 ypi web 已在弹窗配置的服务地址运行。
- 在浏览器中打开 `<configured-base-url>/api/browser-share/health`，应返回包含 `ok: true` 的 JSON。
- 如果使用局域网 IP、自定义域名或反向代理，请再次点击 **保存并测试**，并接受 Chrome host permission 提示。

### 分享码无法绑定

- 分享码会过期且只能使用一次。
- 从扩展弹窗重新生成分享码。
- 确认分享码粘贴到了目标 YPI 聊天/会话。

### Agent 看不到页面

- 确认 YPI 聊天输入区的 Browser Share 标识显示已绑定 Chrome 页面。
- 在扩展弹窗点击 **刷新快照**。
- 先让 agent 调用 `browser_share_status` 检查状态。

### 操作命令没有执行

- 检查 ypi 中的 Browser Share 面板是否有待批准命令。
- 对命令点击 **允许一次**。
- 打开扩展弹窗，查看生命周期、操作者、debugger、最近轮询、传输状态和最近命令元数据。
- 如果 debugger 显示 detached/blocked/failed，关闭 DevTools 或其他使用 debugger 的扩展，然后重试或停止后重新分享。Browser Share 不会在缺少 persistent debugger 的情况下执行操作命令。
- 后台长轮询通常无需保持弹窗打开也能接收已批准命令；如果 Chrome 挂起了 service worker，可点击 **刷新快照** 作为手动兜底。

### debugger 提示条消失，或 ypi 提示请求分离

- 如果你点击了 **停止分享并释放 debugger**、在 ypi 中解绑、关闭了标签页，或未绑定分享码已过期，这是预期行为。
- 如果 ypi web 重启，内存中的分享状态可能已丢失；请停止旧分享并重新生成分享码。
- 如果 Chrome 提示另一个 debugger 接管，请关闭 DevTools 或其他使用 debugger 的扩展后重新分享。
