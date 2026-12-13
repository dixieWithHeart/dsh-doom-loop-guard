// 防护记录存储：上限、顺序、持久化、损坏回退与清空。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'doom-events-'))
process.env.DSH_HOME = dir

const { createEventStore } = await import('../src/events.js')
const log = { warn: () => {} }

let passed = 0
function check (name, fn) {
  try {
    fn()
    passed++
    console.log(`ok  ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function store () {
  return createEventStore(log)
}

check('空文件时记录为空', () => {
  const s = store()
  assert.deepEqual(s.list(), [])
})

check('新增记录最新在前', () => {
  const s = store()
  s.add({ sessionId: 'a', kind: 'ngram', mode: 'nudge', text: '第一条' })
  s.add({ sessionId: 'b', kind: 'symbol', mode: 'cut', text: '第二条' })
  const list = s.list()
  assert.equal(list.length, 2)
  assert.equal(list[0].text, '第二条')
  assert.equal(list[1].text, '第一条')
  assert.ok(Number.isFinite(list[0].at))
  s.flush()
})

check('超过 500 条时截断最旧记录', () => {
  const s = store()
  s.clear()
  for (let i = 0; i < 520; i++) s.add({ n: i })
  const list = s.list()
  assert.equal(list.length, 500)
  assert.equal(list[0].n, 519)
  assert.equal(list[499].n, 20)
  s.flush()
})

check('flush 落盘并可读回', () => {
  const s = store()
  s.clear()
  s.add({ sessionId: 'persist', kind: 'loop', mode: 'observe' })
  assert.equal(s.flush(), true)
  const raw = JSON.parse(readFileSync(s.path(), 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.events.length, 1)
  assert.equal(raw.events[0].sessionId, 'persist')
  const again = store()
  assert.equal(again.list()[0].sessionId, 'persist')
})

check('损坏文件回退为空', () => {
  const s = store()
  writeFileSync(s.path(), '{ not json', 'utf8')
  const broken = store()
  assert.deepEqual(broken.list(), [])
})

check('clear 清空并落盘', () => {
  const s = store()
  s.add({ sessionId: 'x' })
  s.clear()
  assert.deepEqual(s.list(), [])
  s.flush()
  const raw = JSON.parse(readFileSync(s.path(), 'utf8'))
  assert.deepEqual(raw.events, [])
})

rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} 项防护记录断言通过`)
