/**
 * Recall-half tests. No host, no network.
 *
 * Run: node test/recall.mjs
 */
import assert from 'node:assert/strict'
import {
  composeBlock,
  filterResults,
  parseSearchResult,
  promptOf,
  promptText,
  queryFrom,
} from '../lib/recall.js'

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

console.log('recall.js')

check('promptText reads the parts array (same trap as capture)', () => {
  assert.equal(promptText([{ type: 'text', text: '记忆插件怎么做召回' }]), '记忆插件怎么做召回')
  assert.equal(promptText('纯字符串'), '纯字符串')
  assert.equal(promptText([{ type: 'reasoning', text: 'X' }, { type: 'text', text: '答' }]), '答')
  assert.equal(promptText(null), '')
})

check('queryFrom strips fenced code and flattens whitespace', () => {
  assert.equal(queryFrom('a\n```js\ncode\n```\nb', 100), 'a b')
  assert.equal(queryFrom('  x   y  ', 100), 'x y')
  // A prompt that is only a code block leaves no query at all.
  assert.equal(queryFrom('```\nonly code\n```', 100), '')
})

check('queryFrom clips to the limit', () => {
  assert.equal(queryFrom('x'.repeat(50), 10).length, 10)
})

check('promptOf walks decision.messages backwards to the user prompt', () => {
  const decision = {
    messages: [
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'INJECTED' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一个问题' }] },
      { role: 'assistant', content: [{ type: 'text', text: '回答' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二个问题' }] },
    ],
  }
  const { query, text } = promptOf(decision, 600)
  assert.equal(query, '第二个问题')
  assert.equal(text, '第二个问题')
})

check('promptOf ignores injected blocks that share the user role', () => {
  const decision = {
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真正的问题' }] },
      { role: 'user', source: { kind: 'agentmemory' }, content: [{ type: 'text', text: '注入的记忆' }] },
    ],
  }
  assert.equal(promptOf(decision, 600).query, '真正的问题')
})

check('promptOf is empty when there is no user prompt', () => {
  assert.equal(promptOf({ messages: [] }, 600).query, '')
  assert.equal(promptOf({}, 600).query, '')
  assert.equal(promptOf(undefined, 600).query, '')
})

check('parseSearchResult reads structuredContent.result', () => {
  const reply = {
    structuredContent: {
      result: {
        results: [
          {
            title: '部署验证',
            permalink: 'main/deploy/verify',
            metadata: { note_type: 'note' },
            content: '正文',
            score: 0.66,
          },
        ],
      },
    },
  }
  const rows = parseSearchResult(reply)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, '部署验证')
  assert.equal(rows[0].noteType, 'note')
  assert.equal(rows[0].permalink, 'main/deploy/verify')
})

// Regression: with output_format "json" the server puts the JSON document in
// `text` (the content parts), NOT in structuredContent — which instead holds the
// rendered list. Reading only structuredContent made every query look like
// "nothing matched", on a server that had results all along.
check('parseSearchResult reads the JSON document out of the text part', () => {
  const reply = {
    text: JSON.stringify({
      results: [{ title: '决策', permalink: 'main/x', metadata: { note_type: 'note' }, content: 'c', score: 0.5 }],
    }),
    structuredContent: { result: 'Results for x:\n\n- 决策 | ...' },
  }
  const rows = parseSearchResult(reply)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, '决策')
})

check('parseSearchResult prefers the JSON text over the rendered list', () => {
  const reply = {
    text: '{"results":[{"title":"JSON 版","metadata":{"note_type":"note"}}]}',
    structuredContent: { result: { results: [{ title: '结构化版' }] } },
  }
  assert.equal(parseSearchResult(reply)[0].title, 'JSON 版')
})

check('parseSearchResult accepts a JSON string payload too', () => {
  const reply = {
    structuredContent: { result: JSON.stringify({ results: [{ title: 'T', metadata: { note_type: 'note' } }] }) },
  }
  assert.equal(parseSearchResult(reply)[0].title, 'T')
})

check('parseSearchResult degrades to [] on junk', () => {
  assert.deepEqual(parseSearchResult(null), [])
  assert.deepEqual(parseSearchResult({ structuredContent: { result: 'not json' } }), [])
  assert.deepEqual(parseSearchResult({ structuredContent: {} }), [])
})

// This is the behaviour the whole excludeTypes field exists for.
check('filterResults drops transcript notes', () => {
  const rows = [
    { title: '会话记录', noteType: 'transcript', permalink: 'a' },
    { title: '决策', noteType: 'note', permalink: 'b' },
    { title: '索引', noteType: 'index', permalink: 'c' },
  ]
  const kept = filterResults(rows, 'transcript')
  assert.deepEqual(kept.map((r) => r.title), ['决策', '索引'])
})

check('filterResults accepts a comma-separated list and is case-insensitive', () => {
  const rows = [
    { title: 'A', noteType: 'transcript', permalink: 'a' },
    { title: 'B', noteType: 'Index', permalink: 'b' },
    { title: 'C', noteType: 'note', permalink: 'c' },
  ]
  assert.deepEqual(filterResults(rows, 'transcript, index').map((r) => r.title), ['C'])
})

check('filterResults keeps everything when nothing is excluded', () => {
  const rows = [{ title: 'A', noteType: 'transcript', permalink: 'a' }]
  assert.equal(filterResults(rows, '').length, 1)
})

check('filterResults dedupes by permalink', () => {
  const rows = [
    { title: 'A', noteType: 'note', permalink: 'same' },
    { title: 'A again', noteType: 'note', permalink: 'same' },
  ]
  assert.equal(filterResults(rows, '').length, 1)
})

check('composeBlock renders header, title, permalink and body', () => {
  const block = composeBlock(
    [{ title: '部署验证', permalink: 'main/deploy/verify', noteType: 'note', content: '正文内容' }],
    { header: '## 相关记忆', entryMaxChars: 100, maxChars: 1000 },
  )
  assert.ok(block.startsWith('## 相关记忆'), block)
  assert.ok(block.includes('**部署验证**'), block)
  assert.ok(block.includes('main/deploy/verify'), block)
  assert.ok(block.includes('正文内容'), block)
})

check('composeBlock clips one long entry so it cannot eat the budget', () => {
  const block = composeBlock([{ title: 'T', permalink: 'p', noteType: 'note', content: 'x'.repeat(500) }], {
    header: '',
    entryMaxChars: 50,
    maxChars: 1000,
  })
  assert.ok(block.includes('…'), block)
  assert.ok(block.length < 120, `block too long: ${block.length}`)
})

check('composeBlock enforces the whole-block ceiling', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    title: `T${i}`,
    permalink: `p${i}`,
    noteType: 'note',
    content: 'y'.repeat(300),
  }))
  const block = composeBlock(rows, { header: '## H', entryMaxChars: 200, maxChars: 400 })
  assert.ok(block.length <= 460, `block exceeded ceiling: ${block.length}`)
  assert.ok(block.includes('已截断'), block)
})

check('composeBlock returns empty for no results', () => {
  assert.equal(composeBlock([], { header: '## H', entryMaxChars: 100, maxChars: 100 }), '')
})

check('composeBlock flattens newlines inside an entry', () => {
  const block = composeBlock([{ title: 'T', permalink: 'p', noteType: 'note', content: 'a\n\nb' }], {
    header: '',
    entryMaxChars: 100,
    maxChars: 1000,
  })
  assert.ok(!block.includes('\n\nb'), block)
})

console.log(`\n${passed} passed`)
