/**
 * Note composition for the Basic Memory capture path.
 *
 * Two files per cwd, both under `dsh/` in the target project:
 *
 *   dsh/YYYY-MM-DD-<slug>.md   the transcript for one calendar day
 *   dsh/index.md               one line per day, oldest first
 *
 * The daily note is a plain transcript: one line per user prompt and one line
 * per assistant reply, each prefixed with the wall-clock time. It is appended
 * to, never rewritten, so a crash mid-write costs at most the line in flight.
 *
 * Why not one note per session: Basic Memory's `bm_search` ranks notes, not
 * lines, so a 200-line session note competes with a 3-line decision note on
 * equal footing and the decision loses. A day is the smallest unit that stays
 * under ~100 lines in normal use.
 */

/** Local calendar day, e.g. `2026-11-27`. Not UTC: the user reads local time. */
export function localDate(now = new Date()) {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Local wall clock, e.g. `22:48`. */
export function localTime(now = new Date()) {
  const hours = String(now.getHours()).padStart(2, '0')
  const minutes = String(now.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/**
 * A stable, filesystem-safe slug for a workspace directory.
 *
 * `E:\gem12\dsh` becomes `e-gem12-dsh`. The drive colon and backslashes cannot
 * appear in a note path, and the leading separator must not survive as a
 * leading dash.
 */
export function workspaceSlug(cwd) {
  const cleaned = String(cwd || '')
    .replace(/^[A-Za-z]:/, (match) => match[0])
    .replace(/[\\/]+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return cleaned || 'unknown'
}

export function dailyNotePath(cwd, date) {
  return `dsh/${date}-${workspaceSlug(cwd)}.md`
}

export const INDEX_NOTE_PATH = 'dsh/index.md'

/** Collapse whitespace and clip, so one long prompt cannot dominate the note. */
export function oneLine(text, limit) {
  const flat = String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

/**
 * Strip `<private>…</private>` spans before anything leaves the process.
 *
 * This mirrors the agentmemory plugin's redaction: the region is replaced by a
 * single marker rather than dropped, so the transcript still shows that
 * something was withheld.
 */
export function stripPrivate(text) {
  return String(text ?? '').replace(/<private(?=\s|>)[^>]*>[\s\S]*?<\/private\s*>/gi, '[REDACTED]')
}

const SECRET_KEY_RE =
  /(?:^|[_-])(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization|credential)(?:$|[_-])/i

/**
 * The visible text of an event's `content`.
 *
 * A `user/message` carries `content` as an array of parts — `[{type: "text",
 * text: "…"}]` — not as a string, even though a plain string is also legal.
 * Stringifying the array yields `[object Object]`, which then sanitizes to
 * nothing and silently drops the prompt. Only `text` parts are taken:
 * attachments and other part kinds have no place in a transcript line.
 */
export function textOf(content) {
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

/** Redact secret-looking JSON keys, then clip. Best-effort; never throws. */
export function sanitize(text, limit) {
  let out = stripPrivate(typeof text === 'string' ? text : textOf(text))
  try {
    out = JSON.stringify(JSON.parse(out, (key, value) => (SECRET_KEY_RE.test(key) ? '[REDACTED_SECRET]' : value)))
  } catch {
    /* not JSON: keep the text as-is */
  }
  return oneLine(out, limit)
}

/** The body written when the day's note does not exist yet. */
export function dailyNoteSeed(cwd, date) {
  return [
    '---',
    `title: DSH 会话记录 ${date}`,
    'type: transcript',
    'tags:',
    '  - dsh',
    '  - transcript',
    `workspace: ${workspaceSlug(cwd)}`,
    `date: ${date}`,
    '---',
    '',
    `# DSH 会话记录 ${date}`,
    '',
    `工作区：\`${cwd}\``,
    '',
    '<!-- 由 @fgfg163/dsh-basic-memory 自动追加，按时间顺序。 -->',
    '',
  ].join('\n')
}

/** One appended line. `role` is `主人` or `小灵助手`. */
export function transcriptLine(role, text, now) {
  return `- ${localTime(now)} **${role}**：${text}`
}

/** The index line for a day, created once and appended to thereafter. */
export function indexLine(date, cwd) {
  return `- [[${dailyNotePath(cwd, date).replace(/\.md$/, '')}]] — \`${workspaceSlug(cwd)}\``
}

export const INDEX_SEED = [
  '---',
  'title: DSH 会话索引',
  'type: index',
  'tags:',
  '  - dsh',
  '  - index',
  '---',
  '',
  '# DSH 会话索引',
  '',
  '按日期排列，最新的在最下面。每行指向当天按工作区拆分的会话记录。',
  '',
].join('\n')
