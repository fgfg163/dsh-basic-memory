/**
 * The recall half: per-turn retrieval from Basic Memory into the prompt.
 *
 * ## Why the block rides the prompt-slot service
 *
 * DSH has three places a per-turn block could go, and they are not equivalent:
 *
 *   - the system prompt — rebuilt per turn means the cached prefix changes every
 *     turn, which invalidates DeepSeek's context cache and bills the whole
 *     conversation at the miss rate;
 *   - `decision.messages` — permanent history growth, one injected block per
 *     turn, forever;
 *   - the `promptInject` slot — appended outside the system prompt and never
 *     written to the session log, so it costs neither cache nor history.
 *
 * Only the third is acceptable for something that runs on every turn, so this
 * module requires `@fgfg163/dsh-prompt-slot`. When it is absent the block is
 * skipped (`withoutSlot: "off"`), by default silently.
 *
 * ## Why transcripts are excluded by default
 *
 * `bm_search` ranks NOTES. The capture half produces one note per workspace per
 * day, and a busy day is a hundred lines of chatter. Left in the pool, those
 * notes beat a three-line decision note on keyword density and drag the whole
 * day into the prompt. `recall.excludeTypes` defaults to `transcript` for that
 * reason: the daily notes stay searchable BY HAND, they just do not compete for
 * the automatic context. The server has no `$not` operator (it rejects it), so
 * the exclusion happens on the client, before the block is composed.
 */

/** Resolve a possibly-reactive config value. */
function plain(value) {
  return value && typeof value.get === 'function' ? value.get() : value
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The prompt text of a `user/message`.
 *
 * Same shape trap as the capture half: `content` is an array of parts, not a
 * string. Getting this wrong turns every query into "[object Object]" and every
 * recall into noise.
 */
export function promptText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

/** Collapse whitespace and clip the query taken from the prompt. */
export function queryFrom(text, limit) {
  const flat = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= limit) return flat
  return flat.slice(0, limit).trim()
}

/** Whether a message in `decision.messages` is the user's own prompt. */
function isUserPrompt(message) {
  if (!message || typeof message !== 'object') return false
  const role = message.role ?? message.source?.role
  if (role !== 'user') return false
  // Injected context shares the user role: `source.kind` distinguishes it.
  const kind = message.source?.kind
  return kind === undefined || kind === 'user'
}

/**
 * The latest user prompt out of an `agent/pre-step` decision.
 *
 * `decision.messages` is the only place the prompt exists at pre-step time; the
 * slot's render context does not carry it. Walking backwards finds the prompt of
 * the turn in flight, skipping the injected blocks that share the user role.
 *
 * Mirrors the same walk the agentmemory plugin uses, so both plugins query on
 * the same text for the same turn.
 */
export function promptOf(decision, limit) {
  const messages = decision?.messages
  if (!Array.isArray(messages)) return { query: '', text: '' }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!isUserPrompt(messages[index])) continue
    const text = promptText(messages[index].content ?? messages[index].text ?? '')
    if (!text.trim()) continue
    return { query: queryFrom(text, limit), text }
  }
  return { query: '', text: '' }
}

/**
 * Parse the `bm_search` reply into `{ title, permalink, noteType, content, score }`.
 *
 * With `output_format: "json"` the tool puts a JSON DOCUMENT IN THE TEXT part of
 * its reply rather than in `structuredContent`. That is the shape that actually
 * comes back from the current server (4.1.3): `structuredContent.result` holds
 * the rendered list, while `content[0].text` holds `{"results":[...]}`. Reading
 * only the structured field silently yields zero hits on every query, which
 * looks exactly like "nothing matched".
 *
 * Both shapes are accepted, the JSON text first. Anything unexpected yields an
 * empty array rather than throwing — a malformed reply must cost one turn's
 * recall, not the conversation.
 */
export function parseSearchResult(reply) {
  const candidates = []
  // 1) JSON document in the text part — what the server actually sends.
  const text = reply?.text
  if (typeof text === 'string' && text.trim().startsWith('{')) candidates.push(text)
  // 2) Already-parsed payload in structuredContent.
  const payload = reply?.structuredContent?.result
  if (payload !== undefined && payload !== null) {
    candidates.push(typeof payload === 'string' ? payload : JSON.stringify(payload))
  }
  for (const raw of candidates) {
    try {
      const data = JSON.parse(raw)
      const results = Array.isArray(data?.results) ? data.results : []
      if (!results.length && Array.isArray(data?.remarks)) continue
      return results.map((item) => ({
        title: String(item?.title ?? ''),
        permalink: String(item?.permalink ?? item?.entity ?? ''),
        noteType: String(item?.metadata?.note_type ?? item?.type ?? ''),
        content: String(item?.content ?? item?.matched_chunk ?? ''),
        score: Number(item?.score ?? 0),
      }))
    } catch {
      /* try the next shape */
    }
  }
  return []
}

/** Drop the note types named in `exclude`, then dedupe by permalink. */
export function filterResults(results, exclude) {
  const banned = new Set(
    String(exclude ?? '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  )
  const seen = new Set()
  const kept = []
  for (const item of results) {
    if (banned.has(item.noteType.toLowerCase())) continue
    const key = item.permalink || item.title
    if (!key || seen.has(key)) continue
    seen.add(key)
    kept.push(item)
  }
  return kept
}

/**
 * Compose the injected block.
 *
 * Each entry carries its permalink so the model can cite it and the user can go
 * read the whole note. `entryMaxChars` keeps one verbose note from eating the
 * whole budget.
 */
export function composeBlock(results, { header, entryMaxChars, maxChars }) {
  if (!results.length) return ''
  const parts = []
  if (header) parts.push(header, '')
  for (const item of results) {
    const body = item.content.replace(/\s*\n\s*/g, ' ').trim()
    const clipped = body.length > entryMaxChars ? `${body.slice(0, entryMaxChars - 1).trimEnd()}…` : body
    const where = item.permalink ? ` (${item.permalink})` : ''
    parts.push(`- **${item.title || '未命名'}**${where}：${clipped}`)
  }
  let block = parts.join('\n')
  if (block.length > maxChars) {
    const cut = block.slice(0, maxChars)
    const lastLine = cut.lastIndexOf('\n')
    block = `${(lastLine > 0 ? cut.slice(0, lastLine) : cut).trimEnd()}\n…（已截断）`
  }
  return block
}
