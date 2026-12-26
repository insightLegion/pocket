// Run: npm test. One sample per transcript shape Claude Code writes; each broke the display at least once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { toItems, ctxUsed, picLinks, cost, keepSafe } from './items.mjs'

const user = (content, extra = {}) => toItems({ type: 'user', uuid: 'u1', timestamp: '2026-12-21T17:44:22.664Z', message: { role: 'user', content }, ...extra })
const img = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }

test('a typed message is a user bubble with its time', () => {
  const [i] = user('Fix the layout')
  assert.deepEqual([i.k, i.text, i.u, i.at], ['user', 'Fix the layout', 'u1', Date.parse('2026-12-21T17:44:22.664Z')])
})

test('a message sent while Claude works is marked mid-turn and keeps its photo', () => {
  const [i] = user([img, { type: 'text', text: 'Also the timer' }], { isQueuedCommand: true })
  assert.deepEqual([i.k, i.text, i.images, i.mid], ['user', 'Also the timer', 1, true])
})

test('an agent report folds instead of showing as the user', () => {
  const [i] = user('<agent-message from="worker">The report follows:\n  All done</agent-message>')
  assert.deepEqual([i.k, i.label, i.text], ['think', 'Agent report', 'All done'])
})

test('a message from another session folds with its sender', () => {
  const [i] = user('<system-reminder id="x">\nAnother Claude session sent a message:\n<cross-session-message from-name="vs">hi</cross-session-message></system-reminder>')
  assert.deepEqual([i.k, i.label, i.text], ['think', 'Message from vs', 'hi'])
})

test('text Claude Code injects (isMeta) and reminders are hidden', () => {
  assert.deepEqual(user('Skill text', { isMeta: true }), [])
  assert.equal(user('<system-reminder>secret</system-reminder> hello')[0].text, 'hello')
})

test('a slash command shows as typed', () => {
  assert.equal(user('<command-name>/ponytail-audit</command-name><command-args>the repo</command-args>')[0].text, '/ponytail-audit the repo')
})

test('a tool result counts its screenshots', () => {
  const [i] = user([{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }, img] }])
  assert.deepEqual([i.k, i.id, i.imgs, i.text], ['result', 't1', 1, 'ok\n[image]'])
})

test('a reply gives its text and tool steps; a subagent step is left out', () => {
  const m = { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'Checking' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }
  assert.deepEqual(toItems(m).map(i => i.k), ['text', 'tool'])
  assert.deepEqual(toItems({ ...m, parent_tool_use_id: 't0' }), [])
})

test('context in use is every input token of the last request plus its reply', () => {
  assert.equal(ctxUsed({ input_tokens: 2, cache_creation_input_tokens: 888, cache_read_input_tokens: 101733, output_tokens: 281 }), 102904)
  assert.equal(ctxUsed(undefined), 0)
})

test('a Playwright screenshot result counts its linked picture file', () => {
  const m = { type: 'user', uuid: 'u1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '### Result\n- [Screenshot of viewport](./pocket-home.png)\n### Ran Playwright code' }] }] } }
  assert.equal(toItems(m)[0].imgs, 1)
  assert.deepEqual(picLinks('- [Screenshot of element](/tmp/x.JPG)\n- [b](notes.md)'), ['/tmp/x.JPG'])
  assert.deepEqual(picLinks('grep output: ](./pocket-home.png)\n- [a](./b.png)'), [])   // only Playwright's own screenshot lines
})

test('stats count each reply once, per day', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { usage } = await import('./stats.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pst-')), u = { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 }
  const l = JSON.stringify({ type: 'assistant', timestamp: '2026-12-22T10:00:00', message: { id: 'm1', model: 'claude-opus-5-5', usage: u } })
  fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true }); fs.writeFileSync(path.join(dir, 'projects', 'p', 'c1.jsonl'), l + '\n' + l + '\n')
  const r = await usage(dir, path.join(dir, 'cache.json')); fs.rmSync(dir, { recursive: true })
  assert.deepEqual(r.tok, { '2026-12-22': [15, 100] }); assert.ok(Math.abs(r.days['2026-12-22']['claude-opus-5-5'] - cost('claude-opus-5-5', u)) < 1e-12); assert.equal(r.chats.c1.tokens, 115)
})

test('cost uses the model price, the cache write lifetime and fast mode', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)
  near(cost('claude-opus-5-5', { input_tokens: 1e6, output_tokens: 1e6 }), 24)
  near(cost('claude-opus-5-6', { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6 }), 24.2)
  near(cost('claude-sonnet-5-6', { cache_read_input_tokens: 1e6 }), 0.1)
  near(cost('claude-opus-5', { input_tokens: 1e6 }), 5)
  near(cost('claude-sonnet-5-5', { cache_read_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 1e6, ephemeral_5m_input_tokens: 0 } }), 0.1 + 4)
  near(cost('claude-haiku-4-5-20251001', { cache_creation_input_tokens: 1e6 }), 1.25)
  near(cost('claude-opus-5-5', { output_tokens: 1e6, speed: 'fast' }), 40)
})

test('keepSafe refuses /, top-level folders, home and folders above it', () => {
  const home = '/home/me'
  for (const f of ['/', '/usr', '/home', '/home/me']) assert.equal(keepSafe(f, home), true, f)
  for (const f of ['/home/me/x', '/home/me/a/b.txt', '/tmp/x', '/home/other', '/home/mex']) assert.equal(keepSafe(f, home), false, f)
})

// ---------- reading only the new lines of a chat ----------
import { follows, grow } from './items.mjs'
test('a line follows the last one, or answers a parallel tool call a few lines back', () => {
  assert.ok(follows({ parentUuid: 'b' }, 'b', ['a', 'b']))
  assert.ok(follows({ parentUuid: 'a', message: { content: [{ type: 'tool_result' }] } }, 'b', ['a', 'b']))
  assert.ok(!follows({ parentUuid: 'a', message: { content: 'typed again' } }, 'b', ['a', 'b']))   // a rewind: read the chat again
})
test('grow adds only complete new lines, and stops at a rewind', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pgr-')), 'c.jsonl'), L = (u, p, text) => JSON.stringify({ parentUuid: p, uuid: u, type: 'user', timestamp: '2026-12-23T10:00:00Z', message: { role: 'user', content: text } }) + '\n'
  fs.writeFileSync(f, L('a', null, 'one')); const h = { f, pos: fs.statSync(f).size, last: 'a', recent: ['a'], items: [], seen: new Set() }
  fs.appendFileSync(f, L('b', 'a', 'two') + L('c', 'b', 'thr').slice(0, 20))      // the last line is still being written
  assert.equal(grow(h), true); assert.deepEqual(h.items.map(i => i.text), ['two']); assert.equal(h.last, 'b')
  fs.appendFileSync(f, L('c', 'b', 'thr').slice(20)); assert.equal(grow(h), true); assert.deepEqual(h.items.map(i => i.text), ['two', 'thr'])
  fs.appendFileSync(f, L('d', 'a', 'rewound')); assert.equal(grow(h), false); assert.equal(h.items.length, 2)
  fs.rmSync(path.dirname(f), { recursive: true })
})
