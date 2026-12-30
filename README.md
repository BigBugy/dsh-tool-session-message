# dsh-tool-session-message

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的跨会话消息工具：加一个工具 `session_send(session_id, message, mode?)`，把一条 user 消息投递给**另一个会话**（比如另一个窗口）——问问它在干什么，或者把新信息递给它，让对方开始一轮或插话。每条消息自动带上发送方 Session ID，便于多窗口互相认证身份并接续任务。

Cross-session messaging for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): adds a `session_send(session_id, message, mode?)` tool that delivers a user message to **another session** (for example, a separate window) — ask what it is doing, or hand it new facts. Every delivered message is prefixed with the sender's session id so windows can identify each other and reply.

---

## 功能 / Features

- `session_send(session_id, message, mode?)` — 把消息投递给同一个 DSH host 里的任意会话。
  Deliver a message to any session in the same DSH host.
- **身份头 / Identity header** — 每条投递的消息自动带上前缀： / every delivered message is automatically prefixed with:
  ```
  【跨会话消息 · session_send】
  from: session-xxxxxxxx-...
  reply: session_send(session_id="session-xxxxxxxx-...", message="...")
  ```
  接收方因此知道是谁发的、该怎么回。 / so the receiver knows who sent it and how to answer back.
- `mode`：
  - `"interrupt"`（默认 / default）— 先取消目标当前活跃的轮次，再把消息作为新一轮投递，让目标立刻停止思考并处理它（待处理的 inbox 消息会保留）。 / cancel the target's active turn first, then deliver the message as a fresh turn so the target stops thinking and processes it immediately (pending inbox items are kept).
  - `"steer"` — 在目标的下一步边界注入消息，不中止正在进行的模型调用。 / inject the message at the target's next step boundary without aborting an in-flight model call.
  - `"followup"` — 把消息排进目标的下一轮用户消息队列，等目标当前轮结束后才开始。 / queue the message as the target's next user turn; it only starts after the target finishes its current turn.
- 返回宿主回执（结构化 JSON：`ok`、`from`、`to`、`mode`、`promptMode`、`requestId`、`result`；interrupt 时还有 `cancel`）。 / Returns the host acknowledgement as structured JSON (`ok`, `from`, `to`, `mode`, `promptMode`, `requestId`, `result`; plus `cancel` for interrupt).

## 环境要求 / Requirements

- 已在 DSH `0.4.0-rc.2` 实测；`engines.dsh` 接受 `>=0.2.1-rc.5`（用到 `sessionController` 服务和 `ctx.tools.register`）。 / DSH `0.4.0-rc.2` tested; `engines.dsh` accepts `>=0.2.1-rc.5` (uses the `sessionController` service and `ctx.tools.register`).
- 目标会话必须在同一个 DSH host 进程里（同一个桌面应用的多个窗口满足这一点）。 / The target session must live in the same DSH host process (multiple windows of one desktop app satisfy this).

## 安装 / Install

### 在 DSH 桌面应用里（推荐） / In the DSH desktop app (recommended)

**设置 → 插件 → 添加插件**，然后粘贴： / **Settings → Plugins → Add plugin**, then paste:

```
github:BigBugy/dsh-tool-session-message
```

插件管理器接受 npm 包名、GitHub 仓库和本地目录。本包**没有发布到 npm**——请用 `github:` 写法（或下面的本地路径）。 / The plugin manager accepts npm package names, GitHub repositories and local directories. This package is **not published to npm** — use the `github:` spec (or the local path below).

### 用 DSH CLI（仅 CLI 部署） / With the DSH CLI (CLI deployments only)

```sh
dsh plugin --profile <profile> add github:BigBugy/dsh-tool-session-message
```

> 桌面应用不提供 `dsh` 命令；桌面用户请在 设置 → 插件 里安装。 / The desktop app does not ship a `dsh` command; desktop users install through Settings → Plugins.

### 手动安装（本地开发） / Manual (local development)

1. 把本包放到 `<profile>/node_modules/dsh-tool-session-message`（`<profile>` 例如 `~/.dsh/profiles/desktop`）。 / Put this package at `<profile>/node_modules/dsh-tool-session-message` (`<profile>` is e.g. `~/.dsh/profiles/desktop`).
2. 在 profile 的 `package.json` 里加上它： / Add it to the profile's `package.json`:
   ```json
   {
     "dependencies": { "dsh-tool-session-message": "link:<path-to-this-package>" },
     "dsh": { "profile": { "bundles": [ "...", "dsh-tool-session-message" ] } }
   }
   ```
3. 包自带 `cordis.patch.yml`（`dsh.bundle.patch`），工具会被插入到整个进程。 / The package ships its own `cordis.patch.yml` with `dsh.bundle.patch`, so the tool is inserted process-wide.
4. 重启 DSH（host 插件在启动时加载）。 / Restart DSH (host plugins load at startup).

## 用法 / Usage

让模型调用，或者直接调用： / Ask the model to call, or call directly:

```
session_send(session_id="session-0e8596c3-...", message="你在忙什么？简单回一句。")
```

接收方看到带装饰的消息后，可以这样回复： / The receiver sees the decorated message and can answer with:

```
session_send(session_id="<from: 里的那个 id / the id in from:>", message="...")
```

## 工作原理 / How it works

- DSH 使用 [Cordis](https://github.com/shigma/cordis) 插件框架。插件是一个 ESM 模块，导出 `{ name, inject, apply }`（以及可选的 `Config`）。 / DSH uses the [Cordis](https://github.com/shigma/cordis) plugin framework. A plugin is an ESM module exporting `{ name, inject, apply }` (and optionally `Config`).
- 本插件注入 `["tools", "sessionController"]`，通过 `ctx.tools.register({...})` 注册工具（普通对象，不依赖 `@deepseek-ai/dsh-tools`）。 / This plugin injects `["tools", "sessionController"]` and registers a tool via `ctx.tools.register({...})` (plain object — no `@deepseek-ai/dsh-tools` dependency).
- 投递调用 `ctx.sessionController.prompt({ sessionId, content: [{ type: "text", text }], mode, requestId }, signal)`： / Delivery calls `ctx.sessionController.prompt({ sessionId, content: [{ type: "text", text }], mode, requestId }, signal)`:
  - `requestId` **必填**——没有它宿主会以 `prompt rejected` 拒绝。 / `requestId` is **required** — without it the host rejects with `prompt rejected`.
  - Session id 必须保留 `session-` 前缀。 / Session ids must keep their `session-` prefix.
- `mode: "interrupt"` 会先调用 `ctx.sessionController.cancel({ sessionId })` 取消目标当前轮（保留 inbox），再用 `prompt(..., mode: "followup")` 投递；如果目标没挂载（冷会话）导致 cancel 报 `session/not-found`，会忽略这个错误继续投递。 / `mode: "interrupt"` first calls `ctx.sessionController.cancel({ sessionId })` to cancel the target's active turn (keeping the inbox), then delivers with `prompt(..., mode: "followup")`; if the target is not attached (cold session) and cancel fails with `session/not-found`, the error is ignored and delivery continues.

### 实现备注 / 坑 / Implementation notes / pitfalls

1. **`parameters` 必须是完整的 JSON Schema 根对象。** `ctx.tools.register()` 只校验 `output.schema`；`parameters` 会原样投影给模型。没有 `{ "type": "object" }` 的扁平属性表会让整个模型请求失败：`Invalid schema for function 'session_send': schema must be a JSON Schema of 'type": "object"', got 'type": null'`。 / **`parameters` must be a complete JSON Schema root.** `ctx.tools.register()` validates only `output.schema`; `parameters` is projected to the model as-is. A flat property map without `{ "type": "object" }` makes the whole model request fail with the same error.
2. **DSH 支持的 schema 子集**：`type` / `oneOf` / `properties` / `required` / `additionalProperties` / `items` / `enum` / `const`，加上注解 `description` / `title` / `default` / `examples`。属性级的 `required: true` 不是合法 JSON Schema。 / **DSH's supported schema subset**: `type` / `oneOf` / `properties` / `required` / `additionalProperties` / `items` / `enum` / `const`, plus annotations `description` / `title` / `default` / `examples`. Property-level `required: true` is not valid JSON Schema.
3. **`requestId`**：每次调用生成一个（`crypto.randomUUID()`），否则宿主会拒绝 prompt。 / **`requestId`**: generate one per call (`crypto.randomUUID()`), otherwise the host rejects the prompt.
4. **加载**：签名/导入错误只出现在 host 进程日志里；插件在 DSH 启动时加载，改代码需要重启。 / **Loading**: signature/import errors surface only in the host process log; the plugin is loaded at DSH startup, so code changes require a restart.
5. **Bundle 元数据**：要在插件管理器 UI 里显示，第三方插件应在 `package.json` 声明 `dsh.bundle.patch`，并列进 profile 的 `dependencies` 和 `dsh.profile.bundles`。 / **Bundle metadata**: to appear in the plugin manager UI, a third-party plugin should declare `dsh.bundle.patch` in `package.json` and be listed in the profile's `dependencies` + `dsh.profile.bundles`.
6. **`systemPrompt.section()` 在 DSH 0.4.0-rc.2+ 需要有限数字 `order`**：插件传 `order: 3050`。省略会抛 `prompt section "..." order must be a finite number`；外层 `try/catch` 会静默丢掉 guidance 段。 / **`systemPrompt.section()` needs a finite `order` on DSH 0.4.0-rc.2+**: the plugin passes `order: 3050`. Omitting it throws `prompt section "..." order must be a finite number`; the surrounding `try/catch` would silently drop the guidance section.

## 安全说明 / Security notes

- 这个工具允许模型**把用户提示词注入其他会话**，可能在那些会话里开启轮次。把它当成特权自动化对待：只在你自己控制的 profile 里启用。 / The tool lets a model **inject user prompts into other sessions**, which can start turns in those sessions. Treat it like any privileged automation: enable it only in profiles you control.
- 不访问网络、不写文件、不起 shell——只调用宿主的 session controller。 / No network access, no file writes, no shell — it only calls the host's session controller.
- 消息会作为普通用户消息存进目标会话的记录里。 / Messages are stored in the target session transcript as ordinary user messages.

## 兼容性 / Compatibility

| DSH 版本 / DSH version | 状态 / Status |
|---|---|
| 0.4.0-rc.2 | 已测试 / tested (v0.2.1, v0.2.2) |
| 0.2.1-rc.5 | 已测试 / tested |
| 更早 / older | 未知——可能没有 `sessionController` 服务 / unknown — `sessionController` service may not exist |

## 许可证 / License

[MIT](./LICENSE)
