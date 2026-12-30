// dsh-tool-session-message —— 跨会话发消息工具（DSH 插件）
//
// 参照 dsh-wsl-tool 的第三方插件写法（不依赖 @deepseek-ai/dsh-tools，
// 直接用 ctx.tools.register(普通对象)，由 profile 的 node_modules 解析）。
//
// 注入 DSH 的 `sessionController` 服务（Remote 类实例，
// 构造：super(ctx, "sessionController", { namespace: "session" })），
// 调用其 prompt(request, signal) 把一条 user 消息投递给任意会话。
// 定义位置：@deepseek-ai/dsh-api-session-controller/lib/index.js:3932（0.4.0-rc.2）
//
// v0.2：消息体自动带「发送方 Session ID」头，便于多窗口互相认证身份与回信。
//       发送方 id 取自工具执行上下文 exec.agent.id（DSH 里 = 当前会话 id）。
// v0.2.1：systemPrompt.section 补有限数字 order，适配 DSH 0.4.0-rc.2（该字段必填）。
// v0.2.2：新增 interrupt 模式（先 cancel 目标会话当前轮次再投递），默认 mode 改为 interrupt；
//         steer（下一步边界注入）与 followup（排队到下一轮）仍可显式指定。

export const name = 'tool-session-message'

export const inject = ['tools', 'sessionController']

const PROMPT_TEXT =
  'Use session_send to deliver a text message to another DSH session (for example, to ask a ' +
  'separate window what it is doing or to hand it new facts). The target session is addressed by ' +
  'its session id; the message is admitted as a normal user prompt and starts a turn if the target ' +
  'is idle. Delivery modes: interrupt (default) cancels the target\'s active turn first and then ' +
  'delivers the message as a fresh turn, so the target stops thinking and processes it ' +
  'immediately; steer injects the message at the target\'s next step boundary without aborting an ' +
  'in-flight model call; followup queues the message as the next user turn and only starts after ' +
  'the target finishes its current turn. Every delivered message is automatically prefixed with ' +
  'the sender session id and a reply hint, so the receiver can answer back with session_send. ' +
  'Delivery only means the host accepted the prompt — it does not mean the target processed it.'

/** 从工具执行上下文里取发送方 session id（DSH: exec.agent.id = 当前会话 id）。 */
function senderSessionIdOf(exec) {
  try {
    const a = exec && exec.agent
    if (a && typeof a.id === 'string' && a.id) return a.id
    if (exec && typeof exec.sessionId === 'string' && exec.sessionId) return exec.sessionId
    if (exec && typeof exec.session === 'string' && exec.session) return exec.session
  } catch {
    /* ignore */
  }
  return 'unknown'
}

/** 给消息体加上发送方身份头与回信提示。 */
function decorate(message, senderId) {
  const lines = [
    '【跨会话消息 · session_send】',
    `from: ${senderId}`,
    `reply: session_send(session_id="${senderId}", message="...")`,
    '',
    message,
  ]
  return lines.join('\n')
}

export function apply(ctx, config = {}) {
  // 可选：给模型一段使用指引（没有 systemPrompt 服务时跳过）
  try {
    if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      // DSH 0.4.0-rc.2 起 section() 要求 order 为有限数字，缺省会抛 TypeError；
      // 排序放在 TOOL_COMPUTER_USE(3000) 与 MCP_SERVERS(3100) 之间。
      ctx.systemPrompt.section({ name: 'tool:session-message', order: 3050, text: PROMPT_TEXT })
    }
  } catch {
    /* 非致命 */
  }

  ctx.tools.register({
    name: 'session_send',
    description:
      'Send a text message to another DSH session by session id. The delivered message is ' +
      'automatically prefixed with your own session id (from: <id>) and a reply hint, so the ' +
      'receiver can answer back. The message is admitted as a user prompt and starts a turn when ' +
      'the target is idle. Returns the host acknowledgement including the sender id.',
    // 注意：ctx.tools.register() 只校验 output.schema，不编译 parameters
    // （defineTool() 才会把 author-facing 的扁平 property map 包成 object root）。
    // 这里直接 register，所以 parameters 必须自带完整的 JSON Schema 根节点，
    // 否则模型请求会因 "schema ... got type: null" 整轮失败。
    // 支持的关键字子集：type / oneOf / properties / required / additionalProperties /
    // items / enum / const + annotations(description/title/default/examples)。
    parameters: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Target session id (exact id or a unique prefix accepted by the host).',
        },
        message: {
          type: 'string',
          description:
            "Message text to deliver as the target session's next user prompt. The plugin prepends a from:<your-session-id> header automatically.",
        },
        mode: {
          type: 'string',
          enum: ['interrupt', 'steer', 'followup'],
          description:
            'Delivery mode: interrupt (default) cancels the target\'s active turn first, then delivers ' +
            'the message as a fresh turn so it is processed immediately; steer injects the message at ' +
            'the target\'s next step boundary without aborting an in-flight model call; followup queues ' +
            'the message as the next user turn after the target finishes its current turn.',
        },
      },
      required: ['session_id', 'message'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: 30_000,
    async execute(args, exec) {
      const sessionId = String(args.session_id || '').trim()
      const message = String(args.message || '')
      if (!sessionId) throw new Error('session_send: session_id is required')
      if (!message.trim()) throw new Error('session_send: message must contain non-whitespace text')

      const controller = ctx.sessionController
      if (!controller || typeof controller.prompt !== 'function') {
        throw new Error('session_send: sessionController.prompt is unavailable in this host')
      }

      const from = senderSessionIdOf(exec)
      const text = decorate(message, from)
      const requestedMode =
        args.mode === 'followup' || args.mode === 'steer' ? args.mode : 'interrupt'

      let cancelInfo
      if (requestedMode === 'interrupt') {
        if (typeof controller.cancel === 'function') {
          try {
            const cancelResult = await controller.cancel({ sessionId })
            cancelInfo = { attempted: true, ok: true, result: cancelResult }
          } catch (error) {
            cancelInfo = {
              attempted: true,
              ok: false,
              errorName: error && error.name,
              errorMessage: error && error.message,
              errorCode: error && error.code,
            }
          }
        } else {
          cancelInfo = { attempted: false, reason: 'sessionController.cancel is unavailable in this host' }
        }
      }

      const request = {
        sessionId,
        content: [{ type: 'text', text }],
        mode: requestedMode === 'steer' ? 'steer' : 'followup',
        requestId: (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
          ? globalThis.crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      }
      const signal = exec && exec.signal ? exec.signal : new AbortController().signal
      try {
        const result = await controller.prompt(request, signal)
        const payload = {
          ok: true,
          from,
          to: sessionId,
          mode: requestedMode,
          promptMode: request.mode,
          requestId: request.requestId,
          result,
        }
        if (cancelInfo) payload.cancel = cancelInfo
        return JSON.stringify(payload, null, 2)
      } catch (error) {
        const detail = {
          ok: false,
          from,
          to: sessionId,
          mode: requestedMode,
          promptMode: request.mode,
          requestId: request.requestId,
          errorName: error && error.name,
          errorMessage: error && error.message,
          errorCode: error && error.code,
          errorData: error && error.data,
        }
        if (cancelInfo) detail.cancel = cancelInfo
        throw new Error(`session_send failed: ${JSON.stringify(detail)}`)
      }
    },
    presentCall: (args) => ({
      title: `session_send → ${args.session_id}`,
      description: String(args.message || '').slice(0, 120),
    }),
  })
}
