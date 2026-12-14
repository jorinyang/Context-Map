// dsh-synapse-context: a companion to dsh-synapse that answers one question —
// "what have these conversations decided so far?" — as a canvas: one card per
// conversation, placed anywhere, connected by edges that carry the sender's
// context brief into the receiver.
//
// It shares no files with dsh-synapse on purpose: installing, updating or
// removing either plugin leaves the other untouched.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { LogLimitError, SessionLogReader } from './session-bodies.js'
import { createTurnCollector, renderContextBrief } from './turns.js'

export const name = 'synapse-context'
export const inject = ['webServer']

const MAX_TITLE = 120
const MAX_BODY_BYTES = 64 * 1024
const CARD_TTL_MS = 15_000
const DELIVERY_TIMEOUT_MS = 30_000
const CARD_WIDTH = 340
const GRID_GAP_X = 40
const GRID_GAP_Y = 44
const GRID_COLUMNS = 3

// A conversation that keeps working for hours outgrows the reader's default
// 8 MiB compressed cap. The map only needs a summary, but summaries come from
// a full walk, so give it room and let a partial walk still produce a card.
const READ_LIMITS = {
  compressedBytes: 64 * 1024 * 1024,
  decodedBytes: 256 * 1024 * 1024,
  frameBytes: 8 * 1024 * 1024,
}

class InputError extends Error {}
class NotFoundError extends Error {}

const defaultPosition = index => ({
  x: 40 + (index % GRID_COLUMNS) * (CARD_WIDTH + GRID_GAP_X),
  y: 40 + Math.floor(index / GRID_COLUMNS) * (220 + GRID_GAP_Y),
})

/**
 * The map itself: which conversations sit on it, where, and which of them feed
 * which. Kept in its own file so dsh-synapse's attachments and edges are never
 * read or written.
 */
class ContextStore {
  constructor(dataFile) {
    if (typeof dataFile !== 'string' || dataFile === '') throw new Error('synapse-context: dataFile must be a path')
    this.dataFile = dataFile
    this.state = { version: 2, sessions: [], edges: [], lastDocument: null }
    this.serial = Promise.resolve()
    this.ready = this.load()
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.dataFile, 'utf8'))
      if (Array.isArray(parsed?.sessions)) {
        this.state.sessions = parsed.sessions
          .filter(row => row && typeof row.sessionId === 'string')
          .map((row, index) => {
            const fallback = defaultPosition(index)
            return {
              sessionId: row.sessionId,
              title: typeof row.title === 'string' ? row.title.slice(0, MAX_TITLE) : row.sessionId,
              order: Number.isSafeInteger(row.order) ? row.order : index + 1,
              x: Number.isFinite(row.x) ? row.x : fallback.x,
              y: Number.isFinite(row.y) ? row.y : fallback.y,
              addedAt: Number.isFinite(row.addedAt) ? row.addedAt : Date.now(),
            }
          })
          .sort((a, b) => a.order - b.order)
      }
      if (Array.isArray(parsed?.edges)) {
        const onMap = new Set(this.state.sessions.map(row => row.sessionId))
        this.state.edges = parsed.edges
          .filter(row => row && typeof row.from === 'string' && typeof row.to === 'string')
          .filter(row => onMap.has(row.from) && onMap.has(row.to))
          .map(row => ({
            id: typeof row.id === 'string' && row.id !== '' ? row.id : randomUUID(),
            from: row.from,
            to: row.to,
            createdAt: Number.isFinite(row.createdAt) ? row.createdAt : Date.now(),
            document: row.document && typeof row.document.file === 'string' ? row.document : null,
            delivery: row.delivery && typeof row.delivery.ok === 'boolean' ? row.delivery : null,
          }))
      }
      if (parsed?.lastDocument && typeof parsed.lastDocument.file === 'string') this.state.lastDocument = parsed.lastDocument
    } catch { /* first run: an empty map */ }
    return this.state
  }

  /** One write at a time; a burst of drags must not race on the same file. */
  mutate(work) {
    this.serial = this.serial.then(async () => {
      await this.ready
      const result = await work(this.state)
      await this.save()
      return result
    })
    return this.serial
  }

  async save() {
    await mkdir(dirname(this.dataFile), { recursive: true })
    const temporary = `${this.dataFile}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(this.state, null, 1))
    await rename(temporary, this.dataFile)
  }

  async list() {
    await this.ready
    return this.state.sessions.map(row => ({ ...row }))
  }

  async edges() {
    await this.ready
    return this.state.edges.map(row => ({ ...row }))
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function sendFile(res, contentType, body) {
  res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' })
  res.end(body)
}

async function readJson(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new InputError('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new InputError('请求体不是合法 JSON') }
}

function page() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><base href="./"><title>上下文地图</title><link rel="stylesheet" href="styles.css"></head><body><div id="app"></div><script src="app.js"></script></body></html>'
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const shortId = value => String(value ?? '').replace(/^session-/, '').slice(0, 8)

/**
 * Mount the context map on the existing DSH server: its own page, its own API,
 * its own data file.
 */
export function apply(ctx, config) {
  const dataFile = config?.dataFile
  if (typeof dataFile !== 'string' || dataFile === '') throw new Error('synapse-context: config.dataFile is required')
  const home = dirname(dirname(dataFile))
  const sessionsDir = typeof config?.sessionsDir === 'string' && config.sessionsDir !== '' ? config.sessionsDir : join(home, 'sessions')
  const documentsDir = typeof config?.documentsDir === 'string' && config.documentsDir !== '' ? config.documentsDir : join(home, 'handoffs')
  const store = new ContextStore(dataFile)
  const reader = new SessionLogReader(sessionsDir, { ...READ_LIMITS, ...(config?.readLimits ?? {}) })
  // Delivery is optional: the plugin works on its own when the controller is absent.
  const canDeliver = config?.deliver !== false
  const sessionController = () => {
    if (canDeliver !== true) return null
    try {
      // Read without an `inject` requirement: the map still works when the
      // session controller is not part of this deployment.
      const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController
      return controller !== null && controller !== undefined && typeof controller.prompt === 'function' ? controller : null
    } catch { return null }
  }

  /**
   * Whole-session turns, or null when the log is gone. Events are projected into
   * turns as they are walked — the log itself is never retained — and a log that
   * outgrows the reader still yields the part that was walked.
   */
  const readSession = async sessionId => {
    const collector = createTurnCollector()
    let visited = 0
    let complete = false
    try {
      complete = await reader.scan(sessionId, event => { visited += 1; collector.push(event) })
    } catch (error) {
      if (!(error instanceof LogLimitError)) throw error
    }
    if (complete !== true && visited === 0) return null
    const { title, turns, lastAt, filtered } = collector.finish()
    return { title, turns, lastAt, filtered, partial: complete !== true }
  }

  const cache = new Map()
  const summary = async sessionId => {
    const hit = cache.get(sessionId)
    if (hit !== undefined && Date.now() - hit.at < CARD_TTL_MS) return hit.value
    const scanned = await readSession(sessionId)
    const value = scanned === null
      ? { missing: true, partial: false, filtered: 0, title: '', turns: 0, lastQuestion: '', lastConclusion: '', lastAt: null }
      : {
          missing: false,
          partial: scanned.partial,
          filtered: scanned.filtered,
          title: scanned.title,
          turns: scanned.turns.length,
          lastQuestion: scanned.turns.at(-1)?.question ?? '',
          lastConclusion: (() => {
            const answered = scanned.turns.filter(turn => turn.answer !== '')
            const last = answered.at(-1)
            return last === undefined ? '' : String(last.answer).split(/\n{2,}/)[0].trim()
          })(),
          lastAt: scanned.lastAt,
        }
    cache.set(sessionId, { at: Date.now(), value })
    return value
  }

  const titleOf = async sessionId => {
    const rows = await store.list()
    return rows.find(row => row.sessionId === sessionId)?.title ?? sessionId
  }

  /**
   * One stable path per edge. Regenerating overwrites it, so a link that was
   * already handed to the receiver never goes stale.
   */
  const edgeDocumentPath = edge => join(documentsDir, 'edges', `${edge.id}.md`)

  /** Write the sender's brief, addressed to the receiver, into the handoff folder. */
  const composeEdgeDocument = async edge => {
    const scanned = await readSession(edge.from)
    const fromTitle = scanned !== null && scanned.title !== '' ? scanned.title : await titleOf(edge.from)
    // The stored row may only know the session id; the log's own title is better.
    const receiver = await summary(edge.to)
    const toTitle = receiver.missing !== true && receiver.title !== '' ? receiver.title : await titleOf(edge.to)
    const sections = scanned === null ? [] : [{ sessionId: edge.from, title: fromTitle, turns: scanned.turns }]
    const { markdown, rounds } = renderContextBrief(sections)
    const file = edgeDocumentPath(edge)
    const previous = await readFile(file, 'utf8').catch(() => null)
    const revision = previous === null ? 1 : Number(/^- 版本：第 (\d+) 次生成/m.exec(previous)?.[1] ?? 0) + 1
    const header = [
      `# 交接单：${fromTitle} → ${toTitle}`,
      '',
      `- 版本：第 ${revision} 次生成`,
      `- 生成：${new Date().toLocaleString('zh-CN')}`,
      `- 发送方：${fromTitle}（\`${edge.from}\`）`,
      `- 接收方：${toTitle}（\`${edge.to}\`）`,
      `- 连线：${new Date(edge.createdAt).toLocaleString('zh-CN')}`,
      `- 范围：${fromTitle} 从开始到现在的全部轮次`,
      scanned?.partial === true ? '- 注意：发送方日志超出读取上限，以下是能读到的部分' : '',
      '',
      '> 这个文件会被后续重生成覆盖更新：读的时候以文件里最新的「版本」和「生成」时间为准。',
      '',
      '---',
      '',
    ].filter(line => line !== null).join('\n')
    const body = `${header}${markdown}\n`
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.${randomUUID()}.tmp`
    await writeFile(temporary, body)
    await rename(temporary, file)
    const digest = createHash('sha1').update(body).digest('hex').slice(0, 10)
    return { file, bytes: Buffer.byteLength(body), rounds, sessions: sections.length, revision, digest, createdAt: Date.now() }
  }

  /**
   * Hand the brief to the receiving conversation: its next turn starts with a
   * compact note plus the file path. The DSH session controller owns that inbox,
   * so nothing is written into another session's log by hand.
   */
  const deliverEdge = async (edge, document) => {
    const controller = sessionController()
    if (controller === null) return { ok: false, at: Date.now(), error: '没有可用的会话接口' }
    const sender = await summary(edge.from)
    const receiver = await summary(edge.to)
    const fromTitle = sender.title !== '' ? sender.title : await titleOf(edge.from)
    const toTitle = receiver.title !== '' ? receiver.title : await titleOf(edge.to)
    const lines = [
      `[上下文交接] ${fromTitle} → ${toTitle}`,
      '',
      `交接单文件：${document.file}`,
      `当前第 ${document.revision ?? 1} 版 · ${document.rounds} 轮 · ${document.bytes} 字节 · ${new Date(document.createdAt).toLocaleString('zh-CN')}`,
      '',
      '需要这段上下文时，直接读取上面的文件取最新内容——它会被发送方后续的进展覆盖更新，不要缓存旧内容。',
      '这条上下文来自上下文地图上的一条连线；连线被移除时，这个文件会作废，你会再收到一条通知。',
    ]
    try {
      await controller.prompt({
        requestId: `synapse-context-${edge.id}-${Date.now()}`,
        sessionId: edge.to,
        mode: 'queue',
        content: [{ type: 'text', text: lines.join('\n') }],
      }, AbortSignal.timeout(DELIVERY_TIMEOUT_MS))
      return { ok: true, at: Date.now(), error: '' }
    } catch (error) {
      return { ok: false, at: Date.now(), error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * A removed connection must not stay usable: the file is moved aside so the
   * old path can no longer be read as current, and the receiver is told to
   * ignore it. History is append-only, so a notice is the only honest retraction.
   */
  const revokeEdge = async edge => {
    const file = edge.document?.file ?? edgeDocumentPath(edge)
    let moved = false
    try {
      await rename(file, `${file}.revoked`)
      moved = true
    } catch { /* never written, or already gone */ }
    const controller = sessionController()
    const sender = await summary(edge.from).catch(() => null)
    const receiver = await summary(edge.to).catch(() => null)
    const fromTitle = sender?.title || await titleOf(edge.from).catch(() => edge.from)
    const toTitle = receiver?.title || await titleOf(edge.to).catch(() => edge.to)
    const notice = [
      `[上下文交接·作废] ${fromTitle} → ${toTitle}`,
      '',
      `交接单 ${file} 已随连线移除而作废，请忽略其中内容，不要再用它作为上下文。`,
    ].join('\n')
    if (controller === null) return { file, moved, notified: false, error: '没有可用的会话接口' }
    try {
      await controller.prompt({
        requestId: `synapse-context-revoke-${edge.id}-${Date.now()}`,
        sessionId: edge.to,
        mode: 'queue',
        content: [{ type: 'text', text: notice }],
      }, AbortSignal.timeout(DELIVERY_TIMEOUT_MS))
      return { file, moved, notified: true }
    } catch (error) {
      return { file, moved, notified: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const api = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.local')
    const path = url.pathname.replace(/^\/synapse-context\/api/, '') || '/'
    // Diagnostics channel: the page forwards its console errors here so a blank
    // panel can be diagnosed without opening DevTools on the user's screen.
    if (path === '/client-error' && req.method === 'POST') {
      try {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const text = Buffer.concat(chunks).toString('utf8').slice(0, 40000)
        const logPath = join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh', 'synapse-context', 'client-errors.log')
        await mkdir(dirname(logPath), { recursive: true })
        await writeFile(logPath, `[${new Date().toISOString()}]\n${text}\n\n`, { flag: 'a' })
      } catch { /* diagnostics must never break the page */ }
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    try {
      if (path === '/state' && req.method === 'GET') {
        const [sessions, edges] = await Promise.all([store.list(), store.edges()])
        // Lets the page (and a debugging session) see whether delivery can work.
        return sendJson(res, 200, { sessions, edges, lastDocument: store.state.lastDocument, deliveryAvailable: sessionController() !== null })
      }
      if (path === '/cards' && req.method === 'GET') {
        const sessions = await store.list()
        const cards = []
        for (const row of sessions) {
          const info = await summary(row.sessionId)
          cards.push({ ...row, ...info, title: info.title !== '' ? info.title : row.title, sessionId: row.sessionId })
        }
        return sendJson(res, 200, { cards })
      }
      if (path === '/sessions' && req.method === 'POST') {
        const body = await readJson(req)
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId === '') throw new InputError('缺少会话')
        const title = typeof body?.title === 'string' ? body.title.slice(0, MAX_TITLE) : sessionId
        const existing = (await store.list()).find(row => row.sessionId === sessionId)
        if (existing !== undefined) return sendJson(res, 200, { session: existing })
        const row = await store.mutate(state => {
          const position = {
            x: Number.isFinite(body?.x) ? body.x : defaultPosition(state.sessions.length).x,
            y: Number.isFinite(body?.y) ? body.y : defaultPosition(state.sessions.length).y,
          }
          const next = { sessionId, title, order: state.sessions.length + 1, ...position, addedAt: Date.now() }
          state.sessions = [...state.sessions, next]
          return next
        })
        return sendJson(res, 201, { session: row })
      }
      if (path === '/sessions/reorder' && req.method === 'POST') {
        const body = await readJson(req)
        if (!Array.isArray(body?.ids)) throw new InputError('ids 必须是数组')
        const position = new Map(body.ids.map((id, index) => [String(id), index]))
        await store.mutate(state => {
          state.sessions = [...state.sessions]
            .sort((a, b) => (position.has(a.sessionId) ? position.get(a.sessionId) : Number.MAX_SAFE_INTEGER)
              - (position.has(b.sessionId) ? position.get(b.sessionId) : Number.MAX_SAFE_INTEGER) || a.order - b.order)
            .map((row, index) => ({ ...row, order: index + 1 }))
        })
        return sendJson(res, 200, { sessions: await store.list() })
      }
      const one = /^\/sessions\/([^/]+)$/.exec(path)
      if (one !== null && (req.method === 'DELETE' || req.method === 'PATCH')) {
        const sessionId = decodeURIComponent(one[1])
        if (req.method === 'PATCH') {
          const body = await readJson(req)
          const moved = await store.mutate(state => {
            const row = state.sessions.find(item => item.sessionId === sessionId)
            if (row === undefined) return null
            if (Number.isFinite(body?.x)) row.x = body.x
            if (Number.isFinite(body?.y)) row.y = body.y
            if (typeof body?.title === 'string' && body.title !== '') row.title = body.title.slice(0, MAX_TITLE)
            return { ...row }
          })
          if (moved === null) throw new NotFoundError('这个会话不在上下文地图上')
          return sendJson(res, 200, { session: moved })
        }
        const doomed = (await store.edges()).filter(edge => edge.from === sessionId || edge.to === sessionId)
        const removed = await store.mutate(state => {
          const before = state.sessions.length
          state.sessions = state.sessions.filter(row => row.sessionId !== sessionId).map((row, index) => ({ ...row, order: index + 1 }))
          state.edges = state.edges.filter(edge => edge.from !== sessionId && edge.to !== sessionId)
          return state.sessions.length !== before ? { removedEdges: doomed.length } : null
        })
        if (removed === null) throw new NotFoundError('这个会话不在上下文地图上')
        const revoked = []
        for (const edge of doomed) revoked.push(await revokeEdge(edge))
        return sendJson(res, 200, { ok: true, removedEdges: removed.removedEdges, revoked })
      }
      if (path === '/edges' && req.method === 'POST') {
        const body = await readJson(req)
        const from = typeof body?.from === 'string' ? body.from.trim() : ''
        const to = typeof body?.to === 'string' ? body.to.trim() : ''
        if (from === '' || to === '') throw new InputError('连线需要起点和终点')
        if (from === to) throw new InputError('不能把会话连到自己')
        const sessions = await store.list()
        if (!sessions.some(row => row.sessionId === from)) throw new InputError('起点不在画布上')
        if (!sessions.some(row => row.sessionId === to)) throw new InputError('终点不在画布上')
        const existing = (await store.edges()).find(edge => edge.from === from && edge.to === to)
        if (existing !== undefined) {
          if (existing.document !== null) return sendJson(res, 200, { edge: existing })
          const document = await composeEdgeDocument(existing)
          const delivery = await deliverEdge(existing, document)
          const updated = await store.mutate(state => {
            const row = state.edges.find(item => item.id === existing.id)
            if (row !== undefined) { row.document = document; row.delivery = delivery }
            return { ...row }
          })
          return sendJson(res, 200, { edge: updated })
        }
        const base = { id: randomUUID(), from, to, createdAt: Date.now(), document: null, delivery: null }
        const document = await composeEdgeDocument(base)
        const delivery = await deliverEdge(base, document)
        const edge = await store.mutate(state => {
          const next = { ...base, document, delivery }
          state.edges = [...state.edges, next]
          return next
        })
        cache.clear()
        return sendJson(res, 201, { edge })
      }
      const edgeDeliver = /^\/edges\/([^/]+)\/deliver$/.exec(path)
      if (edgeDeliver !== null && req.method === 'POST') {
        const id = decodeURIComponent(edgeDeliver[1])
        const found = (await store.edges()).find(edge => edge.id === id)
        if (found === undefined) throw new NotFoundError('这条连线不在画布上')
        if (found.document === null) throw new InputError('这条连线还没有交接单')
        const delivery = await deliverEdge(found, found.document)
        const updated = await store.mutate(state => {
          const row = state.edges.find(item => item.id === id)
          if (row !== undefined) row.delivery = delivery
          return { ...row }
        })
        return sendJson(res, 200, { edge: updated })
      }
      const edgeOne = /^\/edges\/([^/]+)$/.exec(path)
      if (edgeOne !== null && req.method === 'DELETE') {
        const id = decodeURIComponent(edgeOne[1])
        const found = (await store.edges()).find(edge => edge.id === id)
        if (found === undefined) throw new NotFoundError('这条连线不在画布上')
        await store.mutate(state => {
          state.edges = state.edges.filter(edge => edge.id !== id)
        })
        const revoked = await revokeEdge(found)
        return sendJson(res, 200, { ok: true, revoked })
      }
      const edgeHandoff = /^\/edges\/([^/]+)\/handoff$/.exec(path)
      if (edgeHandoff !== null && req.method === 'POST') {
        const id = decodeURIComponent(edgeHandoff[1])
        const found = (await store.edges()).find(edge => edge.id === id)
        if (found === undefined) throw new NotFoundError('这条连线不在画布上')
        const document = await composeEdgeDocument(found)
        const delivery = await deliverEdge(found, document)
        const updated = await store.mutate(state => {
          const row = state.edges.find(item => item.id === id)
          if (row !== undefined) { row.document = document; row.delivery = delivery }
          return { ...row }
        })
        return sendJson(res, 200, { edge: updated })
      }
      if (path === '/compose' && req.method === 'POST') {
        const sessions = await store.list()
        if (sessions.length === 0) throw new InputError('上下文地图还没有会话')
        const sections = []
        for (const row of sessions) {
          const scanned = await readSession(row.sessionId)
          sections.push({ sessionId: row.sessionId, title: scanned?.title || row.title, turns: scanned?.turns ?? [] })
        }
        const { markdown, rounds } = renderContextBrief(sections)
        await mkdir(documentsDir, { recursive: true })
        const file = join(documentsDir, `context-${stamp()}.md`)
        await writeFile(file, markdown)
        const document = { file, bytes: Buffer.byteLength(markdown), sessions: sections.length, rounds, createdAt: Date.now() }
        await store.mutate(state => { state.lastDocument = document })
        return sendJson(res, 200, document)
      }
      throw new NotFoundError('没有这个接口')
    } catch (error) {
      if (error instanceof InputError) return sendJson(res, 400, { error: error.message })
      if (error instanceof NotFoundError) return sendJson(res, 404, { error: error.message })
      ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
      return sendJson(res, 500, { error: '上下文地图内部错误' })
    }
  }

  const serve = (path, contentType, file) => ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path,
    handler: async (_req, res) => sendFile(res, contentType, await readFile(new URL(`./${file}`, import.meta.url), 'utf8')),
  }), `synapse-context: ${file}`)

  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/synapse-context', handler: (_req, res) => { res.writeHead(302, { location: './synapse-context/' }); res.end() } }), 'synapse-context: redirect')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/synapse-context/', handler: (_req, res) => sendFile(res, 'text/html; charset=utf-8', page()) }), 'synapse-context: page')
  serve('/synapse-context/app.js', 'text/javascript; charset=utf-8', 'app.js')
  serve('/synapse-context/styles.css', 'text/css; charset=utf-8', 'styles.css')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/synapse-context/api', handler: api }), 'synapse-context: api')
}

export { ContextStore }
