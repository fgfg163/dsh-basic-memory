/**
 * Minimal MCP client for the streamable-http transport.
 *
 * Basic Memory serving `mcp --transport streamable-http` answers JSON-RPC over
 * HTTP, replying with `text/event-stream` frames even for single responses, so
 * every reply is unwrapped from its `data:` lines rather than parsed as JSON.
 *
 * The server hands back an `mcp-session-id` header on `initialize`; every later
 * request must echo it and the stream must be opened once with
 * `notifications/initialized`, otherwise the server rejects the call.
 *
 * Scope: only what the capture path needs — tools/call. No resources, no
 * sampling, no progress, no reconnection. A failed session is dropped and the
 * next call opens a fresh one.
 */

const PROTOCOL_VERSION = '2024-11-05'
const INIT_TIMEOUT_MS = 10_000

function sseToJson(raw) {
  const trimmed = String(raw).trim()
  if (!trimmed) return null
  // A plain JSON body arrives when the server chooses application/json.
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      /* fall through to SSE parsing */
    }
  }
  let last = null
  for (const line of trimmed.split(/\r?\n/)) {
    const text = line.trim()
    if (!text.startsWith('data:')) continue
    const payload = text.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      last = JSON.parse(payload)
    } catch {
      /* keep the previous frame */
    }
  }
  return last
}

/**
 * The text a tool answered with.
 *
 * The `content` parts come FIRST, and that order is load-bearing. With
 * `output_format: "json"` Basic Memory puts the JSON document in
 * `content[0].text`, while `structuredContent.result` holds the same data
 * already rendered as a human-readable list. Preferring the structured field
 * (which this helper originally did) meant a caller asking for JSON silently got
 * the rendered list instead, could not parse it, and reported zero hits.
 *
 * `structuredContent.result` is used only when there is no text part at all.
 */
function extractText(result) {
  if (!result) return ''
  const content = result.content
  if (Array.isArray(content)) {
    const text = content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
    if (text) return text
  }
  const structured = result.structuredContent
  if (structured && typeof structured.result === 'string') return structured.result
  return ''
}

export class McpError extends Error {
  constructor(message, { code = '', isError = false } = {}) {
    super(message)
    this.name = 'McpError'
    this.code = code
    this.isError = isError
  }
}

export class BasicMemoryClient {
  #url
  #timeoutMs
  #sessionId = ''
  #nextId = 1
  #initializing = null

  constructor({ url, timeoutMs = 15_000 } = {}) {
    this.#url = String(url || '').replace(/\/+$/, '')
    this.#timeoutMs = timeoutMs
  }

  get url() {
    return this.#url
  }

  async #post(body, { signal } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs)
    const forwardAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (this.#sessionId) headers['mcp-session-id'] = this.#sessionId
    try {
      const response = await fetch(this.#url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const sessionHeader = response.headers.get('mcp-session-id')
      if (sessionHeader) this.#sessionId = sessionHeader
      const raw = await response.text()
      if (!response.ok) {
        throw new McpError(`HTTP ${response.status} from ${this.#url}: ${raw.slice(0, 300)}`, {
          code: `http_${response.status}`,
        })
      }
      const parsed = sseToJson(raw)
      if (!parsed) throw new McpError('Empty response body from MCP server', { code: 'empty' })
      return parsed
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', forwardAbort)
    }
  }

  async #ensureSession() {
    if (this.#sessionId) return
    if (this.#initializing) return this.#initializing
    this.#initializing = (async () => {
      const init = await this.#post({
        jsonrpc: '2.0',
        id: this.#nextId++,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'dsh-basicmemory-capture', version: '1' },
        },
      })
      if (init?.error) {
        throw new McpError(init.error.message || 'initialize failed', { code: 'initialize' })
      }
      // Open the stream. A rejection here is not fatal for the tools call that
      // follows, so it is best-effort.
      try {
        await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' })
      } catch {
        /* the tools call below decides */
      }
    })()
    try {
      await this.#initializing
    } finally {
      this.#initializing = null
    }
  }

  /** Call one tool. Resolves `{ text, isError }`; throws only on transport faults. */
  async callTool(name, args, { signal } = {}) {
    await this.#ensureSession()
    let reply
    try {
      reply = await this.#post(
        { jsonrpc: '2.0', id: this.#nextId++, method: 'tools/call', params: { name, arguments: args } },
        { signal },
      )
    } catch (error) {
      // A dead session id is the one transport fault worth retrying once.
      if (error instanceof McpError && /http_4\d\d/.test(error.code)) {
        this.#sessionId = ''
        await this.#ensureSession()
        reply = await this.#post(
          { jsonrpc: '2.0', id: this.#nextId++, method: 'tools/call', params: { name, arguments: args } },
          { signal },
        )
      } else {
        throw error
      }
    }
    if (reply?.error) {
      throw new McpError(reply.error.message || `${name} failed`, {
        code: 'rpc',
        isError: true,
      })
    }
    const result = reply?.result
    return { text: extractText(result), isError: result?.isError === true }
  }

  reset() {
    this.#sessionId = ''
  }
}
