/**
 * @fgfg163/dsh-basicmemory-capture
 *
 * Records DSH conversations into a Basic Memory knowledge base as Markdown
 * notes. One note per workspace per calendar day, appended to as the day goes.
 *
 * ## Why a separate plugin
 *
 * Basic Memory's own integrations cover Claude Code, Codex, Pi, OpenClaw and
 * Hermes. None of them is a DSH plugin, and its harness hooks only write
 * lifecycle envelopes into a local inbox — not conversation content. The MCP
 * bridge in `cordis.patch.yml` gives an agent the `bm_*` tools, but tools only
 * write when someone calls them. This plugin is the missing capture half: it
 * listens to session events and writes on its own.
 *
 * ## What it records
 *
 *   - each user prompt, once per turn
 *   - the assistant's final reply, once per turn
 *
 * Reasoning, tool calls and tool output are deliberately NOT recorded. They are
 * the bulk of a transcript and the least useful part of it when searching
 * later; DSH's own session log keeps them in full.
 *
 * ## Failure behaviour
 *
 * Capture is fail-open and fire-and-forget, like Basic Memory's own harness
 * hooks. A refused connection, a slow server or a malformed note must never
 * break the conversation, so every write is wrapped and every error is logged
 * once and dropped. Writes are serialized per session, so two turns cannot
 * interleave two appends into the same note.
 */
import { Config } from './config.js'
import { BasicMemoryClient, McpError } from './mcp.js'
import {
  composeBlock,
  filterResults,
  parseSearchResult,
  promptOf,
} from './recall.js'
import {
  INDEX_NOTE_PATH,
  INDEX_SEED,
  dailyNotePath,
  dailyNoteSeed,
  indexLine,
  localDate,
  oneLine,
  sanitize,
  transcriptLine,
} from './note.js'

export const name = 'basic-memory'

const ASSISTANT_MAX_DEFAULT = 600

/** Read a config field that may be a plain value or a reactive reference. */
function plain(value) {
  return value && typeof value.get === 'function' ? value.get() : value
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The visible text of an assistant message.
 *
 * `data.message.content` is either a string or an array of parts. Only `text`
 * parts are taken: `reasoning` parts are the model's working notes, which the
 * user never saw and which would flood the transcript. Joining the text parts
 * in order gives exactly what was rendered.
 */
function assistantText(message) {
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n')
}

/**
 * Parse the text of the note a `bm_write`/`bm_edit` call produced.
 *
 * Both tools answer with a human-readable line such as
 * `Created dsh/x.md\ntitle: …\nchecksum: …` or `NOT_FOUND: No note matches …`.
 * The prefix decides whether the note existed; the checksum is what makes an
 * append conditional on the revision the plugin last saw.
 */
function parseResult(text) {
  const head = String(text || '').split(/\r?\n/)
  const first = head[0] || ''
  const checksumLine = head.find((line) => line.startsWith('checksum:'))
  return {
    first,
    created: first.startsWith('Created '),
    edited: first.startsWith('Edited '),
    missing: first.startsWith('NOT_FOUND'),
    checksum: checksumLine ? checksumLine.slice('checksum:'.length).trim() : '',
  }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger

  /** Effective settings: the live form values, read fresh on every use. */
  const settings = () => {
    const raw = isRecord(plain(config)) ? plain(config) : {}
    const value = (key, fallback) => {
      const candidate = plain(raw[key])
      return candidate === undefined || candidate === null || candidate === '' ? fallback : candidate
    }
    return {
      enabled: value('enabled', true) !== false,
      url: String(value('url', 'http://100.120.120.160:8765/mcp')),
      project: String(value('project', '')),
      captureUser: value('captureUser', true) !== false,
      captureAssistant: value('captureAssistant', true) !== false,
      maxChars: Number(value('maxChars', ASSISTANT_MAX_DEFAULT)),
      flushDelayMs: Number(value('flushDelayMs', 1200)),
      timeoutMs: Number(value('timeoutMs', 15_000)),
      maintainIndex: value('maintainIndex', true) !== false,
      debug: value('debug', false) === true,
    }
  }

  /**
   * Clients are cached per URL, not per session: a URL is the only thing that
   * decides which server and which MCP session a write belongs to, and every
   * session in this process normally shares one.
   */
  const clients = new Map()
  const clientFor = (url, timeoutMs) => {
    const key = `${url}\u0000${timeoutMs}`
    let client = clients.get(key)
    if (!client) {
      client = new BasicMemoryClient({ url, timeoutMs })
      clients.set(key, client)
    }
    return client
  }

  /**
   * Workspace-days already added to the index, process-wide.
   *
   * Deliberately NOT per session: see `ensureIndex`.
   */
  const indexedDays = new Set()

  /** Per-session capture state, keyed by session id. */
  const states = new Map()
  let closing = false

  const warn = (error) => {
    const message = error instanceof McpError ? `${error.code}: ${error.message}` : (error?.message ?? String(error))
    logger?.warn?.(`[basicmemory-capture] ${message}`)
  }
  const debug = (message) => {
    if (settings().debug) logger?.info?.(`[basicmemory-capture] ${message}`)
  }

  function stateFor(session) {
    if (closing || !session?.id) return undefined
    let state = states.get(session.id)
    if (!state) {
      state = {
        id: session.id,
        cwd: session.header?.cwd || process.cwd(),
        /** Resolved once: a turn must not straddle two notes. */
        date: localDate(),
        tail: Promise.resolve(),
        /** seq of the last event consumed, so replays are dropped. */
        sequence: -1,
        /** The prompt line of the turn in flight, written with the reply. */
        pendingPrompt: '',
        /**
         * Turns waiting to be written, in order.
         *
         * Snapshotted at `turn/end`, not read later: the write is queued behind
         * whatever request is already in flight, so by the time it runs the
         * next turn may have started and overwritten the pending fields.
         */
        queue: [],
        /** Timer for the debounced reply write. */
        flushTimer: undefined,
        /** The reply text of the turn in flight, so an earlier step is kept. */
        pendingReply: '',
        /** Checksums seen, so an append can be made conditional. */
        checksums: new Map(),
        lastError: '',
      }
      states.set(session.id, state)
    }
    return state
  }

  /** Serialize writes per session: two appends must never interleave. */
  function enqueue(state, task) {
    state.tail = state.tail.then(task).catch(warn)
    return state.tail
  }

  /** Append one line, creating the note first when it does not exist yet. */
  async function appendLine(state, path, line, seed) {
    const { url, project, timeoutMs } = settings()
    const client = clientFor(url, timeoutMs)
    const args = project ? { project } : {}
    const identifier = path

    const attempt = async () => {
      const known = state.checksums.get(identifier)
      const editArgs = { ...args, identifier, command: 'append', content: `${line}\n` }
      if (known) editArgs.expected_checksum = known

      const edit = await client.callTool('bm_edit', editArgs)
      const parsed = parseResult(edit.text)
      if (edit.isError || parsed.missing) return { created: false, missing: true, parsed }
      if (parsed.checksum) state.checksums.set(identifier, parsed.checksum)
      return { created: false, missing: false, parsed }
    }

    const first = await attempt()
    if (!first.missing) return

    // The note is gone (first write of the day, or deleted later). Create it
    // with the seed plus this line, then record the checksum the create
    // returned so the next append is conditional on it.
    const created = await client.callTool('bm_write', {
      ...args,
      identifier,
      content: `${seed}\n${line}\n`,
    })
    const parsed = parseResult(created.text)
    if (created.isError) {
      throw new McpError(created.text || 'bm_write failed', { code: 'write' })
    }
    if (parsed.checksum) state.checksums.set(identifier, parsed.checksum)
    debug(`created ${identifier}`)
  }

  /**
   * Take the turns waiting in the queue and write them, in order.
   *
   * The snapshot of each turn happened at `endTurn`, synchronously, before
   * anything was queued: the write is queued behind whatever request is already
   * in flight, and by then the next turn has started filling the pending fields
   * again — reading them here would let a fast turn overwrite the one before it.
   *
   * The whole queue is drained, not just its head. A second turn can be
   * snapshotted while the debounce timer for the first is still pending, and
   * since that timer is reset on every `endTurn`, only one callback ends up
   * running for both — so a single-shift version would strand every turn after
   * the first.
   */
  function flush(state) {
    let wrote = Promise.resolve()
    while (state.queue.length) {
      const pending = state.queue.shift()
      wrote = enqueue(state, () => writeTurn(state, pending))
    }
    return wrote
  }

  async function writeTurn(state, pending) {
    const { maxChars, captureUser, captureAssistant, maintainIndex } = settings()
    const lines = []
    if (pending.prompt && captureUser) {
      lines.push(transcriptLine('主人', oneLine(pending.prompt, maxChars), pending.at))
    }
    if (pending.reply && captureAssistant) {
      lines.push(transcriptLine('小灵助手', oneLine(pending.reply, maxChars), pending.at))
    }
    if (!lines.length) return

    const path = dailyNotePath(state.cwd, pending.date)
    try {
      for (const line of lines) {
        await appendLine(state, path, line, dailyNoteSeed(state.cwd, pending.date))
      }
      if (maintainIndex) await ensureIndex(state, pending.date, path)
      debug(`appended ${lines.length} line(s) to ${path}`)
    } catch (error) {
      warn(error)
    }
  }

  /**
   * Add this workspace-day to the index note, at most once per process.
   *
   * The guard is process-wide, NOT per session, and it re-checks the note's
   * content before appending. A per-session guard was the original design and it
   * was wrong: every new session carries its own empty set, so each one appended
   * the same day's line again. The index accumulated duplicate links to the same
   * note, once per session, which makes it useless as an index.
   *
   * Reading before writing costs one extra round trip per day (not per turn —
   * the process-wide set short-circuits everything after the first), and it also
   * covers the case where the note was edited by hand or by another machine.
   */
  async function ensureIndex(state, date, path) {
    const key = `${path}\u0000${date}`
    if (indexedDays.has(key)) return
    indexedDays.add(key)
    const { url, project, timeoutMs } = settings()
    const client = clientFor(url, timeoutMs)
    const args = project ? { project } : {}
    const line = indexLine(date, state.cwd)
    try {
      // Does the index already mention this note?
      const read = await client.callTool('bm_read', { ...args, identifier: INDEX_NOTE_PATH })
      const parsedRead = parseResult(read.text)
      if (!read.isError && !parsedRead.missing) {
        // Match on the link target, which is what identifies the entry; the
        // trailing workspace hint may legitimately change if the note is
        // re-slugged.
        const link = line.slice(line.indexOf('[['), line.indexOf(']]') + 2)
        if (link && read.text.includes(link)) return
      }

      const edit = await client.callTool('bm_edit', {
        ...args,
        identifier: INDEX_NOTE_PATH,
        command: 'append',
        content: `${line}\n`,
      })
      const parsed = parseResult(edit.text)
      if (edit.isError || parsed.missing) {
        const created = await client.callTool('bm_write', {
          ...args,
          identifier: INDEX_NOTE_PATH,
          content: `${INDEX_SEED}${line}\n`,
        })
        if (created.isError) indexedDays.delete(key)
      }
    } catch (error) {
      // The index is a convenience; a failure must not lose the transcript.
      indexedDays.delete(key)
      warn(error)
    }
  }

  /**
   * Debounce the write so a turn costs one append, not one per step, and so a
   * fast follow-up turn is folded into the same request only when it belongs to
   * the same turn.
   */
  function scheduleFlush(state) {
    if (state.flushTimer) clearTimeout(state.flushTimer)
    const delay = Math.max(0, settings().flushDelayMs)
    state.flushTimer = setTimeout(() => {
      state.flushTimer = undefined
      flush(state)
    }, delay)
    // Never hold the process open for a pending write.
    if (typeof state.flushTimer?.unref === 'function') state.flushTimer.unref()
  }

  /** Close out the turn in flight: snapshot it, then schedule the write. */
  function endTurn(state) {
    const prompt = state.pendingPrompt
    const reply = state.pendingReply
    state.pendingPrompt = ''
    state.pendingReply = ''
    if (!prompt && !reply) return
    state.queue.push({ prompt, reply, date: state.date, at: new Date() })
    scheduleFlush(state)
  }

  // ------------------------------------------------------------------
  // Host event wiring
  // ------------------------------------------------------------------

  ctx.on('session/created', (session) => {
    stateFor(session)
  })

  ctx.on('session/event', (session, event) => {
    if (!settings().enabled) return
    const state = stateFor(session)
    if (!state || event.seq <= state.sequence) return
    state.sequence = event.seq
    if (state.date !== localDate()) state.date = localDate()
    const data = isRecord(event.data) ? event.data : {}
    const { maxChars } = settings()

    if (event.type === 'user/message') {
      const source = isRecord(data.source) ? String(data.source.kind ?? '') : ''
      // Only real user prompts: skip injected context and tool-shaped turns.
      if (source && source !== 'user') return
      const text = sanitize(data.content, maxChars)
      if (text) state.pendingPrompt = text
      return
    }

    if (event.type === 'assistant/message') {
      // Every step emits one of these, including the ones that only call a
      // tool. Keep the text so an earlier step is not lost when the final step
      // carries none, and let the debounce collapse them into one line.
      const text = sanitize(assistantText(data.message), maxChars)
      if (text) state.pendingReply = text
      return
    }

    if (event.type === 'turn/end') {
      const reason = isRecord(data.reason) ? String(data.reason.kind ?? '') : ''
      // An aborted or failed turn still produced a visible reply (or none);
      // both are worth one line.
      if (reason) debug(`turn ended: ${reason}`)
      endTurn(state)
    }
  })

  ctx.on('session/disposed', (session) => {
    const state = session?.id ? states.get(session.id) : undefined
    if (!state) return
    if (state.flushTimer) clearTimeout(state.flushTimer)
    state.flushTimer = undefined
    // Snapshot whatever turn was still open, then let the queue drain.
    endTurn(state)
    states.delete(session.id)
  })

  ctx.effect(() => () => {
    closing = true
    for (const state of states.values()) {
      if (state.flushTimer) clearTimeout(state.flushTimer)
    }
    states.clear()
    clients.clear()
  })

  // ------------------------------------------------------------------
  // Recall half
  //
  // Registered through the prompt-slot service when it exists. Without that
  // service there is no place a per-turn block can go without either breaking
  // the provider cache (system prompt) or growing history forever
  // (decision.messages), so recall degrades to off.
  // ------------------------------------------------------------------
  const recallSettings = () => {
    const raw = isRecord(plain(config)) ? plain(config) : {}
    const block = isRecord(plain(raw.recall)) ? plain(raw.recall) : {}
    const value = (key, fallback) => {
      const candidate = plain(block[key])
      return candidate === undefined || candidate === null || candidate === '' ? fallback : candidate
    }
    const base = settings()
    return {
      enabled: value('enabled', false) === true,
      limit: Number(value('limit', 5)),
      maxChars: Number(value('maxChars', 3000)),
      entryMaxChars: Number(value('entryMaxChars', 500)),
      minQueryChars: Number(value('minQueryChars', 8)),
      excludeTypes: String(value('excludeTypes', 'transcript')),
      placement: String(value('placement', 'after')),
      withoutSlot: String(value('withoutSlot', 'off')),
      fetchTimeoutMs: Number(value('fetchTimeoutMs', 2500)),
      queryMaxChars: Number(value('queryMaxChars', 600)),
      header: String(value('header', '## 相关记忆（Basic Memory 自动召回）')),
      url: base.url,
      project: base.project,
      timeoutMs: base.timeoutMs,
      debug: base.debug,
    }
  }

  /** One retrieval. Returns the composed block, or '' when nothing qualifies. */
  async function retrieve(query) {
    const cfg = recallSettings()
    if (!query || query.length < cfg.minQueryChars) return ''
    const client = clientFor(cfg.url, Math.max(cfg.timeoutMs, cfg.fetchTimeoutMs))
    const args = {
      query,
      page_size: Math.min(20, Math.max(cfg.limit * 3, cfg.limit)),
      output_format: 'json',
    }
    if (cfg.project) args.project = cfg.project
    const reply = await client.callTool('bm_search', args)
    if (reply.isError) return ''
    const found = filterResults(parseSearchResult(reply), cfg.excludeTypes).slice(0, cfg.limit)
    if (!found.length) return ''
    const block = composeBlock(found, {
      header: cfg.header,
      entryMaxChars: cfg.entryMaxChars,
      maxChars: cfg.maxChars,
    })
    return block
  }

  ctx.inject(['promptInject'], (slotCtx) => {
    const slot = slotCtx.promptInject
    if (!slot || typeof slot.register !== 'function') return
    const registration = {
      id: 'fgfg163-basic-memory-recall',
      // The prompt is not on the render context: it lives in
      // `decision.messages`, which the host passes as `context.decision`.
      render: async (context) => {
        const cfg = recallSettings()
        if (!cfg.enabled || closing) return ''
        const { query } = promptOf(context?.decision ?? context, cfg.queryMaxChars)
        if (!query) return ''
        try {
          return await retrieve(query)
        } catch (error) {
          // Recall is fail-open: a dead server must never block a turn.
          warn(error)
          return ''
        }
      },
      priority: 50,
      maxChars: recallSettings().maxChars,
      // Once per TURN, not once per step: a tool continuation inside the same
      // turn must not append a second copy of the same block.
      when: 'turn',
    }
    const register =
      recallSettings().placement === 'before' && typeof slot.registerBefore === 'function'
        ? slot.registerBefore.bind(slot)
        : typeof slot.registerAfter === 'function'
          ? slot.registerAfter.bind(slot)
          : slot.register.bind(slot)
    register(registration)
  })
}

export { Config }
