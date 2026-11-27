/**
 * Integration test: drive `apply` with a fake host and a real Basic Memory
 * server, then read the note back and assert its shape.
 *
 * This is the test that matters — the unit test proves the string surgery, this
 * one proves the capture actually lands. It writes into the `main` project under
 * `dsh/_itest-<stamp>.md` and the caller is expected to delete that note after.
 *
 * Run: node test/integration.mjs [url] [project]
 */
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'
import { BasicMemoryClient } from '../lib/mcp.js'
import { dailyNotePath, localDate } from '../lib/note.js'

const url = process.argv[2] || 'http://100.120.120.160:8765/mcp'
const project = process.argv[3] || 'main'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Poll until `predicate` holds, or fail with the last value seen.
 *
 * The capture path is deliberately asynchronous — writes queue behind each other
 * and each turn costs a `bm_edit` that may first return NOT_FOUND and then a
 * `bm_write` — so a fixed sleep is a flaky assertion. Wait for the effect.
 */
async function waitFor(label, predicate, { timeoutMs = 20_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await predicate()
    if (last?.ok) return last.value
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}; last: ${JSON.stringify(last)?.slice(0, 400)}`)
}

/** The smallest host surface `apply` touches. */
function fakeHost(logs = []) {
  const handlers = new Map()
  const injected = []
  return {
    logger: {
      info: (m) => logs.push(`info ${m}`),
      warn: (m) => logs.push(`warn ${m}`),
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
    effect(fn) {
      fn()
    },
    /**
     * `ctx.inject` is how the recall half finds the prompt-slot service. The
     * capture half does not use it, so this harness reports the service as
     * absent and the recall branch stays unregistered — which is the real
     * behaviour in a profile without that bundle, and the reason `withoutSlot`
     * defaults to 'off'.
     */
    inject(services, callback) {
      injected.push(services)
      // Service absent: do not invoke the callback.
    },
    /** Services requested through `inject`, so a test can assert on them. */
    get injectedServices() {
      return injected
    },
    emit(event, ...args) {
      for (const handler of handlers.get(event) || []) handler(...args)
    },
  }
}

function session(id, cwd) {
  return { id, header: { cwd } }
}

let seq = 0
const event = (type, data, time = Date.now()) => ({ seq: seq++, type, data, time })

// A real `user/message` carries content as parts, not as a string. This is the
// shape that actually arrives from the host, so the test must use it too —
// passing a bare string here would have hidden the [object Object] bug.
const userMessage = (text) => event('user/message', { content: [{ type: 'text', text }], source: { kind: 'user' } })
const injectedMessage = (content) =>
  event('user/message', { content, source: { kind: 'agentmemory', form: 'instructions' } })
const assistantMessage = (parts) => event('assistant/message', { message: { role: 'assistant', content: parts } })
const turnEnd = () => event('turn/end', { turn: 1, reason: { kind: 'completed' } })

const logs = []
const host = fakeHost(logs)
// The config is nested now: `capture` and `recall` are separate blocks, so a
// machine can capture without recalling. This test drives the capture half.
apply(host, {
  url,
  project,
  capture: { enabled: true, flushDelayMs: 30, maxChars: 200 },
  recall: { enabled: false },
  debug: true,
})

// Use a distinctive workspace so the note path is recognisable and safe to delete.
const cwd = `E:\\gem12\\_itest_${Date.now()}`
const stamp = cwd.split('_').pop()
const s = session(`session-itest-${stamp}`, cwd)

host.emit('session/created', s)

// One turn: an injected block (must be ignored), a real prompt, a step with a
// tool-call-shaped reply, then the final reply, then turn end.
host.emit('session/event', s, injectedMessage('DIAGNOSTIC-CONTEXT-SHOULD-NOT-APPEAR'))
host.emit('session/event', s, userMessage('INTEGRATION-PROMPT-MARKER 请记录这条'))
host.emit('session/event', s, assistantMessage([{ type: 'reasoning', text: 'THINKING-SHOULD-NOT-APPEAR' }]))
host.emit('session/event', s, assistantMessage([{ type: 'text', text: 'INTEGRATION-REPLY-MARKER 已收到' }]))
host.emit('session/event', s, turnEnd())

// A second turn on the same day must append, not overwrite. Issued immediately,
// with no sleep in between, so the queue is genuinely exercised: the second
// turn is captured before the first one's request has left.
host.emit('session/event', s, userMessage('SECOND-TURN-PROMPT'))
host.emit('session/event', s, assistantMessage([{ type: 'text', text: 'SECOND-TURN-REPLY' }]))
host.emit('session/event', s, turnEnd())

const client = new BasicMemoryClient({ url, timeoutMs: 20_000 })

// The plugin computes its own path from the date and the workspace slug; derive
// the same value here rather than scraping the listing, so a path-shape
// regression fails this test instead of being papered over.
const notePath = dailyNotePath(cwd, localDate())

/** Read the note, or report it as absent while the queue is still draining. */
const readNote = async () => {
  const read = await client.callTool('bm_read', { project, identifier: notePath, include_content: true })
  return read.isError || read.text.startsWith('NOT_FOUND') ? '' : read.text
}

const body = await waitFor(
  'both turns to land in the note',
  async () => {
    const text = await readNote()
    return { ok: text.includes('SECOND-TURN-REPLY'), value: text }
  },
)

console.log('--- captured note ---')
console.log(body)
console.log('--- logs ---')
console.log(logs.join('\n') || '(none)')

assert.ok(body.includes('INTEGRATION-PROMPT-MARKER'), 'user prompt missing')
assert.ok(body.includes('INTEGRATION-REPLY-MARKER'), 'assistant reply missing')
assert.ok(body.includes('SECOND-TURN-PROMPT'), 'second turn prompt missing')
assert.ok(body.includes('SECOND-TURN-REPLY'), 'second turn reply missing')
assert.ok(!body.includes('DIAGNOSTIC-CONTEXT-SHOULD-NOT-APPEAR'), 'injected block leaked into the note')
assert.ok(!body.includes('THINKING-SHOULD-NOT-APPEAR'), 'reasoning leaked into the note')
assert.equal((body.match(/---/g) || []).length, 2, 'frontmatter must appear exactly once')
assert.equal((body.match(/INTEGRATION-PROMPT-MARKER/g) || []).length, 1, 'prompt recorded twice')

console.log(`\nPASS — note ${notePath} has both turns, no leakage, single frontmatter`)
