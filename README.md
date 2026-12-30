# dsh-tool-session-message

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的跨会话消息工具：按 session id 把一条 user 消息投递给**另一个会话**——问问另一个窗口在干什么，或者把新信息递给它。

给 DSH 加一个工具 `session_send(session_id, message, mode?)`：把一条 user 消息投递到**另一个会话**（比如另一个窗口），让对方开始一轮或插话。每条消息自动带上发送方 Session ID，便于多窗口互相认证身份并接续任务。

---

## 功能

- `session_send(session_id, message, mode?)` — 把消息投递给同一个 DSH host 里的任意会话。
- **身份头** — 每条投递的消息自动带上前缀：
  ```
  【跨会话消息 · session_send】
  from: session-xxxxxxxx-...
  reply: session_send(session_id="session-xxxxxxxx-...", message="...")
  ```
  接收方因此知道是谁发的、该怎么回。
- `mode`：
  - `"interrupt"`（默认）— 先取消目标当前活跃的轮次，再把消息作为新一轮投递，让目标立刻停止思考并处理它（待处理的 inbox 消息会保留）。
  - `"steer"` — 在目标的下一步边界注入消息，不中止正在进行的模型调用。
  - `"followup"` — 把消息排进目标的下一轮用户消息队列，等目标当前轮结束后才开始。
- 返回宿主回执（结构化 JSON：`ok`、`from`、`to`、`mode`、`promptMode`、`requestId`、`result`；interrupt 时还有 `cancel`）。

## 环境要求

- 已在 DSH `0.4.0-rc.2` 实测；`engines.dsh` 接受 `>=0.2.1-rc.5`（用到 `sessionController` 服务和 `ctx.tools.register`）。
- 目标会话必须在同一个 DSH host 进程里（同一个桌面应用的多个窗口满足这一点）。

## 安装

### 在 DSH 桌面应用里（推荐）

**设置 → 插件 → 添加插件**，然后粘贴：

```
github:BigBugy/dsh-tool-session-message
```

插件管理器接受 npm 包名、GitHub 仓库和本地目录。本包**没有发布到 npm**——请用 `github:` 写法（或下面的本地路径）。

### 用 DSH CLI（仅 CLI 部署）

```sh
dsh plugin --profile <profile> add github:BigBugy/dsh-tool-session-message
```

> 桌面应用不提供 `dsh` 命令；桌面用户请在 设置 → 插件 里安装。

### 手动安装（本地开发）

1. 把本包放到 `<profile>/node_modules/dsh-tool-session-message`（`<profile>` 例如 `~/.dsh/profiles/desktop`）。
2. 在 profile 的 `package.json` 里加上它：
   ```json
   {
     "dependencies": { "dsh-tool-session-message": "link:<path-to-this-package>" },
     "dsh": { "profile": { "bundles": [ "...", "dsh-tool-session-message" ] } }
   }
   ```
3. 包自带 `cordis.patch.yml`（`dsh.bundle.patch`），工具会被插入到整个进程。
4. 重启 DSH（host 插件在启动时加载）。

## 用法

让模型调用，或者直接调用：

```
session_send(session_id="session-0e8596c3-...", message="你在忙什么？简单回一句。")
```

接收方看到带装饰的消息后，可以这样回复：

```
session_send(session_id="<from: 里的那个 id>", message="...")
```

## 工作原理

- DSH 使用 [Cordis](https://github.com/shigma/cordis) 插件框架。插件是一个 ESM 模块，导出 `{ name, inject, apply }`（以及可选的 `Config`）。
- 本插件注入 `["tools", "sessionController"]`，通过 `ctx.tools.register({...})` 注册工具（普通对象，不依赖 `@deepseek-ai/dsh-tools`）。
- 投递调用 `ctx.sessionController.prompt({ sessionId, content: [{ type: "text", text }], mode, requestId }, signal)`：
  - `requestId` **必填**——没有它宿主会以 `prompt rejected` 拒绝。
  - Session id 必须保留 `session-` 前缀。
- `mode: "interrupt"` 会先调用 `ctx.sessionController.cancel({ sessionId })` 取消目标当前轮（保留 inbox），再用 `prompt(..., mode: "followup")` 投递；如果目标没挂载（冷会话）导致 cancel 报 `session/not-found`，会忽略这个错误继续投递。

### 实现备注 / 坑

1. **`parameters` 必须是完整的 JSON Schema 根对象。** `ctx.tools.register()` 只校验 `output.schema`；`parameters` 会原样投影给模型。没有 `{ "type": "object" }` 的扁平属性表会让整个模型请求失败：
   `Invalid schema for function 'session_send': schema must be a JSON Schema of 'type": "object"', got 'type": null'`。
2. **DSH 支持的 schema 子集**：`type` / `oneOf` / `properties` / `required` / `additionalProperties` / `items` / `enum` / `const`，加上注解 `description` / `title` / `default` / `examples`。属性级的 `required: true` 不是合法 JSON Schema。
3. **`requestId`**：每次调用生成一个（`crypto.randomUUID()`），否则宿主会拒绝 prompt。
4. **加载**：签名/导入错误只出现在 host 进程日志里；插件在 DSH 启动时加载，改代码需要重启。
5. **Bundle 元数据**：要在插件管理器 UI 里显示，第三方插件应在 `package.json` 声明 `dsh.bundle.patch`，并列进 profile 的 `dependencies` 和 `dsh.profile.bundles`。
6. **`systemPrompt.section()` 在 DSH 0.4.0-rc.2+ 需要有限数字 `order`**：插件传 `order: 3050`。省略会抛 `prompt section "..." order must be a finite number`；外层 `try/catch` 会静默丢掉 guidance 段。

## 安全说明

- 这个工具允许模型**把用户提示词注入其他会话**，可能在那些会话里开启轮次。把它当成特权自动化对待：只在你自己控制的 profile 里启用。
- 不访问网络、不写文件、不起 shell——只调用宿主的 session controller。
- 消息会作为普通用户消息存进目标会话的记录里。

## 兼容性

| DSH 版本 | 状态 |
|---|---|
| 0.4.0-rc.2 | 已测试（v0.2.1、v0.2.2） |
| 0.2.1-rc.5 | 已测试 |
| 更早 | 未知——可能没有 `sessionController` 服务 |

## 许可证

[MIT](./LICENSE)
