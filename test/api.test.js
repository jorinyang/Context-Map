import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import test from 'node:test'
import { apply } from '../index.js'

const text = value => [{ type: 'text', text: value }]
// Windows paths contain backslashes: escape them before building a RegExp from a path.
const filePattern = value => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
const sessionEvents = (title, question, answer) => [
  { seq: 1, type: 'session/title', data: { title } },
  { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: text(question) } },
  { seq: 3, type: 'assistant/message', data: { message: { content: text(answer) } } },
]

async function writeSessionLog(directory, sessionId, events) {
  const path = join(directory, 'workspace', sessionId)
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(events.map(event => `${JSON.stringify(event)}\n`).join(''), 'utf8')))
}

async function mount(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'synapse-context-api-'))
  const sessionsDir = join(root, 'sessions')
  await writeSessionLog(sessionsDir, 's-a', sessionEvents('会话 A', '工作台先做什么', '先做侧边栏。'))
  await writeSessionLog(sessionsDir, 's-b', sessionEvents('会话 B', '第二步呢', '第二步做能力中心。'))
  const handlers = new Map()
  const prompts = []
  const ctx = {
    logger: { warn: () => {}, error: () => {} },
    sessionController: {
      prompt: async request => {
        if (options.promptBehaviour === 'throw') throw new Error('目标会话正忙')
        prompts.push(request)
        return { accepted: true }
      },
    },
    webServer: {
      register: route => {
        handlers.set(`${route.kind}:${route.path}`, route.handler)
        return () => {}
      },
    },
    effect: effect => effect(),
  }
  apply(ctx, {
    dataFile: join(root, 'synapse-context', 'context.json'),
    sessionsDir,
    documentsDir: join(root, 'handoffs'),
    ...options,
  })
  const api = handlers.get('prefix:/synapse-context/api')
  assert.equal(typeof api, 'function', 'the API handler must be registered')
  const call = (method, url, body) => new Promise(resolve => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
    const req = {
      method,
      url,
      async *[Symbol.asyncIterator]() { yield* chunks },
    }
    const res = {
      status: 0,
      headers: {},
      body: '',
      writeHead(status, headers = {}) { this.status = status; this.headers = headers; return this },
      end(chunk = '') { this.body += String(chunk); resolve(this) },
    }
    api(req, res).catch(error => resolve({ status: 500, body: String(error), headers: {} }))
  })
  return { call, root, prompts, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('add, list and remove conversations on the context map', async () => {
  const { call, cleanup } = await mount()
  try {
    assert.deepEqual(JSON.parse((await call('GET', '/synapse-context/api/state')).body).sessions, [])
    const added = await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a', title: '会话 A' })
    assert.equal(added.status, 201)
    assert.equal(JSON.parse(added.body).session.order, 1)
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const state = JSON.parse((await call('GET', '/synapse-context/api/state')).body)
    assert.deepEqual(state.sessions.map(row => row.sessionId), ['s-a', 's-b'])
    // 重复加入不产生第二行。
    assert.equal((await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })).status, 200)
    assert.equal(JSON.parse((await call('GET', '/synapse-context/api/state')).body).sessions.length, 2)

    assert.equal((await call('DELETE', '/synapse-context/api/sessions/s-a')).status, 200)
    assert.deepEqual(JSON.parse((await call('GET', '/synapse-context/api/state')).body).sessions.map(row => row.sessionId), ['s-b'])
    assert.equal((await call('DELETE', '/synapse-context/api/sessions/s-a')).status, 404)
  } finally { await cleanup() }
})

test('cards carry the turn count and the latest conclusion', async () => {
  const { call, cleanup } = await mount()
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-missing' })
    const { cards } = JSON.parse((await call('GET', '/synapse-context/api/cards')).body)
    assert.equal(cards[0].turns, 1)
    assert.equal(cards[0].lastQuestion, '工作台先做什么')
    assert.equal(cards[0].lastConclusion, '先做侧边栏。')
    // 日志不在的会话也要留一张卡，并说明原因。
    assert.equal(cards[1].missing, true)
  } finally { await cleanup() }
})

test('compose writes one merged brief in map order', async () => {
  const { call, cleanup, root } = await mount()
  try {
    assert.equal((await call('POST', '/synapse-context/api/compose')).status, 400)
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    const composed = await call('POST', '/synapse-context/api/compose')
    assert.equal(composed.status, 200)
    const document = JSON.parse(composed.body)
    assert.equal(document.sessions, 2)
    assert.equal(document.rounds, 2)
    assert.match(document.file, /context-.*\.md$/)
    const body = await readFile(document.file, 'utf8')
    assert.match(body, /接入顺序：会话 B → 会话 A/)
    assert.match(body, /第二步做能力中心/)
    assert.match(body, /先做侧边栏/)
    // 文档落在交接目录，下一次打开页面还能看到上一份。
    assert.equal(dirname(document.file), join(root, 'handoffs'))
    assert.equal(JSON.parse((await call('GET', '/synapse-context/api/state')).body).lastDocument.file, document.file)
  } finally { await cleanup() }
})

test('cards carry a position and move when dragged', async () => {
  const { call, cleanup } = await mount()
  try {
    const added = JSON.parse((await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a', x: 120, y: 240 })).body)
    assert.equal(added.session.x, 120)
    assert.equal(added.session.y, 240)
    const moved = await call('PATCH', '/synapse-context/api/sessions/s-a', { x: 480, y: 96 })
    assert.equal(moved.status, 200)
    const state = JSON.parse((await call('GET', '/synapse-context/api/state')).body)
    assert.equal(state.sessions[0].x, 480)
    assert.equal(state.sessions[0].y, 96)
  } finally { await cleanup() }
})

test('an edge writes the sender brief and a removed session takes its edges', async () => {
  const { call, cleanup, root } = await mount()
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const created = await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })
    assert.equal(created.status, 201)
    const edge = JSON.parse(created.body).edge
    assert.equal(edge.from, 's-a')
    assert.equal(edge.to, 's-b')
    assert.ok(edge.document, 'a handoff document is written when the edge is drawn')
    assert.equal(dirname(dirname(edge.document.file)), join(root, 'handoffs'))
    assert.equal(dirname(edge.document.file), join(root, 'handoffs', 'edges'))
    assert.equal(edge.document.revision, 1)
    const body = await readFile(edge.document.file, 'utf8')
    assert.match(body, /交接单：会话 A → 会话 B/)
    assert.match(body, /先做侧边栏/)
    // The same pair is not drawn twice; the second call returns the first edge.
    const again = await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })
    assert.equal(again.status, 200)
    assert.equal(JSON.parse(again.body).edge.id, edge.id)
    assert.equal(JSON.parse((await call('GET', '/synapse-context/api/state')).body).edges.length, 1)
    // Removing a session on the canvas removes the edges that touch it.
    const removed = JSON.parse((await call('DELETE', '/synapse-context/api/sessions/s-b')).body)
    assert.equal(removed.removedEdges, 1)
    assert.equal(JSON.parse((await call('GET', '/synapse-context/api/state')).body).edges.length, 0)
  } finally { await cleanup() }
})

test('edges between missing or identical sessions are refused', async () => {
  const { call, cleanup } = await mount()
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    assert.equal((await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-a' })).status, 400)
    assert.equal((await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })).status, 400)
  } finally { await cleanup() }
})

test('a log past the read limits still yields a card instead of a 500', async () => {
  const { call, cleanup } = await mount({ readLimits: { compressedBytes: 32 } })
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    const response = await call('GET', '/synapse-context/api/cards')
    assert.equal(response.status, 200)
    const card = JSON.parse(response.body).cards[0]
    assert.equal(card.missing, true)
  } finally { await cleanup() }
})

test('the collector keeps only effective turns of a noisy session', async () => {
  const { call, cleanup, root } = await mount()
  try {
    const noisy = [
      { seq: 1, type: 'session/title', data: { title: '吵闹的会话' } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: text('工作台先做什么') } },
      { seq: 3, type: 'assistant/message', data: { message: { content: text('先做侧边栏。') } } },
      { seq: 4, type: 'user/message', data: { source: { kind: 'user' }, content: text('[SCHEDULE REMINDER]\nThis is a scheduled message from the user') } },
      { seq: 5, type: 'user/message', data: { source: { kind: 'user' }, content: text('[DeepSeek Harness restarted while you were working]') } },
      { seq: 6, type: 'user/message', data: { source: { kind: 'user' }, content: text('第二步呢') } },
      { seq: 7, type: 'assistant/message', data: { message: { content: text('第二步做能力中心。') } } },
      { seq: 8, type: 'user/message', data: { source: { kind: 'user' }, content: text('第二步呢') } },
      { seq: 9, type: 'tool/call', data: { name: 'bash' } },
      { seq: 10, type: 'tool/result', data: { output: 'noise' } },
    ]
    await writeSessionLog(join(root, 'sessions'), 's-noisy', noisy)
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-noisy' })
    const { cards } = JSON.parse((await call('GET', '/synapse-context/api/cards')).body)
    const card = cards[0]
    // Only the two real questions stay; the reminder, the restart notice and the
    // repeated prompt are dropped and counted as filtered.
    assert.equal(card.turns, 2)
    assert.equal(card.filtered, 3)
    assert.equal(card.lastQuestion, '第二步呢')
  } finally { await cleanup() }
})

test('drawing an edge delivers the brief into the receiver session', async () => {
  const { call, cleanup, prompts } = await mount()
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const created = await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })
    assert.equal(created.status, 201)
    const edge = JSON.parse(created.body).edge
    assert.equal(edge.delivery.ok, true)
    assert.equal(prompts.length, 1, 'the receiver gets exactly one queued prompt')
    assert.equal(prompts[0].sessionId, 's-b')
    assert.equal(prompts[0].mode, 'queue')
    const text = prompts[0].content.map(part => part.text).join('\n')
    assert.match(text, /\[上下文交接\]/)
    assert.match(text, filePattern(edge.document.file))
    // The receiver gets the file link only; it reads the file for the content.
    assert.doesNotMatch(text, /先做侧边栏/)
  } finally { await cleanup() }
})

test('a busy receiver leaves the edge usable and records the failed delivery', async () => {
  const { call, cleanup } = await mount({ promptBehaviour: 'throw' })
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const created = await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })
    assert.equal(created.status, 201)
    const edge = JSON.parse(created.body).edge
    assert.ok(edge.document, 'the handoff file is still written')
    assert.equal(edge.delivery.ok, false)
    assert.match(edge.delivery.error, /正忙/)
  } finally { await cleanup() }
})

test('the receiver can be retried without drawing the edge again', async () => {
  const { call, cleanup, prompts } = await mount({ promptBehaviour: 'throw' })
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const edge = JSON.parse((await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })).body).edge
    assert.equal(edge.delivery.ok, false)
    assert.equal(prompts.length, 0)
    // Same mount is configured to fail; the endpoint still reports the attempt.
    const retried = await call('POST', `/synapse-context/api/edges/${edge.id}/deliver`)
    assert.equal(retried.status, 200)
    assert.equal(JSON.parse(retried.body).edge.delivery.ok, false)
  } finally { await cleanup() }
})

test('regenerating keeps the same file path and bumps the revision', async () => {
  const { call, cleanup, prompts } = await mount()
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const first = JSON.parse((await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })).body).edge
    const again = JSON.parse((await call('POST', `/synapse-context/api/edges/${first.id}/handoff`)).body).edge
    assert.equal(again.document.file, first.document.file, 'the link handed to the receiver must stay valid')
    assert.equal(again.document.revision, 2)
    const body = await readFile(again.document.file, 'utf8')
    assert.match(body, /版本：第 2 次生成/)
    // A regenerated brief is delivered again; the receiver re-reads the same path.
    assert.equal(prompts.length, 2)
    assert.match(prompts[1].content.map(part => part.text).join('\n'), filePattern(again.document.file))
  } finally { await cleanup() }
})

test('removing an edge retires its file and tells the receiver to ignore it', async () => {
  const { call, cleanup, prompts } = await mount()
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const edge = JSON.parse((await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })).body).edge
    const removed = await call('DELETE', `/synapse-context/api/edges/${edge.id}`)
    assert.equal(removed.status, 200)
    const revoked = JSON.parse(removed.body).revoked
    assert.equal(revoked.moved, true, 'the file is moved aside so the old path stops resolving')
    assert.equal(revoked.notified, true)
    await assert.rejects(readFile(edge.document.file, 'utf8'), 'the delivered path no longer holds the brief')
    assert.match(await readFile(`${edge.document.file}.revoked`, 'utf8'), /交接单/)
    assert.equal(prompts.length, 2, 'one delivery, then one retraction')
    assert.match(prompts[1].content.map(part => part.text).join('\n'), /作废/)
  } finally { await cleanup() }
})

test('removing a session revokes the edges that touched it', async () => {
  const { call, cleanup, prompts } = await mount()
  try {
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-a' })
    await call('POST', '/synapse-context/api/sessions', { sessionId: 's-b' })
    const edge = JSON.parse((await call('POST', '/synapse-context/api/edges', { from: 's-a', to: 's-b' })).body).edge
    const removed = JSON.parse((await call('DELETE', '/synapse-context/api/sessions/s-b')).body)
    assert.equal(removed.removedEdges, 1)
    assert.equal(removed.revoked.length, 1)
    assert.equal(removed.revoked[0].notified, true)
    await assert.rejects(readFile(edge.document.file, 'utf8'))
    assert.equal(prompts.at(-1).sessionId, 's-b')
  } finally { await cleanup() }
})
