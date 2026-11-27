/**
 * Pure-function tests. No host, no network.
 *
 * Run: node test/unit.mjs
 */
import assert from 'node:assert/strict'
import {
  dailyNotePath,
  dailyNoteSeed,
  indexLine,
  localDate,
  localTime,
  oneLine,
  sanitize,
  stripPrivate,
  textOf,
  workspaceSlug,
} from '../lib/note.js'

let passed = 0
const check = (label, fn) => {
  try {
    fn()
    passed += 1
    console.log(`  ok   ${label}`)
  } catch (error) {
    console.error(`  FAIL ${label}\n       ${error.message}`)
    process.exitCode = 1
  }
}

console.log('note.js')

// Regression: a `user/message` carries content as an array of parts, not a
// string. Stringifying it produced "[object Object]", which sanitized to an
// empty string and silently dropped every prompt from the very first real
// capture. The prompt half of the transcript depends entirely on this.
check('textOf reads the text out of a parts array', () => {
  assert.equal(textOf([{ type: 'text', text: '局域网访问插件显示代理未就绪' }]), '局域网访问插件显示代理未就绪')
})

check('textOf accepts a plain string unchanged', () => {
  assert.equal(textOf('普通字符串'), '普通字符串')
})

check('textOf drops non-text parts', () => {
  assert.equal(textOf([{ type: 'reasoning', text: 'THINK' }, { type: 'text', text: '回答' }]), '回答')
})

check('textOf joins multiple text parts in order', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb')
})

check('textOf is empty for junk input', () => {
  assert.equal(textOf([]), '')
  assert.equal(textOf(null), '')
  assert.equal(textOf(undefined), '')
  assert.equal(textOf({}), '')
})

check('sanitize accepts a parts array directly', () => {
  assert.equal(sanitize([{ type: 'text', text: 'hello' }], 600), 'hello')
})

check('workspaceSlug turns a Windows path into a path-safe slug', () => {
  assert.equal(workspaceSlug('E:\\gem12\\dsh'), 'e-gem12-dsh')
  assert.equal(workspaceSlug('E:/gem12/dsh'), 'e-gem12-dsh')
  assert.equal(workspaceSlug('D:\\Program Files\\DeepSeek Harness'), 'd-program-files-deepseek-harness')
})

check('workspaceSlug never yields a leading dash or a slash', () => {
  assert.equal(workspaceSlug('/root/gxnmg/dsh'), 'root-gxnmg-dsh')
  assert.ok(!workspaceSlug('\\\\server\\share').includes('/'))
  assert.equal(workspaceSlug(''), 'unknown')
})

check('dailyNotePath puts the day first and the workspace second', () => {
  assert.equal(dailyNotePath('E:\\gem12\\dsh', '2026-11-27'), 'dsh/2026-11-27-e-gem12-dsh.md')
})

check('localDate is the local calendar day, not the UTC one', () => {
  // 23:30 on the 27th in +08:00 is still the 27th locally, but already the
  // 27th in UTC too; pick an instant where the two disagree instead.
  const lateNight = new Date(2026, 10, 27, 23, 30, 0)
  assert.equal(localDate(lateNight), '2026-11-27')
  const earlyMorning = new Date(2026, 10, 28, 0, 30, 0)
  assert.equal(localDate(earlyMorning), '2026-11-28')
})

check('localTime is zero-padded HH:MM', () => {
  assert.equal(localTime(new Date(2026, 10, 27, 9, 5, 0)), '09:05')
  assert.equal(localTime(new Date(2026, 10, 27, 22, 48, 0)), '22:48')
})

check('oneLine flattens newlines and clips with an ellipsis', () => {
  assert.equal(oneLine('a\n\nb   c', 100), 'a b c')
  assert.equal(oneLine('x'.repeat(50), 10), `${'x'.repeat(9)}…`)
  assert.equal(oneLine('short', 100), 'short')
})

check('stripPrivate removes the span but keeps a marker', () => {
  assert.equal(stripPrivate('before <private>hunter2</private> after'), 'before [REDACTED] after')
  assert.equal(stripPrivate('<private>a\nb</private>'), '[REDACTED]')
  assert.equal(stripPrivate('no tags here'), 'no tags here')
})

check('sanitize redacts secret-looking JSON keys', () => {
  const out = sanitize('{"api_key":"abc","user":"bob"}', 500)
  assert.ok(out.includes('[REDACTED_SECRET]'), out)
  assert.ok(out.includes('bob'), out)
})

check('sanitize leaves non-JSON text readable', () => {
  assert.equal(sanitize('plain words', 500), 'plain words')
})

check('sanitize redacts private blocks before parsing JSON', () => {
  const out = sanitize('{"x":"<private>p</private>","token":"t"}', 500)
  assert.ok(!out.includes('"p"'), out)
  assert.ok(out.includes('[REDACTED_SECRET]'), out)
})

check('dailyNoteSeed carries frontmatter, the date and the cwd', () => {
  const seed = dailyNoteSeed('E:\\gem12\\dsh', '2026-11-27')
  assert.ok(seed.startsWith('---\n'), seed)
  assert.ok(seed.includes('title: DSH 会话记录 2026-11-27'), seed)
  assert.ok(seed.includes('date: 2026-11-27'), seed)
  assert.ok(seed.includes('E:\\gem12\\dsh'), seed)
  assert.ok(seed.includes('type: transcript'), seed)
})

check('indexLine links the day note without its extension', () => {
  assert.equal(
    indexLine('2026-11-27', 'E:\\gem12\\dsh'),
    '- [[dsh/2026-11-27-e-gem12-dsh]] — `e-gem12-dsh`',
  )
})

check('seed and line compose into parseable frontmatter-first markdown', () => {
  const seed = dailyNoteSeed('E:\\gem12\\dsh', '2026-11-27')
  const body = `${seed}\n- 22:48 **主人**：hello\n`
  assert.ok(body.startsWith('---\ntitle:'), body.slice(0, 40))
  assert.ok(body.includes('hello'))
  // Only one frontmatter block: the seed ends with a blank line, so the first
  // transcript line cannot be mistaken for a second `---` fence.
  assert.equal(body.split('---').length - 1, 2)
})

console.log(`\n${passed} passed`)
