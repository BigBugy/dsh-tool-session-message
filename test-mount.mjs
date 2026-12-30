// Offline harness for dsh-tool-session-message: mount it against a mock ctx,
// then assert the registered definition obeys DSH's enforced schema subset
// (type/oneOf/properties/required/additionalProperties/items/enum/const + annotations).
import assert from 'node:assert/strict'

const targetUrl = process.argv[2]
  ? new URL('file:///' + process.argv[2].replace(/\\/g, '/'))
  : new URL('./lib/index.js', import.meta.url)
const mod = await import(targetUrl.href + '?t=' + Date.now())

const CONSTRAINT = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])
const ANNOTATION = new Set(['description', 'title', 'default', 'examples'])
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

const violations = []
function check(node, path) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    violations.push(`${path} must be a schema object`)
    return
  }
  for (const key of Object.keys(node)) {
    if (CONSTRAINT.has(key) || ANNOTATION.has(key)) continue
    violations.push(`${path}.${key} is not a supported keyword`)
  }
  if ('description' in node && typeof node.description !== 'string') violations.push(`${path}.description must be a string`)
  if ('type' in node) {
    if (!TYPES.has(node.type)) violations.push(`${path}.type must be one of the supported types`)
    if (node.type === 'object') {
      if (node.properties !== undefined) {
        if (typeof node.properties !== 'object' || Array.isArray(node.properties)) violations.push(`${path}.properties must be a map`)
        else for (const [k, v] of Object.entries(node.properties)) check(v, `${path}.properties.${k}`)
      }
      if (node.required !== undefined) {
        if (!Array.isArray(node.required) || node.required.some((k) => typeof k !== 'string')) {
          violations.push(`${path}.required must be a string array`)
        } else if (node.properties) {
          for (const k of node.required) if (!(k in node.properties)) violations.push(`${path}.required names unknown property ${k}`)
        }
      }
      if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
        violations.push(`${path}.additionalProperties must be a boolean`)
      }
    }
    if (node.type === 'array' && node.items !== undefined) check(node.items, `${path}.items`)
    if ((node.type === 'string' || node.type === 'number' || node.type === 'integer') && node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0) violations.push(`${path}.enum must be a non-empty array`)
      else if (node.enum.some((v) => typeof v !== node.type)) violations.push(`${path}.enum members must match type`)
    }
  } else if (!('oneOf' in node)) {
    violations.push(`${path} declares neither type nor oneOf`)
  }
  if ('oneOf' in node && 'type' in node) violations.push(`${path} cannot declare both type and oneOf`)
}

let captured
const calls = []
const cancelCalls = []
const sections = []
const ctx = {
  tools: {
    register(def) {
      captured = def
      return () => {}
    },
  },
  sessionController: {
    async cancel(request) {
      cancelCalls.push(request)
      return { accepted: true }
    },
    async prompt(request, signal) {
      assert.ok(signal instanceof AbortSignal, 'signal must be an AbortSignal')
      ;(signal).throwIfAborted()
      calls.push(request)
      return { accepted: true }
    },
  },
  systemPrompt: {
    section(section) {
      assert.equal(typeof section.name, 'string', 'guidance section name must be a string')
      assert.ok(Number.isFinite(section.order), 'guidance section order must be a finite number (required by DSH 0.4.0-rc.2)')
      assert.ok(typeof section.text === 'string' || typeof section.text === 'function', 'guidance section text must be a string or function')
      sections.push(section)
      return () => {}
    },
  },
}

assert.equal(typeof mod.apply, 'function', 'module must export apply()')
mod.apply(ctx, {})

console.log('name         :', mod.name)
console.log('inject       :', JSON.stringify(mod.inject))
assert.ok(captured, 'apply() must register exactly one tool via ctx.tools.register')
console.log('tool         :', captured.name)
console.log('output.schema:', JSON.stringify(captured.output.schema))
assert.equal(sections.length, 1, 'apply() must register one system prompt guidance section')
assert.equal(sections[0].name, 'tool:session-message')
console.log('guidance     :', JSON.stringify({ name: sections[0].name, order: sections[0].order }))

check(captured.parameters, 'parameters')
console.log('parameters   :', JSON.stringify(captured.parameters, null, 2))
console.log('violations   :', violations.length === 0 ? 'none' : JSON.stringify(violations, null, 2))
assert.equal(violations.length, 0, 'parameters must stay inside the enforced subset')
assert.equal(captured.parameters.type, 'object', 'root type must be "object"')

// Exercise execute() against the mock service.
const out = await captured.execute({ session_id: 'session-abc', message: 'progress?' }, { signal: new AbortController().signal })
console.log('execute out  :', out)
console.log('request sent :', JSON.stringify(calls[0]))
assert.equal(cancelCalls.length, 1, 'default interrupt mode must cancel the target first')
assert.equal(cancelCalls[0].sessionId, 'session-abc')
assert.equal(calls[0].mode, 'followup', 'after cancel the prompt is delivered as a followup turn')
assert.match(out, /"mode": "interrupt"/)

// steer passes through without cancel; followup passes through without cancel.
await captured.execute({ session_id: 'session-abc', message: 'hello', mode: 'steer' }, {})
console.log('steer request:', JSON.stringify(calls[1]))
assert.equal(calls[1].mode, 'steer')
await captured.execute({ session_id: 'session-abc', message: 'later', mode: 'followup' }, {})
assert.equal(calls[2].mode, 'followup')
assert.equal(cancelCalls.length, 1, 'steer/followup must not cancel the target')

// explicit interrupt cancels then prompts as followup.
await captured.execute({ session_id: 'session-abc', message: 'now', mode: 'interrupt' }, {})
assert.equal(cancelCalls.length, 2)
assert.equal(calls[3].mode, 'followup')

// cancel failure must not block delivery.
ctx.sessionController.cancel = async () => { throw Object.assign(new Error('not attached'), { code: 'session/not-found' }) }
const out2 = await captured.execute({ session_id: 'session-abc', message: 'still deliver' }, {})
assert.match(out2, /"ok": false/)
assert.equal(calls.length, 5, 'prompt must still be delivered when cancel fails')

// The pre-fix shape (flat property map) must be reported as a violation.
const before = { session_id: { type: 'string' }, message: { type: 'string' } }
const probe = []
const saved = violations.length
check(before, 'parameters')
probe.push(...violations.slice(saved))
violations.length = saved
console.log('old shape    :', probe.length > 0 ? 'REJECTED (' + probe[0] + ')' : 'accepted (unexpected)')

console.log('\nRESULT: PASS')
